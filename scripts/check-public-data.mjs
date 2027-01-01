import { execFileSync } from "node:child_process";
import { isExcludedSnapshotPath, isGeneratedSource } from "../src/snapshotPolicy.js";

const privateFile = /(?:^|\/)(?:\.DS_Store|\.env(?:[.-].*)?|\.cmibot-remote.*\.json|(?:usercache|whitelist|ops|banned-ips|banned-players)\.json)$|\.(?:jar|zip|tgz|gz|bak|key|pem|p12|pfx|sql|jsonl|(?:db|sqlite3?)(?:[.-][^/]*)?)$/i;
const lookupIndex = /^\w+Plugin\/data\/(?:cmdperms|commands|faq|materials|permissions|placeholders|tabcompletes|generated-(?:commands|permissions|placeholders))\.log$/;

export function isPrivatePath(name) {
  if (/(?:^|\/)\.cmibot-announcements(?:\/|$)/i.test(name)) return true;
  if (name === ".env.example" || name === ".cmibot-remote.example.json") return false;
  if (privateFile.test(name) || isExcludedSnapshotPath(name)) return true;
  if (/\.log(?:\.\d+)?$/i.test(name)) return !lookupIndex.test(name);
  if (/^\w+Plugin\//i.test(name) && !name.endsWith("/")) {
    return !isGeneratedSource(name) && !/^JobsPlugin\/data\/faq\/[^/]+\.md$/.test(name);
  }
  return false;
}

export function checkPublicData(cwd = process.cwd()) {
  // Read the Git index. A clean working copy must not mask a private staged blob.
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 2 * 1024 * 1024 });
  const entries = git("ls-files", "--stage", "-z").split("\0").filter(Boolean);
  for (const entry of entries) {
    const [mode, , stage] = entry.slice(0, entry.indexOf("\t")).split(" ");
    const name = entry.slice(entry.indexOf("\t") + 1);
    if (!["100644", "100755"].includes(mode) || stage !== "0" || isPrivatePath(name)) {
      throw new Error("The Git index contains a private path, link or unmerged file. Inspect git status locally.");
    }
  }

  // Report only a category. Never echo matching content, paths or private identifiers in CI.
  const indicators = [
    "[[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12}",
    "/(Users|home)/[^/[:space:]]+/",
    "discord(app)?[.]com/api/(v[0-9]+/)?webhooks/",
    "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----",
  ];
  try {
    git("grep", "--cached", "-q", "-i", "-E", "-e", indicators.join("|"), "--", "*Plugin/**");
  } catch (error) {
    if (error.status === 1) return entries.length;
    throw error;
  }
  throw new Error("Check plugin data for private identifiers, paths or credentials before publishing.");
}

if (import.meta.main) {
  console.log(`Public data checks passed for ${checkPublicData()} indexed files.`);
}
