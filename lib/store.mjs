/**
 * Small files that several processes read and write at the same time: hooks,
 * MCP servers, the hub and the CLI all run at once, and none of them may see a
 * half-written file or record the same thing twice.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** `.delegator/`, next to the messages when a custom folder is used. */
export function stateDir({ repoRoot = process.cwd(), storageDir = null } = {}) {
  return storageDir ? dirname(storageDir) : join(repoRoot, ".delegator");
}

/**
 * What the team writes belongs to this PC: its messages, receipts and keys.
 * With this file in it, git leaves the whole folder out, whatever the project's
 * own .gitignore says. So nobody's "git add ." takes it along.
 */
export function keepOutOfGit(dir) {
  const file = join(dir, ".gitignore");
  if (basename(dir) !== ".delegator" || existsSync(file)) return;
  try {
    writeFileSync(file, "*\n", { encoding: "utf8", flag: "wx" });
  } catch {} // there is no such folder yet, or another process was faster
}

/**
 * Messages, receipts and changes are put in order by their time, and a fast
 * computer does several of them in one millisecond. So each one that this
 * process writes gets a later millisecond than the one before it.
 */
let lastStamp = 0;
export const stamp = () => (lastStamp = Math.max(Date.now(), lastStamp + 1));

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/**
 * Tell me when something in this folder changes. Windows reports a deleted
 * folder again and again, thousands of times a second, so it stops by itself
 * when the folder is gone. It never keeps the process alive.
 */
export function watchFolder(dir, onChange) {
  const watcher = watch(dir, (event, file) => {
    if (event === "rename" && !existsSync(dir)) return watcher.close();
    onChange(event, file);
  });
  watcher.on("error", () => watcher.close());
  watcher.unref?.();
  return watcher;
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function tempBeside(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, text, "utf8");
  return tmp;
}

/** Replace a file in one step: a reader sees the old text or the new one. */
export function writeText(file, text) {
  const tmp = tempBeside(file, text);
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, file);
      return;
    } catch (err) {
      // Windows refuses while a reader or an antivirus holds the target open.
      if (attempt >= 8 || !["EPERM", "EACCES", "EBUSY"].includes(err.code)) {
        rmSync(tmp, { force: true });
        throw err;
      }
      pause(15 * (attempt + 1));
    }
  }
}

export const writeJson = (file, value) => writeText(file, `${JSON.stringify(value, null, 2)}\n`);

/**
 * Create a file once. True for whoever created it, false when it was already
 * there: of ten processes that notice the same thing, one records it.
 */
export function createOnce(file, value) {
  const tmp = tempBeside(file, `${JSON.stringify(value, null, 2)}\n`);
  try {
    linkSync(tmp, file);
    return true;
  } catch (err) {
    if (err.code === "EEXIST") return false;
    // No hard links on this disk. `wx` is still exclusive.
    try {
      writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
      return true;
    } catch (again) {
      if (again.code === "EEXIST") return false;
      throw again;
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Every record in a folder, oldest first by file name. Unreadable files are skipped. */
export function listJson(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith(".json"))
    .sort()
    .map((n) => readJson(join(dir, n)))
    .filter(Boolean);
}

/** What a file holds, in one short word, to see later whether it changed. "none" when there is no file. */
export function contentKey(file) {
  try {
    const { size, mtimeMs } = statSync(file);
    return size > 8_000_000 ? `big-${size}-${mtimeMs}` : createHash("sha1").update(readFileSync(file)).digest("hex");
  } catch {
    return "none";
  }
}

/** A file name from any text: readable, safe on Windows, and never two texts for one name. */
export function fileKey(text) {
  const raw = String(text);
  const safe = raw.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 80) || "x";
  if (safe === raw) return safe;
  let hash = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) hash = Math.imul(hash ^ raw.charCodeAt(i), 0x01000193) >>> 0;
  return `${safe}-${hash.toString(36)}`;
}
