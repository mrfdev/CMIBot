import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { PLUGIN_DEFINITIONS } from "./plugin-definitions.mjs";

const sources = new Set([
  ...PLUGIN_DEFINITIONS.map(({ pluginName }) => pluginName),
  "Vault", "LuckPerms", "PlaceholderAPI", "LookupRuntimeExporter",
]);

// Never interpolate the logger, diagnostic or stack trace into a notification.
const reasons = [
  [/command extraction/i, "command extraction failed"],
  [/permission extraction/i, "permission extraction failed"],
  [/placeholder extraction/i, "placeholder extraction failed"],
  [/plugin is not enabled/i, "plugin unavailable during export"],
  [/Unable to parse version .* to a codename/, "macOS version detection"],
  [/final.field|mutating final fields/i, "Java final-field mutation"],
  [/incubator modules/i, "incubator module enabled"],
  [/Vault.*(?:required|not found|missing)|neither .*Vault found/i, "Vault provider missing"],
  [/\bVault\b/i, "Vault integration"],
  [/\bEULA\b/i, "EULA setting"],
  [/\b429\b|rate.limit/i, "upstream rate limit"],
  [/timed? out|timeout/i, "connection or operation timed out"],
  [/connection refused|unknownhost|connectexception/i, "connection failed"],
  [/access denied|permission denied/i, "access denied"],
  [/configuration|\bconfig\b|\.ya?ml\b/i, "configuration problem"],
  [/could not load|failed to load|error occurred while enabling/i, "component failed to load"],
  [/deprecated/i, "deprecated feature"],
  [/can.t keep up/i, "server lag"],
];

function diagnostic(line) {
  const exported = line.match(/^\[(?:\d\d:\d\d:\d\d )?INFO\]: \[LookupRuntimeExporter\] LOOKUP_EXPORT_COMPLETE entries=\d+ warnings=([1-9]\d*)\b/);
  if (exported) return { source: "LookupRuntimeExporter", severity: "warning", message: "export " + exported[1],
    reason: "metadata extraction issues", count: Number(exported[1]) };
  const paper = line.match(/^\[(?:\d\d:\d\d:\d\d |[^\]]+\/)?(WARN|WARNING|ERROR|SEVERE|FATAL)\]:\s*(.*)$/);
  const jvm = !paper && (line.match(/^(?:Java HotSpot.*? VM |OpenJDK.*? VM )?(WARNING|ERROR|FATAL):\s*(.*)$/i) ||
    line.match(/^(?:\[\d+(?:\.\d+)?s\])?\[(warning|error)\](.*)$/i));
  if (!paper && !jvm) return;
  const [, level, message] = paper || jvm;
  const label = message.match(/^\[([^\]]+)\]/)?.[1];
  const source = jvm ? "JVM" : sources.has(label) ? label : "Paper";
  const severity = /^warn/i.test(level) ? "warning" : "error";
  return { source, severity, message };
}

function fingerprint({ severity, source, message }) {
  const normalized = message.toLowerCase()
    .replace(/\(file:[^)]*\/luckperms-jarinjar\d+\.jar\.tmp\)/g, "(LuckPerms loader)")
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b|@[0-9a-f]{5,}\b/g, "<id>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|seconds?|s|ticks?)\b/g, "<duration>")
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<time>")
    .replace(/\b\d{8,}\b/g, "<number>")
    .replace(/\s+/g, " ");
  return createHash("sha256").update(JSON.stringify([severity, source, normalized])).digest("hex");
}

const fieldAdvice = new Set([
  "WARNING: Use --enable-final-field-mutation=ALL-UNNAMED to avoid a warning",
  "WARNING: Mutating final fields will be blocked in a future release unless final field mutation is enabled",
]);

function record(issues, item, location) {
  const key = fingerprint(item);
  if (issues.has(key)) return;
  const { source, severity, message } = item;
  const reason = item.reason ?? reasons.find(([pattern]) => pattern.test(message))?.[1];
  issues.set(key, { source, severity, reason, location });
}

function preview(fresh) {
  // One plugin may print an entire banner around a single actionable line.
  const groups = new Map();
  for (const item of fresh) {
    const key = item.source + item.severity;
    if (!groups.has(key) || (!groups.get(key).reason && item.reason)) groups.set(key, item);
  }
  const details = [...groups.values()]
    .sort((a, b) => a.severity.localeCompare(b.severity))
    .slice(0, 5)
    .map(({ source, severity, reason, location }) =>
      `${source} ${severity} – ${reason ?? "check the local log"} (${location})`);
  const remaining = fresh.length - details.length;
  if (remaining > 0) details.push(`and ${remaining} more diagnostic${remaining === 1 ? "" : "s"}`);
  return details;
}

