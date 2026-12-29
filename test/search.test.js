import assert from "node:assert/strict";
import test from "node:test";
import { extractEntriesFromDelimitedText, extractEntriesFromTokenListText } from "../src/logIndex.js";
import {
  lexicalSearchWithStats,
  orderMatchesForDisplay,
  suggestSearchQueries,
} from "../src/search.js";
import { extractEntriesFromText } from "../src/yamlIndex.js";

test("exact command names outrank mentions before limiting and after display grouping", () => {
  const entries = extractEntriesFromDelimitedText(
    [
      "/cmi balance - Money money money money money",
      "/cmi baltop - Money list",
      "/cmi money [pay/give/take/set] [player] - Manage balances",
    ].join("\n"),
    "CMIPlugin/data/commands.log",
  );
  const limited = lexicalSearchWithStats("Money", entries, { limit: 1 });
  assert.equal(limited.totalMatches, 3);
  assert.equal(limited.matches[0].entry, entries[2]);
  const { matches } = lexicalSearchWithStats("money", entries);
  assert.deepEqual(orderMatchesForDisplay(matches).map(({ entry }) => entry), [entries[2], entries[0], entries[1]]);
});

test("short command names stay part of a full command query and take priority over aliases", () => {
  const entries = extractEntriesFromDelimitedText(
    ["/Jobs info", "/Jobs gmode", "/Jobs gm (player)", "/Jobs teleport", "/Jobs tpa", "/Jobs tp [player]"].join("\n"),
    "JobsPlugin/data/commands.log",
  );
  const gm = lexicalSearchWithStats("/jobs gm", entries);
  assert.equal(gm.totalMatches, 2);
  assert.equal(orderMatchesForDisplay(gm.matches)[0].entry, entries[2]);
  const tp = lexicalSearchWithStats("tp", entries, { synonyms: { tp: ["teleport"] } });
  assert.equal(orderMatchesForDisplay(tp.matches)[0].entry, entries[5]);
  assert.equal(tp.totalMatches, 3);
});

test("a literal command with punctuation precedes its root command", () => {
  const entries = extractEntriesFromTokenListText("/res\n/res ? [page]", "commands.log");
  for (const [query, expected] of [["/res", entries[0]], ["/res ?", entries[1]]]) {
    const result = lexicalSearchWithStats(query, entries, { synonyms: { res: ["residence"] } });
    assert.equal(orderMatchesForDisplay(result.matches)[0].entry, expected);
  }
});

test("the matching permission node or material comes before variants in the same file", () => {
  for (const [query, keys, total] of [
    ["cmi.command.gm", ["cmi.command.gm.others", "cmi.command.gm", "cmi.command.fly"], 2],
    ["delivery.limit.1", ["delivery.limit.$1", "delivery.limit.1", "delivery.limit.10"], 3],
    ["stone", ["COBBLESTONE", "STONE", "STONE_BRICKS"], 3],
    ["shulker box", ["BLACK_SHULKER_BOX", "SHULKER_BOX"], 2],
  ]) {
    const entries = extractEntriesFromTokenListText(keys.join("\n"), "index.log");
    const result = lexicalSearchWithStats(query, entries);
    assert.equal(result.matches[0].entry, entries[1]);
    assert.equal(orderMatchesForDisplay(result.matches)[0].entry, entries[1]);
    assert.equal(result.totalMatches, total);
  }
});

test("a command name in a permission search finds its base node before mentions and narrower nodes", () => {
  const entries = extractEntriesFromDelimitedText(
    [
      "cmi.command.balance - Check money",
      "cmi.kit.bypass.money",
      "cmi.command.money.others",
      "cmi.command.money - Manage balances",
    ].join("\n"),
    "CMIPlugin/data/permissions.log",
  );
  const result = lexicalSearchWithStats("Money", entries);
  assert.equal(result.totalMatches, 4);
  assert.equal(orderMatchesForDisplay(result.matches)[0].entry, entries[3]);
});

