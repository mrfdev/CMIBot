import { ComponentType, MessageFlags } from "discord.js";
import { isAiEnabled } from "../aiLoader.js";
import { COMPARISON_PAPER_VERSION, ZRIPS_PAPER_VERSION } from "../paperPolicy.js";
import {
  MATERIAL_MAX_RESULT_LIMIT,
  MAX_RESULT_LIMIT,
  NO_MENTIONS,
  PRIMARY_COMMAND_NAME,
} from "./constants.js";
import { getCommandAvailability, hasRole, resolveCanonicalSubcommand } from "./context.js";

const PREFIX = `/${PRIMARY_COMMAND_NAME}`;
const MENU_PREFIX = "lookup-help:";
const EXAMPLES = {
  cmi: {
    cmd: "balance related:true", config: "SlowMode file:Chat.yml", perm: "cmi.command.balance",
    lang: "command.balance.info.balance", placeholder: "%cmi_user_balance%",
    material: "stone", faq: "refund", tabcomplete: "[playername]",
  },
  jobs: {
    cmd: "join related:true", config: "coal file:miner.yml", perm: "jobs.command.join",
    lang: "command.join.success", placeholder: "%jobsr_user_points%", faq: "vault",
  },
  svis: {
    cmd: "gui related:true", config: "WorldBorder", perm: "sv.command.gui", lang: "info.Gui.Title",
  },
  mfm: {
    cmd: "clean related:true", config: "AutoClean.Interval", perm: "mfm.command.clean", lang: "info.cleanup",
  },
  tryme: {
    cmd: "qmode related:true", config: "MaxAnswerTime file:Rewards.yml", perm: "tryme.command.qmode",
    lang: "CorrectAnswer mode:whole", placeholder: "%tryme_current%",
  },
  trademe: {
    cmd: "accept related:true", config: "TradeModes.ItemTrade", perm: "trademe.command.accept",
    lang: "PendingRequest", placeholder: "%trademe_user_hasTradeToggledOn%",
  },
  residence: {
    cmd: "set related:true", config: "Global.Flags.Global.build", perm: "residence.command.set",
    lang: "Language.Invalid.World", placeholder: "%residence_user_current_owner%",
  },
  bottledexp: {
    cmd: "bottle", config: "xpCost", perm: "bottledexp.command.consume", lang: "GotExp",
  },
};

const SEARCH_LABELS = {
  cmd: "Command",
  config: "Config setting",
  perm: "Permission node",
  lang: "English message",
  placeholder: "Placeholder",
  material: "Material name",
  faq: "Frequently asked question",
  tabcomplete: "Tab completion",
};

function searchExamples(plugin) {
  return Object.entries(EXAMPLES[plugin.id] ?? {})
    .filter(([name]) => getCommandAvailability(plugin, resolveCanonicalSubcommand(name)) === "ready")
    .map(([name, value]) => `**${SEARCH_LABELS[name]}**\n\`${PREFIX} ${name} keyword:${value}\``);
}

function searchOptions(config, plugin, canSummarize) {
  const lines = [
    "**Match text**",
    "`mode:exact` tries the phrase first, then all its words. This is the default.",
    "`mode:whole` matches complete words or phrases.",
    "`mode:broad` also finds partial matches on individual words.",
  ];
  if (Object.keys(config.search.synonymsByPlugin?.[plugin.id] ?? {}).length) {
    lines.push(`Shortcuts expand automatically within ${plugin.label}.`);
  }

  lines.push("", "**Refine results**");
  lines.push("Choose **Refine search** on a lookup to edit its keyword and filters. Only you see the new results. Follow-ups skip AI summaries.");
  if (getCommandAvailability(plugin, "config") === "ready") {
    lines.push("`file:` limits a config search to one indexed file. Clear the filename in **Refine search** to search all config files.");
  }
  lines.push(`\`limit:\` sets the maximum results per page (1–${MAX_RESULT_LIMIT}, default ${config.search.defaultResultLimit}).`);
  if (getCommandAvailability(plugin, "material") === "ready") {
    const limit = plugin.profiles.material?.defaultResultLimit ?? MATERIAL_MAX_RESULT_LIMIT;
    lines.push(`Materials accept 1–${MATERIAL_MAX_RESULT_LIMIT} results per page and default to ${limit}.`);
  }
  lines.push(
    "Click a **Did you mean?** button to retry privately with the same filters and no AI summary.",
    "If there’s a match elsewhere, retry privately in another category or across all config files. **Try broad search** keeps your file filter.",
    "`related:true` adds matching references across supported profiles. Nearby YAML entries appear first.",
    "Choose a related entry to open it privately. The YAML menu shows the full block and surrounding lines.",
  );
  if (canSummarize) {
    lines.push("`summary:true` makes the whole search private and requests a local AI summary.");
  }
  return lines;
}

