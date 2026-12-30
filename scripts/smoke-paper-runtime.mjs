import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyVaultHooks, verifyVaultJar, withCmiEconomy } from "./cmi-vault.mjs";
import { withPaperLauncher } from "./paper-launcher.mjs";
import {
  assertJavaFeature,
  javaProcessEnvironment,
  readRuntimeCompatibility,
  resolveJavaTool,
  runtimeServerPaths,
} from "./runtime-compatibility.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const workspaceRoot = path.resolve(path.dirname(scriptPath), "..");

function argumentValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? "" : "";
}

function stripAnsi(value) {
  return value.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "");
}

export async function checkPaperEula(serverDirectory) {
  const file = path.join(serverDirectory, "eula.txt");
  if (!(await fs.lstat(file)).isFile()) throw new Error("Paper requires a regular eula.txt file.");
  const settings = (await fs.readFile(file, "utf8")).split(/\r?\n/).filter((line) => /^\s*eula\b/.test(line));
  if (settings.length !== 1 || !/^\s*eula\s*=\s*true\s*$/i.test(settings[0])) {
    throw new Error("Paper requires an existing eula.txt with eula=true. Review the template before starting.");
  }
}

export async function runPaperSmoke(options) {
  await checkPaperEula(options.serverDirectory);
  const vaultJar = await verifyVaultJar(options.serverDirectory, options.compatibility);
  return withPaperLauncher(options, (launcher) =>
    withCmiEconomy(options.serverDirectory, () => launchPaper(options, vaultJar, launcher)),
  );
}

// LuckPerms updates final Bukkit permission fields as well as Brigadier suggestions.
// The JVM grant covers all classpath code, so let new or ambiguous builds run with Java's defaults.
async function needsLuckPermsCompatibility(serverDirectory, compatibility, javaVersion) {
  const pin = compatibility.luckPermsFinalFieldMutation;
  if (!pin || compatibility.paperVersion !== "26.3" || javaVersion?.feature !== 27 ||
      javaVersion.vendor !== "Oracle Corporation") return false;
  const plugins = path.join(serverDirectory, "plugins");
  const jars = (await fs.readdir(plugins, { withFileTypes: true }))
    .filter((entry) => /^LuckPerms.*\.jar$/i.test(entry.name));
  if (jars.length !== 1 || !jars[0].isFile() || jars[0].name !== pin.jar) return false;
  const bytes = await fs.readFile(path.join(plugins, jars[0].name));
  return createHash("sha256").update(bytes).digest("hex") === pin.sha256;
}

// Only inspect this boot's JVM stderr. A plugin log, a stale smoke log or the JVM's
// generic advice alone must never authorize a classpath-wide grant.
function luckPermsMutationWarning(stderr, serverDirectory, jar, temp) {
  const lines = stderr.split(/\r?\n/);
  const mutations = lines.filter((line) => line.startsWith("WARNING: Final field "));
  if (!mutations.some((line) => line.includes("by class me.lucko.luckperms."))) return false;
  const plugins = path.join(serverDirectory, "plugins");
  const recognized = mutations.every((line) => {
    const match = line.match(/^WARNING: Final field [\w$]+ in class [\w.$]+ has been mutated reflectively by class (me\.lucko\.luckperms\.[\w.$]+) in unnamed module @[\da-f]+ \((file:.*)\)$/);
    if (!match) return false;
    const source = fileURLToPath(match[2]);
    if (source === path.join(plugins, jar)) return true;
    // The Bukkit loader extracts its embedded plugin into java.io.tmpdir.
    if (match[1].startsWith("me.lucko.luckperms.bukkit.")) {
      return path.dirname(source) === temp && /^luckperms-jarinjar\d+\.jar\.tmp$/.test(path.basename(source));
    }
    return match[1].startsWith("me.lucko.luckperms.lib.commodore.") &&
      path.dirname(source) === path.join(plugins, "LuckPerms", "libs") &&
      /^commodore-[\w.-]+\.jar$/.test(path.basename(source));
  });
  if (!recognized || !lines.includes("WARNING: Use --enable-final-field-mutation=ALL-UNNAMED to avoid a warning")) {
    throw new Error("Ambiguous JVM final-field warning during the LuckPerms probe. Review the local log.");
  }
  return true;
}

