import assert from "node:assert/strict";
import test from "node:test";
import { createResultPagination } from "../src/discord/pagination.js";

function makeResults(count) {
  return Array.from({ length: count }, (_, index) => {
    const result = {
      displayPath: "CMIPlugin/CMI/config.yml",
      relativePath: "CMIPlugin/CMI/config.yml",
      yamlPath: `Setting.${index + 1}`,
      lineNumber: index + 1,
      snippet: `Setting.${index + 1}: true`,
      codeLanguage: "yml",
      sourceType: "yaml",
      related: [],
    };
    Object.defineProperty(result, "indexedYamlContext", {
      value: {
        document: { lines: [`Setting.${index + 1}: true`] },
        blockStartLine: 1,
        blockEndLine: 1,
      },
      enumerable: false,
    });
    return result;
  });
}

function makeSession(pagination, overrides = {}) {
  return pagination.createSession({
    ownerId: "owner-user",
    guildId: "guild-one",
    channelId: "channel-one",
    pluginId: "cmi",
    cacheGeneration: 7,
    keyword: "private query",
    results: makeResults(5),
    totalMentions: 8,
    fileCount: 1,
    allMatchedFiles: ["CMIPlugin/CMI/config.yml"],
    options: { layout: "default", showFileHints: false },
    pageSize: 2,
    ...overrides,
  });
}

function validContext(overrides = {}) {
  return {
    userId: "owner-user",
    guildId: "guild-one",
    channelId: "channel-one",
    pluginId: "cmi",
    cacheGeneration: 7,
    hasAccess: true,
    ...overrides,
  };
}

test("pagination uses opaque controls and owner-bound pages", () => {
  const pagination = createResultPagination(
    { paginationTtlMs: 10_000, paginationMaxResults: 100 },
    { createSessionId: () => "opaqueSession01", now: () => 1_000 },
  );
  const session = makeSession(pagination);
  const controls = session.payload.components[0].components;
  const contextMenu = session.payload.components[1].components[0];
  const nextCustomId = controls[2].custom_id;

  assert.match(nextCustomId, /^lookup-page:opaqueSession01:next$/);
  assert.doesNotMatch(nextCustomId, /private|query|CMIPlugin|owner-user|guild-one|channel-one/);
  assert.match(contextMenu.custom_id, /^lookup-context:opaqueSession01$/);
  assert.doesNotMatch(
    contextMenu.custom_id,
    /private|query|CMIPlugin|owner-user|guild-one|channel-one/,
  );
  assert.deepEqual(contextMenu.options.map((option) => option.value), ["0", "1"]);
  assert.equal(controls[0].disabled, true);
  assert.equal(controls[2].disabled, false);
  assert.match(session.payload.content, /Page 1\/3, showing results 1-2 of 5; top 5 of 8 matches retained/);

  assert.equal(
    pagination.resolveButton(nextCustomId, validContext({ userId: "different-user" })).status,
    "unauthorized",
  );
  const next = pagination.resolveButton(nextCustomId, validContext());
  assert.equal(next.status, "ok");
  assert.equal(next.pageNumber, 2);
  assert.match(next.payload.content, /Setting\.3/);
  assert.match(next.payload.content, /Page 2\/3, showing results 3-4 of 5/);
  assert.equal(next.payload.components[0].components[0].disabled, false);
  assert.deepEqual(
    next.payload.components[1].components[0].options.map((option) => option.value),
    ["2", "3"],
  );
});

