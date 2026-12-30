import { performance } from "node:perf_hooks";
import { MessageFlags } from "discord.js";
import { prepareGroundedEvidence } from "../aiSafety.js";
import { createFallbackGroundedAnswer } from "../groundedAi.js";
import { redactIndexedEvidence } from "../redaction.js";
import {
  lexicalSearchWithStats,
  orderMatchesForDisplay,
  suggestSearchQueries,
} from "../search.js";
import { resolveFileFilter, sanitizeForDisplay, validateQuery } from "../security.js";
import { buildPinnedSourceUrl } from "../sourceLinks.js";
import { findRelatedEntries, makeDisplayContext } from "../yamlIndex.js";
import { DATA_CHANGED, NO_MENTIONS, PRIMARY_COMMAND_NAME } from "./constants.js";
import { isSafeIndexedRelativePath } from "./browse.js";
import { createExpandedYamlContextPayload } from "./expandedContext.js";
import { formatSearchFilters } from "./refineSearch.js";
import {
  formatCommandUnavailableMessage,
  getCommandAvailability,
  hasRole,
} from "./context.js";
import { formatResultsMessage, formatSearchKeyword, truncateDiscordMessage } from "./results.js";

const MAX_RELATED_REFERENCES = 6;

const CATEGORY_LABELS = {
  command: "commands",
  config: "config",
  faq: "FAQs",
  language: "language files",
  material: "materials",
  permission: "permissions",
  placeholder: "placeholders",
  tabcomplete: "tab completions",
};

function validationMessage(reason, queryDebugErrors) {
  if (queryDebugErrors) {
    return reason;
  }

  return "That search was rejected by input validation. Please use a short, specific keyword or phrase.";
}

function getResultLayout(canonicalSubcommand) {
  switch (canonicalSubcommand) {
    case "material":
      return "materialList";
    case "faq":
    case "placeholder":
    case "tabcomplete":
    case "permission":
    case "command":
      return canonicalSubcommand;
    default:
      return "default";
  }
}

function lookupSources(config, plugin, runtimeInfo) {
  const allowedRoots = [
    ...(plugin.debugRoots ?? []),
    ...(config.sharedDebugRoots ?? []).flatMap((root) => root.directories ?? []),
  ];
  return {
    allowed(entry, allowIndexedLogs = false) {
      return isSafeIndexedRelativePath(entry?.relativePath, allowedRoots, { allowIndexedLogs });
    },
    safeEntries(entries) {
      const byPath = new Map();
      return entries.filter((entry) => {
        const path = entry.relativePath;
        if (!byPath.has(path)) byPath.set(path, this.allowed(entry, true));
        return byPath.get(path);
      });
    },
    url(relativePath, lineNumber) {
      return buildPinnedSourceUrl({
        enabled: config.search.sourceLinksEnabled,
        repositoryUrl: config.search.sourceRepositoryUrl,
        revision: runtimeInfo?.fullRevision,
        relativePath,
        lineNumber,
        allowedRoots,
      });
    },
  };
}

function findSearchAlternatives({ search, entries, sources, synonyms, plugin, searchCache }) {
  const { profileName, keyword, mode, file } = search;
  const bestMatch = (candidates, matchMode) =>
    lexicalSearchWithStats(keyword, candidates, { mode: matchMode, synonyms, limit: 1 }).matches[0];
  const alternatives = [];
  // A file filter can be lifted explicitly within config. Otherwise rank all other
  // ready categories together so a matching name takes priority over a mention.
  const targets = file ? [profileName] : Object.keys(CATEGORY_LABELS).filter((name) =>
    name !== profileName && plugin.profiles[name] && getCommandAvailability(plugin, name) === "ready",
  );
  const categories = targets.map((name) => ({
    name, entries: sources.safeEntries(searchCache.getEntries(plugin.id, name)),
  }));
  const match = bestMatch(categories.flatMap((category) => category.entries), mode);
  if (match) {
    const category = categories.find(({ entries }) => entries.includes(match.entry));
    alternatives.push({
      label: file ? "Search all config files" : `Search ${CATEGORY_LABELS[category.name]}`,
      search: { ...search, file: "", profileName: category.name },
      direct: match.namePriority > 0 && match.synonymPriority !== 1,
    });
  }
  if (mode !== "broad" && bestMatch(entries, "broad")) {
    alternatives.push({ label: "Try broad search", search: { ...search, mode: "broad" } });
  }
  return alternatives;
}

