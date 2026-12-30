import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createAttentionMonitor,
  evaluateAttention,
  formatAttentionMessage,
  formatAttentionTestMessage,
} from "../src/attentionMonitor.js";

function makeSnapshot(now) {
  return {
    catalog: {
      generatedAt: new Date(now).toISOString(),
      paper: { version: "26.2", build: 87 },
      plugins: [],
      companions: [],
    },
    paper: null,
    plugins: new Map(),
    companions: new Map(),
    checkedAt: null,
    errorCount: 0,
    retainedCount: 0,
    checkEnabled: false,
  };
}

test("attention messages expose only safe public update labels and versions", () => {
  const now = Date.parse("2026-08-27T12:00:00.000Z");
  const snapshot = makeSnapshot(now - 72 * 60 * 60 * 1000);
  snapshot.checkEnabled = true;
  snapshot.checkedAt = new Date(now - 30 * 60 * 60 * 1000).toISOString();
  snapshot.errorCount = 2;
  snapshot.retainedCount = 1;
  snapshot.catalog.plugins = [
    {
      id: "private-resource-key",
      label: "Public Plugin @everyone *name*",
      version: "0.9.0",
      resourceId: 123,
      resourceUrl: "https://private.example.test/resource/123",
    },
  ];
  snapshot.plugins.set("private-resource-key", {
    version: "1.0.0",
    stale: true,
  });

  const attention = evaluateAttention(snapshot, {
    now,
    cleanDataMaxAgeMs: 48 * 60 * 60 * 1000,
    upstreamMaxAgeMs: 24 * 60 * 60 * 1000,
  });
  const message = formatAttentionMessage(attention, { now });

  assert.equal(attention.needsAttention, true);
  assert.equal(attention.cleanDataStale, true);
  assert.equal(attention.upstreamOverdue, true);
  assert.equal(attention.upstreamFailureCount, 2);
  assert.equal(attention.retainedCount, 1);
  assert.equal(attention.updateCount, 1);
  assert.match(message, /2 upstream checks failed/);
  assert.match(message, /Public Plugin ＠everyone name/);
  assert.match(message, /`0\.9\.0` → `1\.0\.0`/);
  assert.doesNotMatch(
    message,
    /private-resource-key|private\.example|resource\/123|@everyone|\/Users\/|token|secret/i,
  );
});

test("attention messages identify each available tracked update", () => {
  const now = Date.parse("2026-08-27T12:00:00.000Z");
  const snapshot = makeSnapshot(now);
  snapshot.checkEnabled = true;
  snapshot.checkedAt = new Date(now).toISOString();
  snapshot.catalog.plugins = [
    { id: "cmi", label: "CMI", version: "1.0.0", resourceId: 1 },
  ];
  snapshot.catalog.companions = [
    {
      id: "bridge",
      label: "CMI Bridge",
      version: "2.0.0",
      versionSource: { type: "test" },
    },
  ];
  snapshot.paper = { version: "26.2", build: 87 };
  snapshot.plugins.set("cmi", { version: "1.1.0" });
  snapshot.companions.set("bridge", { version: "2.1.0" });

  const attention = evaluateAttention(snapshot, { now });
  const message = formatAttentionMessage(attention, { now });

  assert.equal(attention.updateCount, 2);
  assert.deepEqual(attention.updateDetails, [
    { label: "CMI Bridge", current: "2.0.0", latest: "2.1.0" },
    { label: "CMI", current: "1.0.0", latest: "1.1.0" },
  ]);
  assert.match(message, /2 tracked update\(s\) are available/);
  assert.match(message, /CMI Bridge.*`2\.0\.0` → `2\.1\.0`/);
  assert.match(message, /CMI.*`1\.0\.0` → `1\.1\.0`/);
});

