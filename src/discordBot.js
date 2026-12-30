import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { MessageFlags } from "discord.js";
import { createLazyAiResolver, isAiEnabled } from "./aiLoader.js";
import { writeAuditLog } from "./auditLog.js";
import { registerCommands } from "./discord/commands.js";
import {
  buildAutocompleteIndex,
  selectAutocompleteChoices,
} from "./discord/autocomplete.js";
import {
  NO_MENTIONS,
  PRIMARY_COMMAND_NAME,
  SUPPORTED_COMMAND_NAMES,
} from "./discord/constants.js";
import {
  getCommandAvailability,
  hasRole,
  resolveCanonicalSubcommand,
  resolveChannelContext,
} from "./discord/context.js";
import { formatDebugMessage } from "./discord/debug.js";
import {
  formatIndexedCategoriesMessage,
  formatIndexedFilesMessage,
  listSafeIndexedFiles,
} from "./discord/browse.js";
import { createHelpPayload, isHelpSelection, resolveHelpSelection } from "./discord/help.js";
import { formatHealthMessage } from "./discord/health.js";
import {
  formatAiStatusMessage,
  handleAskInteraction,
} from "./discord/aiInteraction.js";
import { createExpandedYamlContextPayload } from "./discord/expandedContext.js";
import { createResultPagination } from "./discord/pagination.js";
import { createRefinementModal, readRefinement } from "./discord/refineSearch.js";
import {
  enforceDiscordMessageBatch,
  formatLangStatsOnlyMessage,
  formatReloadMessage,
  formatStatsMessage,
  splitDiscordMessages,
  truncateDiscordMessage,
} from "./discord/results.js";
import { createRelatedEntryPayload, handleSearchInteraction } from "./discord/searchInteraction.js";
import {
  createSafeInteractionListener,
  reloadServicesAtomically,
  reportUnexpectedInteractionError,
  resolveReloadScope,
} from "./discord/safety.js";
import {
  createCooldownManager,
  createSlidingWindowRateLimiter,
} from "./security.js";
import { sanitizeLogText, serviceLogger } from "./logger.js";
import { createRelatedReferenceIndex } from "./relatedReferences.js";
import { formatVersionChanges } from "./versionChanges.js";
import {
  formatLatestVersionMessages,
  formatPublicLatestVersions,
} from "./versionCatalog.js";

export { registerCommands } from "./discord/commands.js";
export { formatHelpMessage } from "./discord/help.js";
export { splitDiscordMessages } from "./discord/results.js";
export {
  createSafeInteractionListener,
  reloadServicesAtomically,
  resolveReloadScope,
} from "./discord/safety.js";

