import { createHash } from "node:crypto";
import { ApplicationFlagsBitField, ChannelType, MessageFlags, PermissionsBitField, Routes } from "discord.js";
import { compareVersions } from "../src/versionComparison.js";
import { releasePlugin } from "./announcement-sources.mjs";
import { announcementMessages } from "./announcement-view.mjs";

const { Flags } = PermissionsBitField;
const snowflake = (id) => typeof id === "string" && /^[1-9]\d{16,19}$/.test(id);

function channelPermissions(channel, roles, member) {
  const members = new Set([channel.guild_id, ...member.roles]);
  const base = roles.filter((role) => members.has(role.id)).map((role) => BigInt(role.permissions));
  const result = new PermissionsBitField(base);
  if (result.has(Flags.Administrator)) return result;
  // Discord applies everyone, aggregated role overrides, then member-specific overrides.
  for (const select of [
    (item) => item.type === 0 && item.id === channel.guild_id,
    (item) => item.type === 0 && item.id !== channel.guild_id && members.has(item.id),
    (item) => item.type === 1 && item.id === member.user.id,
  ]) {
    const overrides = channel.permission_overwrites.filter(select);
    result.remove(overrides.map((item) => BigInt(item.deny)));
    result.add(overrides.map((item) => BigInt(item.allow)));
  }
  return result;
}

function checkPrivateChannel(channel, settings) {
  const overrides = channel.permission_overwrites;
  const everyone = overrides.find((item) => item.type === 0 && item.id === channel.guild_id);
  const allowed = new Set([settings.applicationId, ...settings.testAudience]);
  if (channel.id !== settings.testChannelId || channel.guild_id !== settings.guildId ||
      channel.type !== ChannelType.GuildText || !everyone || !(BigInt(everyone.deny) & Flags.ViewChannel) ||
      overrides.some((item) => (BigInt(item.allow) & Flags.ViewChannel) && !allowed.has(item.id))) {
    throw new Error("The test channel is no longer restricted to its reviewed audience.");
  }
}

export async function checkDelivery(api, identity, settings, mode, releases) {
  const { guildId, applicationId, testChannelId, announcementsChannelId } = settings;
  if (![guildId, applicationId, testChannelId, announcementsChannelId].every(snowflake) ||
      identity.guildId !== guildId || identity.applicationId !== applicationId ||
      testChannelId === announcementsChannelId || !["test", "publish", "history"].includes(mode)) {
    throw new Error("Invalid announcement identity or destination.");
  }
  if (mode === "publish" && settings.publishingEnabled !== true) throw new Error("Public announcements disabled.");
  if (mode !== "test" && (!snowflake(settings.announcerId) || settings.announcerId === applicationId)) {
    throw new Error("Pin the original announcement author before checking public history.");
  }
  const channelId = mode === "test" ? testChannelId : announcementsChannelId;
  const app = await api.get(Routes.currentApplication());
  if (app.id !== applicationId) throw new Error("Wrong bot application.");
  const member = await api.get(Routes.guildMember(guildId, applicationId));
  const roles = await api.get(Routes.guildRoles(guildId));
  const channel = await api.get(Routes.channel(channelId));
  if (channel.guild_id !== guildId || channel.id !== channelId || !member.user?.bot ||
      member.user.id !== applicationId || member.pending || Date.parse(member.communication_disabled_until) > Date.now()) {
    throw new Error("Cannot verify the channel and bot membership.");
  }
  if (mode === "test") {
    checkPrivateChannel(channel, settings);
  } else {
    if (channel.type !== ChannelType.GuildAnnouncement || !/^[^\p{L}\d]*updates$/u.test(channel.name)) {
      throw new Error("The configured announcement channel changed.");
    }
    const flags = new ApplicationFlagsBitField(app.flags);
    if (!flags.any(["GatewayMessageContent", "GatewayMessageContentLimited"])) throw new Error("Cannot verify channel history.");
  }
  const permissions = channelPermissions(channel, roles, member);
  const required = [Flags.ViewChannel, Flags.ReadMessageHistory];
  if (mode !== "history") required.push(Flags.SendMessages, Flags.EmbedLinks);
  if (!permissions.has(required)) throw new Error("CMIBot lacks required channel permissions.");
  const roleIds = [];
  if (mode === "publish") {
    for (const release of releases) {
      const { id, label } = releasePlugin(release);
      if (id === "cmilib") continue;
      const expected = id === "jobs" ? "JobsReborn" : label;
      const role = roles.find((item) => item.id === settings.roles[id]);
      if (!role || !snowflake(role.id) || role.id === guildId || role.managed || role.name !== expected ||
          (!role.mentionable && !permissions.has(Flags.MentionEveryone))) {
        throw new Error("Cannot verify announcement role for " + label + ".");
      }
      roleIds.push(role.id);
    }
  }
  return { channelId, roleIds };
}