test("manual alert tests are clearly marked and preserve the live incident state", async () => {
  const now = Date.parse("2026-08-27T12:00:00.000Z");
  const snapshot = makeSnapshot(now);
  const messages = [];
  const records = [];
  const monitor = createAttentionMonitor(
    {
      discord: { adminAlertChannelId: "private-channel" },
      versions: { checkIntervalMs: 1 },
    },
    { getSnapshot: () => snapshot },
    {
      now: () => now,
      sendMessage: async (message) => messages.push(message),
      logger: {
        info(event, fields) {
          records.push({ event, fields });
        },
        warn(event, fields) {
          records.push({ event, fields });
        },
      },
    },
  );

  const testResult = await monitor.sendTestAlert();
  assert.equal(testResult.status, "sent");
  assert.match(messages[0], /admin alert test/i);
  assert.match(messages[0], /manual test, not a new incident/i);
  assert.match(formatAttentionTestMessage(testResult.attention, { now }), /data checks are healthy/i);
  assert.equal((await monitor.checkNow()).status, "healthy");
  assert.equal(messages.length, 1);
  assert.deepEqual(records.map((record) => record.event), ["attention.test_sent"]);
});

test("attention monitor deduplicates alerts and sends one recovery", async () => {
  let now = Date.parse("2026-08-27T12:00:00.000Z");
  let snapshot = makeSnapshot(now - 72 * 60 * 60 * 1000);
  const messages = [];
  const records = [];
  const monitor = createAttentionMonitor(
    {
      discord: { adminAlertChannelId: "private-channel" },
      versions: { checkIntervalMs: 12 * 60 * 60 * 1000 },
      attention: {
        cleanDataMaxAgeMs: 48 * 60 * 60 * 1000,
        upstreamMaxAgeMs: 24 * 60 * 60 * 1000,
        reminderMs: 24 * 60 * 60 * 1000,
      },
    },
    { getSnapshot: () => snapshot },
    {
      now: () => now,
      sendMessage: async (message) => messages.push(message),
      logger: {
        info(event, fields) {
          records.push({ event, fields });
        },
        warn(event, fields) {
          records.push({ event, fields });
        },
      },
    },
  );

  assert.equal((await monitor.checkNow()).status, "alerted");
  assert.equal((await monitor.checkNow()).status, "unchanged");
  assert.equal(messages.length, 1);

  snapshot = makeSnapshot(now);
  assert.equal((await monitor.checkNow()).status, "recovered");
  assert.equal((await monitor.checkNow()).status, "healthy");
  assert.equal(messages.length, 2);
  assert.match(messages[1], /recovered/i);
  assert.deepEqual(
    records.map((record) => record.event),
    ["attention.alert_sent", "attention.recovery_sent"],
  );
});

test("restarts share a reminder window, with immediate changes and one recovery", async (t) => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-attention-"));
  t.after(() => fs.rm(workspaceRoot, { recursive: true, force: true }));
  let now = Date.parse("2026-12-30T03:48:00+01:00");
  const snapshot = makeSnapshot(now);
  snapshot.checkEnabled = true;
  snapshot.paper = { ...snapshot.catalog.paper };
  snapshot.catalog.plugins = [{ id: "luckperms", label: "LuckPerms", version: "5.5.98", versionSource: {} }];
  snapshot.plugins.set("luckperms", { version: "5.5.106" });
  const messages = [];
  const restart = (channel = "private-channel", send = async (msg) => messages.push(msg)) => {
    snapshot.catalog.generatedAt = snapshot.checkedAt = new Date(now).toISOString();
    return createAttentionMonitor(
      { workspaceRoot, discord: { guildId: "private-server", adminAlertChannelId: channel }, versions: { checkIntervalMs: 1 } },
      { getSnapshot: () => snapshot },
      { now: () => now, sendMessage: send, logger: { info() {}, warn() {} } },
    );
  };
  assert.equal((await restart().checkNow()).status, "alerted");
  for (const time of ["08:09", "13:29", "14:40"]) {
    now = Date.parse("2026-12-30T" + time + ":00+01:00");
    assert.equal((await restart().checkNow()).status, "unchanged");
  }
  assert.equal(messages.length, 1);
  const state = path.join(workspaceRoot, "logs/attention-state.json");
  assert.equal((await fs.stat(state)).mode & 0o077, 0);
  assert.doesNotMatch(await fs.readFile(state, "utf8"), /private-|luckperms|5\.5\.106/i);
  await restart().sendTestAlert();
  now = Date.parse("2026-12-31T03:48:00+01:00");
  assert.equal((await restart().checkNow()).status, "alerted");
  snapshot.plugins.set("luckperms", { version: "5.5.107" });
  assert.equal((await restart(undefined, async () => { throw new Error(); }).checkNow()).status, "error");
  assert.equal((await restart().checkNow()).status, "alerted");
  assert.equal((await restart("other").checkNow()).status, "alerted");
  snapshot.catalog.plugins[0].version = "5.5.107";
  assert.equal((await restart("other").checkNow()).status, "recovered");
  assert.equal((await restart("other").checkNow()).status, "healthy");
  assert.equal(messages.filter((m) => /recovered/i.test(m)).length, 1);
  await fs.writeFile(state, "{", { mode: 0o600 });
  snapshot.plugins.set("luckperms", { version: "5.5.108" });
  assert.equal((await restart().checkNow()).status, "alerted");
});

