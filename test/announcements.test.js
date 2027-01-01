import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkDelivery, deliverAnnouncement, draftId, previousReleases, readHistory } from "../scripts/announcement-delivery.mjs";
import { getReleaseNotes, releaseClient } from "../scripts/announcement-sources.mjs";
import { announcementMessages as render } from "../scripts/announcement-view.mjs";
import { runAnnouncements } from "../scripts/announcements.mjs";
import { isPrivatePath } from "../scripts/check-public-data.mjs";

const cmi = { id: "cmi", version: "2.3.4.5" };
const lib = { id: "cmilib", version: "1.2.3.4" };
const root = "https://www.spigotmc.org/resources/";
const listing = root + "cmi.3742/updates";
const exact = root + "cmi.3742/update?update=42";

function update({ version = cmi.version, number = 42, resource = "cmi.3742", body = "Summary…" } = {}) {
  return '<li class="messageSimple resourceUpdate" id="update-' + number + '" data-author="Zrips">' +
    '<h2 class="textHeading"><a href="resources/' + resource + "/update?update=" + number + '">' + version +
    '</a></h2><article><blockquote class="ugc baseHtml messageText">' + body + "</blockquote></article></li>";
}

test("an announcement links to the exact full update even when the listing contains several versions", async () => {
  const pages = new Map([
    [root + "3742/updates", () => Response.redirect(listing, 301)],
    [listing, () => new Response(update({ version: "2.3.4.50", number: 44 }) + update())],
    [exact, () => new Response(update({ body: "<ul><li>Fixed <b>payments</b>.</li><li>Improved saves</li></ul>" }))],
  ]);
  const notes = await getReleaseNotes(cmi, async (url) => pages.get(url)());
  assert.equal(notes.url, exact);
  assert.deepEqual(notes.items, ["Fixed payments.", "Improved saves"]);
  assert.equal(notes.source, "SpigotMC");
});

test("Spiget must match the plugin, full version and update ID before it can supply the changelog", async () => {
  const match = { title: lib.version, resource: 87610, id: 15, description: Buffer.from("Fixed chat items").toString("base64") };
  const lookup = (item) => getReleaseNotes(lib, async (url) => url.startsWith("https://api.spiget.org/v2/resources/87610/updates?")
    ? Response.json([item]) : new Response("no", { status: 403 }));
  const notes = await lookup(match);
  assert.equal(notes.url, root + "87610/update?update=15");
  assert.deepEqual(notes.items, ["Fixed chat items"]);
  for (const change of [{ resource: 3742 }, { title: "1.2.3.40" }, { id: -2 }, { title: "1.2.3.4-beta" }]) {
    await assert.rejects(lookup({ ...match, ...change }), /No verified/);
  }
});

test("Voxel supplies only the matching CMI release when both Spigot sources fail, without following an unrelated redirect", async () => {
  const links = [];
  const page = (id, version, note) => '<div id="update-' + id + '"><span><a href="#update-' +
    id + '">' + version + '</a></span></div><div style="font-weight: bold">' + version +
    '</div><div><ul><li>' + note + '</li></ul></div></div>';
  const fetch = async (url) => {
    links.push(url);
    if (url.startsWith(root)) return Response.redirect("https://example.com/other", 301);
    if (url.startsWith("https://api.spiget.org/")) return Response.json([]);
    return new Response(page(9, "2.3.4.6", "Newer") + page(8, cmi.version, "Save fix") + page(7, "2.3.4.4", "Older"));
  };
  const notes = await getReleaseNotes(cmi, fetch);
  assert.deepEqual(notes.items, ["Save fix"]);
  assert.equal(notes.url, "https://voxel.shop/product/228/cmi/updates?update=8#update-8");
  assert(!links.includes("https://example.com/other"));
  await assert.rejects(getReleaseNotes({ ...lib, version: cmi.version }, fetch), /No verified/);
});

test("extracts release illustrations only from public first-party paths, never tracking pixels, avatars or off-site images", async () => {
  const page = update({ body: 'Added a new screen.' +
    '<img src="attachments/preview-png.2356/" /><img src="/attachments/preview-png.2356/">' +
    '<img src="https://invalid.com/test.png"><img src="https://www.spigotmc.org/avatar.png">' +
    '<img src="https://www.spigotmc.org/attachments/preview.png?private=value">' });
  const result = await getReleaseNotes(cmi, async () => new Response(page));
  assert.deepEqual(result.images, ["https://www.spigotmc.org/attachments/preview-png.2356/"]);
});