async function launchPaper({
  serverDirectory,
  javaBinary,
  javaVersion,
  probeLuckPerms,
  compatibility,
  logPath,
  startupTimeoutMs = 180_000,
  exporterTimeoutMs = 30_000,
  shutdownTimeoutMs = 30_000,
  killTimeoutMs = 5_000,
  settleDelayMs = 2_000,
  spawnProcess = spawn,
  writeOutput = (text) => process.stdout.write(text),
}, vaultJar, { args, temp }) {
  const output = [];
  let outputTail = "";
  let ready = false;
  let exporterEnabled = false;
  let exportRequested = false;
  let exportCompleted = false;
  let stopRequested = false;
  let failure = null;
  const timers = new Set();
  const probeErrors = [];
  const luckPermsCompatibility = !probeLuckPerms && await needsLuckPermsCompatibility(serverDirectory, compatibility, javaVersion);
  const exporterVersion = compatibility.exporterVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const enabledPattern = new RegExp(`\\[LookupRuntimeExporter\\] Enabling LookupRuntimeExporter v${exporterVersion}(?:\\s|$)`);
  const child = spawnProcess(
    javaBinary,
    [
      "-Xms512M",
      "-Xmx2G",
      ...(probeLuckPerms ? [`-Djava.io.tmpdir=${temp}`] : []),
      ...(luckPermsCompatibility ? ["--enable-final-field-mutation=ALL-UNNAMED"] : []),
      "-Dfile.encoding=UTF-8",
      "-Dterminal.ansi=false",
      ...args,
      "--nogui",
      "--add-plugin", vaultJar,
    ],
    { cwd: serverDirectory, stdio: ["pipe", "pipe", "pipe"], env: javaProcessEnvironment() },
  );

  const schedule = (callback, delay) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      callback();
    }, delay);
    timers.add(timer);
    return timer;
  };
  const cancel = (timer) => {
    clearTimeout(timer);
    timers.delete(timer);
  };
  const isRunning = () => child.exitCode === null && child.signalCode === null;
  const requestStop = () => {
    if (stopRequested || !isRunning()) {
      return;
    }
    stopRequested = true;
    cancel(startupTimer);
    cancel(exporterTimer);
    if (child.stdin.writable && !child.stdin.destroyed) {
      child.stdin.write("plugins\nstop\n");
    }
    schedule(() => {
      if (!isRunning()) return;
      failure ??= new Error(`Paper did not shut down within ${shutdownTimeoutMs / 1000} seconds.`);
      child.kill("SIGTERM");
      schedule(() => {
        if (isRunning()) child.kill("SIGKILL");
      }, killTimeoutMs);
    }, shutdownTimeoutMs);
  };
  const fail = (message) => {
    failure ??= new Error(message);
    requestStop();
  };
  let exporterTimer;
  const startupTimer = schedule(() => {
    fail(`Paper did not reach its ready state within ${startupTimeoutMs / 1000} seconds.`);
  }, startupTimeoutMs);
  const requestExport = () => {
    if (stopRequested || !isRunning()) return;
    if (!exporterEnabled) {
      fail(`LookupRuntimeExporter ${compatibility.exporterVersion} was not enabled before Paper became ready.`);
      return;
    }
    if (!child.stdin.writable || child.stdin.destroyed) {
      fail("Paper closed its command input before the runtime export.");
      return;
    }
    exportRequested = true;
    child.stdin.write("vault-info\nlookupexport\n");
    exporterTimer = schedule(() => {
      fail(`Runtime metadata export did not complete within ${exporterTimeoutMs / 1000} seconds.`);
    }, exporterTimeoutMs);
  };
  const handleOutput = (chunk) => {
    const text = chunk.toString();
    writeOutput(text);
    output.push(text);
    outputTail = `${outputTail}${stripAnsi(text)}`.slice(-8_192);
    exporterEnabled ||= enabledPattern.test(outputTail);
    if (!ready && /Done \([\d.]+s\)!/i.test(outputTail)) {
      ready = true;
      cancel(startupTimer);
      schedule(requestExport, settleDelayMs);
    }
    if (exportRequested && !exportCompleted && /\[LookupRuntimeExporter\] LOOKUP_EXPORT_COMPLETE\s+entries=\d+\s+warnings=\d+/i.test(outputTail)) {
      exportCompleted = true;
      cancel(exporterTimer);
      requestStop();
    }
  };
  child.stdout.on("data", handleOutput);
  child.stderr.on("data", (chunk) => {
    if (probeLuckPerms) probeErrors.push(chunk);
    handleOutput(chunk);
  });
  child.stdin.on("error", (error) => fail(`Paper command input failed: ${error.message}`));
  const exitCode = await new Promise((resolve) => {
    child.once("error", (error) => { failure ??= error; });
    child.once("close", resolve);
  });
  for (const timer of timers) clearTimeout(timer);

  const cleanOutput = stripAnsi(output.join(""));
  await fs.writeFile(logPath, cleanOutput, "utf8");
  if (failure) throw failure;
  if (!ready) throw new Error("Paper stopped before reaching its ready state.");
  if (!exportCompleted) throw new Error("Paper stopped before runtime metadata export completed.");
  if (exitCode !== 0) throw new Error(`Paper exited with code ${exitCode ?? "unknown"}.`);
  verifyVaultHooks(cleanOutput);
  const lines = cleanOutput.split(/\r?\n/);
  return {
    warningCount: lines.filter((line) => /\bWARN\b|\bWARNING:/.test(line)).length,
    errorCount: lines.filter((line) => /\b(?:ERROR|SEVERE)\b/.test(line)).length,
    ...(probeLuckPerms && {
      luckPermsNeedsMutation: luckPermsMutationWarning(Buffer.concat(probeErrors).toString(), serverDirectory, probeLuckPerms, temp),
    }),
  };
}

