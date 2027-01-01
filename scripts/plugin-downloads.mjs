import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecommendedPaper, ZRIPS_PAPER_VERSION } from "../src/paperPolicy.js";
import { comparePluginRelease, PLACEHOLDER_DEV } from "../src/versionComparison.js";
import { createVersionService } from "../src/versionCatalog.js";
import { describeFailure, upstreamFailureCode, UpstreamHttpError } from "../src/upstreamResilience.js";
import { readBoundedResponseBytes, readBoundedResponseJson } from "../src/upstreamResponse.js";
import { verifyVaultHooks } from "./cmi-vault.mjs";
import { macNameTableWarning, verifyMacProbeJar } from "./paper-launcher.mjs";
import { PLUGIN_DEFINITIONS } from "./plugin-definitions.mjs";
import { readRuntimeCompatibility, runtimeServerPaths } from "./runtime-compatibility.mjs";
import { readPluginMetadata } from "./version-catalog.mjs";

const MAX_JAR_BYTES = 32 * 1024 * 1024;
const publicSources = new Map([
  ["luckperms", "https://metadata.luckperms.net/data/all"],
  ["placeholderapi", "https://ci.extendedclip.com/job/PlaceholderAPI/lastSuccessfulBuild/api/json"],
  ["residence", "https://zrips.net/Residence/"],
]);
const supported = new Map(PLUGIN_DEFINITIONS.map(({ id, pluginName }) => [id, pluginName]));
supported.set("luckperms", "LuckPerms");
supported.set("placeholderapi", "PlaceholderAPI");
const numeric = /^\d{1,8}(?:\.\d{1,8}){1,5}$/;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const commandOptions = { timeout: 10_000, maxBuffer: 2 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] };

function matchesFilename(filename, plugin) {
  const prefix = plugin.id === "luckperms" ? "LuckPerms-Bukkit" : plugin.pluginName;
  if (!filename.toLowerCase().startsWith(prefix.toLowerCase())) return false;
  const suffix = filename.slice(prefix.length);
  return /^(?:[-_]?\d+(?:\.\d+)+(?:-DEV)?(?:-(?:build-)?\d+)?)?(?: (?:\(\d+\)|\d+))?\.jar$/i.test(suffix);
}

// The first URL is the download. A referrer alone does not identify the source.
// Never print or contact a URL from a file's extended attributes.
export function downloadOrigin(file) {
  try {
    const hex = execFileSync("/usr/bin/xattr", ["-px", "com.apple.metadata:kMDItemWhereFroms", file], commandOptions);
    const input = Buffer.from(hex.toString().replace(/\s/g, ""), "hex");
    const plist = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], { ...commandOptions, input });
    const [source] = JSON.parse(plist);
    const url = new URL(source);
    if (url.protocol === "https:" && !url.port && !url.username && !url.password) return url;
  } catch {
    // Public artifacts can also be authenticated by matching their official bytes.
  }
  return null;
}

async function readCandidate(file, temp, plugin, installed, originFor) {
  const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || !before.size || before.size > MAX_JAR_BYTES) throw new Error();
    const bytes = Buffer.alloc(before.size);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead !== bytes.length) throw new Error();
    const source = originFor(file);
    const after = await fs.lstat(file);
    if (before.ino !== after.ino || before.dev !== after.dev || before.ctimeMs !== after.ctimeMs ||
        before.size !== after.size || !after.isFile()) throw new Error();

    return inspectCandidate(bytes, temp, plugin, installed, source);
  } finally {
    await handle.close();
  }
}