test("a rate-limited Spigot provider is left alone while Spiget supplies the other plugin", async () => {
  const calls = [];
  const client = releaseClient(async (url) => {
    if (url.startsWith(root)) {
      calls.push(url);
      return new Response("", { status: 429, headers: { "Retry-After": "600" } });
    }
    const resource = url.includes("87610") ? 87610 : 3742;
    return Response.json([{ title: (resource === 87610 ? lib : cmi).version, resource, id: 76,
      description: Buffer.from("Updated player tools").toString("base64") }]);
  });
  assert.equal((await getReleaseNotes(cmi, client)).source, "Spiget");
  assert.equal((await getReleaseNotes(lib, client)).source, "Spiget");
  assert.equal(calls.length, 1);
});

test("Discord destinations, approval state and announcement receipts cannot enter the public file set", () => {
  for (const name of ["settings.json", "state.json", "draft-abc.json", "cache.json"]) {
    assert.equal(isPrivatePath(".cmibot-announcements/" + name), true);
  }
});

const releases = [
  { ...cmi, source: "SpigotMC", url: exact, items: ["Fixed payments.", "Improved saves."], images: [] },
  { ...lib, source: "Spiget", url: root + "87610/update?update=9", items: ["Fixed chat."], images: [] },
];

test("Highlights preview is one silent Components V2 card with exact links, neutral GitHub links and no role markup", () => {
  const messages = render({ releases });
  assert.equal(messages.length, 1);
  const [message] = messages;
  assert.equal(message.flags, 32768 | 4096);
  assert.deepEqual(message.allowed_mentions, { parse: [] });
  assert.doesNotMatch(JSON.stringify(message), /@|custom_id/);
  const card = message.components.find((c) => c.type === 17);
  assert.equal(card.accent_color, 0x71d6a5);
  const text = card.components.map((c) => c.content).join(" ");
  assert.match(text, /\[CMI\]\(<https:\/\/www.spigotmc.org\/resources\/3742\/updates>\).*2\.3\.4\.5/);
  assert.match(text, /Fixed chat/);
  const buttons = card.components.flatMap((c) => c.components ?? []);
  assert(buttons.every((b) => b.type === 2 && b.style === 5));
  assert.deepEqual(buttons.map(b => b.url), [exact, "https://github.com/Zrips/CMI", releases[1].url, "https://github.com/Zrips/CMILib"]);
  assert.equal(buttons[0].emoji.name, "🟢");
  assert.equal(buttons[1].emoji, undefined);
});

test("safe copy cannot add mentions, disguised links or components and a modified destination fails closed", () => {
  const item = { ...releases[0], items: ["@everyone and <@&123>, [look](https://bad.example/x) **fake** \u202e"] };
  const formatted = JSON.stringify(render({ releases: [item] }));
  assert.doesNotMatch(formatted, /@|bad\.example|\*\*fake|202e|\u202e/);
  for (const bad of [
    { url: "https://other.invalid/note" }, { url: exact + "&other=1" },
    { url: exact.replace("3742", "4216") }, { url: exact.replace("cmi.", "bad/../cmi.") },
    { url: "https://user:pass@www.spigotmc.org/resources/3742/update?update=9" },
    { images: ["https://example.com/media.png"] }, { highlights: ["@everyone"] },
    { version: "2.3.4.5 ping" }, { id: "fake" },
  ]) assert.throws(() => render({ releases: [{ ...item, ...bad }] }));
});

test("numbered detail messages include images and all points, but only the first public message can mention roles", () => {
  const role = "3".repeat(18);
  const items = Array.from({ length: 25 }, (_, i) => "Change " + (i + 1) + ". " + "Description ".repeat(9));
  const images = ["https://www.spigotmc.org/attachments/example-png.478/"];
  const draft = { releases: [{ ...releases[0], items, images, highlights: ["**Economy** · Fixed payments."] }, releases[1]], details: true };
  const previews = render(draft);
  assert(previews.length >= 2);
  assert(previews.every(p => p.flags === 36864 && !JSON.stringify(p).includes("@")));
  const pages = render(draft, { publish: true, roleIds: [role, role] });
  assert.equal(pages.length, previews.length);
  assert.equal(pages[0].flags, 32768);
  assert.deepEqual(pages[0].allowed_mentions, { parse: [], roles: [role] });
  assert.equal(JSON.stringify(pages).split("<@&" + role + ">").length, 2);
  assert(!JSON.stringify(pages).includes("Private preview"));
  assert.match(JSON.stringify(pages[0]), /Economy/);
  const content = JSON.stringify(pages.slice(1));
  assert(content.includes(images[0]) || JSON.stringify(pages[0]).includes(images[0]));
  for (const [i, p] of pages.entries()) {
    const data = JSON.stringify(p);
    assert(data.includes((i + 1) + "/" + pages.length));
    if (i) {
      assert.equal(p.flags, 36864);
      assert.deepEqual(p.allowed_mentions, { parse: [] });
      assert.doesNotMatch(data, /@/);
    }
    const display = p.components.flatMap(c => c.components ?? [c]).map(c => c.content || "").join("");
    assert(display.length <= 4000);
  }
  for (let i = 1; i <= items.length; i++) assert(content.includes("Change " + i + "."));
});

