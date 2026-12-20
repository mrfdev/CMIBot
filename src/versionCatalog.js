import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { serviceLogger } from "./logger.js";
import { validateVersionCatalog } from "./startupValidation.js";
import { createVersionChangesService } from "./versionChanges.js";
import {
  comparePluginRelease,
  compareVersions,
  formatPluginRelease,
} from "./versionComparison.js";
import {
  createUpstreamResilience,
  parseRetryAfter,
  upstreamFailureCode,
  UpstreamHttpError,
} from "./upstreamResilience.js";
import {
  MAX_UPSTREAM_RESPONSE_BYTES,
  readBoundedResponseJson,
  readBoundedResponseText,
} from "./upstreamResponse.js";
import {
  formatInlineVersion,
  normalizeVersionIdentifier,
  tryNormalizeVersionIdentifier,
} from "./versionSafety.js";

const SPIGET_API_ROOT = "https://api.spiget.org/v2";
const PAPER_API_ROOT = "https://fill.papermc.io/v3/projects/paper";
const PAPER_RELEASE_VERSION = /^\d+\.\d+(?:\.\d+)?$/;
const NEXT_PAPER_VERSION_PATTERN = /^26\.4(?:\.\d+)?(?:-[A-Za-z0-9][A-Za-z0-9._+-]*)?$/;
const MAX_NEXT_PAPER_VERSIONS = 8;
const PERSISTED_STATE_SCHEMA_VERSION = 1;
const MAX_PERSISTED_STATE_BYTES = 1024 * 1024;
const MAX_PRIMARY_FETCH_CONCURRENCY = 4;
const MAX_PROVIDER_ITEMS = 5_000;
const DISPLAY_ORDER = [
  "paper",
  "cmi",
  "cmilib",
  "jobs",
  "residence",
  "trademe",
  "svis",
  "mfm",
  "tryme",
  "bottledexp",
  "luckperms",
  "placeholderapi",
  "vault",
];

function formatDiscordTimestamp(value, style = "R") {
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) {
    return "unknown";
  }
  return `<t:${Math.floor(timestamp / 1000)}:${style}>`;
}

function linkedLabel(label, url) {
  return url ? `[${label}](<${url}>)` : label;
}

function paperDownloadUrl(value, version, build) {
  if (typeof value !== "string" || value.length > 512) {
    return null;
  }
  // Accept only Fill's immutable official object URL for this exact Paper build.
  // A missing or unsafe link must not hide an otherwise valid version result.
  const match = value.match(/^https:\/\/fill-data\.papermc\.io\/v1\/objects\/[0-9a-f]{64}\/(paper-[A-Za-z0-9._+-]+\.jar)$/);
  return match?.[0] === value && match[1] === `paper-${version}-${build}.jar` ? value : null;
}

function withPaperDownload(record, value) {
  const downloadUrl = paperDownloadUrl(value, record.version, record.build);
  return downloadUrl ? { ...record, downloadUrl } : record;
}