async function inspectCandidate(bytes, temp, plugin, installed, source) {
  await fs.writeFile(temp, bytes, { mode: 0o600 });
  const metadata = await readPluginMetadata(temp, { strict: true });
  const { name, version, main } = metadata;
  const papi = plugin.id === "placeholderapi";
  const dev = papi && version.match(PLACEHOLDER_DEV);
  if (name !== installed.name || main !== installed.main || !main ||
      !(numeric.test(version) || (dev && numeric.test(dev[1]) && dev[2].length <= 8))) throw new Error();
  if (!papi && comparePluginRelease(plugin, { version }) >= 0) return null;
  const jenkins = source?.hostname === "ci.extendedclip.com" &&
    source.pathname.match(/^\/job\/PlaceholderAPI\/([1-9]\d{0,7})\/artifact\/build\/libs\/PlaceholderAPI-([^/]+)\.jar$/);
  const build = papi ? Number(dev?.[2] || (jenkins?.[2] === version && jenkins[1])) : undefined;
  if (papi && !build) throw new Error();
  if (comparePluginRelease(plugin, { version, build }) >= 0) return null;
  const unzip = (...args) => execFileSync("unzip", [...args, temp], commandOptions).toString();
  const sizes = unzip("-Z", "-t").match(/^(\d+) files?, (\d+) bytes uncompressed/);
  if (!sizes || Number(sizes[1]) > 20000 || Number(sizes[2]) > 128 * 1024 * 1024) throw new Error();
  const entries = unzip("-Z1").trimEnd().split(/\r?\n/);
  if (entries.length !== Number(sizes[1]) || new Set(entries).size !== entries.length ||
      entries.some((entry) => /(^\/|\\|(?:^|\/)\.\.?(?:\/|$)|^paper-plugin\.yml$)/i.test(entry)) ||
      !entries.includes(main.replaceAll(".", "/") + ".class")) throw new Error();
  unzip("-tqq");

  const prefix = plugin.id === "luckperms" ? "LuckPerms-Bukkit-" :
    plugin.pluginName + (plugin.jar.startsWith(plugin.pluginName + "-") ? "-" : "");
  const jar = papi ? `PlaceholderAPI-${dev ? dev[1] + "-DEV" : version}-build-${build}.jar` : `${prefix}${version}.jar`;
  return { id: plugin.id, plugin, version, build, jar, sha256: sha256(bytes), bytes, source };
}

async function jarNames(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const jars = entries.filter((entry) => entry.name.toLowerCase().endsWith(".jar"));
  if (jars.some((entry) => !entry.isFile())) throw new Error("Unexpected link or directory in plugin inventory.");
  return jars.map((entry) => entry.name).sort();
}