const snow = n => String(n).repeat(18);
const identity = { applicationId: snow(1), guildId: snow(2) };
const settings = { ...identity, testChannelId: snow(3), announcementsChannelId: snow(4), announcerId: snow(9), publishingEnabled: false,
  roles: { cmi: snow(5), jobs: snow(6) }, testAudience: [snow(7)] };

function discordFixture() {
  const channels = {
    [snow(3)]: { id: snow(3), guild_id: snow(2), type: 0, permission_overwrites: [
      { type: 0, id: snow(2), deny: "1024", allow: "0" },
      { type: 0, id: snow(7), allow: "1024", deny: "0" },
    ] },
    [snow(4)]: { id: snow(4), guild_id: snow(2), type: 5, name: "updates", permission_overwrites: [] },
  };
  const roles = [
    { id: snow(2), name: "everyone", permissions: "1024" },
    { id: snow(7), name: "bot", permissions: "478208" },
    { id: snow(5), name: "CMI", permissions: "0" },
    { id: snow(6), name: "JobsReborn", permissions: "0" },
  ];
  const author = { id: snow(1), bot: true };
  const writes = [];
  const api = {
    async get(route) {
      if (route === "/guilds/" + snow(2) + "/roles") return roles;
      if (route === "/guilds/" + snow(2) + "/members/" + snow(1)) return { user: author, roles: [snow(7)] };
      if (route === "/applications/@me" || route === "/oauth2/applications/@me") return { id: snow(1), flags: 1 << 19 };
      if (route.startsWith("/channels/") && !route.includes("messages")) return channels[route.split("/")[2]];
      throw new Error("Unexpected Discord read");
    },
    async post(route, options) { writes.push({ route, options }); throw new Error("Unexpected Discord post"); },
  };
  return { api, channels, roles, writes, author };
}

test("test delivery rejects public, wrong-server, expanded-audience and ordinary announcement channels before posting", async () => {
  const { api, channels, writes } = discordFixture();
  const test = channels[snow(3)];
  const check = () => checkDelivery(api, identity, settings, "test", releases);
  assert.equal((await check()).channelId, snow(3));
  for (const change of [{ type: 5 }, { guild_id: snow(9) }, { permission_overwrites: [] },
    { permission_overwrites: [...test.permission_overwrites, { type: 0, id: snow(8), allow: "1024", deny: "0" }] }]) {
    channels[snow(3)] = { ...test, ...change };
    await assert.rejects(check());
  }
  await assert.rejects(checkDelivery(api, identity, settings, "publish", releases), /disabled/);
  assert.equal(writes.length, 0);
});

test("only pinned roles with the expected name are pingable, CMILib stays quiet and Jobs maps to JobsReborn", async () => {
  const { api, roles } = discordFixture();
  const active = { ...structuredClone(settings), publishingEnabled: true };
  const publish = batch => checkDelivery(api, identity, active, "publish", batch);
  const batch = [...releases, { id: "jobs", version: "5.2.6.7" }];
  assert.deepEqual((await publish(batch)).roleIds, [snow(5), snow(6)]);
  assert.deepEqual((await publish([lib])).roleIds, []);
  assert.deepEqual((await checkDelivery(api, identity, active, "test", batch)).roleIds, []);
  roles[1].permissions = "84992"; // View, send, embed, read history. No MentionEveryone.
  await assert.rejects(publish(batch), /announcement role/);
  roles[2].mentionable = true;
  roles[3].mentionable = true;
  assert.deepEqual((await publish(batch)).roleIds, [snow(5), snow(6)]);
  roles[2].name = "unrelated";
  await assert.rejects(publish(batch));
  active.roles.cmi = identity.guildId;
  await assert.rejects(publish(batch));
});