function noMatchHint(suggestions, alternatives, components) {
  if (!components.length && suggestions.length) {
    return `Did you mean: ${suggestions.map((value) => `\`${sanitizeForDisplay(value)}\``).join(", ")}?`;
  }
  if (!suggestions.length && !alternatives.length) {
    const tip = components.length ? "Use **Refine search** to shorten your keyword" : "Try a shorter keyword";
    return `${tip} or open \`/${PRIMARY_COMMAND_NAME} help\` for examples.`;
  }
  if (!suggestions.length) return "Choose a search below to see matches privately.";
  return alternatives.length
    ? "**Did you mean?** Pick a correction or try another search privately."
    : "**Did you mean?** Choose a correction to search privately.";
}

export function createRelatedEntryPayload({ reference, plugin, config, searchCache, runtimeInfo, attachmentSizeLimit }) {
  const { profileName, relativePath, lineNumber, yamlPath } = reference;
  const profile = plugin.profiles[profileName];
  const sources = lookupSources(config, plugin, runtimeInfo);
  if (!profile || getCommandAvailability(plugin, profileName) !== "ready" || !sources.allowed(reference, true)) {
    return null;
  }
  // Open the precise cached entry, even when another file has an identically named key.
  const entry = searchCache.getEntries(plugin.id, profileName).find((candidate) =>
    candidate.relativePath === relativePath && candidate.lineNumber === lineNumber && candidate.yamlPath === yamlPath,
  );
  if (!entry) return null;
  const result = makeDisplayContext(entry, plugin.id, config.formatDisplayPath, {
    includeIndexedYamlContext: sources.allowed(entry),
  });
  result.sourceUrl = sources.url(relativePath, lineNumber);
  if (result.indexedYamlContext) {
    return createExpandedYamlContextPayload(result, { attachmentSizeLimit });
  }
  result.snippet = redactIndexedEvidence(result.snippet).text.replaceAll("```", "``\u200b`");
  const content = formatResultsMessage(yamlPath, [result], 1, 1, "", [relativePath], {
    layout: getResultLayout(profileName),
    profile,
    showFileHints: profileName === "config",
  });
  return { content: truncateDiscordMessage(content), allowedMentions: NO_MENTIONS };
}