export async function scanDownloads(root, {
  downloads = path.join(os.homedir(), "Downloads"), originFor = downloadOrigin, allowUnavailable = false,
} = {}) {
  const compatibility = await readRuntimeCompatibility(root);
  const catalog = JSON.parse(await fs.readFile(path.join(root, "data/versions.json"), "utf8"));
  if (!isRecommendedPaper(compatibility.paperVersion, compatibility.paperChannel) ||
      !isRecommendedPaper(catalog.paper.version, catalog.paper.channel) ||
      !Number.isSafeInteger(compatibility.paperBuild) || compatibility.paperBuild < catalog.paper.build) {
    throw new Error(`Automatic plugin refresh requires the stable ${ZRIPS_PAPER_VERSION} Paper pin without a downgrade.`);
  }
  const { templateDirectory } = runtimeServerPaths(root, compatibility);
  const plugins = path.join(templateDirectory, "plugins");
  if (!(await fs.lstat(plugins)).isDirectory()) {
    throw new Error("Template plugins must be a real directory.");
  }
  const installed = await jarNames(plugins);
  if (!isDeepStrictEqual(installed, catalog.plugins.map((p) => p.jar).sort())) {
    throw new Error("The template plugin inventory differs from the clean catalog.");
  }
  const candidates = [];
  const blocked = [];
  let files = [];
  try {
    if (!(await fs.lstat(downloads)).isDirectory()) throw new Error("Downloads must be a real directory.");
    files = (await fs.readdir(downloads, { withFileTypes: true })).filter((entry) => entry.isFile());
  } catch (error) {
    if (!allowUnavailable) throw error;
    blocked.push({ id: "downloads", reason: "Downloads folder unavailable" });
  }
  let inspected = 0;
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-jar-"));
  try {
    for (const plugin of catalog.plugins) {
      if (!supported.has(plugin.id) || supported.get(plugin.id) !== plugin.pluginName) continue;
      const matches = files.filter((entry) => matchesFilename(entry.name, plugin));
      if (!matches.length) continue;
      const active = path.join(plugins, plugin.jar);
      const old = await readPluginMetadata(active, { strict: true });
      if (old.name !== plugin.pluginName || old.version !== plugin.version) {
        throw new Error(`${plugin.label} template differs from the clean catalog.`);
      }
      let newest;
      let conflict = false;
      for (const entry of matches) {
        inspected++;
        try {
          const item = await readCandidate(path.join(downloads, entry.name), path.join(temp, "candidate.jar"), plugin, old, originFor);
          if (!item) continue;
          const diff = newest ? comparePluginRelease(item, newest) : 1;
          if (diff > 0) {
            newest = item;
            conflict = false;
          } else if (diff === 0) {
            if (item.sha256 !== newest.sha256) conflict = true;
            else if (!newest.source && item.source) newest = item;
          }
        } catch {
          blocked.push({ id: plugin.id, reason: "Incomplete JAR, invalid identity or unsupported build" });
        }
      }
      if (conflict) blocked.push({ id: plugin.id, reason: "Different JARs claim the same newest release" });
      else if (newest) candidates.push(newest);
    }
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
  return { catalog, compatibility, inspected, candidates, blocked };
}

export function summary(plan) {
  return {
    inspected: plan.inspected,
    candidates: plan.candidates.map(({ id, plugin, version, build, sha256 }) => ({ id, from: plugin.version, version, build, sha256 })),
    blocked: plan.blocked,
  };
}

// Resolve the artifact from trusted identifiers, never from an arbitrary metadata URL.
function officialArtifact({ id, plugin, source, version, build }) {
  if (id === "placeholderapi") {
    return `https://ci.extendedclip.com/job/PlaceholderAPI/${build}/artifact/build/libs/PlaceholderAPI-${version}.jar`;
  }
  if (id === "luckperms") {
    const number = source?.hostname === "download.luckperms.net" && source.pathname.match(/^\/([1-9]\d{0,8})\/bukkit\/loader\//)?.[1];
    if (number) return `https://download.luckperms.net/${number}/bukkit/loader/LuckPerms-Bukkit-${version}.jar`;
  }
  if (plugin.resourceId && ["spigotmc.org", "www.spigotmc.org"].includes(source?.hostname) &&
      source.pathname.match(/^\/resources\/(?:[^/]+\.)?(\d+)\/download\/?$/)?.[1] === String(plugin.resourceId)) {
    return null; // Personalized Spigot downloads have no shared public digest.
  }
  if (id === "residence") return `https://zrips.net/Residence/download.php?file=Residence${version}.jar`;
  throw new Error(`${plugin.label} lacks a matching official download origin.`);
}

async function officialResponse(url, request, timeout) {
  const response = await request(url, {
    headers: { "user-agent": "LookupBot/0.1 (+https://github.com/mrfdev/CMIBot)" },
    redirect: "error", signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new UpstreamHttpError(response.status);
  }
  return response;
}

async function verifyBytes(url, item, request) {
  const response = await officialResponse(url, request, 30_000);
  const digest = createHash("sha256");
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > item.bytes.length) break;
    digest.update(chunk);
  }
  if (length !== item.bytes.length || digest.digest("hex") !== item.sha256) {
    throw new Error(`${item.plugin.label} does not match the official artifact.`);
  }
}

function releaseChecker(root, request) {
  return createVersionService({
    workspaceRoot: root,
    versions: { catalogPath: "data/versions.json", retryMaxAttempts: 1, requestTimeoutMs: 12_000 },
  }, { fetch: request });
}

export async function verifyDownloads(root, plan, request = globalThis.fetch) {
  const versions = releaseChecker(root, request);
  for (const item of plan.candidates) await verifyLocalCandidate(item, versions, request);
}

async function verifyLocalCandidate(item, versions, request) {
  const { plugin, version, build } = item;
  const url = officialArtifact(item);
  // Compare against the proposed release so a lagging primary triggers the normal fallback.
  const release = await versions.checkPluginRelease({ ...plugin, version, build }).catch((error) => {
    throw new Error(`${plugin.label} release check failed. ${describeFailure(upstreamFailureCode(error))}`);
  });
  if (release.version !== version || release.build !== build) {
    throw new Error(`${plugin.label} ${version} does not match the latest confirmed release.`);
  }
  if (url) await verifyBytes(url, item, request);
}

// Automatic downloads are restricted to providers with a fixed, verifiable JAR route.
// The metadata and the artifact are each fetched at most once in a daily run.
async function publicCandidate(plugin, local, templateDirectory, versions, request) {
  const { id, versionSource } = plugin;
  const endpoint = publicSources.get(id);
  if (versionSource?.url !== endpoint) throw new Error("Unexpected release provider.");
  let release;
  let source;
  if (id === "luckperms") {
    const metadata = await readBoundedResponseJson(await officialResponse(endpoint, request, 12_000));
    release = { version: metadata?.version };
    source = metadata?.downloads?.bukkit;
  } else {
    // Maven can inform /lookup latest, but only Jenkins can authorize a JAR.
    release = await versions.checkPluginRelease(plugin, { primaryOnly: id === "placeholderapi" });
  }
  const { version, build } = release;
  const dev = id === "placeholderapi" && PLACEHOLDER_DEV.exec(version);
  if (typeof version !== "string" || !numeric.test(dev ? dev[1] : version)) throw new Error("Expected a release version.");
  if (local && comparePluginRelease(local, release) > 0) throw new Error("Unconfirmed download.");
  if (comparePluginRelease(plugin, release) >= 0) return null;
  if (id === "placeholderapi" && (release.fallback || !Number.isSafeInteger(build) || build < 1 || build > 99999999)) {
    throw new Error("Missing authoritative Jenkins build.");
  }
  if (dev && build <= plugin.build) return null;
  const url = officialArtifact({ id, plugin, version, build, source: source && new URL(source) });
  if (id === "luckperms" && url !== source) throw new Error("Unexpected LuckPerms Bukkit URL.");
  const installed = await readPluginMetadata(path.join(templateDirectory, "plugins", plugin.jar), { strict: true });
  if (installed.name !== plugin.pluginName || installed.version !== plugin.version) throw new Error("Unexpected template.");
  const bytes = await readBoundedResponseBytes(await officialResponse(url, request, 30_000), { maxBytes: MAX_JAR_BYTES });
  if (local && comparePluginRelease(local, release) === 0 && local.sha256 !== sha256(bytes)) {
    throw new Error("Conflicting local artifact.");
  }
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-official-"));
  try {
    const item = await inspectCandidate(bytes, path.join(temp, "candidate.jar"), plugin, installed, new URL(url));
    if (item?.version !== version || item.build !== build) throw new Error("Artifact differs from release.");
    return item;
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

export async function prepareDailyUpdates(root, { request = globalThis.fetch, ...options } = {}) {
  const plan = await scanDownloads(root, { ...options, allowUnavailable: true });
  const { templateDirectory } = runtimeServerPaths(root, plan.compatibility);
  const versions = releaseChecker(root, request);
  const candidates = [];
  for (const plugin of plan.catalog.plugins) {
    const { id } = plugin;
    if (supported.get(id) !== plugin.pluginName || plan.blocked.some((entry) => entry.id === id)) continue;
    const local = plan.candidates.find((item) => item.id === id);
    try {
      if (publicSources.has(id)) {
        const item = await publicCandidate(plugin, local, templateDirectory, versions, request);
        if (item) candidates.push(item);
      } else if (local) {
        await verifyLocalCandidate(local, versions, request);
        candidates.push(local);
      }
    } catch (error) {
      const code = upstreamFailureCode(error);
      const reason = code === "metadata" ? "Unverified release, origin or JAR contents" : describeFailure(code);
      plan.blocked.push({ id, reason });
    }
  }
  return { ...plan, candidates, daily: true };
}

export async function installCandidates(directory, plan) {
  for (const item of plan.candidates) {
    if (sha256(item.bytes) !== item.sha256) throw new Error("Candidate changed after verification.");
    await fs.writeFile(path.join(directory, item.jar), item.bytes, { flag: "wx", mode: 0o600 });
    await fs.unlink(path.join(directory, item.plugin.jar));
  }
}

export function verifyStartup(log, plugins) {
  const stopped = log.indexOf("Stopping server");
  const ready = log.indexOf("Done (");
  const exported = log.indexOf("[LookupRuntimeExporter] LOOKUP_EXPORT_COMPLETE");
  if (ready < 0 || exported < ready || stopped < exported) throw new Error("Incomplete plugin startup or export.");
  if (/\b(?:ERROR|SEVERE|FATAL)\]:/.test(log)) throw new Error("Unexpected Paper error in the local server log.");
  verifyVaultHooks(log);
  const startup = log.slice(0, ready).split(/\r?\n/);
  for (const { pluginName, version } of plugins) {
    const line = `[${pluginName}] Enabling ${pluginName} v${version}`;
    if (!startup.some((entry) => entry.trimEnd().endsWith(line)) ||
        log.slice(0, stopped).includes(`[${pluginName}] Disabling ${pluginName} v`)) {
      throw new Error(`${pluginName} ${version} did not stay enabled through export.`);
    }
  }
}

export async function verifyExport(root, plan, catalog, { firstBootOnly = false } = {}) {
  const { serverDirectory, serversRoot, templateDirectory } = runtimeServerPaths(root, plan.compatibility);
  const expected = plan.catalog.plugins.map((plugin) => {
    const replacement = plan.candidates.find((item) => item.id === plugin.id);
    return replacement ? { ...plugin, version: replacement.version, jar: replacement.jar, build: replacement.build } : plugin;
  });
  const inventory = (plugins) => plugins.map(({ id, pluginName, version, build, jar }) => [id, pluginName, version, build, jar]).sort();
  if (!isRecommendedPaper(catalog.paper.version, catalog.paper.channel) ||
      catalog.paper.build !== plan.compatibility.paperBuild || !isDeepStrictEqual(catalog.companions, plan.catalog.companions) ||
      !isDeepStrictEqual(inventory(catalog.plugins), inventory(expected))) {
    throw new Error("Unexpected plugin, companion or Paper change in the clean export.");
  }
  const plugins = path.join(serverDirectory, "plugins");
  if (!isDeepStrictEqual(await jarNames(plugins), [...expected.map((p) => p.jar), "LookupRuntimeExporter.jar"].sort())) {
    throw new Error("Unexpected JARs in the disposable server.");
  }
  for (const item of [...expected, ...catalog.companions.filter((entry) => entry.jar)]) {
    const group = item.location ?? "plugins";
    const candidate = plan.candidates.find((entry) => entry.id === item.id);
    const digest = candidate?.sha256 ?? sha256(await fs.readFile(path.join(templateDirectory, group, item.jar)));
    if (sha256(await fs.readFile(path.join(serverDirectory, group, item.jar))) !== digest) {
      throw new Error(`${item.label} JAR changed during the refresh.`);
    }
  }
  const refresh = await fs.readFile(path.join(serversRoot, "refresh-last.log"), "utf8");
  verifyStartup(refresh, expected);
  const needsTable = plan.probeMacNameTable && macNameTableWarning(refresh, catalog.paper.build, false);
  if (plan.probeMacNameTable) {
    await verifyMacProbeJar(plan, catalog.paper, templateDirectory, serverDirectory, needsTable);
  }
  if (!firstBootOnly) {
    const smoke = await fs.readFile(path.join(serversRoot, "smoke-java27-last.log"), "utf8");
    verifyStartup(smoke, expected);
    if (plan.luckPermsNeedsMutation !== undefined && /WARNING: Final field .* by class me\.lucko\.luckperms\./.test(smoke)) {
      throw new Error("LuckPerms still reports a final-field mutation on the verification boot.");
    }
    if (plan.probeMacNameTable && macNameTableWarning(smoke, catalog.paper.build, needsTable)) {
      throw new Error("OSHI still reports a macOS name warning on the verification boot.");
    }
  }
  return needsTable;
}

function runCheck(root, script) {
  return new Promise((resolve, reject) => {
    const child = spawn("npm", ["run", script], { cwd: root, stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`npm run ${script} failed. No plugin upgrades were promoted.`));
    });
  });
}

