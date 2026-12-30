import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { runPaperSmoke } from "../scripts/smoke-paper-runtime.mjs";
import { needsMacNameTable, shouldProbeMacNameTable } from "../scripts/paper-launcher.mjs";

async function smokeFixture(t, mode) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cmibot-paper-smoke-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const logPath = path.join(directory, "smoke.log");
  await fs.writeFile(path.join(directory, "eula.txt"), "# Previously configured by operator\neula=true\n");
  await fs.writeFile(path.join(directory, "server.properties"), "server-ip=localhost\nserver-port=0\n");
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
    if (mode === "probe") {
      const { out, err } = JSON.parse(fs.readFileSync("diagnostics.json", "utf8"));
      console.log(out);
      const message = err.replace("<temp>", process.argv[2]);
      process.stderr.write(message.slice(0, 40));
      process.stderr.write(message.slice(40));
    }
    if (mode === "rewrite-properties") {
      const settings = process.argv[1];
      if (!fs.readFileSync(settings, "utf8").includes("server-port=0")) process.exit(2);
      fs.writeFileSync(settings, "server-ip=127.0.0.1\\n");
    }
    setInterval(() => {}, 1000);
    if (mode === "stuck-shutdown") process.on("SIGTERM", () => {});
    if (mode !== "stuck-startup") {
      console.log("[INFO]: [LookupRuntimeExporter] " + (mode === "load-only" ? "Loading server plugin" : "Enabling") + " LookupRuntimeExporter v2.3.4");
      if (mode === "unrelated") {
        console.error("WARNING: Unrelated JVM diagnostic");
        console.log("[WARN]: Unrelated warning");
        console.log("[ERROR]: Unrelated diagnostic");
      }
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
      const settings = args.includes("--config") ? args[args.indexOf("--config") + 1] : "server.properties";
      const tmp = args.find((arg) => arg.startsWith("-Djava.io.tmpdir="))?.slice("-Djava.io.tmpdir=".length);
      const child = spawn(process.execPath, ["--input-type=module", "--eval", source, settings, tmp || ""], spawnOptions);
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
  assert.deepEqual(await runPaperSmoke(options), { warningCount: 2, errorCount: 1 });
  assert.match(await readLog(), /WARNING: Unrelated JVM diagnostic/);
  assert.match(await readLog(), /Unrelated warning/);
  assert.match(await readLog(), /command received: lookupexport[\s\S]*LOOKUP_EXPORT_COMPLETE[\s\S]*command received: stop/);
});

test("the test server listens on loopback without persisting command-line settings", async (t) => {
  const { options, args } = await smokeFixture(t, "rewrite-properties");
  const original = path.join(options.serverDirectory, "server.properties");
  const before = await fs.readFile(original, "utf8");
  await runPaperSmoke(options);
  assert.equal(await fs.readFile(original, "utf8"), before);
  assert.ok(args().indexOf("--server-ip") > args().indexOf("-jar"));
  assert.equal(args()[args().indexOf("--server-ip") + 1], "127.0.0.1");
  assert.ok(args().includes("--config"));
  await assert.rejects(fs.access(args()[args().indexOf("--config") + 1]), { code: "ENOENT" });
});

test("the test JVM skips Vector and only grants final-field access for the reviewed LuckPerms JAR", async (t) => {
  const { options, args } = await smokeFixture(t, "success");
  const flag = "--enable-final-field-mutation=ALL-UNNAMED";
  const pin = {
    jar: "LuckPerms-Bukkit-5.5.106.jar",
    sha256: createHash("sha256").update("reviewed").digest("hex"),
  };
  options.javaVersion = { feature: 27, vendor: "Oracle Corporation", osName: "Linux" };
  options.compatibility.paperVersion = "26.3";
  options.compatibility.luckPermsFinalFieldMutation = pin;
  const file = path.join(options.serverDirectory, "plugins", pin.jar);
  const checkLaunch = async (grant) => {
    await runPaperSmoke(options);
    const launch = args();
    assert.ok(launch.every((arg) => !/jdk\.incubator\.vector|--illegal-final-field-mutation|^-Dluckperms\./.test(arg)));
    assert.deepEqual(launch.filter((arg) => arg.startsWith("--enable-final-field-mutation")), grant ? [flag] : []);
    if (grant) assert.ok(launch.indexOf(flag) < launch.indexOf("-jar"));
  };
  await checkLaunch(false);
  await fs.writeFile(file, "reviewed");
  await checkLaunch(true);
  options.javaVersion.feature = 28;
  await checkLaunch(false);
  options.javaVersion.feature = 27;
  options.compatibility.paperVersion = "26.4";
  await checkLaunch(false);
  options.compatibility.paperVersion = "26.3";
  await fs.writeFile(file, "changed");
  await checkLaunch(false);
  await fs.writeFile(file, "reviewed");
  const other = path.join(path.dirname(file), "LuckPerms-Bukkit-5.5.107.jar");
  await fs.copyFile(file, other);
  await checkLaunch(false);
  await fs.unlink(file);
  await checkLaunch(false);
  await fs.rename(other, file + ".original");
  await fs.symlink(file + ".original", file);
  await checkLaunch(false);
});

