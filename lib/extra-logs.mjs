/**
 * WorkBuddy and DeepSeek Desktop local usage. These are separate IDE identities
 * even when the selected model is the same. Keep only numeric samples, dates
 * and opaque event ids in memory. A directory name never proves membership.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import * as zlib from "node:zlib";
import { resolveWorktree } from "./worktree-layout.mjs";

const hash = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const count = n => Number.isSafeInteger(n) && n >= 0;
const identifier = value => typeof value === "string" && value.length > 0 && value.length < 512;
const canonical = path => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
const slug = path => path.replace(/[\\/:]+/g,"-");
const folded = path => process.platform === "win32" ? path.toLowerCase() : path;
const MAX_FILE = 256 * 1024 * 1024;
const MAX_FRAME = 16 * 1024 * 1024;

function timestamp(t) {
  if (typeof t !== "string" && !count(t)) return null;
  const d = new Date(t);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function entries(dir) {
  try {
    return lstatSync(dir).isDirectory() ? readdirSync(dir,{ withFileTypes:true }) : [];
  } catch { return []; }
}

function parse(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function workbuddy(bytes, member) {
  const out = [];
  for (const line of bytes.toString("utf8").split(/\r?\n/)) {
    const row = parse(line);
    if (!member(row?.cwd)) continue;
    const id = row.providerData?.messageId;
    const u = row.providerData?.rawUsage;
    const ts = timestamp(row.timestamp);
    if (!u || !ts || !identifier(id) || !identifier(row.sessionId)) continue;
    const inputTokens = u.prompt_tokens;
    const outputTokens = u.completion_tokens;
    if (!count(inputTokens) || !count(outputTokens)) continue;
    const cache = u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens ?? u.prompt_cache_hit_tokens;
    const reasoning = u.completion_tokens_details?.reasoning_tokens ?? u.completion_thinking_tokens;
    out.push({
      agent:"workbuddy", source:"native-workbuddy", ts, scope:"call", kind:"delta",
      streamId:hash("wb",row.sessionId), sampleId:hash("wb",row.sessionId,id),
      inputTokens, outputTokens,
      ...(count(cache) && cache <= inputTokens && { cachedInputTokens:cache }),
      ...(count(reasoning) && reasoning <= outputTokens && { reasoningOutputTokens:reasoning }),
    });
  }
  return out;
}

function buckets(u) {
  if (!u) return null;
  // DeepSeek v4 stores uncached input in assistant.usage.inputTokens. The
  // snapshot labels the same field uncachedInputTokens. Cache writes are input.
  const uncached = u.uncachedInputTokens ?? u.inputTokens;
  const read = u.cacheReadTokens ?? 0, write = u.cacheWriteTokens ?? 0;
  if (![uncached,read,write,u.outputTokens].every(count) || !count(uncached + read + write)) return null;
  return { inputTokens:uncached + read + write, outputTokens:u.outputTokens, cachedInputTokens:read };
}

function deepseekSteps(bytes, member, session) {
  if (typeof zlib.zstdDecompressSync !== "function") return [];
  let offset = 0, expanded = 0, header = false;
  const out = [];
  const streamId = hash("ds",session);
  // The log is a sequence of independent zstd frames, each with complete
  // JSONL records. A concurrent append can leave a short last frame.
  while (offset < bytes.length && expanded < 2 * MAX_FILE) {
    let frame;
    try {
      frame = zlib.zstdDecompressSync(bytes.subarray(offset),{ info:true, maxOutputLength:MAX_FRAME });
    } catch { break; }
    if (!frame.engine.bytesWritten) break;
    offset += frame.engine.bytesWritten;
    expanded += frame.buffer.length;
    for (const line of frame.buffer.toString("utf8").split(/\r?\n/)) {
      if (!line) continue;
      const event = parse(line);
      if (!header) {
        if (event?.type !== "session" || event.id !== session || event.isSeeded ||
            event.inheritedEventCount > 0 || !member(event.cwd)) return [];
        header = true;
        continue;
      }
      if (event?.type !== "assistant/message" || !count(event.seq)) continue;
      const usage = buckets(event.data?.usage);
      const ts = timestamp(event.time);
      if (!usage || !ts) continue;
      out.push({
        agent:"deepseek", source:"native-deepseek", ts, scope:"call", kind:"delta",
        streamId, sampleId:hash("ds",session,event.seq),
        ...(count(event.data.turn) && { turnId:hash("ds",session,event.data.turn) }),
        ...usage,
      });
    }
  }
  return out;
}

function deepseekSnapshot(bytes, member, session) {
  const r = parse(bytes.toString("utf8"))?.record;
  const row = r?.rows?.tokenUsage;
  if (!member(r?.identity?.cwd) || !row || !count(row.seq)) return [];
  const usage = buckets(row.val?.totals);
  // Never assign this entire historical counter to the task active at import.
  // The last session activity is a cutoff for this observation, not a call time.
  const ts = timestamp(r.rows.timeContext?.val?.lastMessageTime ?? r.identity.createdAt);
  if (!usage || !ts) return [];
  return [{
    agent:"deepseek", source:"native-deepseek", ts, scope:"session", kind:"cumulative",
    streamId:hash("ds",session), sampleId:hash("ds-snapshot",session,row.seq),
    historical:true, newStream:r.identity.inheritedEventCount === 0 && !r.identity.isSeeded,
    ...usage,
  }];
}

export function createExtraLogReader({
  repoRoot, manifest,
  workbuddyDir = join(homedir(),".workbuddy-ai","projects"),
  deepseekDir = join(homedir(),".dsh","storages","session_projcache","sessions"),
  deepseekSessionsDir = resolve(deepseekDir,"../../../sessions"),
}) {
  const agents = manifest.agents || {};
  const cache = new Map();
  let previousPaths;

  function collect() {
    const roots = [resolve(repoRoot)];
    for (const a of Object.values(agents)) {
      if (a.worktree) roots.push(resolveWorktree(repoRoot, manifest, a));
    }
    const allowed = new Set(roots.map(canonical));
    // Some snapshot files are unchanged when the project moves.
    if (previousPaths && (allowed.size !== previousPaths.size || [...allowed].some(p => !previousPaths.has(p)))) {
      cache.clear();
    }
    previousPaths = allowed;
    const member = cwd => typeof cwd === "string" && isAbsolute(cwd) && allowed.has(canonical(cwd));
    const slugs = new Set(roots.map(path=>folded(slug(path))));
    const live = new Set(), samples = new Map(), stepStreams = new Set();
    function scan(file, decoder, session) {
      try {
        const st = lstatSync(file);
        if (!st.isFile() || !st.size || st.size > MAX_FILE) return;
        live.add(file);
        const version = [st.ino,st.mtimeMs,st.size].join(":");
        if (cache.get(file)?.version !== version) {
          const rows = decoder(readFileSync(file),member,session);
          cache.set(file,{version,rows});
        }
        for (const row of cache.get(file).rows) {
          if (row.agent === "deepseek" && row.kind === "delta") stepStreams.add(row.streamId);
          if (row.historical && stepStreams.has(row.streamId)) continue;
          samples.set(row.sampleId,row);
        }
      } catch { /* file rotated, not readable or still being written */ }
    }
    if (Object.hasOwn(agents,"workbuddy")) {
      for (const dir of entries(workbuddyDir)) {
        if (!dir.isDirectory() || !slugs.has(folded(dir.name))) continue;
        const folder = join(workbuddyDir,dir.name);
        for (const f of entries(folder)) {
          if (f.isFile() && f.name.endsWith(".jsonl")) scan(join(folder,f.name),workbuddy);
        }
      }
    }
    if (Object.hasOwn(agents,"deepseek")) {
      for (const dir of entries(deepseekSessionsDir)) {
        if (!dir.isDirectory() || !/^--.+--$/.test(dir.name) || !slugs.has(folded(dir.name.slice(2,-2)))) continue;
        const folder = join(deepseekSessionsDir,dir.name);
        for (const f of entries(folder)) {
          if (f.isDirectory()) scan(join(folder,f.name,"session.v4.jsonl.zstd"),deepseekSteps,f.name);
        }
      }
      for (const f of entries(deepseekDir)) {
        if (!f.isFile() || !f.name.endsWith(".json")) continue;
        const session = f.name.slice(0,-5);
        if (!stepStreams.has(hash("ds",session))) scan(join(deepseekDir,f.name),deepseekSnapshot,session);
      }
    }
    for (const file of cache.keys()) if (!live.has(file)) cache.delete(file);
    return [...samples.values()].sort((a,b)=>a.ts.localeCompare(b.ts));
  }
  return { collect };
}
