import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  checkAndPromoteDownloads,
  installCandidates,
  prepareDailyUpdates,
  scanDownloads,
  summary,
  verifyDownloads,
  verifyStartup,
} from "../scripts/plugin-downloads.mjs";

const cmi = { id: "cmi", pluginName: "CMI", label: "CMI", resourceId: 3742, version: "9.8.12.3", jar: "CMI-9.8.12.3.jar" };
const origin = new URL("https://www.spigotmc.org/resources/cmi.3742/download?version=1234");
const papi = {
  id: "placeholderapi", pluginName: "PlaceholderAPI", label: "PlaceholderAPI", version: "2.12.4-DEV-270", build: 270,
  jar: "PlaceholderAPI-2.12.4-DEV-build-270.jar",
  versionSource: {
    type: "jenkins-artifact", url: "https://ci.extendedclip.com/job/PlaceholderAPI/lastSuccessfulBuild/api/json",
    artifactPattern: "^PlaceholderAPI-([0-9]+(?:\\.[0-9]+)+(?:-DEV-[0-9]+)?)\\.jar$",
  },
};

async function fixture(t, plugins = [cmi]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-downloads-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const downloads = path.join(root, "Downloads");
  const template = path.join(root, "servers/_template-Paper-26.3/plugins");
  const clone = path.join(root, "servers/Paper-26.3/plugins");
  const source = path.join(root, "source");
  for (const dir of [downloads, template, clone, source, "data", "runtime-exporter"]) {
    await fs.mkdir(path.resolve(root, dir), { recursive: true });
  }
  const catalog = { paper: { version: "26.3", build: 277, channel: "STABLE" }, plugins, companions: [] };
  const manifest = { schemaVersion: 1, javaTarget: 25, javaTestTarget: 27, paperVersion: "26.3", paperChannel: "STABLE", paperBuild: 277 };
  const pin = (overrides = {}) => fs.writeFile(path.join(root, "runtime-exporter/compatibility.json"), JSON.stringify({ ...manifest, ...overrides }));
  await pin();
  await fs.writeFile(path.join(root, "data/versions.json"), JSON.stringify(catalog));
  async function jar(file, version, { name = "CMI", main = "Example", body = "fixture", extra = "" } = {}) {
    await fs.writeFile(path.join(source, "plugin.yml"), `name: ${name}\nversion: '${version}'\nmain: "${main}"\n${extra}`);
    await fs.writeFile(path.join(source, "Example.class"), body);
    execFileSync("zip", ["-q", path.resolve(downloads, file), "plugin.yml", "Example.class"], { cwd: source });
  }
  for (const p of plugins) await jar(path.join(template, p.jar), p.version, { name: p.pluginName });
  const scan = (originFor = () => origin) => scanDownloads(root, { downloads, originFor });
  return { root, template, clone, downloads, jar, scan, pin, catalog };
}

test("only higher releases of installed plugins qualify, selected numerically from their contents", async (t) => {
  const { root, jar, scan, downloads } = await fixture(t);
  await jar("CMI-9.8.12.3.jar", "9.8.12.3", { body: "same release, different bytes" });
  await jar("CMI-9.8.12.2.jar", "9.8.12.2");
  await jar("paper-26.4-500.jar", "9.8.12.20");
  await jar("CMI-API9.8.12.10.jar", "9.8.12.10");
  await jar("Other.jar", "9.8.12.12");
  await jar("CMILib1.6.1.7.jar", "1.6.1.7", { name: "CMILib" });
  await fs.symlink(path.join(downloads, "Other.jar"), path.join(downloads, "CMI-9.8.12.12.jar"));
  const empty = await scan();
  assert.deepEqual(summary(empty), { inspected: 2, candidates: [], blocked: [] });
  await verifyDownloads(root, empty, () => assert.fail("Unchanged downloads must not cause requests"));
  await jar("CMI-9.8.12.9.jar", "9.8.12.9");
  await jar("CMI-9.8.12.10 (1).jar", "9.8.12.10");
  const selected = await scan();
  assert.equal(selected.candidates.length, 1);
  assert.equal(selected.candidates[0].jar, "CMI-9.8.12.10.jar");
  assert.doesNotMatch(JSON.stringify(summary(selected)), /download\?|spigotmc|bytes|fixture/);
  await fs.copyFile(path.join(downloads, "CMI-9.8.12.10 (1).jar"), path.join(downloads, "CMI-9.8.12.10.jar"));
  assert.equal((await scan()).candidates.length, 1);
  await jar("CMI-9.8.12.10 2.jar", "9.8.12.10", { body: "conflict" });
  const conflict = await scan();
  assert.equal(conflict.candidates.length, 0);
  assert.match(conflict.blocked[0].reason, /Different JARs/);
});

