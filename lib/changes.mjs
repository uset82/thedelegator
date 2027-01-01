/**
 * What changed: in a delivery, in a commit, in the folder of one IDE.
 *
 * Read only. Git answers without stopping the hub, and file names go to it as
 * they are, never as patterns.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { ownFolder, realPath, within } from "./edit-rules.mjs";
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

// ── repo attachments & safe raster previews (CM-01) ──────────────────────────

export const MAX_PREVIEW_BYTES = 5 * 1024 * 1024;
export const MAX_HASH_BYTES = 25 * 1024 * 1024;

const RASTER_MIMES = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
});

const FILE_MIMES = Object.freeze({
  ...RASTER_MIMES,
  ".svg": "image/svg+xml",
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "text/typescript",
  ".json": "application/json",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".yml": "text/yaml",
  ".yaml": "text/yaml",
  ".pdf": "application/pdf",
});

class BadAttachment extends Error {
  status = 400;
}

export function isExcludedRepoPath(rel) {
  if (!rel || typeof rel !== "string" || rel.includes("\0") || rel.startsWith("/") || /^[a-z]:/i.test(rel) || rel.includes("\\")) return true;
  const parts = rel.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || PRIVATE.test(p))) return true;
  return parts[0] === ".delegator";
}

function repoAttachmentId(kind, relPath) {
  return `repo_${createHash("sha256").update(`${kind}:${relPath}`).digest("hex").slice(0, 16)}`;
}

async function indexProjectRepo(repoRoot) {
  const raw = (await git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], repoRoot)) ?? "";
  const rootReal = realPath(repoRoot);
  const fileSet = new Map();
  const folderMap = new Map();

  for (const token of raw.split("\0")) {
    if (!token) continue;
    const rel = token.replaceAll("\\", "/");
    if (isExcludedRepoPath(rel)) continue;
    const abs = join(repoRoot, rel);
    if (!existsSync(abs) || !within(rootReal, realPath(abs))) continue;
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const ext = extname(rel).toLowerCase();
    const isRaster = Object.hasOwn(RASTER_MIMES, ext);
    const mime = isRaster ? RASTER_MIMES[ext] : (FILE_MIMES[ext] ?? "application/octet-stream");
    fileSet.set(rel, {
      path: rel,
      name: basename(rel),
      abs,
      size: st.size,
      ext,
      mime,
      isRaster,
    });

    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (isExcludedRepoPath(dir)) continue;
      const dirAbs = join(repoRoot, dir);
      if (!within(rootReal, realPath(dirAbs))) continue;
      let bucket = folderMap.get(dir);
      if (!bucket) {
        bucket = { path: dir, name: parts[i - 1], files: [] };
        folderMap.set(dir, bucket);
      }
      bucket.files.push({ path: rel, size: st.size });
    }
  }
  return { rootReal, fileSet, folderMap };
}

function toAttachmentMeta(entry, { withHash = false } = {}) {
  if (Array.isArray(entry.files)) {
    const sorted = [...entry.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const size = sorted.reduce((sum, f) => sum + f.size, 0);
    const hash = withHash
      ? createHash("sha256").update(sorted.map((f) => `${f.path}:${f.size}\n`).join("")).digest("hex")
      : null;
    return {
      id: repoAttachmentId("folder", entry.path),
      name: entry.name,
      path: entry.path,
      kind: "folder",
      source: "repo",
      size,
      fileCount: sorted.length,
      mime: "inode/directory",
      hash,
      previewUrl: null,
    };
  }
  const kind = entry.isRaster ? "image" : "file";
  const previewUrl = entry.isRaster && entry.size <= MAX_PREVIEW_BYTES
    ? `/api/chat/preview?path=${encodeURIComponent(entry.path)}`
    : null;
  let hash = null;
  if (withHash && entry.size <= MAX_HASH_BYTES) {
    hash = createHash("sha256").update(readFileSync(entry.abs)).digest("hex");
  }
  return {
    id: repoAttachmentId(kind, entry.path),
    name: entry.name,
    path: entry.path,
    kind,
    source: "repo",
    size: entry.size,
    fileCount: 1,
    mime: entry.mime,
    hash,
    previewUrl,
  };
}

/** Search git-indexed project files, folders, and raster images without hashing while typing. */
export async function searchProjectAttachments({ repoRoot }, { q = "", kind = "all", limit = 24 } = {}) {
  const { fileSet, folderMap } = await indexProjectRepo(repoRoot);
  const wanted = String(q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const nameOf = (p) => p.slice(p.lastIndexOf("/") + 1).toLowerCase();
  const rank = (p) => (wanted.length && nameOf(p).startsWith(wanted[0]) ? 0 : wanted.length && nameOf(p).includes(wanted[0]) ? 1 : 2);
  const matches = (p) => wanted.every((w) => p.toLowerCase().includes(w));

  const files = [...fileSet.keys()]
    .filter(matches)
    .sort((a, b) => rank(a) - rank(b) || a.length - b.length || a.localeCompare(b))
    .slice(0, 12);

  const filterKind = String(kind ?? "all").trim().toLowerCase();
  const candidates = [];
  if (filterKind === "all" || filterKind === "folder") {
    for (const dir of folderMap.values()) {
      if (matches(dir.path)) candidates.push(toAttachmentMeta(dir, { withHash: false }));
    }
  }
  if (filterKind !== "folder") {
    for (const file of fileSet.values()) {
      if (filterKind === "image" && !file.isRaster) continue;
      if (matches(file.path)) candidates.push(toAttachmentMeta(file, { withHash: false }));
    }
  }
  const cap = Math.min(Math.max(Number(limit) || 24, 1), 60);
  const items = candidates
    .sort((a, b) => rank(a.path) - rank(b.path) || a.path.length - b.path.length || a.path.localeCompare(b.path))
    .slice(0, cap);

  return { files, items };
}

/** Single attachment builder on send: validates letter-for-letter git paths and computes bounded hashes once. */
export async function buildRepoAttachments({ repoRoot }, rawPaths = []) {
  const list = (Array.isArray(rawPaths) ? rawPaths : rawPaths ? [rawPaths] : []).slice(0, 20);
  if (!list.length) return [];
  const { fileSet, folderMap } = await indexProjectRepo(repoRoot);
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const asked = typeof raw === "string" ? raw.trim().replace(/^\/+/, "").replace(/\/+$/, "") : "";
    if (!asked || isExcludedRepoPath(asked)) {
      throw new BadAttachment(`There is no project file or folder "${raw}".`);
    }
    const found = fileSet.get(asked) ?? folderMap.get(asked) ?? null;
    if (!found) {
      throw new BadAttachment(`There is no project file or folder "${raw}".`);
    }
    if (seen.has(found.path)) continue;
    seen.add(found.path);
    out.push(toAttachmentMeta(found, { withHash: true }));
  }
  return out;
}

/** Read a safe <=5MB raster image preview standing letter-for-letter in git's non-private index. */
export async function readRepoImagePreview({ repoRoot }, rawPath) {
  const asked = typeof rawPath === "string" ? rawPath : "";
  if (!asked || isExcludedRepoPath(asked)) throw new NothingThere("There is no image preview for that path.");
  const { fileSet } = await indexProjectRepo(repoRoot);
  const entry = fileSet.get(asked);
  if (!entry || !entry.isRaster || entry.size > MAX_PREVIEW_BYTES) {
    throw new NothingThere("There is no image preview for that path.");
  }
  return { abs: entry.abs, mime: entry.mime, size: entry.size, bytes: readFileSync(entry.abs) };
}
