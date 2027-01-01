import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REST } from "discord.js";
import { loadConfig } from "../src/config.js";
import { readPrivateEnvironmentFile } from "../src/privateEnvironment.js";
import { compareVersions } from "../src/versionComparison.js";
import { checkDelivery, deliverAnnouncement, draftId, readHistory } from "./announcement-delivery.mjs";
import { getReleaseNotes, releaseClient } from "./announcement-sources.mjs";
import { announcementMessages } from "./announcement-view.mjs";
import { PLUGIN_DEFINITIONS } from "./plugin-definitions.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const supported = new Set(PLUGIN_DEFINITIONS.filter((p) => p.resourceId).map((p) => p.id));

async function read(file, fallback) {
  const raw = await readPrivateEnvironmentFile(file, { allowMissing: fallback !== undefined, maxBytes: 4 * 1024 * 1024 });
  return raw === null ? fallback : JSON.parse(raw);
}

async function write(file, value) {
  const temp = file + "." + randomUUID();
  await fs.writeFile(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx", flush: true });
  await fs.rename(temp, file);
}

function releaseStatus(catalog, ledger) {
  const last = {};
  for (const key of Object.keys(ledger.published)) {
    const [id, version] = key.split("@");
    if (supported.has(id) && (!last[id] || compareVersions(last[id], version) < 0)) last[id] = version;
  }
  const pending = [];
  const unknown = [];
  for (const { id, version } of catalog.plugins) {
    if (!supported.has(id)) continue;
    if (!last[id]) unknown.push(id + "@" + version);
    else if (compareVersions(last[id], version) < 0) pending.push(id + "@" + version);
  }
  const current = new Set([...pending, ...unknown]);
  const previews = [];
  const unfinished = [];
  for (const [key, receipt] of Object.entries(ledger.receipts)) {
    const [action, id] = key.split(":");
    const info = { id, versions: receipt.versions, pages: receipt.pages.length };
    if (!receipt.complete) unfinished.push({ action, ...info });
    else if (action === "test" && receipt.versions.every(name => current.has(name))) previews.push(info);
  }
  return { last, pending, unknown, previews, unfinished };
}

async function prepare(directory, settings, catalog, ledger, options, request) {
  const details = options.at(-1) === "--details";
  if (details) options.pop();
  const automatic = options.length === 1 && options[0] === "pending";
  const { pending } = releaseStatus(catalog, ledger);
  const ids = automatic ? pending.map((v) => v.split("@")[0]) : options.map((v) => v.toLowerCase());
  if (automatic && !ids.length) return { versions: [], pages: 0 };
  if (!ids.length || new Set(ids).size !== ids.length || !ids.every((id) => supported.has(id))) {
    throw new Error("Specify one or more distinct Zrips plugins.");
  }
  const file = path.join(directory, "cache.json");
  const cache = await read(file, { entries: {} });
  const client = releaseClient(request, cache.pauses);
  const copy = await read(path.join(directory, "highlights.json"), {});
  const draft = { details, releases: [] };
  const unavailable = [];
  try {
    for (const id of ids) {
      const { version } = catalog.plugins.find((plugin) => plugin.id === id);
      const key = id + "@" + version;
      const cached = cache.entries[id];
      if (cached?.version !== version || !(cached.until > Date.now())) {
        try {
          const notes = await getReleaseNotes({ id, version }, client);
          cache.entries[id] = { version, notes, until: Date.now() + 24 * 60 * 60_000 };
        } catch (error) {
          if (!automatic) throw error;
          unavailable.push(key);
          continue;
        }
      }
      draft.releases.push({ id, version, ...cache.entries[id].notes, highlights: copy[key] });
    }
  } finally {
    await write(file, { entries: cache.entries, pauses: client.getPauses() });
  }
  if (!draft.releases.length) return { versions: [], pages: 0, unavailable };
  const id = draftId(settings, draft);
  const pages = announcementMessages(draft).length;
  await write(path.join(directory, "draft-" + id + ".json"), draft);
  return { id, pages, unavailable, versions: draft.releases.map((r) => r.id + "@" + r.version),
    sources: draft.releases.map((r) => r.source), highlights: draft.releases.map((r) => r.highlights ?? r.items.slice(0, 3)) };
}

export async function runAnnouncements(args, { directory, identity, api, catalog, request }) {
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || (info.mode & 0o077) || info.uid !== process.getuid()) {
    throw new Error("Use a private operator directory.");
  }
  const lock = path.join(directory, "busy");
  await fs.mkdir(lock, { mode: 0o700 });
  try {
    const [action, ...options] = args;
    const settings = await read(path.join(directory, "settings.json"));
    const file = path.join(directory, "ledger.json");
    const ledger = await read(file, { published: {}, receipts: {} });
    const save = () => write(file, ledger);
    if (action === "auto") {
      if (settings.prepareOnDeploy !== true || !ledger.reviewedAt) return null;
      return await prepare(directory, settings, catalog, ledger, ["pending"], request);
    }
    if (action === "history" && !options.length) {
      await checkDelivery(api, identity, settings, "history", []);
      const history = await readHistory(api, settings, 2);
      ledger.published = { ...history, ...ledger.published };
      ledger.reviewedAt = new Date().toISOString();
      await save();
    }
    if (["status", "history"].includes(action) && !options.length) return releaseStatus(catalog, ledger);
    if (action === "prepare") return await prepare(directory, settings, catalog, ledger, options, request);
    const [id, confirm] = options;
    const isTest = action === "test" && options.length === 1;
    const publish = action === "publish" && options.length === 2 && confirm === "--confirm-publication";
    if ((isTest || publish) && /^[a-f0-9]{20}$/.test(id)) {
      if (publish && settings.publishingEnabled !== true) throw new Error("Public announcements disabled.");
      if (publish && !ledger.reviewedAt) throw new Error("Review existing history before publishing.");
      const draft = await read(path.join(directory, "draft-" + id + ".json"));
      if (draftId(settings, draft) !== id || !draft.releases.every((release) =>
        catalog.plugins.some((p) => p.id === release.id && p.version === release.version))) {
        throw new Error("Draft, settings or release changed. Prepare another preview.");
      }
      const receipt = await deliverAnnouncement({
        api, identity, settings, draft, ledger, save, mode: action, approval: publish ? id : undefined,
      });
      return { id, action, verified: receipt.pages.length, followed: receipt.pages.filter((p) => p.followed).length };
    }
    throw new Error("Unknown announcement command.");
  } finally {
    await fs.rmdir(lock);
  }
}

const loadCatalog = async () => JSON.parse(await fs.readFile(path.join(root, "data/versions.json"), "utf8"));

// The deployment hook has neither a Discord client nor a configurable action.
export async function prepareAfterDeploy(directory) {
  return runAnnouncements(["auto"], { directory, catalog: await loadCatalog() });
}

async function main() {
  const args = process.argv.slice(2);
  const context = {
    directory: path.join(root, ".cmibot-announcements"),
    catalog: await loadCatalog(),
  };
  if (["history", "test", "publish"].includes(args[0])) {
    await import("../src/loadEnvironment.js");
    const { discord } = loadConfig();
    context.identity = { applicationId: discord.applicationId, guildId: discord.guildId };
    context.api = new REST({ version: "10", retries: 0, timeout: 15_000 }).setToken(discord.token);
  }
  console.log(JSON.stringify(await runAnnouncements(args, context), null, 2));
}

if (import.meta.main) {
  main().catch((error) => {
    // Discord errors include request bodies and private destinations. Never log those.
    const reason = error.constructor === Error && !error.code ? error.message : "Check settings, permissions and delivery receipts.";
    console.error("Announcement command stopped. " + reason);
    process.exitCode = 1;
  });
}
