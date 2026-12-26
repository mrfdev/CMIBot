import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildVersionCatalog } from "../scripts/version-catalog.mjs";
import { evaluateAttention, formatAttentionMessage } from "../src/attentionMonitor.js";
import { createVersionService, formatLatestVersions, getVersionAttentionSummary } from "../src/versionCatalog.js";

const execFileAsync = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

test("the final PlaceholderAPI release supersedes its same-version DEV builds", () => {
  const catalog = {
    paper: { version: "26.3", build: 277 },
    plugins: [{ id: "placeholderapi", versionSource: { type: "jenkins-artifact" }, version: "2.12.4-DEV-270", build: 270 }],
  };
  const snapshot = {
    catalog, checkEnabled: true, paper: catalog.paper,
    plugins: new Map([["placeholderapi", { version: "2.12.4", build: 271 }]]),
  };
  assert.deepEqual(getVersionAttentionSummary(snapshot).updateKeys, ["plugin:placeholderapi"]);
  catalog.plugins[0].version = "2.12.4";
  snapshot.plugins.set("placeholderapi", { version: "2.12.4-DEV-270", build: 270 });
  assert.deepEqual(getVersionAttentionSummary(snapshot).updateKeys, []);
});

test("Jenkins timeouts fall back to the official version indexes without using Maven JARs", async (t) => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-papi-backup-"));
  const catalog = JSON.parse(await fs.readFile(path.join(repositoryRoot, "data/versions.json"), "utf8"));
  const plugin = catalog.plugins.find((entry) => entry.id === "placeholderapi");
  catalog.plugins = [{ ...plugin, version: "2.12.4-DEV-270", build: 270 }];
  catalog.companions = [];
  await fs.writeFile(path.join(workspaceRoot, "versions.json"), JSON.stringify(catalog));
  const requests = [];
  let time = Date.now();
  let dev = "2.12.4-DEV-271";
  let release = "2.12.3";
  let badMetadata = false;
  let extra = "";
  let recovered = false;
  let delayed = false;
  const service = createVersionService({
    workspaceRoot,
    versions: {
      catalogPath: "versions.json", statePath: "upstream.json", checkEnabled: true,
      checkIntervalMs: 60_000, requestTimeoutMs: 5_000,
      paperVersion: catalog.paper.version, paperChannels: ["STABLE"], retryMaxAttempts: 3,
    },
  }, {
    now: () => time,
    sleep: async (ms) => { time += ms; },
    logger: { info() {}, warn() {}, error() {} },
    async fetch(url) {
      if (url.startsWith("https://fill.papermc.io/")) return Response.json([{ id: catalog.paper.build, channel: "STABLE" }]);
      requests.push(url);
      if (url === plugin.versionSource.url) {
        if (delayed) return Response.json({ number: 270, artifacts: [{ fileName: "PlaceholderAPI-2.12.4-DEV-270.jar" }] });
        return recovered
          ? Response.json({ number: 272, artifacts: [{ fileName: "PlaceholderAPI-2.12.4.jar" }] })
          : new Response(null, { status: 522 });
      }
      const version = url.includes("/snapshots/") ? dev : release;
      return new Response(`${badMetadata && version === dev ? "<html><latest>9.9.9-DEV-999</latest><version>9.9.9-DEV-999</version>" : ""}
        <metadata><groupId>me.clip</groupId><artifactId>placeholderapi</artifactId>
        <versioning><latest>${version}</latest><release>${version}</release>
        <versions><version>${version}</version>${version === dev ? extra : ""}</versions></versioning></metadata>`);
    },
  });
  t.after(async () => {
    service.stop();
    await service.flushPersistence();
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  });
  const snapshot = await service.start();
  assert.equal(snapshot.errorCount, 0);
  assert.equal(snapshot.plugins.get("placeholderapi").build, 271);
  assert.match(formatLatestVersions(snapshot, { id: "cmi" }, "all"), /PlaceholderAPI.*2\.12\.4-DEV-271.*Maven metadata/i);
  assert.deepEqual(getVersionAttentionSummary(snapshot).updateKeys, ["plugin:placeholderapi"]);
  assert.deepEqual(requests.sort(), [
    plugin.versionSource.url,
    "https://repo.helpch.at/releases/me/clip/placeholderapi/maven-metadata.xml",
    "https://repo.helpch.at/snapshots/me/clip/placeholderapi/maven-metadata.xml",
  ]);
  delayed = true;
  const lagging = await service.refreshUpstream();
  assert.equal(lagging.plugins.get("placeholderapi").build, 271);
  delayed = false;
  dev = "2.12.4-DEV-269";
  const behind = await service.refreshUpstream();
  assert.equal(behind.failureReasons.get("plugin:placeholderapi"), 522);
  assert.equal(behind.plugins.get("placeholderapi").build, 271);
  assert.equal(behind.plugins.get("placeholderapi").stale, true);
  badMetadata = true;
  const spoofed = await service.refreshUpstream();
  assert.equal(spoofed.plugins.get("placeholderapi").build, 271);
  assert.equal(spoofed.plugins.get("placeholderapi").stale, true);
  badMetadata = false;
  for (extra of ["<version>2.12.4-DEV-280</version>", "</versions><versions><version>2.12.3-DEV-269</version>"]) {
    dev = "2.12.4-DEV-272";
    const conflicting = await service.refreshUpstream();
    assert.equal(conflicting.plugins.get("placeholderapi").build, 271);
    assert.equal(conflicting.plugins.get("placeholderapi").stale, true);
  }
  dev = "2.12.4-DEV-269";
  extra = "";
  time += 300_000;
  release = "2.12.4";
  const stable = await service.refreshUpstream();
  assert.equal(stable.plugins.get("placeholderapi").version, "2.12.4");
  assert.equal(stable.plugins.get("placeholderapi").build, undefined);
  recovered = true;
  time += 300_000; // Permit the Jenkins recovery probe.
  requests.length = 0;
  const live = await service.refreshUpstream();
  assert.equal(live.plugins.get("placeholderapi").build, 272);
  assert.deepEqual(requests, [plugin.versionSource.url]);
});

