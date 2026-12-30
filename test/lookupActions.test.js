import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ActionRowBuilder, Client, InteractionType, MessageFlags, ModalBuilder, ModalSubmitInteraction } from "discord.js";
import { loadConfig } from "../src/config.js";
import { createInteractionHandler } from "../src/discordBot.js";
import {
  extractEntriesFromCommentLogText,
  extractEntriesFromDelimitedText,
  extractEntriesFromPermissionListText,
} from "../src/logIndex.js";
import { lexicalSearchWithStats } from "../src/search.js";
import { extractEntriesFromText } from "../src/yamlIndex.js";

async function setup(t) {
  const config = loadConfig();
  const client = new Client({ intents: [] });
  t.after(() => client.destroy());
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lookup-actions-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  config.workspaceRoot = root;
  config.ai.enabled = true;
  Object.assign(config.discord, {
    guildId: "guild", allowedChannelIds: ["support", "other"], testChannelIds: [],
    pluginChannelIds: { cmi: ["support", "other"] },
    allowedRoleIds: ["helper"], aiRoleIds: ["helper"], adminRoleIds: [],
  });
  Object.assign(config.search, { sourceLinksEnabled: true, sourceRepositoryUrl: "https://github.com/example/lookups" });
  Object.assign(config.security, {
    queryAllowlist: [], queryBlocklist: [], queryMinLength: 2, queryMaxLength: 80,
    auditLogPath: "logs/audit.jsonl", lookupCooldownSeconds: 30,
    commandUserRateLimit: 10, commandChannelRateLimit: 30, commandGlobalRateLimit: 100,
    interactionUserRateLimit: 20, interactionChannelRateLimit: 100, interactionGlobalRateLimit: 200,
  });
  const entries = {
    command: extractEntriesFromDelimitedText("/cmi balance (playerName) - Check balance", "CMIPlugin/data/commands.log"),
    permission: extractEntriesFromPermissionListText("cmi.command.balance - Read money balance", "CMIPlugin/data/permissions.log"),
    placeholder: extractEntriesFromCommentLogText("# Current balance\n%cmi_user_balance%", "CMIPlugin/data/placeholders.log"),
    config: [
      ...extractEntriesFromText("Chat:\n  Teleport: true\n  Sound: chime", "CMIPlugin/CMI/Chat.yml"),
      ...extractEntriesFromText("Chat:\n  Teleport: false\n  Sound: wrong-file", "CMIPlugin/CMI/Other.yml"),
      ...extractEntriesFromText("BalanceFormat: decimal\nPassword: dummy-sensitive-value", "CMIPlugin/CMI/config.yml"),
      ...extractEntriesFromText("BalanceSecret: hidden", "CMIPlugin/private/token.yml"),
    ],
  };
  let generation = 1;
  const searches = [];
  const cache = {
    getEntries: (_plugin, profile) => entries[profile] ?? [],
    getGeneration: () => generation,
    search(plugin, profile, query, options) {
      searches.push({ plugin, profile, query, ...options });
      return { result: lexicalSearchWithStats(query, options.entries, options) };
    },
  };
  const events = [];
  const handler = createInteractionHandler(config, cache, {}, {
    runtimeInfo: { fullRevision: "a".repeat(40) },
    logger: { info: (event, data) => events.push({ event, data }), warn() {}, error: (event) => assert.fail(event) },
    loadAiModule: () => assert.fail("Controls must never invoke AI"),
  });

  async function send(command, options, component, overrides = {}) {
    const replies = [];
    let visibility;
    let updated = false;
    await handler({
      user: { id: "requester" }, member: { roles: { cache: [{ id: "helper" }] } },
      guildId: "guild", channelId: "support",
      isChatInputCommand: () => Boolean(command),
      isButton: () => component?.type === 2,
      isStringSelectMenu: () => component?.type === 3,
      customId: component?.custom_id,
      commandName: command ? "lookup" : undefined,
      options: command ? {
        getSubcommand: () => command,
        getString: (name) => options[name] ?? null,
        getInteger: (name) => options[name] ?? null,
        getBoolean: (name) => options[name] ?? null,
      } : undefined,
      deferReply: (payload) => { visibility = payload?.flags; },
      showModal: (modal) => replies.push({ modal: new ModalBuilder(modal).toJSON() }),
      update: (payload) => { updated = true; replies.push(payload); },
      reply: (payload) => replies.push(payload),
      editReply: (payload) => replies.push(payload),
      ...overrides,
    });
    assert.equal(replies.length, 1);
    const [reply] = replies;
    if (reply.modal) return reply.modal;
    assert.deepEqual(reply.allowedMentions, { parse: [] });
    if (updated) assert.match(component.custom_id, /^lookup-page:/);
    else if (component || options.summary) assert.equal(reply.flags ?? visibility, MessageFlags.Ephemeral);
    assert.ok(reply.content.length <= 2000);
    const controls = (reply.components ?? []).flatMap((row) => ActionRowBuilder.from(row).toJSON().components);
    return {
      content: reply.content,
      suggestions: controls.filter((item) => item.custom_id.startsWith("lookup-suggest:")),
      related: controls.find((item) => item.custom_id.startsWith("lookup-related:")),
      refine: controls.find((item) => item.label === "Refine search"),
      controls,
    };
  }
  return {
    config, entries, searches, events,
    audit: () => fs.readFile(path.join(root, "logs/audit.jsonl"), "utf8"),
    reload: () => { generation += 1; },
    lookup: (command, options) => send(command, options),
    click: (component, overrides) => send(null, {}, component, overrides),
    submit(modal, edits = {}, overrides = {}) {
      const components = modal.components.map(({ type, component }) => {
        const { custom_id: customId, options } = component;
        const current = options ? options.filter((o) => o.default).map((o) => o.value) : component.value ?? component.default ?? "";
        const value = edits[customId] ?? current;
        const data = options ? { values: [value].flat() } : { value };
        return { type, component: { type: component.type, custom_id: customId, ...data } };
      });
      // Let discord.js decode the wire payload without connecting to Discord.
      const submission = new ModalSubmitInteraction(client, {
        type: InteractionType.ModalSubmit, user: { id: "requester" }, entitlements: [], authorizing_integration_owners: {},
        data: { custom_id: modal.custom_id, components },
      });
      return send(null, {}, modal, { isModalSubmit: () => submission.isModalSubmit(), fields: submission.fields, ...overrides });
    },
  };
}