test("incomplete, mislabeled and unexpected plugin identities never qualify", async (t) => {
  const { jar, scan, downloads } = await fixture(t);
  await fs.writeFile(path.join(downloads, "CMI-9.8.12.4.jar"), "not a jar");
  await jar("CMI-9.8.12.5.jar", "9.8.12.5", { name: "Other" });
  await jar("CMI-9.8.12.6.jar", "9.8.12.6", { main: "Another" });
  await jar("CMI-9.8.12.7.jar", "9.8.12.7", { extra: "version: 9.9.9.9\n" });
  await jar("CMI.jar", "9.8.12.8-ALPHA");
  const plan = await scan();
  assert.equal(plan.candidates.length, 0);
  assert.equal(plan.blocked.length, 5);
});

test("only stable Paper 26.3 with no downgrade and the catalog inventory can be used", async (t) => {
  const { scan, pin, template } = await fixture(t);
  for (const change of [{ paperVersion: "26.4" }, { paperVersion: "26.3.1" }, { paperChannel: "ALPHA" }, { paperBuild: 276 }]) {
    await pin(change);
    await assert.rejects(scan(), /stable 26.3/);
  }
  await pin({ paperBuild: 278 });
  await fs.writeFile(path.join(template, "duplicate.jar"), "unexpected");
  await assert.rejects(scan(), /inventory/);
});

test("paid JARs need the right resource origin plus confirmed release, even if Spiget lags", async (t) => {
  const { root, jar, scan } = await fixture(t);
  await jar("CMI-9.8.12.4.jar", "9.8.12.4");
  for (const domain of [null, new URL("https://www.spigotmc.org/resources/cmi.37421/download"), new URL("https://other.invalid/resources/cmi.3742/download")]) {
    await assert.rejects(verifyDownloads(root, await scan(() => domain), () => assert.fail()), /origin/);
  }
  const plan = await scan();
  const calls = [];
  await verifyDownloads(root, plan, async (url) => {
    calls.push(new URL(url).hostname);
    return url.includes("spiget") ? Response.json({ name: "9.8.12.3" }) : Response.json({ id: 3742, current_version: "9.8.12.4" });
  });
  assert.deepEqual(calls, ["api.spiget.org", "api.spigotmc.org"]);
  await assert.rejects(verifyDownloads(root, plan, async () => Response.json({ name: "9.8.12.5" })), /confirmed release/);
});

const lp = {
  id: "luckperms", pluginName: "LuckPerms", label: "LuckPerms", version: "5.5.9", jar: "LuckPerms-Bukkit-5.5.9.jar",
  versionSource: { type: "luckperms-metadata", url: "https://metadata.luckperms.net/data/all" },
};

test("daily updates combine official LuckPerms Bukkit with a verified premium download in one pass", async (t) => {
  const { root, template, jar, downloads } = await fixture(t, [lp, cmi]);
  const target = "LuckPerms-Bukkit-5.5.106.jar";
  const url = "https://download.luckperms.net/1693/bukkit/loader/" + target;
  await jar("../official.jar", "5.5.106", { name: "LuckPerms" });
  const bytes = await fs.readFile(path.join(root, "official.jar"));
  await jar("CMI-9.8.12.4.jar", "9.8.12.4");
  const calls = [];
  const plan = await prepareDailyUpdates(root, { downloads, originFor: () => origin, request: async (input, options) => {
    calls.push(input);
    assert.equal(options.redirect, "error");
    assert.ok(options.signal);
    if (input === lp.versionSource.url) return Response.json({ version: "5.5.106", downloads: { bukkit: url } });
    if (input === url) return new Response(bytes);
    if (input.startsWith("https://api.spiget.org/")) return Response.json({ name: "9.8.12.4" });
    assert.fail("unexpected provider");
  } });
  assert.deepEqual(plan.blocked, []);
  assert.equal(calls.length, 3);
  assert.deepEqual(plan.candidates.map((item) => item.jar).sort(), ["CMI-9.8.12.4.jar", target]);
  assert.deepEqual(plan.candidates.find((item) => item.id === lp.id).bytes, bytes);
  assert.deepEqual(await fs.readdir(downloads), ["CMI-9.8.12.4.jar"]);
  assert.deepEqual((await fs.readdir(template)).sort(), [cmi.jar, lp.jar]);
  assert.doesNotMatch(JSON.stringify(summary(plan)), /download\.luckperms|spigotmc|bytes/);
});

