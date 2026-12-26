import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createVersionService,
  formatLatestVersionMessages,
  formatLatestVersions,
  formatPublicLatestVersions,
  formatVersionServiceSummary,
  getVersionAttentionSummary,
} from "../src/versionCatalog.js";
import {
  evaluateAttention,
  formatAttentionMessage,
  formatAttentionTestMessage,
} from "../src/attentionMonitor.js";

const PAPER_API_ROOT = "https://fill.papermc.io/v3/projects/paper";
const SPIGOT_RESOURCE = "https://api.spigotmc.org/simple/0.2/index.php?action=getResource&id=";
const SILENT_LOGGER = { info() {}, warn() {}, error() {} };

function makePaperBuild(version, id, channel, checksumCharacter = "a") {
  const name = `paper-${version}-${id}.jar`;
  const sha256 = checksumCharacter.repeat(64);
  return {
    id,
    channel,
    downloads: {
      "server:default": {
        name,
        checksums: { sha256 },
        url: `https://fill-data.papermc.io/v1/objects/${sha256}/${name}`,
      },
    },
  };
}

function makeConfig(workspaceRoot) {
  return {
    workspaceRoot,
    versions: {
      catalogPath: "versions.json",
      statePath: "logs/upstream-versions.json",
      checkEnabled: false,
      checkIntervalMs: 60_000,
      paperVersion: "26.3",
      paperChannels: ["STABLE"],
      requestTimeoutMs: 1_000,
      retryMaxAttempts: 1,
      retryBaseDelayMs: 0,
      retryMaxDelayMs: 0,
      circuitFailureThreshold: 3,
      circuitCooldownMs: 60_000,
    },
  };
}

function makeCatalog(generatedAt) {
  return {
    schemaVersion: 1,
    generatedAt,
    paper: {
      id: "paper",
      label: "Paper",
      version: "26.3",
      build: 87,
      channel: "STABLE",
    },
    plugins: [],
    companions: [],
  };
}

function makeTrackedCatalog(generatedAt = "generated") {
  return {
    schemaVersion: 1,
    generatedAt,
    paper: {
      id: "paper",
      label: "Paper",
      version: "26.3",
      build: 80,
      channel: "STABLE",
      projectUrl: "https://papermc.io/",
    },
    plugins: [
      {
        id: "cmi",
        label: "CMI",
        version: "0.9.0",
        contextId: "cmi",
        tracked: true,
        resourceId: 3742,
        resourceUrl: "https://example.test/cmi",
      },
      {
        id: "cmilib",
        label: "CMILib",
        version: "0.9.0",
        contextId: null,
        shared: true,
        tracked: true,
        resourceId: 87610,
        resourceUrl: "https://example.test/cmilib",
      },
    ],
    companions: [
      {
        id: "cmi-bungee",
        label: "CMI-Bungee",
        version: "1.0.0",
        resourceUrl: "https://example.test/cmi-bungee",
        versionSource: {
          type: "zrips-listing",
          url: "https://example.test/companions",
          filePrefix: "CMIB",
        },
      },
    ],
  };
}

function makeNetworkConfig(workspaceRoot) {
  const config = makeConfig(workspaceRoot);
  config.versions.checkEnabled = true;
  return config;
}

function createFetchFixture(t) {
  const state = {
    paperBuild: 87,
    paperBuildsByVersion: { "26.4.1": [] },
    cmiVersion: "1.0.0",
    cmilibVersion: "1.0.0",
    residenceVersion: "6.0.3.0",
    companionVersion: "1.0.0",
    failures: new Set(),
    errors: new Map(),
    spigot: new Map(),
    requests: [],
    respond: () => null,
  };

  t.mock.method(globalThis, "fetch", async (input) => {
    const url = String(input);
    state.requests.push(url);
    const response = state.respond(url);
    if (response) return response;
    let key;
    let body;

    if (url.startsWith(`${PAPER_API_ROOT}/versions/`)) {
      const version = decodeURIComponent(url.slice(`${PAPER_API_ROOT}/versions/`.length).split("/")[0]);
      key = version === "26.4.1" ? "paper-next" : "paper";
      body = state.paperBuildsByVersion[version] ?? [{ id: state.paperBuild, channel: "STABLE" }];
    } else if (url.startsWith(SPIGOT_RESOURCE)) {
      const id = Number(url.slice(SPIGOT_RESOURCE.length));
      const result = state.spigot.get(id);
      if (result instanceof Response) return result.clone();
      if (!result) return new Response(null, { status: 404 });
      return Response.json(result);
    } else if (url.includes("/resources/3742/")) {
      key = "cmi";
      body = { name: state.cmiVersion };
    } else if (url.includes("/resources/87610/")) {
      key = "cmilib";
      body = { name: state.cmilibVersion };
    } else if (url.startsWith("https://example.test/residence?")) {
      key = "residence";
      body = [
        '<a href="download.php?file=Residence6.0.1.0.jar">Residence 6.0.1.0</a>',
        `<a href="download.php?file=Residence${state.residenceVersion}.jar">Residence ${state.residenceVersion}</a>`,
      ].join("\n");
    } else if (url.startsWith("https://example.test/companions?")) {
      key = "companion";
      body = `file=CMIB${state.companionVersion}.jar`;
    } else {
      throw new Error(`Unexpected test URL: ${url}`);
    }

    if (state.errors.has(key)) throw state.errors.get(key);
    if (state.failures.has(key) || state.failures.has(url)) {
      throw new Error(`${key} temporarily unavailable`);
    }

    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status: 200,
      headers: {
        "content-type": typeof body === "string" ? "text/plain" : "application/json",
      },
    });
  });

  return state;
}

test("version attention summary reports only privacy-safe resource keys", () => {
  const catalog = makeTrackedCatalog();
  const snapshot = {
    catalog,
    checkEnabled: true,
    paper: { version: "26.3", build: 87, stale: false },
    plugins: new Map([
      ["cmi", { version: "1.0.0", stale: true }],
      ["cmilib", { version: "1.0.0", stale: false }],
    ]),
    companions: new Map(),
  };

  assert.deepEqual(getVersionAttentionSummary(snapshot), {
    updateKeys: ["paper", "plugin:cmi", "plugin:cmilib"],
    unavailableKeys: ["companion:cmi-bungee"],
    staleKeys: ["plugin:cmi"],
  });
});

test("version attention summary is empty when live checks are disabled", () => {
  assert.deepEqual(
    getVersionAttentionSummary({
      catalog: makeTrackedCatalog(),
      checkEnabled: false,
      plugins: new Map(),
      companions: new Map(),
    }),
    {
      updateKeys: [],
      unavailableKeys: [],
      staleKeys: [],
    },
  );
});