// Read only headings by the pinned operator or this bot. Body text often contains
// unrelated Minecraft and dependency versions, so it cannot establish a release.
export function previousReleases(messages, settings) {
  const found = {};
  const labels = {
    cmi: "cmi", cmilib: "cmilib", jobs: "jobs", jobsreborn: "jobs", residence: "residence",
    trademe: "trademe", selectionvisualizer: "svis", svis: "svis", mobfarmmanager: "mfm",
    mfm: "mfm", bottledexp: "bottledexp", tryme: "tryme",
  };
  const display = (component) => [component.content, ...(component.components ?? []).map(display)].join("\n");
  for (const message of messages) {
    if (!message.author?.id || ![settings.applicationId, settings.announcerId].includes(message.author.id) ||
        message.webhook_id || message.type === 19) continue;
    const clean = display(message).replace(/\[([^\]\n]+)\]\(<https:\/\/www\.spigotmc\.org\/[^>\n]+>\)/g, "$1")
      .replace(/[\x60*]/g, "").replace(/&\s*#(CMILib)/ig, "\n# $1");
    for (const line of clean.split("\n")) {
      const match = line.match(/^\s*#{1,3}\s*([a-z]+(?: (?:reborn|visualizer|farm manager|exp|me))?)\s+(?:v(?:ersion)?\s*)?(\d+(?:\.\d+){2,3}(?:\s*,\s*\d+(?:\.\d+){2,3})*)(?![\w.-])/i);
      const id = match && labels[match[1].toLowerCase().replaceAll(" ", "")];
      if (!id || typeof id !== "string") continue;
      for (const version of match[2].split(/\s*,\s*/)) {
        found[id + "@" + version] ??= { messageId: message.id, followed: !!(message.flags & 1) };
      }
    }
  }
  return found;
}

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function draftId(settings, draft) {
  const { applicationId, guildId, testChannelId, announcementsChannelId, roles } = settings;
  // A changed target, version, visible text, link or role requires a new preview.
  return digest([applicationId, guildId, testChannelId, announcementsChannelId, roles,
    draft.releases.map((r) => [r.id, r.version]), announcementMessages(draft)]).slice(0, 20);
}

function verifyMessage(message, channelId, applicationId, body) {
  function visible(nodes) {
    return nodes.flatMap((c) => [c.type, c.content, c.url, c.label, c.accent_color,
      ...(c.items ?? []).map((item) => item.media.url), ...visible(c.components ?? [])]);
  }
  const expectedRoles = body.allowed_mentions.roles ?? [];
  if (message.channel_id !== channelId || message.author?.id !== applicationId ||
      (message.flags & body.flags) !== body.flags || message.mention_everyone || message.mentions?.length ||
      (message.mention_roles ?? []).length !== expectedRoles.length ||
      expectedRoles.some((id) => !message.mention_roles.includes(id)) ||
      digest(visible(message.components)) !== digest(visible(body.components))) {
    throw new Error("Announcement verification failed. Inspect the existing post before retrying.");
  }
}

export async function readHistory(api, settings, pages = 1) {
  let found = {};
  let before;
  for (let i = 0; i < pages; i++) {
    const query = new URLSearchParams({ limit: "100" });
    if (before) query.set("before", before);
    const messages = await api.get(Routes.channelMessages(settings.announcementsChannelId), { query });
    if (!Array.isArray(messages)) throw new Error("Announcement history unavailable.");
    found = { ...previousReleases(messages, settings), ...found };
    if (messages.length < 100) break;
    before = messages.at(-1).id;
  }
  return found;
}

async function reconcilePage(api, channelId, applicationId, page, body) {
  const recent = await api.get(Routes.channelMessages(channelId), { query: new URLSearchParams({ limit: "100" }) });
  const matches = recent.filter((message) => {
    if (!snowflake(message.id) || !message.author?.bot || message.webhook_id || message.edited_timestamp) return false;
    if (!(Math.abs(Date.parse(message.timestamp) - Date.parse(page.started)) < 120_000)) return false;
    if (message.nonce != null && message.nonce !== page.nonce) return false;
    try {
      verifyMessage(message, channelId, applicationId, body);
      return true;
    } catch {
      return false;
    }
  });
  if (matches.length !== 1) throw new Error("Delivery outcome unknown. Check the channel before retrying.");
  page.id = matches[0].id;
}

export async function deliverAnnouncement({ api, identity, settings, draft, ledger, save, mode, approval }) {
  if (!["test", "publish"].includes(mode)) throw new Error("Unknown delivery action.");
  const key = draftId(settings, draft);
  const publish = mode === "publish";
  const preview = ledger.receipts["test:" + key];
  if (publish && approval !== key) throw new Error("Missing approval for this exact draft.");
  if (publish && !preview?.complete) throw new Error("A verified private preview is required.");
  const { channelId, roleIds } = await checkDelivery(api, identity, settings, mode, draft.releases);
  const messages = announcementMessages(draft, { publish, roleIds });
  const batch = mode + ":" + key;
  const versions = draft.releases.map((r) => r.id + "@" + r.version);
  const previous = ledger.receipts[batch];
  for (const [i, page] of (previous?.pages ?? []).entries()) {
    if (!page.id) {
      await reconcilePage(api, channelId, identity.applicationId, page, messages[i]);
      await save();
    }
  }
  if (publish) {
    if (previous?.complete) throw new Error("This announcement was already published.");
    for (const [other, receipt] of Object.entries(ledger.receipts)) {
      if (other !== batch && other.startsWith("publish:") && !receipt.complete &&
          receipt.versions.some((v) => versions.includes(v))) {
        throw new Error("Resolve the pending release before announcing another draft.");
      }
    }
    // The operator approves what they saw in Discord. Re-check the actual cards before sending.
    for (const [i, body] of announcementMessages(draft).entries()) {
      const id = preview.pages[i]?.id;
      if (!snowflake(id)) throw new Error("Incomplete preview receipt.");
      const reviewed = await api.get(Routes.channelMessage(settings.testChannelId, id));
      verifyMessage(reviewed, settings.testChannelId, identity.applicationId, body);
    }
    const recent = await readHistory(api, settings);
    for (const history of [ledger.published, recent]) {
      for (const [name, entry] of Object.entries(history)) {
        const [id, version] = name.split("@");
        if (previous?.pages.some((p) => p.id && p.id === entry.messageId)) continue;
        if (draft.releases.some((r) => id === r.id && compareVersions(version, r.version) >= 0)) {
          throw new Error("This or a newer release was already announced.");
        }
      }
    }
  }
  const receipt = ledger.receipts[batch] ??= { pages: [], versions };
  for (const [index, body] of messages.entries()) {
    let page = receipt.pages[index];
    if (!page) {
      if (!publish && index > 0) checkPrivateChannel(await api.get(Routes.channel(channelId)), settings);
      // Persist intent before network I/O. Never automatically repeat an ambiguous POST.
      page = { nonce: digest([batch, index]).slice(0, 24), started: new Date().toISOString() };
      receipt.pages.push(page);
      await save();
      const message = await api.post(Routes.channelMessages(channelId), {
        body: { ...body, nonce: page.nonce, enforce_nonce: true },
      });
      if (!snowflake(message.id) || message.channel_id !== channelId) throw new Error("Unconfirmed delivery.");
      page.id = message.id;
      await save();
    }
    const existing = await api.get(Routes.channelMessage(channelId, page.id));
    verifyMessage(existing, channelId, identity.applicationId, body);
    if (publish && !page.followed) {
      const posted = existing.flags & MessageFlags.Crossposted ? existing :
        await api.post(Routes.channelMessageCrosspost(channelId, page.id));
      if (posted.id !== page.id || !(posted.flags & MessageFlags.Crossposted)) {
        throw new Error("Check crossposting of the existing announcement.");
      }
      page.followed = true;
      await save();
    }
  }
  if (publish) {
    for (const [i, version] of versions.entries()) {
      ledger.published[version] = {
        messageId: receipt.pages[Math.floor(i / 2)].id, followed: true,
        url: draft.releases[i].url, publishedAt: new Date().toISOString(),
      };
    }
  }
  receipt.complete = true;
  await save();
  return receipt;
}
