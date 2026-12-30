import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { serviceLogger } from "./logger.js";
import { readPrivateEnvironmentFile } from "./privateEnvironment.js";
import { describeFailure } from "./upstreamResilience.js";
import { getVersionAttentionSummary } from "./versionCatalog.js";

const MAX_UPDATE_DETAILS = 6;
const DISCORD_MESSAGE_LIMIT = 2_000;

function toTimestamp(value) {
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) ? timestamp : null;
}

function discordTimestamp(timestamp) {
  return `<t:${Math.floor(timestamp / 1000)}:R>`;
}

function sanitizeAlertText(value, fallback, maxLength = 80) {
  const normalized = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength)
    .replaceAll("@", "＠")
    .replace(/[`*_~|<>[\]\\]/g, "");
  return normalized || fallback;
}

function formatTrackedRelease(resource) {
  const version = sanitizeAlertText(resource?.version, "unknown", 48);
  const build = resource?.build == null ? Number.NaN : Number(resource.build);
  if (version.endsWith(`-DEV-${build}`)) return version;
  return Number.isSafeInteger(build) && build >= 0 ? `${version} build ${build}` : version;
}

function resolveResourceDetail(snapshot, key) {
  if (key === "paper") {
    return {
      label: sanitizeAlertText(snapshot.catalog?.paper?.label, "Paper", 48),
      current: formatTrackedRelease(snapshot.catalog?.paper),
      latest: formatTrackedRelease(snapshot.paper),
    };
  }

  const separator = key.indexOf(":");
  const type = separator < 0 ? "" : key.slice(0, separator);
  const resourceId = separator < 0 ? "" : key.slice(separator + 1);
  if (type === "plugin") {
    const resource = snapshot.catalog?.plugins?.find((entry) => entry.id === resourceId);
    const upstream = snapshot.plugins?.get(resourceId);
    return {
      label: sanitizeAlertText(resource?.label, "Tracked plugin", 48),
      current: formatTrackedRelease(resource),
      latest: formatTrackedRelease(upstream),
    };
  }
  if (type === "companion") {
    const resource = snapshot.catalog?.companions?.find((entry) => entry.id === resourceId);
    const upstream = snapshot.companions?.get(resourceId);
    return {
      label: sanitizeAlertText(resource?.label, "Tracked companion", 48),
      current: formatTrackedRelease(resource),
      latest: formatTrackedRelease(upstream),
    };
  }
  return null;
}

function formatAttentionLines(attention, maxFailures, maxUpdates) {
  const lines = [];
  if (attention.cleanDataStale) {
    lines.push("- The clean lookup snapshot is missing or older than its configured freshness limit.");
  }
  if (attention.upstreamOverdue) {
    lines.push("- The scheduled upstream version check is overdue.");
  }
  const failures = attention.failureDetails ?? [];
  if (attention.upstreamFailureCount > 0) {
    const count = attention.upstreamFailureCount;
    lines.push(`- ${count} upstream ${count === 1 ? "check" : "checks"} failed.`);
    for (const { label, reason, retained } of failures.slice(0, maxFailures)) {
      const history = retained ? ` Last known version \`${retained}\`.` : " No previous result.";
      lines.push(`  - **${label}** — ${reason}.${history}`);
    }
    if (failures.length > maxFailures) {
      lines.push(`  - ${failures.length - maxFailures} additional failure(s) omitted. See \`/lookup latest scope:all\`.`);
    }
  }
  if (!failures.length && (attention.retainedCount > 0 || attention.staleResourceCount > 0)) {
    lines.push(
      `- ${Math.max(attention.retainedCount, attention.staleResourceCount)} last-known result(s) are being retained.`,
    );
  }
  if (attention.updateCount > 0) {
    const updateDetails = (attention.updateDetails ?? []).slice(0, maxUpdates);
    lines.push(`- ${attention.updateCount} tracked update(s) are available:`);
    for (const update of updateDetails) {
      lines.push(`  - **${update.label}:** \`${update.current}\` → \`${update.latest}\``);
    }
    if (attention.updateCount > updateDetails.length) {
      lines.push(
        `  - ${attention.updateCount - updateDetails.length} additional update(s) omitted; run \`/lookup latest scope:all\` for the full list.`,
      );
    }
  }
  return lines;
}

function privacyFooter(now) {
  return `Checked ${discordTimestamp(now)}. Resource IDs, URLs, paths, hostnames, channel IDs, and raw errors are omitted.`;
}

