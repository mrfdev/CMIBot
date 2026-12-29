import { REST, Routes, SlashCommandBuilder } from "discord.js";
import {
  MATERIAL_MAX_RESULT_LIMIT,
  MAX_RESULT_LIMIT,
  PRIMARY_COMMAND_NAME,
} from "./constants.js";

function addCommonLookupOptions(
  subcommand,
  defaultResultLimit,
  { includeRelated = false, includeFileFilter = false, maxResultLimit = MAX_RESULT_LIMIT } = {},
) {
  let builder = subcommand
    .addStringOption((option) =>
      option
        .setName("keyword")
        .setDescription("Keyword, phrase, or token to search for.")
        .setRequired(true)
        .setAutocomplete(true),
    )
    .addStringOption((option) =>
      option
        .setName("mode")
        .setDescription("Search mode. Defaults to exact.")
        .addChoices(
          { name: "exact", value: "exact" },
          { name: "whole", value: "whole" },
          { name: "broad", value: "broad" },
        ),
    )
    .addIntegerOption((option) =>
      option
        .setName("limit")
        .setDescription(`How many results to show. Default ${defaultResultLimit}.`)
        .setMinValue(1)
        .setMaxValue(maxResultLimit),
    );

  if (includeFileFilter) {
    builder = builder.addStringOption((option) =>
      option
        .setName("file")
        .setDescription("Optional indexed config file filter, like Chat.yml, config.yml, or a plugin-relative path.")
        .setAutocomplete(true),
    );
  }

  if (includeRelated) {
    builder = builder.addBooleanOption((option) =>
      option
        .setName("related")
        .setDescription("Include bounded same-context cross-references. Defaults to false."),
    );
  }

  return builder.addBooleanOption((option) =>
    option.setName("summary").setDescription("Privately add an optional local grounded summary. Defaults to false."),
  );
}