test("daily metadata never requests a downgrade, another platform or an untrusted artifact", async (t) => {
  const { root, downloads, pin } = await fixture(t, [lp]);
  const url = "https://download.luckperms.net/1693/bukkit/loader/LuckPerms-Bukkit-5.5.106.jar";
  for (const [version, bukkit, blocked] of [
    ["5.5.8", url, 0], ["5.5.9", url, 0], ["5.5.106-DEV", url, 1],
    ["5.5.106", url.replace("bukkit", "velocity"), 1], ["5.5.106", url.replace("https:", "http:"), 1],
    ["5.5.106", url.replace(".net/", ".net.example.org/"), 1], ["5.5.106", url + "?redirect=yes", 1],
    ["5.5.107", url, 1], ["5.5.106", undefined, 1],
  ]) {
    const calls = [];
    const plan = await prepareDailyUpdates(root, { downloads, request: async (target) => {
      calls.push(target);
      return Response.json({ version, downloads: { bukkit } });
    } });
    assert.deepEqual(calls, [lp.versionSource.url]);
    assert.equal(plan.candidates.length, 0);
    assert.equal(plan.blocked.length, blocked);
  }
  await pin({ paperChannel: "BETA" });
  await assert.rejects(prepareDailyUpdates(root, { downloads, request: assert.fail }), /stable 26.3/);
});

test("an unavailable Downloads folder does not block official checks and a rate limit is reported once", async (t) => {
  const { root, downloads } = await fixture(t, [lp, cmi]);
  await fs.rmdir(downloads);
  const calls = [];
  const plan = await prepareDailyUpdates(root, { downloads, request: async (target) => {
    calls.push(target);
    return new Response(null, { status: 429 });
  } });
  assert.deepEqual(calls, [lp.versionSource.url]);
  assert.deepEqual(plan.candidates, []);
  assert.deepEqual(plan.blocked.map(({ id }) => id), ["downloads", "luckperms"]);
  assert.match(plan.blocked[1].reason, /429/);
});

test("daily refresh isolates unavailable artifacts and refuses mismatched or oversized JARs", async (t) => {
  const { root, downloads, jar } = await fixture(t, [lp]);
  const url = "https://download.luckperms.net/1693/bukkit/loader/LuckPerms-Bukkit-5.5.106.jar";
  await jar("../mismatch.jar", "5.5.105", { name: "LuckPerms" });
  for (const response of [
    new Response(await fs.readFile(path.join(root, "mismatch.jar"))),
    new Response("short", { headers: { "content-length": 33 * 1024 * 1024 } }),
    new Response(null, { status: 429 }),
  ]) {
    const calls = [];
    const plan = await prepareDailyUpdates(root, { downloads, request: async (input) => {
      calls.push(input);
      return input === lp.versionSource.url ? Response.json({ version: "5.5.106", downloads: { bukkit: url } }) : response;
    } });
    assert.deepEqual(calls, [lp.versionSource.url, url]);
    assert.deepEqual(plan.candidates, []);
    assert.deepEqual(plan.blocked.map(({ id }) => id), ["luckperms"]);
    if (response.status === 429) assert.match(plan.blocked[0].reason, /429/);
  }
});

test("daily updates fetch the exact Jenkins release or numbered DEV artifact alongside Residence", async (t) => {
  const residence = {
    id: "residence", pluginName: "Residence", label: "Residence", version: "6.0.4.2", jar: "Residence6.0.4.2.jar",
    versionSource: { type: "zrips-listing", url: "https://zrips.net/Residence/", filePrefix: "Residence" },
  };
  const { root, downloads, jar } = await fixture(t, [papi, residence]);
  await jar("../res.jar", "6.0.4.3", { name: "Residence" });
  const zrips = "https://zrips.net/Residence/download.php?file=Residence6.0.4.3.jar";
  for (const [version, installed] of [
    ["2.12.4", "PlaceholderAPI-2.12.4-build-272.jar"],
    ["2.12.4-DEV-272", "PlaceholderAPI-2.12.4-DEV-build-272.jar"],
  ]) {
    const fileName = `PlaceholderAPI-${version}.jar`;
    const jenkins = `https://ci.extendedclip.com/job/PlaceholderAPI/272/artifact/build/libs/${fileName}`;
    await jar("../papi.jar", version, { name: "PlaceholderAPI" });
    const calls = [];
    const plan = await prepareDailyUpdates(root, { downloads, request: async (input) => {
      calls.push(input);
      if (input === papi.versionSource.url) return Response.json({
        number: 272, result: "SUCCESS", building: false,
        artifacts: [{ fileName: `PlaceholderAPI-${version}-plain.jar` }, { fileName, relativePath: `build/libs/${fileName}` }],
      });
      if (input.startsWith(residence.versionSource.url + "?")) return new Response("file=Residence6.0.4.3.jar");
      if (input === zrips) return new Response(await fs.readFile(path.join(root, "res.jar")));
      if (input === jenkins) return new Response(await fs.readFile(path.join(root, "papi.jar")));
      assert.fail("unexpected provider");
    } });
    assert.equal(calls.length, 4);
    assert.deepEqual(plan.blocked, []);
    assert.deepEqual(plan.candidates.map((item) => item.jar), [installed, "Residence6.0.4.3.jar"]);
    assert.equal(plan.candidates[0].version, version);
    assert.equal(plan.candidates[0].build, 272);
    assert.deepEqual(await fs.readdir(downloads), []);
  }
});