test("the pinned announcement channel can have decorative prefixes without changing its identity", async () => {
  const { api, channels } = discordFixture();
  const channel = channels[settings.announcementsChannelId];
  const check = () => checkDelivery(api, identity, settings, "history", []);
  channel.name = "📣︱updates";
  assert.equal((await check()).channelId, settings.announcementsChannelId);
  channel.name = "other-updates";
  await assert.rejects(check());
});

test("history recognizes multi-version announcements and paired CMILib headings while ignoring unrelated version numbers", () => {
  const post = (id, content) => ({ id, author: { id: snow(9) }, flags: 1, content });
  const messages = [
    post("15", "# CMI v 9.8.12.1, 9.8.12.2\n## .1\nsupport 26.4.1\n# CMILib v 1.6.1.5\n- fixes"),
    post("14", "# CMI v 9.8.11.3\n# Jobs v 5.2.6.7\n# Selection Visualizer 3.3.4.4"),
    post("13", "# CMILib v 1.5.8.8"),
    post("12", "# Residence version 6.0.4.1"),
    { ...post("17", "# CMI v 11.1.2.3"), author: { id: snow(8) } },
    post("18", "Example using 9.9.9.9"),
    { ...post("19", ""), author: { id: snow(1) }, components: (render({ releases }, { publish: true }))[0].components },
  ];
  const history = previousReleases(messages, { ...settings, announcerId: snow(9) });
  assert.equal(history["cmi@9.8.12.1"].messageId, "15");
  assert.equal(history["cmi@9.8.12.2"].followed, true);
  assert.equal(history["cmilib@1.6.1.5"].messageId, "15");
  assert.equal(history["jobs@5.2.6.7"].messageId, "14");
  assert.equal(history["svis@3.3.4.4"].messageId, "14");
  assert.equal(history["residence@6.0.4.1"].messageId, "12");
  assert(!history["cmi@11.1.2.3"] && !history["cmi@9.9.9.9"] && !history["cmi@26.4.1"]);
  assert.equal(history["cmilib@1.2.3.4"].messageId, "19");
});

function service() {
  const mock = discordFixture();
  const messages = new Map();
  const get = mock.api.get.bind(mock.api);
  mock.api.get = async (route, options) => {
    if (messages.has(route)) return messages.get(route);
    if (route.endsWith("/messages")) return [...messages].filter(([key]) => key.startsWith(route)).map(([, m]) => m);
    return get(route, options);
  };
  mock.api.post = async (route, { body } = {}) => {
    mock.writes.push({ route, body });
    if (route.endsWith("/crosspost")) {
      const m = messages.get(route.slice(0, -10));
      m.flags |= 1;
      return m;
    }
    const result = { ...body, author: mock.author, channel_id: route.split("/")[2], id: snow(mock.writes.length),
      mentions: [], mention_roles: body.allowed_mentions.roles ?? [], mention_everyone: false };
    messages.set(route + "/" + result.id, result);
    return result;
  };
  return { ...mock, messages, settings, identity, draft: { releases }, ledger: { receipts: {}, published: {} },
    save: async () => {}, mode: "test" };
}

test("a private send is confirmed on Discord and repeated previews never crosspost, ping or count as published", async () => {
  const ctx = service();
  const receipt = await deliverAnnouncement(ctx);
  assert.equal(receipt.pages[0].id, snow(1));
  assert.equal((await deliverAnnouncement(ctx)).pages[0].id, snow(1));
  assert.deepEqual(ctx.ledger.published, {});
  assert.equal(ctx.writes.length, 1);
  assert.equal(ctx.writes[0].route, "/channels/" + settings.testChannelId + "/messages");
  assert.doesNotMatch(JSON.stringify(ctx.writes), /@|crosspost/);
  assert.deepEqual(ctx.writes[0].body.allowed_mentions, { parse: [] });
  assert.equal(ctx.writes[0].body.enforce_nonce, true);
});

