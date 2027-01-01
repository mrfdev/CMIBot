import { setTimeout as delay } from "node:timers/promises";

const TEMPORARY_HTTP_STATUSES = new Set([408, 425, 429]);
const MAX_TRACKED_CIRCUITS = 256;
const REQUEST_GAP_MS = new Map([["spiget", 250], ["spigot", 1_000], ["zrips", 250], ["helpchat", 1_000]]);
const PROVIDERS = new Map([
  ["api.spiget.org", "spiget"],
  ["voxel.shop", "voxel"],
  ["spigotmc.org", "spigot"],
  ["api.spigotmc.org", "spigot"],
  ["fill.papermc.io", "paper"],
  ["zrips.net", "zrips"],
  ["metadata.luckperms.net", "luckperms"],
  ["ci.extendedclip.com", "placeholderapi"],
  ["repo.helpch.at", "helpchat"],
  ["raw.githubusercontent.com", "githubRaw"],
  ["api.github.com", "github"],
]);

export function upstreamProvider(url) {
  const host = new URL(url).hostname.replace(/^www\./, "");
  return PROVIDERS.get(host) ?? host;
}

function defaultSleep(delayMs, signal) {
  return delay(delayMs, undefined, { signal });
}

function normalizePositiveInteger(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    return fallback;
  }
  return Math.min(number, maximum);
}

function normalizeNonNegativeInteger(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    return fallback;
  }
  return Math.min(number, maximum);
}

function isTemporaryHttpStatus(status) {
  return TEMPORARY_HTTP_STATUSES.has(status) || (status >= 500 && status <= 599);
}

export function isRetryableFailureCode(code) {
  return isTemporaryHttpStatus(code) || ["timeout", "network", "dns", "refused", "reset", "cooldown"].includes(code);
}

export class UpstreamHttpError extends Error {
  constructor(status, { retryAfterMs = 0 } = {}) {
    super(`Upstream request failed with HTTP ${status}.`);
    this.name = "UpstreamHttpError";
    this.status = Number(status);
    this.retryAfterMs = normalizeNonNegativeInteger(retryAfterMs, 0);
    this.temporary = isTemporaryHttpStatus(this.status);
  }
}

export class UpstreamCircuitOpenError extends Error {
  constructor() {
    super("The upstream circuit is temporarily open.");
    this.name = "UpstreamCircuitOpenError";
    this.code = "UPSTREAM_CIRCUIT_OPEN";
    this.temporary = true;
  }
}

export function parseRetryAfter(value, nowMs = Date.now()) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) {
    return 0;
  }

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.ceil(Number(trimmed) * 1000));
  }

  const retryAt = Date.parse(trimmed);
  return Number.isFinite(retryAt) ? Math.max(0, retryAt - nowMs) : 0;
}

export function isTemporaryUpstreamError(error) {
  if (typeof error?.temporary === "boolean") {
    return error.temporary;
  }
  if (["AbortError", "TimeoutError", "TypeError"].includes(error?.name)) {
    return true;
  }
  if (
    [
      "ECONNABORTED",
      "ECONNREFUSED",
      "ECONNRESET",
      "EHOSTUNREACH",
      "ENETDOWN",
      "ENETUNREACH",
      "ENOTFOUND",
      "ETIMEDOUT",
    ].includes(error?.code)
  ) {
    return true;
  }

  // This helper wraps only network transport and response-body reads. Unknown
  // errors at that boundary are treated as transient; semantic validation runs
  // after the resilient request and therefore still fails immediately.
  return true;
}

// Only these categories and valid HTTP statuses may leave the check as failure details.
export function upstreamFailureCode(error) {
  if (error instanceof UpstreamCircuitOpenError) return "cooldown";
  if (error instanceof UpstreamHttpError) {
    return Number.isInteger(error.status) && error.status >= 300 && error.status <= 599
      ? error.status
      : "network";
  }
  const code = error?.cause?.code ?? error?.code;
  if (
    ["AbortError", "TimeoutError"].includes(error?.name) ||
    ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(code)
  ) {
    return "timeout";
  }
  if (["ENOTFOUND", "EAI_AGAIN"].includes(code)) return "dns";
  if (code === "ECONNREFUSED") return "refused";
  if (code === "ECONNRESET") return "reset";
  if (error instanceof TypeError || ["ECONNABORTED", "EHOSTUNREACH", "ENETDOWN", "ENETUNREACH"].includes(code)) {
    return "network";
  }
  return "metadata";
}

