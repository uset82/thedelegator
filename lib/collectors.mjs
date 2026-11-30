/**
 * Read-Only Local IDE Token Log Collectors (Claude Code & Codex CLI)
 *
 * Strictly extracts ONLY numeric token usage counters, model names, and timestamps
 * from local JSONL transcripts on this machine. Never reads, returns, or persists
 * prompt text, assistant prose, tool outputs, or credentials.
 */

import { existsSync, openSync, readSync, closeSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { normalizeUsage } from "./telemetry.mjs";

const RECENT_WINDOW_MS = 12 * 3600_000;
const MAX_FILES_PER_SCAN = 25;
const INITIAL_TAIL_BYTES = 2 * 1024 * 1024;
const MAX_PLAUSIBLE_TPS = 1200;

function listRecentJsonl(rootDir, { maxDepth = 4, cutoffMs = Date.now() - RECENT_WINDOW_MS } = {}) {
  if (!rootDir || !existsSync(rootDir)) return [];
  const results = [];

  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        try {
          const st = statSync(full);
          if (st.mtimeMs >= cutoffMs) {
            results.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
          }
        } catch {}
      }
    }
  }

  walk(rootDir, 0);
  return results.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_FILES_PER_SCAN);
}

function readNewLines(filePath, offset, { isFirstScan = false } = {}) {
  let fd;
  try {
    const st = statSync(filePath);
    let startOffset = offset;
    let dropFirstPartial = false;

    // On first scan of a multi-megabyte session file, tail the latest window instead of reading old history
    if (isFirstScan && startOffset === 0 && st.size > INITIAL_TAIL_BYTES) {
      startOffset = st.size - INITIAL_TAIL_BYTES;
      dropFirstPartial = true;
    }
    if (st.size <= startOffset) return { lines: [], nextOffset: startOffset };

    const toRead = Math.min(st.size - startOffset, INITIAL_TAIL_BYTES);
    const buf = Buffer.allocUnsafe(toRead);
    fd = openSync(filePath, "r");
    const bytesRead = readSync(fd, buf, 0, toRead, startOffset);
    let chunk = buf.subarray(0, bytesRead).toString("utf8");
    let skippedPrefixBytes = 0;

    if (dropFirstPartial) {
      const firstNl = chunk.indexOf("\n");
      if (firstNl === -1) return { lines: [], nextOffset: startOffset + bytesRead };
      skippedPrefixBytes = Buffer.byteLength(chunk.slice(0, firstNl + 1), "utf8");
      chunk = chunk.slice(firstNl + 1);
    }

    const lastNl = chunk.lastIndexOf("\n");
    if (lastNl === -1) {
      if (chunk.trim().endsWith("}")) {
        return { lines: [chunk.trim()], nextOffset: startOffset + bytesRead };
      }
      return { lines: [], nextOffset: startOffset + skippedPrefixBytes };
    }

    const complete = chunk.slice(0, lastNl);
    const consumedBytes = skippedPrefixBytes + Buffer.byteLength(complete + "\n", "utf8");
    return {
      lines: complete.split(/\r?\n/).filter(Boolean),
      nextOffset: startOffset + consumedBytes,
    };
  } catch {
    return { lines: [], nextOffset: offset };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function computePlausibleTps(outputTokens, durationMs) {
  if (durationMs < 400 || outputTokens <= 0) return 0;
  const raw = outputTokens / (durationMs / 1000);
  if (!Number.isFinite(raw) || raw <= 0 || raw > MAX_PLAUSIBLE_TPS) return 0;
  return Number(raw.toFixed(1));
}

/**
 * Extracts strictly numeric usage records from a Claude Code JSONL transcript line.
 * Tracks turn start strictly from `user` / `api-request` events and keys by `message.id`
 * so multi-block assistant responses (thinking + text + tool_use) are never double-counted.
 */
export function parseClaudeLogLine(line, prevTurnStartMs = null) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  const tsIso = obj?.timestamp;
  const tsMs = tsIso ? new Date(tsIso).getTime() : NaN;
  const type = obj?.type;

  if (type === "user" || type === "api-request") {
    return Number.isFinite(tsMs) ? { kind: "turn_start", tsMs } : null;
  }

  const usageRaw = obj?.message?.usage;
  if (!usageRaw || typeof usageRaw !== "object" || !Number.isFinite(tsMs)) {
    return null;
  }

  const usage = normalizeUsage(usageRaw);
  if (usage.totalTokens <= 0 && usage.outputTokens <= 0) return null;

  const rawDur = prevTurnStartMs && tsMs > prevTurnStartMs ? tsMs - prevTurnStartMs : 0;
  const durationMs = rawDur >= 400 && rawDur <= 600_000 ? rawDur : 0;
  const tokensPerSec = computePlausibleTps(usage.outputTokens, durationMs);
  const dedupeKey = obj.message?.id || obj.uuid || String(tsMs);

  return {
    kind: "sample",
    tsMs,
    dedupeKey,
    sample: {
      id: `claude_log_${dedupeKey}`,
      ts: new Date(tsMs).toISOString(),
      agent: "claude",
      model: obj.message?.model ? String(obj.message.model).slice(0, 80) : null,
      source: "ide_log",
      ...usage,
      durationMs,
      tokensPerSec,
    },
  };
}

/**
 * Extracts strictly numeric token_count records from a Codex CLI JSONL session line.
 * Ignores sub-millisecond adjacent `response_item` timestamps so turn durations reflect
 * real intervals between turns (`task_started` / `user_message` / previous `token_count`).
 */
export function parseCodexLogLine(line, prevTurnStartMs = null, state = {}) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  const tsIso = obj?.timestamp;
  const tsMs = tsIso ? new Date(tsIso).getTime() : NaN;
  const payload = obj?.payload;

  const modelHint = payload?.model || payload?.info?.model || obj?.model;
  if (modelHint && typeof modelHint === "string") {
    state.model = modelHint.slice(0, 80);
  }

  const isTurnStart =
    (obj?.type === "event_msg" && (payload?.type === "task_started" || payload?.type === "user_message")) ||
    obj?.type === "turn_context";
  if (isTurnStart) {
    return Number.isFinite(tsMs) ? { kind: "turn_start", tsMs } : null;
  }

  const isTokenEvent =
    (obj?.type === "event_msg" && payload?.type === "token_count") || obj?.type === "token_count";
  if (!isTokenEvent || !Number.isFinite(tsMs)) {
    return null;
  }

  const info = payload?.info || obj?.info || payload;
  const lastUsage = info?.last_token_usage || info?.usage || null;
  if (!lastUsage || typeof lastUsage !== "object") return null;

  // Deduplicate repeated Codex token_count snapshots where cumulative total_tokens did not advance
  const cumulativeTotal = Number(info?.total_token_usage?.total_tokens ?? NaN);
  if (Number.isFinite(cumulativeTotal)) {
    if (state.lastCumulativeTotal === cumulativeTotal) return null;
    state.lastCumulativeTotal = cumulativeTotal;
  }

  const usage = normalizeUsage(lastUsage);
  if (usage.totalTokens <= 0 && usage.outputTokens <= 0) return null;

  const rawDur = prevTurnStartMs && tsMs > prevTurnStartMs ? tsMs - prevTurnStartMs : 0;
  const durationMs = rawDur >= 400 && rawDur <= 600_000 ? rawDur : 0;
  const tokensPerSec = computePlausibleTps(usage.outputTokens, durationMs);
  const dedupeKey = Number.isFinite(cumulativeTotal)
    ? `tot_${cumulativeTotal}`
    : `${tsMs}_${usage.totalTokens}_${usage.outputTokens}`;

  return {
    kind: "sample",
    tsMs,
    advanceTurnStart: true,
    dedupeKey,
    sample: {
      id: `codex_log_${dedupeKey}`,
      ts: new Date(tsMs).toISOString(),
      agent: "codex",
      model: state.model || null,
      source: "ide_log",
      ...usage,
      durationMs,
      tokensPerSec,
    },
  };
}

