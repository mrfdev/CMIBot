import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runPaperSmoke } from "../scripts/smoke-paper-runtime.mjs";

async function smokeFixture(t, mode) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cmibot-paper-smoke-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const logPath = path.join(directory, "smoke.log");
  const cmiVaultJar = "Vault-1.7.4.jar";
  const vault = path.join(directory, "companions", cmiVaultJar);
  const config = path.join(directory, "plugins/CMI/config.yml");
  await fs.mkdir(path.dirname(vault));
  await fs.mkdir(path.join(directory, "plugins"));
  await fs.writeFile(vault, "fixture");
  const cmiVaultSha256 = createHash("sha256").update("fixture").digest("hex");
  let launchArgs;
  const source = `
    import readline from "node:readline";
    import fs from "node:fs";
    const mode = ${JSON.stringify(mode)};
    setInterval(() => {}, 1000);
    if (mode === "stuck-shutdown") process.on("SIGTERM", () => {});
    if (mode !== "stuck-startup") {
      console.log("[INFO]: [LookupRuntimeExporter] " + (mode === "load-only" ? "Loading server plugin" : "Enabling") + " LookupRuntimeExporter v2.3.4");
      if (mode === "unrelated") console.log("[ERROR]: Unrelated diagnostic");
      if (mode === "missing-hook") console.log("[WARN]: [BottledExp] Neither PEX nor Vault found, BottledExp will not work properly!");
      if (mode === "fresh") {
        const config = "plugins/CMI/config.yml";
        if (!fs.readFileSync(config, "utf8").includes("  Enabled: true")) process.exit(2);
        fs.writeFileSync(config, "Economy:\\n  # Economy setting\\n  Enabled: true\\nOther:\\n  Enabled: true\\n");
      }
      console.log("[INFO]: Done (0.01s)! For help, type help");
    }
    readline.createInterface({ input: process.stdin }).on("line", (line) => {
      if (line === "vault-info") {
        console.log("[INFO]: [Vault] Economy: " + (mode === "no-economy" ? "None [null]" : "CMIEconomy [CMIEconomy]"));
        console.log("[INFO]: [Vault] Permission: LuckPerms [LuckPerms, SuperPerms]");
      }
      if (line === "lookupexport") {
        console.log("command received: lookupexport");
        if (mode === "export-fails") process.exit(0);
        if (mode !== "stuck-export") {
          process.stdout.write("[INFO]: [LookupRuntimeExporter] LOOKUP_EXPORT_");
          setTimeout(() => console.log("COMPLETE entries=10 warnings=0"), 10);
        }
      }
      if (line === "stop") {
        console.log("command received: stop");
        if (mode !== "stuck-shutdown") process.exit(mode === "bad-exit" ? 1 : 0);
      }
    });
  `;
  const options = {
    serverDirectory: directory,
    javaBinary: "fixture-java",
    compatibility: { exporterVersion: "2.3.4", paperJar: "fixture-paper.jar", cmiVaultJar, cmiVaultSha256 },
    logPath,
    startupTimeoutMs: 1_000,
    exporterTimeoutMs: 150,
    shutdownTimeoutMs: 150,
    killTimeoutMs: 100,
    settleDelayMs: 0,
    writeOutput: () => {},
    spawnProcess: (_binary, args, spawnOptions) => {
      launchArgs = args;
      const child = spawn(process.execPath, ["--input-type=module", "--eval", source], spawnOptions);
      t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      });
      return child;
    },
  };
  return { options, config, vault, args: () => launchArgs, readLog: () => fs.readFile(logPath, "utf8") };
}

test("Paper smoke requires a completed export from the manifest version and preserves unrelated diagnostics", { timeout: 5_000 }, async (t) => {
  const { options, readLog } = await smokeFixture(t, "unrelated");
  assert.deepEqual(await runPaperSmoke(options), { warningCount: 0, errorCount: 1 });
  assert.match(await readLog(), /command received: lookupexport[\s\S]*LOOKUP_EXPORT_COMPLETE[\s\S]*command received: stop/);
});

