import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildRuntimeExporter } from "./build-runtime-exporter.mjs";
import { watchDailyServerLogs } from "./daily-server-alerts.mjs";
import { isExcludedSnapshotPath, isGeneratedSource } from "../src/snapshotPolicy.js";
import { shouldProbeMacNameTable } from "./paper-launcher.mjs";
import { PLUGIN_DEFINITIONS } from "./plugin-definitions.mjs";
import { writeGeneratedJarIndexes } from "./plugin-jar-indexes.mjs";
import {
  checkAndPromoteDownloads,
  installCandidates,
  prepareDailyUpdates,
  scanDownloads,
  summary,
  verifyDownloads,
} from "./plugin-downloads.mjs";
import {
  assertJavaFeature,
  javaProcessEnvironment,
  readRuntimeCompatibility,
  resolveJavaTool,
  runtimeServerPaths,
} from "./runtime-compatibility.mjs";
import { checkPaperEula, runPaperSmoke } from "./smoke-paper-runtime.mjs";
import { writeVersionCatalog } from "./version-catalog.mjs";
import { verifyServer } from "./verify-paper-compatibility.mjs";

const execFileAsync = promisify(execFile);
const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(scriptDirectory, "..");
const compatibility = await readRuntimeCompatibility(workspaceRoot);
const { serversRoot, templateDirectory, serverDirectory } = runtimeServerPaths(workspaceRoot, compatibility);
const exporterTimeoutMs = 60_000;

