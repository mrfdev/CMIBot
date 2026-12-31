import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  loadPrivateEnvironment,
  readPrivateEnvironmentFile,
} from "../src/privateEnvironment.js";

test("owner-only environment files load without overriding process values", async () => {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-private-env-"));
  const environmentPath = path.join(temporaryRoot, ".env");

  try {
    await fs.writeFile(
      environmentPath,
      "DISCORD_TOKEN=file-token\nEXISTING_SETTING=file-value\n",
      { mode: 0o600 },
    );
    const target = { EXISTING_SETTING: "process-value" };

    const loaded = await loadPrivateEnvironment({ environmentPath, target });

    assert.equal(loaded, true);
    assert.equal(target.DISCORD_TOKEN, "file-token");
    assert.equal(target.EXISTING_SETTING, "process-value");
  } finally {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("native environment parsing handles a BOM, CRLF, quoted values and comments", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-private-env-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const environmentPath = path.join(root, ".env");
  await fs.writeFile(environmentPath, [
    '\uFEFFexport QUOTED="value # with spaces"',
    "UNQUOTED=value # comment",
    'MULTILINE="first\\nsecond"',
    "LITERAL='${QUOTED}'",
    "EMPTY=",
    "",
  ].join("\r\n"), { mode: 0o600 });

  const target = {};
  await loadPrivateEnvironment({ environmentPath, target });
  assert.deepEqual(target, {
    QUOTED: "value # with spaces",
    UNQUOTED: "value",
    MULTILINE: "first\nsecond",
    LITERAL: "${QUOTED}",
    EMPTY: "",
  });
});

test("environment reads reject broad permissions and symbolic links", async () => {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-private-env-"));
  const environmentPath = path.join(temporaryRoot, ".env");
  const targetPath = path.join(temporaryRoot, "target.env");

  try {
    // File creation honors umask, so set the permissions being tested explicitly.
    await fs.writeFile(environmentPath, "TEST_ONLY=1\n", { mode: 0o600 });
    await fs.chmod(environmentPath, 0o644);
    assert.equal((await fs.stat(environmentPath)).mode & 0o777, 0o644);
    await assert.rejects(
      () => readPrivateEnvironmentFile(environmentPath),
      /owner-only permissions/i,
    );

    await fs.writeFile(targetPath, "DISCORD_TOKEN=private\n", { mode: 0o600 });
    await fs.rm(environmentPath);
    await fs.symlink(targetPath, environmentPath);
    await assert.rejects(
      () => readPrivateEnvironmentFile(environmentPath),
      /regular file|symbolic link|unavailable/i,
    );
  } finally {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("environment parsing preserves quoted credentials, multiline values, and literal variables", async () => {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-private-env-"));
  const environmentPath = path.join(temporaryRoot, ".env");
  try {
    await fs.writeFile(environmentPath, [
      '\uFEFFexport QUOTED="value # with spaces"',
      "UNQUOTED=value # comment",
      'MULTILINE="first\\nsecond"',
      "LITERAL='${QUOTED}'",
      'EXISTING_SETTING="file-value"',
      "EMPTY=",
      "",
    ].join("\r\n"), { mode: 0o600 });
    const target = { EXISTING_SETTING: "process-value" };
    await loadPrivateEnvironment({ environmentPath, target });
    assert.deepEqual(target, {
      EXISTING_SETTING: "process-value",
      QUOTED: "value # with spaces",
      UNQUOTED: "value",
      MULTILINE: "first\nsecond",
      LITERAL: "${QUOTED}",
      EMPTY: "",
    });
  } finally {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("a missing optional environment file preserves environment-only startup", async () => {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lookupbot-private-env-"));
  try {
    const loaded = await loadPrivateEnvironment({
      environmentPath: path.join(temporaryRoot, ".env"),
      target: { DISCORD_TOKEN: "process-token" },
      allowMissing: true,
    });
    assert.equal(loaded, false);
  } finally {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  }
});
