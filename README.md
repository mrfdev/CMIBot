# LookupBot

LookupBot is a channel-aware Discord support bot for Zrips plugins. The same `/lookup` command automatically searches the plugin assigned to the current Discord channel, so CMI questions stay inside the CMI data set, Jobs questions stay inside Jobs, and file filters cannot cross plugin boundaries.

The repository is still named `CMIBot`, but `/lookup` is the only registered slash command.

See [CHANGELOG.md](CHANGELOG.md) for dated summaries of shipped changes.

## Current Features

- Channel-ID-based plugin routing
- Exact, whole-word, and broad searches with local “Did you mean?” suggestions
- Configurable plugin-scoped aliases, synonym expansion, and opt-in deterministic related references
- Safe indexed-file filtering for config searches
- Context-aware Discord autocomplete for indexed keywords, tokens, and safe config filenames
- Private, fixed-scope browsing of cached filenames and categories without filesystem reads
- English locale searches with shared CMILib data
- Curated command, permission, placeholder, FAQ, material, and tab-complete indexes where available
- Automatic runtime extraction of commands, permissions, and placeholders from initialized plugin jars
- In-memory caches with bounded parallel warming and transactional full, plugin, and profile reloads
- Private compact derived indexes with content-based invalidation and safe force rebuilding
- Bounded repeated-search LRU caching with aggregate hit/miss metrics and reload invalidation
- Clean first-install plugin data generated from a disposable Paper server
- Local version inventory, scheduled upstream checks, and private opt-in version differences with bounded release notes
- Stable Paper 26.3 and API checks, a separate 26.4.1 comparison, and a disposable Oracle JDK 27 smoke test
- One canonical CMILib cache composed into every supporting plugin context
- Fail-closed startup validation for configuration, routes, indexes, cache summaries, and version-catalog drift
- Layered user/channel/global rate limits, input validation, disabled mentions, role-ID access checks, JSONL audit logs, and bounded privacy-aware structured service logs
- Privacy-safe aggregate metrics for commands, searches, reloads, AI usage, upstream checks, errors, and memory
- Zero-cost local Ollama answers grounded in redacted indexed evidence, with validated citations and deterministic fallback
- Optional aggregate admin alerts for stale snapshots, upstream failures, and tracked updates
- Owner-bound pagination and private full-block YAML context with commit-pinned public source links
- Generated environment schema, blank-safe examples, and plugin-profile documentation
- Context-aware help, stats, language stats, latest versions, local AI status, health, and debug output

## Plugin Contexts

| Context | Search features |
| --- | --- |
| CMI | config, language, placeholder, material, command, permission, FAQ, tab-complete |
| Jobs | config, language, placeholder, command, permission, FAQ |
| Residence | config, language, placeholder, command, permission |
| SelectionVisualizer (SVIS) | config, language, command, permission |
| MobFarmManager (MFM) | config, language, generated command, generated permission |
| TryMe | config, language, generated placeholder, generated command, generated permission |
| TradeMe | config, language, generated placeholder, generated command, generated permission |
| BottledExp | config, language, generated command, generated permission |

All contexts also support `help`, `stats`, `langstats`, `files`, `categories`, `latest`, and private `ask`. The global `ai-status`, `health`, `alerts-test`, `debug`, and `reload` commands are admin-only. Unsupported search features are hidden from help and are reported clearly if called directly.

CMILib config and English locale files are shared with every plugin context.

## Commands

Run `/lookup help` for a private quick start with examples for the current plugin and your roles. Use the menu to switch topics in the same message. Choosing a topic only shows instructions. Running a search posts results in the channel by default.

Support members can browse search examples, options, files, stats and versions. Members with the AI role can view private answer examples, and admins get a separate tools section. If the channel switches plugins, run `/lookup help` again.

```text
/lookup help
/lookup config <keyword>
/lookup language <keyword>
/lookup lang <keyword>
/lookup placeholder <keyword>
/lookup material <keyword>
/lookup command <keyword>
/lookup cmd <keyword>
/lookup permission <keyword>
/lookup perm <keyword>
/lookup faq <keyword>
/lookup tabcomplete <keyword>
/lookup langstats
/lookup stats
/lookup files
/lookup files profile:config
/lookup categories
/lookup latest
/lookup latest public:true
/lookup latest scope:all
/lookup latest changes:true
/lookup ask question:<plugin support question>  # private, AI role only
/lookup ai-status              # admin only
/lookup health                # admin only
/lookup alerts-test           # admin only; sends a clearly marked private test alert
/lookup debug                 # admin only
/lookup reload                # full reload by default, admin only
/lookup reload plugin:current
/lookup reload plugin:cmi profile:config
/lookup reload force:true     # rebuild derived indexes from source
```

`language|lang`, `command|cmd`, and `permission|perm` are equivalent long and short forms.

### Search Options

- Choose **Refine search** on a result or an empty lookup. The private form starts with that message’s keyword, match mode, results per page and related entries setting. For config searches, change the filename or clear it to search all config files.
- The follow-up stays in the same plugin and category. Only you see the new results and active filters. You can refine them again or return to an earlier message. The original lookup stays unchanged, and follow-ups skip AI summaries.
- Exact names appear before mentions. For example, `/lookup cmd money` puts `/cmi money` first and `/lookup material stone` puts `STONE` before `COBBLESTONE`.
- `mode:exact` prefers a case-insensitive phrase match. If a phrase has no matches, the search also tries entries containing every query term, including short names like `gm` in `/cmi gm`.
- `mode:whole` matches complete words or phrases, so `tho` does not match `thousand`.
- `mode:broad` includes partial matches on individual terms. Use `mode:whole` for word boundaries.
- A complete token such as `%cmi_user_balance%`, `{amount}` or `[playername]` matches its definition first, then literal uses if there is no definition. If neither exists, the bot can suggest a nearby token with the same delimiters. Suggestions stay within the current plugin, search category and file filter.
- If Discord shows **Did you mean?**, click a correction to search privately. The retry keeps the original plugin, category, file, mode, page size and `related` option. It leaves the original message in place and skips AI generation, even if the original lookup requested a summary.
- When a search has no matches, **Try broad search** looks for individual words in the same category and selected file. A category button keeps the original keyword and mode. For example, entering `cmi.command.balance` under CMI commands offers **Search permissions**. With a file selected, **Search all config files** clears that filter only when you click it. Each button opens a private reply.
- `limit:1-15` controls most result lists and defaults to `DEFAULT_RESULT_LIMIT`.
- CMI `material` supports up to 25 results and defaults to 25.
- `file:<name>` restricts config results to a valid indexed file in the active context.
- Source filenames and repository paths are metadata, not searchable content. Use `file:` when you intentionally want to restrict a config lookup to an indexed file.
- Found totals and file counts are calculated before the display limit is applied.
- Discord fits each page to the message limit after formatting links and related entries. The requested limit is the maximum page size. Previous and Next retain up to `PAGINATION_MAX_RESULTS` ranked matches. Each click rechecks the owner, role, channel, plugin context and cache generation. A search interrupted by a reload asks you to retry.
- Safe YAML results include a selector for the complete matched block plus two surrounding lines. The expanded excerpt is sent only to the member who ran the lookup; long excerpts use a generically named private attachment instead of being truncated, and non-empty credential-like values are redacted.
- Source links point to the full commit deployed when the response was generated. A later deployment uses its new commit, while links in older Discord messages remain stable.
- `related:true` keeps the normal matches intact and adds up to six deterministic cross-references from the active plugin context. Commands can link to matching permissions, config settings, placeholders, FAQs, tab-complete tokens, and language entries; other search profiles use the same cached relationship index. Config and language results still include their nearby same-file YAML entries first. The index never searches other plugin contexts, reads arbitrary files, calls an external service, or exposes a reference outside the configured safe roots.
- Related references render one per line. If a search-result response reaches Discord's message limit, the formatter retains complete lines only, closes an open code fence, and never emits a partial source-link URL.
- With `related:true`, use **Open a related entry privately** to inspect an exact match on the current page. For example, run `/lookup cmd balance related:true` in CMI and choose `cmi.command.balance` to read its permission details. YAML selections show the full block and surrounding lines.
- `summary:true` makes the complete lookup private and requests a local evidence-grounded summary for the configured AI role. Ordinary searches never invoke AI or change their deterministic ranking.
- Configured aliases are expanded automatically only inside the active plugin context. Direct matches for the original term remain first.
- Discord suggests up to 25 choices from the active plugin’s indexed metadata. Each keyword passes the same validation as a submitted search. For example, select `file:Chat.yml` in CMI before typing a keyword to see only suggestions from that file. An invalid or unmatched file gives no keyword suggestions. Clear the file option to search the whole profile again.