export function buildCommandTree(commandName, config) {
  const defaultResultLimit = config.search.defaultResultLimit;
  const materialDefaultLimit =
    config.plugins.cmi?.profiles.material?.defaultResultLimit ?? MATERIAL_MAX_RESULT_LIMIT;
  const debugContextChoices = [
    { name: "auto", value: "auto" },
    ...Object.values(config.plugins).map((plugin) => ({
      name: plugin.label.toLowerCase(),
      value: plugin.id,
    })),
  ];
  const reloadPluginChoices = [
    { name: "current context", value: "current" },
    ...Object.values(config.plugins).map((plugin) => ({
      name: plugin.label.toLowerCase(),
      value: plugin.id,
    })),
  ];
  const reloadProfileChoices = [
    ...new Set(Object.values(config.plugins).flatMap((plugin) => Object.keys(plugin.profiles))),
  ].map((profileName) => ({ name: profileName, value: profileName }));
  const browseProfileChoices = reloadProfileChoices;

  return new SlashCommandBuilder()
    .setName(commandName)
    .setDescription("Look up plugin config, locale, and indexed support data by keyword.")
    .addSubcommand((subcommand) =>
      subcommand.setName("help").setDescription("Privately browse examples and help for this channel’s plugin and your roles."),
    )
    .addSubcommand((subcommand) =>
      addCommonLookupOptions(
        subcommand.setName("config").setDescription("Search indexed config files for the active plugin context."),
        defaultResultLimit,
        { includeRelated: true, includeFileFilter: true },
      ),
    )
    .addSubcommand((subcommand) =>
      addCommonLookupOptions(
        subcommand
          .setName("language")
          .setDescription("Search indexed English locale and translation YAML files for the active plugin context."),
        defaultResultLimit,
        { includeRelated: true },
      ),
    )
    .addSubcommand((subcommand) =>
      addCommonLookupOptions(
        subcommand.setName("lang").setDescription("Alias for the active context language search."),
        defaultResultLimit,
        { includeRelated: true },
      ),
    )
    .addSubcommand((subcommand) =>
      addCommonLookupOptions(
        subcommand.setName("placeholder").setDescription("Search indexed placeholder entries."),
        defaultResultLimit,
        { includeRelated: true },
      ),
    )
    .addSubcommand((subcommand) =>
      addCommonLookupOptions(
        subcommand.setName("material").setDescription("Search indexed material names."),
        materialDefaultLimit,
        { includeRelated: true, maxResultLimit: MATERIAL_MAX_RESULT_LIMIT },
      ),
    )
    .addSubcommand((subcommand) =>
      addCommonLookupOptions(
        subcommand.setName("command").setDescription("Search indexed command usage entries."),
        defaultResultLimit,
        { includeRelated: true },
      ),
    )
    .addSubcommand((subcommand) =>
      addCommonLookupOptions(
        subcommand.setName("cmd").setDescription("Alias for the indexed command usage search."),
        defaultResultLimit,
        { includeRelated: true },
      ),
    )
    .addSubcommand((subcommand) =>
      addCommonLookupOptions(
        subcommand.setName("permission").setDescription("Search indexed permission entries."),
        defaultResultLimit,
        { includeRelated: true },
      ),
    )
    .addSubcommand((subcommand) =>
      addCommonLookupOptions(
        subcommand.setName("perm").setDescription("Alias for the indexed permission search."),
        defaultResultLimit,
        { includeRelated: true },
      ),
    )
    .addSubcommand((subcommand) =>
      addCommonLookupOptions(
        subcommand.setName("faq").setDescription("Search curated FAQ titles, links, and short notes."),
        defaultResultLimit,
        { includeRelated: true },
      ),
    )
    .addSubcommand((subcommand) =>
      addCommonLookupOptions(
        subcommand.setName("tabcomplete").setDescription("Search indexed tab-complete token entries."),
        defaultResultLimit,
        { includeRelated: true },
      ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("langstats")
        .setDescription("Show language-category stats for the active plugin context."),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("stats")
        .setDescription("Show cache totals and per-profile counts for the active plugin context."),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("files")
        .setDescription("Privately list safe filenames already indexed for this context.")
        .addStringOption((option) =>
          option
            .setName("profile")
            .setDescription("Optional fixed cache profile to browse.")
            .addChoices(...browseProfileChoices),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("categories")
        .setDescription("Privately list available cache profiles and their aggregate counts."),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("latest")
        .setDescription("Show clean-snapshot and current upstream plugin versions.")
        .addStringOption((option) =>
          option
            .setName("scope")
            .setDescription("Show this channel context or every tracked resource and companion.")
            .addChoices(
              { name: "current context", value: "context" },
              { name: "all resources", value: "all" },
            ),
        )
        .addBooleanOption((option) =>
          option
            .setName("public")
            .setDescription("Post a compact latest-known release result publicly. Defaults to false."),
        )
        .addBooleanOption((option) =>
          option
            .setName("changes")
            .setDescription("Privately include bounded release notes for pending updates. Defaults to false."),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("ask")
        .setDescription("Privately answer from safe indexed evidence using zero-cost local AI.")
        .addStringOption((option) =>
          option
            .setName("question")
            .setDescription("A plugin support question without secrets, IDs, or private paths.")
            .setRequired(true)
            .setMaxLength(config.ai.maxQuestionLength),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("ai-status")
        .setDescription("Show private zero-cost local AI readiness and aggregate usage."),
    )
    .addSubcommand((subcommand) =>
      subcommand.setName("health").setDescription("Show private service health and data freshness diagnostics."),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("alerts-test")
        .setDescription("Send a clearly marked test to the private admin alert channel."),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("debug")
        .setDescription("Show the current channel context and optionally override it in test channels.")
        .addStringOption((option) =>
          option
            .setName("context")
            .setDescription("For test channels only: set the active context or reset to auto.")
            .addChoices(...debugContextChoices),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("reload")
        .setDescription("Reload all data, one plugin context, or one profile.")
        .addStringOption((option) =>
          option
            .setName("plugin")
            .setDescription("Optional plugin scope. Omit both options to reload everything.")
            .addChoices(...reloadPluginChoices),
        )
        .addStringOption((option) =>
          option
            .setName("profile")
            .setDescription("Optional profile scope. Uses the current context when plugin is omitted.")
            .addChoices(...reloadProfileChoices),
        )
        .addBooleanOption((option) =>
          option
            .setName("force")
            .setDescription("Rebuild derived indexes from source; source files are never deleted."),
        ),
    )
    .toJSON();
}

export function buildCommandData(config) {
  return [buildCommandTree(PRIMARY_COMMAND_NAME, config)];
}

export async function registerCommands(config) {
  const rest = new REST({ version: "10" }).setToken(config.discord.token);
  const body = buildCommandData(config);

  await rest.put(Routes.applicationGuildCommands(config.discord.applicationId, config.discord.guildId), {
    body,
  });
}
