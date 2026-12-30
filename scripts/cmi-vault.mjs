import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

// Only this verified companion can run. The same directory also holds proxy and API jars.
export async function verifyVaultJar(serverDirectory, { cmiVaultJar, cmiVaultSha256 }) {
  if (!/^Vault-\d+(?:\.\d+)+\.jar$/.test(cmiVaultJar)) throw new Error("Invalid CMI-Vault pin.");
  const directory = path.join(serverDirectory, "companions");
  const jar = path.join(directory, cmiVaultJar);
  if (!(await fs.lstat(directory)).isDirectory() || !(await fs.lstat(jar)).isFile() ||
      createHash("sha256").update(await fs.readFile(jar)).digest("hex") !== cmiVaultSha256) {
    throw new Error("CMI-Vault must be a regular file matching the verified SHA-256.");
  }
  return path.join("companions", cmiVaultJar);
}

// Match only the top-level CMI setting. Preserve generated comments, line endings and other Enabled keys.
const economySetting = /^(Economy:\r?\n(?:  #[^\r\n]*\r?\n)*  Enabled: )(true|false)$/m;

async function readCmiConfig(file) {
  if (!(await fs.lstat(file)).isFile()) throw new Error("Expected a regular CMI configuration file.");
  const text = await fs.readFile(file, "utf8");
  if (!economySetting.test(text) || text.match(/^Economy:/gm)?.length !== 1) {
    throw new Error("Cannot identify the CMI Economy.Enabled setting.");
  }
  return text;
}

export async function withCmiEconomy(serverDirectory, run) {
  const plugins = path.join(serverDirectory, "plugins");
  if (!(await fs.lstat(plugins)).isDirectory()) throw new Error("Expected a real plugins directory.");
  const directory = path.join(plugins, "CMI");
  const file = path.join(directory, "config.yml");
  await fs.mkdir(directory, { recursive: true });
  if (!(await fs.lstat(directory)).isDirectory()) throw new Error("Expected a CMI configuration directory.");
  const original = await readCmiConfig(file).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return "Economy:\n  Enabled: false\n";
  });
  if (original.match(economySetting)[2] === "true") return run();

  await fs.writeFile(file, original.replace(economySetting, "$1true"));
  try {
    return await run();
  } finally {
    // On first boot CMI replaces the seed with its full config. Keep that file for the clean export.
    const generated = await readCmiConfig(file);
    await fs.writeFile(file, generated.replace(economySetting, "$1false"));
  }
}

export function verifyVaultHooks(log) {
  const startup = log.split("[LookupRuntimeExporter] LOOKUP_EXPORT_COMPLETE", 1)[0];
  if (!startup.includes("[Vault] Economy: CMIEconomy [") || !startup.includes("[Vault] Permission: LuckPerms [") ||
      /Neither PEX nor Vault|Vault not found - Disabling economy|\[Jobs\] Vault (?:is required|detected but)/.test(startup)) {
    throw new Error("Vault must provide CMI economy and LuckPerms permissions before export.");
  }
}
