import { randomBytes } from "node:crypto";
import { NO_MENTIONS } from "./constants.js";
import {
  DISCORD_MESSAGE_LIMIT,
  formatRelatedProfileName,
  formatResultsMessage,
  truncateDiscordMessage,
} from "./results.js";

const CUSTOM_ID_PREFIX = "lookup-page:";
const CONTEXT_CUSTOM_ID_PREFIX = "lookup-context:";
const SESSION_ID_PATTERN = /^[a-z0-9_-]{8,32}$/i;
const CUSTOM_ID_PATTERN = /^lookup-page:([a-z0-9_-]{8,32}):(prev|next)$/i;
const CONTEXT_CUSTOM_ID_PATTERN = /^lookup-context:([a-z0-9_-]{8,32})$/i;
const CONTEXT_SELECTION_PATTERN = /^(?:0|[1-9]\d{0,2})$/;
const SUGGESTION_PATTERN = /^lookup-suggest:([a-z0-9_-]{8,32}):([0-4])$/i;
const RELATED_PATTERN = /^lookup-related:([a-z0-9_-]{8,32})$/i;
const REFINE_PATTERN = /^lookup-refine:([a-z0-9_-]{8,32})$/i;
const SUBMIT_PATTERN = /^lookup-submit:([a-z0-9_-]{8,32}):[a-z0-9_-]{16}$/i;
const MAX_SELECT_OPTIONS = 25;

function clampInteger(value, minimum, maximum, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed)
    ? Math.max(minimum, Math.min(maximum, parsed))
    : fallback;
}

function createDefaultSessionId() {
  return randomBytes(12).toString("base64url");
}

function makeCustomId(sessionId, action) {
  return `${CUSTOM_ID_PREFIX}${sessionId}:${action}`;
}

function parseCustomId(customId) {
  const match = typeof customId === "string" ? customId.match(CUSTOM_ID_PATTERN) : null;
  return match ? { sessionId: match[1], action: match[2].toLowerCase() } : null;
}

function parseContextCustomId(customId) {
  const match = typeof customId === "string" ? customId.match(CONTEXT_CUSTOM_ID_PATTERN) : null;
  return match ? { sessionId: match[1] } : null;
}

function parseSearchAction(interaction) {
  if (typeof interaction.customId !== "string") return null;
  const refine = interaction.isButton?.() && interaction.customId.match(REFINE_PATTERN);
  if (refine) return { action: "refine", sessionId: refine[1] };
  const submit = interaction.isModalSubmit?.() && interaction.customId.match(SUBMIT_PATTERN);
  if (submit) return { action: "submit", sessionId: submit[1] };
  const suggestion = interaction.isButton?.() && interaction.customId.match(SUGGESTION_PATTERN);
  if (suggestion) return { action: "suggestion", sessionId: suggestion[1], index: Number(suggestion[2]) };
  const related = interaction.isStringSelectMenu?.() && interaction.customId.match(RELATED_PATTERN);
  return related ? { action: "related", sessionId: related[1] } : null;
}

function sanitizeSelectText(value, fallback, maximumLength = 100) {
  const sanitized = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replaceAll("`", "'")
    .replaceAll("@", "@\u200b")
    .replace(/\s+/g, " ")
    .trim();
  const text = sanitized || fallback;
  if (text.length <= maximumLength) return text;
  // Keep the leaf of long YAML paths and avoid splitting a Unicode character at either cut.
  const tail = Math.floor(maximumLength / 3);
  const left = text.slice(0, maximumLength - tail - 1).replace(/[\uD800-\uDBFF]$/, "");
  const right = text.slice(-tail).replace(/^[\uDC00-\uDFFF]/, "");
  return `${left}…${right}`;
}

function hasIndexedYamlContext(result) {
  return Boolean(result?.indexedYamlContext);
}

function buildPaginationRow(session) {
  return session.totalPages > 1
    ? {
      type: 1,
      components: [
        {
          type: 2,
          style: 2,
          custom_id: makeCustomId(session.id, "prev"),
          label: "Previous",
          disabled: session.pageIndex === 0,
        },
        {
          type: 2,
          style: 2,
          custom_id: `${CUSTOM_ID_PREFIX}${session.id}:status`,
          label: `${session.pageIndex + 1} / ${session.totalPages}`,
          disabled: true,
        },
        {
          type: 2,
          style: 1,
          custom_id: makeCustomId(session.id, "next"),
          label: "Next",
          disabled: session.pageIndex >= session.totalPages - 1,
        },
      ],
    }
    : null;
}

