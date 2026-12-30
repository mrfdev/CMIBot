import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { classMajorForJava, javaProcessEnvironment, resolveJavaTool } from "./runtime-compatibility.mjs";
import { sha256File } from "./verify-paper-compatibility.mjs";

const execute = promisify(execFile);

function affectedHost(paperVersion, java) {
  return paperVersion === "26.3" && java?.feature === 27 && java.osName === "Mac OS X" && /^27(?:\.|$)/.test(java.osVersion);
}

export function shouldProbeMacNameTable(plan, java) {
  if (!plan?.daily) return false;
  const { paperVersion, paperChannel, paperBuild } = plan.compatibility;
  return paperChannel === "STABLE" && paperBuild > plan.catalog.paper.build && affectedHost(paperVersion, java);
}

export function needsMacNameTable(paperVersion, java, metadata) {
  return affectedHost(paperVersion, java) && supportedBundle(metadata);
}

function supportedBundle(metadata) {
  return /^Main-Class: io\.papermc\.paperclip\.Main$/m.test(metadata) &&
    metadata.includes("\tcom.github.oshi:oshi-core:6.9.0\t");
}

async function paperMetadata(jar) {
  const { stdout } = await execute("unzip", ["-p", jar,
    "META-INF/MANIFEST.MF", "META-INF/libraries.list"], { timeout: 10_000 });
  return stdout;
}

export async function verifyMacProbeJar(plan, paper, templateDirectory, serverDirectory, needsTable) {
  const { paperJar } = plan.compatibility;
  const jar = path.join(serverDirectory, paperJar);
  if (!plan.daily || paper.build <= plan.catalog.paper.build || paper.jar !== paperJar ||
      paper.sha256 !== plan.paperSha256 || await sha256File(jar) !== plan.paperSha256 ||
      await sha256File(path.join(templateDirectory, paperJar)) !== plan.paperSha256) {
    throw new Error("Unverified upgrade or Paper JAR changed during the macOS probe.");
  }
  if (needsTable && !supportedBundle(await paperMetadata(jar))) {
    throw new Error("Unsupported Paperclip or OSHI bundle with a macOS warning. Review the new build.");
  }
}

export function macNameTableWarning(log, build, expectMapping) {
  const startup = log.slice(0, log.indexOf("Done ("));
  const loaded = startup.match(/\[bootstrap\] Loading Paper 26\.3-(\d+)(?:-|\s)/);
  const mapped = /^\[smoke\] Added missing OSHI mapping for macOS 27 Golden Gate\.$/m.test(startup);
  if (Number(loaded?.[1]) !== build || !/\[bootstrap\] Running Java 27 .* on Mac OS X 27[. ]/.test(startup) ||
      mapped !== expectMapping) {
    throw new Error("Unexpected Paper build, host or launcher during macOS 27 verification.");
  }
  // Only OSHI's own startup diagnostic qualifies, even if a plugin quotes it.
  const messages = startup.split(/\r?\n/).filter((line) =>
    /^\[\d\d:\d\d:\d\d WARN\]: \[oshi\.software\.os\.mac\.MacOperatingSystem\] /.test(line) &&
    /codename|Unable to parse version/i.test(line));
  if (!messages.length) return false;
  if (messages.length !== 1 || !/\] Unable to parse version 27(?:\.\d+)* to a codename\.$/.test(messages[0])) {
    throw new Error("Ambiguous OSHI macOS version warning. Review the local log.");
  }
  return true;
}

async function paperEntryPoint({ compatibility, javaVersion, serverDirectory, probeMacNameTable }, temp) {
  const { paperJar, paperVersion, javaTarget, macOs27NameTable: pin } = compatibility;
  const standard = ["-jar", paperJar];
  if (probeMacNameTable || !affectedHost(paperVersion, javaVersion) || compatibility.paperChannel !== "STABLE" ||
      !pin || pin.paperBuild !== compatibility.paperBuild) return standard;

  const jar = path.join(serverDirectory, paperJar);
  if (await sha256File(jar) !== pin.sha256) return standard;
  const metadata = await paperMetadata(jar);
  if (!needsMacNameTable(paperVersion, javaVersion, metadata)) return standard;

  // Keep the launcher separate from the exporter plugin and from Paper's libraries.
  const javac = await resolveJavaTool(compatibility, { tool: "javac" });
  const classes = path.join(temp, "classes");
  const source = path.join(import.meta.dirname, "../runtime-exporter/launcher/MacPaper.java");
  await execute(javac, ["--release", String(javaTarget), "-proc:none", "-d", classes, source],
    { env: javaProcessEnvironment(), timeout: 30_000 });
  const main = await fs.readFile(path.join(classes, "dev/mrf/lookup/MacPaper.class"));
  if (main.readUInt16BE(6) !== classMajorForJava(javaTarget)) throw new Error("Unexpected Paper launcher bytecode.");
  // A classpath launch must explicitly preserve the original JAR's native access setting.
  const native = /^Enable-Native-Access: ALL-UNNAMED$/m.test(metadata) ? ["--enable-native-access=ALL-UNNAMED"] : [];
  return [...native, "-cp", classes, "dev.mrf.lookup.MacPaper", paperJar];
}

export async function withPaperLauncher(options, run) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "cmibot-paper-"));
  try {
    // Paper persists --server-ip to its settings file. Keep the loopback binding local to this run.
    const settings = path.join(temp, "server.properties");
    const original = path.join(options.serverDirectory, "server.properties");
    if (!(await fs.lstat(original)).isFile()) throw new Error("Expected a regular server.properties file.");
    await fs.copyFile(original, settings);
    const entry = await paperEntryPoint(options, temp);
    return await run({ temp, args: [...entry, "--config", settings, "--server-ip", "127.0.0.1"] });
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}
