import { performance } from "node:perf_hooks";
import { MessageFlags } from "discord.js";
import { prepareGroundedEvidence } from "../aiSafety.js";
import { createFallbackGroundedAnswer } from "../groundedAi.js";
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
import {
  formatCommandUnavailableMessage,
  getCommandAvailability,
  hasRole,
} from "./context.js";
import { formatResultsMessage, truncateDiscordMessage } from "./results.js";

const MAX_RELATED_REFERENCES = 6;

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
}) {
  const availability = getCommandAvailability(context.plugin, canonicalSubcommand);
  if (availability !== "ready") {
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

  const keywordInput = interaction.options.getString("keyword", true);
  const fileInput = interaction.options.getString("file") ?? "";
  const mode = interaction.options.getString("mode") ?? "exact";
  const profile = context.plugin.profiles[canonicalSubcommand];
  const profileDefaultLimit = profile.defaultResultLimit ?? config.search.defaultResultLimit;
  const profileMaxResultLimit = profile.maxResultLimit ?? config.search.maxResultLimit;
  const limit = Math.min(interaction.options.getInteger("limit") ?? profileDefaultLimit, profileMaxResultLimit);
  const related = interaction.options.getBoolean("related") ?? false;
  const summary = interaction.options.getBoolean("summary") ?? false;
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
    `${context.plugin.id}:${canonicalSubcommand}:lookup`,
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

  if (!fileFilter.ok) {
    await logEvent(interaction, {
      subcommand,
      keyword,
      file: fileInput,
      mode,
      related,
      summary,
      outcome: "rejected",
      reason: fileFilter.reason,
      detectedContext: context.pluginId,
    });
    await interaction.reply({
      content: fileFilter.reason,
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

  if (summary) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  } else {
    await interaction.deferReply();
  }

  try {
    // A reload during Discord deferral invalidates the filtered entries and the LRU.
    if (dataChanged()) return interaction.editReply(DATA_CHANGED);
    const entries = fileFilter.filteredEntries;
    const synonyms = config.search.synonymsByPlugin?.[context.plugin.id] ?? {};
    const searchStartedAt = performance.now();
    let searchResult;
    let cacheStatus = "disabled";
    let cacheEvicted = false;
    try {
      const searchLimit = pagination?.getMaxResults?.() ?? config.search.paginationMaxResults ?? 100;
      const cachedSearch = searchCache.search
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

    if (!initialMatches.length) {
      const suggestions = suggestSearchQueries(keyword, entries, { limit: 3 });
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
      const suggestionText = suggestions.length
        ? `\nDid you mean: ${suggestions.map((suggestion) => `\`${sanitizeForDisplay(suggestion)}\``).join(", ")}?`
        : "";
      if (dataChanged()) return interaction.editReply(DATA_CHANGED);
      await interaction.editReply({
        content: `No ${profile.entryLabel ?? "entries"} matched \`${sanitizeForDisplay(keyword)}\` in the \`${context.plugin.label}\` \`${canonicalSubcommand}\` profile${fileFilter.normalizedFilter ? ` with file filter \`${sanitizeForDisplay(fileFilter.normalizedFilter)}\`` : ""}.${suggestionText}`,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const allowedSourceRoots = [
      ...(context.plugin.debugRoots ?? []),
      ...(config.sharedDebugRoots ?? []).flatMap((root) => root.directories ?? []),
    ];
    const sourceUrlFor = (relativePath, lineNumber) =>
      buildPinnedSourceUrl({
        enabled: config.search.sourceLinksEnabled,
        repositoryUrl: config.search.sourceRepositoryUrl,
        revision: runtimeInfo?.fullRevision,
        relativePath,
        lineNumber,
        allowedRoots: allowedSourceRoots,
      });
    const visibleResults = retainedMatches.map((item) => {
      const safeRelatedPath = (entry, { allowIndexedLogs = false } = {}) =>
        isSafeIndexedRelativePath(entry?.relativePath, allowedSourceRoots, {
          allowIndexedLogs,
        });
      const nearbyEntries =
        related && item.entry.sourceType !== "log" && safeRelatedPath(item.entry)
          ? findRelatedEntries(item.entry, entries)
          : [];
      const crossProfileReferences = related && resolveRelatedReferences
        ? resolveRelatedReferences({
            context,
            sourceProfileName: canonicalSubcommand,
            sourceEntry: item.entry,
            query: keyword,
            maxReferences: Math.max(1, MAX_RELATED_REFERENCES - nearbyEntries.length),
            isEntryAllowed(entry) {
              return safeRelatedPath(entry, { allowIndexedLogs: true });
            },
          }).filter(({ entry }) => safeRelatedPath(entry, { allowIndexedLogs: true }))
        : [];
      const displayContext = makeDisplayContext(
        item.entry,
        context.plugin.id,
        config.formatDisplayPath,
        {
          includeIndexedYamlContext: isSafeIndexedRelativePath(
            item.entry.relativePath,
            allowedSourceRoots,
          ),
        },
      );
      displayContext.sourceUrl = sourceUrlFor(item.entry.relativePath, item.entry.lineNumber);
      displayContext.related = [
        ...nearbyEntries.map((entry) => ({
          ...entry,
          sourceUrl: sourceUrlFor(item.entry.relativePath, entry.lineNumber),
        })),
        ...crossProfileReferences.map(({ profileName, entry }) => ({
          profileName,
          yamlPath: entry.yamlPath,
          lineNumber: entry.lineNumber,
          comments: entry.comments ?? [],
          sourceUrl: sourceUrlFor(entry.relativePath, entry.lineNumber),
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
      preferShortPath: canonicalSubcommand === "language",
      showFileHints: canonicalSubcommand === "config",
      layout: getResultLayout(canonicalSubcommand),
    };
    const hasExpandableResults = pagination?.hasExpandableResults?.(visibleResults) ?? false;
    const responsePayload =
      pagination && (visibleResults.length > 1 || hasExpandableResults)
        ? pagination.createSession({
            ownerId: interaction.user.id,
            guildId: interaction.guildId,
            channelId: interaction.channelId,
            pluginId: context.pluginId,
            cacheGeneration,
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