function isNextPaperVersion(version) {
  return Boolean(tryNormalizeVersionIdentifier(version) && NEXT_PAPER_VERSION_PATTERN.test(version));
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseZripsListingVersion(content, source, label) {
  const pattern = new RegExp(
    `file=${escapeRegex(source.filePrefix)}([0-9]+(?:\\.[0-9]+)+)\\.jar`,
    "gi",
  );
  let latestVersion = null;
  for (const match of content.matchAll(pattern)) {
    const candidate = normalizeVersionIdentifier(match[1], `${label} version`);
    if (latestVersion == null || compareVersions(candidate, latestVersion) > 0) {
      latestVersion = candidate;
    }
  }
  if (latestVersion == null) {
    throw new Error(`${label} returned no downloadable version.`);
  }
  return {
    version: latestVersion,
  };
}

function normalizeBuild(value, label = "Upstream build") {
  const build = Number(value);
  if (!Number.isSafeInteger(build) || build < 0) {
    throw new Error(`${label} must be a non-negative safe integer.`);
  }
  return build;
}

function normalizeChannel(value, label = "Upstream channel") {
  if (typeof value !== "string" || !/^[A-Z0-9][A-Z0-9_-]{0,15}$/.test(value)) {
    throw new Error(`${label} must be a safe channel identifier.`);
  }
  return value;
}

async function settleWithConcurrency(tasks, maximumConcurrency) {
  const results = new Array(tasks.length);
  let cursor = 0;

  async function worker() {
    while (cursor < tasks.length) {
      const index = cursor;
      cursor += 1;
      try {
        results[index] = { status: "fulfilled", value: await tasks[index]() };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }

  const workerCount = Math.min(maximumConcurrency, tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function countRetainedUpstreams(snapshot) {
  return (
    (snapshot.paper?.stale ? 1 : 0) +
    [...snapshot.plugins.values()].filter((entry) => entry.stale).length +
    [...snapshot.companions.values()].filter((entry) => entry.stale).length
  );
}

function formatFreshnessSuffix(upstream) {
  return upstream?.stale ? "; **last known, refresh unavailable**" : "";
}

export function getVersionAttentionSummary(snapshot) {
  if (!snapshot?.catalog || !snapshot.checkEnabled) {
    return {
      updateKeys: [],
      unavailableKeys: [],
      staleKeys: [],
    };
  }

  const updateKeys = [];
  const unavailableKeys = [];
  const staleKeys = [];
  const { catalog } = snapshot;

  if (!snapshot.paper?.build) {
    unavailableKeys.push("paper");
  } else {
    if (snapshot.paper.stale) {
      staleKeys.push("paper");
    }
    const sameVersion = String(catalog.paper.version) === String(snapshot.paper.version);
    const comparison = sameVersion
      ? Number(catalog.paper.build ?? 0) - Number(snapshot.paper.build)
      : compareVersions(catalog.paper.version, snapshot.paper.version);
    if (comparison < 0) {
      updateKeys.push("paper");
    }
  }

  for (const plugin of (catalog.plugins ?? []).filter(
    (entry) => entry.resourceId || entry.versionSource,
  )) {
    const upstream = snapshot.plugins?.get(plugin.id);
    if (!upstream?.version) {
      unavailableKeys.push(`plugin:${plugin.id}`);
      continue;
    }
    if (upstream.stale) {
      staleKeys.push(`plugin:${plugin.id}`);
    }
    if (comparePluginRelease(plugin, upstream) < 0) {
      updateKeys.push(`plugin:${plugin.id}`);
    }
  }

  for (const companion of (catalog.companions ?? []).filter((entry) => entry.versionSource)) {
    const upstream = snapshot.companions?.get(companion.id);
    if (!upstream?.version) {
      unavailableKeys.push(`companion:${companion.id}`);
      continue;
    }
    if (upstream.stale) {
      staleKeys.push(`companion:${companion.id}`);
    }
    if (companion.version && compareVersions(companion.version, upstream.version) < 0) {
      updateKeys.push(`companion:${companion.id}`);
    }
  }

  return {
    updateKeys: updateKeys.sort(),
    unavailableKeys: unavailableKeys.sort(),
    staleKeys: staleKeys.sort(),
  };
}

function hasNewerVerifiedPluginRelease(plugin, upstream) {
  const verifiedVersion = normalizeVersionIdentifier(plugin.version, "Clean snapshot version");
  const upstreamVersion = normalizeVersionIdentifier(upstream.version);
  // Only compare plain release numbers here; development/prerelease artifacts
  // must not silently displace a published release in upgrade recommendations.
  const releaseNumber = /^\d+(?:\.\d+)+$/;
  return releaseNumber.test(verifiedVersion)
    && releaseNumber.test(upstreamVersion)
    && compareVersions(verifiedVersion, upstreamVersion) > 0;
}

function formatPluginVersionLine(plugin, upstream, checkEnabled) {
  const label = linkedLabel(plugin.label, plugin.resourceUrl || plugin.website);
  const prefix = `- **${label}:** clean snapshot ${formatInlineVersion(formatPluginRelease(plugin.version, plugin.build), "Clean snapshot version")}`;

  if (!plugin.resourceId && !plugin.versionSource) {
    return `${prefix} (snapshot only)`;
  }
  if (!checkEnabled) {
    return `${prefix} (upstream checks disabled)`;
  }
  if (!upstream?.version) {
    return `${prefix} (upstream unavailable)`;
  }

  const safeUpstream = {
    ...upstream,
    version: normalizeVersionIdentifier(upstream.version),
    ...(upstream.build != null ? { build: normalizeBuild(upstream.build) } : {}),
  };
  if (hasNewerVerifiedPluginRelease(plugin, safeUpstream)) {
    return `- **${label}:** latest known ${formatInlineVersion(formatPluginRelease(plugin.version, plugin.build), "Verified release")} (verified clean snapshot) | upstream ${formatInlineVersion(formatPluginRelease(safeUpstream.version, safeUpstream.build), "Upstream version")} (listing behind verified release${formatFreshnessSuffix(safeUpstream)})`;
  }
  const comparison = comparePluginRelease(plugin, safeUpstream);
  const status = comparison === 0 ? "current" : comparison < 0 ? "**update available**" : "snapshot newer than upstream listing";
  return `${prefix} | upstream ${formatInlineVersion(formatPluginRelease(safeUpstream.version, safeUpstream.build), "Upstream version")} (${status}${formatFreshnessSuffix(safeUpstream)})`;
}

function formatPaperVersionLine(paper, upstream, checkEnabled) {
  const label = linkedLabel(paper.label, paper.projectUrl);
  const localBuild = paper.build == null ? "unknown" : paper.build;
  const localChannel = paper.channel && paper.channel !== "unknown" ? ` ${paper.channel}` : "";
  const prefix = `- **${label}:** clean snapshot ${formatInlineVersion(`${paper.version} build ${localBuild}${localChannel}`, "Clean Paper version")}`;

  if (!checkEnabled) {
    return `${prefix} (upstream checks disabled)`;
  }
  if (!upstream?.build) {
    return `${prefix} (upstream unavailable)`;
  }

  const upstreamVersion = normalizeVersionIdentifier(upstream.version, "Upstream Paper version");
  const upstreamBuild = normalizeBuild(upstream.build, "Upstream Paper build");
  const upstreamChannel = normalizeChannel(upstream.channel, "Upstream Paper channel");
  const localMatchesVersion = String(paper.version) === upstreamVersion;
  const comparison = localMatchesVersion ? Number(localBuild) - upstreamBuild : compareVersions(paper.version, upstreamVersion);
  const status = comparison === 0 ? "current" : comparison < 0 ? "**update available**" : "snapshot newer than upstream listing";
  return `${prefix} | upstream ${formatInlineVersion(`${upstreamVersion} build ${upstreamBuild} ${upstreamChannel}`, "Upstream Paper version")} (${status}${formatFreshnessSuffix(upstream)})`;
}

function formatCompanionVersionLine(companion, upstream, checkEnabled) {
  const label = linkedLabel(companion.label, companion.resourceUrl);
  const local = companion.version
    ? `local artifact ${formatInlineVersion(companion.version, "Local companion version")}`
    : "not stored locally";
  const prefix = `- **${label}:** ${local}`;

  if (!checkEnabled) {
    return `${prefix} (upstream checks disabled)`;
  }
  if (!upstream?.version) {
    return `${prefix} (upstream unavailable)`;
  }
  const upstreamVersion = normalizeVersionIdentifier(upstream.version);
  if (!companion.version) {
    return `${prefix} | upstream ${formatInlineVersion(upstreamVersion, "Upstream companion version")} (upstream only${formatFreshnessSuffix(upstream)})`;
  }

  const comparison = compareVersions(companion.version, upstreamVersion);
  const status = comparison === 0 ? "current" : comparison < 0 ? "**update available**" : "local artifact newer than upstream listing";
  return `${prefix} | upstream ${formatInlineVersion(upstreamVersion, "Upstream companion version")} (${status}${formatFreshnessSuffix(upstream)})`;
}

function formatPublicPluginVersionLine(plugin, upstream, verifiedNewer) {
  const label = linkedLabel(plugin.label, plugin.resourceUrl || plugin.website);
  const version = verifiedNewer ? plugin.version : upstream.version;
  const source = verifiedNewer ? " (verified release; upstream listing is behind)" : "";
  const freshness = upstream.stale
    ? verifiedNewer ? " **(upstream refresh unavailable)**" : " **(last known; live refresh unavailable)**"
    : "";
  return `- **${label}:** ${formatInlineVersion(normalizeVersionIdentifier(version), "Latest known version")}${source}${freshness}`;
}

function formatPublicPaperVersionLine(snapshot) {
  const upstream = snapshot.paper;
  if (!upstream) {
    return `- **Paper:** stable (${snapshot.checkedAt ? "upstream unavailable" : "check pending"})`;
  }
  const version = normalizeVersionIdentifier(upstream.version, "Public Paper version");
  const build = normalizeBuild(upstream.build, "Public Paper build");
  const channel = normalizeChannel(upstream.channel, "Public Paper channel");
  if (channel !== "STABLE" || !PAPER_RELEASE_VERSION.test(version) || version !== snapshot.catalog.paper.version) {
    throw new Error("Paper release metadata does not match its channel.");
  }
  const freshness = upstream.stale ? " **(last known; live refresh unavailable)**" : "";
  const downloadLabel = linkedLabel("Paper", paperDownloadUrl(upstream.downloadUrl, version, build));
  return `- **${downloadLabel}:** stable ${formatInlineVersion(`${version} build ${build}`, "Public Paper version")}${freshness}`;
}

function formatNextPaperVersionLine(snapshot) {
  const paper = snapshot.paperNext;
  if (!snapshot.checkEnabled || snapshot.catalog.paper.version !== "26.3" || !isNextPaperVersion(paper?.version)) {
    return null;
  }

  const { version, build, channel } = paper;
  const release = formatInlineVersion(`${version} build ${normalizeBuild(build)}`);
  const label = linkedLabel("Paper 26.4", paperDownloadUrl(paper.downloadUrl, version, build));
  const freshness = paper.stale ? " **(last known; live refresh unavailable)**" : "";
  return `- **${label}:** ${release} ${normalizeChannel(channel)} (upstream only)${freshness}`;
}

function orderPlugins(plugins) {
  const order = new Map(DISPLAY_ORDER.map((id, index) => [id, index]));
  return [...plugins].sort((left, right) => {
    const leftOrder = order.get(left.id) ?? Number.MAX_SAFE_INTEGER;
    const rightOrder = order.get(right.id) ?? Number.MAX_SAFE_INTEGER;
    return leftOrder - rightOrder || left.label.localeCompare(right.label);
  });
}

export function formatLatestVersions(snapshot, plugin, scope = "context") {
  if (!snapshot.catalog) {
    return "The clean-server version catalog is not available yet. Run `npm run refresh:data` first.";
  }

  const { catalog } = snapshot;
  const paperLines = [formatPaperVersionLine(catalog.paper, snapshot.paper, snapshot.checkEnabled)];
  const nextPaperLine = formatNextPaperVersionLine(snapshot);
  if (nextPaperLine) {
    paperLines.push(nextPaperLine);
  }
  const lines = [
    "### Latest Versions",
    scope === "all" ? "Scope: `all tracked resources`" : `Current context: \`${plugin.label}\``,
  ];

  if (scope === "all") {
    const allPlugins = orderPlugins(catalog.plugins);
    const zripsPlugins = allPlugins.filter((entry) => entry.tracked);
    const thirdPartyPlugins = allPlugins.filter((entry) => !entry.tracked);

    lines.push("", "**Zrips plugin resources:**");
    for (const entry of zripsPlugins) {
      lines.push(formatPluginVersionLine(entry, snapshot.plugins.get(entry.id), snapshot.checkEnabled));
    }

    lines.push("", "**CMI companion resources:**");
    for (const companion of catalog.companions) {
      lines.push(formatCompanionVersionLine(companion, snapshot.companions.get(companion.id), snapshot.checkEnabled));
    }

    lines.push("", "**Paper and third-party resources:**");
    lines.push(...paperLines);
    for (const entry of thirdPartyPlugins) {
      lines.push(formatPluginVersionLine(entry, snapshot.plugins.get(entry.id), snapshot.checkEnabled));
    }
  } else {
    const contextPlugins = orderPlugins(
      catalog.plugins.filter((entry) => entry.contextId === plugin.id || entry.shared || entry.id === "cmilib"),
    );
    for (const entry of contextPlugins) {
      lines.push(formatPluginVersionLine(entry, snapshot.plugins.get(entry.id), snapshot.checkEnabled));
    }
    lines.push(...paperLines);
  }

  lines.push("", `Clean data generated ${formatDiscordTimestamp(catalog.generatedAt)}.`);
  if (snapshot.checkEnabled) {
    const retainedCount = snapshot.retainedCount ?? countRetainedUpstreams(snapshot);
    lines.push(
      snapshot.checkedAt
        ? `Upstream refresh attempted ${formatDiscordTimestamp(snapshot.checkedAt)} via Spiget, Paper, project metadata/CI, Zrips, and GitHub${snapshot.errorCount ? `; ${snapshot.errorCount} check(s) failed${retainedCount ? ` and ${retainedCount} last-known result(s) were retained` : ""}` : ""}.`
        : "The first upstream version check has not completed yet.",
    );
  } else {
    lines.push("Scheduled upstream checks are disabled in bot config.");
  }
  return lines.join("\n");
}

export function formatLatestVersionMessages(snapshot, plugin, scope = "context") {
  const message = formatLatestVersions(snapshot, plugin, scope);
  if (scope !== "all") {
    return [message];
  }

  const companionHeading = "\n**CMI companion resources:**";
  const boundary = message.indexOf(companionHeading);
  if (boundary < 0) {
    return [message];
  }
  return [message.slice(0, boundary), message.slice(boundary + 1)];
}

export function formatPublicLatestVersions(snapshot, plugin) {
  if (!snapshot.catalog) {
    throw new Error("The version catalog is not available yet.");
  }
  if (!snapshot.checkEnabled) {
    throw new Error("Upstream version checks are disabled.");
  }

  const contextPlugin = snapshot.catalog.plugins.find((entry) => entry.contextId === plugin.id);
  const cmilib = snapshot.catalog.plugins.find((entry) => entry.id === "cmilib");

  if (!contextPlugin) {
    throw new Error(`No tracked upstream resource is configured for ${plugin.label}.`);
  }
  if (!cmilib) {
    throw new Error("No tracked upstream resource is configured for CMILib.");
  }

  const plugins = [contextPlugin, cmilib];
  const unavailable = plugins.filter((entry) => !snapshot.plugins.get(entry.id)?.version);
  if (unavailable.length) {
    throw new Error(
      `Latest upstream ${unavailable.length === 1 ? "version is" : "versions are"} currently unavailable for ${unavailable
        .map((entry) => entry.label)
        .join(" and ")}.`,
    );
  }

  const releases = plugins.map((entry) => {
    const upstream = snapshot.plugins.get(entry.id);
    return { plugin: entry, upstream, verifiedNewer: hasNewerVerifiedPluginRelease(entry, upstream) };
  });
  const lines = [`### Latest ${contextPlugin.label}, CMILib & Paper Versions`];
  for (const release of releases) {
    lines.push(formatPublicPluginVersionLine(release.plugin, release.upstream, release.verifiedNewer));
  }
  lines.push(formatPublicPaperVersionLine(snapshot));
  const nextPaperLine = formatNextPaperVersionLine(snapshot);
  if (nextPaperLine) {
    lines.push(nextPaperLine);
  }
  const retained = releases.filter((release) => release.upstream.stale && !release.verifiedNewer);
  if (retained.length) {
    lines.push(
      "",
      `A live refresh failed for ${retained.map((release) => release.plugin.label).join(" and ")}; the marked ${retained.length === 1 ? "version is" : "versions are"} the last successfully checked result.`,
    );
  }
  lines.push(
    "",
    `We recommend updating both plugins to these ${releases.some((release) => release.verifiedNewer || release.upstream.stale) ? "latest known" : "current"} releases before troubleshooting version-related issues.`,
  );
  return lines.join("\n");
}

export function formatVersionServiceSummary(snapshot) {
  const pluginCount = snapshot.catalog?.plugins.length ?? 0;
  const companionCount = snapshot.catalog?.companions.length ?? 0;
  const inventory = `${pluginCount} plugins${companionCount ? ` and ${companionCount} companion resources` : ""}`;
  if (!snapshot.checkEnabled) {
    return `Loaded clean-server versions for ${inventory}; scheduled upstream checks are disabled.`;
  }
  const retainedCount = snapshot.retainedCount ?? countRetainedUpstreams(snapshot);
  const checkedCount =
    [...snapshot.plugins.values(), ...snapshot.companions.values()].filter((entry) => entry.version && !entry.stale).length +
    (snapshot.paper?.build && !snapshot.paper.stale ? 1 : 0);
  return `Loaded clean-server versions for ${inventory}; ${checkedCount} upstream version checks succeeded${snapshot.errorCount ? ` and ${snapshot.errorCount} failed` : ""}${retainedCount ? `; ${retainedCount} last-known result${retainedCount === 1 ? "" : "s"} retained` : ""}.`;
}

export function createVersionService(config, dependencies = {}) {
  const logger = dependencies.logger ?? serviceLogger;
  const metrics = dependencies.metrics;
  const now = dependencies.now ?? (() => Date.now());
  const fetchImplementation =
    dependencies.fetch ?? ((...arguments_) => globalThis.fetch(...arguments_));
  const versionChangesService = createVersionChangesService(config, {
    fetch: fetchImplementation,
    logger,
    metrics,
    now,
    sleep: dependencies.sleep,
    random: dependencies.random,
  });
  const resilience = createUpstreamResilience({
    maxAttempts: config.versions.retryMaxAttempts,
    baseDelayMs: config.versions.retryBaseDelayMs,
    maxDelayMs: config.versions.retryMaxDelayMs,
    failureThreshold: config.versions.circuitFailureThreshold,
    cooldownMs: config.versions.circuitCooldownMs,
    now,
    sleep: dependencies.sleep,
    random: dependencies.random,
    logger,
    metrics,
  });
  let activeState = createEmptyState();
  let timer = null;
  let inFlight = null;
  let persistenceQueue = Promise.resolve();
  let upstreamRequestSequence = 0;
  const catalogPath = path.resolve(config.workspaceRoot, config.versions.catalogPath);
  const statePath = path.resolve(
    config.workspaceRoot,
    config.versions.statePath || "logs/upstream-versions.json",
  );

  function getCacheBustedUrl(value) {
    const url = new URL(value);
    upstreamRequestSequence += 1;
    url.searchParams.set("cacheBust", `${Number(now())}-${upstreamRequestSequence}`);
    return url.toString();
  }

  function getSpigetLatestUrl(resourceId) {
    // Spiget and Zrips listings can remain cached after a plugin release.
    return getCacheBustedUrl(`${SPIGET_API_ROOT}/resources/${resourceId}/versions/latest`);
  }

  async function fetchUpstream(resourceKey, url, bodyType, deadline) {
    return resilience.execute(resourceKey, async () => {
      deadline?.throwIfAborted();
      const response = await fetchImplementation(url, {
        headers: {
          accept: "application/json",
          "user-agent": "LookupBot/0.1 (+https://github.com/mrfdev/CMIBot)",
        },
        redirect: "error",
        signal: deadline ?? AbortSignal.timeout(config.versions.requestTimeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        throw new UpstreamHttpError(response.status, {
          retryAfterMs: parseRetryAfter(response.headers?.get?.("retry-after"), Number(now())),
        });
      }
      const responseOptions = {
        label: "Version metadata",
        maxBytes: MAX_UPSTREAM_RESPONSE_BYTES,
      };
      return bodyType === "json"
        ? readBoundedResponseJson(response, responseOptions)
        : readBoundedResponseText(response, responseOptions);
    });
  }

  function fetchJson(resourceKey, url, deadline) {
    return fetchUpstream(resourceKey, url, "json", deadline);
  }

  function fetchText(resourceKey, url) {
    return fetchUpstream(resourceKey, url, "text");
  }

  function createEmptyState(catalog = null) {
    return {
      catalog,
      paper: null,
      paperNext: null,
      plugins: new Map(),
      companions: new Map(),
      checkedAt: null,
      failureReasons: new Map(),
    };
  }

  function sanitizePersistedVersion(
    value,
    { requireBuild = false, requireChannel = false, includePaperDownload = false } = {},
  ) {
    if (!value || typeof value !== "object" || !value.version) {
      return null;
    }

    const version = tryNormalizeVersionIdentifier(value.version, "Persisted upstream version");
    if (!version) {
      return null;
    }
    const record = {
      version,
      stale: true,
    };
    if (value.build != null) {
      try {
        record.build = normalizeBuild(value.build, "Persisted upstream build");
      } catch {
        return null;
      }
    }
    if (requireBuild && record.build == null) {
      return null;
    }
    if (value.channel != null) {
      try {
        record.channel = normalizeChannel(value.channel, "Persisted upstream channel");
      } catch {
        return null;
      }
    }
    if (requireChannel && !record.channel) {
      return null;
    }
    if (
      typeof value.lastSuccessfulCheckAt === "string" &&
      value.lastSuccessfulCheckAt.length <= 40 &&
      Number.isFinite(Date.parse(value.lastSuccessfulCheckAt))
    ) {
      record.lastSuccessfulCheckAt = value.lastSuccessfulCheckAt;
    }
    return includePaperDownload ? withPaperDownload(record, value.downloadUrl) : record;
  }

  function serializeVersion(value, { includePaperDownload = false } = {}) {
    if (!value?.version) {
      return null;
    }

    const record = {
      version: normalizeVersionIdentifier(value.version),
      ...(value.build != null ? { build: normalizeBuild(value.build) } : {}),
      ...(value.channel ? { channel: normalizeChannel(value.channel) } : {}),
      ...(value.lastSuccessfulCheckAt
        ? { lastSuccessfulCheckAt: String(value.lastSuccessfulCheckAt) }
        : {}),
    };
    return includePaperDownload ? withPaperDownload(record, value.downloadUrl) : record;
  }

  function serializePersistentState(state) {
    return {
      schemaVersion: PERSISTED_STATE_SCHEMA_VERSION,
      savedAt: new Date().toISOString(),
      paper: serializeVersion(state.paper, { includePaperDownload: true }),
      ...(state.paperNext ? { paperNext: serializeVersion(state.paperNext, { includePaperDownload: true }) } : {}),
      plugins: Object.fromEntries(
        [...state.plugins.entries()]
          .map(([id, value]) => [id, serializeVersion(value)])
          .filter(([, value]) => value),
      ),
      companions: Object.fromEntries(
        [...state.companions.entries()]
          .map(([id, value]) => [id, serializeVersion(value)])
          .filter(([, value]) => value),
      ),
    };
  }

  async function readPersistentState(catalog) {
    if (!config.versions.checkEnabled) {
      return createEmptyState(catalog);
    }

    try {
      const file = await fs.readFile(statePath);
      if (file.byteLength > MAX_PERSISTED_STATE_BYTES) {
        throw new Error(`state file exceeds ${MAX_PERSISTED_STATE_BYTES} bytes`);
      }
      const parsed = JSON.parse(file.toString("utf8"));
      if (parsed.schemaVersion !== PERSISTED_STATE_SCHEMA_VERSION) {
        throw new Error(`unsupported schema version ${parsed.schemaVersion ?? "unknown"}`);
      }

      const state = createEmptyState(catalog);
      // Migrate the former public stable cache only when it matches the tracked
      // version and channels. Historical releases and previews cannot reappear.
      state.paper = [parsed.paper, parsed.paperStable]
        .map((value) => sanitizePersistedVersion(value, {
          requireBuild: true,
          requireChannel: true,
          includePaperDownload: true,
        }))
        .filter(matchesTrackedPaper)
        .sort((left, right) =>
          right.build - left.build || Number(Boolean(right.downloadUrl)) - Number(Boolean(left.downloadUrl)),
        )[0] ?? null;

      if (config.versions.paperVersion === "26.3") {
        const nextPaper = sanitizePersistedVersion(parsed.paperNext, {
          requireBuild: true,
          requireChannel: true,
          includePaperDownload: true,
        });
        if (nextPaper?.build && isNextPaperVersion(nextPaper.version)) {
          state.paperNext = nextPaper;
        }
      }

      const trackedPluginIds = new Set(
        catalog.plugins
          .filter((entry) => entry.resourceId || entry.versionSource)
          .map((entry) => entry.id),
      );
      for (const id of trackedPluginIds) {
        const record = sanitizePersistedVersion(parsed.plugins?.[id]);
        if (record) {
          state.plugins.set(id, record);
        }
      }

      const trackedCompanionIds = new Set(
        catalog.companions
          .filter((entry) => entry.versionSource)
          .map((entry) => entry.id),
      );
      for (const id of trackedCompanionIds) {
        const record = sanitizePersistedVersion(parsed.companions?.[id]);
        if (record) {
          state.companions.set(id, record);
        }
      }
      return state;
    } catch (error) {
      if (error.code !== "ENOENT") {
        logger.warn("versions.persisted_state_ignored", { error });
      }
      return createEmptyState(catalog);
    }
  }

  function queuePersistentStateWrite(state) {
    if (!config.versions.checkEnabled) {
      return persistenceQueue;
    }

    persistenceQueue = persistenceQueue
      .catch(() => {})
      .then(async () => {
        const content = `${JSON.stringify(serializePersistentState(state), null, 2)}\n`;
        if (Buffer.byteLength(content, "utf8") > MAX_PERSISTED_STATE_BYTES) {
          throw new Error(`state file exceeds ${MAX_PERSISTED_STATE_BYTES} bytes`);
        }
        const temporaryPath = `${statePath}.${process.pid}.tmp`;
        await fs.mkdir(path.dirname(statePath), { recursive: true, mode: 0o700 });
        try {
          await fs.writeFile(temporaryPath, content, { encoding: "utf8", mode: 0o600 });
          await fs.rename(temporaryPath, statePath);
        } finally {
          await fs.rm(temporaryPath, { force: true }).catch(() => {});
        }
      })
      .catch((error) => {
        logger.warn("versions.persist_failed", { error });
      });
    return persistenceQueue;
  }

  function getSnapshot(state = activeState) {
    return {
      catalog: state.catalog,
      paper: state.paper,
      paperNext: state.paperNext,
      plugins: new Map(state.plugins),
      companions: new Map(state.companions),
      checkedAt: state.checkedAt,
      errorCount: state.failureReasons.size,
      failureReasons: new Map(state.failureReasons),
      retainedCount: countRetainedUpstreams(state),
      checkEnabled: config.versions.checkEnabled,
    };
  }

  async function readLocalCatalog() {
    const parsed = JSON.parse(await fs.readFile(catalogPath, "utf8"));
    const catalog = {
      ...parsed,
      companions: parsed.companions ?? [],
    };
    return validateVersionCatalog(catalog, config, {
      requireGeneratedAt: false,
      requireConfiguredContexts: Boolean(config.plugins),
    });
  }

  function matchesTrackedPaper(paper) {
    return paper &&
      paper.version === config.versions.paperVersion &&
      config.versions.paperChannels.includes(paper.channel);
  }

  async function fetchPaperBuilds(version, resourceKey, deadline) {
    const builds = await fetchJson(
      resourceKey,
      `${PAPER_API_ROOT}/versions/${encodeURIComponent(version)}/builds`,
      deadline,
    );
    if (!Array.isArray(builds) || builds.length > MAX_PROVIDER_ITEMS) {
      throw new Error("Paper returned an unexpected builds response.");
    }
    return builds;
  }

  function latestPaperBuild(builds, version, allowedChannels = null) {
    let latest = null;
    for (const build of builds) {
      const channel = typeof build?.channel === "string" ? build.channel.toUpperCase() : "";
      if (allowedChannels && !allowedChannels.includes(channel)) {
        continue;
      }
      try {
        const id = normalizeBuild(build?.id, "Paper build");
        if (id === 0 || (latest && id <= latest.build)) {
          continue;
        }
        latest = withPaperDownload({
          version: normalizeVersionIdentifier(version, "Paper version"),
          build: id,
          channel: normalizeChannel(channel, "Paper channel"),
        }, build.downloads?.["server:default"]?.url);
      } catch {
        continue;
      }
    }
    return latest;
  }

  async function checkPaper() {
    const { paperVersion, paperChannels } = config.versions;
    const builds = await fetchPaperBuilds(paperVersion, "paper");
    const latest = latestPaperBuild(builds, paperVersion, paperChannels);
    if (!latest) {
      throw new Error(`No Paper builds matched channels ${paperChannels.join(", ")}.`);
    }
    return latest;
  }

  async function checkNextPaper() {
    // The optional release lookup has one network budget across discovery and build queries.
    const deadline = AbortSignal.timeout(config.versions.requestTimeoutMs);
    const project = await fetchJson("paper:26.4:versions", PAPER_API_ROOT, deadline);
    if (!project?.versions || typeof project.versions !== "object" || Array.isArray(project.versions)) {
      throw new Error("Paper returned an unexpected version inventory.");
    }
    const family = project.versions["26.4"];
    if (family === undefined) {
      return null;
    }
    if (!Array.isArray(family) || family.length > MAX_PROVIDER_ITEMS) {
      throw new Error("Paper returned an unexpected 26.4 version list.");
    }
    // Fill lists version identifiers newest first. Build IDs restart for some previews.
    const versions = [...new Set(family.filter(isNextPaperVersion))];
    for (const version of versions.slice(0, MAX_NEXT_PAPER_VERSIONS)) {
      const builds = await fetchPaperBuilds(version, "paper:26.4:builds", deadline);
      if (builds.length === 0) {
        continue;
      }
      const latest = latestPaperBuild(builds, version);
      if (!latest) {
        throw new Error("Paper returned no valid 26.4 builds.");
      }
      return latest;
    }
    return null;
  }

  async function checkPlugin(plugin) {
    const source = plugin.versionSource;
    const resourceKey = `plugin:${plugin.id}`;
    if (source?.type === "zrips-listing") {
      const content = await fetchText(resourceKey, getCacheBustedUrl(source.url));
      return parseZripsListingVersion(content, source, plugin.label);
    }

    if (plugin.resourceId) {
      const latest = await fetchJson(
        resourceKey,
        getSpigetLatestUrl(plugin.resourceId),
      );
      if (!latest?.name) {
        throw new Error(`${plugin.label} returned no latest version name.`);
      }
      return { version: normalizeVersionIdentifier(latest.name, `${plugin.label} version`) };
    }

    if (source?.type === "luckperms-metadata") {
      const metadata = await fetchJson(resourceKey, source.url);
      if (!metadata?.version) {
        throw new Error(`${plugin.label} returned no latest version.`);
      }
      return {
        version: normalizeVersionIdentifier(metadata.version, `${plugin.label} version`),
      };
    }

    if (source?.type === "jenkins-artifact") {
      const build = await fetchJson(resourceKey, source.url);
      const artifactPattern = new RegExp(source.artifactPattern, "i");
      if (!Array.isArray(build?.artifacts) || build.artifacts.length > MAX_PROVIDER_ITEMS) {
        throw new Error(`${plugin.label} returned an unexpected artifact list.`);
      }
      const artifact = build.artifacts.find((entry) => artifactPattern.test(String(entry.fileName)));
      const match = artifact?.fileName?.match(artifactPattern);
      if (!Number.isFinite(Number(build?.number)) || !match?.[1]) {
        throw new Error(`${plugin.label} returned no successful plugin artifact.`);
      }
      return {
        version: normalizeVersionIdentifier(match[1], `${plugin.label} version`),
        build: normalizeBuild(build.number, `${plugin.label} build`),
      };
    }

    throw new Error(`${plugin.label} has no supported upstream version source.`);
  }

  async function checkCompanion(companion) {
    const source = companion.versionSource;
    const resourceKey = `companion:${companion.id}`;

    if (source.type === "github-pom") {
      const content = await fetchText(resourceKey, source.url);
      const pattern = new RegExp(
        `<artifactId>\\s*${escapeRegex(source.artifactId)}\\s*</artifactId>\\s*<version>\\s*([^<]+?)\\s*</version>`,
        "i",
      );
      const match = content.match(pattern);
      if (!match) {
        throw new Error(`${companion.label} returned no project version.`);
      }
      return {
        version: normalizeVersionIdentifier(match[1].trim(), `${companion.label} version`),
      };
    }

    if (source.type === "zrips-listing") {
      const content = await fetchText(resourceKey, getCacheBustedUrl(source.url));
      return parseZripsListingVersion(content, source, companion.label);
    }

    throw new Error(`${companion.label} has unsupported version source ${source.type}.`);
  }

  async function buildState(catalog, previousState = activeState) {
    const nextState = createEmptyState(catalog);

    if (!config.versions.checkEnabled) {
      return nextState;
    }

    const startedAt = performance.now();
    const trackedPlugins = catalog.plugins.filter((entry) => entry.resourceId || entry.versionSource);
    const trackedCompanions = catalog.companions.filter((entry) => entry.versionSource);
    const showNextPaper = config.versions.paperVersion === "26.3";
    const tasks = [
      () => checkPaper(),
      ...trackedPlugins.map((entry) => () => checkPlugin(entry)),
      ...trackedCompanions.map((entry) => () => checkCompanion(entry)),
      ...(showNextPaper ? [() => checkNextPaper()] : []),
    ];
    const results = await settleWithConcurrency(tasks, MAX_PRIMARY_FETCH_CONCURRENCY);
    const checkedAt = new Date().toISOString();
    const paperResult = results[0];
    if (paperResult.status === "fulfilled") {
      nextState.paper = {
        ...paperResult.value,
        stale: false,
        lastSuccessfulCheckAt: checkedAt,
      };
    } else {
      nextState.failureReasons.set("paper", upstreamFailureCode(paperResult.reason));
      if (
        previousState.paper?.build &&
        matchesTrackedPaper(previousState.paper)
      ) {
        nextState.paper = {
          ...previousState.paper,
          stale: true,
        };
      }
    }

    for (let index = 0; index < trackedPlugins.length; index += 1) {
      const result = results[index + 1];
      const plugin = trackedPlugins[index];
      if (result.status === "fulfilled") {
        nextState.plugins.set(plugin.id, {
          ...result.value,
          stale: false,
          lastSuccessfulCheckAt: checkedAt,
        });
      } else {
        nextState.failureReasons.set(`plugin:${plugin.id}`, upstreamFailureCode(result.reason));
        const previous = previousState.plugins.get(plugin.id);
        if (previous?.version) {
          nextState.plugins.set(plugin.id, {
            ...previous,
            stale: true,
          });
        }
      }
    }

    const companionOffset = 1 + trackedPlugins.length;
    for (let index = 0; index < trackedCompanions.length; index += 1) {
      const result = results[companionOffset + index];
      const companion = trackedCompanions[index];
      if (result.status === "fulfilled") {
        nextState.companions.set(companion.id, {
          ...result.value,
          stale: false,
          lastSuccessfulCheckAt: checkedAt,
        });
      } else {
        nextState.failureReasons.set(`companion:${companion.id}`, upstreamFailureCode(result.reason));
        const previous = previousState.companions.get(companion.id);
        if (previous?.version) {
          nextState.companions.set(companion.id, {
            ...previous,
            stale: true,
          });
        }
      }
    }

    if (showNextPaper) {
      const result = results.at(-1);
      if (result.status === "fulfilled" && result.value) {
        nextState.paperNext = { ...result.value, stale: false, lastSuccessfulCheckAt: checkedAt };
      } else if (result.status === "rejected") {
        logger.warn("versions.paper_next_check_failed", { error: result.reason });
        if (previousState.paperNext) {
          nextState.paperNext = { ...previousState.paperNext, stale: true };
        }
      }
    }

    nextState.checkedAt = checkedAt;
    metrics?.recordUpstream({
      durationMs: performance.now() - startedAt,
      outcome: nextState.failureReasons.size ? "error" : "success",
      resourceCount: 1 + trackedPlugins.length + trackedCompanions.length,
      errorCount: nextState.failureReasons.size,
      retainedCount: countRetainedUpstreams(nextState),
    });
    return nextState;
  }

  function createReloadTransaction(nextState) {
    let settled = false;

    return {
      snapshot: getSnapshot(nextState),
      commit() {
        if (settled) {
          throw new Error("Version catalog reload transaction has already been settled.");
        }

        activeState = nextState;
        versionChangesService.clearCache();
        settled = true;
        void queuePersistentStateWrite(nextState);
        return getSnapshot();
      },
      discard() {
        settled = true;
      },
    };
  }

  async function prepareReload() {
    const catalog = await readLocalCatalog();
    const previousState = activeState.catalog ? activeState : await readPersistentState(catalog);
    return createReloadTransaction(await buildState(catalog, previousState));
  }

  async function refreshUpstream() {
    if (!config.versions.checkEnabled) {
      return getSnapshot();
    }
    if (inFlight) {
      return inFlight;
    }

    inFlight = (async () => {
      const catalog = activeState.catalog ?? (await readLocalCatalog());
      const previousState = activeState.catalog ? activeState : await readPersistentState(catalog);
      const nextState = await buildState(catalog, previousState);
      activeState = nextState;
      await queuePersistentStateWrite(nextState);
      return getSnapshot();
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  async function start() {
    const transaction = await prepareReload();
    const snapshot = transaction.commit();
    if (config.versions.checkEnabled) {
      timer = setInterval(() => {
        void refreshUpstream()
          .then((refreshedSnapshot) => {
            logger.info("versions.scheduled_refresh_completed", {
              checkedAt: refreshedSnapshot.checkedAt,
              errorCount: refreshedSnapshot.errorCount,
              retainedCount: refreshedSnapshot.retainedCount,
            });
          })
          .catch((error) => {
            logger.error("versions.scheduled_refresh_failed", { error });
          });
      }, config.versions.checkIntervalMs);
      timer.unref();
    }
    return snapshot;
  }

  return {
    start,
    async reload() {
      const transaction = await prepareReload();
      return transaction.commit();
    },
    prepareReload,
    refreshUpstream,
    getSnapshot,
    getVersionChanges(plugin, scope = "context") {
      return versionChangesService.resolve(getSnapshot(), plugin, scope);
    },
    flushPersistence() {
      return persistenceQueue;
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