function helpSections(config, member, context) {
  const { plugin } = context;
  const canSearch = hasRole(member, { roleIds: config.discord.allowedRoleIds });
  const canAsk = hasRole(member, { roleIds: config.discord.aiRoleIds });
  const canSummarize = canSearch && canAsk && isAiEnabled(config.ai);
  const canAdmin = hasRole(member, { roleIds: config.discord.adminRoleIds });
  const access = [canSearch && "Search", canAsk && "Private answers", canAdmin && "Admin tools"].filter(Boolean);
  const start = [];
  const sections = [{ value: "start", label: "Quick start", lines: start }];
  if (access.length) start.push(`**Your access** · ${access.join(" · ")}`, "");

  if (canSearch) {
    const examples = searchExamples(plugin);
    start.push(...examples.slice(0, 3), "", "Search results appear in this channel by default.");
    sections.push(
      {
        value: "search", label: "Search examples",
        lines: [
          ...examples, "",
          "`cmd`, `perm` and `lang` are short for `command`, `permission` and `language`.",
        ],
      },
      { value: "options", label: "Search options", lines: searchOptions(config, plugin, canSummarize) },
      {
        value: "browse", label: "Files and stats",
        lines: [
          "These replies are private.",
          "",
          `\`${PREFIX} categories\` lists the search categories and their sizes.`,
          `\`${PREFIX} files\` lists filenames you can look up here.`,
          `\`${PREFIX} files profile:config\` shows only config files.`,
          `\`${PREFIX} stats\` counts indexed entries and files.`,
          `\`${PREFIX} langstats\` shows English message counts by category.`,
        ],
      },
      {
        value: "versions", label: "Versions and release notes",
        lines: [
          `\`${PREFIX} latest\` privately compares the reference versions of ${plugin.label} and CMILib with the latest releases.`,
          `For Zrips plugins, use stable Paper ${ZRIPS_PAPER_VERSION}. Paper ${COMPARISON_PAPER_VERSION} is shown separately when available.`,
          "",
          `\`${PREFIX} latest changes:true\` adds release notes for pending updates.`,
          `\`${PREFIX} latest scope:all\` covers all tracked resources and companions.`,
          "",
          `**Share in this channel**\n\`${PREFIX} latest public:true\` posts a short list with available Paper download links. All-resource reports and release notes stay private.`,
        ],
      },
    );
  } else {
    start.push("Searches require a support role. Ask a support team member to look something up for you.");
  }

  if (canAsk) {
    const permission = EXAMPLES[plugin.id]?.perm;
    const example = permission ? `What is ${permission} for?` : "Which commands are available?";
    const question = `\`${PREFIX} ask question:${example}\``;
    if (!canSearch) start.push("", question);
    const lines = [
      question, "",
      `Ask a question about ${plugin.label}. Only you see the answer and its sources.`,
      "Leave out passwords, tokens, private paths and Discord IDs.",
      isAiEnabled(config.ai)
        ? "If local AI is unavailable, you still get the closest matching source entries."
        : "Local AI is off. You get matching source entries with citations.",
    ];
    if (canSummarize) lines.push("Add `summary:true` to a search to request a private summary.");
    sections.push({ value: "answers", label: "Private answers", lines });
  }

  if (canAdmin) {
    if (!canSearch) start.push("", `\`${PREFIX} health\` checks service health and data freshness.`);
    const lines = [
      `\`${PREFIX} health\` checks service health and data freshness.`,
      `\`${PREFIX} ai-status\` shows local AI readiness and usage.`,
      `\`${PREFIX} debug\` shows this channel’s plugin and runtime diagnostics.`,
      `\`${PREFIX} alerts-test\` sends a test to the private admin alert channel.`,
      "",
      "**Refresh data**",
      `\`${PREFIX} reload plugin:current\` refreshes ${plugin.label} only.`,
      `\`${PREFIX} reload profile:config\` refreshes its config files only.`,
      `\`${PREFIX} reload\` refreshes every plugin and checks versions.`,
      "Add `force:true` to rebuild indexes from source.",
    ];
    if (context.isTestChannel) {
      lines.push(
        "",
        `Choose a plugin with \`${PREFIX} debug\` in this test channel. Use \`${PREFIX} debug context:auto\` to reset it.`,
      );
    }
    sections.push({ value: "admin", label: "Admin tools", lines });
  }

  if (sections.length > 1) {
    start.push("", "Choose a topic below. Only you can see this help.");
  }
  return sections;
}

export function createHelpPayload(config, member, context, topic = "start") {
  const { plugin } = context;
  if (!plugin) {
    return {
      content: "This channel has no plugin assigned. Ask an admin to check the channel mapping.",
      components: [],
      allowedMentions: NO_MENTIONS,
    };
  }

  const sections = helpSections(config, member, context);
  const current = sections.find(({ value }) => value === topic);
  if (!current) return null;

  const heading = [`### ${plugin.label} · ${current.label}`];
  if (context.isTestChannel) {
    heading.push(`_Test channel · ${context.overridePluginId ? "override active" : "default plugin"}_`);
  }

  const components = sections.length > 1 ? [{
    type: ComponentType.ActionRow,
    components: [{
      type: ComponentType.StringSelect,
      custom_id: `${MENU_PREFIX}${plugin.id}`,
      placeholder: "Choose a help topic",
      options: sections.map(({ value, label }) => ({ value, label, default: value === topic })),
    }],
  }] : [];
  return { content: [...heading, ...current.lines].join("\n"), components, allowedMentions: NO_MENTIONS };
}

export function formatHelpMessage(config, member, context) {
  return createHelpPayload(config, member, context).content;
}

export function isHelpSelection(interaction) {
  return Boolean(
    interaction.isStringSelectMenu?.() &&
    typeof interaction.customId === "string" &&
    interaction.customId.startsWith(MENU_PREFIX),
  );
}

export function resolveHelpSelection(config, interaction, context) {
  const { message, values } = interaction;
  if (
    !context.plugin ||
    interaction.customId !== `${MENU_PREFIX}${context.plugin.id}` ||
    interaction.guildId !== config.discord.guildId ||
    !config.discord.allowedChannelIds.includes(interaction.channelId) ||
    !interaction.member ||
    !message?.flags?.has?.(MessageFlags.Ephemeral) ||
    message.channelId !== interaction.channelId ||
    !interaction.user?.id ||
    message.interactionMetadata?.user?.id !== interaction.user.id ||
    !Array.isArray(values) || values.length !== 1 || typeof values[0] !== "string"
  ) {
    return null;
  }

  // Rebuild the allowed topics on every click, including after a role change.
  return createHelpPayload(config, interaction.member, context, values[0]);
}
