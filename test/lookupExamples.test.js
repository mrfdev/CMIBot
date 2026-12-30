import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { before, test } from "node:test";
import { ApplicationCommandOptionType as Type } from "discord.js";
import { collectGroundedEvidence, validateAiQuestion } from "../src/aiSafety.js";
import { createSearchCache } from "../src/cache.js";
import { loadConfig } from "../src/config.js";
import { buildCommandData } from "../src/discord/commands.js";
import { getCommandAvailability, resolveCanonicalSubcommand } from "../src/discord/context.js";
import { createHelpPayload } from "../src/discord/help.js";
import { resolveFileFilter, validateQuery } from "../src/security.js";

const config = loadConfig();
// Always rebuild from this checkout, including newly refreshed snapshots.
config.search.derivedIndexEnabled = false;
config.ai.enabled = true;
Object.assign(config.discord, { allowedRoleIds: ["support"], adminRoleIds: ["admin"], aiRoleIds: ["ai"] });
const cache = createSearchCache(config);
before(async () => { await cache.warm(); });
const commands = buildCommandData(config)[0].options;

function parseExample(command) {
  const [, name, rest = ""] = command.match(/^\/lookup ([\w-]+)(?:\s+(.+))?$/) ?? [];
  const schema = commands.find((item) => item.name === name);
  assert.ok(schema, "unknown subcommand");
  const options = new Map();
  // README shorthand omits keyword: and quotes phrases. Discord help names each option.
  for (const part of rest.split(/\s+(?=[\w-]+:)/).filter(Boolean)) {
    const [, key = "keyword", raw] = part.match(/^(?:([\w-]+):)?(.*)$/);
    const option = schema.options?.find((item) => item.name === key);
    assert.ok(option, "unknown option " + key);
    assert.ok(!options.has(key), "duplicate option " + key);
    const value = raw.replace(/^"([^"]*)"$/, "$1");
    assert.ok(value && !value.includes('"'), "invalid value for " + key);
    if (option.choices) {
      assert.ok(option.choices.some((item) => item.value === value), "invalid " + key + " " + value);
    }
    if (option.type === Type.Boolean) assert.match(value, /^(true|false)$/);
    if (option.type === Type.Integer) {
      assert.match(value, /^\d+$/);
      assert.ok(Number(value) >= option.min_value && Number(value) <= option.max_value, "invalid " + key);
    }
    options.set(key, value);
  }
  for (const option of schema.options ?? []) {
    if (option.required) assert.ok(options.has(option.name), "missing " + option.name);
  }
  return { profile: resolveCanonicalSubcommand(name), options };
}

function checkExample(plugin, command) {
  const { profile, options } = parseExample(command);
  // Only inspect local evidence. Never dispatch a command, contact a model or check upstream versions.
  if (profile === "ask") {
    const question = options.get("question");
    const validation = validateAiQuestion(question, config.ai);
    assert.ok(validation.ok, validation.reason);
    const evidence = collectGroundedEvidence({ question, plugin, config, searchCache: cache });
    assert.ok(evidence.length, "no indexed evidence");
  }
  if (!options.has("keyword")) return;
  assert.equal(getCommandAvailability(plugin, profile), "ready", "unsupported search profile");
  const query = validateQuery(options.get("keyword"), config.security);
  assert.ok(query.ok, query.reason);
  const scope = resolveFileFilter(options.get("file"), cache.getEntries(plugin.id, profile), {
    profileLabel: plugin.label + " " + profile,
  });
  assert.ok(scope.ok, scope.reason);
  const { result } = cache.search(plugin.id, profile, query.normalizedQuery, {
    entries: scope.filteredEntries,
    fileFilter: scope.normalizedFilter,
    mode: options.get("mode") ?? "exact",
    synonyms: config.search.synonymsByPlugin[plugin.id] ?? {},
    limit: Number(options.get("limit") ?? config.search.defaultResultLimit),
  });
  assert.ok(result.matches.length, "no matching entries");
  return profile;
}

function checkExamples(examples) {
  const failures = [];
  const profiles = new Set();
  for (const { plugin, command, source } of examples) {
    try {
      const profile = checkExample(plugin, command);
      if (profile) profiles.add(profile);
    } catch (error) {
      failures.push([source, plugin.label, command, error.message].join(" | "));
    }
  }
  assert.equal(failures.length, 0, failures.join("\n"));
  return profiles;
}

test("every help menu demonstrates all of its plugin’s searchable profiles against local data", () => {
  const member = { roles: { cache: ["support", "admin", "ai"].map((id) => ({ id })) } };
  for (const plugin of Object.values(config.plugins)) {
    const context = { plugin, isTestChannel: true };
    const menu = createHelpPayload(config, member, context).components[0].components[0];
    const examples = [];
    for (const { value, label } of menu.options) {
      const { content } = createHelpPayload(config, member, context, value);
      for (const [, command] of content.matchAll(/`(\/lookup [^`\n]+)`/g)) {
        examples.push({ plugin, command, source: "Help / " + label });
      }
    }
    const ready = Object.keys(plugin.profiles).filter((name) => getCommandAvailability(plugin, name) === "ready");
    assert.deepEqual(checkExamples(examples), new Set(ready), plugin.label);
  }
});

test("README commands and inline examples match the slash command schema and local indexes", async () => {
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  const examples = [];
  let inExamples = false;
  let plugin = config.plugins.cmi;
  for (const [index, line] of readme.split(/\r?\n/).entries()) {
    if (/^#{1,3} /.test(line)) {
      inExamples = line === "### Examples";
      plugin = config.plugins.cmi;
    }
    if (inExamples && line.startsWith("#### ")) {
      plugin = config.plugins[line.slice(5).trim().toLowerCase()];
      assert.ok(plugin, "Unknown example context " + line);
    }
    const commands = line.startsWith("/lookup ")
      ? [line.split(/\s+#/)[0].trim()]
      : Array.from(line.matchAll(/`(\/lookup [^`\n]+)`/g), (match) => match[1]);
    for (const command of commands) {
      // The command list includes syntax templates and prose also names /lookup ask on its own.
      if (!inExamples && (command.includes("<") || command === "/lookup ask")) continue;
      examples.push({ plugin, command, source: "README.md:" + (index + 1) });
    }
  }
  const profiles = checkExamples(examples);
  assert.deepEqual(profiles, new Set(Object.keys(config.plugins.cmi.profiles)));
});

test("the offline example check catches invalid filters, modes, keywords and empty results", () => {
  for (const command of [
    "/lookup config chat file:missing.yml",
    "/lookup cmd balance mode:unknown",
    "/lookup perm @everyone",
    "/lookup lang noSuchLocalizedMessageForThisExample",
  ]) {
    assert.throws(() => checkExample(config.plugins.cmi, command), assert.AssertionError, command);
  }
});