### Examples

Run each example in the matching plugin channel.

#### CMI

```text
/lookup config dynmap
/lookup config chat file:Chat.yml
/lookup config "teleport request" mode:whole
/lookup language "was fireballed by"
/lookup lang balance mode:broad
/lookup placeholder balance
/lookup material shulker
/lookup command balance
/lookup cmd balance related:true
/lookup ask question:"How do I configure the balance command?"
/lookup permission cmi.command.balance
/lookup faq refund
/lookup tabcomplete [playername]
/lookup latest
/lookup latest public:true
/lookup latest scope:all
/lookup latest changes:true
/lookup latest scope:all changes:true
```

#### Jobs

```text
/lookup config coal file:miner.yml
/lookup cmd join
```

#### BottledExp

```text
/lookup cmd bottle
/lookup perm bottledexp.command.consume
```

### Search Synonyms

Plugin-specific aliases live in `data/search-synonyms.json`, or another safe project-relative JSON file selected with `SEARCH_SYNONYMS_PATH`. For example, CMI `tp` can retain direct `/cmi tp` matches while also finding entries about `teleport` and `teleportation`. The same alias has no effect in another plugin context unless that plugin defines it independently.

Each alias maps to one or more trusted expansion terms:

```json
{
  "schemaVersion": 1,
  "plugins": {
    "cmi": {
      "tp": ["teleport", "teleportation"]
    }
  }
}
```

The file is validated at startup. Unknown plugin contexts, malformed JSON, duplicate normalized aliases, self-expansion, unsafe characters, traversal, symlinks, and excessive alias or expansion counts fail closed. Query expansion is bounded and never recursively expands generated terms. Configuration changes take effect after the next verified deployment or restart.

## Channel Routing

Only IDs listed in `DISCORD_ALLOWED_CHANNEL_IDS` can use the bot. The active plugin is then selected from these explicit mappings:

- `DISCORD_CMI_CHANNEL_IDS`
- `DISCORD_JOBS_CHANNEL_IDS`
- `DISCORD_SVIS_CHANNEL_IDS`
- `DISCORD_MFM_CHANNEL_IDS`
- `DISCORD_TRYME_CHANNEL_IDS`
- `DISCORD_TRADEME_CHANNEL_IDS`
- `DISCORD_RESIDENCE_CHANNEL_IDS`
- `DISCORD_BOTTLEDEXP_CHANNEL_IDS`

Route values belong only in the ignored `.env` file. The generated `.env.example` documents every route variable but deliberately leaves Discord IDs blank.

Configured test channels can switch context without restarting the bot:

```text
/lookup debug context:cmi
/lookup debug context:jobs
/lookup debug context:bottledexp
/lookup debug context:auto
```

Only an admin role can use `/lookup debug` or change the test-channel override. `auto` returns the test channel to `DISCORD_TEST_DEFAULT_CONTEXT`.

## Clean Reference Data

The bot's YAML data is generated from a clean first-install Paper server instead of copied from a customized live server.

### Server Layout

```text
servers/
|- _template-Paper-26.3/
|  `- companions/
`- Paper-26.3/
   `- companions/
