import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { watchDailyServerLogs } from "../scripts/daily-server-alerts.mjs";

const warning = "> \r  \r[08:17:42 WARN]: [Jobs] Vault is required by this plugin for economy support!\n";
const clean = "[08:17:43 INFO]: Loaded 3 warning categories into memory\n";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-warnings-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const refresh = path.join(root, "refresh-last.log");
  const smoke = path.join(root, "smoke-java27-last.log");
  async function run(first, second, options = {}) {
    const report = await watchDailyServerLogs(root);
    if (first !== undefined) await fs.writeFile(refresh, first);
    if (second !== undefined) await fs.writeFile(smoke, second);
    const notices = [];
    await report({ complete: true, ...options }, (message) => notices.push(message));
    return notices;
  }
  return { root, run, refresh, smoke };
}

test("daily warnings appear once across both boots and runs, and rearm after a healthy run", async (t) => {
  const { run } = await fixture(t);
  const notices = await run(clean + warning + warning, warning);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /NOTIFY.*Jobs.*warning.*Vault.*export line 2/i);
  assert.equal(notices[0].match(/Jobs/g).length, 1);
  assert.deepEqual(await run(clean, warning.replace("08:17:42", "11:24:09")), []);
  assert.deepEqual(await run(clean, clean), []);
  assert.equal((await run(warning, clean)).length, 1);
});

test("failed refreshes report fresh errors, ignore stale logs and cannot clear previous issues", async (t) => {
  const { run, smoke } = await fixture(t);
  const failed = { complete: false };
  await fs.writeFile(smoke, "[09:12:34 ERROR]: [CMI] Old startup failure\n");
  assert.deepEqual(await run(undefined, undefined, failed), []);
  const [first] = await run(warning, undefined, failed);
  assert.match(first, /Jobs warning/);
  assert.doesNotMatch(first, /CMI/);
  const error = warning.replace("WARN", "ERROR");
  const [second] = await run(clean, error, failed);
  assert.match(second, /Jobs error.*verification line 1/);
  assert.deepEqual(await run(clean, undefined, failed), []);
  assert.deepEqual(await run(warning, error, failed), []);
  assert.deepEqual(await run(clean, clean), []);
  assert.match((await run(error, undefined, failed))[0], /Jobs error/);
});

test("one safe notice covers JVM, exporter and plugin diagnostics without persisting private data", async (t) => {
  const { root, run } = await fixture(t);
  const privateData = "https://private.invalid/a /private/folder/jar @everyone token=example 123456789012345678";
  const exportWarning = "[08:29:55 INFO]: [LookupRuntimeExporter] LOOKUP_EXPORT_COMPLETE entries=1504 warnings=2\n";
  const jvm = "> WARNING: Using incubator modules: jdk.incubator.vector\n";
  const secret = "[08:29:55 SEVERE]: [CMI] connection timed out after 3159ms " + privateData + "\n";
  const unknown = "[11:03:11 WARN]: [private-label] Failed to load config " + privateData + "\n";
  const notices = await run(jvm + clean + exportWarning, secret + unknown);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /CMI error.*timed out.*verification line 1/);
  assert.match(notices[0], /JVM warning.*incubator/);
  assert.match(notices[0], /LookupRuntimeExporter warning/);
  assert.match(notices[0], /Paper warning.*config/);
  const file = path.join(root, ".daily-server-issues.json");
  const saved = await fs.readFile(file, "utf8");
  assert.doesNotMatch(notices[0] + saved, /private|token|@everyone|123456789|jdk\.incubator/);
  assert.equal(JSON.parse(saved).active.length, 4);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await run(jvm + exportWarning.replace("1504", "1516"),
    secret.replace("3159ms", "5200ms") + unknown), []);
  const [next] = await run(jvm + exportWarning, secret + unknown + warning);
  assert.match(next, /Jobs warning/);
  assert.doesNotMatch(next, /CMI|JVM|LookupRuntimeExporter|Paper warning/);
});

test("only verified first-boot compatibility warnings stay quiet", async (t) => {
  const { run } = await fixture(t);
  const probes = { plan: { probeMacNameTable: true, luckPermsNeedsMutation: true } };
  const mac = "[09:12:34 WARN]: [oshi.software.os.mac.MacOperatingSystem] Unable to parse version 27.2 to a codename.\n";
  const mapped = "[smoke] Added missing OSHI mapping for macOS 27 Golden Gate.\n";
  const lp = "> WARNING: Final field flags in class example.Api has been mutated reflectively by class me.lucko.luckperms.bukkit.Test in unnamed module @23ab3c (file:/tmp/example.jar)\n" +
    "WARNING: Use --enable-final-field-mutation=ALL-UNNAMED to avoid a warning\n" +
    "WARNING: Mutating final fields will be blocked in a future release unless final field mutation is enabled\n";
  assert.deepEqual(await run(mac + lp, mapped + clean, probes), []);
  const [unrelated] = await run(mac + lp + warning, mapped + clean, probes);
  assert.match(unrelated, /Jobs warning/);
  assert.doesNotMatch(unrelated, /macOS|final-field/);
  const [failure] = await run(mac + lp, undefined, { ...probes, complete: false });
  assert.match(failure, /macOS/);
  assert.match(failure, /LuckPerms.*final-field/);
  assert.deepEqual(await run(clean, clean), []);
  const [unexpected] = await run(mac + lp, clean);
  assert.match(unexpected, /macOS/);
  assert.match(unexpected, /final-field/);
  assert.deepEqual(await run(clean, clean), []);
  const [persistent] = await run(mac + lp, mapped + mac + lp, probes);
  assert.match(persistent, /macOS.*verification/);
  assert.match(persistent, /final-field.*verification/);
});