export function evaluateAttention(snapshot, options = {}) {
  const now = Number(options.now ?? Date.now());
  const cleanDataMaxAgeMs = Math.max(1, Number(options.cleanDataMaxAgeMs) || 48 * 60 * 60 * 1000);
  const upstreamMaxAgeMs = Math.max(1, Number(options.upstreamMaxAgeMs) || 24 * 60 * 60 * 1000);
  const generatedAt = toTimestamp(snapshot?.catalog?.generatedAt);
  const checkedAt = toTimestamp(snapshot?.checkedAt);
  const versionAttention = getVersionAttentionSummary(snapshot);
  const allUpdateDetails = versionAttention.updateKeys
    .map((key) => resolveResourceDetail(snapshot, key))
    .filter(Boolean);
  const updateDetails = allUpdateDetails.slice(0, MAX_UPDATE_DETAILS);
  const staleKeys = new Set(versionAttention.staleKeys);
  const failureDetails = [...versionAttention.unavailableKeys, ...staleKeys]
    .sort()
    .map((key) => {
      const { label, latest } = resolveResourceDetail(snapshot, key);
      return {
        label,
        reason: describeFailure(snapshot.failureReasons?.get(key)),
        retained: staleKeys.has(key) ? latest : null,
      };
    });
  const checkEnabled = Boolean(snapshot?.checkEnabled);
  const cleanDataStale = generatedAt === null || now - generatedAt > cleanDataMaxAgeMs;
  const upstreamOverdue = checkEnabled && (checkedAt === null || now - checkedAt > upstreamMaxAgeMs);
  const upstreamFailureCount = checkEnabled
    ? Math.max(Number(snapshot?.errorCount) || 0, failureDetails.length)
    : 0;
  const retainedCount = checkEnabled ? Number(snapshot?.retainedCount) || 0 : 0;
  const staleResourceCount = checkEnabled ? versionAttention.staleKeys.length : 0;
  const updateCount = checkEnabled ? versionAttention.updateKeys.length : 0;
  const needsAttention =
    cleanDataStale ||
    upstreamOverdue ||
    upstreamFailureCount > 0 ||
    retainedCount > 0 ||
    staleResourceCount > 0 ||
    updateCount > 0;

  return {
    needsAttention,
    cleanDataStale,
    upstreamOverdue,
    upstreamFailureCount,
    failureDetails,
    retainedCount,
    staleResourceCount,
    updateCount,
    updateDetails,
    generatedAt,
    checkedAt,
    fingerprint: JSON.stringify({
      cleanDataStale,
      upstreamOverdue,
      upstreamFailureCount,
      failureDetails,
      retainedCount,
      staleResourceCount,
      updateCount,
      updates: allUpdateDetails,
    }),
  };
}

function formatAlert(header, attention, now) {
  let failures = attention.failureDetails?.length ?? 0;
  let updates = Math.min(attention.updateDetails?.length ?? 0, MAX_UPDATE_DETAILS);
  // Keep the summary, complete lines and footer even during a widespread outage.
  while (true) {
    const details = formatAttentionLines(attention, failures, updates);
    const message = [...header, ...details, privacyFooter(now)].join("\n");
    if (message.length <= DISCORD_MESSAGE_LIMIT || (!failures && !updates)) return message;
    if (updates >= failures) updates--;
    else failures--;
  }
}

export function formatAttentionMessage(attention, { recovery = false, now = Date.now() } = {}) {
  if (recovery) {
    return [
      "✅ **LookupBot data checks recovered**",
      "No stale snapshots, failed upstream checks, or tracked updates currently need attention.",
      `Checked ${discordTimestamp(now)}.`,
    ].join("\n");
  }

  return formatAlert(["⚠️ **LookupBot data attention needed**"], attention, now);
}