test("daily PlaceholderAPI rejects mismatched, ambiguous or unsuccessful Jenkins builds before downloading", async (t) => {
  const { root, downloads } = await fixture(t, [papi]);
  const fileName = "PlaceholderAPI-2.12.4-DEV-272.jar";
  for (const invalid of [
    { number: 273 }, { number: 0 }, { result: "FAILURE" }, { building: true },
    { artifacts: [{ fileName, relativePath: "other/" + fileName }] },
    { artifacts: [{ fileName }, { fileName: "PlaceholderAPI-2.12.4.jar" }] },
    { artifacts: [{ fileName: "PlaceholderAPI-2.12.4-DEV-272-sources.jar" }] },
    { artifacts: [{ fileName: "PlaceholderAPI-2.12.4-DEV-0272.jar" }] },
  ]) {
    const calls = [];
    const plan = await prepareDailyUpdates(root, { downloads, request: async (url) => {
      calls.push(url);
      return Response.json({ number: 272, result: "SUCCESS", building: false, artifacts: [{ fileName }], ...invalid });
    } });
    assert.deepEqual(calls, [papi.versionSource.url]);
    assert.deepEqual(plan.candidates, []);
    assert.deepEqual(plan.blocked.map(({ id }) => id), ["placeholderapi"]);
  }
});

test("daily Jenkins checks skip unchanged and older builds and never replace a final with its own DEV", async (t) => {
  const final = { ...papi, version: "2.12.4", jar: "PlaceholderAPI-2.12.4-build-270.jar" };
  for (const [installed, version, number] of [
    [papi, "2.12.4-DEV-270", 270],
    [papi, "2.12.4-DEV-269", 269],
    [papi, "2.12.3-DEV-272", 272],
    [papi, "2.12.5-DEV-269", 269],
    [final, "2.12.4-DEV-272", 272],
  ]) {
    const { root, downloads } = await fixture(t, [installed]);
    const calls = [];
    const plan = await prepareDailyUpdates(root, { downloads, request: async (url) => {
      calls.push(url);
      return Response.json({ number, artifacts: [{ fileName: `PlaceholderAPI-${version}.jar` }] });
    } });
    assert.deepEqual(calls, [papi.versionSource.url]);
    assert.deepEqual(summary(plan), { inspected: 0, candidates: [], blocked: [] });
  }
});

test("a local PlaceholderAPI DEV build cannot mask a newer Jenkins build or replace its bytes", async (t) => {
  const { root, downloads, jar } = await fixture(t, [papi]);
  const name = "PlaceholderAPI";
  await jar("PlaceholderAPI-2.12.4-DEV-271.jar", "2.12.4-DEV-271", { name });
  await jar("../official.jar", "2.12.4-DEV-272", { name });
  const official = await fs.readFile(path.join(root, "official.jar"));
  const fileName = "PlaceholderAPI-2.12.4-DEV-272.jar";
  const request = async (url) => {
    if (url === papi.versionSource.url) return Response.json({ number: 272, artifacts: [{ fileName }] });
    assert.equal(url, "https://ci.extendedclip.com/job/PlaceholderAPI/272/artifact/build/libs/" + fileName);
    return new Response(official);
  };
  const plan = await prepareDailyUpdates(root, { downloads, request });
  assert.deepEqual(plan.blocked, []);
  assert.deepEqual(plan.candidates[0].bytes, official);
  await jar(fileName, "2.12.4-DEV-272", { name, body: "different bytes" });
  const conflict = await prepareDailyUpdates(root, { downloads, request });
  assert.deepEqual(conflict.candidates, []);
  assert.deepEqual(conflict.blocked.map(({ id }) => id), ["placeholderapi"]);
});

