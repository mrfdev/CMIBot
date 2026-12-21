import assert from "node:assert/strict";
import test from "node:test";
import {
  createUpstreamResilience,
  parseRetryAfter,
  UpstreamCircuitOpenError,
  UpstreamHttpError,
} from "../src/upstreamResilience.js";

test("temporary failures retry with bounded exponential backoff", async () => {
  const delays = [];
  const events = [];
  let attempts = 0;
  let retries = 0;
  const resilience = createUpstreamResilience({
    maxAttempts: 3,
    baseDelayMs: 100,
    maxDelayMs: 500,
    failureThreshold: 3,
    cooldownMs: 1_000,
    random: () => 0.5,
    sleep: async (delayMs) => delays.push(delayMs),
    logger: {
      warn(event, fields) {
        events.push({ event, fields });
      },
    },
    metrics: {
      recordUpstreamRetry() {
        retries += 1;
      },
    },
  });

  const result = await resilience.execute("resource", async () => {
    attempts += 1;
    if (attempts < 3) {
      throw new TypeError("temporary transport failure");
    }
    return "ok";
  });

  assert.equal(result, "ok");
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [100, 200]);
  assert.equal(retries, 2);
  assert.deepEqual(
    events.map(({ event, fields }) => ({ event, ...fields })),
    [
      { event: "versions.upstream_retry", attempt: 1, delayMs: 100, reason: "network" },
      { event: "versions.upstream_retry", attempt: 2, delayMs: 200, reason: "network" },
    ],
  );
  assert.doesNotMatch(JSON.stringify(events), /temporary transport failure|resource/);
});

test("permanent HTTP responses fail immediately without opening a circuit", async () => {
  let attempts = 0;
  const resilience = createUpstreamResilience({
    maxAttempts: 3,
    baseDelayMs: 0,
    maxDelayMs: 0,
    failureThreshold: 1,
    cooldownMs: 1_000,
  });

  await assert.rejects(
    resilience.execute("resource", async () => {
      attempts += 1;
      throw new UpstreamHttpError(404);
    }),
    UpstreamHttpError,
  );

  assert.equal(attempts, 1);
  assert.equal(resilience.getSnapshot().open, 0);
});

test("a resource circuit opens, skips calls during cooldown, and closes after one probe", async () => {
  let currentTime = 10_000;
  let operationCalls = 0;
  const circuitOutcomes = [];
  const resilience = createUpstreamResilience({
    maxAttempts: 1,
    failureThreshold: 2,
    cooldownMs: 1_000,
    now: () => currentTime,
    metrics: {
      recordUpstreamCircuit({ outcome }) {
        circuitOutcomes.push(outcome);
      },
    },
  });
  const fail = () => {
    operationCalls += 1;
    throw new TypeError("offline");
  };

  await assert.rejects(resilience.execute("resource", fail), TypeError);
  await assert.rejects(resilience.execute("resource", fail), TypeError);
  assert.equal(resilience.getSnapshot().open, 1);

  await assert.rejects(resilience.execute("resource", fail), UpstreamCircuitOpenError);
  assert.equal(operationCalls, 2);
  assert.equal(
    await resilience.execute("unrelated-resource", async () => "still healthy"),
    "still healthy",
  );

  currentTime += 1_000;
  assert.equal(await resilience.execute("resource", async () => {
    operationCalls += 1;
    return "recovered";
  }), "recovered");

  assert.equal(operationCalls, 3);
  assert.equal(resilience.getSnapshot().open, 0);
  assert.deepEqual(circuitOutcomes, ["opened", "rejected", "closed"]);
});

test("Retry-After supports seconds and dates and is never shortened to the local delay cap", async () => {
  const now = Date.parse("2026-08-27T10:00:00.000Z");
  assert.equal(parseRetryAfter("1.5", now), 1_500);
  assert.equal(parseRetryAfter("Wed, 27 Aug 2026 10:00:03 GMT", now), 3_000);
  assert.equal(parseRetryAfter("invalid", now), 0);

  const delays = [];
  let attempts = 0;
  let time = now;
  const resilience = createUpstreamResilience({
    maxAttempts: 2,
    now: () => time,
    baseDelayMs: 100,
    maxDelayMs: 500,
    failureThreshold: 3,
    cooldownMs: 1_000,
    random: () => 0.5,
    sleep: async (delayMs) => delays.push(delayMs),
  });

  const check = () => resilience.execute("resource", async () => {
    attempts += 1;
    if (attempts === 1) {
      throw new UpstreamHttpError(429, { retryAfterMs: 30_000 });
    }
    return "ok";
  });

  await assert.rejects(check(), { status: 429 });
  time += 29_999;
  await assert.rejects(check(), { status: 429 });
  assert.equal(attempts, 1);
  assert.deepEqual(delays, []);
  time += 1;
  assert.equal(await check(), "ok");
});

test("a rate limit stops queued checks for that provider and leaves other sites running", async () => {
  let time = 10_000;
  const resilience = createUpstreamResilience({
    now: () => time, maxAttempts: 3, cooldownMs: 60_000, sleep: async (ms) => { time += ms; },
  });
  let requests = 0;
  const fetch = async () => {
    requests++;
    if (requests === 1) throw new UpstreamHttpError(429);
    return "available";
  };
  const first = resilience.execute("cmi", fetch, { provider: "spiget" });
  const next = resilience.execute("cmilib", fetch, { provider: "spiget" });
  await Promise.all([assert.rejects(first, { status: 429 }), assert.rejects(next, { status: 429 })]);
  assert.equal(requests, 1);
  assert.equal(await resilience.execute("paper", fetch, { provider: "paper" }), "available");
  time += 60_000;
  assert.equal(await resilience.execute("cmilib", fetch, { provider: "spiget" }), "available");
});

test("back-to-back requests and retries to a shared site are paced independently of other providers", async () => {
  let time = 0;
  const resilience = createUpstreamResilience({
    now: () => time, maxAttempts: 2, baseDelayMs: 0, sleep: async (ms) => { time += ms; },
  });
  const starts = [];
  const check = async () => {
    starts.push(time);
    if (starts.length === 2) throw new UpstreamHttpError(502);
  };
  await Promise.all(["a", "b", "c"].map((id) => resilience.execute(id, check, { provider: "spiget" })));
  assert.deepEqual(starts, [0, 250, 500, 750]);
  await resilience.execute("backup", check, { provider: "spigot" });
  await resilience.execute("next", check, { provider: "spigot" });
  assert.deepEqual(starts.slice(-2), [750, 1750]);
});

test("a shared site that times out for multiple resources gets a break before the next probe", async () => {
  let time = 0;
  const resilience = createUpstreamResilience({
    now: () => time, maxAttempts: 3, cooldownMs: 300_000, sleep: async (ms) => { time += ms; },
  });
  let requests = 0;
  const check = () => {
    requests++;
    throw new DOMException("connection timed out", "TimeoutError");
  };
  const site = { provider: "zrips" };
  const results = await Promise.allSettled(["a", "b", "c", "d", "e"].map((id) => resilience.execute(id, check, site)));
  assert.equal(requests, 2);
  assert.equal(results[0].reason.name, "TimeoutError");
  assert.equal(results[1].reason.name, "TimeoutError");
  assert.equal(results[2].reason.code, "UPSTREAM_CIRCUIT_OPEN");
  time += 300_000;
  assert.equal(await resilience.execute("a", async () => "recovered", site), "recovered");
});