test("a burst is bounded, prioritizes errors and remembers even the issues outside the preview", async (t) => {
  const { run } = await fixture(t);
  const burst = Array.from({ length: 60 }, (_, i) => "[10:23:00 WARN]: [CMI] Invalid value for setting " + i + "\n").join("");
  const fatal = "[10:23:01 FATAL]: [LuckPerms] Failed to load database\n";
  const notices = await run(burst, fatal, { complete: false });
  assert.equal(notices.length, 1);
  assert.match(notices[0], /LuckPerms error.*CMI warning.*more/);
  assert.ok(notices[0].length < 600);
  assert.deepEqual(await run(burst, fatal, { complete: false }), []);
});

test("a damaged receipt is replaced and never suppresses a new issue", async (t) => {
  const { root, run } = await fixture(t);
  await fs.writeFile(path.join(root, ".daily-server-issues.json"), "{\"unfinished");
  const notices = await run(warning, clean);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /Jobs warning/);
  assert.match(notices[0], /history/);
  assert.deepEqual(await run(warning, clean), []);
});

test("different metadata extraction problems alert even when the exporter warning total stays the same", async (t) => {
  const { run } = await fixture(t);
  const log = "[08:29:55 INFO]: [LookupRuntimeExporter] LOOKUP_EXPORT_COMPLETE entries=1504 warnings=1\n";
  const result = (kind) => ({ indexResults: [{ label: "CMI", warnings: [kind + " extraction failed: private reason"] }] });
  const [first] = await run(log, log, result("command"));
  assert.match(first, /CMI warning.*command extraction/);
  assert.doesNotMatch(first, /private|LookupRuntimeExporter/);
  assert.deepEqual(await run(log, log, result("command")), []);
  assert.match((await run(log, log, result("permission")))[0], /CMI warning.*permission extraction/);
});

test("a failed handoff does not mark new issues as delivered", async (t) => {
  const { root, run, refresh, smoke } = await fixture(t);
  const report = await watchDailyServerLogs(root);
  await fs.writeFile(refresh, warning);
  await fs.writeFile(smoke, clean);
  await assert.rejects(report({ complete: true }, async () => { throw new Error("offline"); }), /offline/);
  assert.match((await run(warning, clean))[0], /Jobs warning/);
});

test("the macOS probe never hides an unexpected warning after startup or without a verified mapping", async (t) => {
  const { run } = await fixture(t);
  const mac = "[09:12:34 WARN]: [oshi.software.os.mac.MacOperatingSystem] Unable to parse version 27.2 to a codename.\n";
  const mapped = "[smoke] Added missing OSHI mapping for macOS 27 Golden Gate.\n";
  const probes = { plan: { probeMacNameTable: true } };
  assert.match((await run(mac, clean, probes))[0], /macOS/);
  assert.deepEqual(await run(clean, clean), []);
  assert.match((await run(mac + "Done (1.23s)!\n" + mac, mapped, probes))[0], /macOS.*export line 3/);
});

test("incomplete logs cannot clear prior warnings and are reported once on otherwise successful runs", async (t) => {
  const { run } = await fixture(t);
  await run(warning, clean);
  assert.match((await run(clean, undefined))[0], /missing fresh/);
  assert.deepEqual(await run(clean, undefined), []);
  assert.deepEqual(await run(warning, clean), []);
});

test("a multiline Jobs error shows its useful cause and leaves room for other plugins", async (t) => {
  const { run } = await fixture(t);
  const block = ["===== Jobs =====", "Vault is required by this plugin!", "Please install it",
    "Find the latest version here", "https://private.invalid", "=========="];
  const jobs = block.map((text) => "[08:14:00 ERROR]: [Jobs] " + text + "\n").join("");
  const cmi = "[08:14:01 WARN]: [CMI] Invalid config\n";
  const [notice] = await run(jobs + cmi, undefined, { complete: false });
  assert.match(notice, /Jobs error.*Vault provider missing.*export line 2.*CMI warning/);
  assert.equal(notice.match(/Jobs/g).length, 1);
});

test("JVM process identifiers, temporary loader files and elapsed times stay quiet across days", async (t) => {
  const { run } = await fixture(t);
  const jvm = (id, temp) => "WARNING: Final field name in class a.Command has been mutated reflectively by class " +
    "me.lucko.luckperms.bukkit.Test in unnamed module @" + id + " (file:/tmp/cmibot-paper-" + temp +
    "/luckperms-jarinjar" + id + ".jar.tmp)\n";
  const lag = "[10:12:34 WARN]: Can't keep up! Is the server overloaded? Running 2175ms or 43 ticks behind\n";
  const [notice] = await run(jvm("100987654", "Ab1234"), lag);
  assert.match(notice, /LuckPerms warning/);
  assert.match(notice, /server lag/);
  assert.deepEqual(await run(jvm("765438910", "Zy9876"), lag.replace("2175ms or 43", "5772ms or 115")), []);
});
