/**
 * Runs before every `npm publish`: the package holds only what a commit holds.
 *
 * A project folder also has files for this PC only, and unfinished work. What
 * npm has once can't be taken back, so one of those stops the release.
 */

import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const run = (command, args, more) => execFileSync(command, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...more });

// npm is a script on Windows, so it needs a shell there.
const said = run("npm pack --dry-run --json --ignore-scripts", [], { shell: true, stdio: ["ignore", "pipe", "ignore"] });
const files = Object.values(JSON.parse(said)).flatMap((one) => one.files.map((f) => f.path));
if (files.length < 50 || !files.includes("bin/delegator.mjs")) throw new Error(`npm lists only ${files.length} files for the package.`);

const inGit = new Set(run("git", ["ls-files", "-z"]).split("\0"));
const changed = new Set(run("git", ["diff", "--name-only", "-z", "HEAD"]).split("\0"));
const wrong = files.flatMap((path) => (!inGit.has(path) ? [`${path}  isn't in git`] : changed.has(path) ? [`${path}  has changes that aren't committed`] : []));

if (wrong.length) {
  console.error(`These files would go to npm, but not from a commit:\n${wrong.map((line) => `  ${line}`).join("\n")}\nCommit them, or leave them out with an .npmignore in their folder.`);
  process.exit(1);
}
console.log(`${files.length} files for the package, all from this commit.`);