/**
 * Stateful incremental collector scanning local Claude Code & Codex CLI JSONL logs.
 */
export function createLocalLogCollector({
  enabled = true,
  claudeDir = join(homedir(), ".claude", "projects"),
  codexDir = join(homedir(), ".codex", "sessions"),
  maxAgeMs = RECENT_WINDOW_MS,
} = {}) {
  const offsets = new Map();
  const fileState = new Map();
  const cache = { claude: [], codex: [] };
  const sampleById = new Map();

  function scanSource(dir, agent, parser) {
    if (!enabled || !dir || !existsSync(dir)) return;
    const cutoffMs = Date.now() - maxAgeMs;
    const files = listRecentJsonl(dir, { cutoffMs });
    for (const file of files) {
      const isFirstScan = !offsets.has(file.path);
      const prevOffset = offsets.get(file.path) || 0;
      const { lines, nextOffset } = readNewLines(file.path, prevOffset, { isFirstScan });
      offsets.set(file.path, nextOffset);

      let st = fileState.get(file.path);
      if (!st) {
        st = { turnStartMs: null, model: null, lastCumulativeTotal: null };
        fileState.set(file.path, st);
      }

      for (const line of lines) {
        const parsed = parser(line, st.turnStartMs, st);
        if (!parsed) continue;
        if (parsed.kind === "turn_start") {
          st.turnStartMs = parsed.tsMs;
          continue;
        }
        if (parsed.kind === "sample" && parsed.sample) {
          if (parsed.advanceTurnStart) st.turnStartMs = parsed.tsMs;
          if (parsed.tsMs < cutoffMs) continue;

          const existing = sampleById.get(parsed.sample.id);
          if (existing) {
            // Same message.id emitted across multiple content blocks: keep the richer output without double-counting
            if (parsed.sample.outputTokens > existing.outputTokens) {
              Object.assign(existing, parsed.sample);
            }
          } else {
            sampleById.set(parsed.sample.id, parsed.sample);
            cache[agent].push(parsed.sample);
            if (cache[agent].length > 500) {
              const evicted = cache[agent].shift();
              if (evicted) sampleById.delete(evicted.id);
            }
          }
        }
      }
    }
  }

  return {
    enabled,
    collect() {
      if (!enabled) return {};
      scanSource(claudeDir, "claude", parseClaudeLogLine);
      scanSource(codexDir, "codex", parseCodexLogLine);
      return {
        ...(cache.claude.length ? { claude: [...cache.claude] } : {}),
        ...(cache.codex.length ? { codex: [...cache.codex] } : {}),
      };
    },
  };
}