test("LuckPerms only accepts the matching Bukkit artifact and a changed file cannot replace the verified bytes", async (t) => {
  const { root, clone, template, jar, scan, downloads } = await fixture(t, [lp]);
  const name = "LuckPerms-Bukkit-5.5.10.jar";
  await jar(name, "5.5.10", { name: "LuckPerms" });
  await jar("LuckPerms-Velocity-5.5.11.jar", "5.5.11", { name: "LuckPerms" });
  const url = "https://download.luckperms.net/1234/bukkit/loader/" + name;
  const plan = await scan(() => new URL(url));
  assert.equal(plan.inspected, 1);
  const verified = await fs.readFile(path.join(downloads, name));
  await verifyDownloads(root, plan, async (input, options) => {
    assert.equal(options.redirect, "error");
    if (input === lp.versionSource.url) return Response.json({ version: "5.5.10" });
    assert.equal(input, url);
    return new Response(verified);
  });
  await fs.writeFile(path.join(downloads, name), "different file after preflight");
  await fs.copyFile(path.join(template, lp.jar), path.join(clone, lp.jar));
  await installCandidates(clone, plan);
  assert.deepEqual(await fs.readFile(path.join(clone, name)), verified);
  assert.deepEqual(await fs.readdir(template), [lp.jar]);
});

test("PlaceholderAPI uses the verified Jenkins build, including a final after DEV, and exact artifact bytes", async (t) => {
  const { root, jar, scan } = await fixture(t, [papi]);
  await jar("PlaceholderAPI-2.12.4-DEV-271.jar", "2.12.4-DEV-271", { name: "PlaceholderAPI" });
  assert.equal((await scan()).candidates[0].jar, "PlaceholderAPI-2.12.4-DEV-build-271.jar");
  await jar("PlaceholderAPI-2.12.4.jar", "2.12.4", { name: "PlaceholderAPI" });
  const plan = await scan(() => new URL("https://ci.extendedclip.com/job/PlaceholderAPI/272/artifact/build/libs/PlaceholderAPI-2.12.4.jar"));
  assert.equal(plan.candidates[0].jar, "PlaceholderAPI-2.12.4-build-272.jar");
  const request = (bytes) => async (url) => url.endsWith("json")
    ? Response.json({ number: 272, artifacts: [{ fileName: "PlaceholderAPI-2.12.4.jar" }] }) : new Response(bytes);
  await verifyDownloads(root, plan, request(plan.candidates[0].bytes));
  await assert.rejects(verifyDownloads(root, plan, request("unexpected")), /official artifact/);
});

const startup = "[CMI] Enabling CMI v9.8.12.4\nDone (1.0s)!\n" +
  "[Vault] Economy: CMIEconomy [CMIEconomy]\n[Vault] Permission: LuckPerms [LuckPerms, SuperPerms]\n" +
  "[LookupRuntimeExporter] LOOKUP_EXPORT_COMPLETE entries=23 warnings=0\nStopping server\n";

const bootstrap = "[12:34:56 INFO]: [bootstrap] Running Java 27 (Oracle Corporation) on Mac OS X 27.2.1 (aarch64)\n" +
  "[12:34:56 INFO]: [bootstrap] Loading Paper 26.3-278-ver/26.3@abc for Minecraft 26.3\n";
const macWarning = "[12:34:57 WARN]: [oshi.software.os.mac.MacOperatingSystem] Unable to parse version 27.2 to a codename.\n";
const macMapping = "[smoke] Added missing OSHI mapping for macOS 27 Golden Gate.\n";

async function dailyPaper(t, { oshi = "6.9.0", upgradeLuckPerms = false } = {}) {
  const paperJar = "Paper-26.3.jar";
  const state = await dailyLuckPerms(t, {
    upgrade: upgradeLuckPerms,
    paper: { paperJar, paperBuild: 278, macOs27NameTable: { paperBuild: 277, sha256: "1".repeat(64) } },
  });
  const { root, clone, template, plan, target } = state;
  const source = path.join(root, "source");
  const jar = path.join(clone, "..", paperJar);
  await fs.mkdir(path.join(source, "META-INF"));
  await fs.writeFile(path.join(source, "META-INF/MANIFEST.MF"), "Main-Class: io.papermc.paperclip.Main\n");
  await fs.writeFile(path.join(source, "META-INF/libraries.list"), `sha\tcom.github.oshi:oshi-core:${oshi}\tpath.jar\n`);
  execFileSync("zip", ["-q", jar, "META-INF/MANIFEST.MF", "META-INF/libraries.list"], { cwd: source });
  await fs.copyFile(jar, path.join(template, "..", paperJar));
  const sha256 = createHash("sha256").update(await fs.readFile(jar)).digest("hex");
  target.paper = { ...target.paper, build: 278, jar: paperJar, sha256 };
  await fs.writeFile(path.join(root, "data/versions.json"), JSON.stringify(target));
  return { ...state, plan: { ...plan, probeMacNameTable: true, paperSha256: sha256 }, jar };
}

