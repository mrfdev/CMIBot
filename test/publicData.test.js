import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkPublicData, isPrivatePath } from "../scripts/check-public-data.mjs";
import { PLUGIN_DEFINITIONS } from "../scripts/plugin-definitions.mjs";
import { isGeneratedSource } from "../src/snapshotPolicy.js";

test("the snapshot and publication filters cover private paths without hiding curated indexes", () => {
  for (const name of [
    "CMI/sellLogs/2025_01.yml", "CMIPlugin/CMI/MoneyLog/one.txt", "CMI/DatabaseBackups/",
    "JobsPlugin/playerdata/u.json", "backup/settings.yml", "logs/test.jsonl", ".deploy/current/bot",
    "servers/testing/plugin.yml", ".env.production", ".env", "sub/.env.example",
    ".cmibot-remote.json", "player.sqlite3-shm", "player.db-wal", "private.PEM",
    "plugins/private.JAR", "plugins/usercache.json", "security.key",
    ".env-backup", ".DS_Store", "data.db.old", "users.sqlite3.bak", "bot.jsonl",
    "console.log.2", "latest.log", "JobsPlugin/data/player.log", "CMIPlugin/CMI/debug.log",
  ]) assert.equal(isPrivatePath(name), true, name);
  for (const name of [
    ".env.example", ".cmibot-remote.example.json", "scripts/logs", "CMI/Settings/BackUps.yml",
    "JobsPlugin/data/commands.log", "JobsPlugin/data/faq/how-to.md", "CMIPlugin/CMI/Settings/BackUps.yml",
    "CMIPlugin/data/generated-commands.log", "CMIPlugin/data/generated-permissions.log",
  ]) assert.equal(isPrivatePath(name), false, name);
});

test("refresh and publication reject runtime state, unused samples and unreviewed output by path", () => {
  for (const name of [
    "CMIPlugin/CMI/Saves/SkinsCache.yml", "CMILib/skinsCache.yml", "CMILib/Saves/worldNames.yml",
    "CMI/Saves/Warps.yml", "ResidencePlugin/Save/rent.yml", "JobsPlugin/Signs.yml",
    "CMIPlugin/CMI/Saves/Worth.yml", "CMIPlugin/CMI/CustomAlias/staff.yml", "CMIPlugin/CMI/CustomText/rules.txt",
    "CMIPlugin/CMI/Kits/Kits.yml", "CMIPlugin/CMI/Dialogs/Example.yml", "ResidencePlugin/ShopVotes.yml",
    "JobsPlugin/activeBoosts.yml", "JobsPlugin/blockOwnerShips.yml", "TryMePlugin/Signs.yml",
    "CMILibPlugin/CMILib/players.json", "JobsPlugin/newState.yml", "CMIPlugin/CMI/Settings/skinsCACHE.YAML",
    "some\\SaVeS\\example.yml", "customalias/staff.yml", "CMIPlugin/CMI/Translations/Save/Locale_EN.yml",
  ]) {
    assert.equal(isGeneratedSource(name), false, name);
    assert.equal(isPrivatePath(name), true, name);
  }
  for (const plugin of PLUGIN_DEFINITIONS) {
    for (const file of plugin.requiredGeneratedFiles) {
      const name = path.posix.join(plugin.targetDirectory, file);
      assert.equal(isGeneratedSource(name), true, name);
      assert.equal(isPrivatePath(name), false, name);
    }
  }
  assert.equal(isGeneratedSource("CMIPlugin/data/generated-commands.log"), false);
  assert.equal(isGeneratedSource("JobsPlugin/jobs/_EXAMPLE.yml"), true);
  assert.equal(isGeneratedSource("CMILibPlugin/CMILib/Translations/Items/items_ES.yml"), true);
});

test("public checks inspect staged content, even after private values disappear from disk", async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-public-"));
  t.after(() => fs.rm(cwd, { force: true, recursive: true }));
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  git("init", "--quiet");
  const directory = path.join(cwd, "CMIPlugin", "CMI");
  const file = path.join(directory, "config.yml");
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(file, "example: true");
  git("add", "-f", ".");
  assert.equal(checkPublicData(cwd), 1);
  for (const value of ["00000000-0000-0000-0000-000000000000", "/home/example/data", "https://discord.com/api/webhooks/example"]) {
    await fs.writeFile(file, value);
    git("add", "-f", ".");
    await fs.writeFile(file, "example: true");
    assert.throws(() => checkPublicData(cwd), (error) => /plugin data/.test(error.message) && !error.message.includes(value));
  }
  await fs.writeFile(path.join(directory, "SkinsCache.yml"), "");
  git("add", "-f", ".");
  await fs.unlink(path.join(directory, "SkinsCache.yml"));
  assert.throws(() => checkPublicData(cwd), /private path/);
  await fs.writeFile(path.join(cwd, ".env.local"), "private");
  git("add", "-f", ".");
  assert.throws(() => checkPublicData(cwd), /private path/);
});
