import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { classMajorForJava, javaProcessEnvironment, resolveJavaTool } from "./runtime-compatibility.mjs";

const execute = promisify(execFile);

function affectedHost(paperVersion, java) {
  return paperVersion === "26.3" && java?.osName === "Mac OS X" && /^27(?:\.|$)/.test(java.osVersion);
}

export function needsMacNameTable(paperVersion, java, metadata) {
  return affectedHost(paperVersion, java) && /^Main-Class: io\.papermc\.paperclip\.Main$/m.test(metadata) &&
    metadata.includes("\tcom.github.oshi:oshi-core:6.9.0\t");
}

async function paperEntryPoint({ compatibility, javaVersion, serverDirectory }, temp) {
  const { paperJar, paperVersion, javaTarget } = compatibility;
  const standard = ["-jar", paperJar];
  if (!affectedHost(paperVersion, javaVersion)) return standard;

  const { stdout } = await execute("unzip", ["-p", path.join(serverDirectory, paperJar),
    "META-INF/MANIFEST.MF", "META-INF/libraries.list"], { timeout: 10_000 });
  if (!needsMacNameTable(paperVersion, javaVersion, stdout)) return standard;

  // Keep the launcher separate from the exporter plugin and from Paper's libraries.
  const javac = await resolveJavaTool(compatibility, { tool: "javac" });
  const classes = path.join(temp, "classes");
  const source = path.join(import.meta.dirname, "../runtime-exporter/launcher/MacPaper.java");
  await execute(javac, ["--release", String(javaTarget), "-proc:none", "-d", classes, source],
    { env: javaProcessEnvironment(), timeout: 30_000 });
  const main = await fs.readFile(path.join(classes, "dev/mrf/lookup/MacPaper.class"));
  if (main.readUInt16BE(6) !== classMajorForJava(javaTarget)) throw new Error("Unexpected Paper launcher bytecode.");
  // A classpath launch must explicitly preserve the original JAR's native access setting.
  const native = /^Enable-Native-Access: ALL-UNNAMED$/m.test(stdout) ? ["--enable-native-access=ALL-UNNAMED"] : [];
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