test("publishing needs explicit approval of the preview and a fresh duplicate check, then follows each message once", async () => {
  const ctx = service();
  ctx.mode = "publish";
  ctx.settings = { ...settings, publishingEnabled: true };
  const id = draftId(ctx.settings, ctx.draft);
  await assert.rejects(deliverAnnouncement({ ...ctx, approval: id }), /preview/);
  await deliverAnnouncement({ ...ctx, mode: "test" });
  await assert.rejects(deliverAnnouncement(ctx), /approval/);
  await assert.rejects(deliverAnnouncement({ ...ctx, approval: id, draft: { releases: [releases[0]] } }));
  assert.equal(ctx.writes.length, 1);
  ctx.approval = id;
  const receipt = await deliverAnnouncement(ctx);
  assert(receipt.pages[0].followed);
  assert.equal(ctx.ledger.published["cmi@2.3.4.5"].messageId, snow(2));
  assert.equal(ctx.ledger.published["cmilib@1.2.3.4"].followed, true);
  await assert.rejects(deliverAnnouncement(ctx), /already/);
  assert.equal(ctx.writes.length, 3);
  assert.deepEqual(ctx.writes[1].body.allowed_mentions.roles, [snow(5)]);
  assert.equal(ctx.writes[2].route, "/channels/" + settings.announcementsChannelId + "/messages/" + snow(2) + "/crosspost");
});

test("a timeout after handing a public post to Discord locks that release even if someone changes the copy", async () => {
  const ctx = service();
  ctx.settings = { ...settings, publishingEnabled: true };
  const publish = () => deliverAnnouncement({ ...ctx, mode: "publish", approval: draftId(ctx.settings, ctx.draft) });
  await deliverAnnouncement(ctx);
  const post = ctx.api.post;
  ctx.api.post = async () => { throw new Error("timeout"); };
  await assert.rejects(publish(), /timeout/);
  ctx.api.post = post;
  await assert.rejects(publish(), /unknown/);
  ctx.draft = { releases: [{ ...releases[0], highlights: ["Adjusted headline."] }] };
  await deliverAnnouncement(ctx);
  await assert.rejects(publish(), /pending|unfinished/);
  assert.equal(ctx.writes.length, 2);
});

async function operator(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lookup-publishing-"));
  await fs.chmod(directory, 0o700);
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, "settings.json"), JSON.stringify({ ...settings, announcerId: snow(9) }), { mode: 0o600 });
  const ctx = service();
  const response = async () => new Response(update({ body: "A test headline" }));
  const config = { directory, identity, api: ctx.api, catalog: { plugins: [cmi, lib] }, request: response };
  return { ...ctx, directory, config, run: (...args) => runAnnouncements(args, config) };
}

test("operator history imports version receipts only and identifies the next installed releases without posting", async (t) => {
  const { run, messages, writes, directory } = await operator(t);
  const channel = "/channels/" + settings.announcementsChannelId;
  messages.set(channel + "/messages/abc", { author: { id: snow(9) }, id: snow(8),
    content: "# CMI v 2.3.4.4\n# CMILib v 1.2.3.4\nIgnored secret body", flags: 1 });
  await run("history");
  const status = await run("status");
  assert.deepEqual(status.pending, ["cmi@2.3.4.5"]);
  assert.equal(status.last.cmi, "2.3.4.4");
  assert.equal(status.last.cmilib, "1.2.3.4");
  assert.equal(writes.length, 0);
  assert(!String(await fs.readFile(path.join(directory, "ledger.json"))).includes("secret body"));
});

test("unknown history is separate from pending releases and automatic preparation only drafts confirmed changes", async (t) => {
  const { config, run, messages, writes } = await operator(t);
  messages.set("/channels/" + settings.announcementsChannelId + "/messages/abc", {
    author: { id: snow(9) }, id: snow(8), content: "# CMI v 2.3.4.4", flags: 1 });
  await run("history");
  const status = await run("status");
  assert.deepEqual(status.unknown, ["cmilib@1.2.3.4"]);
  assert.deepEqual(status.pending, ["cmi@2.3.4.5"]);
  const draft = await run("prepare", "pending");
  assert.deepEqual(draft.versions, ["cmi@2.3.4.5"]);
  assert.equal(draft.pages, 1);
  config.request = () => { throw new Error("unexpected release recheck"); };
  assert.equal((await run("prepare", "cmi")).id, draft.id);
  assert.equal(writes.length, 0);
});

test("operator commands only accept a pinned, unmodified draft and cannot redirect a test or implicitly enable publishing", async (t) => {
  const { run, config, directory, writes } = await operator(t);
  const { id } = await run("prepare", "CMI");
  await assert.rejects(run("test", id, settings.announcementsChannelId));
  await assert.rejects(run("publish", id));
  await assert.rejects(run("publish", id, "--confirm-publication"), /disabled/);
  assert.equal(writes.length, 0);
  assert.equal((await run("test", id)).verified, 1);
  assert.equal((await run("test", id)).verified, 1);
  const file = path.join(directory, "draft-" + id + ".json");
  const original = JSON.parse(await fs.readFile(file));
  original.releases[0].highlights = ["Different text"];
  await fs.writeFile(file, JSON.stringify(original));
  await assert.rejects(run("test", id), /changed/);
  config.catalog.plugins = [{ id: "cmi", version: "2.3.4.6" }];
  await assert.rejects(run("test", id));
  assert.equal(writes.length, 1);
});