async function replaceManifest(file, expected, contents) {
  const temp = file + "." + randomUUID();
  try {
    await fs.writeFile(temp, contents, { flag: "wx" });
    if (!(await fs.lstat(file)).isFile() || await fs.readFile(file, "utf8") !== expected) {
      throw new Error("Compatibility manifest changed during validation. Inspect the working copy.");
    }
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

export async function checkAndPromoteDownloads(root, plan, catalog, check = runCheck) {
  for (const script of ["check", "check:paper"]) await check(root, script);
  const item = plan.daily && plan.candidates.find((entry) => entry.id === "luckperms");
  if (!item && !plan.probeMacNameTable) return smokeAndPromote(root, plan, catalog, check);

  if (item && (typeof plan.luckPermsNeedsMutation !== "boolean" || item.source?.href !== officialArtifact(item) ||
      item.jar !== `LuckPerms-Bukkit-${item.version}.jar` || sha256(item.bytes) !== item.sha256)) {
    throw new Error("Missing LuckPerms probe or unverified candidate.");
  }
  // Verify the exact installed bytes, full plugin inventory and first boot before
  // granting anything to the second JVM. The normal smoke command reads this file.
  const needsTable = await verifyExport(root, plan, catalog, { firstBootOnly: true });
  const file = path.join(root, "runtime-exporter/compatibility.json");
  const original = await fs.readFile(file, "utf8");
  const next = JSON.parse(original);
  if (!isDeepStrictEqual(next, plan.compatibility)) throw new Error("Compatibility manifest changed during refresh.");
  if (item) {
    if (plan.luckPermsNeedsMutation) next.luckPermsFinalFieldMutation = { jar: item.jar, sha256: item.sha256 };
    else delete next.luckPermsFinalFieldMutation;
    console.log(`[refresh] LuckPerms ${item.version}: verifying ${plan.luckPermsNeedsMutation ? "the final-field grant" : "Java defaults"}.`);
  }
  if (plan.probeMacNameTable) {
    if (needsTable) next.macOs27NameTable = { paperBuild: catalog.paper.build, sha256: plan.paperSha256 };
    else delete next.macOs27NameTable;
    console.log(`[refresh] Paper ${catalog.paper.build}: verifying ${needsTable ? "the macOS 27 name table" : "the standard launcher"}.`);
  }
  const proposed = isDeepStrictEqual(next, plan.compatibility) ? original : JSON.stringify(next, null, 2) + "\n";
  if (proposed !== original) await replaceManifest(file, original, proposed);
  try {
    await smokeAndPromote(root, plan, catalog, check, next);
  } catch (error) {
    if (proposed !== original) await replaceManifest(file, proposed, original);
    throw error;
  }
}

async function smokeAndPromote(root, plan, catalog, check, expectedCompatibility) {
  await check(root, "smoke:java27");
  const saved = JSON.parse(await fs.readFile(path.join(root, "data/versions.json"), "utf8"));
  if (!isDeepStrictEqual(saved, catalog)) throw new Error("The generated catalog changed during validation.");
  await verifyExport(root, plan, catalog);
  if (expectedCompatibility && !isDeepStrictEqual(await readRuntimeCompatibility(root), expectedCompatibility)) {
    throw new Error("Compatibility manifest changed during the verification boot.");
  }
  if (!plan.candidates.length) return;
  const { templateDirectory, serversRoot } = runtimeServerPaths(root, plan.compatibility);
  const plugins = path.join(templateDirectory, "plugins");
  const archive = path.join(serversRoot, "plugin-archive");
  await fs.mkdir(archive, { recursive: true });
  const batch = await fs.mkdtemp(path.join(archive, "downloads-"));
  const previous = path.join(batch, "previous");
  const next = path.join(batch, "next");
  await fs.cp(plugins, next, { recursive: true });
  await installCandidates(next, plan);
  await fs.rename(plugins, previous);
  try {
    await fs.rename(next, plugins);
  } catch (error) {
    await fs.rename(previous, plugins);
    throw error;
  }
  console.log(`[refresh] Previous template plugins saved in servers/plugin-archive/${path.basename(batch)}/previous`);
}

if (import.meta.main) {
  if (process.argv.length > 3 || !["scan", undefined].includes(process.argv[2])) throw new Error("Expected scan.");
  const plan = await scanDownloads(path.resolve(import.meta.dirname, ".."));
  console.log(JSON.stringify(summary(plan), null, 2));
}