test("clicking a correction immediately retries the same scoped search privately, including nearby YAML", async (t) => {
  const { lookup, click, searches, audit, events } = await setup(t);
  const initial = await lookup("config", {
    keyword: "teleprot", mode: "whole", file: "Chat.yml", limit: 1, related: true, summary: true,
  });
  assert.match(initial.content, /Did you mean/);
  const [button] = initial.suggestions;
  assert.equal(button.label, "Teleport");
  assert.doesNotMatch(button.custom_id, /Teleport|Chat\.yml|requester/);
  assert.equal(searches.length, 1);

  const corrected = await click(button);
  assert.equal(searches.length, 2);
  assert.equal(searches[1].query, "Teleport");
  assert.equal(searches[1].mode, "whole");
  assert.equal(searches[1].fileFilter, "Chat.yml");
  assert.ok(searches[1].entries.every((entry) => entry.relativePath.endsWith("/Chat.yml")));
  assert.match(corrected.content, /Teleport: true/);
  assert.doesNotMatch(corrected.content, /wrong-file|Local grounded summary/);
  const item = corrected.related.options.find((option) => option.label.includes("Chat.Sound"));
  const opened = await click(corrected.related, { values: [item.value] });
  assert.match(opened.content, /Sound: chime/);
  assert.doesNotMatch(opened.content, /wrong-file/);

  assert.match((await click(button)).content, /Please wait/);
  assert.equal(searches.length, 2);
  assert.doesNotMatch(await audit(), /teleprot|Teleport|Chat\.yml/);
  assert.doesNotMatch(JSON.stringify(events), /teleprot|Teleport|Chat\.yml/);
});