export function createInteractionHandler(config, searchCache, versionService, dependencies = {}) {
  const logger = dependencies.logger ?? serviceLogger;
  const metrics = dependencies.metrics;
  const createRequestId = dependencies.createRequestId ?? randomUUID;
  const monotonicNow = dependencies.monotonicNow ?? (() => performance.now());
  const aiEnabled = isAiEnabled(config.ai);
  const resolveAiService = createLazyAiResolver(config.ai, {
    loadAiModule: dependencies.loadAiModule,
    logger,
    metrics,
    workspaceRoot: config.workspaceRoot,
    fetchImpl: dependencies.aiFetch,
    provider: dependencies.aiProvider,
    usageLedger: dependencies.aiUsageLedger,
  });
  const cooldowns = createCooldownManager();
  const rateLimiter = createSlidingWindowRateLimiter();
  const interactionRateLimiter = createSlidingWindowRateLimiter();
  const testOverrides = new Map();
  const requestMetadata = new WeakMap();
  const pagination = dependencies.pagination ?? createResultPagination(config.search);
  const autocompleteIndexes = new Map();
  const relatedReferenceIndexes = new Map();
  let autocompleteGeneration = -1;
  let relatedReferenceGeneration = -1;
  let reloadInProgress = false;
  let activeInteractiveRequests = 0;

  function getAutocompleteIndex(context, profileName, fileFilter = "") {
    const generation = searchCache.getGeneration?.() ?? 0;
    if (generation !== autocompleteGeneration) {
      autocompleteIndexes.clear();
      autocompleteGeneration = generation;
    }

    // Bound the cache to the full profile and its most recent file selection.
    const cacheKey = `${context.plugin.id}:${profileName}:${fileFilter ? "file" : "all"}`;
    const cached = autocompleteIndexes.get(cacheKey);
    if (cached?.fileFilter !== fileFilter) {
      const entries = searchCache.getEntries(context.plugin.id, profileName);
      const allowedRoots = [
        ...(context.plugin.debugRoots ?? []),
        ...(config.sharedDebugRoots ?? []).flatMap((root) => root.directories ?? []),
      ];
      const index = buildAutocompleteIndex(entries, {
        allowedRoots,
        security: config.security,
        fileFilter,
      });
      autocompleteIndexes.set(cacheKey, { fileFilter, index });
      return index;
    }
    return cached.index;
  }

  function getRelatedReferenceIndex(context) {
    const generation = searchCache.getGeneration?.() ?? 0;
    if (generation !== relatedReferenceGeneration) {
      relatedReferenceIndexes.clear();
      relatedReferenceGeneration = generation;
    }

    const cacheKey = context.plugin.id;
    let index = relatedReferenceIndexes.get(cacheKey);
    if (!index) {
      const entriesByProfile = Object.fromEntries(
        Object.keys(context.plugin.profiles).map((profileName) => [
          profileName,
          searchCache.getEntries(context.plugin.id, profileName),
        ]),
      );
      index = createRelatedReferenceIndex(entriesByProfile);
      relatedReferenceIndexes.set(cacheKey, index);
    }
    return index;
  }

  async function respondToAutocomplete(interaction, choices) {
    try {
      await interaction.respond(choices);
    } catch {
      logger.warn("discord.autocomplete_response_failed", { responded: false });
    }
  }

  function hasInteractiveAccess(interaction) {
    const { guildId, allowedChannelIds, allowedRoleIds, adminRoleIds, aiRoleIds } = config.discord;
    const roleIds = isHelpSelection(interaction)
      ? allowedRoleIds.concat(adminRoleIds, aiRoleIds)
      : allowedRoleIds;
    return (
      interaction.guildId === guildId &&
      allowedChannelIds.includes(interaction.channelId) &&
      Boolean(interaction.member) &&
      hasRole(interaction.member, { roleIds })
    );
  }

  async function rejectInteractiveRequest(interaction, type, content) {
    if (type === "autocomplete") {
      await respondToAutocomplete(interaction, []);
      return;
    }
    await interaction.reply({
      content,
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS,
    });
  }

  async function acquireInteractiveBudget(interaction, type) {
    const sharedAccess = hasInteractiveAccess(interaction);
    const windowSeconds = config.security.interactionRateWindowSeconds ?? 10;
    const rules = [
      {
        key: `interaction:user:${interaction.user?.id ?? "unknown"}`,
        scope: "user",
        maxRequests: config.security.interactionUserRateLimit,
        windowSeconds,
      },
    ];
    if (sharedAccess) {
      rules.push(
        {
          key: `interaction:channel:${interaction.channelId}`,
          scope: "channel",
          maxRequests: config.security.interactionChannelRateLimit,
          windowSeconds,
        },
        {
          key: "interaction:global",
          scope: "global",
          maxRequests: config.security.interactionGlobalRateLimit,
          windowSeconds,
        },
      );
    }

    const rateLimit = interactionRateLimiter.checkMany(rules);
    if (!rateLimit.allowed) {
      await rejectInteractiveRequest(
        interaction,
        type,
        `You are using bot controls too quickly. Try again in ${rateLimit.retryAfterSeconds}s.`,
      );
      return null;
    }

    const maximumConcurrent = Number(config.security.interactionMaxConcurrent) || 0;
    if (sharedAccess && maximumConcurrent > 0) {
      if (activeInteractiveRequests >= maximumConcurrent) {
        await rejectInteractiveRequest(
          interaction,
          type,
          "The bot is temporarily handling too many interactive requests. Try again shortly.",
        );
        return null;
      }
      activeInteractiveRequests += 1;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          activeInteractiveRequests = Math.max(0, activeInteractiveRequests - 1);
        }
      };
    }
    return () => {};
  }

  async function handleAutocompleteInteraction(interaction) {
    let choices = [];
    try {
      const allowedRequest =
        SUPPORTED_COMMAND_NAMES.has(interaction.commandName) &&
        interaction.guildId === config.discord.guildId &&
        config.discord.allowedChannelIds.includes(interaction.channelId) &&
        hasRole(interaction.member, { roleIds: config.discord.allowedRoleIds });

      if (allowedRequest) {
        const subcommand = interaction.options.getSubcommand();
        const canonicalSubcommand = resolveCanonicalSubcommand(subcommand);
        const context = resolveChannelContext(interaction.channelId, config, testOverrides);
        const focused = interaction.options.getFocused(true);
        const optionName = focused?.name;
        const optionIsSupported =
          optionName === "keyword" ||
          (optionName === "file" && canonicalSubcommand === "config");

        if (
          context.plugin &&
          optionIsSupported &&
          context.plugin.profiles?.[canonicalSubcommand] &&
          getCommandAvailability(context.plugin, canonicalSubcommand) === "ready"
        ) {
          const fileFilter = canonicalSubcommand === "config" && optionName === "keyword"
            ? interaction.options.getString?.("file") ?? ""
            : "";
          const index = getAutocompleteIndex(context, canonicalSubcommand, fileFilter);
          choices = selectAutocompleteChoices(index, optionName, focused.value);
        }
      }
    } catch {
      logger.warn("discord.autocomplete_unavailable", { resolved: false });
      choices = [];
    }

    await respondToAutocomplete(interaction, choices);
  }

  function logEvent(interaction, payload) {
    // Retries can originate from a private summary. Keep even cooldown denials aggregate-only.
    if (pagination.isSearchAction?.(interaction)) {
      return logger.info("discord.suggestion_search", { outcome: payload.outcome });
    }
    const request = requestMetadata.get(interaction);
    if (request && payload.outcome) {
      request.outcome = payload.outcome;
    }
    // Include only aggregate-safe fields for AI commands, even on denial or failure.
    const details = request?.privateAi || payload.summary
      ? {
          subcommand: request?.subcommand,
          outcome: payload.outcome,
          questionLength: payload.questionLength,
          evidenceCount: payload.evidenceCount,
          aiGenerated: payload.aiGenerated,
          aiProvider: payload.aiProvider,
          aiReady: payload.aiReady,
        }
      : {
          guildId: interaction.guildId,
          channelId: interaction.channelId,
          userId: interaction.user.id,
          userTag: interaction.user.tag,
          ...payload,
          ...(payload.reason ? { reason: sanitizeLogText(payload.reason) } : {}),
        };
    return writeAuditLog(
      config.workspaceRoot,
      config.security.auditLogPath,
      {
        timestamp: new Date().toISOString(),
        commandName: interaction.commandName,
        requestId: request?.requestId ?? "untracked",
        elapsedMs: request ? Math.max(0, Math.round(monotonicNow() - request.startedAt)) : 0,
        ...details,
      },
      {
        maxBytes: config.security.auditLogMaxBytes,
        maxFiles: config.security.auditLogMaxFiles,
      },
    );
  }

  async function logRateLimitEvent(interaction, auditKey, payload) {
    const auditCooldown = cooldowns.check(
      "rate-limit-audit",
      auditKey,
      config.security.rateLimitAuditCooldownSeconds ?? 30,
    );
    if (auditCooldown.allowed) {
      await logEvent(interaction, payload);
    }
  }

  function isResultControl(interaction) {
    return pagination.isPaginationButton(interaction) ||
      pagination.isContextSelect(interaction) ||
      pagination.isSearchAction?.(interaction);
  }

  function sharedCommandRules(channelId) {
    const windowSeconds = config.security.commandRateWindowSeconds;
    return [
      { key: `channel:${channelId}`, scope: "channel", maxRequests: config.security.commandChannelRateLimit, windowSeconds },
      { key: "global", scope: "global", maxRequests: config.security.commandGlobalRateLimit, windowSeconds },
    ];
  }

  async function handleResultControl(interaction) {
    const context = resolveChannelContext(interaction.channelId, config, testOverrides);
    const access = {
      userId: interaction.user?.id,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      pluginId: context.pluginId,
      cacheGeneration: searchCache.getGeneration?.() ?? 0,
      hasAccess: Boolean(context.plugin && interaction.user?.id && hasInteractiveAccess(interaction)),
    };
    let result;
    let payload;
    if (pagination.isPaginationButton(interaction)) {
      result = pagination.resolveButton(interaction.customId, access);
      logger.info("discord.pagination_action", {
        status: result.status,
        action: result.action ?? "none",
        pageNumber: result.pageNumber ?? 0,
      });
      if (result.status === "ok") return interaction.update(result.payload);
    } else if (pagination.isContextSelect(interaction)) {
      result = pagination.resolveContextSelection(interaction.customId, interaction.values?.[0], access);
      logger.info("discord.context_expansion", {
        status: result.status,
        resultNumber: result.resultNumber ?? 0,
      });
      if (result.status === "ok") {
        payload = createExpandedYamlContextPayload(result.result, { attachmentSizeLimit: interaction.attachmentSizeLimit });
      }
    } else {
      result = pagination.resolveSearchAction(interaction, access);
      logger.info("discord.lookup_action", { status: result.status, action: result.action ?? "none" });
      if (result.status === "invalid-form") {
        return rejectInteractiveRequest(interaction, "component", "This form is no longer valid. Choose **Refine search** again on the original lookup.");
      }
      if (result.status === "ok" && (result.action === "refine" || result.action === "submit")) {
        const { profileName } = result.search;
        const profile = context.plugin.profiles[profileName];
        if (!profile || getCommandAvailability(context.plugin, profileName) !== "ready") {
          return rejectInteractiveRequest(interaction, "component", "This search category is no longer available.");
        }
        if (result.action === "refine") {
          return interaction.showModal(createRefinementModal(result.formId, result.search, context.plugin, config));
        }
        result.search = readRefinement(interaction.fields, profileName, profile.maxResultLimit ?? config.search.maxResultLimit);
        if (!result.search) {
          return rejectInteractiveRequest(interaction, "component", "Those filters are invalid. Open Refine search and try again.");
        }
      }
      if (result.search && result.status === "ok") {
        // A retry starts a real search and also counts against the slash command budgets.
        const budget = rateLimiter.checkMany([
          {
            key: `user:${interaction.user.id}`,
            scope: "user",
            maxRequests: config.security.commandUserRateLimit,
            windowSeconds: config.security.commandRateWindowSeconds,
          },
          ...sharedCommandRules(interaction.channelId),
        ]);
        if (!budget.allowed) {
          return rejectInteractiveRequest(interaction, "component", `Too many lookups. Try again in ${budget.retryAfterSeconds}s.`);
        }
        return runSearch(interaction, context, result.search.profileName, result.search);
      }
      if (result.action === "related" && result.status === "ok") {
        payload = createRelatedEntryPayload({
          reference: result.reference,
          plugin: context.plugin,
          config,
          searchCache,
          runtimeInfo: dependencies.runtimeInfo,
          attachmentSizeLimit: interaction.attachmentSizeLimit,
        });
      }
    }
    if (payload) return interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
    const content =
      result.status === "unauthorized"
        ? "These result controls belong to the support member who ran the lookup."
        : result.status === "stale"
          ? "The lookup cache changed after these results were created. Run the lookup again."
          : result.status === "invalid-context"
            ? "These result controls are not valid in this channel or plugin context."
            : "These result controls expired or are no longer valid. Run the lookup again for fresh results.";
    return rejectInteractiveRequest(interaction, "component", content);
  }

  async function handleInteraction(interaction) {
    if (interaction.isAutocomplete?.()) {
      const release = await acquireInteractiveBudget(interaction, "autocomplete");
      if (!release) {
        return;
      }
      try {
        await handleAutocompleteInteraction(interaction);
      } finally {
        release();
      }
      return;
    }

    if (isHelpSelection(interaction)) {
      const release = await acquireInteractiveBudget(interaction, "component");
      if (!release) {
        return;
      }
      try {
        const context = resolveChannelContext(interaction.channelId, config, testOverrides);
        const payload = resolveHelpSelection(config, interaction, context);
        if (payload) {
          await interaction.update(payload);
        } else {
          await rejectInteractiveRequest(
            interaction,
            "component",
            "This help menu is unavailable. Run `/lookup help` again.",
          );
        }
      } finally {
        release();
      }
      return;
    }

    if (isResultControl(interaction)) {
      const release = await acquireInteractiveBudget(interaction, "component");
      if (!release) return;
      try {
        await handleResultControl(interaction);
      } finally {
        release();
      }
      return;
    }

    if (!interaction.isChatInputCommand() || !SUPPORTED_COMMAND_NAMES.has(interaction.commandName)) {
      return;
    }

    if (interaction.guildId !== config.discord.guildId) {
      await interaction.reply({
        content: "This bot is locked to a different Discord server.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const subcommand = interaction.options.getSubcommand();
    const canonicalSubcommand = resolveCanonicalSubcommand(subcommand);
    let context = resolveChannelContext(interaction.channelId, config, testOverrides);

    const userRateLimit = rateLimiter.check(
      `user:${interaction.user.id}`,
      config.security.commandUserRateLimit,
      config.security.commandRateWindowSeconds,
      "user",
    );
    if (!userRateLimit.allowed) {
      await logRateLimitEvent(interaction, `user:${interaction.user.id}`, {
        subcommand,
        outcome: "rejected",
        reason: `user-rate-limit:${userRateLimit.retryAfterSeconds}`,
        detectedContext: context.pluginId || "unknown",
      });
      await interaction.reply({
        content: `You are sending bot commands too quickly. Try again in ${userRateLimit.retryAfterSeconds}s.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (!config.discord.allowedChannelIds.includes(interaction.channelId)) {
      await interaction.reply({
        content: "This command can only be used in a configured support or test channel.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (canonicalSubcommand === "debug") {
      if (!hasRole(interaction.member, { roleIds: config.discord.adminRoleIds })) {
        await logEvent(interaction, {
          subcommand,
          outcome: "denied",
          reason: "debug-role",
          detectedContext: context.pluginId || "unknown",
        });
        await interaction.reply({
          content: "Only the configured admin role can use the debug command.",
          flags: MessageFlags.Ephemeral,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      const debugCooldown = cooldowns.check("global", "admin:debug", config.security.debugCooldownSeconds);
      if (!debugCooldown.allowed) {
        await logRateLimitEvent(interaction, "admin:debug", {
          subcommand,
          outcome: "rejected",
          reason: `debug-cooldown:${debugCooldown.retryAfterSeconds}`,
          detectedContext: context.pluginId || "unknown",
        });
        await interaction.reply({
          content: `Debug diagnostics were just generated. Try again in ${debugCooldown.retryAfterSeconds}s.`,
          flags: MessageFlags.Ephemeral,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      const requestedContext = interaction.options.getString("context") ?? "";

      if (requestedContext) {
        if (!context.isTestChannel) {
          await interaction.reply({
            content: "Context overrides can only be changed from a configured test channel.",
            flags: MessageFlags.Ephemeral,
            allowedMentions: NO_MENTIONS,
          });
          return;
        }

        if (requestedContext === "auto") {
          testOverrides.delete(interaction.channelId);
        } else {
          testOverrides.set(interaction.channelId, requestedContext);
        }

        context = resolveChannelContext(interaction.channelId, config, testOverrides);
      }

      await logEvent(interaction, {
        subcommand,
        outcome: "success",
        detectedContext: context.pluginId || "unknown",
        channelType: context.channelType,
        override: context.overridePluginId || "auto",
      });
      await interaction.reply({
        content: truncateDiscordMessage(
          await formatDebugMessage(interaction, context, config, searchCache, versionService, testOverrides),
        ),
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (canonicalSubcommand === "health") {
      if (!hasRole(interaction.member, { roleIds: config.discord.adminRoleIds })) {
        await logEvent(interaction, {
          subcommand,
          outcome: "denied",
          reason: "health-role",
          detectedContext: context.pluginId || "unknown",
        });
        await interaction.reply({
          content: "Only the configured admin role can use the health command.",
          flags: MessageFlags.Ephemeral,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      await logEvent(interaction, {
        subcommand,
        outcome: "success",
        detectedContext: context.pluginId || "unknown",
      });
      await interaction.reply({
        content: truncateDiscordMessage(
          formatHealthMessage({
            config,
            searchCache,
            versionService,
            client: dependencies.client ?? interaction.client,
            metrics,
            runtimeInfo: dependencies.runtimeInfo,
            serviceLogs: dependencies.serviceLogs,
            startupState: dependencies.startupState,
          }),
        ),
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (canonicalSubcommand === "ai-status") {
      if (!hasRole(interaction.member, { roleIds: config.discord.adminRoleIds })) {
        await logEvent(interaction, {
          subcommand,
          outcome: "denied",
          reason: "ai-status-role",
          detectedContext: context.pluginId || "unknown",
        });
        await interaction.reply({
          content: "Only the configured admin role can use the local AI status command.",
          flags: MessageFlags.Ephemeral,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const service = await resolveAiService();
      const status = service
        ? await service.getStatus()
        : {
            mode: "zero-cost-local-only",
            enabled: false,
            providerReady: false,
            providerReason: "disabled",
            fallbackReady: true,
            externalProvidersEnabled: false,
            paidBudgetUsd: 0,
            busy: false,
            usage: null,
          };
      await logEvent(interaction, {
        subcommand,
        outcome: "success",
        aiReady: status.providerReady,
        detectedContext: context.pluginId || "unknown",
      });
      await interaction.editReply({
        content: formatAiStatusMessage(status),
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (canonicalSubcommand === "alerts-test") {
      if (!hasRole(interaction.member, { roleIds: config.discord.adminRoleIds })) {
        await logEvent(interaction, {
          subcommand,
          outcome: "denied",
          reason: "alerts-test-role",
          detectedContext: context.pluginId || "unknown",
        });
        await interaction.reply({
          content: "Only the configured admin role can use the alert test command.",
          flags: MessageFlags.Ephemeral,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      const testCooldown = cooldowns.check(
        "global",
        "admin:alerts-test",
        config.security.debugCooldownSeconds ?? 30,
      );
      if (!testCooldown.allowed) {
        await logRateLimitEvent(interaction, "admin:alerts-test", {
          subcommand,
          outcome: "rejected",
          reason: `alerts-test-cooldown:${testCooldown.retryAfterSeconds}`,
          detectedContext: context.pluginId || "unknown",
        });
        await interaction.reply({
          content: `An alert test was just requested. Try again in ${testCooldown.retryAfterSeconds}s.`,
          flags: MessageFlags.Ephemeral,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      let result;
      try {
        result =
          typeof dependencies.attentionMonitor?.sendTestAlert === "function"
            ? await dependencies.attentionMonitor.sendTestAlert()
            : { status: "unavailable" };
      } catch (error) {
        logger.warn("attention.test_command_failed", { errorName: error?.name || "Error" });
        result = { status: "error" };
      }

      await logEvent(interaction, {
        subcommand,
        outcome:
          result.status === "sent" ? "success" : result.status === "disabled" ? "rejected" : "error",
        reason: result.status === "sent" ? undefined : `alerts-test-${result.status}`,
        detectedContext: context.pluginId || "unknown",
      });
      const content =
        result.status === "sent"
          ? "Test alert delivered to the configured private admin alert channel."
          : result.status === "disabled"
            ? "Admin alerts are not configured, so no test message was sent."
            : "The test alert could not be delivered. Check the configured channel and the bot's permissions.";
      await interaction.editReply({ content, allowedMentions: NO_MENTIONS });
      return;
    }

    if (canonicalSubcommand === "help") {
      await logEvent(interaction, {
        subcommand,
        outcome: "help",
        detectedContext: context.pluginId || "unknown",
      });
      await interaction.reply({
        ...createHelpPayload(config, interaction.member, context),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!context.plugin) {
      await interaction.reply({
        content: "This allowed channel does not map to a plugin context yet.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (canonicalSubcommand === "reload") {
      if (!hasRole(interaction.member, { roleIds: config.discord.adminRoleIds })) {
        await logEvent(interaction, {
          subcommand,
          outcome: "denied",
          reason: "reload-role",
          detectedContext: context.pluginId,
        });
        await interaction.reply({
          content: "Only the configured admin role can use the reload command.",
          flags: MessageFlags.Ephemeral,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      if (reloadInProgress) {
        await logRateLimitEvent(interaction, "admin:reload-in-progress", {
          subcommand,
          outcome: "rejected",
          reason: "reload-in-progress",
          detectedContext: context.pluginId,
        });
        await interaction.reply({
          content: "A cache reload is already in progress. Please wait for it to finish.",
          flags: MessageFlags.Ephemeral,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      const reloadCooldown = cooldowns.check(
        "global",
        "admin:reload",
        config.security.reloadCooldownSeconds,
      );
      if (!reloadCooldown.allowed) {
        await logRateLimitEvent(interaction, "admin:reload", {
          subcommand,
          outcome: "rejected",
          reason: `reload-cooldown:${reloadCooldown.retryAfterSeconds}`,
          detectedContext: context.pluginId,
        });
        await interaction.reply({
          content: `The cache was reloaded recently. Try again in ${reloadCooldown.retryAfterSeconds}s.`,
          flags: MessageFlags.Ephemeral,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      reloadInProgress = true;
      try {
        let reloadScope;
        try {
          reloadScope = resolveReloadScope(
            config,
            context.pluginId,
            interaction.options.getString?.("plugin") ?? "",
            interaction.options.getString?.("profile") ?? "",
            interaction.options.getBoolean?.("force") ?? false,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : "The requested reload scope is invalid.";
          await logEvent(interaction, {
            subcommand,
            outcome: "rejected",
            reason: "invalid-reload-scope",
            detectedContext: context.pluginId,
          });
          await interaction.reply({
            content: message,
            flags: MessageFlags.Ephemeral,
            allowedMentions: NO_MENTIONS,
          });
          return;
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        let reloadResult;
        const reloadStartedAt = monotonicNow();
        const reloadScopeType = reloadScope.pluginId
          ? reloadScope.profileName
            ? "profile"
            : "plugin"
          : "all";
        try {
          reloadResult = await reloadServicesAtomically(searchCache, versionService, reloadScope);
        } catch (error) {
          metrics?.recordReload({
            durationMs: monotonicNow() - reloadStartedAt,
            outcome: "error",
            scope: reloadScopeType,
          });
          const message = error instanceof Error ? error.message : "Unknown error";
          const requestId = requestMetadata.get(interaction)?.requestId ?? "untracked";
          await logEvent(interaction, {
            subcommand,
            outcome: "error",
            reason: message,
          });
          logger.error("cache.reload.failed", {
            requestId,
            scope: reloadScope.pluginId ? (reloadScope.profileName ? "profile" : "plugin") : "all",
            pluginId: reloadScope.pluginId ?? "all",
            profileName: reloadScope.profileName || "all",
            error,
          });
          await interaction.editReply({
            content: `The reload failed safely, so the existing cache and version snapshots remain active. Request ID: \`${requestId}\`.`,
            allowedMentions: NO_MENTIONS,
          });
          return;
        }

        const { summary, versionSnapshot, scope } = reloadResult;
        metrics?.recordReload({
          durationMs: monotonicNow() - reloadStartedAt,
          outcome: "success",
          scope: scope.type,
        });
        await logEvent(interaction, {
          subcommand,
          outcome: "success",
          reloadScope: scope.type,
          pluginId: scope.pluginId ?? "all",
          profileName: scope.profileName || "all",
          forceRebuild: scope.forceRebuild === true,
          totalEntries: summary.totalEntries,
          totalFiles: summary.totalFiles,
        });
        logger.info("cache.reload.completed", {
          requestId: requestMetadata.get(interaction)?.requestId,
          scope: scope.type,
          pluginId: scope.pluginId ?? "all",
          profileName: scope.profileName || "all",
          forceRebuild: scope.forceRebuild === true,
          totalEntries: summary.totalEntries,
          totalFiles: summary.totalFiles,
          versionChecksRefreshed: scope.type === "all",
          versionCheckErrors: versionSnapshot.errorCount ?? 0,
        });
        const scopeMessage =
          scope.type === "all"
            ? "Version catalog and upstream checks refreshed."
            : scope.type === "profile"
              ? `Only the ${config.plugins[scope.pluginId].label} ${scope.profileName} profile was refreshed; version data was left unchanged.`
              : `Only the ${config.plugins[scope.pluginId].label} context was refreshed; version data was left unchanged.`;
        const derivedActivity = summary.derivedIndexActivity;
        const forceFailureNote = derivedActivity?.writeFailures
          ? `; ${derivedActivity.writeFailures} artifact writes failed`
          : "";
        const forceMessage = scope.forceRebuild
          ? `Derived indexes were rebuilt directly from source (${derivedActivity?.rebuilds ?? 0} profiles rebuilt; ${derivedActivity?.artifactsWritten ?? 0} private artifacts replaced${forceFailureNote}); source files were not modified.`
          : "";
        const reloadMessages = splitDiscordMessages(
          `${formatReloadMessage(summary)}\n${scopeMessage}${forceMessage ? `\n${forceMessage}` : ""}`,
        );
        await interaction.editReply({
          content: reloadMessages[0],
          allowedMentions: NO_MENTIONS,
        });
        for (const message of reloadMessages.slice(1)) {
          await interaction.followUp({
            content: message,
            flags: MessageFlags.Ephemeral,
            allowedMentions: NO_MENTIONS,
          });
        }
        void dependencies.attentionMonitor?.checkNow();
      } finally {
        reloadInProgress = false;
      }
      return;
    }

    const hasLookupRole = hasRole(interaction.member, { roleIds: config.discord.allowedRoleIds });
    const hasAiRole = hasRole(interaction.member, { roleIds: config.discord.aiRoleIds });
    if (!hasLookupRole && !(canonicalSubcommand === "ask" && hasAiRole)) {
      await logEvent(interaction, {
        subcommand,
        outcome: "denied",
        reason: "lookup-role",
        detectedContext: context.pluginId,
      });
      await interaction.reply({
        content: "You do not have one of the allowed support roles for this command.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    const sharedRateLimit = rateLimiter.checkMany(sharedCommandRules(interaction.channelId));
    if (!sharedRateLimit.allowed) {
      const isChannelLimit = sharedRateLimit.scope === "channel";
      await logRateLimitEvent(
        interaction,
        isChannelLimit ? `channel:${interaction.channelId}` : "global",
        {
          subcommand,
          outcome: "rejected",
          reason: `${sharedRateLimit.scope}-rate-limit:${sharedRateLimit.retryAfterSeconds}`,
          detectedContext: context.pluginId,
        },
      );
      await interaction.reply({
        content: isChannelLimit
          ? `This channel is receiving too many bot requests. Try again in ${sharedRateLimit.retryAfterSeconds}s.`
          : `The bot is temporarily handling too many requests. Try again in ${sharedRateLimit.retryAfterSeconds}s.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (canonicalSubcommand === "latest") {
      const scope = interaction.options.getString("scope") ?? "context";
      const publicResponse = interaction.options.getBoolean("public") ?? false;
      const includeChanges = interaction.options.getBoolean("changes") ?? false;

      if (publicResponse && scope !== "context") {
        await logEvent(interaction, {
          subcommand,
          scope,
          visibility: "public",
          outcome: "denied",
          reason: "public-all-scope",
          detectedContext: context.pluginId,
        });
        await interaction.reply({
          content: "Public version posts are limited to the current channel context. Remove `scope:all` and try again.",
          flags: MessageFlags.Ephemeral,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      if (publicResponse && includeChanges) {
        await logEvent(interaction, {
          subcommand,
          scope,
          visibility: "public",
          changes: true,
          outcome: "denied",
          reason: "public-version-changes",
          detectedContext: context.pluginId,
        });
        await interaction.reply({
          content: "Release-note details are private-only. Remove `public:true` and try again.",
          flags: MessageFlags.Ephemeral,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      const snapshot = versionService.getSnapshot();
      if (publicResponse) {
        await interaction.deferReply();
      } else {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      }

      async function sendVersionFailure(content) {
        if (publicResponse) {
          await interaction.deleteReply().catch(() => {});
          await interaction.followUp({
            content,
            flags: MessageFlags.Ephemeral,
            allowedMentions: NO_MENTIONS,
          });
        } else {
          await interaction.editReply({ content, allowedMentions: NO_MENTIONS });
        }
      }

      let versionMessages;
      let changeReport = null;
      try {
        versionMessages = publicResponse
          ? splitDiscordMessages(formatPublicLatestVersions(snapshot, context.plugin))
          : formatLatestVersionMessages(snapshot, context.plugin, scope).flatMap((message) =>
              splitDiscordMessages(message),
            );
        if (includeChanges) {
          changeReport = await versionService.getVersionChanges(context.plugin, scope);
          versionMessages.push(...splitDiscordMessages(formatVersionChanges(changeReport)));
        }
        versionMessages = enforceDiscordMessageBatch(versionMessages);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error";
        await logEvent(interaction, {
          subcommand,
          scope,
          visibility: publicResponse ? "public" : "private",
          changes: includeChanges,
          outcome: "error",
          reason: message,
          detectedContext: context.pluginId,
        });
        await sendVersionFailure(
          publicResponse
            ? `No public version result was posted: ${message}`
            : `The bot hit an error while loading version information: ${message}`,
        );
        return;
      }

      try {
        await logEvent(interaction, {
          subcommand,
          scope,
          visibility: publicResponse ? "public" : "private",
          changes: includeChanges,
          outcome: "success",
          detectedContext: context.pluginId,
          versionCheckErrors: snapshot.errorCount,
          ...(changeReport
            ? {
                changeResourceCount: changeReport.changes.length,
                releaseNoteCount: changeReport.releaseCount,
                releaseNoteItemCount: changeReport.itemCount,
                releaseNoteErrorCount: changeReport.errorCount,
              }
            : {}),
        });
        await interaction.editReply({
          content: versionMessages[0],
          allowedMentions: NO_MENTIONS,
        });
        for (const message of versionMessages.slice(1)) {
          const followUp = {
            content: message,
            allowedMentions: NO_MENTIONS,
          };
          if (!publicResponse) {
            followUp.flags = MessageFlags.Ephemeral;
          }
          await interaction.followUp(followUp);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error";
        await logEvent(interaction, {
          subcommand,
          outcome: "error",
          reason: message,
          detectedContext: context.pluginId,
        });
        const content = `The bot hit an error while loading version information: ${message}`;
        await sendVersionFailure(content);
      }
      return;
    }

    if (canonicalSubcommand === "ask") {
      await handleAskInteraction({
        interaction,
        subcommand,
        context,
        config,
        searchCache,
        runtimeInfo: dependencies.runtimeInfo,
        resolveAiService,
        cooldowns,
        logEvent,
        logRateLimitEvent,
      });
      return;
    }

    if (canonicalSubcommand === "stats") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      try {
        const summary = searchCache.getPluginSummary(context.plugin.id) ?? {
          pluginId: context.plugin.id,
          pluginLabel: context.plugin.label,
          totalEntries: 0,
          totalFiles: 0,
          profileSummaries: [],
        };

        await logEvent(interaction, {
          subcommand,
          outcome: "success",
          detectedContext: context.pluginId,
          totalEntries: summary.totalEntries,
          totalFiles: summary.totalFiles,
        });
        await interaction.editReply({
          content: truncateDiscordMessage(formatStatsMessage(context.plugin, summary)),
          allowedMentions: NO_MENTIONS,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error";
        await logEvent(interaction, {
          subcommand,
          outcome: "error",
          reason: message,
          detectedContext: context.pluginId,
        });
        await interaction.editReply({
          content: `The bot hit an error while loading stats: ${message}`,
          allowedMentions: NO_MENTIONS,
        });
      }
      return;
    }

    if (canonicalSubcommand === "categories") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const summary = searchCache.getPluginSummary(context.plugin.id);
      await logEvent(interaction, {
        subcommand,
        outcome: "success",
        detectedContext: context.pluginId,
        categoryCount: summary?.profileSummaries?.length ?? 0,
      });
      await interaction.editReply({
        content: truncateDiscordMessage(formatIndexedCategoriesMessage(context.plugin, summary)),
        allowedMentions: NO_MENTIONS,
      });
      return;
    }

    if (canonicalSubcommand === "files") {
      const profileName = interaction.options.getString("profile") ?? "";
      if (profileName && !context.plugin.profiles[profileName]) {
        await logEvent(interaction, {
          subcommand,
          outcome: "rejected",
          reason: "invalid-file-profile",
          detectedContext: context.pluginId,
        });
        await interaction.reply({
          content: "That fixed cache profile is not available for the current plugin context.",
          flags: MessageFlags.Ephemeral,
          allowedMentions: NO_MENTIONS,
        });
        return;
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        const profileNames = profileName ? [profileName] : Object.keys(context.plugin.profiles);
        const entries = profileNames.flatMap((name) => searchCache.getEntries(context.plugin.id, name));
        const allowedRoots = [
          ...(context.plugin.debugRoots ?? []),
          ...(config.sharedDebugRoots ?? []).flatMap((root) => root.directories ?? []),
        ];
        const listing = listSafeIndexedFiles(entries, { allowedRoots });
        const messages = splitDiscordMessages(
          formatIndexedFilesMessage(context.plugin, listing, profileName),
        );
        await logEvent(interaction, {
          subcommand,
          outcome: "success",
          detectedContext: context.pluginId,
          profileName: profileName || "all",
          visibleFileCount: listing.totalFileCount,
          rejectedEntryCount: listing.rejectedCount,
        });
        await interaction.editReply({
          content: messages[0],
          allowedMentions: NO_MENTIONS,
        });
        for (const message of messages.slice(1)) {
          await interaction.followUp({
            content: message,
            flags: MessageFlags.Ephemeral,
            allowedMentions: NO_MENTIONS,
          });
        }
      } catch {
        await logEvent(interaction, {
          subcommand,
          outcome: "error",
          reason: "file-browser-unavailable",
          detectedContext: context.pluginId,
        });
        await interaction.editReply({
          content: "The safe indexed-file list is temporarily unavailable.",
          allowedMentions: NO_MENTIONS,
        });
      }
      return;
    }

    if (canonicalSubcommand === "langstats") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      try {
        const snapshot = searchCache.getSnapshot(context.plugin.id, "language");
        const languageCategories = snapshot?.languageCategories ?? [];
        const message = formatLangStatsOnlyMessage(context.plugin, languageCategories, config.formatDisplayPath);

        await logEvent(interaction, {
          subcommand,
          outcome: "success",
          detectedContext: context.pluginId,
          categoryCount: languageCategories.length,
        });
        await interaction.editReply({
          content: truncateDiscordMessage(message),
          allowedMentions: NO_MENTIONS,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error";
        await logEvent(interaction, {
          subcommand,
          outcome: "error",
          reason: message,
          detectedContext: context.pluginId,
        });
        await interaction.editReply({
          content: `The bot hit an error while loading language stats: ${message}`,
          allowedMentions: NO_MENTIONS,
        });
      }
      return;
    }

    await runSearch(interaction, context, subcommand);
  }

  function runSearch(interaction, context, subcommand, retry) {
    return handleSearchInteraction({
      interaction,
      subcommand,
      canonicalSubcommand: resolveCanonicalSubcommand(subcommand),
      retry,
      context,
      config,
      searchCache,
      aiEnabled,
      resolveAiService,
      cooldowns,
      logEvent,
      logRateLimitEvent,
      metrics,
      runtimeInfo: dependencies.runtimeInfo,
      pagination,
      resolveRelatedReferences({ context: relatedContext, ...options }) {
        return getRelatedReferenceIndex(relatedContext).find(options);
      },
    });
  }

  function getCommandMetadata(interaction) {
    try {
      const subcommand = interaction.options?.getSubcommand?.(false) || "unknown";
      const privateAi = subcommand === "ask" || subcommand === "ai-status" ||
        interaction.options?.getBoolean?.("summary") === true;
      return { subcommand, privateAi };
    } catch {
      return { subcommand: "unknown", privateAi: true };
    }
  }

  async function handleInteractionWithTelemetry(interaction) {
    if (interaction.isAutocomplete?.()) {
      await handleInteraction(interaction);
      return;
    }

    if (isHelpSelection(interaction) || isResultControl(interaction)) {
      await handleInteraction(interaction);
      return;
    }
    if (!interaction.isChatInputCommand() || !SUPPORTED_COMMAND_NAMES.has(interaction.commandName)) {
      return;
    }

    const metadata = {
      requestId: createRequestId(),
      startedAt: monotonicNow(),
      ...getCommandMetadata(interaction),
      outcome: "completed",
    };
    requestMetadata.set(interaction, metadata);
    logger.info("discord.command.started", {
      requestId: metadata.requestId,
      commandName: interaction.commandName,
      subcommand: metadata.subcommand,
    });

    try {
      if (typeof logger.withContext === "function") {
        await logger.withContext({ requestId: metadata.requestId }, () => handleInteraction(interaction));
      } else {
        await handleInteraction(interaction);
      }
    } catch (error) {
      metadata.outcome = "unexpected-error";
      throw error;
    } finally {
      const durationMs = Math.max(0, Math.round(monotonicNow() - metadata.startedAt));
      metrics?.recordCommand({ durationMs, outcome: metadata.outcome });
      logger.info("discord.command.completed", {
        requestId: metadata.requestId,
        commandName: interaction.commandName,
        subcommand: metadata.subcommand,
        outcome: metadata.outcome,
        durationMs,
      });
    }
  }

  return createSafeInteractionListener(
    handleInteractionWithTelemetry,
    (interaction, error) =>
      reportUnexpectedInteractionError(interaction, error, logEvent, {
        logger,
        requestId: requestMetadata.get(interaction)?.requestId,
      }),
    logger,
  );
}