test("version checks recover from temporary HTTP failures through the resilience layer", async () => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-version-retry-"));
  const catalogPath = path.join(workspaceRoot, "versions.json");
  const config = makeNetworkConfig(workspaceRoot);
  config.versions.retryMaxAttempts = 3;
  config.versions.retryBaseDelayMs = 10;
  config.versions.retryMaxDelayMs = 20;
  const delays = [];
  let attempts = 0;
  const service = createVersionService(config, {
    random: () => 0.5,
    sleep: async (delayMs) => delays.push(delayMs),
    logger: { info() {}, warn() {}, error() {} },
    async fetch(input) {
      if (input === `${PAPER_API_ROOT}/versions/26.4.1/builds`) {
        return Response.json([]);
      }
      attempts += 1;
      if (attempts < 3) {
        return new Response("unavailable", { status: 503 });
      }
      return Response.json([{ id: 91, channel: "STABLE" }]);
    },
  });

  try {
    await fs.writeFile(catalogPath, JSON.stringify(makeCatalog("generated")), "utf8");
    const snapshot = await service.start();

    assert.equal(snapshot.paper.build, 91);
    assert.equal(snapshot.errorCount, 0);
    assert.equal(attempts, 3);
    assert.deepEqual(delays, [10, 20]);
  } finally {
    service.stop();
    await service.flushPersistence();
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("Spiget requests bypass stale CDN entries on every refresh", async (t) => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-version-cache-bust-"));
  const catalogPath = path.join(workspaceRoot, "versions.json");
  const service = createVersionService(makeNetworkConfig(workspaceRoot));
  const upstream = createFetchFixture(t);

  try {
    await fs.writeFile(catalogPath, JSON.stringify(makeTrackedCatalog()), "utf8");
    await service.start();
    await service.refreshUpstream();

    const cmiRequests = upstream.requests.filter((url) => url.includes("/resources/3742/versions/latest"));
    const cmilibRequests = upstream.requests.filter((url) => url.includes("/resources/87610/versions/latest"));
    assert.equal(cmiRequests.length, 2);
    assert.equal(cmilibRequests.length, 2);
    assert.match(cmiRequests[0], /[?&]cacheBust=\d+-\d+$/);
    assert.match(cmilibRequests[0], /[?&]cacheBust=\d+-\d+$/);
    assert.notEqual(cmiRequests[0], cmiRequests[1]);
    assert.notEqual(cmilibRequests[0], cmilibRequests[1]);
  } finally {
    service.stop();
    await service.flushPersistence();
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("Residence uses the free Zrips listing and appears in latest context output", async (t) => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-version-residence-"));
  const catalogPath = path.join(workspaceRoot, "versions.json");
  const service = createVersionService(makeNetworkConfig(workspaceRoot));
  const upstream = createFetchFixture(t);
  const catalog = makeTrackedCatalog();
  catalog.plugins.push({
    id: "residence",
    label: "Residence",
    version: "6.0.2.4",
    contextId: "residence",
    tracked: true,
    resourceId: 11480,
    resourceUrl: "https://zrips.net/Residence/",
    versionSource: {
      type: "zrips-listing",
      url: "https://example.test/residence",
      filePrefix: "Residence",
    },
  });

  try {
    await fs.writeFile(catalogPath, JSON.stringify(catalog), "utf8");
    const snapshot = await service.start();

    assert.equal(snapshot.plugins.get("residence").version, "6.0.3.0");
    const residenceRequests = upstream.requests.filter((url) =>
      url.startsWith("https://example.test/residence?"),
    );
    assert.equal(residenceRequests.length, 1);
    assert.match(residenceRequests[0], /[?&]cacheBust=\d+-\d+$/);
    assert.equal(upstream.requests.some((url) => url.includes("/resources/11480/")), false);

    const plugin = { id: "residence", label: "Residence" };
    const privateOutput = formatLatestVersions(snapshot, plugin);
    const publicOutput = formatPublicLatestVersions(snapshot, plugin);
    assert.match(privateOutput, /Current context: `Residence`/);
    assert.match(privateOutput, /clean snapshot `6\.0\.2\.4` \| upstream `6\.0\.3\.0` \(\*\*update available\*\*\)/);
    assert.match(privateOutput, /https:\/\/zrips\.net\/Residence\//);
    assert.match(publicOutput, /### Latest Residence, CMILib & Paper Versions/);
    assert.match(publicOutput, /\*\*\[Residence\]\(<https:\/\/zrips\.net\/Residence\/>\):\*\* `6\.0\.3\.0`/);
  } finally {
    service.stop();
    await service.flushPersistence();
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("a version catalog reload stays staged until commit", async () => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-version-"));
  const catalogPath = path.join(workspaceRoot, "versions.json");
  const service = createVersionService(makeConfig(workspaceRoot));

  try {
    await fs.writeFile(catalogPath, JSON.stringify(makeCatalog("old")), "utf8");
    await service.start();

    await fs.writeFile(catalogPath, JSON.stringify(makeCatalog("new")), "utf8");
    const transaction = await service.prepareReload();
    assert.equal(service.getSnapshot().catalog.generatedAt, "old");
    assert.equal(transaction.snapshot.catalog.generatedAt, "new");

    transaction.commit();
    assert.equal(service.getSnapshot().catalog.generatedAt, "new");

    await fs.writeFile(catalogPath, "{}", "utf8");
    await assert.rejects(() => service.prepareReload(), /unsupported schema/i);
    assert.equal(service.getSnapshot().catalog.generatedAt, "new");
  } finally {
    service.stop();
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("a partial upstream failure retains only the affected last-known result", async (t) => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-version-fallback-"));
  const catalogPath = path.join(workspaceRoot, "versions.json");
  const service = createVersionService(makeNetworkConfig(workspaceRoot));
  const upstream = createFetchFixture(t);

  try {
    await fs.writeFile(catalogPath, JSON.stringify(makeTrackedCatalog()), "utf8");
    const initial = await service.start();
    assert.equal(initial.plugins.get("cmi").version, "1.0.0");
    assert.equal(initial.plugins.get("cmi").stale, false);

    upstream.paperBuild = 88;
    upstream.cmilibVersion = "1.1.0";
    upstream.companionVersion = "1.1.0";
    upstream.failures.add("cmi");

    const partial = await service.refreshUpstream();
    assert.equal(partial.paper.build, 88);
    assert.equal(partial.plugins.get("cmilib").version, "1.1.0");
    assert.equal(partial.companions.get("cmi-bungee").version, "1.1.0");
    assert.equal(partial.plugins.get("cmi").version, "1.0.0");
    assert.equal(partial.plugins.get("cmi").stale, true);
    assert.equal(partial.errorCount, 1);
    assert.equal(partial.retainedCount, 1);

    const privateOutput = formatLatestVersions(partial, { id: "cmi", label: "CMI" });
    const publicOutput = formatPublicLatestVersions(partial, { id: "cmi", label: "CMI" });
    assert.match(privateOutput, /last known, refresh unavailable/i);
    assert.match(publicOutput, /last known; live refresh unavailable/i);
    assert.match(formatVersionServiceSummary(partial), /1 last-known result retained/i);

    upstream.failures.clear();
    upstream.cmiVersion = "1.2.0";
    const recovered = await service.refreshUpstream();
    assert.equal(recovered.plugins.get("cmi").version, "1.2.0");
    assert.equal(recovered.plugins.get("cmi").stale, false);
    assert.equal(recovered.errorCount, 0);
    assert.equal(recovered.retainedCount, 0);
  } finally {
    service.stop();
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("a reload transaction retains all matching last-known values during an outage", async (t) => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-version-reload-fallback-"));
  const catalogPath = path.join(workspaceRoot, "versions.json");
  const service = createVersionService(makeNetworkConfig(workspaceRoot));
  const upstream = createFetchFixture(t);

  try {
    await fs.writeFile(catalogPath, JSON.stringify(makeTrackedCatalog("old")), "utf8");
    await service.start();
    upstream.failures = new Set(["paper", "cmi", "cmilib", "companion"]);
    await fs.writeFile(catalogPath, JSON.stringify(makeTrackedCatalog("new")), "utf8");

    const transaction = await service.prepareReload();
    assert.equal(service.getSnapshot().catalog.generatedAt, "old");
    assert.equal(service.getSnapshot().plugins.get("cmi").stale, false);
    assert.equal(transaction.snapshot.catalog.generatedAt, "new");
    assert.equal(transaction.snapshot.paper.build, 87);
    assert.equal(transaction.snapshot.plugins.get("cmi").version, "1.0.0");
    assert.equal(transaction.snapshot.plugins.get("cmilib").version, "1.0.0");
    assert.equal(transaction.snapshot.companions.get("cmi-bungee").version, "1.0.0");
    assert.equal(transaction.snapshot.plugins.get("cmi").stale, true);
    assert.equal(transaction.snapshot.errorCount, 4);
    assert.equal(transaction.snapshot.retainedCount, 4);

    const committed = transaction.commit();
    assert.equal(committed.catalog.generatedAt, "new");
    assert.equal(committed.retainedCount, 4);
    await service.flushPersistence();
  } finally {
    service.stop();
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("last-known upstream values survive a cold restart", async (t) => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-version-persisted-"));
  const catalogPath = path.join(workspaceRoot, "versions.json");
  const statePath = path.join(workspaceRoot, "logs/upstream-versions.json");
  const config = makeNetworkConfig(workspaceRoot);
  const upstream = createFetchFixture(t);
  const firstService = createVersionService(config);
  let secondService = null;

  try {
    await fs.writeFile(catalogPath, JSON.stringify(makeTrackedCatalog()), "utf8");
    const initial = await firstService.start();
    assert.equal(initial.retainedCount, 0);
    await firstService.flushPersistence();
    firstService.stop();

    const persisted = JSON.parse(await fs.readFile(statePath, "utf8"));
    assert.equal(persisted.schemaVersion, 1);
    assert.equal(persisted.paper.build, 87);
    assert.equal(persisted.plugins.cmi.version, "1.0.0");
    assert.equal(persisted.companions["cmi-bungee"].version, "1.0.0");
    assert.equal("stale" in persisted.plugins.cmi, false);
    assert.doesNotMatch(JSON.stringify(persisted), /resourceUrl|discord|token/i);

    upstream.failures = new Set(["paper", "cmi", "cmilib", "companion"]);
    secondService = createVersionService(config);
    const restarted = await secondService.start();

    assert.equal(restarted.paper.build, 87);
    assert.equal(restarted.plugins.get("cmi").version, "1.0.0");
    assert.equal(restarted.plugins.get("cmilib").version, "1.0.0");
    assert.equal(restarted.companions.get("cmi-bungee").version, "1.0.0");
    assert.equal(restarted.errorCount, 4);
    assert.equal(restarted.retainedCount, 4);
    assert.equal(restarted.plugins.get("cmi").stale, true);
    await secondService.flushPersistence();
  } finally {
    firstService.stop();
    secondService?.stop();
    await firstService.flushPersistence();
    if (secondService) {
      await secondService.flushPersistence();
    }
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("primary metadata rejects oversized streams without retrying and refuses redirects", async () => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-version-bounded-"));
  const catalogPath = path.join(workspaceRoot, "versions.json");
  const config = makeNetworkConfig(workspaceRoot);
  config.versions.retryMaxAttempts = 3;
  let calls = 0;
  const optionsSeen = [];
  const service = createVersionService(config, {
    logger: { info() {}, warn() {}, error() {} },
    sleep: async () => {},
    async fetch(input, options) {
      if (input === `${PAPER_API_ROOT}/versions/26.4.1/builds`) {
        return Response.json([]);
      }
      calls += 1;
      optionsSeen.push(options);
      return new Response("x".repeat(1024 * 1024 + 1));
    },
  });

  try {
    await fs.writeFile(catalogPath, JSON.stringify(makeCatalog("generated")), "utf8");
    const snapshot = await service.start();

    assert.equal(snapshot.paper, null);
    assert.equal(snapshot.errorCount, 1);
    assert.equal(calls, 1);
    assert.ok(optionsSeen.every((options) => options.redirect === "error"));
  } finally {
    service.stop();
    await service.flushPersistence();
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("upstream version identifiers reject Discord injection while preserving prereleases", async () => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-version-safe-text-"));
  const catalogPath = path.join(workspaceRoot, "versions.json");
  const statePath = path.join(workspaceRoot, "logs/upstream-versions.json");
  const catalog = makeTrackedCatalog();
  const requests = [];
  const service = createVersionService(makeNetworkConfig(workspaceRoot), {
    logger: { info() {}, warn() {}, error() {} },
    async fetch(input, options) {
      const url = String(input);
      requests.push({ url, options });
      if (url.includes("fill.papermc.io")) {
        return Response.json([{ id: 87, channel: "STABLE" }]);
      }
      if (url.includes("/resources/3742/")) {
        return Response.json({ name: "1.2.3\n**[click](<https://evil.example>)** @everyone" });
      }
      if (url.includes("/resources/87610/")) {
        return Response.json({ name: "1.2.3-rc.1+build_7" });
      }
      if (url.startsWith("https://example.test/companions?")) {
        return new Response("file=CMIB1.1.0.jar");
      }
      throw new Error(`Unexpected test URL: ${url}`);
    },
  });

  try {
    await fs.writeFile(catalogPath, JSON.stringify(catalog), "utf8");
    const snapshot = await service.start();
    await service.flushPersistence();

    assert.equal(snapshot.plugins.has("cmi"), false);
    assert.equal(snapshot.plugins.get("cmilib").version, "1.2.3-rc.1+build_7");
    assert.equal(snapshot.errorCount, 1);
    assert.ok(requests.every((request) => request.options.redirect === "error"));
    assert.doesNotMatch(await fs.readFile(statePath, "utf8"), /evil\.example|@everyone|click/);

    assert.throws(
      () => formatPublicLatestVersions(snapshot, { id: "cmi", label: "CMI" }),
      /currently unavailable/i,
    );

    const poisonedSnapshot = {
      ...snapshot,
      plugins: new Map([
        ["cmi", { version: "1.2.3`\n[click](https://evil.example)", stale: false }],
        ["cmilib", { version: "1.2.3-rc.1+build_7", stale: false }],
      ]),
    };
    assert.throws(
      () => formatPublicLatestVersions(poisonedSnapshot, { id: "cmi", label: "CMI" }),
      /safe version identifier|safe inline version/i,
    );
  } finally {
    service.stop();
    await service.flushPersistence();
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("persisted poison is discarded without losing legitimate last-known siblings", async () => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-version-poisoned-state-"));
  const catalogPath = path.join(workspaceRoot, "versions.json");
  const statePath = path.join(workspaceRoot, "logs/upstream-versions.json");
  const service = createVersionService(makeNetworkConfig(workspaceRoot), {
    logger: { info() {}, warn() {}, error() {} },
    async fetch() {
      throw new TypeError("offline");
    },
    sleep: async () => {},
  });

  try {
    await fs.mkdir(path.dirname(statePath), { recursive: true });
    await fs.writeFile(catalogPath, JSON.stringify(makeTrackedCatalog()), "utf8");
    await fs.writeFile(
      statePath,
      JSON.stringify({
        schemaVersion: 1,
        savedAt: "2026-08-30T00:00:00.000Z",
        paper: { version: "26.3", build: 87, channel: "STABLE" },
        plugins: {
          cmi: { version: "1.0.0`\n# forged" },
          cmilib: { version: "1.0.0" },
        },
        companions: { "cmi-bungee": { version: "1.0.0" } },
      }),
      { mode: 0o600 },
    );

    const snapshot = await service.start();

    assert.equal(snapshot.plugins.has("cmi"), false);
    assert.equal(snapshot.plugins.get("cmilib").version, "1.0.0");
    assert.equal(snapshot.plugins.get("cmilib").stale, true);
    assert.equal(snapshot.companions.get("cmi-bungee").version, "1.0.0");
  } finally {
    service.stop();
    await service.flushPersistence();
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("primary version refreshes use bounded concurrency", async () => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-version-concurrency-"));
  const catalogPath = path.join(workspaceRoot, "versions.json");
  const catalog = makeCatalog("generated");
  catalog.plugins = Array.from({ length: 12 }, (_, index) => ({
    id: `plugin-${index}`,
    label: `Plugin ${index}`,
    version: "1.0.0",
    resourceId: 10_000 + index,
  }));
  let active = 0;
  let peak = 0;
  const service = createVersionService(makeNetworkConfig(workspaceRoot), {
    async fetch(input) {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      if (input === `${PAPER_API_ROOT}/versions/26.4.1/builds`) {
        return Response.json([]);
      }
      return String(input).includes("fill.papermc.io")
        ? Response.json([{ id: 87, channel: "STABLE" }])
        : Response.json({ name: "1.1.0" });
    },
  });

  try {
    await fs.writeFile(catalogPath, JSON.stringify(catalog), "utf8");
    const snapshot = await service.start();

    assert.equal(snapshot.errorCount, 0);
    assert.equal(snapshot.paper.build, 87);
    assert.ok(peak > 1);
    assert.ok(peak <= 4, `expected at most four concurrent fetches, saw ${peak}`);
  } finally {
    service.stop();
    await service.flushPersistence();
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});

async function createPaperFixture(t, versionOptions = {}, dependencies = {}) {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-paper-stable-"));
  const config = makeNetworkConfig(workspaceRoot);
  Object.assign(config.versions, versionOptions);
  const upstream = createFetchFixture(t);
  const catalog = makeTrackedCatalog(new Date().toISOString());
  catalog.paper.version = config.versions.paperVersion;
  catalog.paper.channel = config.versions.paperChannels[0];
  catalog.paper.build = upstream.paperBuild;
  for (const plugin of catalog.plugins) {
    plugin.version = "1.0.0";
  }
  await fs.writeFile(path.join(workspaceRoot, "versions.json"), JSON.stringify(catalog), "utf8");
  const services = [];
  const createService = () => {
    const service = createVersionService(config, { logger: SILENT_LOGGER, sleep: async () => {}, ...dependencies });
    services.push(service);
    return service;
  };
  t.after(async () => {
    for (const service of services) {
      service.stop();
      await service.flushPersistence();
    }
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  });
  return { workspaceRoot, config, upstream, createService, service: createService() };
}

test("a lagging Spiget release is checked against Spigot without doubling healthy checks", async (t) => {
  const { service, upstream } = await createPaperFixture(t);
  upstream.cmiVersion = "0.9.9";
  upstream.spigot.set(3742, { id: 3742, current_version: "1.0.0" });
  const snapshot = await service.start();
  const plugin = { id: "cmi", label: "CMI" };
  assert.equal(snapshot.plugins.get("cmi").version, "1.0.0");
  assert.match(formatLatestVersions(snapshot, plugin), /CMI.*via Spigot/);
  assert.doesNotMatch(formatPublicLatestVersions(snapshot, plugin), /via Spigot/);
  assert.doesNotMatch(formatLatestVersions(snapshot, plugin), /listing behind/);
  assert.doesNotMatch(formatPublicLatestVersions(snapshot, plugin), /listing is behind/);
  assert.deepEqual(upstream.requests.filter((url) => url.startsWith(SPIGOT_RESOURCE)), [SPIGOT_RESOURCE + 3742]);
  upstream.cmiVersion = "1.1.0";
  const newer = await service.refreshUpstream();
  assert.deepEqual(getVersionAttentionSummary(newer).updateKeys, ["plugin:cmi"]);
  assert.equal(upstream.requests.filter((url) => url.startsWith(SPIGOT_RESOURCE)).length, 1);
});

test("a failed primary gets one bounded Spigot check and cannot erase a newer known release", async (t) => {
  const { service, upstream, createService } = await createPaperFixture(t, { retryMaxAttempts: 3 });
  upstream.errors.set("cmi", new DOMException("timeout", "TimeoutError"));
  upstream.spigot.set(3742, { id: 3742, current_version: "1.1.0", description: "x".repeat(1_100_000) });
  const initial = await service.start();
  assert.equal(initial.errorCount, 0);
  assert.equal(initial.plugins.get("cmi").version, "1.1.0");
  assert.deepEqual(getVersionAttentionSummary(initial).updateKeys, ["plugin:cmi"]);
  service.stop();
  await service.flushPersistence();

  upstream.errors.clear();
  upstream.spigot.set(3742, new Response(null, { status: 502 }));
  const restarted = createService();
  const stale = await restarted.start();
  assert.equal(stale.plugins.get("cmi").version, "1.1.0");
  assert.equal(stale.plugins.get("cmi").stale, true);
  assert.match(formatLatestVersions(stale, { id: "cmi", label: "CMI" }), /via Spigot.*last known/);
  assert.deepEqual(getVersionAttentionSummary(stale).updateKeys, ["plugin:cmi"]);
  assert.equal(upstream.requests.filter((url) => url.startsWith(SPIGOT_RESOURCE)).length, 2);

  upstream.cmiVersion = "0.9.9-beta";
  const regression = await restarted.refreshUpstream();
  assert.equal(regression.plugins.get("cmi").version, "1.1.0");
  assert.equal(regression.plugins.get("cmi").stale, true);

  upstream.cmiVersion = "1.2.0";
  const recovered = await restarted.refreshUpstream();
  assert.equal(recovered.plugins.get("cmi").version, "1.2.0");
  assert.equal(recovered.errorCount, 0);
});

test("a failed cross-check cannot regress a matching Spigot confirmation to a lagging feed", async (t) => {
  const { service, upstream } = await createPaperFixture(t);
  upstream.cmiVersion = "0.9.9";
  upstream.spigot.set(3742, { id: 3742, current_version: "1.0.0" });
  const first = await service.start();
  assert.match(formatLatestVersions(first, { id: "cmi", label: "CMI" }), /via Spigot.*lag/i);
  upstream.spigot.set(3742, new Response(null, { status: 503 }));
  const next = await service.refreshUpstream();
  assert.equal(next.plugins.get("cmi").version, "1.0.0");
  assert.equal(next.plugins.get("cmi").stale, true);
  assert.equal(next.failureReasons.get("plugin:cmi"), 503);
});

test("wrong, unsafe or oversized Spigot responses cannot replace a verified release or hide an outage", async (t) => {
  const { service, upstream, workspaceRoot } = await createPaperFixture(t, { circuitFailureThreshold: 100 });
  await service.start();
  upstream.errors.set("cmi", new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }));
  for (const response of [
    { id: 3743, current_version: "2.0.0" },
    { id: 3742, current_version: "2.0.0 @everyone" },
    { id: 3742, current_version: "2.0.0-DEV" },
    { id: 3742, current_version: "0.9.9" },
    { id: 3742, current_version: "2.0.0", description: "x".repeat(2 * 1024 * 1024) },
  ]) {
    upstream.spigot.set(3742, response);
    const snapshot = await service.refreshUpstream();
    assert.equal(snapshot.plugins.get("cmi").version, "1.0.0");
    assert.equal(snapshot.plugins.get("cmi").stale, true);
    assert.equal(snapshot.failureReasons.get("plugin:cmi"), "dns");
    assert.deepEqual(getVersionAttentionSummary(snapshot).updateKeys, []);
  }
  const saved = await fs.readFile(path.join(workspaceRoot, "logs/upstream-versions.json"), "utf8");
  assert.doesNotMatch(saved, /@everyone|description|2\.0\.0|ENOTFOUND/);
});

test("Spiget rate limits cover other plugins, reloads and release notes until Retry-After expires", async (t) => {
  let time = Date.now();
  const { service, upstream } = await createPaperFixture(t, {}, {
    now: () => time, sleep: async (ms) => { time += ms; },
  });
  upstream.cmiVersion = "1.1.0";
  await service.start();
  const requests = [];
  upstream.paperBuild = 88;
  upstream.respond = (input) => {
    if (input.startsWith("https://api.spiget.org/")) {
      requests.push(input);
      if (requests.length === 1) return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
      return Response.json({ name: "1.2.0" });
    }
  };
  const partial = await service.refreshUpstream();
  assert.equal(partial.paper.build, 88);
  assert.equal(partial.retainedCount, 2);
  assert.equal(partial.failureReasons.get("plugin:cmilib"), 429);
  await service.reload();
  await service.getVersionChanges({ id: "cmi", label: "CMI" });
  assert.equal(requests.length, 1);
  time += 120_000;
  const recovered = await service.refreshUpstream();
  assert.equal(recovered.plugins.get("cmilib").version, "1.2.0");
  assert.equal(recovered.retainedCount, 0);
});

test("a server's Retry-After survives restart without storing a URL or error body", async (t) => {
  let time = Date.now();
  const { service, upstream, createService, workspaceRoot } = await createPaperFixture(t, {}, {
    now: () => time, sleep: async (ms) => { time += ms; },
  });
  let calls = 0;
  upstream.paperBuild = 89;
  upstream.respond = (url) => {
    if (url.startsWith(PAPER_API_ROOT + "/versions/")) {
      if (++calls === 1) return new Response("private token", { status: 503, headers: { "Retry-After": "600" } });
    }
  };
  const first = await service.start();
  assert.equal(first.failureReasons.get("paper"), 503);
  service.stop();
  await service.flushPersistence();
  const saved = await fs.readFile(path.join(workspaceRoot, "logs/upstream-versions.json"), "utf8");
  assert.doesNotMatch(saved, /private token|papermc\.io|https?:/);
  const restarted = createService();
  const paused = await restarted.start();
  assert.equal(paused.failureReasons.get("paper"), 503);
  assert.equal(calls, 1);
  time += 600_000;
  assert.equal((await restarted.refreshUpstream()).paper.build, 89);
});

test("two failed endpoints of one plugin cannot pause an unrelated plugin", async (t) => {
  const { service, upstream } = await createPaperFixture(t);
  upstream.cmilibVersion = "1.1.0";
  await service.start();
  upstream.errors.set("cmilib", new TypeError("fetch failed"));
  await service.refreshUpstream();
  await service.getVersionChanges({ id: "cmi", label: "CMI" });
  assert.ok(upstream.requests.some((url) => url.includes("/resources/87610/updates")));
  upstream.cmiVersion = "1.2.0";
  const refreshed = await service.refreshUpstream();
  assert.equal(refreshed.plugins.get("cmi").version, "1.2.0");
});

test("a rate limit encountered by an on-demand changelog persists before the next scan", async (t) => {
  const { service, upstream, createService } = await createPaperFixture(t);
  upstream.cmiVersion = "1.1.0";
  await service.start();
  await service.flushPersistence();
  let hits = 0;
  upstream.respond = (url) => {
    if (url.startsWith("https://api.spiget.org/")) {
      hits++;
      return new Response(null, { status: 429, headers: { "Retry-After": "600" } });
    }
  };
  await service.getVersionChanges({ id: "cmi", label: "CMI" });
  assert.equal(hits, 1);
  service.stop();
  await service.flushPersistence();
  const snapshot = await createService().start();
  assert.equal(hits, 1);
  assert.equal(snapshot.failureReasons.get("plugin:cmi"), 429);
});

test("startup budgets slow checks and lets unrelated providers through while Spiget waits", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { promise: waiting, resolve: started } = Promise.withResolvers();
  const calls = [];
  let slow = true;
  const { service, workspaceRoot } = await createPaperFixture(t, { requestTimeoutMs: 60_000, retryMaxAttempts: 3 }, {
    async fetch(input, { signal }) {
      calls.push(input);
      if (input === `${PAPER_API_ROOT}/versions/26.4.1/builds`) return Response.json([]);
      if (input.startsWith(PAPER_API_ROOT)) return Response.json([{ id: 87, channel: "STABLE" }]);
      if (input.startsWith("https://example.test/")) return new Response("file=CMIB1.0.0.jar");
      if (!slow) return Response.json({ name: "1.0.0" });
      started();
      return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  const file = path.join(workspaceRoot, "versions.json");
  const catalog = JSON.parse(await fs.readFile(file, "utf8"));
  for (let index = 0; index < 6; index++) {
    catalog.plugins.push({ id: `other-${index}`, label: "Other", resourceId: 100 + index, version: "1.0.0" });
  }
  await fs.writeFile(file, JSON.stringify(catalog));
  const loading = service.start();
  await waiting;
  t.mock.timers.tick(35_000);
  const snapshot = await loading;
  assert.equal(snapshot.companions.get("cmi-bungee").version, "1.0.0");
  assert.equal(snapshot.failureReasons.get("plugin:cmi"), "timeout");
  assert.equal(calls.filter((url) => url.includes("spiget.org")).length, 1);
  assert.equal(calls.filter((url) => url.startsWith(SPIGOT_RESOURCE)).length, 0);
  slow = false;
  assert.equal((await service.refreshUpstream()).errorCount, 0);
});

test("one delayed recovery checks only temporary failures and keeps the full scan timestamp", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { service, upstream } = await createPaperFixture(t, { checkIntervalMs: 3_600_000 });
  await service.start();
  upstream.errors.set("companion", new DOMException("timed out", "TimeoutError"));
  upstream.cmilibVersion = "bad version";
  const partial = await service.refreshUpstream();
  assert.equal(partial.errorCount, 2);
  upstream.requests.length = 0;
  upstream.errors.clear();
  upstream.companionVersion = "1.1.0";
  t.mock.timers.tick(899_999);
  assert.deepEqual(upstream.requests, []);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  await service.flushPersistence();
  const recovered = service.getSnapshot();
  assert.equal(recovered.companions.get("cmi-bungee").version, "1.1.0");
  assert.equal(recovered.checkedAt, partial.checkedAt);
  assert.equal(recovered.paper.lastSuccessfulCheckAt, partial.paper.lastSuccessfulCheckAt);
  assert.equal(recovered.errorCount, 1);
  assert.equal(recovered.failureReasons.get("plugin:cmilib"), "metadata");
  t.mock.timers.tick(900_000);
  await new Promise(setImmediate);
  assert.equal(upstream.requests.length, 1);
  assert.match(upstream.requests[0], /companions/);
});

test("overlapping recovery and reload share the pending request for the same resource", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { service, upstream } = await createPaperFixture(t, { checkIntervalMs: 43_200_000 });
  upstream.errors.set("companion", new TypeError("fetch failed"));
  await service.start();
  upstream.errors.clear();
  const waiting = Promise.withResolvers();
  const reloadStarted = Promise.withResolvers();
  let hits = 0;
  upstream.respond = (url) => {
    if (url.includes("/companions?")) {
      if (++hits === 1) return waiting.promise;
      return new Response("file=CMIB1.1.0.jar");
    }
    if (url.startsWith(PAPER_API_ROOT)) reloadStarted.resolve();
  };
  t.mock.timers.tick(900_000);
  await new Promise(setImmediate);
  const reload = service.reload();
  await reloadStarted.promise;
  waiting.resolve(new Response("file=CMIB1.1.0.jar"));
  const updated = await reload;
  assert.equal(hits, 1);
  assert.equal(updated.companions.get("cmi-bungee").version, "1.1.0");
});

test("a delayed refresh cannot overwrite the catalog or state committed by a reload", async (t) => {
  const { service, upstream, workspaceRoot } = await createPaperFixture(t);
  await service.start();
  upstream.paperBuild = 88;
  const reload = await service.prepareReload();
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  upstream.respond = (url) => {
    if (url.endsWith("/versions/26.3/builds")) {
      started.resolve();
      return pending.promise;
    }
  };
  const refresh = service.refreshUpstream();
  await started.promise;
  const committed = reload.commit();
  pending.resolve(Response.json([{ id: 87, channel: "STABLE" }]));
  assert.equal((await refresh).catalog, committed.catalog);
  assert.equal(service.getSnapshot().paper.build, 88);
  await service.flushPersistence();
  const state = JSON.parse(await fs.readFile(path.join(workspaceRoot, "logs/upstream-versions.json"), "utf8"));
  assert.equal(state.paper.build, 88);
});

test("a temporary Paper preview failure recovers without alerting or querying stable again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { service, upstream } = await createPaperFixture(t, { checkIntervalMs: 43_200_000 });
  upstream.errors.set("paper-next", new DOMException("timed out", "TimeoutError"));
  const initial = await service.start();
  assert.equal(evaluateAttention(initial).needsAttention, false);
  upstream.requests.length = 0;
  upstream.errors.clear();
  upstream.paperBuildsByVersion["26.4.1"] = [makePaperBuild("26.4.1", 81, "ALPHA")];
  t.mock.timers.tick(900_000);
  await new Promise(setImmediate);
  await service.flushPersistence();
  const next = service.getSnapshot();
  assert.equal(next.paperNext?.build, 81);
  assert.equal(next.paper.version, "26.3");
  assert.equal(evaluateAttention(next).needsAttention, false);
  assert.deepEqual(upstream.requests, [PAPER_API_ROOT + "/versions/26.4.1/builds"]);
});

test("recovery never spins during an outage and is cancelled by a healthy reload or shutdown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const { service, upstream } = await createPaperFixture(t, { checkIntervalMs: 43_200_000 });
  const fail = () => upstream.errors.set("companion", new TypeError("fetch failed"));
  const advance = async () => {
    t.mock.timers.tick(900_000);
    await new Promise(setImmediate);
    await service.flushPersistence();
  };
  fail();
  await service.start();
  upstream.requests.length = 0;
  await advance();
  await advance();
  assert.equal(upstream.requests.length, 1);
  assert.equal(service.getSnapshot().errorCount, 1);

  await service.refreshUpstream();
  upstream.errors.clear();
  t.mock.timers.tick(60_000); // The third failure opened this resource's circuit.
  await service.reload();
  upstream.requests.length = 0;
  await advance();
  assert.equal(upstream.requests.length, 0);
  assert.equal(service.getSnapshot().errorCount, 0);
  fail();
  await service.refreshUpstream();
  service.stop();
  upstream.requests.length = 0;
  await advance();
  assert.equal(upstream.requests.length, 0);
});

test("admin alerts identify the final failed checks without exposing response or request data", async (t) => {
  const { service, workspaceRoot } = await createPaperFixture(t, { retryMaxAttempts: 3 });
  const privateText = "https://private.example/token @everyone /private/path";
  let attempts = 0;
  globalThis.fetch.mock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === `${PAPER_API_ROOT}/versions/26.4.1/builds`) return Response.json([]);
    if (url.startsWith(PAPER_API_ROOT)) return new Response(privateText, { status: 522 });
    if (url.includes("/resources/3742/")) {
      attempts++;
      throw new DOMException(privateText, "TimeoutError");
    }
    if (url.includes("/resources/87610/")) return Response.json({ name: privateText });
    return new Response(privateText, { status: 429 });
  });
  const snapshot = await service.start();
  await service.flushPersistence();
  assert.equal(attempts, 1, "A shared site timeout should yield to the alternate provider immediately");
  assert.equal(snapshot.errorCount, 4);
  assert.equal(snapshot.retainedCount, 0);
  const attention = evaluateAttention(snapshot);
  const options = { now: Date.parse("2026-12-20T07:02:50.215Z") };
  for (const message of [formatAttentionMessage(attention, options), formatAttentionTestMessage(attention, options)]) {
    assert.match(message, /Paper.*HTTP 522/);
    assert.match(message, /CMI\*\*.*timed out/i);
    assert.match(message, /CMILib.*version data/i);
    assert.match(message, /CMI-Bungee.*rate limit.*429/i);
    assert.doesNotMatch(message, /@everyone|private\.example|\/private\/path|token|3742|87610|plugin:|companion:|https?:|last known/i);
  }
  assert.doesNotMatch(JSON.stringify(attention), /private\.example|token|@everyone/);
  const saved = await fs.readFile(path.join(workspaceRoot, "logs/upstream-versions.json"), "utf8");
  assert.doesNotMatch(saved, /private\.example|token|@everyone|failureReasons/);
});

test("a retained check reports network errors and cooldowns, then clears on recovery", async (t) => {
  let now = Date.now();
  const { service, config, upstream } = await createPaperFixture(t, { circuitFailureThreshold: 1 }, { now: () => now });
  await service.start();
  upstream.errors.set("cmi", new TypeError("fetch failed", {
    cause: { code: "ENOTFOUND", hostname: "private.example" },
  }));
  const failed = await service.refreshUpstream();
  const message = formatAttentionMessage(evaluateAttention(failed));
  assert.match(message, /CMI\*\*.*DNS lookup failed.*1\.0\.0/);
  assert.doesNotMatch(message, /private\.example/);
  upstream.errors.clear();
  const paused = await service.refreshUpstream();
  assert.match(formatAttentionMessage(evaluateAttention(paused)), /CMI\*\*.*paused/i);
  now += config.versions.circuitCooldownMs;
  const healthy = await service.refreshUpstream();
  assert.equal(healthy.errorCount, 0);
  assert.equal(evaluateAttention(healthy).needsAttention, false);
});

test("latest shows one tracked stable Paper release in every scope without public snapshot details", async (t) => {
  const { service, upstream } = await createPaperFixture(t);
  const snapshot = await service.start();
  assert.equal(snapshot.paper.version, "26.3");
  assert.equal(snapshot.paper.build, 87);
  assert.equal(snapshot.paper.channel, "STABLE");
  assert.equal(snapshot.paper.stale, false);
  assert.equal(snapshot.paperNext, null);
  assert.equal(snapshot.paperPreview, undefined);
  assert.equal(snapshot.paperStable, undefined);
  assert.deepEqual(upstream.requests.filter((url) => url.startsWith(PAPER_API_ROOT)), [
    `${PAPER_API_ROOT}/versions/26.3/builds`,
    `${PAPER_API_ROOT}/versions/26.4.1/builds`,
  ]);
  const plugin = { id: "cmi", label: "CMI" };
  for (const scope of ["context", "all"]) {
    const output = formatLatestVersionMessages(snapshot, plugin, scope).join("\n");
    assert.match(output, /upstream `26\.3 build 87 STABLE` \(current\)/);
    assert.equal(output.split("\n").filter((line) => line.startsWith("- **") && line.includes("Paper")).length, 1);
    assert.doesNotMatch(output, /beta|experimental|26\.2|26\.4/i);
  }
  const output = formatPublicLatestVersions(snapshot, plugin);
  assert.match(output, /Paper:\*\* stable `26\.3 build 87`/);
  assert.equal((output.match(/Paper:\*\*/g) ?? []).length, 1);
  assert.doesNotMatch(output, /beta|experimental|26\.2|26\.4|clean snapshot|Clean data generated|Upstream refresh attempted|<t:/i);
  assert.equal(evaluateAttention(snapshot).needsAttention, false);
  assert.deepEqual(getVersionAttentionSummary(snapshot).updateKeys, []);
  assert.equal(snapshot.errorCount, 0);
  const requestCount = upstream.requests.length;
  const changes = await service.getVersionChanges(plugin, "all");
  assert.deepEqual(changes.changes, []);
  assert.equal(upstream.requests.length, requestCount);
});

test("Paper selects the highest valid stable build only within the tracked version", async (t) => {
  const { service, upstream } = await createPaperFixture(t);
  upstream.paperBuildsByVersion["26.3"] = [
    { id: 175, channel: "STABLE" }, { id: 999, channel: "BETA" },
    { id: 1000, channel: "ALPHA" }, { id: -1, channel: "STABLE" },
    { id: "invalid", channel: "STABLE" }, { id: 176, channel: "STABLE" },
    { id: Number.MAX_SAFE_INTEGER + 1, channel: "STABLE" },
  ];
  upstream.paperBuildsByVersion["26.2"] = [{ id: 200, channel: "STABLE" }];
  upstream.paperBuildsByVersion["26.4"] = [{ id: 10, channel: "STABLE" }];
  const snapshot = await service.start();
  assert.equal(snapshot.paper.build, 176);
  assert.equal(snapshot.paper.channel, "STABLE");
  assert.deepEqual(getVersionAttentionSummary(snapshot).updateKeys, ["paper"]);
  assert.deepEqual(upstream.requests.filter((url) => url.startsWith(PAPER_API_ROOT)), [
    `${PAPER_API_ROOT}/versions/26.3/builds`,
    `${PAPER_API_ROOT}/versions/26.4.1/builds`,
  ]);
  assert.match(formatPublicLatestVersions(snapshot, { id: "cmi" }), /stable `26\.3 build 176`/);
});

test("only stable 26.3 is recommended alongside the exact linked 26.4.1 release in private, all-resources and public lookup", async (t) => {
  const { service, upstream } = await createPaperFixture(t);
  const plugin = { id: "cmi", label: "CMI" };
  const stable = makePaperBuild("26.3", 87, "STABLE");
  const preview = makePaperBuild("26.4.1", 90, "BETA");
  upstream.paperBuildsByVersion["26.3"] = [stable];
  upstream.paperBuildsByVersion["26.4"] = [makePaperBuild("26.4", 999, "STABLE")];
  upstream.paperBuildsByVersion["26.4.1"] = [preview, makePaperBuild("26.4.1", 81, "ALPHA")];

  const first = await service.start();
  assert.deepEqual(upstream.requests.filter((url) => url.startsWith(PAPER_API_ROOT)), [
    `${PAPER_API_ROOT}/versions/26.3/builds`,
    `${PAPER_API_ROOT}/versions/26.4.1/builds`,
  ]);
  assert.equal(first.catalog.paper.version, "26.3");
  assert.equal(first.paper.build, 87);
  assert.equal(first.paperNext.version, "26.4.1");
  const line = `- **[Paper](<${preview.downloads["server:default"].url}>):** \`26.4.1 build 90\` BETA (upstream only)`;
  for (const output of [
    formatLatestVersions(first, plugin),
    formatLatestVersionMessages(first, plugin, "all").join("\n"),
    formatPublicLatestVersions(first, plugin),
  ]) {
    assert.ok(output.includes(line));
    assert.ok(output.includes(stable.downloads["server:default"].url));
    assert.equal(output.match(/recommended for Zrips/g)?.length, 1);
    assert.ok(output.indexOf("recommended for Zrips") < output.indexOf(line));
    assert.match(output, /26\.3 build 87/);
    assert.doesNotMatch(output, /update available|26\.4(?!\.1\b)|26\.5/i);
  }
  assert.equal(evaluateAttention(first).needsAttention, false);
  assert.deepEqual((await service.getVersionChanges(plugin, "all")).changes, []);

  for (const [index, channel] of ["ALPHA", "EXPERIMENTAL", "STABLE"].entries()) {
    upstream.paperBuildsByVersion["26.4.1"] = [makePaperBuild("26.4.1", index + 1, channel)];
    const next = await service.refreshUpstream();
    assert.ok(formatPublicLatestVersions(next, plugin).includes(`\`26.4.1 build ${index + 1}\` ${channel}`));
    assert.equal(next.paper.version, "26.3");
    assert.deepEqual(getVersionAttentionSummary(next).updateKeys, []);
  }
});

test("26.4.1 metadata outages retain the matching link and do not affect tracked release health", async (t) => {
  const { service, upstream, createService, workspaceRoot } = await createPaperFixture(t);
  const plugin = { id: "cmi", label: "CMI" };
  const preview = makePaperBuild("26.4.1", 3, "EXPERIMENTAL");
  const url = preview.downloads["server:default"].url;
  upstream.paperBuildsByVersion["26.4.1"] = [preview];
  await service.start();
  service.stop();
  await service.flushPersistence();
  const statePath = path.join(workspaceRoot, "logs/upstream-versions.json");
  assert.equal(JSON.parse(await fs.readFile(statePath, "utf8")).paperNext.downloadUrl, url);

  upstream.failures.add("paper-next");
  const restarted = createService();
  const retained = await restarted.start();
  assert.equal(retained.paperNext.stale, true);
  assert.equal(retained.errorCount, 0);
  assert.equal(retained.retainedCount, 0);
  assert.equal(evaluateAttention(retained).needsAttention, false);
  assert.ok(formatPublicLatestVersions(retained, plugin).includes(url));
  assert.match(formatLatestVersions(retained, plugin), /EXPERIMENTAL \(upstream only\).*last known/);

  upstream.failures.clear();
  upstream.paperBuildsByVersion["26.4.1"] = [
    { ...preview, id: 4, channel: "BETA" }, // URL still points at build 3.
  ];
  const recovered = await restarted.refreshUpstream();
  assert.equal(recovered.paperNext.stale, false);
  const output = formatPublicLatestVersions(recovered, plugin);
  assert.match(output, /Paper:\*\* `26\.4\.1 build 4` BETA/);
  assert.ok(!output.includes(url));
  assert.doesNotMatch(await fs.readFile(statePath, "utf8"), /paper-26\.4\.1-3\.jar/);

  upstream.paperBuildsByVersion["26.4.1"] = [];
  const absent = await restarted.refreshUpstream();
  assert.equal(absent.paperNext, null);
  assert.doesNotMatch(formatPublicLatestVersions(absent, plugin), /26\.4/);
});

test("legacy preview caches cannot bring back a different comparison version during an outage", async (t) => {
  const { upstream, workspaceRoot, createService } = await createPaperFixture(t);
  const statePath = path.join(workspaceRoot, "logs/upstream-versions.json");
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  upstream.failures.add("paper-next");
  for (const version of ["26.4", "26.4-rc-2", "26.4.1-rc-1", "26.4.2", "26.40"]) {
    const paperNext = { version, build: 99, channel: "BETA" };
    await fs.writeFile(statePath, JSON.stringify({ schemaVersion: 1, paperNext }));
    const service = createService();
    const snapshot = await service.start();
    assert.equal(snapshot.paperNext, null);
    assert.doesNotMatch(formatPublicLatestVersions({ ...snapshot, paperNext }, { id: "cmi" }), /26\.4/);
    service.stop();
    await service.flushPersistence();
    assert.equal(JSON.parse(await fs.readFile(statePath, "utf8")).paperNext, undefined);
  }
});

test("Paper unavailability never falls back to another version or a preview", async (t) => {
  const { service, upstream, workspaceRoot } = await createPaperFixture(t);
  const statePath = path.join(workspaceRoot, "logs/upstream-versions.json");
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, JSON.stringify({
    schemaVersion: 1,
    paper: { version: "26.3", build: 174, channel: "BETA" },
    paperStable: { version: "26.2", build: 129, channel: "STABLE" },
    paperPreview: { version: "26.3", build: 174, channel: "BETA" },
  }));
  upstream.paperBuildsByVersion["26.3"] = [{ id: 174, channel: "BETA" }];
  const snapshot = await service.start();
  assert.equal(snapshot.paper, null);
  assert.equal(snapshot.errorCount, 1);
  assert.deepEqual(getVersionAttentionSummary(snapshot).unavailableKeys, ["paper"]);
  const output = formatPublicLatestVersions(snapshot, { id: "cmi" });
  assert.match(output, /Paper:\*\* stable \(upstream unavailable\)/);
  assert.match(output, /26\.3 recommended for Zrips/);
  assert.doesNotMatch(output, /26\.2|BETA|beta|174/);
  await service.flushPersistence();
  const persisted = JSON.parse(await fs.readFile(statePath, "utf8"));
  assert.equal(persisted.paper, null);
  assert.equal(persisted.paperStable, undefined);
  assert.equal(persisted.paperPreview, undefined);
});

test("matching legacy stable history migrates with its exact download during an outage", async (t) => {
  const { service, upstream, workspaceRoot } = await createPaperFixture(t);
  const stable = makePaperBuild("26.3", 175, "STABLE");
  const statePath = path.join(workspaceRoot, "logs/upstream-versions.json");
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, JSON.stringify({
    schemaVersion: 1,
    paper: { version: "26.3", build: 175, channel: "STABLE" },
    paperStable: { version: "26.3", build: 175, channel: "STABLE", downloadUrl: stable.downloads["server:default"].url },
    paperPreview: { version: "26.3", build: 174, channel: "BETA" },
  }));
  upstream.failures.add("paper");
  const snapshot = await service.start();
  assert.equal(snapshot.paper.build, 175);
  assert.equal(snapshot.paper.stale, true);
  assert.equal(snapshot.paper.downloadUrl, stable.downloads["server:default"].url);
  assert.match(formatPublicLatestVersions(snapshot, { id: "cmi" }), /last known; live refresh unavailable/);
  await service.flushPersistence();
  const persisted = JSON.parse(await fs.readFile(statePath, "utf8"));
  assert.equal(persisted.paper.build, 175);
  assert.equal(persisted.paperPreview, undefined);
  assert.equal(persisted.paperStable, undefined);
});

test("Paper outages retain matching stable history and downloads across restart and recover together", async (t) => {
  const { service, createService, upstream, workspaceRoot } = await createPaperFixture(t);
  const stable = makePaperBuild("26.3", 175, "STABLE");
  const stableUrl = stable.downloads["server:default"].url;
  upstream.paperBuildsByVersion["26.3"] = [stable];
  const initial = await service.start();
  service.stop();
  await service.flushPersistence();
  assert.equal(JSON.parse(await fs.readFile(path.join(workspaceRoot, "logs/upstream-versions.json"), "utf8")).paper.downloadUrl, stableUrl);
  upstream.failures.add("paper");
  const restarted = createService();
  const retained = await restarted.start();
  assert.equal(retained.paper.build, 175);
  assert.equal(retained.paper.stale, true);
  assert.equal(retained.paper.lastSuccessfulCheckAt, initial.paper.lastSuccessfulCheckAt);
  assert.ok(formatPublicLatestVersions(retained, { id: "cmi" }).includes(stableUrl));
  assert.match(formatPublicLatestVersions(retained, { id: "cmi" }), /last known; live refresh unavailable/);
  upstream.failures.clear();
  const newer = makePaperBuild("26.3", 176, "STABLE", "b");
  upstream.paperBuildsByVersion["26.3"] = [newer];
  const recovered = await restarted.refreshUpstream();
  assert.equal(recovered.paper.build, 176);
  assert.equal(recovered.paper.stale, false);
  assert.equal(recovered.paper.downloadUrl, newer.downloads["server:default"].url);
  assert.ok(!formatPublicLatestVersions(recovered, { id: "cmi" }).includes(stableUrl));
  upstream.paperBuildsByVersion["26.3"] = [{ id: 177, channel: "STABLE" }];
  const missingLink = await restarted.refreshUpstream();
  assert.equal(missingLink.paper.downloadUrl, undefined);
  assert.match(formatPublicLatestVersions(missingLink, { id: "cmi" }), /Paper:\*\* stable `26\.3 build 177`/);
});

test("missing Paper history and disabled upstream checks remain explicit", async (t) => {
  const { service, createService, upstream, config } = await createPaperFixture(t);
  upstream.failures.add("paper");
  const unavailable = await service.start();
  assert.equal(unavailable.paper, null);
  assert.match(formatPublicLatestVersions(unavailable, { id: "cmi" }), /stable \(upstream unavailable\)/);
  assert.doesNotMatch(formatLatestVersions(unavailable, { id: "cmi" }), /beta|preview/i);
  config.versions.checkEnabled = false;
  const disabled = await createService().start();
  assert.match(formatLatestVersions(disabled, { id: "cmi" }), /upstream checks disabled/);
  assert.throws(() => formatPublicLatestVersions(disabled, { id: "cmi" }), /disabled/);
});

test("malformed or oversized Paper metadata cannot replace matching stable history", async (t) => {
  const { service, upstream } = await createPaperFixture(t, { circuitFailureThreshold: 100 });
  await service.start();
  for (const builds of [{ builds: [] }, [], Array(5001).fill({ id: 999, channel: "STABLE" }), [{ id: "invalid", channel: "STABLE" }]]) {
    upstream.paperBuildsByVersion["26.3"] = builds;
    const snapshot = await service.refreshUpstream();
    assert.equal(snapshot.paper.build, 87);
    assert.equal(snapshot.paper.stale, true);
    assert.equal(snapshot.errorCount, 1);
  }
});

test("Paper reloads remain staged until the version transaction commits", async (t) => {
  const { service, upstream } = await createPaperFixture(t);
  await service.start();
  upstream.paperBuild = 88;
  const discarded = await service.prepareReload();
  assert.equal(discarded.snapshot.paper.build, 88);
  assert.equal(service.getSnapshot().paper.build, 87);
  discarded.discard();
  assert.equal(service.getSnapshot().paper.build, 87);
  const committed = await service.prepareReload();
  committed.commit();
  assert.equal(service.getSnapshot().paper.build, 88);
});

test("public Paper output rejects unsafe, preview, and wrong-version metadata", async (t) => {
  const { service } = await createPaperFixture(t);
  const snapshot = await service.start();
  for (const paper of [
    { version: "26.3` @everyone", build: 175, channel: "STABLE" },
    { version: "26.3", build: "invalid", channel: "STABLE" },
    { version: "26.3", build: 174, channel: "BETA" },
    { version: "26.2", build: 129, channel: "STABLE" },
    { version: "26.4-rc-1", build: 2, channel: "STABLE" },
  ]) {
    assert.throws(() => formatPublicLatestVersions({ ...snapshot, paper }, { id: "cmi" }), /metadata|safe version|safe integer/);
  }
});

test("public Paper links only to the selected stable JAR, even when a newer preview exists", async (t) => {
  const { service, upstream } = await createPaperFixture(t);
  const stable = makePaperBuild("26.3", 175, "STABLE");
  const beta = makePaperBuild("26.3", 176, "BETA", "b");
  upstream.paperBuildsByVersion["26.3"] = [beta, stable];
  const snapshot = await service.start();
  const output = formatPublicLatestVersions(snapshot, { id: "cmi" });
  assert.ok(output.includes(`- **[Paper](<${stable.downloads["server:default"].url}>):** stable ` + "`26.3 build 175`"));
  assert.ok(!output.includes(beta.downloads["server:default"].url));
  assert.equal((output.match(/\[Paper\]/g) ?? []).length, 1);
});

test("unsafe, unofficial and mismatched Paper download URLs never become public links", async (t) => {
  const { service, upstream, workspaceRoot } = await createPaperFixture(t);
  const stable = makePaperBuild("26.3", 87, "STABLE");
  const validUrl = stable.downloads["server:default"].url;
  await service.start();
  for (const url of [
    undefined, null, 42, {}, "",
    validUrl.replace("https:", "http:"),
    validUrl.replace("fill-data.papermc.io", "evil.example"),
    validUrl.replace("fill-data.papermc.io", "fill-data.papermc.io.evil.example"),
    validUrl.replace("fill-data.papermc.io", "user@fill-data.papermc.io"),
    validUrl.replace("fill-data.papermc.io", "fill-data.papermc.io:444"),
    validUrl.replace("paper-26.3-87.jar", "paper-26.3-143.jar"),
    validUrl.replace("paper-26.3-87.jar", "paper-26.3-88.jar"),
    validUrl.replace("/v1/objects/", "/v1/../v1/objects/"),
    validUrl.replace("paper-26.3", "paper-26%2e3"),
    validUrl.replace("a".repeat(64), "not-a-sha256"),
    `${validUrl}?download=latest`, `${validUrl}#fragment`,
    `${validUrl}\n`, `${validUrl}\r\n`, `${validUrl}>)[click](<https://evil.example>) @everyone`,
    "https://fill-data.papermc.io/" + "a".repeat(600),
  ]) {
    upstream.paperBuildsByVersion["26.3"] = [{ ...stable, downloads: { "server:default": { url } } }];
    const snapshot = await service.refreshUpstream();
    assert.equal(snapshot.paper.build, 87);
    assert.equal(snapshot.paper.stale, false);
    assert.equal(snapshot.paper.downloadUrl, undefined);
    const output = formatPublicLatestVersions(snapshot, { id: "cmi", label: "CMI" });
    assert.doesNotMatch(output, /\[Paper\]|evil\.example|@everyone|fill-data/);
    const poisoned = { ...snapshot, paper: { ...snapshot.paper, downloadUrl: url } };
    assert.doesNotMatch(formatPublicLatestVersions(poisoned, { id: "cmi", label: "CMI" }), /\[Paper\]|evil\.example|@everyone|fill-data/);
    assert.doesNotMatch(await fs.readFile(path.join(workspaceRoot, "logs/upstream-versions.json"), "utf8"), /downloadUrl|evil\.example|@everyone/);
  }
});

test("persisted Paper download links are revalidated without discarding safe version history", async (t) => {
  const { service, upstream, workspaceRoot } = await createPaperFixture(t);
  const statePath = path.join(workspaceRoot, "logs/upstream-versions.json");
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, JSON.stringify({
    schemaVersion: 1,
    paper: { version: "26.3", build: 87, channel: "STABLE", downloadUrl: "https://evil.example/download.jar" },
    plugins: {}, companions: {},
  }), { mode: 0o600 });
  upstream.failures.add("paper");
  const snapshot = await service.start();
  await service.flushPersistence();
  assert.equal(snapshot.paper.build, 87);
  assert.equal(snapshot.paper.downloadUrl, undefined);
  const output = formatPublicLatestVersions(snapshot, { id: "cmi", label: "CMI" });
  assert.match(output, /last known; live refresh unavailable/);
  assert.doesNotMatch(output, /\[Paper\]|evil\.example|fill-data/);
  assert.doesNotMatch(await fs.readFile(statePath, "utf8"), /downloadUrl|evil\.example|fill-data/);
});