test("a different update set sends a fresh alert even when the count is unchanged", async () => {
  const now = Date.parse("2026-08-27T12:00:00.000Z");
  const messages = [];
  const snapshot = makeSnapshot(now);
  snapshot.checkEnabled = true;
  snapshot.checkedAt = new Date(now).toISOString();
  snapshot.paper = { version: "26.2", build: 87 };
  snapshot.catalog.plugins = [
    { id: "first", label: "First Plugin", version: "1.0.0", resourceId: 1 },
  ];
  snapshot.plugins.set("first", { version: "2.0.0" });

  const monitor = createAttentionMonitor(
    {
      discord: { adminAlertChannelId: "private-channel" },
      versions: { checkIntervalMs: 1 },
    },
    { getSnapshot: () => snapshot },
    {
      now: () => now,
      sendMessage: async (message) => messages.push(message),
      logger: { info() {}, warn() {} },
    },
  );

  assert.equal((await monitor.checkNow()).status, "alerted");
  snapshot.catalog.plugins = [
    { id: "second", label: "Second Plugin", version: "1.0.0", resourceId: 2 },
  ];
  snapshot.plugins = new Map([["second", { version: "2.0.0" }]]);
  assert.equal((await monitor.checkNow()).status, "alerted");
  assert.equal(messages.length, 2);
  assert.match(messages[0], /First Plugin/);
  assert.match(messages[1], /Second Plugin/);
});

test("changed sources and reasons alert again while identical failures stay quiet", async () => {
  const now = Date.parse("2026-08-27T12:00:00.000Z");
  const snapshot = makeSnapshot(now);
  snapshot.checkEnabled = true;
  snapshot.checkedAt = snapshot.catalog.generatedAt;
  snapshot.paper = { ...snapshot.catalog.paper };
  snapshot.catalog.plugins = [{ id: "p", label: "Example", version: "1", resourceId: 1 }];
  snapshot.errorCount = 1;
  snapshot.failureReasons = new Map([["plugin:p", "timeout"]]);
  const messages = [];
  const monitor = createAttentionMonitor(
    { discord: { adminAlertChannelId: "private" }, versions: { checkIntervalMs: 1 } },
    { getSnapshot: () => snapshot },
    { now: () => now, sendMessage: async (message) => messages.push(message), logger: { info() {} } },
  );
  assert.equal((await monitor.checkNow()).status, "alerted");
  assert.equal((await monitor.checkNow()).status, "unchanged");
  snapshot.failureReasons.set("plugin:p", "network");
  assert.equal((await monitor.checkNow()).status, "alerted");
  snapshot.plugins.set("p", { version: "1" });
  snapshot.paper = null;
  snapshot.failureReasons = new Map([["paper", "network"]]);
  assert.equal((await monitor.checkNow()).status, "alerted");
  assert.match(messages[0], /Example.*timed out/i);
  assert.match(messages[1], /Example.*network/i);
  assert.match(messages[2], /Paper.*network/i);
  snapshot.paper = { ...snapshot.catalog.paper };
  snapshot.failureReasons.clear();
  snapshot.errorCount = 0;
  assert.equal((await monitor.checkNow()).status, "recovered");
  assert.equal((await monitor.checkNow()).status, "healthy");
});