test("expanded-context selections are owner-bound and limited to the visible page", () => {
  const pagination = createResultPagination(
    { paginationTtlMs: 10_000 },
    { createSessionId: () => "contextSession01", now: () => 1_000 },
  );
  const session = makeSession(pagination);
  const customId = session.payload.components[1].components[0].custom_id;

  assert.equal(
    pagination.resolveContextSelection(customId, "0", validContext({ userId: "other" })).status,
    "unauthorized",
  );
  assert.equal(
    pagination.resolveContextSelection(customId, "2", validContext()).status,
    "invalid-selection",
  );
  assert.equal(
    pagination.resolveContextSelection(customId, "../../etc/passwd", validContext()).status,
    "invalid-selection",
  );

  const selected = pagination.resolveContextSelection(customId, "1", validContext());
  assert.equal(selected.status, "ok");
  assert.equal(selected.resultNumber, 2);
  assert.equal(selected.result.yamlPath, "Setting.2");

  const nextCustomId = session.payload.components[0].components[2].custom_id;
  pagination.resolveButton(nextCustomId, validContext());
  assert.equal(
    pagination.resolveContextSelection(customId, "0", validContext()).status,
    "invalid-selection",
  );
  assert.equal(
    pagination.resolveContextSelection(customId, "2", validContext()).status,
    "ok",
  );
});

test("a single result can expose context without adding pagination buttons", () => {
  const pagination = createResultPagination(
    { paginationTtlMs: 10_000 },
    { createSessionId: () => "singleContext01", now: () => 1_000 },
  );
  const session = makeSession(pagination, {
    results: makeResults(1),
    totalMentions: 1,
    pageSize: 3,
  });

  assert.equal(session.payload.components.length, 1);
  assert.equal(session.payload.components[0].components[0].type, 3);
  assert.equal(session.payload.components[0].components[0].options.length, 1);
  assert.doesNotMatch(session.payload.content, /Page 1\/1/);
});

test("correction buttons resolve only their own stored options and expire like result pages", () => {
  let now = 0;
  const pagination = createResultPagination(
    { paginationTtlMs: 1000 },
    { now: () => now, createSessionId: () => "suggestionSession01" },
  );
  const search = { profileName: "config", file: "Chat.yml", mode: "whole", limit: 2, related: true };
  const [row] = pagination.createSuggestionRows({
    ownerId: "owner-user", guildId: "guild-one", channelId: "channel-one", pluginId: "cmi", cacheGeneration: 7,
    search, suggestions: ["Teleport", "TeleportDelay"],
  });
  assert.deepEqual(row.components.map((button) => button.label), ["Teleport", "TeleportDelay"]);
  const button = { isButton: () => true, customId: row.components[1].custom_id };
  assert.doesNotMatch(button.customId, /Teleport|Chat|owner-user|cmi/i);
  assert.equal(pagination.isSearchAction(button), true);
  const resolve = (overrides) => pagination.resolveSearchAction(button, validContext(overrides));
  assert.equal(resolve({ userId: "other" }).status, "unauthorized");
  assert.equal(resolve({ hasAccess: false }).status, "unauthorized");
  assert.equal(resolve({ channelId: "other" }).status, "invalid-context");
  assert.equal(resolve({ guildId: "other" }).status, "invalid-context");
  assert.equal(resolve({ pluginId: "jobs" }).status, "invalid-context");
  assert.deepEqual(resolve().search, { ...search, keyword: "TeleportDelay" });
  const missing = { ...button, customId: button.customId.replace(/:1$/, ":2") };
  assert.equal(pagination.resolveSearchAction(missing, validContext()).status, "invalid-selection");
  const id = button.customId.split(":")[1];
  assert.notEqual(pagination.resolveButton(`lookup-page:${id}:next`, validContext()).status, "ok");
  now += 1000;
  assert.equal(resolve().status, "expired");
});

test("refinement keeps its original expiry and context across pages and an open form", () => {
  let now = 0;
  const pagination = createResultPagination({ paginationTtlMs: 1000 }, { now: () => now });
  const search = { profileName: "config", keyword: "Setting", file: "config.yml", mode: "exact", limit: 2, related: false };
  const { payload } = makeSession(pagination, { search, options: { filters: "Current filters" } });
  const [navigation] = payload.components;
  const next = pagination.resolveButton(navigation.components[2].custom_id, validContext());
  assert.match(next.payload.content, /Current filters/);
  const button = next.payload.components[0].components.find((item) => item.label === "Refine search");
  const open = { isButton: () => true, customId: button.custom_id };
  now = 999;
  const form = pagination.resolveSearchAction(open, validContext());
  assert.deepEqual(form.search, search);
  const submission = { isModalSubmit: () => true, customId: form.formId };
  assert.equal(pagination.resolveSearchAction(submission, validContext({ pluginId: "jobs" })).status, "invalid-context");
  now = 1000;
  assert.equal(pagination.resolveSearchAction(submission, validContext()).status, "expired");
  assert.equal(pagination.resolveSearchAction(open, validContext()).status, "expired");
});

