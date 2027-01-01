/**
 * The names of this project's chats, by the program's own records. Newest first.
 *
 * A window that holds the user's own chats (Codex in the window of ChatGPT) can't be judged
 * by what it shows: a list at the side names projects and chats alike, and a chat's title is
 * no proof. So the program's records are read instead: they say which chat ran in which folder,
 * and the name of the open chat is compared with them in memory. The names are never written
 * anywhere, only compared.
 *
 * A chat counts only when its record proves that it ran in this folder exactly, when it is no
 * subagent, when its name is 8 characters or more, and when no other chat has that name, be it
 * of another folder or of a folder that isn't known. Broken or missing records give [].
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** The first line of a record carries the folder. It can be long (its instructions stand in it), but only the beginning of the file is read. */
const FIRST = 64 * 1024;
const FIRST_MAX = 256 * 1024;
const MAX_INDEX = 4 * 1024 * 1024;
const MAX_FILES = 20000;
/** A name under this length may be anybody's. */
const MIN_NAME = 8;

/** Spaces and case evened out, as a window shows a name and as the records keep it. */
export const evenName = (name) => String(name ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/** The name of the chat that is open in a window: its document carries it. Empty when there is no document. */
export const openChatName = (controls = []) => evenName(controls.find((c) => c?.role === "document")?.name);

/** Is the chat that is open one of these? Only a name that is there counts: an empty one matches nothing. */
export const openChatIs = (controls = [], names = []) => {
  const open = openChatName(controls);
  return open !== "" && names.includes(open);
};

/**
 * The control in the list at the side that leads to a chat with this name. The document is left
 * out: it names the chat that is open already. Null when no such control is there.
 */
export function chatControl(controls = [], name) {
  const wanted = evenName(name);
  if (!wanted) return null;
  return controls.find((c) => c && c.role !== "document" && c.on !== false && c.place?.[2] > 0 && evenName(c.name) === wanted) ?? null;
}

/** A folder to compare: slashes one way, no slash at the end, and on Windows and Mac without case. */
function evenFolder(folder, platform) {
  try {
    const path = resolve(String(folder)).replace(/[\\/]+/g, "/").replace(/\/+$/, "");
    return ["win32", "darwin"].includes(platform) ? path.toLowerCase() : path;
  } catch {
    return null;
  }
}

/** The first line of a file, read from its beginning only, further only when the line runs on. Null when there is none. */
function firstLine(file) {
  const fd = openSync(file, "r");
  try {
    const chunks = [];
    let bytes = 0;
    for (let size = FIRST; size <= FIRST_MAX; size *= 4) {
      const buf = Buffer.alloc(size - bytes);
      const n = readSync(fd, buf, 0, buf.length, bytes);
      if (n > 0) chunks.push(buf.subarray(0, n));
      bytes += n;
      const end = Buffer.concat(chunks).indexOf(10);
      if (end >= 0) return Buffer.concat(chunks).subarray(0, end).toString("utf8").trim() || null;
      if (n < buf.length) break;
    }
    return Buffer.concat(chunks).toString("utf8").trim() || null;
  } finally {
    closeSync(fd);
  }
}

/** What a record's first line says about its chat: its folder and whether it is a subagent. */
function recordOf(file) {
  try {
    const line = firstLine(file);
    if (!line) return null;
    const meta = JSON.parse(line);
    if (meta?.type !== "session_meta" || typeof meta.payload?.cwd !== "string") return null;
    return {
      ids: [meta.payload.id, meta.payload.session_id].filter((v) => typeof v === "string" && v),
      folder: meta.payload.cwd,
      subagent: Boolean(meta.payload.source && typeof meta.payload.source === "object" && "subagent" in meta.payload.source),
    };
  } catch {
    return null;
  }
}

let kept = null;
/**
 * Codex keeps an index of its chats (session_index.jsonl: id, thread_name, updated_at) and a
 * record per chat (sessions/<y>/<m>/<d>/rollout-<time>-<id>.jsonl), whose first line names the
 * folder it ran in. CODEX_HOME names another folder for them. Read the same way on every system.
 */
function codexChats(dir, here, platform) {
  const index = join(dir, "session_index.jsonl");
  const sessions = join(dir, "sessions");
  if (!existsSync(index) || !existsSync(sessions)) return [];
  const stat = statSync(index);
  if (stat.size > MAX_INDEX) return [];
  // The index changes whenever a chat is added or renamed, so its time and size tell whether the last reading still holds.
  const stamp = `${dir}|${stat.mtimeMs}|${stat.size}|${here}`;
  if (kept?.stamp === stamp) return kept.names;
  const entries = [];
  for (const line of readFileSync(index, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const { id, thread_name, updated_at } = JSON.parse(line);
      const at = Date.parse(updated_at);
      if (typeof id === "string" && typeof thread_name === "string" && Number.isFinite(at)) entries.push({ id, name: evenName(thread_name), at });
    } catch {
      // A broken line is left out; the others still count.
    }
  }
  const records = new Map();
  const files = readdirSync(sessions, { recursive: true }).filter((f) => String(f).endsWith(".jsonl")).slice(0, MAX_FILES);
  for (const rel of files) {
    const file = join(sessions, String(rel));
    if (!statSync(file).isFile()) continue;
    const record = recordOf(file);
    if (!record) continue;
    const named = String(rel).split(/[\\/]/).at(-1).replace(/\.jsonl$/, "").slice(-36);
    for (const id of new Set([named, ...record.ids])) if (id && !records.has(id)) records.set(id, record);
  }
  // Which folders have a chat with this name: this one, another one, unknown, or a subagent's.
  const foldersByName = new Map();
  for (const entry of entries) {
    if (!entry.name) continue;
    const record = records.get(entry.id);
    const where = !record ? "unknown" : record.subagent ? "subagent" : evenFolder(record.folder, platform) === here ? "here" : "other";
    const set = foldersByName.get(entry.name) ?? new Set();
    set.add(where);
    foldersByName.set(entry.name, set);
    entry.ofHere = where === "here" && entry.name.length >= MIN_NAME;
  }
  // A name that only chats of this folder have, newest first.
  const names = entries.filter((e) => e.ofHere && foldersByName.get(e.name)?.size === 1).sort((a, b) => b.at - a.at).map((e) => e.name);
  kept = { stamp, names: [...new Set(names)] };
  return kept.names;
}

/**
 * @param {object} p
 * @param {object} p.target   the member's row of the table; only a row with `records: "codex"` has records
 * @param {string} p.repoRoot the folder of this project
 * @param {string} [p.home]   the user's home folder
 * @returns {string[]} the names, newest first; [] when nothing is proven
 */
export function chatsOf({ target, repoRoot, home = homedir(), env = process.env, platform = process.platform } = {}) {
  if (target?.records !== "codex" || !repoRoot) return [];
  try {
    const here = evenFolder(repoRoot, platform);
    return here ? codexChats(env?.CODEX_HOME || join(home, ".codex"), here, platform) : [];
  } catch {
    return [];
  }
}