test("an interrupted crosspost resumes the original message even if history was synchronized during the interruption", async () => {
  const ctx = service();
  ctx.settings = { ...settings, publishingEnabled: true };
  await deliverAnnouncement(ctx);
  ctx.mode = "publish";
  ctx.approval = draftId(ctx.settings, ctx.draft);
  const post = ctx.api.post;
  ctx.api.post = async (route, options) => {
    if (route.endsWith("/crosspost")) throw new Error("rate limited");
    return post(route, options);
  };
  await assert.rejects(deliverAnnouncement(ctx), /rate limited/);
  ctx.ledger.published = await readHistory(ctx.api, ctx.settings);
  ctx.api.post = post;
  const receipt = await deliverAnnouncement(ctx);
  assert(receipt.pages[0].followed);
  assert.equal(ctx.writes.filter(p => p.body?.allowed_mentions.roles?.length).length, 1);
  assert.equal(ctx.messages.size, 2);
});

test("a manual update posted after the test blocks announcing the same or an older release", async () => {
  const ctx = service();
  ctx.settings = { ...settings, publishingEnabled: true, announcerId: snow(9) };
  await deliverAnnouncement(ctx);
  ctx.mode = "publish";
  ctx.approval = draftId(ctx.settings, ctx.draft);
  for (const version of ["2.3.4.5", "2.3.4.10"]) {
    ctx.messages.set("/channels/" + settings.announcementsChannelId + "/messages/manual", {
      author: { id: snow(9) }, id: snow(8), content: "# CMI v " + version, flags: 1 });
    await assert.rejects(deliverAnnouncement(ctx), /already/);
  }
  assert.equal(ctx.writes.length, 1);
});

test("a missing requested role is flagged on the original post before distribution and never causes an automatic re-ping", async () => {
  const ctx = service();
  ctx.settings = { ...settings, publishingEnabled: true };
  await deliverAnnouncement(ctx);
  ctx.mode = "publish";
  ctx.approval = draftId(ctx.settings, ctx.draft);
  const post = ctx.api.post;
  ctx.api.post = async (...args) => { const m = await post(...args); m.mention_roles = []; return m; };
  await assert.rejects(deliverAnnouncement(ctx), /verification/);
  await assert.rejects(deliverAnnouncement(ctx), /verification/);
  assert.equal(ctx.writes.length, 2);
});

test("a lost response can be reconciled with exactly one matching post without sending twice", async () => {
  const ctx = service();
  ctx.settings = { ...settings, publishingEnabled: true };
  await deliverAnnouncement(ctx);
  ctx.mode = "publish";
  ctx.approval = draftId(ctx.settings, ctx.draft);
  const post = ctx.api.post;
  ctx.api.post = async (...args) => {
    const m = await post(...args);
    m.timestamp = new Date().toISOString();
    throw new Error("response lost");
  };
  await assert.rejects(deliverAnnouncement(ctx), /response lost/);
  ctx.api.post = post;
  const receipt = await deliverAnnouncement(ctx);
  assert.equal(receipt.pages[0].id, snow(2));
  assert.equal(ctx.writes.filter(p => p.body?.allowed_mentions.roles?.length).length, 1);
  assert(receipt.pages[0].followed);
});

test("a private batch stops before the next page if its audience expands mid-delivery", async () => {
  const ctx = service();
  ctx.draft = { details: true, releases: [{ ...releases[0], items: ["One", "Two", "Three", "Four", "Five", "Six"] }] };
  const post = ctx.api.post;
  ctx.api.post = async (...args) => {
    const message = await post(...args);
    ctx.channels[settings.testChannelId].permission_overwrites.push({ type: 0, id: snow(8), allow: "1024", deny: "0" });
    return message;
  };
  await assert.rejects(deliverAnnouncement(ctx), /audience/);
  assert.equal(ctx.writes.length, 1);
  assert(!Object.values(ctx.ledger.receipts)[0].complete);
});

test("very long changelogs keep a short first post and give readers the exact link for remaining changes", () => {
  const items = Array.from({ length: 155 }, (_, i) => "Change " + (i + 1) + ". " + "A".repeat(184));
  const draft = { releases: [{ ...releases[0], items }] };
  const previews = render(draft);
  assert.equal(previews.length, 3);
  const last = JSON.stringify(previews.at(-1));
  assert(last.includes(exact) && last.includes("more changes"));
  assert(previews.every(p => JSON.stringify(p).length < 4000));
  const details = render({ ...draft, details: true });
  assert.equal(details.length, 8);
  assert(JSON.stringify(details.at(-1)).includes(exact));
});