test("a full set of retry choices leaves room for a separate refinement button", () => {
  const pagination = createResultPagination();
  const search = { profileName: "config", keyword: "slwo", file: "Chat.yml", mode: "exact", limit: 2, related: false };
  const rows = pagination.createSuggestionRows({
    ownerId: "owner-user", guildId: "guild-one", channelId: "channel-one", pluginId: "cmi", cacheGeneration: 7,
    search, suggestions: ["Slow", "SlowMode", "SlowChat"],
    alternatives: [
      { label: "Search all config files", search: { ...search, file: "" } },
      { label: "Try broad search", search: { ...search, mode: "broad" } },
    ],
  });
  assert.deepEqual(rows.map((row) => row.components.length), [5, 1]);
  const button = rows[1].components[0];
  assert.equal(button.label, "Refine search");
  assert.deepEqual(pagination.resolveSearchAction({
    isButton: () => true, customId: button.custom_id,
  }, validContext()).search, search);
});

test("related menus expose only current-page references, bounded to 25 unique choices", () => {
  const pagination = createResultPagination({}, { createSessionId: () => "relatedSession01" });
  const results = makeResults(5);
  for (const [index, result] of results.entries()) {
    result.related = Array.from({ length: 6 }, (_, number) => ({
      profileName: "permission", relativePath: "CMIPlugin/data/permissions.log",
      yamlPath: `p${index}${number}`, lineNumber: 1 + index * 6 + number,
    }));
  }
  const { payload } = makeSession(pagination, { results, pageSize: 5, profileName: "config" });
  const menu = payload.components.at(-1).components[0];
  assert.equal(menu.options.length, 24);
  assert.doesNotMatch(JSON.stringify(menu), /CMIPlugin|permissions\.log|owner-user|private query/);
  const select = (values) => pagination.resolveSearchAction({
    isStringSelectMenu: () => true, customId: menu.custom_id, values,
  }, validContext());
  const choice = menu.options[0].value;
  assert.equal(select([choice]).reference.yamlPath, "p00");
  assert.equal(select([choice, choice]).status, "invalid-selection");
  assert.equal(select(["../../secret"]).status, "invalid-selection");
  const next = pagination.resolveButton(payload.components[0].components[2].custom_id, validContext());
  assert.equal(next.payload.components.at(-1).components[0].options.length, 6);
  assert.equal(select([choice]).status, "invalid-selection");
  assert.equal(select([next.payload.components.at(-1).components[0].options[0].value]).reference.yamlPath, "p40");
});

test("related menu labels distinguish long paths and repeated keys in different files", () => {
  const pagination = createResultPagination();
  const [result] = makeResults(1);
  const prefix = "Long.Path.".repeat(15);
  const target = { profileName: "config", relativePath: "CMIPlugin/Chat.yml", yamlPath: prefix + "Color", lineNumber: 8 };
  result.related = [
    target,
    { ...target },
    { ...target, relativePath: "CMIPlugin/Messages.yml" },
    { ...target, yamlPath: prefix + "Shadow" },
  ];
  const { payload } = makeSession(pagination, { results: [result] });
  const menu = payload.components.at(-1).components[0];
  assert.equal(menu.options.length, 3);
  assert.ok(menu.options.every(({ label }) => label.length <= 100 && label.includes("…")));
  assert.match(menu.options[0].label, /Color$/);
  assert.match(menu.options[0].description, /Chat\.yml/);
  assert.match(menu.options[1].description, /Messages\.yml/);
  assert.match(menu.options[2].label, /Shadow$/);
  const selection = pagination.resolveSearchAction({
    isStringSelectMenu: () => true, customId: menu.custom_id, values: [menu.options[1].value],
  }, validContext());
  assert.equal(selection.reference.relativePath, "CMIPlugin/Messages.yml");
  assert.equal(selection.reference.yamlPath, target.yamlPath);
});