test("log source paths do not count as material matches", () => {
  const entries = extractEntriesFromTokenListText(
    ["STICK", "STONE_BRICKS", "OAK_LOG", "STRIPPED_OAK_LOG"].join("\n"),
    "CMIPlugin/data/materials.log",
  );

  const result = lexicalSearchWithStats("log", entries, { limit: 25 });

  assert.equal(entries[0].searchText.includes("materials.log"), false);
  assert.equal(result.totalMatches, 2);
  assert.deepEqual(result.matches.map((item) => item.entry.key), ["OAK_LOG", "STRIPPED_OAK_LOG"]);
});

test("exact prefers a phrase then tries all its terms while broad also returns partial matches", () => {
  const entries = extractEntriesFromText("First: global support chat\nSecond: global news", "config.yml");
  const keys = (mode) => lexicalSearchWithStats("global chat", entries, { mode }).matches.map(({ entry }) => entry.key);
  assert.deepEqual(keys("exact"), ["First"]);
  assert.deepEqual(keys("broad").sort(), ["First", "Second"]);
  entries.push(...extractEntriesFromText("Third: global chat", "other.yml"));
  assert.deepEqual(keys("exact"), ["Third"]);
});

test("YAML source filenames do not count as configuration matches", () => {
  const entries = extractEntriesFromText(
    ["UsePaperType: true", "Enabled: false"].join("\n"),
    "CMIPlugin/CMI/Settings/Chat.yml",
  );

  const result = lexicalSearchWithStats("chat", entries, { limit: 25 });

  assert.equal(entries[0].searchText.includes("chat.yml"), false);
  assert.equal(result.totalMatches, 0);
  assert.deepEqual(result.matches, []);
});

test("real YAML key paths remain searchable", () => {
  const entries = extractEntriesFromText(["Chat:", "  UsePaperType: true"].join("\n"), "config.yml");

  const result = lexicalSearchWithStats("chat", entries, { limit: 25 });

  assert.equal(result.totalMatches, 2);
  assert.deepEqual(result.matches.map((item) => item.entry.yamlPath), ["Chat", "Chat.UsePaperType"]);
});

test("match totals and files are calculated before the candidate limit", () => {
  const firstFileEntries = extractEntriesFromTokenListText(
    Array.from({ length: 20 }, (_, index) => `OAK_LOG_${index + 1}`).join("\n"),
    "CMIPlugin/data/materials.log",
  );
  const secondFileEntries = extractEntriesFromTokenListText(
    Array.from({ length: 10 }, (_, index) => `BIRCH_LOG_${index + 1}`).join("\n"),
    "CMIPlugin/data/extra-materials.log",
  );

  const result = lexicalSearchWithStats("log", [...firstFileEntries, ...secondFileEntries], { limit: 5 });

  assert.equal(result.matches.length, 5);
  assert.equal(result.totalMatches, 30);
  assert.deepEqual(
    [...result.matchedFiles].sort(),
    ["CMIPlugin/data/materials.log", "CMIPlugin/data/extra-materials.log"].sort(),
  );
});

test("configured aliases add synonym matches without replacing direct matches", () => {
  const entries = extractEntriesFromTokenListText(
    ["HTTP_LINK", "TP", "TELEPORT", "TELEPORT_REQUEST"].join("\n"),
    "CMIPlugin/data/commands.log",
  );

  const result = lexicalSearchWithStats("tp", entries, {
    limit: 3,
    synonyms: {
      tp: ["teleport"],
    },
  });

  assert.equal(result.synonymApplied, true);
  assert.equal(result.queryVariantCount, 2);
  assert.equal(result.totalMatches, 3);
  assert.deepEqual(result.matches.map((item) => item.entry.key), ["TP", "TELEPORT", "TELEPORT_REQUEST"]);
});

test("aliases remain opt-in for each plugin search scope", () => {
  const entries = extractEntriesFromText(["Teleport:", "  Enabled: true"].join("\n"), "config.yml");

  const withoutPluginAliases = lexicalSearchWithStats("tp", entries, { limit: 25 });
  const withPluginAliases = lexicalSearchWithStats("tp", entries, {
    limit: 25,
    synonyms: {
      tp: ["teleport"],
    },
  });

  assert.equal(withoutPluginAliases.totalMatches, 0);
  assert.equal(withoutPluginAliases.synonymApplied, false);
  assert.ok(withPluginAliases.totalMatches > 0);
  assert.equal(withPluginAliases.matches[0].entry.yamlPath, "Teleport");
});