const macWarning = /^\[\d\d:\d\d:\d\d WARN\]: \[oshi\.software\.os\.mac\.MacOperatingSystem\] Unable to parse version 27(?:\.\d+)* to a codename\.$/;

function collect(log, phase, issues, probes, exportWarnings) {
  const lines = log.split("\n");
  let fieldWarning = false;
  let starting = true;
  for (const [index, raw] of lines.entries()) {
    const line = raw.replace(/^[>\s]+/, "").trimEnd().replace(/^\[\d\d:\d\d:\d\d\] (?=\[)/, "");
    if (line.includes("Done (")) starting = false;
    if (fieldWarning && fieldAdvice.has(line)) continue;
    fieldWarning = line.startsWith("WARNING: Final field ");
    const item = diagnostic(line);
    if (!item) continue;
    if (fieldWarning && item.message.includes("by class me.lucko.luckperms.")) {
      if (probes?.luckPermsNeedsMutation) continue;
      item.source = "LuckPerms";
    }
    if (starting && probes?.macMapping && macWarning.test(line)) continue;
    if (item.count === exportWarnings) continue;
    record(issues, item, `${phase} line ${index + 1}`);
  }
}

async function loadHistory(file) {
  try {
    if (!(await fs.lstat(file)).isFile()) throw new Error("Expected a regular test server receipt.");
    const saved = JSON.parse(await fs.readFile(file, "utf8"));
    if (saved?.schemaVersion === 1 && Array.isArray(saved.active) &&
        saved.active.every((key) => typeof key === "string" && /^[a-f0-9]{64}$/.test(key))) {
      return { previous: new Set(saved.active) };
    }
  } catch (error) {
    if (error.code === "ENOENT") return { previous: new Set() };
    if (!(error instanceof SyntaxError)) throw error;
  }
  return { previous: new Set(), reset: true };
}

async function save(file, active) {
  const temp = file + "." + randomUUID();
  try {
    await fs.writeFile(temp, JSON.stringify({ schemaVersion: 1, active }), { flag: "wx", mode: 0o600 });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

// Failed boots can leave either prior log in place. Compare file generations
// instead of dates, since a manual smoke run can be from earlier the same day.
async function generation(file) {
  try {
    const stat = await fs.lstat(file, { bigint: true });
    if (!stat.isFile()) throw new Error("Expected a regular test server log.");
    return [stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join("/");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export async function watchDailyServerLogs(root) {
  const file = path.join(root, ".daily-server-issues.json");
  const logs = [
    { phase: "export", file: path.join(root, "refresh-last.log") },
    { phase: "verification", file: path.join(root, "smoke-java27-last.log") },
  ];
  for (const log of logs) log.before = await generation(log.file);
  return async ({ complete, plan, indexResults = [] }, notify = console.warn) => {
    const issues = new Map();
    let captured = 0;
    for (const log of logs) {
      const current = await generation(log.file);
      if (!current || current === log.before) continue;
      log.text = await fs.readFile(log.file, "utf8");
      captured++;
    }
    if (!captured && !complete) return;
    // Only the completed validation gates can excuse a known probe. Inspect
    // every verification diagnostic, even if it matches the first launch.
    const verified = complete && captured === logs.length;
    const probes = verified ? {
      macMapping: plan?.probeMacNameTable && /^\[smoke\] Added missing OSHI mapping for macOS 27 Golden Gate\.$/m.test(logs[1].text),
      luckPermsNeedsMutation: plan?.luckPermsNeedsMutation,
    } : undefined;
    // The exported index names the plugin and the problem. A log total alone
    // cannot distinguish two successive builds with different missing entries.
    for (const { label, warnings } of indexResults) {
      const source = sources.has(label) ? label : "LookupRuntimeExporter";
      for (const message of warnings ?? []) {
        record(issues, { source, severity: "warning", message }, "metadata export");
      }
    }
    const exportWarnings = issues.size;
    for (const log of logs) {
      if (log.text) collect(log.text, log.phase, issues, log.phase === "export" ? probes : undefined, exportWarnings);
    }
    if (complete && !verified) {
      record(issues, { source: "Paper", severity: "error", message: "incomplete logs",
        reason: "missing fresh startup logs" }, "daily check");
    }
    const { previous, reset } = await loadHistory(file);
    const observed = new Set(issues.keys());
    const fresh = [...observed.difference(previous)].map((key) => issues.get(key));
    const details = preview(fresh);
    if (reset) details.push("rebuilding damaged alert history");
    if (details.length) await notify("[refresh] NOTIFY Test server needs attention. " + details.join(", "));
    const active = verified ? observed : previous.union(observed);
    if (reset || fresh.length || active.size !== previous.size) await save(file, [...active]);
  };
}