test("a Paper-only upgrade pins the new build and digest when stock startup reports the OSHI warning", async (t) => {
  const { root, plan, target, file, original, refresh, smoke, log } = await dailyPaper(t);
  await fs.writeFile(refresh, bootstrap + macWarning + log);
  const expected = { ...JSON.parse(original), macOs27NameTable: { paperBuild: 278, sha256: target.paper.sha256 } };
  await checkAndPromoteDownloads(root, plan, target, async (_, script) => {
    if (script !== "smoke:java27") return;
    assert.deepEqual(JSON.parse(await fs.readFile(file)), expected);
    await fs.writeFile(smoke, macMapping + bootstrap + log);
  });
  assert.deepEqual(JSON.parse(await fs.readFile(file)), expected);
});

test("clean stock startup drops the macOS pin even with the same OSHI version or unrelated plugin warnings", async (t) => {
  for (const oshi of ["6.9.0", "7.3.2"]) {
    const { root, plan, target, file, original, refresh, smoke, log } = await dailyPaper(t, { oshi });
    await fs.writeFile(refresh, bootstrap + macWarning.replace("WARN]: ", "WARN]: [Other] ") + log);
    await fs.writeFile(smoke, bootstrap + log);
    await checkAndPromoteDownloads(root, plan, target, async () => {});
    const expected = JSON.parse(original);
    delete expected.macOs27NameTable;
    assert.deepEqual(JSON.parse(await fs.readFile(file)), expected);
  }
});

test("mismatched startup, ambiguous OSHI evidence or a failed second boot preserve the previous macOS decision", async (t) => {
  const { root, plan, target, file, original, refresh, smoke, log } = await dailyPaper(t);
  for (const first of [bootstrap.replace("278", "277"), macMapping + bootstrap, bootstrap + macWarning.replace("27.2", "28.1")]) {
    await fs.writeFile(refresh, first + log);
    await assert.rejects(checkAndPromoteDownloads(root, plan, target, async (_, script) => {
      assert.notEqual(script, "smoke:java27");
    }), /macOS|OSHI/);
    assert.equal(await fs.readFile(file, "utf8"), original);
  }
  for (const [first, second] of [[macWarning, bootstrap], [macWarning, macMapping + bootstrap + macWarning],
    ["", bootstrap + macWarning], ["", macMapping + bootstrap]]) {
    await fs.writeFile(refresh, bootstrap + first + log);
    await fs.writeFile(smoke, second + log);
    await assert.rejects(checkAndPromoteDownloads(root, plan, target, async () => {}), /macOS|OSHI/);
    assert.equal(await fs.readFile(file, "utf8"), original);
  }
});

test("the macOS probe rejects a changed Paper JAR or a warning from an unreviewed bundle", async (t) => {
  for (const oshi of ["6.9.0", "7.3.2"]) {
    const { root, plan, target, file, original, refresh, log, jar } = await dailyPaper(t, { oshi });
    await fs.writeFile(refresh, bootstrap + macWarning + log);
    if (oshi === "6.9.0") await fs.appendFile(jar, "changed");
    await assert.rejects(checkAndPromoteDownloads(root, plan, target, async (_, script) => {
      assert.notEqual(script, "smoke:java27");
    }), oshi === "6.9.0" ? /Paper JAR changed/ : /unsupported.*OSHI/i);
    assert.equal(await fs.readFile(file, "utf8"), original);
  }
});

test("simultaneous Paper and LuckPerms decisions roll back together when the second boot fails", async (t) => {
  const { root, plan, target, file, item, original, template, refresh, log } = await dailyPaper(t, { upgradeLuckPerms: true });
  plan.luckPermsNeedsMutation = true;
  await fs.writeFile(refresh, bootstrap + macWarning + log);
  await assert.rejects(checkAndPromoteDownloads(root, plan, target, async (_, script) => {
    if (script !== "smoke:java27") return;
    const proposed = JSON.parse(await fs.readFile(file));
    assert.equal(proposed.luckPermsFinalFieldMutation.sha256, item.sha256);
    assert.equal(proposed.macOs27NameTable.sha256, target.paper.sha256);
    throw new Error("forced failure");
  }), /forced failure/);
  assert.equal(await fs.readFile(file, "utf8"), original);
  assert.deepEqual(await fs.readdir(template), [lp.jar]);
});