function buildContextRow(session, pageResults, startIndex) {
  const options = pageResults.flatMap((result, pageIndex) => {
    if (!hasIndexedYamlContext(result)) {
      return [];
    }

    const resultIndex = startIndex + pageIndex;
    return [{
      label: sanitizeSelectText(result.yamlPath, `Result ${resultIndex + 1}`),
      value: String(resultIndex),
      description: sanitizeSelectText(
        `Result ${resultIndex + 1}, matched at line ${result.lineNumber}`,
        `Result ${resultIndex + 1}`,
      ),
    }];
  }).slice(0, MAX_SELECT_OPTIONS);

  if (!options.length) {
    return null;
  }

  return {
    type: 1,
    components: [{
      type: 3,
      custom_id: `${CONTEXT_CUSTOM_ID_PREFIX}${session.id}`,
      placeholder: "Show full YAML block and surrounding context",
      min_values: 1,
      max_values: 1,
      options,
    }],
  };
}

function relatedChoices(session, start, end, limit = MAX_SELECT_OPTIONS) {
  const choices = new Map();
  const seen = new Set();
  for (let index = start; index < end; index += 1) {
    const result = session.results[index];
    for (const [offset, entry] of (result.related ?? []).entries()) {
      const profileName = entry.profileName ?? session.profileName;
      const relativePath = entry.relativePath ?? result.relativePath;
      if (!profileName || !relativePath || !entry.yamlPath) continue;
      const identity = JSON.stringify([profileName, relativePath, entry.lineNumber, entry.yamlPath]);
      if (seen.has(identity)) continue;
      seen.add(identity);
      // Absolute result indexes make selections from another page invalid.
      choices.set(`${index}:${offset}`, {
        profileName, relativePath, lineNumber: entry.lineNumber, yamlPath: entry.yamlPath,
        source: result.yamlPath, resultNumber: index + 1,
      });
      if (choices.size === limit) return choices;
    }
  }
  return choices;
}

function buildRelatedRow(session) {
  const { start, end } = session.pages[session.pageIndex];
  const choices = relatedChoices(session, start, end);
  if (!choices.size) return null;
  const options = Array.from(choices, ([value, entry]) => {
    const category = formatRelatedProfileName(entry.profileName);
    const detail = /\.ya?ml$/i.test(entry.relativePath)
      ? `${entry.relativePath.split("/").slice(1).join("/")} · line ${entry.lineNumber}`
      : entry.source;
    return {
      value,
      label: sanitizeSelectText(`${category} · ${entry.yamlPath}`, "Related entry"),
      description: sanitizeSelectText(`Result ${entry.resultNumber} · ${detail}`, "Related entry"),
    };
  });
  return {
    type: 1,
    components: [{
      type: 3,
      custom_id: `lookup-related:${session.id}`,
      placeholder: "Open a related entry privately",
      options,
    }],
  };
}

function refineButton(session) {
  return { type: 2, style: 2, custom_id: `lookup-refine:${session.id}`, label: "Refine search" };
}

function buildComponents(session, pageResults, startIndex) {
  const navigation = buildPaginationRow(session);
  if (session.search && navigation) navigation.components.push(refineButton(session));
  return [
    navigation,
    buildContextRow(session, pageResults, startIndex),
    buildRelatedRow(session),
    session.search && !navigation && { type: 1, components: [refineButton(session)] },
  ].filter(Boolean);
}

function formatPage(session, startIndex, endIndex, pageNumber, totalPages) {
  const formatOptions = { ...session.options };
  if (totalPages > 1) {
    formatOptions.pagination = {
      pageNumber,
      totalPages,
      startResult: startIndex + 1,
      endResult: endIndex,
      availableResultCount: session.results.length,
    };
  }
  const message = formatResultsMessage(
    session.keyword,
    session.results.slice(startIndex, endIndex),
    session.totalMentions,
    session.fileCount,
    startIndex === 0 ? session.aiSummary : "",
    session.allMatchedFiles,
    formatOptions,
  );
  return formatOptions.filters ? `${formatOptions.filters}\n${message}` : message;
}