test("the first LuckPerms boot uses Java defaults and identifies only its own JVM diagnostics", async (t) => {
  const { options, args } = await smokeFixture(t, "probe");
  const jar = "LuckPerms-Bukkit-5.5.107.jar";
  options.javaVersion = { feature: 27, vendor: "Oracle Corporation" };
  options.compatibility.paperVersion = "26.3";
  options.compatibility.luckPermsFinalFieldMutation = { jar, sha256: createHash("sha256").update("test").digest("hex") };
  const plugins = path.join(options.serverDirectory, "plugins");
  await fs.writeFile(path.join(plugins, jar), "test");
  const source = pathToFileURL(path.join(plugins, "LuckPerms/libs/commodore-2.3-remapped.jar")).href;
  const warning = "WARNING: Final field customSuggestions in class com.mojang.brigadier.tree.ArgumentCommandNode " +
    "has been mutated reflectively by class me.lucko.luckperms.lib.commodore.BrigadierReflection " +
    "in unnamed module @abc123 (" + source + ")\n" +
    "WARNING: Use --enable-final-field-mutation=ALL-UNNAMED to avoid a warning\n" +
    "WARNING: Mutating final fields will be blocked in a future release unless final field mutation is enabled\n";
  const probe = async (err, out = "") => {
    await fs.writeFile(path.join(options.serverDirectory, "diagnostics.json"), JSON.stringify({ out, err }));
    const result = await runPaperSmoke({ ...options, probeLuckPerms: jar });
    assert.ok(args().every((arg) => !arg.includes("final-field-mutation")));
    return result.luckPermsNeedsMutation;
  };
  assert.equal(await probe(warning), true);
  const permissions = warning.replace("customSuggestions", "permSubs")
    .replace("com.mojang.brigadier.tree.ArgumentCommandNode", "org.bukkit.plugin.SimplePluginManager")
    .replace("lib.commodore.BrigadierReflection", "bukkit.inject.server.InjectorSubscriptionMap")
    .replace(source, "file:<temp>/luckperms-jarinjar123456.jar.tmp");
  assert.equal(await probe(permissions), true);
  await assert.rejects(probe(permissions.replace("<temp>", "/somewhere")), /ambiguous/i);
  assert.equal(await probe(permissions.replace("file:<temp>/luckperms-jarinjar123456.jar.tmp", pathToFileURL(path.join(plugins, jar)).href)), true);
  assert.equal(await probe(""), false);
  assert.equal(await probe("WARNING: unrelated JVM diagnostic\n", warning), false);
  const other = warning.replace("me.lucko.luckperms.", "another.plugin.");
  assert.equal(await probe(other), false);
  await assert.rejects(probe(warning + other), /ambiguous/i);
  await assert.rejects(probe(warning.replace(source, "file:/other.jar")), /ambiguous/i);
  await assert.rejects(probe(warning.split("\n")[0]), /ambiguous/i);
});

test("Paper uses the existing EULA file without a command-line override", async (t) => {
  const { options, args } = await smokeFixture(t, "success");
  const file = path.join(options.serverDirectory, "eula.txt");
  const original = await fs.readFile(file, "utf8");
  await runPaperSmoke(options);
  assert.ok(args().every((arg) => !arg.includes("com.mojang.eula.agree")));
  assert.ok(args().includes("-jar"));
  assert.ok(args().every((arg) => !arg.startsWith("-Dos.")));
  assert.equal(await fs.readFile(file, "utf8"), original);
});