async function dailyLuckPerms(t, { paper = {}, upgrade = true } = {}) {
  const { root, template, clone, jar, downloads, catalog, pin } = await fixture(t, [lp]);
  const file = path.join(root, "runtime-exporter/compatibility.json");
  await pin({ ...paper, luckPermsFinalFieldMutation: { jar: lp.jar, sha256: "1".repeat(64) } });
  const original = await fs.readFile(file, "utf8");
  const name = "LuckPerms-Bukkit-5.5.107.jar";
  await jar("../official.jar", "5.5.107", { name: "LuckPerms" });
  const bytes = await fs.readFile(path.join(root, "official.jar"));
  const url = "https://download.luckperms.net/1694/bukkit/loader/" + name;
  const plan = await prepareDailyUpdates(root, { downloads, request: async (target) => {
    if (target === lp.versionSource.url) return Response.json({ version: upgrade ? "5.5.107" : lp.version, downloads: { bukkit: url } });
    assert.equal(target, url);
    return new Response(bytes);
  } });
  const [item] = plan.candidates;
  assert.equal(Boolean(item), upgrade);
  const target = { ...catalog, plugins: [item ? { ...lp, version: item.version, jar: name } : lp] };
  await fs.copyFile(path.join(template, lp.jar), path.join(clone, lp.jar));
  await installCandidates(clone, plan);
  await fs.writeFile(path.join(clone, "LookupRuntimeExporter.jar"), "");
  await fs.writeFile(path.join(root, "data/versions.json"), JSON.stringify(target));
  const log = startup.replace("[CMI] Enabling CMI v9.8.12.4", `[LuckPerms] Enabling LuckPerms v${target.plugins[0].version}`);
  const refresh = path.join(root, "servers/refresh-last.log");
  const smoke = path.join(root, "servers/smoke-java27-last.log");
  await fs.writeFile(refresh, log);
  await fs.writeFile(smoke, log);
  return { root, template, clone, file, original, item, plan, target, refresh, smoke, log };
}

for (const needed of [true, false]) {
  test(`daily LuckPerms refresh ${needed ? "updates" : "removes"} the compatibility pin and checks the result`, async (t) => {
    const { root, template, file, original, item, plan, target } = await dailyLuckPerms(t);
    plan.luckPermsNeedsMutation = needed;
    const expected = JSON.parse(original);
    if (needed) expected.luckPermsFinalFieldMutation = { jar: item.jar, sha256: item.sha256 };
    else delete expected.luckPermsFinalFieldMutation;
    const calls = [];
    await checkAndPromoteDownloads(root, plan, target, async (_, script) => {
      calls.push(script);
      if (script === "smoke:java27") assert.deepEqual(JSON.parse(await fs.readFile(file)), expected);
      assert.deepEqual(await fs.readdir(template), [lp.jar]);
    });
    assert.deepEqual(calls, ["check", "check:paper", "smoke:java27"]);
    assert.deepEqual(JSON.parse(await fs.readFile(file)), expected);
    assert.deepEqual(await fs.readdir(template), [item.jar]);
  });
}

test("daily LuckPerms updates require verified bytes and restore the exact prior pin on failure", async (t) => {
  const { root, template, clone, file, original, item, plan, target, refresh, smoke, log } = await dailyLuckPerms(t);
  const untouched = async () => {
    assert.equal(await fs.readFile(file, "utf8"), original);
    assert.deepEqual(await fs.readdir(template), [lp.jar]);
  };
  const noSmoke = async (_, script) => assert.notEqual(script, "smoke:java27");
  await assert.rejects(checkAndPromoteDownloads(root, plan, target, noSmoke), /probe/i);
  plan.luckPermsNeedsMutation = true;
  const source = item.source;
  item.source = new URL(source.href + "?unverified");
  await assert.rejects(checkAndPromoteDownloads(root, plan, target, noSmoke), /unverified/);
  item.source = source;
  await fs.writeFile(refresh, log.replace("v5.5.107", "v5.5.9"));
  await assert.rejects(checkAndPromoteDownloads(root, plan, target, noSmoke), /stay enabled/);
  await fs.writeFile(refresh, log);
  await fs.writeFile(path.join(clone, item.jar), "tampered");
  await assert.rejects(checkAndPromoteDownloads(root, plan, target, noSmoke), /changed during/);
  await fs.writeFile(path.join(clone, item.jar), item.bytes);
  await untouched();
  for (const need of [true, false]) {
    plan.luckPermsNeedsMutation = need;
    await assert.rejects(checkAndPromoteDownloads(root, plan, target, async (_, script) => {
      if (script === "smoke:java27") throw new Error("forced failure");
    }), /forced failure/);
    await untouched();
  }
  await fs.writeFile(smoke, "WARNING: Final field customSuggestions in class com.mojang.brigadier.tree.ArgumentCommandNode has been mutated reflectively by class me.lucko.luckperms.lib.commodore.BrigadierReflection\n" + log);
  await assert.rejects(checkAndPromoteDownloads(root, plan, target, async () => {}), /final.field/i);
  await untouched();
  await fs.writeFile(smoke, log);
  plan.luckPermsNeedsMutation = true;
  await fs.writeFile(path.join(root, "servers/plugin-archive"), "block promotion");
  await assert.rejects(checkAndPromoteDownloads(root, plan, target, async () => {}), { code: "EEXIST" });
  await untouched();
});

