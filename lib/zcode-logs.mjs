/**
 * Import ZCode's per-attempt counters. Never select prompts, raw usage JSON,
 * provider metadata or turn_usage (an aggregate of the same requests).
 */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveWorktree } from "./worktree-layout.mjs";
import { zcodeCutover } from "./project-usage.mjs";

const require = createRequire(import.meta.url);
const digest = (...parts) => createHash("sha256").update(JSON.stringify(["zcode", ...parts])).digest("hex");
const validId = id => typeof id === "string" && id.length <= 512 && id.trim().length > 0;
const count = n => Number.isSafeInteger(n) && n >= 0;
const stat = file => lstatSync(file, { throwIfNoEntry: false });
const regular = s => s?.isFile() && s.nlink === 1;

function key(path) {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) return null;
  return process.platform === "win32" ? resolve(path.replace(/^\\\\\?\\/, "")).toLowerCase() : resolve(path);
}

function rootsOf({ repoRoot, manifest }) {
  const roots = new Set([key(repoRoot)]);
  for (const agent of Object.values(manifest.agents)) {
    if (!agent.worktree) continue;
    const tree = resolveWorktree(repoRoot, manifest, agent);
    const rel = relative(repoRoot, tree);
    // Never use a stale sibling from a pre-migration manifest as proof.
    if (rel && !isAbsolute(rel) && !rel.startsWith("..") && stat(tree)?.isDirectory()) roots.add(key(tree));
  }
  return roots;
}

function readOnlyUrl(file) {
  if (!regular(stat(file))) return null;
  for (let d = dirname(file); dirname(d) !== d; d = dirname(d)) {
    if (!stat(d)?.isDirectory()) return null;
  }
  // An immutable snapshot ignores uncheckpointed WAL events. Use SQLite's
  // read-only WAL support only with BOTH sidecars already present.
  const wal = stat(file + "-wal"), shm = stat(file + "-shm");
  if ((wal || shm) && !(regular(wal) && regular(shm))) return null;
  const uri = pathToFileURL(file);
  uri.search = wal ? "?mode=ro" : "?mode=ro&immutable=1";
  return uri.href;
}

function counters(row) {
  const raw = [row.input_tokens, row.output_tokens, row.cache_read_input_tokens,
    row.cache_creation_input_tokens, row.reasoning_tokens,
    row.provider_total_tokens ?? row.computed_total_tokens];
  if (!raw.every(n => typeof n === "bigint" && count(Number(n)))) return null;
  const [input, output, cached, writes, reasoning, total] = raw.map(Number);
  if (!total) return null;
  // Depending on the provider, cache and reasoning counters are subsets
  // or separate buckets. Require exactly one split matching the stated total.
  let match;
  for (const inputTokens of new Set([input, input + cached + writes])) {
    for (const outputTokens of new Set([output, output + reasoning])) {
      if (cached + writes > inputTokens || reasoning > outputTokens || inputTokens + outputTokens !== total) continue;
      if (match) return null;
      match = { inputTokens, outputTokens, cachedInputTokens: cached, reasoningOutputTokens: reasoning };
    }
  }
  return match;
}

function scan(db, roots, since) {
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN");
  const sessions = db.prepare("SELECT id, directory, owner_project_path FROM session");
  const usage = db.prepare(
    "SELECT logical_request_id, attempt_index, turn_id, started_at, completed_at, input_tokens, " +
    "output_tokens, cache_read_input_tokens, cache_creation_input_tokens, reasoning_tokens, " +
    "provider_total_tokens, computed_total_tokens FROM model_usage " +
    "WHERE session_id = ? AND status = 'completed' AND started_at >= ? AND completed_at >= started_at"
  );
  // An out-of-range SQLite integer must not poison the rest of the scan.
  usage.setReadBigInts(true);
  const samples = new Map();
  for (const s of sessions.iterate()) {
    if (!validId(s.id) || !roots.has(key(s.directory)) ||
        (s.owner_project_path != null && !roots.has(key(s.owner_project_path)))) continue;
    const streamId = digest(s.id);
    for (const row of usage.iterate(s.id, since)) {
      const { logical_request_id: request, attempt_index: attempt, turn_id: turn } = row;
      if (!validId(request) || typeof attempt !== "bigint" || !count(Number(attempt)) ||
          typeof row.started_at !== "bigint" || typeof row.completed_at !== "bigint" ||
          row.completed_at > Date.now()) continue;
      const value = counters(row);
      if (!value) continue;
      const sampleId = digest(s.id, request, Number(attempt));
      const sample = {
        agent: "zcode", source: row.provider_total_tokens == null ? "zcode-estimate" : "zcode",
        scope: "call", kind: "delta", final: true,
        sampleId, streamId, ...(validId(turn) && { turnId: digest(s.id, turn) }),
        ts: new Date(Number(row.completed_at)).toISOString(), ...value,
      };
      // Collapse duplicate rows. Never select a winner for conflicting records.
      if (!samples.has(sampleId)) samples.set(sampleId, sample);
      else if (JSON.stringify(samples.get(sampleId)) !== JSON.stringify(sample)) samples.set(sampleId, null);
    }
  }
  return [...samples.values()].filter(Boolean);
}

export function createZCodeLogReader(ctx = {}) {
  const { zcodeDb = join(homedir(), ".zcode", "cli", "db", "db.sqlite") } = ctx;
  return {
    collect() {
      if (!ctx.repoRoot || !ctx.manifest?.agents || !zcodeDb) return [];
      const since = zcodeCutover(ctx);
      if (since === null) return [];
      const url = readOnlyUrl(resolve(zcodeDb));
      if (!url) return [];
      let DatabaseSync;
      try { ({ DatabaseSync } = require("node:sqlite")); }
      catch { return []; } // optional on Node 18/20
      const db = new DatabaseSync(url, { readOnly: true });
      try { return scan(db, rootsOf(ctx), since); }
      finally { db.close(); }
    },
  };
}