```

`servers/` is ignored by Git. Never start or generate runtime state in `_template-Paper-26.3` directly. It is a reusable source containing Paper and the plugin jars, with optional cached libraries. Store companions in the template's `companions/` directory. Only the verified CMI-Vault JAR runs on the disposable server. Tooling derives both server directories from `runtime-exporter/compatibility.json`, so an older minor-version setup can remain untouched for rollback.

Run `npm run refresh:data -- --daily` on the operator Mac for the [daily refresh](docs/daily-plugin-refresh.md). It checks public LuckPerms Bukkit and Residence releases and the latest successful PlaceholderAPI Jenkins build, including numbered development builds. PlaceholderAPI needs no manual download. The refresh also scans `~/Downloads` for newer JARs of supported installed plugins. It verifies candidates, tests them on disposable stable Paper 26.3, and archives the previous template plugins before promotion. An unchanged snapshot younger than 18 hours skips regeneration.

For a local preview, `node scripts/plugin-downloads.mjs scan` lists Downloads candidates without network requests or changes to the folder. Use `npm run refresh:data -- --downloads` to verify and refresh from Downloads alone. The ordinary refresh below uses the installed JARs. All three refresh modes regenerate `data/versions.json` from the actual clean server after a successful export. The scheduled job reviews the result, publishes it and restarts the managed bot only after validation passes. Running the refresh command manually stops before publication.

The maintained test template uses PaperScript's `STABLE` channel, same-version build upgrades, and the fixed `Paper-{version}.jar` filename. Cross-version automatic upgrades are disabled to keep the template on the maintained 26.3 line. The refresh and smoke commands run the installed, pinned build without automatically upgrading it. Its broad process-name fallback is disabled because another project can legitimately run a jar with the same name; exact test-port detection remains enabled. This remains a disposable compatibility test setup.

Run the complete refresh with:

```bash
npm run refresh:data
```

The refresh script performs these steps:

1. Moves the existing `servers/Paper-26.3` to a temporary backup.
2. Clones `_template-Paper-26.3` into a new disposable working server, including its existing `eula.txt` and `companions/` inventory.
3. Removes generated plugin, world, log, and Paper config state from the clone only.
4. Runs Paperclip's documented patch-only mode in the clone so the exact pinned Paper API and runtime libraries are present without starting the template.
5. Builds `LookupRuntimeExporter` with JDK 25 against the API coordinate in `runtime-exporter/compatibility.json`, verifies Java 25 class bytecode, and places the jar in the disposable clone only.
6. Temporarily enables CMI economy and starts the disposable Paper server on loopback with Oracle JDK 27 and a 2 GB heap ceiling. Paper loads the pinned CMI-Vault companion using `--add-plugin`.
7. Once Paper is ready, runs `vault-info` and `lookupexport`, waits for export completion, then stops the server. Both refresh and smoke runs require CMI economy and LuckPerms permissions through Vault. The runner restores `Economy.Enabled` before copying any files. The fresh-install default is `false`.
8. Verifies every core config and English locale exists, then copies only reviewed YAML configuration and language files into the plugin directories.
9. Regenerates supplemental command, permission, and placeholder indexes from runtime metadata, with each jar's `plugin.yml` as a fallback for root commands and declared permissions.
10. Writes `data/versions.json` from Paper state and every jar's `plugin.yml` metadata. The internal exporter is excluded from this catalog.
11. Tests the README and Discord help examples against the refreshed indexes before removing the temporary backups.

Run `node --test test/lookupExamples.test.js` to check the current files offline without starting Paper. The test validates command options, looks up search examples in their plugin contexts and checks for local evidence for private questions. It never posts to Discord, calls an AI model or runs admin commands. A failed example identifies the plugin and the README line or help topic. The full test suite also runs this check before deployment.

Before synchronization, the workflow also backs up every managed repository plugin tree and `data/versions.json`. If startup, synchronization, index generation, version generation or the example check fails, the workflow restores both the previous working server and repository lookup data. It retains the failed clone under `servers/Paper-26.3.failed-*` for diagnosis.

The [snapshot policy](src/snapshotPolicy.js) lists the generated files that a refresh may copy. Review new plugin output before adding a path. Saves, skin caches, sales logs, votes, signs, boosts and ownership records stay out even when empty. Search also skips these paths and CMI custom aliases, custom text, dialogs and kits, including when a local search pattern names them explicitly. The standard alias settings and the Jobs option reference remain searchable.

Curated files under each plugin’s `data/` directory are preserved. Only `generated-commands.log`, `generated-permissions.log` and `generated-placeholders.log` are rebuilt automatically.

Curated entries always win when a generated key describes the same command, permission, or placeholder. Generated entries fill missing coverage, while variable spellings such as `$1` and `[playerName]` are normalized for deduplication. This keeps hand-written descriptions and examples intact without losing newly added upstream entries.

To regenerate the repository index files from the most recent runtime export and current `plugin.yml` files without starting Paper again:

```bash
npm run refresh:indexes
```

The runtime exporter can inspect initialized command classes, permission enums, and placeholder enums that are not declared in `plugin.yml`. Its reflection is intentionally isolated to third-party plugin metadata whose public APIs do not expose a complete enumerable index; it does not use Paper NMS or CraftBukkit internals. Values created only for a particular online player, external expansion, or live server state may still be impossible to enumerate. `plugin.yml` remains the fallback, and curated indexes remain authoritative.

The exporter source lives under `runtime-exporter/`. Its compiled jar and raw TSV output stay inside ignored `servers/` paths; neither is deployed with LookupBot. You can compile it independently with:

```bash
npm run build:exporter
```

Use this lighter command to rebuild only `data/versions.json` from an already generated server:

```bash
npm run refresh:versions
```

## Generated Data Layout

```text
BottledExpPlugin/
CMIPlugin/CMI/
CMIPlugin/data/
CMILibPlugin/CMILib/
CMILibPlugin/data/
JobsPlugin/
JobsPlugin/data/
MFMPlugin/
MFMPlugin/data/
ResidencePlugin/
ResidencePlugin/data/
SVISPlugin/
SVISPlugin/data/
TradeMePlugin/
TradeMePlugin/data/
TryMePlugin/
TryMePlugin/data/
data/versions.json
runtime-exporter/
|- compatibility.json
`- launcher/MacPaper.java
scripts/
src/
`- discord/
```

Generated files outside `data/` are replaced on each clean refresh so removed or renamed upstream settings disappear from the bot too. Curated files belong in a plugin's `data/` directory so the refresh preserves them. The clearly named `generated-*.log` files are the only generated exception inside those directories.

## Source Layout

Discord responsibilities are separated under `src/discord/`: command schema and registration, shared command constants, channel context and role checks, diagnostics, help output, result formatting, and interaction safety. `src/discordBot.js` owns the interaction pipeline and keeps compatibility re-exports for existing callers. Search, cache, config, indexing, security, audit logging, AI loading, and version checks remain independent top-level services in `src/`.

Keep new Discord presentation or routing behavior in the matching focused module instead of growing the central interaction handler. `npm run check` syntax-checks both top-level source files and every `src/discord/*.js` module before running the tests.

Discord and the local lookup command can suggest up to three spelling corrections from indexed keys and YAML paths within the selected plugin, profile and file filter. Discord checks the current plugin’s cached entries before offering a retry. A matching name in another available category or config file takes priority over spelling guesses. When no retry has matches, the reply points to `/lookup help`.

Only the requester can run a retry. Each click rechecks access and query rules, keeps the original message in place and skips AI generation. The first retry can run immediately. Repeated retries in a category share a separate cooldown of the same duration as a normal lookup and count toward both command and interaction limits.

Refinements use the same retry limits. A form belongs to one lookup in the original channel and expires with its result controls (`PAGINATION_TTL_MINUTES`, 10 minutes by default). Opening the form leaves that deadline unchanged. Only the newest form for a given message can be submitted, and each form works once. A cache reload or bot restart invalidates earlier controls. If a form expires, run a new lookup.

Discord autocomplete caches each profile’s metadata index and the latest file selection separately. A cache reload invalidates both. Matching follows the same filename and relative path rules as a config search. If several files share a name, choose the full path to narrow the suggestions to one file. Autocomplete never reads entry values or comments, records partial text in audit logs, or returns choices to a member, channel, or guild that fails the normal lookup access checks.

## Version Checks

`/lookup latest` privately compares the clean snapshot with upstream releases for this plugin, CMILib and Paper. `/lookup latest public:true` shares a compact version list without local snapshot details, timestamps or unrelated plugins. Both replies recommend **stable Paper 26.3 for Zrips** and show **26.4.1** separately when available.

When the available listings still trail a verified numeric release in the clean catalog, public replies show the newer catalog version with a `verified release; upstream listing is behind` label. Private replies also show the upstream version. Development and prerelease artifacts do not override a published version this way. Public replies require an available upstream result for both plugins with version checks enabled.

Each **Paper** label links to that upstream build’s official JAR when PaperMC Fill supplies a valid `server:default` URL. The bot accepts only an HTTPS object URL on `fill-data.papermc.io` with that exact version and build in the filename. If the link is missing or unsafe, the public label stays unlinked. The private snapshot line can fall back to the Paper project page.

The bot makes two direct [PaperMC Fill](https://docs.papermc.io/misc/downloads-service/) build-list requests per successful scan. It selects the highest stable build for `PAPER_VERSION=26.3` and `PAPER_VERSION_CHANNELS=STABLE`. Only this line drives clean snapshot upgrades, update alerts and release-note comparisons.

The second request checks exactly `26.4.1`. Its latest build appears with the channel reported by PaperMC, including alpha, beta, experimental or stable. It stays informational even after a stable release. The bot skips version discovery and never substitutes another patch or release candidate.

After an outage, matching last-known versions keep their exact links across restarts and are marked as stale. With no suitable history, the bot reports an unavailable stable check or omits the optional comparison. A failed comparison alone does not trigger a tracked update alert. A private changes report identifies incomplete comparisons when a tracked source is stale or unavailable.

`/lookup latest scope:all` privately lists every jar in the clean reference server, support dependencies such as LuckPerms and PlaceholderAPI, and the tracked CMI companion resources. Public output is intentionally limited to the current channel context, so `scope:all public:true` is rejected privately.

`/lookup latest changes:true` privately appends the version differences and bounded release notes for updates between the clean snapshot and the latest checked versions. `scope:all` applies the same report to every pending tracked update. Release details are loaded lazily only when requested, cached by exact version pair, limited to fixed trusted providers and response sizes, converted to plain mention-safe text, and globally capped before Discord rendering. Spiget update posts cover tracked plugin resources, Paper build metadata supplies commit messages, LuckPerms uses its public changelog metadata, and PlaceholderAPI uses its GitHub releases. Resources without a trusted structured feed retain the version comparison and get a safe release-history link; individual provider failures do not hide the version diff. `changes:true public:true` is rejected because release-note details are private-only.

The all-resources response is grouped for readability: the first private message lists the main Zrips plugins, and the second lists CMI companion resources followed by Paper and other third-party resources.

The CMI companion section tracks CMI-API, CMI-Bungee, CMI-Velocity, CMI-Vault and CMI-E-Injector through their official GitHub or Zrips sources. The refresh copies the JARs from `servers/_template-Paper-26.3/companions/` to `servers/Paper-26.3/companions/`. Keep them out of `plugins/`. The API, proxy plugins and injector are for version comparisons only.

For the test server, use [Zrips’ CMI-Vault build](https://www.zrips.net/cmivault/). The 1.7.4 download identifies itself as `1.7.3-CMI` in Paper. When upgrading, verify the official download and update `cmiVaultJar` and `cmiVaultSha256` in `runtime-exporter/compatibility.json` together. The launcher checks the local file on every start without downloading it again.

Most tracked Spigot resource versions are checked through the public Spiget API. Residence is checked directly through its official free Zrips listing at `https://zrips.net/Residence/`, Paper builds through Paper's official Fill API, LuckPerms through its official metadata service, and PlaceholderAPI through its latest successful Jenkins artifact. Spiget and Zrips listing requests use a unique cache key because their cached pages can otherwise lag behind a plugin release. CMI companion downloads use their Zrips listings, while CMI-API uses its GitHub project version. PlaceholderAPI output includes both its plugin version and Jenkins build number. A failed or disabled network check never prevents the bot from starting; the command continues to show the local inventory.

### Fallbacks and request limits

Ordinary `/lookup latest` replies read the current snapshot. The bot checks alternate sources only when needed during a refresh. Private replies show which backup answered and why it was needed. Overlapping refreshes share identical requests while they are in progress.

- If Spiget or the Residence listing fails or falls behind a known numeric release, the bot makes one request to Spigot's resource API. It requires the exact resource ID and a numeric version at least as recent as the known release. An older listing cannot erase a previously detected pending update.
- If PlaceholderAPI's Jenkins server is unreachable or falls behind a confirmed build, the bot compares HelpChat's official Maven development and release indexes. Only development versions with an explicit build suffix supply a build number. A final version supersedes its same-version development builds. A missing or inconsistent index leaves the original failure visible. The bot uses Maven only for version metadata. Jenkins remains the source of the runnable plugin JAR.
- If a current version cannot be established, the bot marks the last successful result as last known or reports the resource as unavailable. Paper keeps the exact build, channel and validated JAR link. The preview never replaces stable Paper. Cached results and active provider pauses survive restarts in the ignored `VERSION_STATE_PATH` file.

Version checks and on-demand release notes share a queue per site. The bot spaces requests to Spiget and Zrips by at least 250 ms and requests to Spigot and HelpChat by at least one second. A rate limit pauses that site for the server's `Retry-After` period, or the configured cooldown if no delay was supplied. The local retry cap never shortens a server-requested wait. Two consecutive temporary failures for distinct resources on a shared site also pause that site.

Startup allows 35 seconds for network checks so the bot can connect even during an outage. Other transient errors use bounded backoff with jitter. Shared-site timeouts move on immediately, and repeated failed checks open a per-resource circuit. Fifteen minutes after a scan with temporary failures, the bot makes one recovery pass for those resources only, including a failed preview check. It still honors provider pauses. A healthy reload cancels the follow-up, and a failed follow-up waits for the next regular scan. A partial recovery leaves the full scan timestamp intact.

Version controls:

- `VERSION_CATALOG_PATH=data/versions.json`
- `VERSION_STATE_PATH=logs/upstream-versions.json`
- `VERSION_CHECK_ENABLED=true`
- `VERSION_CHECK_INTERVAL_HOURS=12`
- `VERSION_CHECK_TIMEOUT_SECONDS=8`
- `VERSION_CHECK_MAX_ATTEMPTS=3`
- `VERSION_CHECK_RETRY_BASE_MS=250`
- `VERSION_CHECK_RETRY_MAX_MS=2000`
- `VERSION_CHECK_CIRCUIT_FAILURE_THRESHOLD=3`
- `VERSION_CHECK_CIRCUIT_COOLDOWN_SECONDS=300`
- `PAPER_VERSION=26.3`
- `PAPER_VERSION_CHANNELS=STABLE`

The running bot schedules upstream checks in memory. Restarting resets that timer. The upstream check updates release metadata. A separate [operator refresh](docs/daily-plugin-refresh.md) rebuilds plugin indexes and the clean snapshot. Set the version interval to 1–596 hours to stay within the Node timer limit.

### Paper Compatibility

`runtime-exporter/compatibility.json` pins the internal tools to Paper `26.3` build `279` on `STABLE`, API `26.3.build.279-stable`, exporter `1.0.1`, Java bytecode target `25` and test JVM `27`. The bot accepts only `PAPER_VERSION=26.3` and `PAPER_VERSION_CHANNELS=STABLE`. Startup rejects a missing channel or a mismatch. Moving support to another release line requires a deliberate change to [the Paper policy](src/paperPolicy.js), compatibility metadata, configuration defaults, tests and documentation.

Verify the tracked metadata, PaperScript source/config, installed jar checksum, exact API jar, JDKs, and the live latest build on the pinned channel:

```bash
npm run check:paper
```

Run maintained-server startup, plugin-list, exporter-enable, and clean-shutdown checks:

```bash
npm run smoke:java27
```

The maintenance scripts discover installed Oracle JDKs on every invocation using `/usr/libexec/java_home -F -v 25` for compilation and `/usr/libexec/java_home -F -v 27` for tests. Patch installation paths are not stored in the project. `ONE_MB_BUILD_JAVA_HOME` and `ONE_MB_TEST_JAVA_HOME` can deliberately select installed homes on another machine; the smoke command also accepts a validated `--java-home`. Each selected tool must report the expected major and vendor `Oracle Corporation`. Missing JDKs, wrong vendors, and invalid explicit selections fail without downloading or falling back to a different installation.

`npm run build:exporter` deletes the previous exporter build output and compiles with Oracle JDK 25 and `--release 25`; the resulting class major must be `69`. `npm run refresh:data` performs that clean build against the exact Paper API, then exports clean metadata using Oracle JDK 27. `npm run smoke:java27` also runs Paper on Oracle JDK 27. Build and smoke output reports the selected executable, actual version and vendor. Ambient `JAVA_HOME` does not select the toolchain. Legacy individual `JAVA_BIN`/`JAVAC_BIN`/`JAR_BIN` overrides are rejected, and Java option injection variables and `CLASSPATH` are removed from child environments so they cannot override compiler or JVM flags. There is no Gradle/Maven wrapper or automatic toolchain provisioning in this project.

Run `npm run check` for the full Node.js test suite, documentation drift, and offline Paper compatibility checks, followed by `npm run check:paper` and `npm run smoke:java27` for live build verification and the installed Paper integration test. The bot and its automated unit tests are Node.js, not JVM applications; the Java verification covers clean exporter compilation, metadata export, and test-server startup/shutdown, not interactive player behavior.

Each smoke command requires Paper readiness, the manifest's exporter version, a completed `lookupexport`, and a successful shutdown. Startup, export, and shutdown have separate deadlines; a hung shutdown is terminated. The log retains plugin warnings and errors for review, including optional-integration warnings that do not prevent export.

The automated server binds only to the loopback interface using [Paper's CLI options](https://docs.papermc.io/paper/reference/cli-arguments/). It uses a temporary copy of `server.properties` because Paper saves the command-line address. Metadata export does not require the incubating Vector API, so the runner omits it. The smoke summary counts JVM `WARNING:` lines alongside Paper warnings.

Some LuckPerms releases use reflection to update final fields in Bukkit permissions and Brigadier command suggestions. On Oracle JDK 27 and Paper 26.3, the runner passes [`--enable-final-field-mutation=ALL-UNNAMED`](https://docs.oracle.com/en/java/javase/27/docs/specs/man/java.html) only when a single LuckPerms JAR matches the filename and SHA-256 in `luckPermsFinalFieldMutation`. This grants access to **all classpath code in that test JVM**. No global Java options or plugin settings change.

The [daily refresh](docs/daily-plugin-refresh.md) tests each verified LuckPerms upgrade with Java's defaults on the first boot. A confirmed LuckPerms final-field warning triggers a trial of the new JAR's hash on the second boot. A clean first boot removes the previous exception. The refresh keeps the decision only after validation and template promotion succeed. An unchanged release reuses the saved decision.

The operator manages `eula.txt` in the test template. The refresh copies it unchanged. Startup requires an existing `eula=true` setting and stops if the file is absent or disabled. The runner never writes the setting or passes [Paper's EULA override](https://docs.papermc.io/paper/reference/system-properties/#commojangeulaagree).

Some Paper 26.3 builds bundle OSHI 6.9.0, whose version table lacks the [macOS 27 Golden Gate name](https://support.apple.com/en-us/109033). On macOS 27, the daily refresh tries each new stable 26.3 build with the standard launcher first. If OSHI reports the missing name, the runner tests a temporary Java 25 launcher on Oracle JDK 27. It supplies the missing name to OSHI without changing either JAR, the reported OS version or logging settings.

The [two startup checks](docs/daily-plugin-refresh.md#macos-27-detection) keep the workaround only for the verified Paper build and SHA-256 in `macOs27NameTable`. Once the standard launch works on both boots, the refresh removes that setting automatically. Unchanged builds reuse the verified decision.

The [daily test server report](docs/daily-plugin-refresh.md#test-server-alerts) flags new warnings and errors from both boots in one private scheduled notification. A recurring problem stays quiet until it clears on a successful refresh and returns. A warning that becomes an error gets a new alert. Manual smoke tests leave this history alone.

`npm run check` performs syntax plus offline compatibility drift validation. `npm run check:paper` additionally contacts Paper's official Fill API and fails if the pinned build is no longer the latest stable 26.3 build.

## Cache Behavior

All indexed YAML plus curated and jar-generated log data is loaded into RAM during startup. Profile loaders share the bounded `CACHE_LOAD_CONCURRENCY` pool; shared CMILib profiles finish before dependent plugin profiles begin. `/lookup reload` without options globally refreshes every plugin cache, reloads the version catalog, and refreshes upstream version checks. `plugin:` narrows the cache reload to one context, and `profile:` narrows it to one profile. A profile without `plugin:` uses the current channel context. Selective reloads intentionally leave version data and unrelated cache snapshots unchanged.

Before parsing a profile, the bot takes a safe source snapshot and computes a SHA-256 fingerprint from exact file content and repository-relative names. When the source fingerprint, profile settings, schema, and index-format version all match, startup or reload hydrates the compact gzip artifact instead of reparsing it. Any source change, parser-format bump, missing artifact, malformed payload, unsafe artifact, or validation failure causes a rebuild from authoritative source data. YAML document context is restored as shared non-enumerable metadata, so expandable results behave the same after a cache hit.

Derived artifacts live under `DERIVED_INDEX_PATH` (default `logs/derived-indexes`), which startup validation restricts to a dedicated child of the ignored private `logs/` directory. The directory is owner-only (`0700`), artifacts are owner-only (`0600`), filenames are opaque hashes, and compressed and expanded sizes are bounded. Cache metadata adds no host path or operational identifier; the payload contains only the same repository-relative indexed data already held in RAM. Artifacts are only an optimization; a rejected or unwritable artifact never becomes authoritative and normal source loading remains available.

Each indexed YAML file retains one shared in-memory line snapshot so an authorized result can reconstruct its complete nested block without rereading the filesystem. Expansion is available only for safe YAML paths beneath the active plugin or shared roots. The selector contains only an opaque session ID and numeric result choices, and every selection revalidates the original member, role, guild, channel, plugin context, visible page, and cache generation. Sessions expire automatically; a reload immediately makes earlier selectors stale.

Repeated identical searches reuse a least-recently-used result cache bounded by `SEARCH_RESULT_CACHE_MAX_ENTRIES` (default 256, zero disables it). Plugin context, profile, normalized query, file filter, mode, and retained-result limit are part of the key. Any successful full or selective cache reload invalidates all retained results; a failed or discarded reload leaves them untouched. Health and metrics expose aggregate size, hit, miss, and eviction counts only, never cache keys or query text.

CMILib is cached once through the `CMILIB_*_INCLUDE_GLOBS` profiles. Plugin contexts retain only their own entries, then compose the matching shared CMILib config, language, and placeholder entries into searches at read time. This preserves the same `/lookup` results and per-context stats without retaining another copy of every CMILib entry for every Zrips plugin.

The startup, reload, and debug global totals describe entries actually retained in RAM: local plugin entries plus one CMILib copy. Per-context `/lookup stats` totals continue to describe everything searchable in that channel, including shared CMILib data. Legacy plugin include globs that still mention `CMILibPlugin/**` are excluded from local caches defensively.

Reload is transactional. The next search cache and version snapshot are prepared separately from live state while lookups continue using the previous snapshots. Both are committed together only after every profile and the version catalog finish successfully; otherwise the prepared data is discarded and the complete previous state remains active.

Startup checks for duplicate channel routes, unsafe paths, unsupported loaders or version sources, malformed or duplicate entries, incomplete cache summaries and mismatched version-catalog contexts before Discord login. Each required generated index must contain a usable entry before duplicate removal, even when curated entries already cover every result. The shared CMILib placeholder profile explicitly allows an empty result.

Use reload after adding, replacing, renaming, or removing indexed files:

```text
/lookup reload
/lookup reload plugin:current
/lookup reload profile:language
/lookup reload force:true
/lookup reload plugin:current profile:config force:true
```

The command is restricted to `ADMIN_ROLE_IDS`. `force:true` bypasses the selected derived artifacts, parses a fresh source snapshot, validates it, and atomically replaces only the corresponding derived files after success. It never recursively clears a directory and never deletes or modifies source data. Regular searches continue to use the old in-memory snapshot until reload or restart completes.

Reload reports are private. If the global per-plugin breakdown exceeds one Discord message, the bot continues it in additional ephemeral follow-ups instead of trimming contexts from the end.

`/lookup stats` reports only the current plugin context. Startup and a full `/lookup reload` report every context, followed by a separate `Shared CMILib data` section. Selective reloads report only the requested plugin or profile.

`/lookup files` and `/lookup categories` are support-role-only and ephemeral. The file browser accepts only fixed cache-profile choices, lists only safe plugin-relative names already present in memory, and never accepts a path or reads file contents. Traversal, hidden paths, credential-like names, key formats, log files, and files outside the active plugin/shared roots fail closed.

## Admin Data Alerts

Aggregate alerts are disabled unless `DISCORD_ADMIN_ALERT_CHANNEL_ID` names a text channel in the configured guild. When enabled, the bot checks for stale clean data, overdue or failed upstream checks, retained last-known results, and tracked updates. Update alerts name the public tracked resources and show their clean-snapshot-to-upstream version transitions.

When a check fails after its retries, the alert names the affected resource, gives a short reason such as a timeout or HTTP status, and shows its last known version if available. A change in the affected resource or reason triggers a new alert even if the failure count stays the same. Unchanged alerts stay quiet across restarts and deployments until the configured reminder interval (24 hours by default). A new version or a changed incident alerts immediately. Recovery is announced once. After successful delivery the bot stores only a timestamp, schema version and hashes of the destination and incident in the shared, private `logs/attention-state.json` file. An unreadable receipt leaves alerts enabled. Alert text and logs omit resource IDs, URLs, paths, hostnames, channel IDs, and raw errors. Admins can use `/lookup alerts-test` to send a clearly marked delivery test that also summarizes the current data state without changing incident or recovery deduplication.

## Manual Release Announcements

The [release announcement guide](docs/release-announcements.md) covers private previews and manually approved publication to following channels. Run `npm run announcements -- status` on the configured operator workstation to compare the latest published versions with the clean snapshot. Use `npm run announcements -- prepare cmi cmilib` to draft a combined Highlights card.

A successful deployment can prepare drafts locally. Public posting stays disabled by default. A verified private preview and separate operator approval are required before publication. The release workflow has no Discord command and never runs from an update alert.

## Health Output

`/lookup health` is admin-only and ephemeral. It reports the release, uptime, Discord readiness, cache readiness and freshness, aggregate derived-index reuse/rebuild/rejection counts, clean-data generation time, upstream version-check state, startup-validation state, bounded command/search/reload/AI aggregates, process memory, and service-log protection state. It intentionally omits query text, channel and role IDs, routes, hostnames, usernames, and filesystem paths.

## Zero-cost Local AI

`/lookup ask question:<text>` is private and restricted to `AI_ROLE_IDS`, which defaults to the admin-role list. It retrieves a bounded set of matches only from the active plugin's existing in-memory indexes, removes unsafe paths, redacts credential-like values, and sends only an evidence ID, profile name, entry name, and snippet to a local Ollama model. Discord identities, channel or role IDs, hostnames, source URLs, repository paths, arbitrary files, conversation history, and audit metadata are never included in the model request.

The model must return a bounded JSON object whose citations refer only to supplied evidence IDs. The bot validates those IDs and adds commit-pinned source links itself, so the model cannot invent or alter links. Evidence is explicitly treated as untrusted data rather than instructions. Responses containing external URLs, private paths, private-key material, invalid citations, malformed JSON, or unexpected model identity are rejected.

The only supported provider is a non-cloud Ollama model over an IPv4 or IPv6 loopback HTTP address. Remote endpoints, `localhost` name resolution, cloud model names, external providers, and any nonzero paid budget fail startup validation. There are no API-key variables or paid SDK dependency. `AI_EXTERNAL_PROVIDERS_ENABLED` must remain `false`, and `AI_PAID_BUDGET_USD` must remain exactly `0`.

If Ollama is stopped, busy, times out, exceeds its local daily/monthly resource limit, returns unsafe output, or does not have the configured model installed, the command returns the nearest cited lexical evidence instead. It never falls through to an internet provider. Ordinary lookups remain deterministic and never load or call the model; local generation happens only for `/lookup ask` or an authorized `summary:true` request.

The default local model is `qwen3:8b`. LookupBot never installs software or downloads models during startup, dependency installation, source updates, or deployment. After an operator explicitly approves the substantial download, the narrow installer uses the official [Homebrew Ollama formula](https://formulae.brew.sh/formula/ollama), writes an owner-only local configuration, disables cloud features as described in the [Ollama FAQ](https://docs.ollama.com/faq), installs a loopback-only user LaunchAgent, pulls only the approved model, and verifies structured local generation:

```bash
npm run remote:ai-install
```

The operation is safe to repeat. It preserves unrelated Ollama server settings, never prints private paths or machine identifiers, and leaves the bot's cited fallback available if installation, startup, download, or verification fails. It does not sign in to Ollama, enable web search, configure network access, add API keys, or enable a paid provider.

The default bot settings already enable local AI and Ollama, use a loopback-only Ollama address, and select `qwen3:8b`. The generated `.env.example` contains the exact defaults. Use `/lookup ai-status` from Discord or the private operator wrapper to verify readiness without revealing operational details:

```bash
npm run remote:ai-status
```

`/lookup ai-status` reports local readiness, deterministic fallback readiness, the `$0.00` hard limit, and UTC day/month aggregate request and token counters. The owner-only `logs/ai-usage.json` state contains only those bounded counters. It never stores questions, prompts, evidence, answers, Discord identities, routes, endpoints, hostnames, or paths.

## Debug Output

`/lookup debug` is admin-only, ephemeral, and reports:

- active plugin and channel route
- tracked contexts and supported commands
- context/global cache totals and largest bucket
- cache and version-check timestamps
- clean version-catalog plugin count
- Paper build, exact API coordinate, and exporter Java target
- Node and discord.js versions
- process uptime, RSS, and heap usage
- project and per-plugin disk footprints
- active test-channel overrides

## Security

- Access is matched by immutable Discord role IDs, never role names.
- AI status, health, debug, reload, and test-context changes are admin-only.
- Local AI features use their own role-ID list and hard enable switch. They have no API credentials or paid-provider path.
- AI questions reject likely secrets, authorization tokens, private keys, Discord IDs, traversal, and private absolute paths before retrieval or generation.
- Only redacted, safe indexed evidence can reach the loopback model. Model output citations, links, length, structure, and safety are revalidated before display.
- Queries have configurable length, filler-word, and character validation.
- Short valid terms such as `rt`, `rtp`, `tp`, and placeholders can be allowlisted.
- Discord mentions are disabled on all bot responses.
- `file:` only resolves against files already indexed in the active plugin profile.
- `/lookup files` never reads from a user-supplied path or returns file contents.
- Autocomplete fails closed for unauthorized contexts and derives choices only from safe cached metadata, never values, comments, partial-query logs, or arbitrary filesystem reads.
- Pagination, retry buttons, refinement forms and related menus share bounded sessions. Random session IDs contain no query, user, route or path data. Each click and form submission rechecks the owner, support role, guild, channel, plugin and cache generation. Sessions expire automatically. Reloads invalidate earlier results.
- Expanded YAML is materialized only from the already-indexed in-memory snapshot, never from a user-selected path or a new filesystem read. Replies are private, attachment size is capped, non-empty credential-like values are redacted, and unsafe or credential-like paths receive no expansion control.
- Pinned source links require a full deployed commit and a safe path beneath the active plugin or shared root; short revisions, mutable branches, private hosts, traversal, and credential-like targets produce no link.
- A sliding-window limit follows each user across every subcommand, so switching commands cannot bypass throttling.
- Authorized support commands also share per-channel and process-wide windows to contain coordinated bursts.
- Lookup, AI-summary, and grounded-question operations retain separate per-user cooldowns; lookup throttling runs before cache filtering.
- Debug has a global cooldown, while reload has both a global cooldown and a single-flight guard.
- Derived-index reads reject symlinks, wrong-owner files, malformed or oversized payloads, stale fingerprints, and invalid hydrated entries. Writes use owner-only temporary files plus atomic replacement, and force rebuilding can target only the bot's opaque derived artifact names.
- Rate-limit state is memory-bounded and expired buckets are pruned automatically.
- Repeated rate-limit audit events are coalesced to prevent JSONL log flooding.
- Ordinary command audit records in `logs/cmibot-usage.jsonl` can include user identifiers, channel and guild IDs, and search terms. Restrict access and review retention. For `ask`, `ai-status` and private AI summaries the bot logs only command and request metadata, outcome and bounded counters or status fields. The new policy applies to future writes. Logs rotate at `AUDIT_LOG_MAX_SIZE_MB` and keep at most `AUDIT_LOG_MAX_FILES` archives.
- Service output is one JSON object per line. Discord commands receive random request IDs, completion records include elapsed milliseconds, and service error serialization omits stacks, sensitive fields, absolute paths, common credential forms, and Discord snowflakes.
- Info and error service streams rotate independently before `SERVICE_LOG_MAX_SIZE_MB`, retain at most `SERVICE_LOG_MAX_FILES` archives each, and prune only their own archives when the `SERVICE_LOG_MIN_FREE_MB` reserve is threatened. If the reserve remains low, new service records are dropped instead of consuming it.
- Metrics use fixed low-cardinality buckets and counters. They never retain query terms, user/channel IDs, file paths, host data, or dynamic labels.
- `.env.example`, the JSON schema, and configuration/profile references are generated only from static metadata. The generator never reads `.env` or process environment values, and all secret and Discord-ID fields remain blank.
- Every interaction runs behind a top-level rejection boundary. Unexpected command and fallback-response errors are logged without terminating the bot.
- Discord client and shard errors have explicit listeners so an emitted runtime error cannot become an unhandled `error` event.

The abuse-control defaults are configurable. Set a limit or its window to `0` to disable that layer:

```dotenv
COMMAND_USER_RATE_LIMIT=10
COMMAND_CHANNEL_RATE_LIMIT=30
COMMAND_GLOBAL_RATE_LIMIT=100
COMMAND_RATE_WINDOW_SECONDS=30
LOOKUP_COOLDOWN_SECONDS=3
SUMMARY_COOLDOWN_SECONDS=15
DEBUG_COOLDOWN_SECONDS=10
RELOAD_COOLDOWN_SECONDS=30
RATE_LIMIT_AUDIT_COOLDOWN_SECONDS=30
AUDIT_LOG_PATH=logs/cmibot-usage.jsonl
AUDIT_LOG_MAX_SIZE_MB=10
AUDIT_LOG_MAX_FILES=5
SERVICE_LOG_MAX_SIZE_MB=10
SERVICE_LOG_MAX_FILES=5
SERVICE_LOG_MIN_FREE_MB=256
METRICS_LOG_INTERVAL_MINUTES=5
```

## Generated Configuration Reference

`src/configMetadata.js` is the canonical documentation metadata for bot environment variables and plugin profiles. Regenerate the blank-safe example, JSON schema, and Markdown references after changing configuration:

```bash
npm run docs:generate
npm run docs:check
```

Generated references are committed under `docs/generated/`. `npm run check:bot` fails when they drift from the metadata. Runtime configuration validation remains authoritative for operational behavior.

## Install

Requirements:

- Node.js 26.15.1 or later on the 26.x LTS line. Development and CI use the exact version in `.node-version`.
- For snapshot maintenance, install Oracle JDK 25 to compile the exporter with `--release 25`.
- Use installed Oracle JDK 27 to run the disposable reference server and smoke test.
- `unzip` for reading plugin metadata from jars

Install and start:

```bash
npm ci --ignore-scripts
# Only for a new checkout. Keep an existing private .env.
test -e .env || install -m 600 .env.example .env
# Configure Discord access in .env before starting a development instance.
npm start
```

`npm ci --ignore-scripts` installs the lockfile without package lifecycle hooks. Use `npm install` only for intentional dependency changes. Discord.js is the sole direct production dependency. Node’s [built-in environment parser](https://nodejs.org/api/util.html#utilparseenvcontent) reads `NAME=value` entries after the file safety checks. Quote values containing `#` or spaces. Existing process variables take precedence.

### Toolchain responsibilities

Node runs the JavaScript directly. For a runtime update, verify the [latest Node.js LTS](https://nodejs.org/en/download), update `.node-version` and the matching `engines.node` floor in both package files, run the checks, and verify the installed runtime on the deployment host. Changing the pin does not install Node on the host.

Only clean-reference maintenance needs Java. The exporter build uses the installed JDK tools and exact API from `runtime-exporter/compatibility.json`. The lightweight bot host needs neither Paper nor a JDK. See [Paper compatibility](#paper-compatibility) for the build and smoke checks.

After Homebrew upgrades, use the managed restart or deployment workflow to verify startup. Generated Node service definitions use a verified stable Homebrew formula link so removing an old Cellar version does not break the next launch; explicit executable overrides are preserved. The local AI installer also preserves its validated executable link. An existing Node service definition is refreshed by `restart` or `deploy`.

Fill in the Discord token, application ID, guild ID, channel IDs, and role IDs in `.env`. The real `.env` is ignored and must be created independently on each machine. Startup, service installation, and deployment reject symbolic links, files owned by another account, and group- or world-accessible permissions. Existing installations can be corrected with `chmod 600 .env`.

Local Ollama support is enabled by default but remains safe when Ollama or the configured model is absent because cited lexical fallback stays active. No API key is accepted or required. Set `AI_ENABLED=false` to disable model generation entirely while keeping normal lookup commands deterministic.

## Managed macOS Service

The production host can run LookupBot as the per-user LaunchAgent `com.mrfdev.cmibot`. The tracked `operations/com.mrfdev.cmibot.plist` is a sanitized template with no username, home path, executable path, Discord ID, or credential. `./scripts/install` renders an owner-readable host-local definition from the current project and Node executable. Installing or loading it is an explicit host-administration step and is never performed by `npm ci`.

Operator commands:

```bash
./scripts/install
./scripts/ai-install
./scripts/status
./scripts/ai-status
./scripts/start
./scripts/stop
./scripts/restart
./scripts/logs --lines 100
./scripts/logs --follow
```

`status` exits `0` when launchd reports a running process and `3` when the job is stopped or waiting. `start` bootstraps an unloaded job or kickstarts a loaded-but-waiting job. `stop` uses `launchctl bootout`, which gives the Node process time to handle `SIGTERM`; `restart` safely refreshes the installed definition, then unloads and bootstraps the job so launchd remains the only process owner. A same-process managed entrypoint captures both current structured records and legacy release output into the bounded streams. It does not spawn a second bot process, and it keeps health-checked rollback compatible with older releases.

From an authorized operator workstation, create the private configuration once:

```bash
cp .cmibot-remote.example.json .cmibot-remote.json
chmod 600 .cmibot-remote.json
```

Fill in the private SSH destination and absolute remote paths in `.cmibot-remote.json`. The file is ignored by Git and must remain local. Then use the remote wrapper instead of the host-local commands:

```bash
./scripts/remote status
./scripts/remote ai-install
./scripts/remote ai-status
./scripts/remote restart
./scripts/remote configure-alert-channel
./scripts/remote configure-test-channel
./scripts/remote update
./scripts/remote logs --lines 100
./scripts/remote logs --follow
./scripts/remote deploy
./scripts/remote deploy --rollback
```

To register clean plugin downloads with UpdateAlerts, optionally set `updateAlertsRoot` in the private remote configuration to the absolute **local** UpdateAlerts operator directory. Install its maintenance tools first. After a successful forward deployment the wrapper runs the local confirmation sync for CMI, CMILib, TradeMe and SelectionVisualizer. The sync requires the live catalog to match the clean export. Raw refreshes, failed deployments and rollbacks skip registration. If registration fails, the deployed bot stays online and the wrapper prints a retry warning. Run the UpdateAlerts sync again after resolving the warning.

The wrapper reads its destination only from the owner-readable local configuration, uses non-interactive SSH authentication, and accepts only the documented operations and options. `ai-install` is the explicit, substantial-download operation described above and is never invoked by an ordinary update or deployment. `ai-status` checks only the loopback Ollama service and configured local model, then emits a generic readiness result plus the zero-cost safety locks. `update` runs the fail-closed source updater remotely with a minimal executable path derived from the configured Node location; it does not restart or activate a release. The wrapper is an operator tool and is never exposed through Discord. Do not put host aliases, usernames, private paths, credentials, or other infrastructure identifiers in tracked files or public tickets.

The two `configure-*` operations read exactly one Discord channel ID from standard input and never accept it as a command-line argument. `configure-alert-channel` replaces the private admin-alert destination. `configure-test-channel` adds a channel to both the allowed-channel and test-channel lists, while refusing a channel already assigned to a plugin route. Both operations validate the existing private configuration, replace it atomically with owner-only permissions, and omit the identifier from output and remote command arguments. They do not restart the bot, so use the normal guarded restart or deployment afterward to load the new setting.

For interactive input without putting the identifier in shell history, use a temporary hidden variable:

```bash
read -rs private_channel_id
printf '%s\n' "$private_channel_id" | ./scripts/remote configure-alert-channel
unset private_channel_id
```

Use the same pattern with `configure-test-channel` when adding a private test route.

Deploy the currently committed, clean Git revision with:

```bash
./scripts/deploy
```

Deployment data is generated under ignored `.deploy/`. The deployer acquires an exclusive lock, exports only the committed Git revision to a new release, links the host-specific `.env` and persistent `logs/` directory instead of copying them, runs `npm ci --ignore-scripts` and `npm run check:bot`, and only then atomically switches `.deploy/current`. After launchd restarts the bot, deployment succeeds only when the job is running and a fresh structured `discord.connected` health record appears in the service log. Legacy connection lines remain accepted so rollback can verify an older release. A failed health check automatically restores, restarts, and verifies the preceding release.

The last two verified releases can be swapped explicitly with:

```bash
./scripts/deploy --rollback
```

The LaunchAgent points at `.deploy/current`. Each release is assembled with its generated `node_modules` during staging and is left unchanged after activation; `.env`, usage logs, upstream-version state, and rebuildable derived indexes remain shared at the project root across deploys and rollbacks.

## Continuous Integration

GitHub Actions runs on pushes to `main`, pull requests and manual dispatches. The macOS job checks indexed files with `npm run check:public` before installing dependencies and running `npm run check:bot`. The Ubuntu job runs the production dependency audit. Both use `.node-version` and `npm ci --ignore-scripts`.

The workflow has read-only repository permissions, receives no repository secrets, disables checkout credential persistence and automatic package-manager caching, and pins official actions to immutable commit SHAs. Dependabot monitors both npm packages and GitHub Actions references.

## Dependency Maintenance

- `npm run audit:deps` checks production dependencies for moderate-or-higher security advisories.
- `npm run outdated:deps` reports direct dependency drift. npm exits with status `1` when updates are available, which is expected for this informational command.
- Weekly Dependabot checks group compatible npm and GitHub Actions minor and patch updates into reviewable pull requests. Major updates remain separate and are never merged automatically.
- Keep `package-lock.json` committed, review dependency diffs, run `npm run check`, and rerun `npm run audit:deps` before deploying an update.

## Safe Source Updates

Source updates and deployments are operator-invoked; the bot never pulls code, installs dependencies, restarts itself, or creates an operating-system schedule. An occasional check, such as once per month or before a planned maintenance restart, is enough for now:

```bash
npm run update:check
```

This fetches remote metadata and reports whether the current tracked branch is current or has a safe fast-forward available. It does not change tracked files. If an update is available, run:

```bash
npm run update:safe
```

The updater requires a clean worktree, an attached branch, and a configured upstream. It refuses local-ahead or diverged histories, and its only source-changing Git operation is `git pull --ff-only`; it never stashes, resets, switches branches, merges, or rebases. If `package.json` or `package-lock.json` changed, it runs `npm ci --ignore-scripts` against the committed lockfile. It then runs the portable bot syntax and test suite with `npm run check:bot`.

On a host where the managed LaunchAgent has been installed, follow a successful source update with `./scripts/deploy`; do not run a second manual `npm start` process. A failed fetch, pull, dependency install, release verification, or health check exits nonzero, and deployment keeps or restores the preceding verified release. The full developer check remains `npm run check`, which additionally verifies the locally maintained Paper/JDK environment and is intentionally not required on a lightweight remote bot host.

## Local CLI

The CLI defaults to CMI, or accepts a plugin context first:

```bash
npm run lookup -- cmi stats
npm run lookup -- jobs config --file generalConfig.yml income
npm run lookup -- tryme config reward
npm run lookup -- bottledexp language experience
npm run lookup -- cmi latest
npm run lookup -- cmi latest all
npm run lookup -- cmi latest --changes
npm run lookup -- cmi latest all --changes
```

## Verification

```bash
npm run check
npm run build:exporter
VERSION_CHECK_ENABLED=false npm run lookup -- cmi stats
VERSION_CHECK_ENABLED=false npm run lookup -- jobs stats
VERSION_CHECK_ENABLED=false npm run lookup -- bottledexp stats
```

## Git Safety

Before committing, stage only reviewed files and run `git diff --cached --check` and `npm run check:public`. The latter reads the Git index. It rejects private paths, links, unapproved plugin files and selected sensitive patterns in plugin data. It cannot certify every file or remove anything from history. CI repeats this check **after** upload, so local review is essential.

Review generated defaults and translations for permission to redistribute them. The bot’s license applies to its own code. Keep private or unapproved data out of public revisions. If public source links are disabled or become inaccessible, Discord can still show the indexed file and line information.

- `.env`, `logs/`, `node_modules/`, databases, keys, macOS metadata, and the entire `servers/` tree are ignored.
- `.env.example`, generated clean plugin files, curated and jar-generated `data/` files, refresh scripts, and `data/versions.json` are tracked.
- Always inspect `git status --ignored --short` before the first push from a new machine.
