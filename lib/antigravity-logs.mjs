/** Antigravity's local, checkpointed SQLite metadata. Never query steps.step_payload,
 * conversation text, tool records or model headers. Unknown schemas yield no data.
 */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveWorktree } from "./worktree-layout.mjs";

const require = createRequire(import.meta.url);
const hash = value => createHash("sha256").update(value).digest("hex");
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const key = path => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);

function inProject(raw, roots) {
  try {
    const uris = JSON.parse(raw);
    return Array.isArray(uris) && uris.length > 0 && uris.every(uri => {
      if (typeof uri !== "string" || !uri.startsWith("file:///")) return false;
      const url = new URL(uri);
      return !url.host && !url.search && !url.hash && roots.has(key(fileURLToPath(url)));
    });
  } catch { return false; }
}

// Skip links (including junctions). SQLite can create shared-memory sidecars even
// with readOnly:true. immutable=1 restricts reads to the main DB at checkpoint.
function fingerprint(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) return null;
  for (let p = dirname(file); p !== dirname(p); p = dirname(p)) {
    if (!lstatSync(p).isDirectory()) return null;
  }
  return [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join("/");
}

function query(DatabaseSync, file, sql, visit) {
  const uri = pathToFileURL(file);
  uri.search = "?mode=ro&immutable=1";
  const db = new DatabaseSync(uri.href, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    const statement = db.prepare(sql);
    for (const row of statement.iterate()) visit(row);
  } finally { db.close(); }
}

// Minimal protobuf reader. Only explicitly selected fields are returned.
// Length-delimited unknowns are skipped without parsing or decoding strings.
function fields(bytes, wanted) {
  let offset = 0;
  function uint() {
    let value = 0;
    for (let shift = 0; shift <= 63 && offset < bytes.length; shift += 7) {
      const octet = bytes[offset++];
      value += (octet & 127) * 2 ** shift;
      if (octet < 128) return value;
    }
    throw Error("Invalid varint");
  }
  const out = new Map();
  while (offset < bytes.length) {
    const tag = uint();
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (field < 1 || field > 0x1fffffff) throw Error("Invalid field");
    const keep = wanted.has(field);
    if (keep && (wanted.get(field) !== wire || out.has(field))) throw Error("Unknown schema");
    if (wire === 0) {
      const value = uint();
      if (keep) {
        if (!Number.isSafeInteger(value)) throw Error("Unsafe count");
        out.set(field, value);
      }
    } else {
      const size = wire === 2 ? uint() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (size < 0 || size > bytes.length - offset) throw Error("Invalid field size");
      if (keep) out.set(field, bytes.subarray(offset, offset + size));
      offset += size;
    }
  }
  return out;
}

const stepFields = new Map([[1, 2], [9, 2]]); // CortexStepMetadata.created_at, model_usage
const timeFields = new Map([[1, 0], [2, 0]]); // google.protobuf.Timestamp
const usageFields = new Map([[2, 0], [3, 0], [4, 0], [5, 0], [7, 2], [9, 0]]);

function usageStep({ idx, metadata }, streamId) {
  if (!Number.isSafeInteger(idx) || idx < 0 || !(metadata instanceof Uint8Array)) return null;
  const step = fields(metadata, stepFields);
  if (!step.has(1) || !step.has(9)) return null;
  const time = fields(step.get(1), timeFields);
  const seconds = time.get(1), nanos = time.get(2) ?? 0;
  if (!seconds || seconds > 253402300799 || nanos >= 1e9) return null;
  const counts = fields(step.get(9), usageFields);
  // ModelUsageStats input excludes cache reads and writes. Thinking is a
  // subset of output and must never be added to the billable total twice.
  const cachedInputTokens = counts.get(5) ?? 0;
  const inputTokens = (counts.get(2) ?? 0) + (counts.get(4) ?? 0) + cachedInputTokens;
  const outputTokens = counts.get(3) ?? 0;
  const reasoningOutputTokens = counts.get(9) ?? 0;
  if (!Number.isSafeInteger(inputTokens + outputTokens) ||
      !(inputTokens || outputTokens) || reasoningOutputTokens > outputTokens) return null;
  const messageId = counts.get(7);
  const event = messageId?.length ? hash(messageId) : streamId + ":" + idx;
  return {
    agent: "antigravity", source: "native-antigravity", scope: "call", kind: "delta",
    ts: new Date(seconds * 1000 + Math.floor(nanos / 1e6)).toISOString(),
    streamId, sampleId: hash("antigravity:" + event),
    inputTokens, outputTokens, cachedInputTokens, reasoningOutputTokens,
  };
}

export function createAntigravityLogReader({
  repoRoot, manifest, antigravityDir = join(homedir(), ".gemini", "antigravity"),
} = {}) {
  const cache = new Map();
  return {
    collect() {
      if (!repoRoot || !manifest?.agents?.antigravity || !antigravityDir) return [];
      const roots = new Set([key(repoRoot)]);
      for (const entry of Object.values(manifest.agents)) {
        if (typeof entry?.worktree === "string" && entry.worktree) {
          roots.add(key(resolveWorktree(repoRoot, manifest, entry)));
        }
      }
      const index = join(antigravityDir, "conversation_summaries.db");
      const matched = new Set();
      let DatabaseSync;
      try {
        const before = fingerprint(index);
        if (!before) return [];
        ({ DatabaseSync } = require("node:sqlite")); // optional on Node 18/20
        query(DatabaseSync, index, "SELECT conversation_id,workspace_uris FROM conversation_summaries", row => {
          if (typeof row.conversation_id === "string" && uuid.test(row.conversation_id) &&
              inProject(row.workspace_uris, roots)) matched.add(row.conversation_id);
        });
        if (fingerprint(index) !== before) return [];
      } catch { return []; }

      const result = new Map();
      for (const id of cache.keys()) if (!matched.has(id)) cache.delete(id);
      for (const id of matched) {
        try {
          const file = join(antigravityDir, "conversations", id + ".db");
          const version = fingerprint(file);
          if (!version) continue;
          if (cache.get(id)?.version !== version) {
            const samples = [];
            const streamId = hash(id);
            query(DatabaseSync, file,
              "SELECT idx,metadata FROM steps WHERE length(metadata) BETWEEN 1 AND 2097152", row => {
                try {
                  const sample = usageStep(row, streamId);
                  if (sample) samples.push(sample);
                } catch { /* A malformed record must not drop the rest of the session. */ }
              });
            if (fingerprint(file) !== version) continue;
            cache.set(id, { version, samples });
          }
          for (const item of cache.get(id).samples) result.set(item.sampleId, item);
        } catch { /* Missing, busy or incompatible databases do not imply zero usage. */ }
      }
      return [...result.values()];
    },
  };
}
