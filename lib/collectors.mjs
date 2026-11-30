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

function readNewLines(filePath, offset) {
  let fd;
  try {
    const st = statSync(filePath);
    if (st.size <= offset) return { lines: [], nextOffset: offset };
    const toRead = Math.min(st.size - offset, 2 * 1024 * 1024);
    const buf = Buffer.allocUnsafe(toRead);
    fd = openSync(filePath, "r");
    const bytesRead = readSync(fd, buf, 0, toRead, offset);
    const chunk = buf.subarray(0, bytesRead).toString("utf8");
    const lastNl = chunk.lastIndexOf("\n");
    if (lastNl === -1) {
      // Single line without trailing newline yet; only parse if it looks complete
      if (chunk.trim().endsWith("}")) {
        return { lines: [chunk.trim()], nextOffset: offset + bytesRead };
      }
      return { lines: [], nextOffset: offset };
    }
    const complete = chunk.slice(0, lastNl);
    const consumedBytes = Buffer.byteLength(complete + "\n", "utf8");
    return {
      lines: complete.split(/\r?\n/).filter(Boolean),
      nextOffset: offset + consumedBytes,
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

/**
 * Extracts strictly numeric usage records from a Claude Code JSONL transcript line.
 */
export function parseClaudeLogLine(line, prevTsMs = null) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  const tsIso = obj?.timestamp;
  const tsMs = tsIso ? new Date(tsIso).getTime() : NaN;
  const usageRaw = obj?.message?.usage;
  if (!usageRaw || typeof usageRaw !== "object" || !Number.isFinite(tsMs)) {
    return { kind: "timestamp", tsMs: Number.isFinite(tsMs) ? tsMs : prevTsMs };
  }
  const usage = normalizeUsage(usageRaw);
  if (usage.totalTokens <= 0 && usage.outputTokens <= 0) return null;

  const rawDur = prevTsMs && tsMs > prevTsMs ? tsMs - prevTsMs : 0;
  const durationMs = rawDur >= 200 && rawDur <= 600_000 ? rawDur : 0;
  const tokensPerSec =
    durationMs > 0 && usage.outputTokens > 0 ? Number((usage.outputTokens / (durationMs / 1000)).toFixed(1)) : 0;

  return {
    kind: "sample",
    tsMs,
    sample: {
      id: `claude_log_${obj.uuid || obj.message?.id || tsMs}`,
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
 */
export function parseCodexLogLine(line, prevTsMs = null) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  const tsIso = obj?.timestamp;
  const tsMs = tsIso ? new Date(tsIso).getTime() : NaN;
  const payload = obj?.payload;
  const isTokenEvent =
    (obj?.type === "event_msg" && payload?.type === "token_count") || obj?.type === "token_count";
  if (!isTokenEvent || !Number.isFinite(tsMs)) {
    return { kind: "timestamp", tsMs: Number.isFinite(tsMs) ? tsMs : prevTsMs };
  }

  const info = payload?.info || obj?.info || payload;
  const lastUsage = info?.last_token_usage || info?.usage || null;
  if (!lastUsage || typeof lastUsage !== "object") return null;

  const usage = normalizeUsage(lastUsage);
  if (usage.totalTokens <= 0 && usage.outputTokens <= 0) return null;

  const rawDur = prevTsMs && tsMs > prevTsMs ? tsMs - prevTsMs : 0;
  const durationMs = rawDur >= 200 && rawDur <= 600_000 ? rawDur : 0;
  const tokensPerSec =
    durationMs > 0 && usage.outputTokens > 0 ? Number((usage.outputTokens / (durationMs / 1000)).toFixed(1)) : 0;

  return {
    kind: "sample",
    tsMs,
    sample: {
      id: `codex_log_${tsMs}_${usage.totalTokens}_${usage.outputTokens}`,
      ts: new Date(tsMs).toISOString(),
      agent: "codex",
      model: info?.model || payload?.model ? String(info?.model || payload?.model).slice(0, 80) : null,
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
  const lastTs = new Map();
  const cache = { claude: [], codex: [] };
  const seenIds = new Set();

  function scanSource(dir, agent, parser) {
    if (!enabled || !dir || !existsSync(dir)) return;
    const files = listRecentJsonl(dir, { cutoffMs: Date.now() - maxAgeMs });
    for (const file of files) {
      const prevOffset = offsets.get(file.path) || 0;
      const { lines, nextOffset } = readNewLines(file.path, prevOffset);
      offsets.set(file.path, nextOffset);
      let prevMs = lastTs.get(file.path) || null;
      for (const line of lines) {
        const parsed = parser(line, prevMs);
        if (!parsed) continue;
        if (parsed.tsMs) prevMs = parsed.tsMs;
        if (parsed.kind === "sample" && parsed.sample && !seenIds.has(parsed.sample.id)) {
          seenIds.add(parsed.sample.id);
          cache[agent].push(parsed.sample);
          if (cache[agent].length > 500) cache[agent].shift();
        }
      }
      if (prevMs) lastTs.set(file.path, prevMs);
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