test("a widespread outage with pending updates fits in one private Discord message", () => {
  const snapshot = makeSnapshot(Date.now());
  snapshot.checkEnabled = true;
  snapshot.checkedAt = snapshot.catalog.generatedAt;
  snapshot.paper = { ...snapshot.catalog.paper };
  snapshot.catalog.plugins = Array.from({ length: 40 }, (_, i) => ({
    id: String(i), label: "Plugin " + i + "X".repeat(45), version: "1".repeat(48), resourceId: i + 1,
  }));
  for (const { id } of snapshot.catalog.plugins) {
    snapshot.plugins.set(id, { version: "2".repeat(48), stale: true, build: Number.MAX_SAFE_INTEGER });
  }
  snapshot.errorCount = snapshot.retainedCount = snapshot.plugins.size;
  const attention = evaluateAttention(snapshot);
  for (const message of [formatAttentionMessage(attention), formatAttentionTestMessage(attention)]) {
    assert.ok(message.length <= 2_000);
    assert.match(message, /40 upstream check/);
    assert.match(message, /40 tracked update/);
    assert.match(message, /additional .*omitted/);
    assert.match(message, /raw errors are omitted/);
  }
});

test("large update sets stay within one Discord message and direct admins to the full list", () => {
  const now = Date.parse("2026-08-27T12:00:00.000Z");
  const snapshot = makeSnapshot(now);
  snapshot.checkEnabled = true;
  snapshot.checkedAt = new Date(now).toISOString();
  snapshot.paper = { version: "26.2", build: 87 };
  snapshot.catalog.plugins = Array.from({ length: 8 }, (_, index) => ({
    id: `plugin-${index}`,
    label: `Tracked Plugin ${index}`,
    version: "1.0.0",
    resourceId: index + 1,
  }));
  snapshot.plugins = new Map(
    snapshot.catalog.plugins.map((plugin) => [plugin.id, { version: "2.0.0" }]),
  );

  const attention = evaluateAttention(snapshot, { now });
  const message = formatAttentionMessage(attention, { now });

  assert.equal(attention.updateCount, 8);
  assert.equal(attention.updateDetails.length, 6);
  assert.match(message, /2 additional update\(s\) omitted/);
  assert.match(message, /\/lookup latest scope:all/);
  assert.ok(message.length <= 2_000);
});

test("attention monitor is disabled without a dedicated private channel", async () => {
  const monitor = createAttentionMonitor(
    {
      discord: { adminAlertChannelId: "" },
      versions: { checkIntervalMs: 1 },
    },
    { getSnapshot: () => null },
  );

  assert.equal((await monitor.checkNow()).status, "disabled");
});

test("attention monitor rejects a destination outside the configured guild without logging IDs", async () => {
  const now = Date.parse("2026-08-27T12:00:00.000Z");
  const records = [];
  const monitor = createAttentionMonitor(
    {
      discord: {
        adminAlertChannelId: "alert-channel",
        guildId: "configured-guild",
      },
      versions: { checkIntervalMs: 1 },
      attention: { cleanDataMaxAgeMs: 1 },
    },
    { getSnapshot: () => makeSnapshot(now - 10_000) },
    {
      now: () => now,
      client: {
        channels: {
          async fetch() {
            return {
              guildId: "different-guild",
              isTextBased: () => true,
              async send() {
                throw new Error("must not send");
              },
            };
          },
        },
      },
      logger: {
        info() {},
        warn(event, fields) {
          records.push({ event, fields });
        },
      },
    },
  );

  assert.equal((await monitor.checkNow()).status, "error");
  assert.deepEqual(records, [
    { event: "attention.check_failed", fields: { errorName: "Error" } },
  ]);
  assert.doesNotMatch(JSON.stringify(records), /alert-channel|configured-guild|different-guild/);
});
