/**
 * What changed: in a delivery, in a commit, in the folder of one IDE.
 *
 * Read only. Git answers without stopping the hub, and file names go to it as
 * they are, never as patterns.
 */

import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { ownFolder } from "./edit-rules.mjs";
import { watchAgent } from "./guidance.mjs";
import { situation } from "./obligations.mjs";
import { displayName, findMember } from "./team.mjs";
import { taskIdOf } from "./threads.mjs";

const MOST = 400_000;
const MOST_FILES = 200;
const MOST_COMMITS = 50;
const SHA = /^[0-9a-f]{4,40}$/i;
/** Files made to hold passwords or keys. The ones that only show which names to fill in are fine. */
const PRIVATE = /^(?:\.env(?!\.(?:example|sample|template)$)(?:\..+)?|\.npmrc|\.netrc|id_(?:rsa|dsa|ecdsa|ed25519)|.+\.(?:pem|key|p12|pfx))$/i;
const isPrivate = (path) => PRIVATE.test(basename(path));
const UNREAD = "Not shown: files like this one hold passwords or keys.";

/** Nothing to show, with the reason in words. */
export class NothingThere extends Error {
  status = 404;
}

/** What git says, or null when it says no. `any` takes its answer either way: { code, out }. */
export function git(args, cwd, { any = false } = {}) {
  return new Promise((done) => {
    execFile("git", ["--literal-pathspecs", ...args], { cwd, encoding: "utf8", windowsHide: true, timeout: 10_000, maxBuffer: 32 * 1024 * 1024 }, (err, out) => {
      if (any) done({ code: err ? (Number.isInteger(err.code) ? err.code : -1) : 0, out });
      else done(err ? null : out);
    });
  });
}

const one = async (args, cwd) => (await git(args, cwd))?.trim() || null;

export const mainOf = (manifest) => manifest.integrationBranch || manifest.defaultBranch || "main";

/** The branch everybody starts from, as this folder knows it. */
export async function mainRef(manifest, folder) {
  for (const ref of [mainOf(manifest), `origin/${mainOf(manifest)}`]) if (await one(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], folder)) return ref;
  return null;
}

/** @returns {{ path: string, how: "new" | "deleted" | "moved" | "changed", added: number, removed: number, lines: string[], unread?: string }[]} */
export function readPatch(raw) {
  return raw
    .slice(0, MOST)
    .split(/^(?=diff --git )/m)
    .filter((part) => part.startsWith("diff --git "))
    .map((part) => {
      const path = /^\+\+\+ (?:b\/)?(.+?)\t?$/m.exec(part)?.[1];
      const gone = /^--- (?:a\/)?(.+?)\t?$/m.exec(part)?.[1];
      const at = part.search(/^@@/m);
      const lines = at < 0 ? [] : part.slice(at).replace(/\n$/, "").split("\n");
      const name = path && path !== "/dev/null" ? path : (gone ?? /^diff --git a\/(.+?) b\//.exec(part)?.[1] ?? "?");
      return {
        path: name,
        how: /^new file/m.test(part) ? "new" : /^deleted file/m.test(part) ? "deleted" : /^rename from/m.test(part) ? "moved" : "changed",
        added: lines.filter((l) => l.startsWith("+")).length,
        removed: lines.filter((l) => l.startsWith("-")).length,
        ...(isPrivate(name) ? { lines: [], unread: UNREAD } : { lines }),
      };
    });
}

const DIFF = ["diff", "--no-color", "--no-ext-diff", "--find-renames"];
const SHOW = ["show", "--no-color", "--no-ext-diff", "--format="];

/** Where a commit is: the folder of who made it, or the project's own. */
async function holderOf(sha, agent, { manifest, repoRoot }) {
  const folders = [agent && ownFolder(agent, manifest, repoRoot), repoRoot].filter((f) => f && existsSync(f));
  for (const f of folders) if ((await one(["cat-file", "-t", sha], f)) === "commit") return f;
  throw new NothingThere(`Commit ${sha.slice(0, 7)} isn't on this PC.`);
}

/** The files of one delivery, against the branch everybody starts from. */
export async function changesOf(ctx, id) {
  const { manifest, bus } = ctx;
  const message = bus.messages.find((m) => m.id === String(id));
  const sha = String(message?.metadata?.sha ?? message?.metadata?.commit ?? "");
  if (!SHA.test(sha)) throw new NothingThere("This message names no commit, so there is nothing to show.");
  const folder = await holderOf(sha, message.sender, ctx);
  let base = null;
  for (const ref of [`origin/${mainOf(manifest)}`, mainOf(manifest)]) base ??= await one(["merge-base", ref, sha], folder);
  const full = await one(["rev-parse", sha], folder);
  // Delivered from the main branch itself: then it is that one commit.
  const range = base && base !== full ? [base, sha] : [`${sha}~1`, sha];
  const raw = (await git([...DIFF, ...range], folder)) ?? (await git([...SHOW, sha], folder)) ?? "";
  return { id: message.id, by: displayName(message.sender, manifest), taskId: taskIdOf(message), commit: sha.slice(0, 7), cut: raw.length > MOST, files: readPatch(raw) };
}

/** The files of one commit. */
export async function commitOf(ctx, { sha, agent = null }) {
  if (!SHA.test(String(sha ?? ""))) throw new NothingThere("That is no commit.");
  const who = agent ? findMember(agent, ctx.manifest) : null;
  const folder = await holderOf(sha, who, ctx);
  const raw = (await git([...SHOW, sha], folder)) ?? "";
  return { id: sha, by: (await one(["show", "-s", "--format=%an", sha], folder)) ?? "", title: (await one(["show", "-s", "--format=%s", sha], folder)) ?? "", commit: sha.slice(0, 7), cut: raw.length > MOST, files: readPatch(raw) };
}

/** A file git doesn't know yet, as if every line were added. */
function newFile(folder, path) {
  const file = { path, how: "new", added: 0, removed: 0, lines: [] };
  if (isPrivate(path)) return { ...file, unread: UNREAD };
  try {
    const at = join(folder, path);
    if (statSync(at).size > MOST) return file;
    const text = readFileSync(at, "utf8");
    if (text.includes("\0")) return file;
    const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
    return { ...file, added: lines.length, lines: [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)] };
  } catch {
    return file;
  }
}

