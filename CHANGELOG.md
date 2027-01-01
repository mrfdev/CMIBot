# Changelog

This file records material LookupBot changes by ship date. User-facing examples intentionally omit private identifiers, infrastructure details, credentials, and host-specific paths.

## 2027-01-01

- Show up to five highlights per plugin. Place the link reminder directly above each shortened release’s Changelog button.
- Prepare manual release announcements from the clean catalog and exact changelogs. Add silent private Highlights previews, optional illustrations, numbered detail pages and a publication record that prevents repeat pings on retry.
- Let operators prepare pending drafts after a healthy deployment. Publishing to followers requires a separate, explicitly confirmed action.

## 2026-12-31

- Report new test server warnings and errors in the private daily refresh notice. Remember active issues across runs and alert again after recovery or escalation.

## 2026-12-30

- Recheck macOS 27 detection on each daily stable Paper 26.3 upgrade. Keep the name table only for a verified build that needs it and remove it when standard startup succeeds twice.
- Check each verified LuckPerms upgrade during the daily refresh and automatically update or remove its Java compatibility hash after testing both boots.
- Run Paper exports on loopback with temporary settings, omit the unused Vector module and enable Java 27 final-field updates for the test JVM only when the reviewed LuckPerms 5.5.106 JAR matches. Count JVM warnings in the smoke summary.
- Preserve the test template's EULA file and supply the missing macOS 27 name to Paper 26.3 during clean refreshes and smoke tests.
- Load the verified CMI-Vault companion on the Paper test server. Check CMI economy and LuckPerms permissions during refreshes and keep the original CMI economy setting in lookup results.
- Choose **Refine search** on a lookup to edit the keyword and filters privately. The original message stays in place, and the new results show the active filters on every page.
- When a lookup has no matches, retry privately with a broader search, another category or all config files. The bot checks for matches before offering each option.
- Click a spelling suggestion to retry a lookup privately with the same filters.
- Use the `related:true` menu to open an exact permission, config setting, placeholder or other reference privately from the current page.
- Check README and Discord help examples offline after data refreshes and before deployment. Report the plugin and example when a lookup is invalid or returns no matches.
- Keep the admin alert reminder window across restarts. Changed updates and failures still alert immediately.
- Check official LuckPerms Bukkit, Residence and PlaceholderAPI releases during daily maintenance, alongside verified plugin downloads. Test updates on stable Paper 26.3 before rollout.

## 2026-12-29

- Limit `/lookup config` keyword suggestions to the selected file. Across all lookup types, autocomplete skips keywords that search would reject.
- Open `/lookup help` with working examples for the current plugin and your roles. A private menu keeps longer instructions, search options and admin tools in the same message.
- Rank exact command names, permission nodes and materials ahead of mentions, including after pagination. Keep short terms in exact searches such as `/cmi gm`.
- Offer spelling suggestions when a search has no matching text. A mistyped placeholder such as `%cmi_user_balnace%` now suggests `%cmi_user_balance%` instead of listing unrelated placeholders.

## 2026-12-26

### Version checks and lookups

- Recommend stable Paper 26.3 for Zrips. Show exactly 26.4.1 as a separate comparison with its official channel and matching JAR link. Query the two build lists directly.
- Keep committed reloads safe from older network checks and deferred searches. Mark incomplete release comparisons and reject polling delays that would overflow Node timers.
- Fit pages to the formatted Discord message, including source links. Keep every retained match reachable and limit context selections to the visible page.
- Reject a reload if a required generated index is missing or empty, even when hand-written entries still load. Ask members to retry if the underlying data changed during answer generation.

### Maintenance and privacy

- Align CI and the supported runtime with Node.js 26.15.1 LTS. Use the built-in environment parser, Discord.js 14.29.0 and compatible locked dependencies. Disable install hooks in CI and deployments.
- Limit clean snapshots to reviewed configuration and locale files plus lookup indexes. Exclude player state even when empty and remove unused CMI examples. Check staged files for private runtime data. Reuse the tested Paper startup, export and shutdown checks during refresh.
- Limit audit fields for AI requests, remove embedded source URLs from local model evidence and enforce the response byte cap while streaming.

## 2026-10-11

### Paper stable tracking

- Track only stable builds of Paper 26.3 and show one Paper line in public, private, and all-resources version replies.
- Share the same Paper result across replies and update alerts, preserve its exact download link across restarts, and discard cached older-version or preview results.
- Refresh the clean snapshot and exporter compatibility metadata to Paper 26.3 build 175 stable, verified on Java 25 and Java 26.

## 2026-10-06

### Toolchain and dependency maintenance