function planPages(session, pageSize) {
  const count = session.results.length;
  const pages = [];
  let start = 0;
  do {
    let end = Math.min(start + pageSize, count);
    // Reserve room for the widest possible page count. Only an individual
    // oversized result may be trimmed, never a later result on the same page.
    const fits = (to) => {
      const choices = relatedChoices(session, start, to, MAX_SELECT_OPTIONS + 1);
      if (choices.size > MAX_SELECT_OPTIONS) return false;
      const totalPages = start === 0 && to === count ? 1 : count;
      return formatPage(session, start, to, pages.length + 1, totalPages).length <= DISCORD_MESSAGE_LIMIT;
    };
    if (end > start + 1 && !fits(end)) {
      let low = start + 1;
      let high = end - 1;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (fits(mid)) low = mid;
        else high = mid - 1;
      }
      end = low;
    }
    pages.push({ start, end });
    start = end;
  } while (start < count);
  return pages;
}

function renderSession(session) {
  const { start, end } = session.pages[session.pageIndex];
  const content = formatPage(session, start, end, session.pageIndex + 1, session.totalPages);

  return {
    content: truncateDiscordMessage(content),
    components: buildComponents(session, session.results.slice(start, end), start),
    allowedMentions: NO_MENTIONS,
  };
}

export function createResultPagination(settings = {}, dependencies = {}) {
  const now = dependencies.now ?? (() => Date.now());
  const createSessionId = dependencies.createSessionId ?? createDefaultSessionId;
  const ttlMs = clampInteger(settings.paginationTtlMs, 1_000, 60 * 60 * 1000, 10 * 60 * 1000);
  const maxSessions = clampInteger(settings.paginationMaxSessions, 1, 1_000, 200);
  const maxResults = clampInteger(settings.paginationMaxResults, 2, 250, 100);
  const sessions = new Map();

  function pruneExpired(timestamp = Number(now())) {
    for (const [sessionId, session] of sessions) {
      if (timestamp >= session.expiresAt) {
        sessions.delete(sessionId);
      }
    }
  }

  function allocateSessionId() {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = String(createSessionId());
      if (SESSION_ID_PATTERN.test(candidate) && !sessions.has(candidate)) {
        return candidate;
      }
    }
    throw new Error("Could not allocate a pagination session.");
  }

  function startSession(input) {
    const timestamp = Number(now());
    pruneExpired(timestamp);
    return {
      id: allocateSessionId(),
      ownerId: String(input.ownerId),
      guildId: String(input.guildId),
      channelId: String(input.channelId),
      pluginId: String(input.pluginId),
      cacheGeneration: Number(input.cacheGeneration) || 0,
      search: input.search?.keyword ? { ...input.search } : undefined,
      expiresAt: timestamp + ttlMs,
    };
  }

  function remember(session) {
    while (sessions.size >= maxSessions) {
      sessions.delete(sessions.keys().next().value);
    }
    sessions.set(session.id, session);
  }

  function createSuggestionRows(input) {
    const choices = [
      ...input.suggestions.slice(0, 3).map((keyword) => ({ label: keyword, search: { ...input.search, keyword } })),
      ...(input.alternatives ?? []).slice(0, 2),
    ];
    if (!choices.length && !input.search?.keyword) return [];
    const session = { ...startSession(input), suggestions: choices.map(({ search }) => ({ ...search })) };
    remember(session);
    const buttons = choices.map(({ label }, index) => ({
      type: 2,
      style: index === 0 ? 1 : 2,
      custom_id: `lookup-suggest:${session.id}:${index}`,
      label: sanitizeSelectText(label, "Try this suggestion", 80),
    }));
    if (session.search) buttons.push(refineButton(session));
    const rows = [{ type: 1, components: buttons.slice(0, 5) }];
    if (buttons.length > 5) rows.push({ type: 1, components: buttons.slice(5) });
    return rows;
  }

  function createSession(input) {
    const results = [...(input.results ?? [])].slice(0, maxResults);
    const pageSize = clampInteger(input.pageSize, 1, MAX_SELECT_OPTIONS, 3);
    const session = {
      ...startSession(input),
      profileName: input.profileName,
      keyword: String(input.keyword),
      results,
      totalMentions: Number(input.totalMentions) || results.length,
      fileCount: Number(input.fileCount) || 0,
      aiSummary: String(input.aiSummary || ""),
      allMatchedFiles: [...(input.allMatchedFiles ?? [])],
      options: { ...(input.options ?? {}) },
      pageIndex: 0,
    };
    session.pages = planPages(session, pageSize);
    session.totalPages = session.pages.length;
    const payload = renderSession(session);
    if (!payload.components.length) return { sessionId: null, payload };
    remember(session);
    return { sessionId: session.id, payload };
  }

  function resolveSession(sessionId, context, required = "results") {
    const timestamp = Number(now());
    pruneExpired(timestamp);
    const session = sessions.get(sessionId);
    if (!session?.[required]) {
      return { status: "expired" };
    }
    if (String(context.userId) !== session.ownerId || !context.hasAccess) {
      return { status: "unauthorized" };
    }
    if (
      String(context.guildId) !== session.guildId ||
      String(context.channelId) !== session.channelId ||
      String(context.pluginId) !== session.pluginId
    ) {
      return { status: "invalid-context" };
    }
    if ((Number(context.cacheGeneration) || 0) !== session.cacheGeneration) {
      sessions.delete(session.id);
      return { status: "stale" };
    }

    return { status: "ok", session };
  }

  function resolveSearchAction(interaction, context) {
    const parsed = parseSearchAction(interaction);
    if (!parsed) return { status: "ignored" };
    const { action, sessionId } = parsed;
    const required = action === "suggestion" ? "suggestions" : action === "related" ? "results" : "search";
    const resolved = resolveSession(sessionId, context, required);
    if (resolved.status !== "ok") return resolved;
    const { session } = resolved;
    if (action === "refine") {
      session.formId = `lookup-submit:${session.id}:${createDefaultSessionId()}`;
      return { status: "ok", action, formId: session.formId, search: { ...session.search } };
    }
    if (action === "submit") {
      if (session.formId !== interaction.customId) return { status: "invalid-form", action };
      delete session.formId;
      return { status: "ok", action, search: { ...session.search } };
    }
    if (action === "suggestion") {
      const search = session.suggestions[parsed.index];
      if (!search) return { status: "invalid-selection" };
      return { status: "ok", action, search: { ...search } };
    }
    const { start, end } = session.pages[session.pageIndex];
    const values = interaction.values;
    const reference = Array.isArray(values) && values.length === 1
      ? relatedChoices(session, start, end).get(values[0])
      : null;
    return reference ? { status: "ok", action, reference } : { status: "invalid-selection" };
  }

  function resolveButton(customId, context) {
    const parsed = parseCustomId(customId);
    if (!parsed) {
      return { status: "ignored" };
    }

    const resolved = resolveSession(parsed.sessionId, context);
    if (resolved.status !== "ok") {
      return resolved;
    }
    const { session } = resolved;

    session.pageIndex = Math.max(
      0,
      Math.min(
        session.totalPages - 1,
        session.pageIndex + (parsed.action === "next" ? 1 : -1),
      ),
    );
    return {
      status: "ok",
      action: parsed.action,
      pageNumber: session.pageIndex + 1,
      payload: renderSession(session),
    };
  }

  function resolveContextSelection(customId, selectedValue, context) {
    const parsed = parseContextCustomId(customId);
    if (!parsed) {
      return { status: "ignored" };
    }
    const resolved = resolveSession(parsed.sessionId, context);
    if (resolved.status !== "ok") {
      return resolved;
    }
    if (!CONTEXT_SELECTION_PATTERN.test(String(selectedValue ?? ""))) {
      return { status: "invalid-selection" };
    }

    const { session } = resolved;
    const resultIndex = Number(selectedValue);
    const { start, end } = session.pages[session.pageIndex];
    const result = session.results[resultIndex];
    if (
      resultIndex < start ||
      resultIndex >= end ||
      !hasIndexedYamlContext(result)
    ) {
      return { status: "invalid-selection" };
    }

    return {
      status: "ok",
      result,
      resultNumber: resultIndex + 1,
    };
  }

  return {
    createSession,
    createSuggestionRows,
    resolveSearchAction,
    isSearchAction(interaction) {
      return Boolean(parseSearchAction(interaction));
    },
    resolveButton,
    resolveContextSelection,
    isPaginationButton(interaction) {
      return Boolean(interaction?.isButton?.() && parseCustomId(interaction.customId));
    },
    isContextSelect(interaction) {
      return Boolean(
        interaction?.isStringSelectMenu?.() && parseContextCustomId(interaction.customId),
      );
    },
    getMaxResults() {
      return maxResults;
    },
    getSessionCount() {
      pruneExpired();
      return sessions.size;
    },
  };
}