test("drafts after deployment isolate a missing changelog, explicit groups are all or nothing", async t => {
  const { config, run, messages, writes, directory } = await operator(t);
  await fs.writeFile(path.join(directory, "settings.json"), JSON.stringify({
    ...settings, announcerId: snow(9), prepareOnDeploy: true,
  }));
  messages.set("/channels/" + settings.announcementsChannelId + "/messages/abc", {
    author: { id: snow(9) }, id: snow(8), content: "# CMI v 2.3.4.4\n# CMILib v 1.2.3.3", flags: 1 });
  await run("history");
  const original = config.request;
  config.request = async (url, opts) => url.includes("87610") ? new Response("", { status: 404 }) : original(url, opts);
  const draft = await run("auto");
  assert.deepEqual(draft.versions, ["cmi@2.3.4.5"]);
  assert.deepEqual(draft.unavailable, ["cmilib@1.2.3.4"]);
  await assert.rejects(run("prepare", "cmi", "cmilib"), /No verified/);
  assert.equal(writes.length, 0);
});

test("status locates the tested version for later approval, then drops it when the catalog moves on", async (t) => {
  const { config, run, writes } = await operator(t);
  const draft = await run("prepare", "cmi");
  assert.deepEqual((await run("status")).previews, []);
  await run("test", draft.id);
  assert.deepEqual((await run("status")).previews, [{ id: draft.id, versions: draft.versions, pages: 1 }]);
  config.catalog.plugins = [{ ...cmi, version: "2.3.4.6" }];
  assert.deepEqual((await run("status")).previews, []);
  assert.equal(writes.length, 1);
});

test("publishing stops if the private review post changed on Discord after it was verified", async () => {
  const ctx = service();
  ctx.settings = { ...settings, publishingEnabled: true };
  await deliverAnnouncement(ctx);
  const preview = [...ctx.messages.values()][0];
  preview.components[1].components[0].content = "A different announcement";
  ctx.mode = "publish";
  ctx.approval = draftId(ctx.settings, ctx.draft);
  await assert.rejects(deliverAnnouncement(ctx), /verification/);
  assert.equal(ctx.writes.length, 1);
});

test("importing and checking public history requires a pinned manual author and message content access", async () => {
  const { api, writes } = discordFixture();
  const valid = { ...settings, publishingEnabled: true, announcerId: snow(9) };
  for (const mode of ["history", "publish"]) {
    await assert.rejects(checkDelivery(api, identity, { ...valid, announcerId: null }, mode, releases), /author/);
  }
  const get = api.get;
  api.get = async route => route.startsWith("/applications") ? { id: snow(1), flags: 0 } : get(route);
  await assert.rejects(checkDelivery(api, identity, valid, "history", []), /history/);
  assert.equal(writes.length, 0);
});

test("the full operator workflow crossposts every approved page, records both versions and mentions CMI once", async t => {
  const { directory, run, writes } = await operator(t);
  const items = ["Changed the layout", "Added an option", "Fixed chat", "Improved labels", "Fixed saves", "Updated recipes"];
  const images = ["https://www.spigotmc.org/attachments/example-png.478/"];
  const entries = Object.fromEntries(releases.map((release, i) => [release.id, {
    version: release.version, notes: i ? release : { ...release, items, images }, until: Date.now() + 60_000,
  }]));
  await fs.writeFile(path.join(directory, "cache.json"), JSON.stringify({ entries }), { mode: 0o600 });
  await run("history");
  const { id, pages, highlights } = await run("prepare", "cmi", "cmilib");
  assert.deepEqual(highlights, [items.slice(0, 5), releases[1].items]);
  assert.equal(pages, 2);
  assert.equal((await run("test", id)).followed, 0);
  assert.equal(writes.length, 2);
  await fs.writeFile(path.join(directory, "settings.json"), JSON.stringify({ ...settings, publishingEnabled: true }));
  assert.deepEqual(await run("publish", id, "--confirm-publication"), { id, action: "publish", verified: 2, followed: 2 });
  const result = await run("status");
  assert.deepEqual(result.last, { cmi: cmi.version, cmilib: lib.version });
  assert.deepEqual(result.previews, []);
  assert.deepEqual(result.unfinished, []);
  await assert.rejects(run("publish", id, "--confirm-publication"), /already/);
  assert.deepEqual(writes.map(w => w.route.split("/").at(-1)), ["messages", "messages", "messages", "crosspost", "messages", "crosspost"]);
  assert.deepEqual(writes.filter(w => w.body).map(w => w.body.allowed_mentions.roles ?? []), [[], [], [snow(5)], []]);
});