export async function handleSearchInteraction({
  interaction,
  subcommand,
  canonicalSubcommand,
  context,
  config,
  searchCache,
  aiEnabled,
  resolveAiService,
  cooldowns,
  logEvent,
  logRateLimitEvent,
  metrics,
  runtimeInfo,
  pagination,
  resolveRelatedReferences,
  retry,
}) {
  const availability = getCommandAvailability(context.plugin, canonicalSubcommand);
  const profile = context.plugin.profiles[canonicalSubcommand];
  if (availability !== "ready" || !profile) {
    await logEvent(interaction, {
      subcommand,
      outcome: "blocked",
      reason: availability,
      detectedContext: context.pluginId,
    });
    await interaction.reply({
      content: formatCommandUnavailableMessage(context.plugin, canonicalSubcommand, PRIMARY_COMMAND_NAME, availability),
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const request = retry ?? {
    keyword: interaction.options.getString("keyword", true),
    file: interaction.options.getString("file") ?? "",
    mode: interaction.options.getString("mode") ?? "exact",
    limit: interaction.options.getInteger("limit"),
    related: interaction.options.getBoolean("related") ?? false,
  };
  const { keyword: keywordInput, file: fileInput, mode, related } = request;
  const profileDefaultLimit = profile.defaultResultLimit ?? config.search.defaultResultLimit;
  const profileMaxResultLimit = profile.maxResultLimit ?? config.search.maxResultLimit;
  const limit = Math.min(request.limit ?? profileDefaultLimit, profileMaxResultLimit);
  const summary = !retry && interaction.options.getBoolean("summary") === true;
  const canUseAi = hasRole(interaction.member, { roleIds: config.discord.aiRoleIds });
  const validation = validateQuery(keywordInput, config.security);
  const keyword = validation.normalizedQuery;

  if (!validation.ok) {
    await logEvent(interaction, {
      subcommand,
      keyword,
      mode,
      related,
      summary,
      outcome: "rejected",
      reason: validation.reason,
      detectedContext: context.pluginId,
    });
    await interaction.reply({
      content: validationMessage(validation.reason, config.security.queryDebugErrors),
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const lookupCooldown = cooldowns.check(
    interaction.user.id,
    `${context.plugin.id}:${canonicalSubcommand}:${retry ? "retry" : "lookup"}`,
    config.security.lookupCooldownSeconds,
  );
  if (!lookupCooldown.allowed) {
    await logRateLimitEvent(interaction, `lookup:${interaction.user.id}:${context.plugin.id}:${canonicalSubcommand}`, {
      subcommand,
      keyword,
      mode,
      related,
      summary,
      outcome: "rejected",
      reason: `lookup-cooldown:${lookupCooldown.retryAfterSeconds}`,
      detectedContext: context.pluginId,
    });
    await interaction.reply({
      content: `Please wait ${lookupCooldown.retryAfterSeconds}s before running another lookup.`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  const cacheGeneration = searchCache.getGeneration?.() ?? 0;
  const dataChanged = () => (searchCache.getGeneration?.() ?? 0) !== cacheGeneration;
  const allProfileEntries = searchCache.getEntries(context.plugin.id, canonicalSubcommand);
  const fileFilter = resolveFileFilter(fileInput, allProfileEntries, {
    profileLabel:
      canonicalSubcommand === "config"
        ? `${context.plugin.label} config`
        : `${context.plugin.label} ${canonicalSubcommand}`,
  });

  const sources = lookupSources(config, context.plugin, runtimeInfo);
  const entries = retry ? sources.safeEntries(fileFilter.filteredEntries) : fileFilter.filteredEntries;
  if (!fileFilter.ok || (retry && fileInput && !entries.length)) {
    const reason = retry
      ? "Choose an indexed config file from `/lookup files` or clear the file field to search all config files."
      : fileFilter.reason;
    await logEvent(interaction, {
      subcommand,
      keyword,
      file: fileInput,
      mode,
      related,
      summary,
      outcome: "rejected",
      reason,
      detectedContext: context.pluginId,
    });
    await interaction.reply({
      content: reason,
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  if (summary && !canUseAi) {
    await logEvent(interaction, {
      subcommand,
      keyword,
      mode,
      related,
      summary,
      outcome: "denied",
      reason: "ai-role",
      detectedContext: context.pluginId,
    });
    await interaction.reply({
      content: aiEnabled
        ? "AI-backed options like `summary:true` are currently limited to the configured admin-only group."
        : "AI-backed options are currently disabled in bot config.",
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  if (summary && !aiEnabled) {
    await logEvent(interaction, {
      subcommand,
      keyword,
      mode,
      related,
      summary,
      outcome: "rejected",
      reason: "ai-disabled",
      detectedContext: context.pluginId,
    });
    await interaction.reply({
      content: "Local AI summaries are currently disabled in bot config.",
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  if (summary && aiEnabled) {
    const summaryCooldown = cooldowns.check(
      interaction.user.id,
      `${context.plugin.id}:${canonicalSubcommand}:summary`,
      config.security.summaryCooldownSeconds,
    );
    if (!summaryCooldown.allowed) {
      await logEvent(interaction, {
        subcommand,
        keyword,
        mode,
        related,
        summary,
        outcome: "rejected",
        reason: `summary-cooldown:${summaryCooldown.retryAfterSeconds}`,
        detectedContext: context.pluginId,
      });
      await interaction.reply({
        content: `Please wait ${summaryCooldown.retryAfterSeconds}s before requesting another AI summary.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }
  }

  if (summary || retry) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  } else {
    await interaction.deferReply();
  }

  try {
    // A reload during Discord deferral invalidates the filtered entries and the LRU.
    if (dataChanged()) return interaction.editReply(DATA_CHANGED);
    const session = {
      ownerId: interaction.user.id,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      pluginId: context.pluginId,
      cacheGeneration,
    };
    const synonyms = config.search.synonymsByPlugin?.[context.plugin.id] ?? {};
    const searchStartedAt = performance.now();
    let searchResult;
    let cacheStatus = "disabled";
    let cacheEvicted = false;
    try {
      const searchLimit = pagination?.getMaxResults?.() ?? config.search.paginationMaxResults ?? 100;
      // The shared result cache does not distinguish an additional safety filter.
      const cachedSearch = searchCache.search && entries.length === fileFilter.filteredEntries.length
        ? searchCache.search(context.plugin.id, canonicalSubcommand, keyword, {
            entries,
            fileFilter: fileFilter.normalizedFilter,
            limit: searchLimit,
            mode,
            synonyms,
          })
        : {
            result: lexicalSearchWithStats(keyword, entries, {
              limit: searchLimit,
              mode,
              synonyms,
            }),
            cacheStatus: "disabled",
            cacheEvicted: false,
          };
      searchResult = cachedSearch.result;
      cacheStatus = cachedSearch.cacheStatus;
      cacheEvicted = cachedSearch.cacheEvicted;
      metrics?.recordSearch({
        durationMs: performance.now() - searchStartedAt,
        outcome: searchResult.matches.length ? "success" : "empty",
        resultCount: Math.min(searchResult.matches.length, limit),
        candidateCount: searchResult.totalMatches,
        cacheStatus,
        cacheEvicted,
      });
    } catch (error) {
      metrics?.recordSearch({
        durationMs: performance.now() - searchStartedAt,
        outcome: "error",
      });
      throw error;
    }
    const lexicalMatches = searchResult.matches;
    const orderedMatches = orderMatchesForDisplay(lexicalMatches);
    const retainedMatches = orderedMatches.slice(
      0,
      pagination?.getMaxResults?.() ?? config.search.paginationMaxResults ?? 100,
    );
    const initialMatches = retainedMatches.slice(0, limit);
    const search = {
      profileName: canonicalSubcommand, keyword, file: fileFilter.normalizedFilter, mode, limit, related,
      refined: retry?.refined === true,
    };
    const filters = search.refined ? formatSearchFilters(search, context.plugin) : "";

    if (!initialMatches.length) {
      const safeEntries = retry ? entries : sources.safeEntries(entries);
      const alternatives = pagination?.createSuggestionRows
        ? findSearchAlternatives({ search, entries: safeEntries, sources, synonyms, plugin: context.plugin, searchCache })
        : [];
      // An existing name in another category or file is stronger evidence than a spelling guess.
      const suggestions = [];
      if (!alternatives.some((choice) => choice.direct)) {
        for (const value of suggestSearchQueries(keyword, safeEntries, { limit: 5 })) {
          if (!validateQuery(value, config.security).ok) continue;
          if (!lexicalSearchWithStats(value, safeEntries, { mode, synonyms, limit: 1 }).matches.length) continue;
          suggestions.push(value);
          if (suggestions.length === 3) break;
        }
      }
      await logEvent(interaction, {
        subcommand,
        keyword,
        file: fileFilter.normalizedFilter,
        mode,
        related,
        summary,
        synonymApplied: searchResult.synonymApplied,
        queryVariantCount: searchResult.queryVariantCount,
        suggestionCount: suggestions.length,
        outcome: "empty",
        detectedContext: context.pluginId,
      });
      if (dataChanged()) return interaction.editReply(DATA_CHANGED);
      const components = pagination?.createSuggestionRows?.({
        ...session,
        suggestions,
        search: safeEntries.length ? search : undefined,
        alternatives,
      }) ?? [];
      const fileHint = search.file ? ` in \`${sanitizeForDisplay(search.file)}\`` : "";
      const location = filters ? "" : `${fileHint} (\`${context.plugin.label}\` \`${canonicalSubcommand}\`)`;
      const hint = noMatchHint(suggestions, alternatives, components);
      await interaction.editReply({
        content: [
          filters,
          `No ${profile.entryLabel ?? "entries"} matched \`${formatSearchKeyword(keyword)}\`${location}.`,
          hint,
        ].filter(Boolean).join("\n"),
        ...(components.length ? { components } : {}),
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const isEntryAllowed = (entry, profileName) =>
      sources.allowed(entry, true) && getCommandAvailability(context.plugin, profileName) === "ready";
    const visibleResults = retainedMatches.map((item) => {
      const nearbyEntries =
        related && item.entry.sourceType !== "log" && sources.allowed(item.entry)
          ? findRelatedEntries(item.entry, entries)
          : [];
      const crossProfileReferences = related && resolveRelatedReferences && sources.allowed(item.entry, true)
        ? resolveRelatedReferences({
            context,
            sourceProfileName: canonicalSubcommand,
            sourceEntry: item.entry,
            query: keyword,
            maxReferences: Math.max(1, MAX_RELATED_REFERENCES - nearbyEntries.length),
            isEntryAllowed,
          }).filter(({ entry, profileName }) => isEntryAllowed(entry, profileName))
        : [];
      const displayContext = makeDisplayContext(
        item.entry,
        context.plugin.id,
        config.formatDisplayPath,
        {
          includeIndexedYamlContext: sources.allowed(item.entry),
        },
      );
      displayContext.sourceUrl = sources.url(item.entry.relativePath, item.entry.lineNumber);
      displayContext.related = [
        ...nearbyEntries.map((entry) => ({
          ...entry,
          sourceUrl: sources.url(item.entry.relativePath, entry.lineNumber),
        })),
        ...crossProfileReferences.map(({ profileName, entry }) => ({
          profileName,
          relativePath: entry.relativePath,
          yamlPath: entry.yamlPath,
          lineNumber: entry.lineNumber,
          comments: entry.comments ?? [],
          sourceUrl: sources.url(entry.relativePath, entry.lineNumber),
        })),
      ].slice(0, MAX_RELATED_REFERENCES);
      return displayContext;
    });
    const totalMentions = searchResult.totalMatches;
    const fileCount = searchResult.matchedFiles.length;
    let aiSummary = "";
    if (summary && canUseAi) {
      const evidence = prepareGroundedEvidence(
        initialMatches.map((item) => ({ ...item, profileName: canonicalSubcommand })),
        { config, plugin: context.plugin, runtimeInfo },
      );
      const service = await resolveAiService();
      if (dataChanged()) return interaction.editReply(DATA_CHANGED);
      const result = service
        ? await service.answer({ question: keyword, evidence, operation: "summary" })
        : createFallbackGroundedAnswer(evidence, "disabled");
      if (dataChanged()) return interaction.editReply(DATA_CHANGED);
      aiSummary = result.generated
        ? result.answer
        : "";
    }
    const allMatchedFiles = searchResult.matchedFiles;
    const formatOptions = {
      profile,
      filters,
      preferShortPath: canonicalSubcommand === "language",
      showFileHints: canonicalSubcommand === "config",
      layout: getResultLayout(canonicalSubcommand),
    };
    const canRefine = visibleResults.some((result) => sources.allowed(result, true));
    const responsePayload =
      pagination && (canRefine || visibleResults.length > 1)
        ? pagination.createSession({
            ...session,
            search: canRefine ? search : undefined,
            profileName: canonicalSubcommand,
            keyword,
            results: visibleResults,
            totalMentions,
            fileCount,
            aiSummary,
            allMatchedFiles,
            options: formatOptions,
            pageSize: limit,
          }).payload
        : {
            content: truncateDiscordMessage(
              formatResultsMessage(
                keyword,
                visibleResults.slice(0, limit),
                totalMentions,
                fileCount,
                aiSummary,
                allMatchedFiles,
                formatOptions,
              ),
            ),
            allowedMentions: NO_MENTIONS,
          };

    await logEvent(interaction, {
      subcommand,
      keyword,
      file: fileFilter.normalizedFilter,
      mode,
      related,
      summary,
      synonymApplied: searchResult.synonymApplied,
      queryVariantCount: searchResult.queryVariantCount,
      aiRequested: summary,
      outcome: "success",
      detectedContext: context.pluginId,
      resultCount: initialMatches.length,
      retainedResultCount: retainedMatches.length,
      relatedReferenceCount: visibleResults.reduce(
        (count, result) => count + (result.related?.length ?? 0),
        0,
      ),
      totalMentions,
      fileCount,
    });
    await interaction.editReply(dataChanged() ? DATA_CHANGED : responsePayload);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    await logEvent(interaction, {
      subcommand,
      keyword,
      mode,
      related,
      summary,
      outcome: "error",
      reason: message,
      detectedContext: context.pluginId,
    });
    await interaction.editReply({
      content: "The search could not be completed. Please try again.",
      allowedMentions: NO_MENTIONS,
    });
  }
}