async function main() {
  const compatibility = await readRuntimeCompatibility(workspaceRoot);
  const { serverDirectory } = runtimeServerPaths(workspaceRoot, compatibility);
  const javaHome = argumentValue("--java-home");
  const expectedFeature = Number(argumentValue("--expect") || compatibility.javaTestTarget);
  if (expectedFeature !== compatibility.javaTestTarget) {
    throw new Error(`Paper smoke tests require Oracle JDK ${compatibility.javaTestTarget}.`);
  }
  const label = argumentValue("--label") || `java${expectedFeature}`;
  if (!/^[a-z0-9-]+$/i.test(label)) throw new Error("Invalid smoke-test label.");
  const javaBinary = await resolveJavaTool(compatibility, {
    feature: expectedFeature,
    javaHome,
    tool: "java",
  });
  const javaVersion = await assertJavaFeature(javaBinary, expectedFeature);
  console.log(`[smoke] ${javaBinary} (${javaVersion.version}, ${javaVersion.vendor})`);
  const logPath = path.join(workspaceRoot, "servers", `smoke-${label}-last.log`);
  const { warningCount, errorCount } = await runPaperSmoke({ serverDirectory, javaBinary, javaVersion, compatibility, logPath });
  console.log(
    `[smoke] Java ${expectedFeature}: ready, exporter ${compatibility.exporterVersion} completed, clean shutdown; ` +
      `${warningCount} warning line(s), ${errorCount} error line(s).`,
  );
  console.log(`[smoke] Log written to ${logPath}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  await main();
}