test("pagination invalidates changed contexts, cache generations, and expired sessions", () => {
  let now = 1_000;
  let sequence = 0;
  const pagination = createResultPagination(
    { paginationTtlMs: 1_000, paginationMaxSessions: 2 },
    {
      now: () => now,
      createSessionId: () => `sessionKey${++sequence}`,
    },
  );

  const first = makeSession(pagination);
  const firstNext = first.payload.components[0].components[2].custom_id;
  assert.equal(
    pagination.resolveButton(firstNext, validContext({ channelId: "another-channel" })).status,
    "invalid-context",
  );
  assert.equal(
    pagination.resolveButton(firstNext, validContext({ cacheGeneration: 8 })).status,
    "stale",
  );
  assert.equal(pagination.resolveButton(firstNext, validContext()).status, "expired");

  const second = makeSession(pagination);
  const secondNext = second.payload.components[0].components[2].custom_id;
  now = 2_000;
  assert.equal(pagination.resolveButton(secondNext, validContext()).status, "expired");
  assert.equal(pagination.getSessionCount(), 0);
});

test("pagination bounds retained results and in-memory session count", () => {
  let sequence = 0;
  const pagination = createResultPagination(
    { paginationMaxResults: 3, paginationMaxSessions: 2 },
    { createSessionId: () => `boundedKey${++sequence}`, now: () => 1_000 },
  );

  const first = makeSession(pagination);
  makeSession(pagination);
  makeSession(pagination);

  assert.equal(pagination.getSessionCount(), 2);
  const firstNext = first.payload.components[0].components[2].custom_id;
  assert.equal(pagination.resolveButton(firstNext, validContext()).status, "expired");
});

test("linked material pages expose every retained result once within Discord's message limit", () => {
  const pagination = createResultPagination();
  const results = makeResults(25).map((entry, index) => ({
    ...entry,
    yamlPath: `STONE_${index}`,
    sourceUrl: `https://github.com/example/project/blob/${"a".repeat(40)}/ExamplePlugin/data/materials.log#L${index + 1}`,
  }));
  const session = makeSession(pagination, {
    keyword: "stone", pageSize: 25, results, totalMentions: results.length, options: { layout: "materialList" },
  });
  const seen = [];
  let { payload } = session;
  let previous;
  for (let page = 0; page < results.length; page += 1) {
    assert.ok(payload.content.length <= 2_000);
    assert.doesNotMatch(payload.content, /Trimmed/);
    const matches = [...payload.content.matchAll(/STONE_\d+/g)];
    assert.ok(matches.length);
    seen.push(...matches.map(([material]) => material));
    const controls = payload.components[0].components;
    if (controls[2].disabled) {
      previous = controls[0].custom_id;
      break;
    }
    payload = pagination.resolveButton(controls[2].custom_id, validContext()).payload;
  }
  assert.deepEqual(seen, results.map((entry) => entry.yamlPath));
  assert.equal(pagination.resolveButton(previous, validContext()).status, "ok");
});

test("variable page boundaries also bound context selections and never retain inert sessions", () => {
  const pagination = createResultPagination();
  const plain = makeSession(pagination, { results: [{ yamlPath: "STONE" }], options: { layout: "materialList" } });
  assert.equal(plain.sessionId, null);
  assert.equal(pagination.getSessionCount(), 0);
  const results = makeResults(5);
  for (const entry of results) entry.snippet = "a".repeat(850);
  const { payload } = makeSession(pagination, { results, totalMentions: 5, pageSize: 5 });
  const menu = payload.components[1].components[0];
  const nextIndex = String(menu.options.length);
  assert.ok(menu.options.length < 5);
  assert.equal(pagination.resolveContextSelection(menu.custom_id, nextIndex, validContext()).status, "invalid-selection");
  const next = pagination.resolveButton(payload.components[0].components[2].custom_id, validContext());
  assert.equal(next.payload.components[1].components[0].options[0].value, nextIndex);
  assert.equal(pagination.resolveContextSelection(menu.custom_id, nextIndex, validContext()).status, "ok");
});