test("a daily LuckPerms probe preserves concurrent manifest edits and the previous plugin", async (t) => {
  const { root, template, file, original, plan, target } = await dailyLuckPerms(t);
  plan.luckPermsNeedsMutation = true;
  const edited = JSON.stringify({ ...JSON.parse(original), paperBuild: 278 });
  await assert.rejects(checkAndPromoteDownloads(root, plan, target, async (_, script) => {
    if (script === "smoke:java27") await fs.writeFile(file, edited);
  }), /manifest changed/);
  assert.equal(await fs.readFile(file, "utf8"), edited);
  assert.deepEqual(await fs.readdir(template), [lp.jar]);
});

test("daily validation rejects the old missing-Vault exception and missing providers", () => {
  assert.throws(() => verifyStartup("[00:00:00 ERROR]: [Jobs] Vault is required by this plugin for economy support!\n" + startup, []), /error/i);
  assert.throws(() => verifyStartup(startup.replace("Permission: LuckPerms", "Permission: SuperPerms"), []), /Vault/);
  assert.throws(() => verifyStartup(startup.replace("Economy: CMIEconomy", "Economy: None"), []), /Vault/);
});
test("promotion only follows all checks on the disposable copy and keeps the original JAR for rollback", async (t) => {
  const { root, template, clone, jar, scan, downloads, catalog } = await fixture(t);
  await jar("CMI-9.8.12.4.jar", "9.8.12.4");
  const plan = await scan();
  const [item] = plan.candidates;
  await verifyDownloads(root, plan, async () => Response.json({ name: item.version }));
  const target = { ...catalog, plugins: [{ ...cmi, version: item.version, jar: item.jar }] };
  await fs.copyFile(path.join(template, cmi.jar), path.join(clone, cmi.jar));
  await fs.writeFile(path.join(clone, "LookupRuntimeExporter.jar"), "");
  await installCandidates(clone, plan);
  for (const file of ["refresh-last.log", "smoke-java27-last.log"]) await fs.writeFile(path.join(root, "servers", file), startup);
  const gates = ["check", "check:paper", "smoke:java27"];
  for (const fail of gates) {
    const calls = [];
    await assert.rejects(checkAndPromoteDownloads(root, plan, target, async (_, script) => {
      calls.push(script);
      if (script === fail) throw new Error("forced failure");
    }), /forced failure/);
    assert.deepEqual(calls, gates.slice(0, gates.indexOf(fail) + 1));
    assert.deepEqual(await fs.readdir(template), [cmi.jar]);
  }
  const pass = async () => {};
  await assert.rejects(checkAndPromoteDownloads(root, plan, catalog, pass), /Unexpected plugin/);
  await assert.rejects(checkAndPromoteDownloads(root, plan, target, pass), /catalog changed/);
  await fs.writeFile(path.join(root, "data/versions.json"), JSON.stringify(target));
  assert.throws(() => verifyStartup(startup.replace("Done", "[CMI] Disabling CMI v9.8.12.4\nDone"), target.plugins), /stay enabled/);
  assert.throws(() => verifyStartup(startup.replace("12.4", "12.40"), target.plugins), /stay enabled/);
  assert.throws(() => verifyStartup("[00:00:00 ERROR]: [CMI] Failure\n" + startup, target.plugins), /Unexpected Paper error/);
  assert.throws(() => verifyStartup(startup.replace("LOOKUP_EXPORT_COMPLETE", "failed"), target.plugins), /Incomplete/);
  await fs.writeFile(path.join(clone, item.jar), "modified by a failed update");
  await assert.rejects(checkAndPromoteDownloads(root, plan, target, pass), /changed during the refresh/);
  assert.deepEqual(await fs.readdir(template), [cmi.jar]);
  await fs.writeFile(path.join(clone, item.jar), item.bytes);
  await checkAndPromoteDownloads(root, plan, target, pass);
  assert.deepEqual(await fs.readdir(template), [item.jar]);
  assert.deepEqual(await fs.readFile(path.join(template, item.jar)), await fs.readFile(path.join(downloads, item.jar)));
  const archive = path.join(root, "servers/plugin-archive");
  const [batch] = await fs.readdir(archive);
  assert.deepEqual(await fs.readdir(path.join(archive, batch, "previous")), [cmi.jar]);
});
