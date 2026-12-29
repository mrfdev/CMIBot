import path from "node:path";
import { resolveFileFilter, validateQuery } from "../security.js";
import { isSafeIndexedRelativePath, listSafeIndexedFiles } from "./browse.js";

export const AUTOCOMPLETE_CHOICE_LIMIT = 25;
const DISCORD_CHOICE_TEXT_LIMIT = 100;
const MAX_KEYWORD_CANDIDATES = 20_000;
const UNSAFE_CHOICE_PATTERN = /[`@\u0000-\u001f\u007f]/;

function normalizeChoiceText(value) {
  const normalized = String(value ?? "").replace(/\s+/g, " ").trim();
  if (
    !normalized ||
    normalized.length > DISCORD_CHOICE_TEXT_LIMIT ||
    UNSAFE_CHOICE_PATTERN.test(normalized)
  ) {
    return "";
  }
  return normalized;
}

function normalizeForMatch(value) {
  return String(value ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

function compactForMatch(value) {
  return normalizeForMatch(value).replace(/[^a-z0-9]+/g, "");
}

function splitIdentifierWords(value) {
  return String(value ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .match(/[a-z0-9]+/gi) ?? [];
}

function collectKeywordCandidates(entries, security) {
  const candidates = new Map();

  function addCandidate(rawValue, priority) {
    const value = normalizeChoiceText(rawValue);
    if (!value) {
      return;
    }

    const identity = normalizeForMatch(value);
    const current = candidates.get(identity);
    if (current) {
      current.frequency += 1;
      current.priority = Math.max(current.priority, priority);
      return;
    }
    if (candidates.size >= MAX_KEYWORD_CANDIDATES || !validateQuery(value, security).ok) {
      return;
    }

    candidates.set(identity, {
      name: value,
      value,
      priority,
      frequency: 1,
      matchTerms: [identity, compactForMatch(value)],
    });
  }

  for (const entry of entries ?? []) {
    addCandidate(entry?.key, 4);
    addCandidate(entry?.yamlPath, 3);

    const leaf = String(entry?.yamlPath ?? "").split(".").at(-1);
    addCandidate(leaf, 2);

    const wordSources = new Set([entry?.key, leaf]);
    for (const source of wordSources) {
      for (const word of splitIdentifierWords(source)) {
        if (word.length >= 3) {
          addCandidate(word, 1);
        }
      }
    }
  }

  return [...candidates.values()];
}

function collectFileCandidates(entries, allowedRoots) {
  const listing = listSafeIndexedFiles(entries, {
    allowedRoots,
    maxFiles: 250,
  });

  return listing.files.flatMap((file) => {
    const value = normalizeChoiceText(file);
    if (!value || !resolveFileFilter(value, [{ relativePath: file }]).ok) {
      return [];
    }
    const baseName = path.posix.basename(value);
    return [{
      name: value,
      value,
      priority: 1,
      frequency: 1,
      matchTerms: [normalizeForMatch(value), normalizeForMatch(baseName)],
    }];
  });
}

function getMatchRank(candidate, focusedValue) {
  if (!focusedValue) {
    return 5;
  }

  const compactFocused = compactForMatch(focusedValue);
  let bestRank = Number.POSITIVE_INFINITY;
  for (const term of candidate.matchTerms) {
    if (term === focusedValue) {
      bestRank = Math.min(bestRank, 0);
    } else if (term.startsWith(focusedValue)) {
      bestRank = Math.min(bestRank, 1);
    } else if (term.split(/[^a-z0-9]+/).some((part) => part.startsWith(focusedValue))) {
      bestRank = Math.min(bestRank, 2);
    } else if (term.includes(focusedValue)) {
      bestRank = Math.min(bestRank, 3);
    } else if (compactFocused && compactForMatch(term).includes(compactFocused)) {
      bestRank = Math.min(bestRank, 4);
    }
  }
  return bestRank;
}

function compareRankedCandidates(left, right) {
  return (
    left.rank - right.rank ||
    right.candidate.priority - left.candidate.priority ||
    right.candidate.frequency - left.candidate.frequency ||
    left.candidate.name.length - right.candidate.name.length ||
    left.candidate.name.localeCompare(right.candidate.name, undefined, { sensitivity: "base" })
  );
}

export function buildAutocompleteIndex(entries, {
  allowedRoots = [],
  security = {},
  maximumKeywordLength = DISCORD_CHOICE_TEXT_LIMIT,
  fileFilter = "",
} = {}) {
  const queryRules = {
    queryMinLength: security.queryMinLength ?? 2,
    queryMaxLength: Math.min(maximumKeywordLength, security.queryMaxLength ?? DISCORD_CHOICE_TEXT_LIMIT),
    queryAllowlist: security.queryAllowlist ?? [],
    queryBlocklist: security.queryBlocklist ?? [],
  };
  const safeEntries = (entries ?? []).filter((entry) =>
    isSafeIndexedRelativePath(entry?.relativePath, allowedRoots, { allowIndexedLogs: !fileFilter }),
  );
  const scoped = resolveFileFilter(fileFilter, safeEntries);
  return {
    keyword: scoped.ok ? collectKeywordCandidates(scoped.filteredEntries, queryRules) : [],
    file: fileFilter ? [] : collectFileCandidates(safeEntries, allowedRoots),
  };
}

export function selectAutocompleteChoices(index, optionName, focusedValue, {
  limit = AUTOCOMPLETE_CHOICE_LIMIT,
} = {}) {
  const candidates = index?.[optionName];
  if (!Array.isArray(candidates)) {
    return [];
  }

  const focused = normalizeForMatch(focusedValue).slice(0, DISCORD_CHOICE_TEXT_LIMIT);
  const boundedLimit = Math.max(1, Math.min(AUTOCOMPLETE_CHOICE_LIMIT, Number(limit) || AUTOCOMPLETE_CHOICE_LIMIT));
  const selected = [];
  for (const candidate of candidates) {
    const item = { candidate, rank: getMatchRank(candidate, focused) };
    if (!Number.isFinite(item.rank)) {
      continue;
    }
    const insertionIndex = selected.findIndex(
      (existing) => compareRankedCandidates(item, existing) < 0,
    );
    if (insertionIndex < 0) {
      selected.push(item);
    } else {
      selected.splice(insertionIndex, 0, item);
    }
    if (selected.length > boundedLimit) {
      selected.pop();
    }
  }
  return selected.map(({ candidate }) => ({ name: candidate.name, value: candidate.value }));
}
