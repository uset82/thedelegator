/**
 * Native usage import for one project. Run in the collector worker. Keep only
 * numeric metadata, ISO times and one-way IDs between scans. A missing cwd
 * never means "whatever repository started the server".
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { resolveWorktree } from "./worktree-layout.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
const id = value => typeof value === "string" && value.length > 0 && value.length <= 512 ? hash(value) : null;
const count = value => Number.isSafeInteger(value) && value >= 0;
const MAX_LINE = 2 * 1024 * 1024;
const windows = process.platform === "win32";

function pathKey(path) {
  if (typeof path !== "string" || !isAbsolute(path)) return null;
  if (windows) return resolve(path.replace(/^\\\\\?\\/, "")).toLowerCase();
  return resolve(path);
}

function projectPaths(repoRoot, manifest) {
  const paths = new Set([pathKey(resolve(repoRoot))]);
  for (const cfg of Object.values(manifest.agents ?? {})) {
    if (typeof cfg.worktree === "string" && cfg.worktree) {
      paths.add(pathKey(resolveWorktree(repoRoot, manifest, cfg)));
    }
  }
  return paths;
}

function* files(root, depth = 0) {
  if (!root || depth > 7) return;
  let entries;
  try {
    if (!lstatSync(root).isDirectory()) return; // excludes symlinks and junctions
    entries = readdirSync(root, { withFileTypes: true });
  } catch { return; }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) yield* files(path, depth + 1);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) yield path;
  }
}

function codexCounts(raw) {
  if (!count(raw?.input_tokens) || !count(raw.output_tokens)) return null;
  const out = { inputTokens: raw.input_tokens, outputTokens: raw.output_tokens };
  if (count(raw.cached_input_tokens)) out.cachedInputTokens = raw.cached_input_tokens;
  if (count(raw.reasoning_output_tokens)) out.reasoningOutputTokens = raw.reasoning_output_tokens;
  return out;
}

function codexRecord(row, state, paths) {
  const p = row.payload;
  if (row.type === "session_meta") {
    // Forked Codex threads can contain the parent's header after their own.
    if (!state.header) {
      state.header = true;
      state.active = paths.has(pathKey(p?.cwd));
      state.skip = !state.active;
      state.stream = id(p?.id) ?? id(p?.session_id) ?? state.fileId;
    }
    return;
  }
  if (row.type === "turn_context") {
    if (p?.cwd !== undefined) state.active = paths.has(pathKey(p.cwd));
    state.turn = id(p?.turn_id);
    return;
  }
  if (!(row.type === "event_msg" && p?.type === "token_count") && row.type !== "token_count") return;
  const info = p?.info ?? row.info ?? p;
  const raw = info?.total_token_usage;
  const cumulative = codexCounts(raw);
  const total = count(raw?.total_tokens) ? raw.total_tokens :
    cumulative ? cumulative.inputTokens + cumulative.outputTokens : null;
  const prev = state.previous;
  if (total !== null) {
    if (total === prev?.total) return;
    if (total < prev?.total) state.epoch++;
    state.previous = { total, cumulative };
  }
  if (!state.active) return;
  let usage = codexCounts(info?.last_token_usage ?? info?.usage);
  if (!usage && cumulative) {
    // Without per-call counts, difference snapshots only within this session.
    usage = { ...cumulative };
    if (prev?.cumulative && total > prev.total) {
      for (const key of Object.keys(usage)) {
        if (count(prev.cumulative[key])) usage[key] = Math.max(0, usage[key] - prev.cumulative[key]);
        else delete usage[key];
      }
    }
  }
  if (!usage) return;
  const event = total === null ? [row.timestamp, usage] : [state.epoch, total];
  return { stream: state.stream ?? state.fileId, turn: state.turn, event, usage };
}

function claudeRecord(row, state, paths) {
  if (row.type !== "assistant") return;
  const scoped = paths.has(pathKey(row.cwd));
  if (!scoped) return;
  const raw = row.message?.usage;
  if (!count(raw?.input_tokens) || !count(raw.output_tokens)) return;
  // Anthropic breaks cache writes and reads out of input. Codex includes
  // cache reads in input. Both produce inclusive input for the dashboard.
  const read = raw.cache_read_input_tokens ?? 0;
  const write = raw.cache_creation_input_tokens ?? 0;
  if (!count(read) || !count(write)) return;
  const inputTokens = raw.input_tokens + read + write;
  if (!count(inputTokens)) return;
  const stream = id(row.sessionId) ?? state.fileId;
  const event = id(row.message.id) ?? id(row.requestId) ?? id(row.uuid);
  if (!event) return;
  return { stream, event, usage: { inputTokens, outputTokens: raw.output_tokens, cachedInputTokens: read } };
}

function consume(line, state, paths) {
  const codex = state.agent === "codex";
  if (codex ? !line.includes('"session_meta"') && !line.includes('"turn_context"') && !line.includes('"token_count"')
    : !line.includes('"usage"') && !line.includes('"cwd"')) return;
  let row;
  try { row = JSON.parse(line.toString("utf8")); } catch { return; }
  if (!row || typeof row !== "object") return;
  if (!codex && !state.header && typeof row.cwd === "string") {
    // Claude stores separate project files. Do not scan a different project's history.
    state.header = true;
    if (!paths.has(pathKey(row.cwd))) { state.skip = true; return; }
  }
  // Ignore bad measurements before they can affect the running baseline.
  const header = codex && (row.type === "session_meta" || row.type === "turn_context");
  if (!header && (typeof row.timestamp !== "string" || !Number.isFinite(Date.parse(row.timestamp)))) return;
  const record = codex ? codexRecord(row, state, paths) : claudeRecord(row, state, paths);
  if (!record) return;
  const { stream, event, usage, turn } = record;
  if (!usage.inputTokens && !usage.outputTokens) return;
  const sampleId = hash(JSON.stringify([state.agent, stream, event]));
  const prior = state.samples.get(sampleId);
  if (prior && prior.outputTokens >= usage.outputTokens && prior.inputTokens >= usage.inputTokens) return;
  state.samples.set(sampleId, {
    agent: state.agent, ts: new Date(row.timestamp).toISOString(), sampleId, streamId: stream,
    ...(turn ? { turnId: turn } : {}),
    source: "native-" + state.agent, scope: "call", kind: "delta", final: true,
    newStream: prior?.newStream ?? !state.samples.size, ...usage,
  });
}

// Stream large files in bounded chunks. Keep byte offsets instead of retaining
// incomplete JSON (which can contain user text) between scans.
function scan(fd, state, paths, size) {
  const buffer = Buffer.allocUnsafe(Math.min(size - state.offset, 512 * 1024));
  let pos = state.offset, tail = null, discard = false;
  while (pos < size && !state.skip) {
    const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - pos), pos);
    if (!n) break;
    const chunk = buffer.subarray(0, n);
    let start = 0;
    while (start < n && !state.skip) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? n : end);
      if ((tail?.length ?? 0) + part.length > MAX_LINE) discard = true;
      if (end < 0) {
        if (!discard) tail = tail ? Buffer.concat([tail, part]) : Buffer.from(part);
        break;
      }
      if (!discard) consume(tail ? Buffer.concat([tail, part]) : part, state, paths);
      tail = null;
      discard = false;
      start = end + 1;
      state.offset = pos + start;
    }
    pos += n;
  }
  // A final JSON object without LF may already be complete. Stable sample IDs
  // also handle a later newline. An unfinished suffix is retried on append.
  if (tail && !discard && !state.skip) consume(tail, state, paths);
}

export function createProjectLogReader({
  repoRoot = process.cwd(), manifest = {},
  claudeDir = join(homedir(), ".claude", "projects"),
  codexDir = join(homedir(), ".codex", "sessions"),
} = {}) {
  const cache = new Map();
  let previousPaths;
  return {
    collect() {
      const paths = projectPaths(repoRoot, manifest);
      // Cached membership and log offsets are valid only for the same checkouts.
      if (previousPaths && (paths.size !== previousPaths.size || [...paths].some(p => !previousPaths.has(p)))) {
        cache.clear();
      }
      previousPaths = paths;
      const all = new Map(), active = new Set();
      for (const [agent, root] of [["claude", claudeDir], ["codex", codexDir]]) {
        if (!Object.hasOwn(manifest.agents ?? {}, agent)) continue;
        for (const file of files(root)) {
          const key = agent + ":" + file;
          let fd;
          try {
            const stat = lstatSync(file);
            if (!stat.isFile() || stat.nlink !== 1) continue;
            let state = cache.get(key);
            if (!state || stat.dev !== state.dev || stat.ino !== state.ino || stat.size < state.size ||
                (stat.size === state.size && stat.mtimeMs !== state.mtime)) {
              state = { agent, fileId: hash(file), offset: 0, dev: stat.dev, ino: stat.ino, epoch: 0, samples: new Map() };
            }
            if (!state.skip && stat.size > state.offset && stat.size !== state.size) {
              fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
              const actual = fstatSync(fd);
              if (!actual.isFile() || actual.ino !== stat.ino || actual.dev !== stat.dev || actual.nlink !== 1) continue;
              scan(fd, state, paths, stat.size);
            }
            state.mtime = stat.mtimeMs;
            state.size = stat.size;
            cache.set(key, state);
            active.add(key);
            for (const sample of state.samples.values()) {
              const other = all.get(sample.sampleId);
              if (!other || sample.outputTokens > other.outputTokens) all.set(sample.sampleId, sample);
            }
          } catch {
            // A rotating or unreadable log must not prevent other IDEs reporting.
          } finally {
            if (fd !== undefined) closeSync(fd);
          }
        }
      }
      for (const key of cache.keys()) if (!active.has(key)) cache.delete(key);
      return [...all.values()].sort((a, b) => a.ts.localeCompare(b.ts));
    },
  };
}