export function formatAttentionTestMessage(attention, { now = Date.now() } = {}) {
  const lines = [
    "🧪 **LookupBot admin alert test**",
    "Delivery to this private channel is working. This is a manual test, not a new incident.",
  ];
  if (attention.needsAttention) {
    lines.push("", "**Current data state:**");
    return formatAlert(lines, attention, now);
  }
  lines.push("", "- Current data checks are healthy.", privacyFooter(now));
  return lines.join("\n");
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function createAttentionMonitor(config, versionService, dependencies = {}) {
  const logger = dependencies.logger ?? serviceLogger;
  const client = dependencies.client;
  const now = dependencies.now ?? (() => Date.now());
  const channelId = config.discord?.adminAlertChannelId;
  const settings = config.attention ?? {};
  const intervalMs = Math.max(1, Number(settings.intervalMs) || 15 * 60 * 1000);
  const reminderMs = Math.max(1, Number(settings.reminderMs) || 24 * 60 * 60 * 1000);
  const cleanDataMaxAgeMs = Math.max(
    1,
    Number(settings.cleanDataMaxAgeMs) || 48 * 60 * 60 * 1000,
  );
  const upstreamMaxAgeMs = Math.max(
    1,
    Number(settings.upstreamMaxAgeMs) || Math.max(60 * 60 * 1000, config.versions.checkIntervalMs * 2),
  );
  let timer = null;
  let inFlight = null;
  let lastAlertFingerprint = null;
  let lastSentAt = 0;
  // Releases share logs/. Keep Discord identifiers and the alert text out of the receipt.
  const receipt = config.workspaceRoot && path.join(config.workspaceRoot, "logs", "attention-state.json");
  const destination = digest(JSON.stringify([config.discord?.guildId, channelId]));
  let restored = false;

  async function restoreReceipt(checkedAt) {
    restored = true;
    if (!receipt) return;
    try {
      const contents = await readPrivateEnvironmentFile(receipt, { allowMissing: true, maxBytes: 1024 });
      if (!contents) return;
      const saved = JSON.parse(contents);
      if (saved?.destination !== destination) return;
      if (saved.schemaVersion !== 1 || !/^[a-f0-9]{64}$/.test(saved.fingerprint) ||
          !Number.isSafeInteger(saved.sentAt) || saved.sentAt < 0 || saved.sentAt > checkedAt) {
        throw new Error("Invalid alert receipt");
      }
      lastAlertFingerprint = saved.fingerprint;
      lastSentAt = saved.sentAt;
    } catch {
      logger.warn("attention.state_ignored");
    }
  }

  async function recordDelivery(fingerprint, sentAt) {
    lastAlertFingerprint = fingerprint;
    lastSentAt = sentAt;
    if (!receipt) return;
    try {
      if (fingerprint === null) {
        await fs.rm(receipt, { force: true });
        return;
      }
      await fs.mkdir(path.dirname(receipt), { recursive: true, mode: 0o700 });
      const temporary = receipt + "." + randomUUID() + ".tmp";
      try {
        await fs.writeFile(temporary, JSON.stringify({ schemaVersion: 1, destination, fingerprint, sentAt }),
          { flag: "wx", mode: 0o600 });
        await fs.rename(temporary, receipt);
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => {});
      }
    } catch {
      // Delivery succeeded. Continue deduplicating in memory even if storage failed.
      logger.warn("attention.persist_failed");
    }
  }

  async function sendMessage(content) {
    if (dependencies.sendMessage) {
      await dependencies.sendMessage(content);
      return;
    }
    const channel = await client?.channels.fetch(channelId);
    if (
      channel?.guildId !== config.discord.guildId ||
      !channel?.isTextBased?.() ||
      typeof channel.send !== "function"
    ) {
      throw new Error("The configured admin alert destination is not a text channel.");
    }
    await channel.send({
      content,
      allowedMentions: { parse: [] },
    });
  }

  async function performCheck() {
    if (!channelId) {
      return { status: "disabled" };
    }

    const checkedAt = Number(now());
    if (!restored) await restoreReceipt(checkedAt);
    const attention = evaluateAttention(versionService.getSnapshot(), {
      now: checkedAt,
      cleanDataMaxAgeMs,
      upstreamMaxAgeMs,
    });

    if (attention.needsAttention) {
      const reminderDue = checkedAt - lastSentAt >= reminderMs;
      const fingerprint = digest(attention.fingerprint);
      if (fingerprint === lastAlertFingerprint && !reminderDue) {
        return { status: "unchanged", attention };
      }
      await sendMessage(formatAttentionMessage(attention, { now: checkedAt }));
      await recordDelivery(fingerprint, checkedAt);
      logger.info("attention.alert_sent", {
        cleanDataStale: attention.cleanDataStale,
        upstreamOverdue: attention.upstreamOverdue,
        upstreamFailureCount: attention.upstreamFailureCount,
        retainedCount: attention.retainedCount,
        updateCount: attention.updateCount,
      });
      return { status: "alerted", attention };
    }

    if (lastAlertFingerprint !== null) {
      await sendMessage(formatAttentionMessage(attention, { recovery: true, now: checkedAt }));
      await recordDelivery(null, checkedAt);
      logger.info("attention.recovery_sent", { recovered: true });
      return { status: "recovered", attention };
    }

    return { status: "healthy", attention };
  }

  async function sendTestAlert() {
    if (!channelId) {
      return { status: "disabled" };
    }

    const checkedAt = Number(now());
    const attention = evaluateAttention(versionService.getSnapshot(), {
      now: checkedAt,
      cleanDataMaxAgeMs,
      upstreamMaxAgeMs,
    });
    try {
      await sendMessage(formatAttentionTestMessage(attention, { now: checkedAt }));
      logger.info("attention.test_sent", {
        needsAttention: attention.needsAttention,
        updateCount: attention.updateCount,
      });
      return { status: "sent", attention };
    } catch (error) {
      logger.warn("attention.test_failed", { errorName: error?.name || "Error" });
      return { status: "error" };
    }
  }

  function checkNow() {
    if (inFlight) {
      return inFlight;
    }
    inFlight = performCheck()
      .catch((error) => {
        logger.warn("attention.check_failed", { errorName: error?.name || "Error" });
        return { status: "error" };
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  return {
    checkNow,
    sendTestAlert,
    start() {
      if (!channelId || timer) {
        return;
      }
      void checkNow();
      timer = setInterval(() => void checkNow(), intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