test("display grouping preserves synonym relevance tiers", () => {
  const entries = extractEntriesFromTokenListText(
    ["TELEPORT", "TP"].join("\n"),
    "CMIPlugin/data/commands.log",
  );
  const result = lexicalSearchWithStats("tp", entries, {
    limit: 25,
    synonyms: {
      tp: ["teleport"],
    },
  });

  const ordered = orderMatchesForDisplay(result.matches);

  assert.deepEqual(ordered.map((item) => item.entry.key), ["TP", "TELEPORT"]);
});

test("empty-search suggestions correct conservative key typos and transpositions", () => {
  const entries = extractEntriesFromText(
    ["TeleportRequest:", "  Enabled: true", "Economy:", "  Enabled: false"].join("\n"),
    "config.yml",
  );

  assert.deepEqual(suggestSearchQueries("teleprot", entries), ["Teleport"]);
  assert.equal(suggestSearchQueries("teleprot request", entries)[0], "TeleportRequest");
  assert.deepEqual(suggestSearchQueries("completely unrelated", entries), []);
});

test("a missing placeholder suggests complete tokens instead of returning shared word fragments", () => {
  const entries = extractEntriesFromTokenListText(
    ["%cmi_user_balance%", "%cmi_user_jailname%", "%cmi_user_shortbalance%", "balance", "users"].join("\n"),
    "placeholders.log",
  );
  const query = "%cmi_user_balnace%";
  for (const mode of ["exact", "whole", "broad"]) {
    const result = lexicalSearchWithStats(query, entries, { mode });
    assert.equal(result.totalMatches, 0);
    assert.deepEqual(result.matchedFiles, []);
  }
  assert.deepEqual(suggestSearchQueries(query, entries), ["%cmi_user_balance%"]);
  assert.deepEqual(suggestSearchQueries("%cmi_userbalance%", entries), ["%cmi_user_balance%"]);
});

test("literal tokens in YAML remain searchable when there is no matching token key", () => {
  const entries = extractEntriesFromText("Message: '%cmi_user_balance% {amount} [playername]'", "messages.yml");
  for (const token of ["%CMI_USER_BALANCE%", "{amount}", "[playername]"]) {
    assert.equal(lexicalSearchWithStats(token, entries).matches[0].entry, entries[0]);
    const [definition] = extractEntriesFromTokenListText(token, "tokens.log");
    const result = lexicalSearchWithStats(token, [...entries, definition]);
    assert.deepEqual(result.matches.map(({ entry }) => entry), [definition]);
  }
});

test("a similar spelling alone cannot suppress a correction or replace a legitimate partial match", () => {
  const entries = extractEntriesFromText("Teleport: true\nTeleportUp: false", "config.yml");
  for (const mode of ["exact", "broad"]) {
    assert.equal(lexicalSearchWithStats("teleporrt", entries, { mode }).totalMatches, 0);
    assert.equal(lexicalSearchWithStats("telepor", entries, { mode }).totalMatches, 2);
  }
  assert.equal(suggestSearchQueries("teleporrt", entries)[0], "Teleport");
});

test("suggestions stay inside the supplied scope and ignore paths and values", () => {
  const scopedEntries = extractEntriesFromText(
    ["SafeSetting: supersecretvalue", "Teleport: true"].join("\n"),
    "../etc/passwd",
  );
  const otherFileEntries = extractEntriesFromText("Residence: true", "other.yml");

  assert.deepEqual(suggestSearchQueries("residnce", scopedEntries), []);
  assert.deepEqual(suggestSearchQueries("passwrd", scopedEntries), []);
  assert.deepEqual(suggestSearchQueries("supersecrtvalue", scopedEntries), []);
  assert.deepEqual(suggestSearchQueries("residnce", otherFileEntries), ["Residence"]);
});