/** One IDE: its folder and branch, what it changed against its own files, and what still waits for it. */
export async function folderOf(ctx, name) {
  const agent = findMember(name, ctx.manifest);
  if (!agent) throw new NothingThere(`Nobody here is called "${name}".`);
  const w = watchAgent(situation(ctx), agent);
  const { folder } = w;
  const main = await mainRef(ctx.manifest, folder);
  // In its own folder: everything since it left the main branch. In a shared one: since the last commit.
  const from = (!w.sharedFolder && main && (await one(["merge-base", main, "HEAD"], folder))) || "HEAD";
  const owners = new Map([...w.files.own.map((p) => [p, null]), ...w.files.nobodys.map((p) => [p, null]), ...w.files.somebodyElses.map((f) => [f.path, f.owner ?? "nobody yet"])]);
  const paths = [...owners.keys()].slice(0, MOST_FILES);
  const raw = paths.length ? ((await git([...DIFF, from, "--", ...paths], folder)) ?? "") : "";
  const known = new Map(readPatch(raw).map((f) => [f.path, f]));
  const files = paths.map((path) => ({ ...(known.get(path) ?? newFile(folder, path)), owner: owners.get(path), nobodys: w.files.nobodys.includes(path) }));
  const log = main && !w.sharedFolder ? await one(["log", `-${MOST_COMMITS}`, "--format=%h%x09%cI%x09%s", `${main}..HEAD`], folder) : null;
  const counts = main && (await one(["rev-list", "--left-right", "--count", `${main}...HEAD`], folder));
  const [behind = 0, ahead = 0] = (counts || "").split(/\s+/).map(Number);
  return {
    name: agent,
    folder,
    shared: w.sharedFolder,
    isGit: w.branch !== null,
    branch: w.branch,
    commit: w.commit,
    main: mainOf(ctx.manifest),
    ahead,
    behind,
    commits: (log ?? "").split("\n").filter(Boolean).map((line) => (([sha, at, ...rest]) => ({ sha, at, title: rest.join("\t") }))(line.split("\t"))),
    // Somebody else's files first: that is what to look at.
    files: files.sort((a, b) => Number(Boolean(b.owner)) - Number(Boolean(a.owner)) || a.path.localeCompare(b.path)),
    more: owners.size - paths.length,
    cut: raw.length > MOST,
    owes: w.owes,
  };
}
