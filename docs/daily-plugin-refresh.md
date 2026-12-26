# Daily plugin refresh

Run on the operator Mac from the project root. The Downloads check is part of snapshot maintenance. It has no timer, Discord command or production filesystem access of its own.

## Before the freshness decision

1. Keep the existing PaperMC Fill check. Only a higher **STABLE** build for exactly **26.3** can replace the installed Paper JAR. The separate 26.4.1 lookup is informational even if that line becomes stable. Never install Paper from Downloads.
2. Check local and remote Git state, deployed catalog, and single managed service. Stop on divergence, unreviewed changes to managed files or another maintenance operation. Hold the exclusive ignored `servers/.scheduled-clean-refresh.lock` through the refresh and rollout. Release only your own lock in a `finally` block.
3. Run `node scripts/plugin-downloads.mjs scan` before skipping a young snapshot. The JSON summary contains counts, plugin IDs, version transitions, candidate SHA-256 values and reasons for blocked candidates. The scan is local and never starts Java or modifies Downloads. Compare against the deployed versions as well. A pending validated rollout takes priority if it already covers the new targets.
4. Proceed when there is a candidate, a stable 26.3 upgrade or a snapshot due for renewal. Skip a healthy snapshot younger than 18 hours only when neither upgrade is pending. Report blocked files without including URLs, private filenames or raw errors. Do not retry a failing provider in a loop.

## Eligible JARs

Keep the original download names. Browser duplicate suffixes such as ` (1)` and ` 2` are supported. Only regular files directly under `~/Downloads` for installed Zrips plugins, LuckPerms Bukkit and PlaceholderAPI are considered. No companion, proxy, untracked plugin, symlink, nested download or Paper JAR is eligible.

The embedded name, main class, class entry and release identify an upgrade. The highest strictly newer release wins. Conflicting copies of that release block that plugin. Equal releases stay installed even if the bytes differ. PlaceholderAPI uses its existing Jenkins release and build ordering.

The refresh checks candidate versions through the bot's bounded providers, including its fallback for a lagging Spiget feed. For Spigot downloads it also requires the macOS download origin to match the specific resource. Origin metadata alone cannot authenticate a publisher signature. Only place trusted publisher downloads here. For public LuckPerms, Jenkins and Zrips Residence artifacts it compares the actual bytes with the official download. A missing required origin, unconfirmed release or byte mismatch stops preflight before running the new JARs.

## Generate and validate

Back up the template, previous disposable server, managed data, Paper metadata, README and prior logs under the ignored `servers/plugin-archive/` directory. Apply any separately verified Paper 26.3 pin change first. Never start the template.

Run `npm run refresh:data -- --downloads` once for the whole batch. It rescans and verifies the candidate bytes, updates only the disposable clone, runs the normal clean export with installed Oracle JDK 25 and 27, then runs `npm run check`, `npm run check:paper` and `npm run smoke:java27`. Each plugin must enable at the expected version and stay enabled through export. The catalog, plugin and companion JARs and Paper pin must agree. An unexpected runtime error fails the check. The known Jobs error block about missing Vault is allowed. BottledExp can also warn about missing PEX or Vault in this isolated setup. Review all other diagnostics. This checks startup, metadata export and shutdown, and does not exercise gameplay.

Only a successful batch can replace the template plugin directory. The old directory goes under `servers/plugin-archive/downloads-*/previous`. Preflight failure leaves the existing server and template intact. A failed generation or check restores the previous disposable server and managed data. Restore any separately staged Paper changes from backup. Save diagnostics and stop without committing, pushing, deploying or restarting. If scanning is unavailable, the original installed-only refresh remains available for an independently due snapshot.

## Publish only after review

Review the generated configs, English locales, indexes and catalog. The [snapshot policy](../src/snapshotPolicy.js) permits selected fresh-install YAML files only. Review any new configuration families before adding them. Keep saves, player caches, transaction logs and custom server examples out even when empty. Check CMI `info.WarmUp`, `command.aliaseditor` and `command.armorstand`. Preserve genuine changes. Follow the normal snapshot procedure for proven generation noise and repeat affected checks after edits. On a failed review restore the backups, including the previous template. Never advance `generatedAt` by hand.

Run `git diff --check`. Stage only reviewed snapshot changes and any intentional Paper pin changes. Run `git diff --cached --check` and `npm run check:public` on those staged files before committing. Keep downloaded JARs, receipts, backups and logs out of Git. Push over HTTPS, verify the revision, then use `./scripts/remote update` followed by `./scripts/remote deploy`. Deployment already restarts the single managed bot and rolls back on failed health checks. Do not restart a second time.

Verify the deployed revision, generation timestamp, upgraded plugin versions, the stable Paper 26.3 recommendation and exact JAR link, the optional 26.4.1 build and channel, one connected Discord process and any genuine remaining alerts. Use the existing UpdateAlerts confirmation hook only after a healthy forward deployment. Report plugin and Paper version changes together with any blocked upgrades. Keep private details out of notices.