test("Paper loads only the pinned Vault companion and preserves generated CMI defaults", async (t) => {
  const { options, config, vault, args } = await smokeFixture(t, "fresh");
  await fs.writeFile(path.join(path.dirname(vault), "CMIEInjector.jar"), "inventory only");
  await runPaperSmoke(options);
  assert.deepEqual(args().slice(args().indexOf("--add-plugin")), ["--add-plugin", "companions/Vault-1.7.4.jar"]);
  const expected = "Economy:\n  # Economy setting\n  Enabled: false\nOther:\n  Enabled: true\n";
  assert.equal(await fs.readFile(config, "utf8"), expected);
  await runPaperSmoke(options);
  assert.equal(await fs.readFile(config, "utf8"), expected);
});

test("a modified or linked Vault JAR cannot start Paper", async (t) => {
  const { options, vault, args } = await smokeFixture(t, "success");
  await fs.rename(vault, vault + ".original");
  await fs.symlink(vault + ".original", vault);
  await assert.rejects(runPaperSmoke(options), /Vault/);
  await fs.unlink(vault);
  await fs.writeFile(vault, "replacement");
  await assert.rejects(runPaperSmoke(options), /Vault/);
  assert.equal(args(), undefined);
});

test("the test server respects an enabled economy and refuses ambiguous or linked configs", async (t) => {
  const { options, config, args } = await smokeFixture(t, "success");
  await fs.mkdir(path.dirname(config));
  const enabled = "Economy:\n  Enabled: true\n";
  await fs.writeFile(config, enabled.repeat(2));
  await assert.rejects(runPaperSmoke(options), /Economy\.Enabled/);
  assert.equal(await fs.readFile(config, "utf8"), enabled.repeat(2));
  await fs.rename(config, config + ".other");
  await fs.symlink(config + ".other", config);
  await assert.rejects(runPaperSmoke(options), /regular CMI/);
  assert.equal(args(), undefined);
  await fs.unlink(config);
  await fs.writeFile(config, enabled);
  await runPaperSmoke(options);
  assert.equal(await fs.readFile(config, "utf8"), enabled);
});

test("missing economy and permission hooks fail the smoke check and restore the original CMI setting", async (t) => {
  for (const mode of ["no-economy", "missing-hook"]) {
    const { options, config } = await smokeFixture(t, mode);
    await fs.mkdir(path.dirname(config));
    const original = "Economy:\r\n  Enabled: false\r\n";
    await fs.writeFile(config, original);
    await assert.rejects(runPaperSmoke(options), /Vault/);
    assert.equal(await fs.readFile(config, "utf8"), original);
  }
});

test("Paper smoke rejects an exporter that was loaded but never enabled", { timeout: 5_000 }, async (t) => {
  const { options, readLog } = await smokeFixture(t, "load-only");
  await assert.rejects(runPaperSmoke(options), /2\.3\.4 was not enabled/);
  assert.doesNotMatch(await readLog(), /command received: lookupexport/);
});

test("Paper smoke rejects shutdown before export completion even when exit is zero", { timeout: 5_000 }, async (t) => {
  const { options } = await smokeFixture(t, "export-fails");
  await assert.rejects(runPaperSmoke(options), /stopped before runtime metadata export completed/);
});

test("Paper smoke bounds startup and incomplete export and preserves failure logs", { timeout: 5_000 }, async (t) => {
  for (const [mode, expected] of [["stuck-startup", /did not reach its ready state/], ["stuck-export", /export did not complete/]]) {
    const { options, readLog } = await smokeFixture(t, mode);
    await assert.rejects(runPaperSmoke(options), expected);
    assert.match(await readLog(), /command received: stop/);
  }
});

test("Paper smoke kills a process that ignores stop and SIGTERM", { timeout: 5_000 }, async (t) => {
  const { options, readLog } = await smokeFixture(t, "stuck-shutdown");
  await assert.rejects(runPaperSmoke(options), /did not shut down/);
  assert.match(await readLog(), /LOOKUP_EXPORT_COMPLETE/);
});

test("Paper smoke rejects a nonzero exit after successful export", { timeout: 5_000 }, async (t) => {
  const { options } = await smokeFixture(t, "bad-exit");
  await assert.rejects(runPaperSmoke(options), /exited with code 1/);
});

test("a diagnostic write failure rejects the awaited run so the refresh can restore its backups", { timeout: 5_000 }, async (t) => {
  const { options } = await smokeFixture(t, "success");
  options.logPath = path.join(options.serverDirectory, "missing", "refresh.log");
  await assert.rejects(runPaperSmoke(options), { code: "ENOENT" });
});