const mac = { osName: "Mac OS X", osVersion: "27.2.1", feature: 27, vendor: "Oracle Corporation" };

test("only daily stable Paper 26.3 upgrades on macOS 27 recheck the launcher", () => {
  const compatibility = { paperVersion: "26.3", paperChannel: "STABLE", paperBuild: 278 };
  const plan = { daily: true, compatibility, catalog: { paper: { build: 277 } } };
  assert.equal(shouldProbeMacNameTable(plan, mac), true);
  assert.equal(shouldProbeMacNameTable(null, mac), false);
  assert.equal(shouldProbeMacNameTable({ ...plan, daily: false }, mac), false);
  for (const change of [{ paperBuild: 277 }, { paperBuild: 276 }, { paperChannel: "BETA" }, { paperVersion: "26.4.1" }]) {
    assert.equal(shouldProbeMacNameTable({ ...plan, compatibility: { ...compatibility, ...change } }, mac), false);
  }
  for (const change of [{ osName: "Linux" }, { osVersion: "28.1" }, { feature: 25 }]) {
    assert.equal(shouldProbeMacNameTable(plan, { ...mac, ...change }), false);
  }
});

test("the macOS name fix is limited to Paper 26.3 on macOS 27 with the affected OSHI bundle", () => {
  const metadata = "Main-Class: io.papermc.paperclip.Main\r\n\nsha\tcom.github.oshi:oshi-core:6.9.0\tpath.jar\n";
  assert.equal(needsMacNameTable("26.3", mac, metadata), true);
  assert.equal(needsMacNameTable("26.3", { ...mac, osVersion: "27.0" }, metadata), true);
  for (const osVersion of ["26.7", "28.1", "270.2", undefined]) {
    assert.equal(needsMacNameTable("26.3", { ...mac, osVersion }, metadata), false);
  }
  assert.equal(needsMacNameTable("26.3", { ...mac, osName: "Linux" }, metadata), false);
  assert.equal(needsMacNameTable("26.4", mac, metadata), false);
  assert.equal(needsMacNameTable("26.3", mac, metadata.replace("6.9.0", "7.3.2")), false);
  assert.equal(needsMacNameTable("26.3", mac, metadata.replace("paperclip.Main", "another.Main")), false);
});

test("new Paper builds and daily probes always start with the standard JAR on macOS 27", async (t) => {
  const { options, args } = await smokeFixture(t, "success");
  const { compatibility } = options;
  const sha256 = createHash("sha256").update("paper").digest("hex");
  await fs.writeFile(path.join(options.serverDirectory, compatibility.paperJar), "paper");
  Object.assign(compatibility, { paperVersion: "26.3", paperChannel: "STABLE", paperBuild: 278 });
  options.javaVersion = mac;
  for (const pin of [undefined, { paperBuild: 277, sha256 }, { paperBuild: 278, sha256: "0".repeat(64) }]) {
    compatibility.macOs27NameTable = pin;
    await runPaperSmoke(options);
    assert.ok(args().includes("-jar"));
  }
  compatibility.macOs27NameTable = { paperBuild: 278, sha256 };
  await runPaperSmoke({ ...options, probeMacNameTable: true });
  assert.ok(args().includes("-jar"));
});

test("missing or disabled EULA settings stop the test before launching or writing config", async (t) => {
  const { options, args, config } = await smokeFixture(t, "success");
  const file = path.join(options.serverDirectory, "eula.txt");
  await fs.unlink(file);
  await assert.rejects(runPaperSmoke(options), /eula\.txt/);
  await assert.rejects(fs.access(file), { code: "ENOENT" });
  for (const text of ["# eula=true\neula=false\n", "eula=true\neula=false\n"]) {
    await fs.writeFile(file, text);
    await assert.rejects(runPaperSmoke(options), /eula\.txt/);
    assert.equal(await fs.readFile(file, "utf8"), text);
  }
  assert.equal(args(), undefined);
  await assert.rejects(fs.access(config), { code: "ENOENT" });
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
