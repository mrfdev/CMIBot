# Release announcements

LookupBot prepares Highlights cards on the operator workstation. The running bot keeps handling lookups. The announcement tool uses the bot’s REST identity for explicitly requested Discord operations. It adds no slash command, gateway session or scheduled publisher.

## Prepare a draft

```sh
npm run announcements -- history
npm run announcements -- status
npm run announcements -- prepare cmi cmilib
```

- `history` reads up to 200 recent messages in the configured announcement channel. It recognizes release headings from the configured author and the bot, including older multi-version posts. It records versions, message references and crosspost flags without saving Discord message bodies.
- `status` compares the private record to the verified versions in `data/versions.json`. It lists tested drafts for current, unpublished versions under `previews` and incomplete deliveries under `unfinished`. Missing or unrecognized history is reported as `unknown`. Check those announcements manually.
- `prepare` takes plugin names in display order. Use `cmi`, `cmilib`, `jobs`, `residence`, `trademe`, `svis`, `mfm`, `tryme` or `bottledexp`. Use `prepare pending` to select only newer versions with a known previous announcement. Review the versions, links and highlights before requesting a private test.
- With `prepareOnDeploy` enabled and history imported, a successful forward `./scripts/remote deploy` also prepares pending drafts. It has no Discord client. Pending drafts list missing changelogs separately so one unavailable site cannot block other plugins. A group requested by name must have a verified changelog for every plugin. A failed draft leaves a healthy deployment in place. Rollbacks, restarts and version checks never send releases.

**Sources.** The tool matches the exact plugin version to a SpigotMC update and checks its detail page. It can fall back to Spiget and, for CMI, [Voxel](https://voxel.shop/product/228/cmi/updates). An older listing cannot supply the notes for a newer version. If no source matches, check the publisher’s release page manually and retry later. [BuiltByBit](https://builtbybit.com/resources/cmi.18364/updates) is a manual reference. Requests are bounded, respect provider pauses and reuse successful results for 24 hours per plugin version.

**Editing.** The first five usable source lines provide a starting point. For a large release, choose the changes that matter most to server owners. Give each a short label and describe the effect. Put one to five lines of up to 200 characters each in private `highlights.json`, keyed by plugin and full version. Avoid mentions, links and embedded media. If a short summary covers every change, use `allChanges` after reviewing the source. This option requires five or fewer source entries with no truncated lines. The following example illustrates both formats.

```json
{
  "cmi@1.2.3.4": [
    "**Player saves** · A failed save no longer interrupts the rest of the batch.",
    "**Payments** · The confirmation now shows the final amount."
  ],
  "cmilib@1.2.3.4": {
    "allChanges": ["Fixed item display in chat and text formatting resets."]
  }
}
```

Run `prepare` again after editing. Each shortened list ends with a note directly above that plugin’s Changelog button. Complete lists need no note. A change to visible copy, a link, a target, a role mapping or a version requires a fresh preview. The tool checks the saved draft against the current catalog at delivery.

## Test privately

Run `npm run announcements -- test <draft-id>` with the returned identifier after the operator requests a test. It checks the bot, guild, channel type, permissions and reviewed audience. It rejects a public test channel and rechecks access before additional pages. The test disables mentions, suppresses notifications and never publishes to followers. A retry verifies existing pages. Preview receipts stay separate from the published version record.

Check both plugin headings, the exact Changelog link, GitHub links where available, and any pictures. The linked titles open SpigotMC release history. [Discord URL buttons](https://docs.discord.com/developers/components/reference#button-button-styles) use native styling. The green accent and marker distinguish the changelog from GitHub.

Cards show at most two plugins each. Releases with more than 18 changes, or an illustration and more than five changes, get up to two numbered detail pages each by default. Append `--details` to `prepare` for more detail on releases with over five changes. The batch limit is eight messages. Longer lists link to the remaining changes. Split large groups if necessary. Only approved SpigotMC attachments and Zrips upload URLs can appear in the gallery, up to three per plugin. Check the original release for anything omitted.

## Publish only with explicit approval

1. Confirm the exact preview, versions, roles, destination and distribution to followers with the operator. Release detection, a successful deploy and a private test never grant approval.
2. Keep `publishingEnabled` false except for that approved operation. With it enabled, use `npm run announcements -- publish <draft-id> --confirm-publication`. Restore it to false after the attempt, including on failure.
3. Keep the preview in Discord until approval and delivery are complete. The tool rereads the preview and rechecks the live channel, bot permissions, allowed roles, recent announcements and private receipts. It refuses equal or newer published versions. CMILib has no separate ping. A joint CMI and CMILib post mentions CMI once. Jobs uses JobsReborn. Subsequent pages are silent.
4. Each accepted message is read back before [publishing it to followers](https://docs.discord.com/developers/resources/message#crosspost-message). The receipt records Discord’s crosspost confirmation. This does not confirm delivery in every following server. Review the public posts and `status` after completion.

**Interrupted delivery.** Inspect the channel and private receipts first. With approval still in force, retry only the same draft. The tool reuses a saved message ID, checks the crosspost flag and skips completed steps. A lost send response requires exactly one matching recent message from this bot. If verification fails or the result is ambiguous, stop and reconcile manually. Do not delete the ledger, start a different draft to bypass a pending release or send another ping. A stale `busy` directory should only be removed after confirming there is no active operator process.

## Private setup

Keep one authoritative operator directory, `.cmibot-announcements/`, in the repository root next to the standard remote configuration. Use mode `700` for the directory and `600` for its files. The deploy wrapper uses the directory beside the selected remote configuration when that path is overridden. Keep the existing private bot environment separate. Never commit or copy the credentials, settings, drafts, cache, history or receipts into a deployment.

Create `settings.json` there with the following fields. IDs are decimal strings.

| Field | Value |
| --- | --- |
| `applicationId`, `guildId` | Existing bot and server, matching the private bot environment |
| `testChannelId` | Private text channel with View Channel denied to everyone by default |
| `testAudience` | Array of reviewed role and member IDs explicitly allowed to view the test, including the bot role |
| `announcementsChannelId` | Separate guild announcement channel named updates, optionally with a decorative prefix |
| `announcerId` | Original release author whose older headings can be imported |
| `roles` | Object mapping plugin keys to approved role IDs, excluding CMILib |
| `publishingEnabled` | Boolean, initially `false` |
| `prepareOnDeploy` | Boolean, opt in only after checking the history import |

The bot needs View Channel and Read Message History for history, plus Send Messages and Embed Links for delivery. Public history requires message content access. Roles must match both the configured ID and expected name and be mentionable by the bot. Keep permissions narrowly scoped. Back up the private ledger before changing workstations.