test("one command links directly to the indexed permission, config and placeholder without searching again", async (t) => {
  const { lookup, click, searches, entries } = await setup(t);
  const { related, content } = await lookup("cmd", { keyword: "balance", related: true });
  assert.ok(related);
  assert.doesNotMatch(content + JSON.stringify(related), /BalanceSecret|token\.yml|dummy-sensitive-value/);
  const expected = [
    ["cmi.command.balance", /Read money balance/],
    ["BalanceFormat", /BalanceFormat: decimal/],
    ["%cmi_user_balance%", /Current balance/],
  ];
  for (const [label, snippet] of expected) {
    const item = related.options.find((option) => option.label.includes(label));
    const reply = await click(related, { values: [item.value] });
    assert.match(reply.content, snippet);
    assert.match(reply.content, /github\.com\/example\/lookups\/blob\/a{40}\//);
    assert.doesNotMatch(reply.content, /dummy-sensitive-value/);
  }
  assert.equal(searches.length, 1);
  entries.permission = [];
  const missing = await click(related, { values: [related.options[0].value] });
  assert.match(missing.content, /no longer valid/);
});

test("both controls recheck the owner, guild, channel, access and data generation", async (t) => {
  const { lookup, click, reload, searches } = await setup(t);
  const { suggestions } = await lookup("placeholder", { keyword: "%cmi_user_balnace%" });
  assert.equal(suggestions[0].label, "%cmi_user_balance%");
  const { related } = await lookup("command", { keyword: "balance", related: true });
  for (const control of [suggestions[0], related]) {
    const values = control.options ? [control.options[0].value] : undefined;
    for (const overrides of [
      { user: { id: "another-user" } },
      { member: { roles: { cache: [] } } },
      { channelId: "other" },
      { guildId: "other" },
    ]) {
      const denied = await click(control, { values, ...overrides });
      assert.match(denied.content, /belong|not valid/);
    }
  }
  reload();
  assert.match((await click(related, { values: [related.options[0].value] })).content, /cache changed/);
  assert.match((await click(suggestions[0])).content, /cache changed/);
  assert.equal(searches.length, 2);
});

test("corrections respect command and interaction budgets before starting another search", async (t) => {
  const { config, lookup, click, searches } = await setup(t);
  config.security.commandUserRateLimit = 1;
  config.security.interactionUserRateLimit = 1;
  const { suggestions } = await lookup("placeholder", { keyword: "%cmi_user_balnace%" });
  assert.match((await click(suggestions[0])).content, /Too many lookups/);
  assert.match((await click(suggestions[0])).content, /controls too quickly/);
  assert.equal(searches.length, 1);
});

test("blocked corrections and unsafe paths do not gain suggestions", async (t) => {
  const { config, lookup } = await setup(t);
  config.security.queryBlocklist = ["teleport"];
  config.security.lookupCooldownSeconds = 0;
  assert.deepEqual((await lookup("config", { keyword: "teleprot" })).suggestions, []);
  assert.deepEqual((await lookup("config", { keyword: "BalanceSecrett", file: "token.yml" })).suggestions, []);
  const command = await lookup("command", { keyword: "balance" });
  assert.deepEqual(command.controls.map((item) => item.label), ["Refine search"]);
});

test("a broader match is offered privately without losing the selected file or requesting AI", async (t) => {
  const { lookup, click, audit } = await setup(t);
  const miss = await lookup("config", {
    keyword: "teleport radius", file: "Chat.yml", mode: "exact", related: true, summary: true,
  });
  assert.match(miss.content, /No YAML entries matched/);
  const broad = miss.controls.find((item) => item.label === "Try broad search");
  assert.ok(broad);
  assert.doesNotMatch(broad.custom_id, /teleport|Chat\.yml|requester/);
  const result = await click(broad);
  assert.match(result.content, /Teleport: true/);
  assert.doesNotMatch(result.content, /Teleport: false|Other\.yml/);
  assert.ok(result.related);
  assert.doesNotMatch(await audit(), /teleport|Chat\.yml/i);
});

test("a file miss can explicitly search all config files without exposing unsafe matches", async (t) => {
  const { lookup, click } = await setup(t);
  const miss = await lookup("config", { keyword: "balance", file: "Chat.yml" });
  assert.match(miss.content, /Chat\.yml/);
  assert.deepEqual(miss.suggestions.map((item) => item.label), ["Search all config files"]);
  const reply = await click(miss.suggestions[0]);
  assert.match(reply.content, /BalanceFormat: decimal/);
  assert.doesNotMatch(reply.content, /BalanceSecret|token\.yml|dummy-sensitive-value/);
});

test("a category retry prefers a matching permission node over a mention in another category", async (t) => {
  const { lookup, click, entries } = await setup(t);
  entries.config.push(...extractEntriesFromText("Require: cmi.command.balance", "CMIPlugin/CMI/settings.yml"));
  const miss = await lookup("cmd", { keyword: "cmi.command.balance", related: true });
  assert.match(miss.content, /No command entries matched/);
  const [button] = miss.controls;
  assert.equal(button.label, "Search permissions");
  assert.doesNotMatch(miss.content, /Did you mean/);
  assert.doesNotMatch(JSON.stringify(button), /cmi\.command\.balance|permissions\.log/);
  const result = await click(button);
  assert.match(result.content, /Read money balance/);
  assert.doesNotMatch(result.content, /Require:/);
  assert.ok(result.related);
});

test("a miss with no safe retry gives useful guidance instead of a dead button", async (t) => {
  const { config, lookup } = await setup(t);
  config.security.lookupCooldownSeconds = 0;
  config.plugins.cmi.commandAvailability.placeholder = "coming_soon";
  for (const keyword of ["%cmi_user_balance%", "BalanceSecret", "xxunknownxx"]) {
    const miss = await lookup("cmd", { keyword, mode: "broad" });
    assert.deepEqual(miss.suggestions, []);
    assert.match(miss.content, /\/lookup help/);
    assert.doesNotMatch(miss.content, /token\.yml|Search placeholders/);
  }
});

test("whole-word searches avoid spelling buttons for partial keys that would miss again", async (t) => {
  const { lookup } = await setup(t);
  const miss = await lookup("config", { keyword: "balnace", file: "config.yml", mode: "whole" });
  assert.deepEqual(miss.suggestions, []);
  assert.match(miss.content, /\/lookup help/);
});

test("category buttons recheck access, category availability and the current snapshot before retrying", async (t) => {
  const { lookup, click, config, reload } = await setup(t);
  const miss = await lookup("cmd", { keyword: "%cmi_user_balance%" });
  assert.deepEqual(miss.suggestions.map((item) => item.label), ["Search placeholders"]);
  const [button] = miss.suggestions;
  assert.match((await click(button, { user: { id: "another" } })).content, /belong/);
  assert.match((await click(button, { member: { roles: { cache: [] } } })).content, /belong/);
  assert.match((await click(button, { channelId: "other" })).content, /not valid/);
  config.plugins.cmi.commandAvailability.placeholder = "coming_soon";
  assert.match((await click(button)).content, /being worked on/);
  config.plugins.cmi.commandAvailability.placeholder = "ready";
  delete config.plugins.cmi.profiles.placeholder;
  assert.match((await click(button)).content, /not a feature|no longer valid/);
  reload();
  assert.match((await click(button)).content, /cache changed/);
});

test("Refine search opens the clicked lookup's filters even after a later search", async (t) => {
  const { lookup, click } = await setup(t);
  const first = await lookup("config", {
    keyword: "Teleport", file: "Chat.yml", mode: "whole", limit: 2, related: true,
  });
  const second = await lookup("cmd", { keyword: "balance" });
  assert.ok(first.refine);
  const modal = await click(first.refine);
  assert.match(modal.title, /CMI.*config/i);
  assert.doesNotMatch(first.refine.custom_id + modal.custom_id, /Teleport|Chat\.yml|requester/);
  const fields = Object.fromEntries(modal.components.map(({ component }) => [component.custom_id, component]));
  assert.equal(fields.keyword.value, "Teleport");
  assert.equal(fields.file.value, "Chat.yml");
  assert.equal(fields.mode.options.find((option) => option.default).value, "whole");
  assert.equal(fields.limit.options.find((option) => option.default).value, "2");
  assert.equal(fields.related.default, true);
  const command = await click(second.refine);
  assert.match(command.title, /CMI.*command/i);
  assert.ok(command.components.every(({ component }) => component.custom_id !== "file"));
  assert.doesNotMatch(JSON.stringify(command), /Teleport|Chat\.yml/);
});

test("a private follow-up can keep its keyword, switch files and show its new filters", async (t) => {
  const { lookup, click, submit, audit, events } = await setup(t);
  const original = await lookup("config", { keyword: "Teleport", file: "Chat.yml", limit: 1 });
  const modal = await click(original.refine);
  const refined = await submit(modal, { file: "Other.yml", mode: "whole", related: true, limit: "2" });
  assert.match(refined.content, /Teleport: false/);
  assert.doesNotMatch(refined.content, /Teleport: true|Chat\.yml/);
  assert.match(refined.content, /Other\.yml/);
  assert.match(refined.content, /mode:whole.*limit:2.*related:true/);
  assert.ok(refined.related);
  const followUp = await click(refined.refine);
  assert.equal(followUp.components[1].component.value, "Other.yml");
  assert.equal((await click(original.refine)).components[1].component.value, "Chat.yml");
  assert.doesNotMatch(await audit(), /Other\.yml/);
  assert.doesNotMatch(JSON.stringify(events), /Other\.yml/);
});

test("paging a private refinement keeps its filters and leaves the original controls intact", async (t) => {
  const { lookup, click, submit } = await setup(t);
  const original = await lookup("config", { keyword: "Teleport", file: "Chat.yml" });
  const first = await submit(await click(original.refine), { file: "", mode: "whole", limit: "1", related: true });
  const second = await click(first.controls.find((item) => item.label === "Next"));
  assert.match(second.content, /Page 2\/2/);
  assert.match(second.content, /All config files.*mode:whole.*limit:1.*related:true/);
  assert.equal(first.refine.custom_id, second.refine.custom_id);
  assert.notEqual(first.refine.custom_id, original.refine.custom_id);
  const form = await click(second.refine);
  assert.equal(form.components[1].component.value ?? "", "");
  assert.equal((await click(original.refine)).components[1].component.value, "Chat.yml");
});

test("a long keyword fits in a private miss and remains editable in full", async (t) => {
  const { config, lookup, click, submit } = await setup(t);
  config.security.queryMaxLength = 3000;
  const original = await lookup("config", { keyword: "Teleport", file: "Chat.yml" });
  const keyword = "x".repeat(2100);
  const miss = await submit(await click(original.refine), { keyword });
  assert.match(miss.content, /file:Chat\.yml/);
  assert.match(miss.content, /No YAML entries matched/);
  assert.match(miss.content, /Refine search/);
  assert.equal((await click(miss.refine)).components[0].component.value, keyword);
});

test("an empty lookup can be refined with a new keyword and a cleared file filter", async (t) => {
  const { lookup, click, submit, audit, events } = await setup(t);
  const miss = await lookup("config", { keyword: "unknownxx", file: "Chat.yml", summary: true });
  assert.deepEqual(miss.controls.map((button) => button.label), ["Refine search"]);
  const modal = await click(miss.refine);
  assert.equal(modal.components[0].component.value, "unknownxx");
  const result = await submit(modal, { keyword: "BalanceFormat", file: "" });
  assert.match(result.content, /All config files/);
  assert.match(result.content, /BalanceFormat: decimal/);
  assert.doesNotMatch(await audit(), /BalanceFormat|unknownxx|Chat\.yml/);
  assert.doesNotMatch(JSON.stringify(events), /BalanceFormat|unknownxx|Chat\.yml/);
});

test("refinements reject malformed fields, blocked keywords and files outside the safe index", async (t) => {
  const { config, lookup, click, submit, audit, events } = await setup(t);
  config.security.lookupCooldownSeconds = 0;
  config.security.queryBlocklist = ["forbidden"];
  const result = await lookup("config", { keyword: "Teleport", file: "Chat.yml" });
  for (const [edits, expected] of [
    [{ keyword: "forbidden" }, /rejected/],
    [{ mode: ["whole", "broad"] }, /invalid/],
    [{ mode: "bogus" }, /invalid/],
    [{ limit: "16" }, /invalid/],
    [{ related: "true" }, /invalid/],
    [{ file: "../private.yml" }, /indexed/],
    [{ file: "token.yml", keyword: "BalanceSecret" }, /indexed/],
  ]) {
    const reply = await submit(await click(result.refine), edits);
    assert.match(reply.content, expected);
    assert.doesNotMatch(reply.content, /hidden|BalanceSecret|token\.yml/);
    assert.deepEqual(reply.controls, []);
  }
  assert.doesNotMatch(await audit(), /BalanceSecret|forbidden|private\.yml|token\.yml/);
  assert.doesNotMatch(JSON.stringify(events), /BalanceSecret|forbidden|private\.yml|token\.yml/);
});

test("the requester must still have access when opening and submitting a follow-up", async (t) => {
  const { lookup, click, submit, config, reload } = await setup(t);
  const original = await lookup("command", { keyword: "balance" });
  const form = await click(original.refine);
  for (const overrides of [
    { user: { id: "another" } },
    { member: { roles: { cache: [] } } },
    { channelId: "other" },
    { guildId: "other" },
  ]) {
    for (const reply of [await click(original.refine, overrides), await submit(form, {}, overrides)]) {
      assert.match(reply.content, /belong|not valid/);
      assert.doesNotMatch(reply.content, /balance/);
    }
  }
  config.plugins.cmi.commandAvailability.command = "coming_soon";
  assert.match((await submit(form)).content, /no longer available/);
  assert.match((await click(original.refine)).content, /no longer available/);
  config.plugins.cmi.commandAvailability.command = "ready";
  const next = await click(original.refine);
  reload();
  assert.match((await submit(next)).content, /cache changed/);
});

test("replaced or replayed forms cannot run searches and valid follow-ups count toward command budgets", async (t) => {
  const { lookup, click, submit, config } = await setup(t);
  config.security.commandUserRateLimit = 2;
  config.security.lookupCooldownSeconds = 0;
  const { refine } = await lookup("cmd", { keyword: "balance" });
  const old = await click(refine);
  const current = await click(refine);
  assert.match((await submit(old)).content, /no longer valid.*Refine search/);
  assert.match((await submit(current)).content, /Check balance/);
  assert.match((await submit(current)).content, /no longer valid/);
  assert.match((await submit(await click(refine))).content, /Too many lookups/);
});

test("a correction after a refined miss still shows the active private filters", async (t) => {
  const { config, lookup, click, submit } = await setup(t);
  config.security.lookupCooldownSeconds = 0;
  const first = await lookup("config", { keyword: "Sound", file: "Chat.yml" });
  const miss = await submit(await click(first.refine), { keyword: "teleprot", mode: "whole", limit: "1" });
  assert.match(miss.content, /file:Chat\.yml.*mode:whole.*limit:1/);
  const corrected = await click(miss.suggestions[0]);
  assert.match(corrected.content, /Teleport: true/);
  assert.match(corrected.content, /file:Chat\.yml.*mode:whole.*limit:1/);
});