export function describeFailure(code) {
  switch (code) {
    case "timeout": return "Request timed out";
    case "network": return "Network request failed";
    case "dns": return "DNS lookup failed";
    case "refused": return "Connection refused";
    case "reset": return "Connection reset";
    case "cooldown": return "Checks paused after repeated failures";
    case "metadata": return "No usable version data returned";
    case 401:
    case 403: return `Access denied (HTTP ${code})`;
    case 404: return "Resource not found (HTTP 404)";
    case 429: return "Rate limited (HTTP 429)";
    case 502: return "Bad gateway (HTTP 502)";
    case 503: return "Service unavailable (HTTP 503)";
    case 408:
    case 504:
    case 522:
    case 524: return `Upstream timeout (HTTP ${code})`;
    default:
      if (Number.isInteger(code) && code >= 300 && code <= 599) {
        return `Request failed (HTTP ${code})`;
      }
      return "Version unavailable";
  }
}

function retryReason(error) {
  if (error instanceof UpstreamHttpError) return "http";
  return upstreamFailureCode(error) === "timeout" ? "timeout" : "network";
}

export function createUpstreamResilience(options = {}) {
  const maxAttempts = normalizePositiveInteger(options.maxAttempts, 3, 5);
  const baseDelayMs = normalizeNonNegativeInteger(options.baseDelayMs, 250, 60_000);
  const maxDelayMs = Math.max(
    baseDelayMs,
    normalizeNonNegativeInteger(options.maxDelayMs, 2_000, 60_000),
  );
  const failureThreshold = normalizePositiveInteger(options.failureThreshold, 3, 100);
  const cooldownMs = normalizePositiveInteger(options.cooldownMs, 300_000, 86_400_000);
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const logger = options.logger;
  const metrics = options.metrics;
  const circuits = new Map();
  const pauses = new Map();
  const pending = new Map();
  const nextRequestAt = new Map();
  const recentFailure = new Map();

  function pauseProvider(provider, status, until) {
    pauses.set(provider, { status, until });
    options.onPause?.();
  }

  function getPauses() {
    const active = {};
    for (const provider of PROVIDERS.values()) {
      const pause = pauses.get(provider);
      if (pause?.until > now()) active[provider] = { ...pause };
    }
    return active;
  }

  function restorePauses(saved) {
    for (const provider of PROVIDERS.values()) {
      const { status, until } = saved?.[provider] ?? {};
      if ((status === null || (Number.isInteger(status) && status >= 300 && status <= 599)) &&
          Number.isSafeInteger(until) && until > now() && until > (pauses.get(provider)?.until ?? 0)) {
        pauses.set(provider, { status, until });
      }
    }
  }

  function getCircuit(key) {
    if (circuits.has(key)) {
      return circuits.get(key);
    }
    if (circuits.size >= MAX_TRACKED_CIRCUITS) {
      return null;
    }
    const circuit = {
      state: "closed",
      consecutiveFailures: 0,
      openedAt: 0,
      probeInFlight: false,
    };
    circuits.set(key, circuit);
    return circuit;
  }

  function acquire(circuit) {
    if (!circuit) {
      return true;
    }
    if (circuit.state === "closed") {
      return true;
    }
    if (circuit.state === "open") {
      if (now() - circuit.openedAt < cooldownMs) {
        metrics?.recordUpstreamCircuit?.({ outcome: "rejected" });
        return false;
      }
      circuit.state = "half-open";
      circuit.probeInFlight = false;
      logger?.info?.("versions.circuit_half_opened");
    }
    if (circuit.probeInFlight) {
      metrics?.recordUpstreamCircuit?.({ outcome: "rejected" });
      return false;
    }
    circuit.probeInFlight = true;
    return true;
  }

  function recordSuccess(circuit) {
    if (!circuit) {
      return;
    }
    const recovered = circuit.state !== "closed";
    circuit.state = "closed";
    circuit.consecutiveFailures = 0;
    circuit.openedAt = 0;
    circuit.probeInFlight = false;
    if (recovered) {
      metrics?.recordUpstreamCircuit?.({ outcome: "closed" });
      logger?.info?.("versions.circuit_closed");
    }
  }

  function recordTemporaryFailure(circuit) {
    if (!circuit) {
      return;
    }
    circuit.probeInFlight = false;
    circuit.consecutiveFailures += 1;
    if (circuit.state === "half-open" || circuit.consecutiveFailures >= failureThreshold) {
      circuit.state = "open";
      circuit.openedAt = now();
      metrics?.recordUpstreamCircuit?.({ outcome: "opened" });
      logger?.warn?.("versions.circuit_opened", {
        consecutiveFailures: circuit.consecutiveFailures,
        cooldownMs,
      });
    }
  }

  function calculateDelay(attempt) {
    const exponentialDelay = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1)));
    const boundedRandom = Math.max(0, Math.min(1, Number(random()) || 0));
    const jitteredDelay = Math.round(exponentialDelay * (0.75 + boundedRandom * 0.5));
    return Math.min(maxDelayMs, jitteredDelay);
  }

  async function run(key, operation, provider, { singleAttempt, signal, resource = key }) {
    signal?.throwIfAborted();
    const pause = pauses.get(provider);
    if (pause?.until > now()) {
      if (pause.status === null) throw new UpstreamCircuitOpenError();
      throw new UpstreamHttpError(pause.status, { retryAfterMs: pause.until - now() });
    }
    pauses.delete(provider);
    const circuit = getCircuit(String(key));
    if (!acquire(circuit)) {
      throw new UpstreamCircuitOpenError();
    }

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const gap = REQUEST_GAP_MS.get(provider);
        if (gap) {
          const wait = (nextRequestAt.get(provider) ?? 0) - now();
          if (wait > 0) await sleep(wait, signal);
          nextRequestAt.set(provider, Number(now()) + gap);
        }
        const result = await operation({ attempt });
        recentFailure.delete(provider);
        recordSuccess(circuit);
        return result;
      } catch (error) {
        if (signal?.aborted) {
          recordTemporaryFailure(circuit);
          throw signal.reason;
        }
        // A provider's minimum wait takes precedence over our local retry budget.
        // Defer the check instead of blocking startup or retrying too soon.
        if (error instanceof UpstreamHttpError && (error.status === 429 || error.retryAfterMs > 0)) {
          pauseProvider(provider, error.status, Number(now()) + (error.retryAfterMs || cooldownMs));
          recordTemporaryFailure(circuit);
          throw error;
        }
        const temporary = isTemporaryUpstreamError(error);
        if (!temporary) {
          recentFailure.delete(provider);
          recordSuccess(circuit);
          throw error;
        }
        const sharedSite = REQUEST_GAP_MS.has(provider);
        const unreachable = !(error instanceof UpstreamHttpError) || [408, 504, 522, 524].includes(error.status);
        if (singleAttempt || circuit?.consecutiveFailures || attempt >= maxAttempts || (sharedSite && unreachable)) {
          // A single broken listing should not take down its siblings. Two
          // different failed resources in a row suggest a site-wide outage.
          if (sharedSite) {
            const previous = recentFailure.get(provider);
            const until = Number(now()) + cooldownMs;
            if (previous?.until > now() && previous.resource !== resource) {
              pauseProvider(provider, null, until);
            }
            recentFailure.set(provider, { resource, until });
          }
          recordTemporaryFailure(circuit);
          throw error;
        }

        const delayMs = calculateDelay(attempt);
        metrics?.recordUpstreamRetry?.();
        logger?.warn?.("versions.upstream_retry", {
          attempt,
          delayMs,
          reason: retryReason(error),
          ...(Number.isSafeInteger(error?.status) ? { statusCode: error.status } : {}),
        });
        if (delayMs > 0) {
          await sleep(delayMs, signal);
        }
      }
    }

    throw new Error("Upstream retry loop ended unexpectedly.");
  }

  async function execute(key, operation, options = {}) {
    const { provider } = options;
    if (!provider) return run(key, operation, key, options);
    // Let a response establish a site-wide pause before starting the next request.
    const previous = pending.get(provider) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(() => run(key, operation, provider, options));
    pending.set(provider, task);
    try {
      return await task;
    } finally {
      if (pending.get(provider) === task) pending.delete(provider);
    }
  }

  function getSnapshot() {
    let open = 0;
    let halfOpen = 0;
    for (const circuit of circuits.values()) {
      if (circuit.state === "open") {
        open += 1;
      } else if (circuit.state === "half-open") {
        halfOpen += 1;
      }
    }
    return {
      tracked: circuits.size,
      open,
      halfOpen,
    };
  }

  return {
    execute,
    getSnapshot,
    getPauses,
    restorePauses,
  };
}
