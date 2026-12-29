import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ActionRowBuilder, ComponentType, MessageFlags, MessageFlagsBitField } from "discord.js";
import { loadConfig } from "../src/config.js";
import { resolveCanonicalSubcommand } from "../src/discord/context.js";
import { createInteractionHandler } from "../src/discordBot.js";

async function helpHandler(t) {
  const config = loadConfig();
  const ids = Object.keys(config.plugins);
  config.workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookup-help-"));
  t.after(() => fs.rm(config.workspaceRoot, { recursive: true, force: true }));
  config.ai.enabled = true;
  config.discord = {
    guildId: "guild",
    allowedChannelIds: [...ids, "test", "unmapped"],
    pluginChannelIds: Object.fromEntries(ids.map((id) => [id, [id]])),
    testChannelIds: ["test"],
    testDefaultContext: "cmi",
    allowedRoleIds: ["support"],
    aiRoleIds: ["ai"],
    adminRoleIds: ["admin"],
  };
  Object.assign(config.security, {
    auditLogPath: "logs/audit.jsonl",
    commandUserRateLimit: 0,
    interactionUserRateLimit: 0,
    interactionChannelRateLimit: 0,
    interactionGlobalRateLimit: 0,
    interactionMaxConcurrent: 1,
  });
  const logger = { info() {}, warn() {}, error(event) { assert.fail(event); } };
  const handle = createInteractionHandler(config, {}, {}, { logger });

  async function send(channelId, roles, menu, topic, overrides = {}) {
    const responses = [];
    await handle({
      guildId: "guild",
      channelId,
      user: { id: "requester" },
      member: { roles: { cache: roles.map((id) => ({ id })) } },
      isChatInputCommand: () => !menu,
      isStringSelectMenu: () => Boolean(menu),
      commandName: "lookup",
      options: { getSubcommand: () => "help" },
      customId: menu?.custom_id,
      values: [topic],
      message: {
        channelId,
        flags: new MessageFlagsBitField(MessageFlags.Ephemeral),
        interactionMetadata: { user: { id: "requester" } },
      },
      reply: (payload) => responses.push({ method: "reply", payload }),
      update: (payload) => responses.push({ method: "update", payload }),
      ...overrides,
    });
    assert.equal(responses.length, 1);
    const { method, payload } = responses[0];
    assert.deepEqual(payload.allowedMentions, { parse: [] });
    assert.equal(payload.flags, method === "reply" ? MessageFlags.Ephemeral : undefined);
    assert.ok(payload.content.length <= 2_000);
    assert.doesNotMatch(payload.content, /truncated|undefined|requester|<@/i);
    return { ...payload, method, menu: payload.components?.[0]?.components[0] };
  }
  return { config, send };
}