test("the first five automatic highlights appear once and detail pages start with the sixth change", () => {
  const items = ["First fix", "Second fix", "Third fix", "Fourth fix", "Fifth fix", "Final improvement"];
  const messages = render({ details: true, releases: [{ ...releases[0], items }] });
  assert.equal(messages.length, 2);
  for (const item of items.slice(0, 5)) assert(JSON.stringify(messages[0]).includes(item));
  const copy = JSON.stringify(messages);
  for (const item of items) assert.equal(copy.split(item).length, 2);
  assert(JSON.stringify(messages[1]).includes("Final improvement"));
});

test("simultaneous test requests reserve one receipt and private settings must be owner-only", async t => {
  const { directory, run, writes } = await operator(t);
  const settingsFile = path.join(directory, "settings.json");
  await fs.chmod(settingsFile, 0o644);
  await assert.rejects(run("status"), /owner-only/);
  await fs.chmod(settingsFile, 0o600);
  const { id } = await run("prepare", "cmi");
  const results = await Promise.allSettled([run("test", id), run("test", id)]);
  assert(results.some(result => result.status === "fulfilled"));
  assert(results.every(result => result.status === "fulfilled" || result.reason.code === "EEXIST"));
  assert.equal(writes.length, 1);
  assert.equal((await run("test", id)).verified, 1);
  assert.equal(writes.length, 1);
  for (const file of await fs.readdir(directory)) assert.equal((await fs.stat(path.join(directory, file))).mode & 0o077, 0);
});

test("each shortened list ends with a notice directly above its own Changelog button", () => {
  const notice = "These are just a few highlights. Check the **Changelog** for the full list.";
  const items = ["First fix", "Second fix", "Third fix", "Fourth fix", "Fifth fix"];
  const full = { ...releases[0], items };
  const short = { ...full, items: [...items, "Another fix"] };
  const illustrated = { ...short, images: ["https://www.spigotmc.org/attachments/example-png.478/"] };
  const truncated = { ...releases[1], items: ["Truncated change…"] };
  for (const options of [{}, { publish: true, roleIds: [snow(5)] }]) {
    for (const [group, expected] of [
      [[full, releases[1]], []],
      [[short, releases[1]], [short.url]],
      [[full, truncated], [truncated.url]],
      [[illustrated, truncated], [illustrated.url, truncated.url]],
      [[{ ...full, highlights: ["Fixed payments."] }], [full.url]],
    ]) {
      const [card] = render({ releases: group }, options);
      const parts = card.components.find(c => c.type === 17).components;
      assert.match(parts[0].content, /^## \[CMI\]/);
      const buttons = parts.flatMap((part, i) => part.content === notice ? [parts[i + 1].components[0]] : []);
      assert.deepEqual(buttons.map(b => b.url), expected);
      assert(buttons.every(b => b.label === "Changelog"));
    }
  }
});

test("curated highlights allow five and enforce the per-plugin limit", () => {
  const highlights = ["Saves", "Payments", "Teleports", "Tab list", "Recipes"];
  const draft = { releases: [{ ...releases[0], highlights }] };
  const [message] = render(draft);
  for (const point of highlights) assert(JSON.stringify(message).includes(point));
  assert.throws(() => render({ releases: [{ ...releases[0], highlights: [...highlights, "Chat"] }] }), /highlights/);
});

test("a reviewed summary of all changes in a short release needs no extra notice", () => {
  const highlights = { allChanges: ["Fixed item display in chat and text formatting resets."] };
  const full = { ...releases[1], items: ["Chat item fix", "Text format reset fix"], highlights };
  const [message] = render({ releases: [full] });
  assert(JSON.stringify(message).includes(highlights.allChanges[0]));
  assert(!JSON.stringify(message).includes("a few highlights"));
  for (const items of [["Text reset…"], Array.from({ length: 6 }, (_, i) => "Change " + i)]) {
    assert.throws(() => render({ releases: [{ ...full, items }] }), /complete/);
  }
  assert.throws(() => render({ releases: [{ ...full, highlights: { allChanges: ["@everyone"] } }] }), /mention-free/);
});