test("PlaceholderAPI CI checks accept release and DEV jars while excluding classifier artifacts", async () => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-papi-"));
  let service;
  try {
    const serverDirectory = path.join(workspaceRoot, "server");
    const pluginsDirectory = path.join(serverDirectory, "plugins");
    await fs.mkdir(pluginsDirectory, { recursive: true });
    await fs.writeFile(path.join(workspaceRoot, "plugin.yml"), "name: PlaceholderAPI\nversion: 2.12.3\n");
    await execFileAsync("zip", ["-q", path.join(pluginsDirectory, "PlaceholderAPI-2.12.3-build-269.jar"), "plugin.yml"], { cwd: workspaceRoot });
    const catalog = await buildVersionCatalog(repositoryRoot, serverDirectory);
    catalog.paper.build = 1;
    catalog.paper.channel = "STABLE";
    catalog.companions = [];
    const installed = catalog.plugins.find((entry) => entry.id === "placeholderapi");
    const shipped = JSON.parse(await fs.readFile(path.join(repositoryRoot, "data/versions.json"), "utf8"));
    assert.deepEqual(installed.versionSource, shipped.plugins.find((entry) => entry.id === "placeholderapi").versionSource);
    await fs.writeFile(path.join(workspaceRoot, "versions.json"), JSON.stringify(catalog));

    let build = { number: 269, artifacts: [{ fileName: "PlaceholderAPI-2.12.3.jar" }] };
    service = createVersionService({
      workspaceRoot,
      versions: {
        catalogPath: "versions.json", statePath: "upstream.json", checkEnabled: true,
        checkIntervalMs: 60_000, requestTimeoutMs: 1_000,
        paperVersion: catalog.paper.version, paperChannels: ["STABLE"], retryMaxAttempts: 1,
      },
    }, {
      logger: { info() {}, warn() {}, error() {} },
      async fetch(input) {
        if (String(input).startsWith("https://fill.papermc.io/")) {
          return Response.json([{ id: catalog.paper.build, channel: "STABLE" }]);
        }
        assert.equal(String(input), installed.versionSource.url);
        if (build instanceof Error) throw build;
        return Response.json(build);
      },
    });
    let snapshot = await service.start();
    assert.equal(snapshot.errorCount, 0);
    assert.equal(snapshot.plugins.get("placeholderapi").version, "2.12.3");

    const classifiers = ["javadoc", "plain", "sources"].map((suffix) => ({ fileName: `PlaceholderAPI-2.12.4-DEV-270-${suffix}.jar` }));
    build = { number: 270, artifacts: [...classifiers, { fileName: "PlaceholderAPI-2.12.4-DEV-270.jar" }] };
    snapshot = await service.refreshUpstream();
    assert.equal(snapshot.errorCount, 0, "A successful CI response with the runnable DEV jar must not fail");
    assert.equal(snapshot.retainedCount, 0);
    assert.equal(snapshot.plugins.get("placeholderapi").version, "2.12.4-DEV-270");
    assert.equal(snapshot.plugins.get("placeholderapi").build, 270);
    assert.equal(snapshot.plugins.get("placeholderapi").stale, false);
    assert.match(formatLatestVersions(snapshot, { id: "cmi", label: "CMI" }, "all"), /2\.12\.4-DEV-270/);
    assert.deepEqual(getVersionAttentionSummary(snapshot).updateKeys, ["plugin:placeholderapi"]);

    build = new DOMException("private request details", "TimeoutError");
    const timeout = await service.refreshUpstream();
    const message = formatAttentionMessage(evaluateAttention(timeout));
    assert.match(message, /PlaceholderAPI.*timed out.*last known.*2\.12\.4-DEV-270/i);
    assert.doesNotMatch(message, /private request details|ci\.extendedclip|plugin:placeholderapi/);

    build = { number: 271, artifacts: classifiers };
    snapshot = await service.refreshUpstream();
    assert.equal(snapshot.errorCount, 1, "Classifier jars must never count as a runnable release");
    assert.equal(snapshot.retainedCount, 1);
    assert.equal(snapshot.plugins.get("placeholderapi").version, "2.12.4-DEV-270");
    assert.equal(snapshot.plugins.get("placeholderapi").stale, true);
    assert.match(formatAttentionMessage(evaluateAttention(snapshot)), /PlaceholderAPI.*version data/i);

    build = { number: 272, artifacts: [{ fileName: "PlaceholderAPI-2.12.4.jar" }] };
    snapshot = await service.refreshUpstream();
    assert.equal(snapshot.errorCount, 0);
    assert.equal(snapshot.retainedCount, 0);
    assert.equal(snapshot.plugins.get("placeholderapi").version, "2.12.4");
    assert.equal(snapshot.plugins.get("placeholderapi").build, 272);
    assert.deepEqual(evaluateAttention(snapshot).failureDetails, []);
  } finally {
    service?.stop();
    await service?.flushPersistence();
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});