- Preserve verified stable Homebrew executable links in generated Node and Ollama service definitions so package cleanup does not strand a service on a removed Cellar version.
- Update dotenv to 18.0.5 and the locked Undici dependency to 6.29.0, and align the declared Discord.js version with the existing 14.27.0 lockfile.
- Replace fast-glob and its unpatched braces dependency with native Node file discovery, preserving profile exclusions and rejecting symlink files and directories.
- Require Node 22.20+ on the 22.x line or 24.8+, and add the minimum supported version to CI alongside current 22, 24, and 26 releases.
- Exercise runtime export during Paper smoke tests, read the exporter version from the compatibility manifest, and enforce separate startup, export, and shutdown deadlines.
- Document that the bot uses Node directly, the reference exporter uses JDK 25's compiler and jar tool, and neither Gradle nor Python is a project dependency.

## 2026-08-27

### Zero-cost local AI

- Added private `/lookup ask` answers grounded only in bounded, redacted evidence from the active plugin's existing indexes.
- Added local Ollama generation over a loopback-only address with structured output, citation allowlisting, output safety checks, one-request concurrency, hard timeouts, and local resource limits.
- Locked the paid budget to `$0.00`, rejected external providers and cloud model names, removed the paid OpenAI SDK dependency, and prevented silent provider fallback.
- Added deterministic cited evidence fallback whenever local generation is disabled, busy, unsafe, unavailable, or missing its configured model.
- Added admin-only `/lookup ai-status`, aggregate-only owner-readable day/month usage state, and a privacy-safe operator readiness command.
- Added an explicit, repeatable operator installer for the approved local model using the verified Homebrew package, owner-only cloud-disabled configuration, a loopback-only user service, and an end-to-end structured-output smoke test.
- Kept grounded-answer footers concise by removing the repeated external-provider disclaimer; provider safety remains visible in the dedicated status output.
- Removed automatic AI reranking from ordinary searches. AI runs only for an authorized private `ask` or `summary:true` request.
- Added secret, token, private-key, Discord-ID, traversal, and private-path rejection before AI retrieval, plus credential-value redaction before local prompts.

### Search and result experience

- Added owner-bound Previous/Next pagination with bounded, expiring sessions and safe invalidation after cache changes.
- Added commit-pinned source links so each result continues to reference the exact public source revision that produced it.
- Added context-aware Discord autocomplete using cached keys, tokens, and safe plugin-relative filenames without recording partial input.
- Added local “Did you mean?” suggestions for valid searches that return no useful result.
- Added private `/lookup files` and `/lookup categories` navigation over the safe indexed view.
- Added private expandable YAML results with the complete matched block, bounded surrounding context, generic attachments for long output, and credential-value redaction.
- Extended `related:true` from nearby YAML entries to deterministic references across commands, permissions, configuration, placeholders, FAQs, tab-complete data, and language entries.
- Rendered related references one per line and made Discord-limit trimming preserve complete links and balanced code fences, preventing partial source URLs from producing unwanted embeds.
- Added validated, plugin-scoped synonyms and aliases while preserving direct-match priority.

### Versions and tracked data

- Added private `/lookup latest changes:true` reports containing version differences and bounded release notes for pending updates. `scope:all` applies the report to all tracked resources, while public release-note output remains disabled.
- Added fixed-provider, size-bounded, mention-safe release metadata retrieval with exact-version-pair caching and safe release-history fallbacks.
- Added bounded retries, exponential backoff, per-resource circuit breakers, and persistent last-known values for temporary upstream failures.
- Updated the clean snapshot to Paper `26.2 build 119` and LuckPerms `5.5.79`.

### Administration and operations

- Added admin-only `/lookup health` with privacy-safe readiness, freshness, version-check, cache, and service summaries.
- Kept `/lookup reload` as a full reload by default and added optional plugin- and profile-selective reloads.
- Added fail-closed startup validation for malformed configuration, unsafe paths, duplicate routes, incomplete indexes, and version-catalog drift.
- Added aggregate private alerts for stale data, failed checks, and tracked updates, plus `/lookup alerts-test` for delivery testing.
- Added guarded operator workflows for status, restart, logs, safe source updates, verified deployment, and rollback without exposing them through Discord.
- Added private standard-input operations for configuring the admin-alert destination and adding an allowed test channel without placing identifiers in command arguments or tracked files.

### Performance, observability, and maintenance

- Added bounded parallel cache warming, transactional reloads, and a bounded LRU cache for repeated identical searches.
- Added owner-only compact derived profile indexes with exact content fingerprints, automatic stale/corrupt fallback, preserved YAML expansion metadata, bounded gzip artifacts, and aggregate health counters.
- Added admin-only `/lookup reload force:true` for full, plugin, or profile scopes. It validates a fresh source snapshot and atomically replaces only selected derived artifacts without deleting or modifying source data.
- Added structured service records with request IDs and command timing, bounded aggregate metrics, independent log rotation, retention limits, and disk-reserve protection.
- Added GitHub Actions checks across supported Node.js versions, syntax and test validation, a production dependency audit, least-privilege workflow settings, and Dependabot coverage.
- Added canonical configuration metadata plus generated blank-safe environment examples, JSON Schema, and Markdown references. CI now fails when generated documentation drifts.