function assertSafeServerPath(candidate, { allowTemplate = false } = {}) {
  const relative = path.relative(serversRoot, candidate);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Unsafe server path: ${candidate}`);
  }
  if (!allowTemplate && path.basename(candidate).startsWith("_template")) {
    throw new Error(`Refusing to modify the template server: ${candidate}`);
  }
}

async function pathExists(candidate) {
  try {
    await fs.access(candidate);
    return true;
  } catch {
    return false;
  }
}

async function sanitizeClone() {
  assertSafeServerPath(serverDirectory);
  const pluginsDirectory = path.join(serverDirectory, "plugins");
  const pluginEntries = await fs.readdir(pluginsDirectory, { withFileTypes: true });

  for (const entry of pluginEntries) {
    if (entry.isDirectory() || entry.name.toLowerCase() === ".ds_store") {
      await fs.rm(path.join(pluginsDirectory, entry.name), { recursive: true, force: true });
    }
  }

  const generatedRootEntries = [
    "banned-ips.json",
    "banned-players.json",
    "bukkit.yml",
    "commands.yml",
    "config",
    "help.yml",
    "logs",
    "ops.json",
    "permissions.yml",
    "spigot.yml",
    "usercache.json",
    "whitelist.json",
    "world",
    "world_nether",
    "world_the_end",
  ];

  for (const entry of generatedRootEntries) {
    await fs.rm(path.join(serverDirectory, entry), { recursive: true, force: true });
  }

  const statePath = path.join(serverDirectory, "paperscript", "state.json");
  if (await pathExists(statePath)) {
    const state = JSON.parse(await fs.readFile(statePath, "utf8"));
    state.server_dir = serverDirectory;
    await fs.writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  }
}

async function cloneTemplate() {
  assertSafeServerPath(templateDirectory, { allowTemplate: true });
  assertSafeServerPath(serverDirectory);
  if (!(await pathExists(templateDirectory))) {
    throw new Error(`Template server was not found at ${templateDirectory}`);
  }

  await fs.cp(templateDirectory, serverDirectory, {
    recursive: true,
    force: false,
    errorOnExist: true,
  });
  await sanitizeClone();
}

async function patchPaperLibraries(javaBinary, paperJar) {
  console.log("[refresh] Preparing the exact Paper libraries in the disposable clone...");
  const { stdout, stderr } = await execFileAsync(
    javaBinary,
    [
      "-Dpaperclip.patchonly=true",
      "-Dfile.encoding=UTF-8",
      "-jar",
      paperJar,
    ],
    {
      cwd: serverDirectory,
      encoding: "utf8",
      env: javaProcessEnvironment(),
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (stdout.trim()) {
    process.stdout.write(`${stdout.trim()}\n`);
  }
  if (stderr.trim()) {
    process.stderr.write(`${stderr.trim()}\n`);
  }
}

async function collectGeneratedFiles(root, target, current = root) {
  const files = [];
  for (const entry of await fs.readdir(current, { withFileTypes: true })) {
    const absolutePath = path.join(current, entry.name);
    const relativePath = path.relative(root, absolutePath);
    if (entry.isDirectory()) {
      if (!isExcludedSnapshotPath(`${relativePath}/`)) {
        files.push(...(await collectGeneratedFiles(root, target, absolutePath)));
      }
      continue;
    }
    if (entry.isFile() && isGeneratedSource(path.join(target, relativePath))) {
      files.push(relativePath);
    }
  }
  return files;
}

async function clearGeneratedTarget(targetDirectory) {
  if (!(await pathExists(targetDirectory))) {
    await fs.mkdir(targetDirectory, { recursive: true });
    return;
  }

  for (const entry of await fs.readdir(targetDirectory, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name === "data") {
      continue;
    }
    await fs.rm(path.join(targetDirectory, entry.name), { recursive: true, force: true });
  }
}

async function syncGeneratedPlugin(definition) {
  const sourceDirectory = path.join(serverDirectory, "plugins", definition.serverDirectory);
  const targetDirectory = path.join(workspaceRoot, definition.targetDirectory);
  if (!(await pathExists(sourceDirectory))) {
    throw new Error(`${definition.label} did not generate ${sourceDirectory}`);
  }

  const files = await collectGeneratedFiles(sourceDirectory, definition.targetDirectory);
  await clearGeneratedTarget(targetDirectory);
  for (const relativePath of files) {
    const sourcePath = path.join(sourceDirectory, relativePath);
    const targetPath = path.join(targetDirectory, relativePath);
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.copyFile(sourcePath, targetPath);
  }
  return files.length;
}

async function syncGeneratedData() {
  const results = [];
  for (const definition of PLUGIN_DEFINITIONS) {
    const fileCount = await syncGeneratedPlugin(definition);
    results.push({ label: definition.label, fileCount });
  }
  return results;
}

async function validateGeneratedData() {
  for (const definition of PLUGIN_DEFINITIONS) {
    const sourceDirectory = path.join(serverDirectory, "plugins", definition.serverDirectory);
    if (!(await pathExists(sourceDirectory))) {
      throw new Error(`${definition.label} did not generate ${sourceDirectory}`);
    }
    for (const requiredFile of definition.requiredGeneratedFiles ?? []) {
      const requiredPath = path.join(sourceDirectory, requiredFile);
      if (!isGeneratedSource(path.join(definition.targetDirectory, requiredFile)) || !(await pathExists(requiredPath))) {
        throw new Error(`${definition.label} did not generate required clean file ${requiredPath}`);
      }
    }
  }
}

async function backupRepositoryData(backupDirectory) {
  const entries = [];
  const candidates = [
    ...PLUGIN_DEFINITIONS.map((definition) => definition.targetDirectory),
    ...PLUGIN_DEFINITIONS.map((definition) => definition.dataDirectory),
  ]
    .filter(Boolean)
    .map((relativePath) => path.resolve(workspaceRoot, relativePath));
  const managedDirectories = [...new Set(candidates)]
    .sort((left, right) => left.length - right.length)
    .filter(
      (candidate, index, values) =>
        !values.slice(0, index).some((parent) => {
          const relative = path.relative(parent, candidate);
          return relative && !relative.startsWith("..") && !path.isAbsolute(relative);
        }),
    );

  for (const targetPath of managedDirectories) {
    const relativePath = path.relative(workspaceRoot, targetPath);
    const backupPath = path.join(backupDirectory, "managed", relativePath);
    const existed = await pathExists(targetPath);
    if (existed) {
      await fs.mkdir(path.dirname(backupPath), { recursive: true });
      await fs.cp(targetPath, backupPath, { recursive: true });
    }
    entries.push({ targetPath, backupPath, existed, isDirectory: true });
  }

  const catalogPath = path.join(workspaceRoot, "data", "versions.json");
  const catalogBackupPath = path.join(backupDirectory, "versions.json");
  const catalogExisted = await pathExists(catalogPath);
  if (catalogExisted) {
    await fs.mkdir(path.dirname(catalogBackupPath), { recursive: true });
    await fs.copyFile(catalogPath, catalogBackupPath);
  }
  entries.push({
    targetPath: catalogPath,
    backupPath: catalogBackupPath,
    existed: catalogExisted,
    isDirectory: false,
  });

  return entries;
}

async function restoreRepositoryData(entries) {
  for (const entry of entries) {
    await fs.rm(entry.targetPath, { recursive: entry.isDirectory, force: true });
    if (!entry.existed) {
      continue;
    }
    await fs.mkdir(path.dirname(entry.targetPath), { recursive: true });
    if (entry.isDirectory) {
      await fs.cp(entry.backupPath, entry.targetPath, { recursive: true });
    } else {
      await fs.copyFile(entry.backupPath, entry.targetPath);
    }
  }
  console.error("[refresh] Restored the previous repository lookup data.");
}

async function restoreBackup(backupDirectory) {
  if (!(await pathExists(backupDirectory))) {
    return;
  }
  if (await pathExists(serverDirectory)) {
    const failedDirectory = `${serverDirectory}.failed-${Date.now()}`;
    await fs.rename(serverDirectory, failedDirectory);
    console.error(`[refresh] Failed clone retained at ${failedDirectory}`);
  }
  await fs.rename(backupDirectory, serverDirectory);
  console.error(`[refresh] Restored the previous working server at ${serverDirectory}`);
}

async function retainFailedClone() {
  if (!(await pathExists(serverDirectory))) {
    return;
  }
  const failedDirectory = `${serverDirectory}.failed-${Date.now()}`;
  await fs.rename(serverDirectory, failedDirectory);
  console.error(`[refresh] Failed clone retained at ${failedDirectory}`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || !["--downloads", "--daily"].includes(args[0]))) {
    throw new Error("Usage: npm run refresh:data [-- --downloads|--daily]");
  }
  // Verify downloads before moving the old clone or running any plugin code.
  const daily = args.includes("--daily");
  const plan = daily ? await prepareDailyUpdates(workspaceRoot) :
    args.includes("--downloads") ? await scanDownloads(workspaceRoot) : null;
  if (plan) {
    console.log("[refresh] Plugin update plan", JSON.stringify(summary(plan)));
    plan.paperSha256 = await verifyServer(templateDirectory, compatibility, { requireApi: false });
    if (!daily) await verifyDownloads(workspaceRoot, plan);
    const age = Date.now() - Date.parse(plan.catalog.generatedAt);
    if (daily && !plan.candidates.length && compatibility.paperBuild === plan.catalog.paper.build &&
        age >= 0 && age < 18 * 60 * 60 * 1000) {
      console.log("[refresh] No verified changes. Clean snapshot is under 18 hours old.");
      return;
    }
  }
  await checkPaperEula(templateDirectory);
  const javaBinary = await resolveJavaTool(compatibility, {
    feature: compatibility.javaTestTarget,
    tool: "java",
  });
  const javaVersion = await assertJavaFeature(javaBinary, compatibility.javaTestTarget);
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDirectory = path.join(serversRoot, `.refresh-backup-Paper-${compatibility.paperVersion}-${timestamp}`);
  const repositoryBackupDirectory = path.join(serversRoot, `.refresh-backup-repository-${timestamp}`);
  let backupCreated = false;
  let repositoryBackupEntries = [];
  let refreshCompleted = false;
  let reportServerIssues;
  let jarIndexResults;

  try {
    if (await pathExists(serverDirectory)) {
      assertSafeServerPath(serverDirectory);
      await fs.rename(serverDirectory, backupDirectory);
      backupCreated = true;
      console.log(`[refresh] Previous working server moved to ${backupDirectory}`);
    }

    console.log(`[refresh] Cloning immutable template into ${serverDirectory}`);
    await cloneTemplate();
    if (plan) await installCandidates(path.join(serverDirectory, "plugins"), plan);
    await patchPaperLibraries(javaBinary, compatibility.paperJar);
    console.log("[refresh] Building the internal runtime metadata exporter...");
    const runtimeExporterJar = await buildRuntimeExporter(workspaceRoot, serverDirectory);
    await fs.copyFile(
      runtimeExporterJar,
      path.join(serverDirectory, "plugins", "LookupRuntimeExporter.jar"),
    );
    console.log(
      `[refresh] Starting Paper ${compatibility.paperVersion} build ${compatibility.paperBuild} ` +
        `${compatibility.paperChannel} with ${javaBinary} (${javaVersion.version}, ${javaVersion.vendor})...`,
    );
    const probe = daily && plan.candidates.find((item) => item.id === "luckperms");
    if (daily) reportServerIssues = await watchDailyServerLogs(serversRoot);
    if (shouldProbeMacNameTable(plan, javaVersion)) plan.probeMacNameTable = true;
    const smoke = await runPaperSmoke({
      serverDirectory, javaBinary, javaVersion, compatibility, exporterTimeoutMs,
      probeMacNameTable: plan?.probeMacNameTable,
      probeLuckPerms: probe?.jar,
      logPath: path.join(serversRoot, "refresh-last.log"),
    });
    if (probe) plan.luckPermsNeedsMutation = smoke.luckPermsNeedsMutation;
    await validateGeneratedData();
    console.log("[refresh] Backing up managed repository data before synchronization...");
    repositoryBackupEntries = await backupRepositoryData(repositoryBackupDirectory);
    console.log("[refresh] Clean server stopped successfully; syncing generated files...");
    const syncResults = await syncGeneratedData();
    for (const result of syncResults) {
      console.log(`[refresh] ${result.label}: ${result.fileCount} clean files synchronized`);
    }

    jarIndexResults = await writeGeneratedJarIndexes(workspaceRoot, serverDirectory);
    for (const result of jarIndexResults) {
      console.log(
        `[refresh] ${result.label}: ${result.commandCount} commands, ${result.permissionCount} permissions, and ${result.placeholderCount} placeholders indexed from runtime and jar metadata`,
      );
      for (const warning of result.warnings ?? []) {
        console.warn(`[refresh] ${result.label}: ${warning}`);
      }
    }

    const { catalog, outputPath } = await writeVersionCatalog(workspaceRoot, serverDirectory);
    console.log(`[refresh] Version catalog written to ${outputPath}`);
    console.log(`[refresh] Paper ${catalog.paper.version} build ${catalog.paper.build ?? "unknown"}`);
    for (const plugin of catalog.plugins) {
      console.log(`[refresh] ${plugin.label}: ${plugin.version}`);
    }
    // Keep both restoration backups until the complete validation suite has passed.
    if (plan) {
      // The download promotion gate already runs the full Node test suite.
      await checkAndPromoteDownloads(workspaceRoot, plan, catalog);
    } else {
      console.log("[refresh] Checking documented lookups against the new indexes...");
      try {
        await execFileAsync(process.execPath, ["--test", "test/lookupExamples.test.js"], { cwd: workspaceRoot });
      } catch (error) {
        if (error.stdout) console.error(error.stdout.trim());
        throw error;
      }
    }
    refreshCompleted = true;
  } catch (error) {
    console.error(`[refresh] ${error instanceof Error ? error.message : error}`);
    if (repositoryBackupEntries.length) {
      try {
        await restoreRepositoryData(repositoryBackupEntries);
      } catch (restoreError) {
        console.error(
          `[refresh] Could not fully restore repository data from ${repositoryBackupDirectory}: ${restoreError.message}`,
        );
      }
    }
    if (backupCreated) {
      await restoreBackup(backupDirectory);
    } else {
      await retainFailedClone();
    }
    process.exitCode = 1;
  } finally {
    // Keep alerts independent of promotion and rollback, including on failed boots.
    try {
      await reportServerIssues?.({ complete: refreshCompleted, plan, indexResults: jarIndexResults });
    } catch {
      console.warn("[refresh] NOTIFY Test server alert check failed. Review the local logs and alert history.");
    }
  }

  if (!refreshCompleted) {
    return;
  }

  for (const [directory, label] of [
    [repositoryBackupDirectory, "repository-data"],
    ...(backupCreated ? [[backupDirectory, "previous-server"]] : []),
  ]) {
    try {
      await fs.rm(directory, { recursive: true, force: true });
      console.log(`[refresh] Removed the temporary ${label} backup after successful synchronization.`);
    } catch (error) {
      console.warn(`[refresh] Refresh succeeded, but ${directory} could not be removed: ${error.message}`);
    }
  }
}

await main();