test("private help fits on Discord and navigates every topic for all eight plugins and role combinations", async (t) => {
  const { config, send } = await helpHandler(t);
  assert.equal(Object.keys(config.plugins).length, 8);
  for (const plugin of Object.values(config.plugins)) {
    for (const roles of [
      [], ["support"], ["ai"], ["admin"], ["support", "ai"],
      ["support", "admin"], ["ai", "admin"], ["support", "ai", "admin"],
    ]) {
      const start = await send(plugin.id, roles);
      assert.equal(start.method, "reply");
      assert.ok(start.content.startsWith(`### ${plugin.label} · Quick start`));
      assert.ok(start.content.length < 600);
      const search = roles.includes("support");
      if (search) {
        assert.match(start.content, /Your access.*Search/);
        const examples = Array.from(start.content.matchAll(/\/lookup (\w+) keyword:/g), (match) => match[1]);
        assert.deepEqual(examples, ["cmd", "config", "perm"]);
        assert.match(start.content, /in this channel by default/);
      } else {
        assert.match(start.content, /require a support role/);
        assert.doesNotMatch(start.content, /\/lookup (cmd|config|perm)/);
      }
      if (!roles.length) {
        assert.deepEqual(start.components, []);
        assert.doesNotMatch(start.content, /\/lookup /);
        continue;
      }

      const topics = ["start"];
      if (search) topics.push("search", "options", "browse", "versions");
      if (roles.includes("ai")) topics.push("answers");
      if (roles.includes("admin")) topics.push("admin");
      assert.deepEqual(start.menu.options.map(({ value }) => value), topics);
      for (const topic of [...topics.slice(1), "start"]) {
        const page = await send(plugin.id, roles, start.menu, topic);
        assert.equal(page.method, "update");
        assert.equal(page.components.length, 1);
        const [select] = ActionRowBuilder.from(page.components[0]).toJSON().components;
        assert.equal(select.type, ComponentType.StringSelect);
        assert.equal(select.custom_id, start.menu.custom_id);
        assert.deepEqual(select.options.filter((item) => item.default).map((item) => item.value), [topic]);
        if (topic === "start") assert.equal(page.content, start.content);
        if (topic === "search") {
          const profiles = Array.from(page.content.matchAll(/\/lookup (\w+) keyword:/g), (match) =>
            resolveCanonicalSubcommand(match[1]));
          const ready = Object.keys(plugin.profiles).filter((name) => plugin.commandAvailability[name] === "ready");
          assert.deepEqual(profiles.sort(), ready.sort());
        }
        if (topic === "options") assert.equal(page.content.includes("summary:true"), roles.includes("ai"));
        if (topic === "answers") assert.match(page.content, /\/lookup ask question:/);
        if (topic === "admin") assert.match(page.content, /\/lookup reload plugin:current/);
        if (!roles.includes("admin")) assert.doesNotMatch(page.content, /\/lookup (debug|reload|health|alerts-test|ai-status)/);
        if (!roles.includes("ai")) assert.doesNotMatch(page.content, /\/lookup ask|summary:true/);
      }
    }
  }
});

test("help selections recheck the original private message, current access and channel mapping", async (t) => {
  const { config, send } = await helpHandler(t);
  const roles = ["support", "admin"];
  const { menu } = await send("test", roles);
  const admin = await send("test", roles, menu, "admin");
  assert.match(admin.content, /Test channel.*default plugin/);
  assert.match(admin.content, /debug context:auto/);
  const reduced = await send("test", ["support"], menu, "start");
  assert.ok(!reduced.menu.options.some(({ value }) => value === "admin"));
  const original = { channelId: "test", interactionMetadata: { user: { id: "requester" } } };
  for (const overrides of [
    { member: { roles: { cache: [{ id: "support" }] } } },
    { member: null },
    { user: { id: "other" } },
    { guildId: "another-guild" },
    { channelId: "cmi" },
    { message: { ...original, flags: new MessageFlagsBitField() } },
    { message: { channelId: "test", flags: new MessageFlagsBitField(MessageFlags.Ephemeral) } },
    { values: ["answers"] },
    { values: ["start", "admin"] },
    { values: ["unknown"] },
  ]) {
    const denied = await send("test", roles, menu, "admin", overrides);
    assert.equal(denied.method, "reply");
    assert.match(denied.content, /Run `\/lookup help` again/);
  }
  config.discord.testDefaultContext = "jobs";
  assert.match((await send("test", roles, menu, "search")).content, /unavailable/);
  assert.match((await send("test", roles)).content, /Jobs.*Quick start/);
  const unmapped = await send("unmapped", roles);
  assert.match(unmapped.content, /no plugin assigned/);
  assert.deepEqual(unmapped.components, []);
  config.discord.allowedChannelIds = ["jobs"];
  assert.match((await send("cmi", roles, menu, "admin")).content, /unavailable/);
});

test("help respects disabled generation, evidence fallback and the shared control rate limit", async (t) => {
  const { config, send } = await helpHandler(t);
  config.ai.enabled = false;
  const roles = ["support", "ai"];
  const { menu } = await send("cmi", roles);
  const answers = await send("cmi", roles, menu, "answers");
  assert.match(answers.content, /Local AI is off.*citations/);
  assert.doesNotMatch(answers.content, /summary:true/);
  assert.doesNotMatch((await send("cmi", roles, menu, "options")).content, /summary:true/);
  const adminStart = await send("cmi", ["admin"]);
  config.security.interactionChannelRateLimit = 1;
  const admin = await send("cmi", ["admin"], adminStart.menu, "admin");
  assert.equal(admin.method, "update");
  const limited = await send("cmi", roles, menu, "search");
  assert.equal(limited.method, "reply");
  assert.match(limited.content, /controls too quickly/);
});
