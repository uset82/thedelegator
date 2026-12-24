/**
 * TheDelegator Real-Time Telemetry & Performance Engine
 *
 * Tracks exact token throughput (tokens/sec, tokens/min, 30-minute sparklines)
 * and live agent heartbeats in `.delegator/telemetry/`.
 *
 * Every metric is explicitly source-tagged (`api`, `ide_log`, `mcp`, `wrapper`)
 * and strictly numeric — no prompt text or credentials are ever persisted here.
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

export const HEARTBEAT_STATES = ["thinking", "editing", "testing", "waiting", "idle"];
const VALID_STATES = new Set(HEARTBEAT_STATES);
const VALID_SOURCES = new Set(["api", "ide_log", "mcp", "wrapper"]);
export const HEARTBEAT_TTL_MS = 90_000;

export function resolveTelemetryDir(repoRoot = process.cwd(), storageDir = null) {
  const base = storageDir ? dirname(storageDir) : join(repoRoot, ".delegator");
  return join(base, "telemetry");
}

function safeInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

/**
 * Normalizes provider-specific token usage objects (Anthropic, OpenAI, Gemini, Codex, generic).
 */
export function normalizeUsage(usage = {}) {
  if (!usage || typeof usage !== "object") {
    return { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 };
  }
  const inputTokens = safeInt(
    usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens ?? usage.promptTokenCount ?? 0,
  );
  const outputTokens = safeInt(
    usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens ?? usage.candidatesTokenCount ?? 0,
  );
  const cachedTokens = safeInt(
    usage.cachedTokens ??
      usage.cached_tokens ??
      usage.cached_input_tokens ??
      usage.cache_read_input_tokens ??
      usage.cachedContentTokenCount ??
      usage.prompt_tokens_details?.cached_tokens ??
      0,
  );
  const rawTotal = safeInt(usage.totalTokens ?? usage.total_tokens ?? usage.totalTokenCount ?? 0);
  const totalTokens = rawTotal > 0 ? rawTotal : inputTokens + outputTokens;
  return { inputTokens, outputTokens, cachedTokens, totalTokens };
}

/**
 * Appends a single numeric telemetry sample for an agent to `.delegator/telemetry/<agent>.jsonl`.
 */
export function recordTelemetrySample({ repoRoot = process.cwd(), storageDir = null, sample = {} } = {}) {
  const agent = String(sample.agent || "").trim().toLowerCase();
  if (!agent || !/^[a-z0-9_-]{1,40}$/.test(agent)) {
    throw new Error("Invalid or missing telemetry agent name.");
  }

  const usage = normalizeUsage(sample.usage || sample);
  const durationMs = Math.max(0, safeInt(sample.durationMs ?? 0));
  const computedTps =
    durationMs > 0 && usage.outputTokens > 0
      ? Number((usage.outputTokens / (durationMs / 1000)).toFixed(1))
      : Number.isFinite(Number(sample.tokensPerSec)) && Number(sample.tokensPerSec) >= 0
        ? Number(Number(sample.tokensPerSec).toFixed(1))
        : 0;

  const source = VALID_SOURCES.has(sample.source) ? sample.source : "mcp";
  const record = {
    id: sample.sampleId || sample.id ? String(sample.sampleId || sample.id).slice(0, 120) : `tel_${Date.now()}_${randomUUID().slice(0, 8)}`,
    ...(sample.assignmentId && /^[\w.-]{1,96}$/.test(sample.assignmentId) ? { assignmentId: sample.assignmentId } : {}),
    ts: sample.ts ? new Date(sample.ts).toISOString() : new Date().toISOString(),
    agent,
    model: sample.model ? String(sample.model).slice(0, 80) : null,
    source,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cachedTokens: usage.cachedTokens,
    totalTokens: usage.totalTokens,
    durationMs,
    tokensPerSec: computedTps,
    taskId: sample.taskId ? String(sample.taskId).slice(0, 32) : null,
  };

  const dir = resolveTelemetryDir(repoRoot, storageDir);
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, `${agent}.jsonl`), `${JSON.stringify(record)}\n`, "utf8");
  return record;
}

/**
 * Updates live presence heartbeat for an agent (`.delegator/telemetry/heartbeats.json`).
 */
export function recordHeartbeat({ repoRoot = process.cwd(), storageDir = null, heartbeat = {} } = {}) {
  const agent = String(heartbeat.agent || "").trim().toLowerCase();
  if (!agent || !/^[a-z0-9_-]{1,40}$/.test(agent)) {
    throw new Error("Invalid or missing heartbeat agent name.");
  }
  const state = VALID_STATES.has(heartbeat.state) ? heartbeat.state : "thinking";
  const dir = resolveTelemetryDir(repoRoot, storageDir);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "heartbeats.json");

  let map = {};
  if (existsSync(file)) {
    try {
      map = JSON.parse(readFileSync(file, "utf8")) || {};
    } catch {
      map = {};
    }
  }

  const entry = {
    agent,
    state,
    taskId: heartbeat.taskId ? String(heartbeat.taskId).slice(0, 32) : null,
    summary: heartbeat.summary ? String(heartbeat.summary).slice(0, 140) : null,
    file: heartbeat.file ? String(heartbeat.file).slice(0, 160) : null,
    model: heartbeat.model ? String(heartbeat.model).slice(0, 80) : map[agent]?.model ?? null,
    updatedAt: heartbeat.updatedAt ? new Date(heartbeat.updatedAt).toISOString() : new Date().toISOString(),
  };

  map[agent] = entry;
  writeFileSync(file, JSON.stringify(map, null, 2), "utf8");
  return entry;
}

export function readHeartbeats({ repoRoot = process.cwd(), storageDir = null } = {}) {
  const file = join(resolveTelemetryDir(repoRoot, storageDir), "heartbeats.json");
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) || {};
  } catch {
    return {};
  }
}

export function readAgentSamples(dir, agent) {
  const file = join(dir, `${agent}.jsonl`);
  if (!existsSync(file)) return [];
  try {
    const lines = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
    const seen = new Set();
    const out = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (!obj || typeof obj !== "object" || !obj.ts) continue;
        if (obj.id) {
          if (seen.has(obj.id)) continue;
          seen.add(obj.id);
        }
        out.push(obj);
      } catch {
        // Ignore half-written trailing line
      }
    }
    return out.sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());
  } catch {
    return [];
  }
}

/**
 * Computes rolling tok/s, tok/min (1m & 5m), 30-min sparkline buckets, totals,
 * and live heartbeat presence across all registered agents.
 */
export function buildTelemetrySnapshot({
  repoRoot = process.cwd(),
  storageDir = null,
  agentNames = [],
  nowMs = Date.now(),
  extraSamplesByAgent = {},
  gitByAgent = {},
} = {}) {
  const dir = resolveTelemetryDir(repoRoot, storageDir);
  const heartbeats = readHeartbeats({ repoRoot, storageDir });

  // Discover any extra agents with jsonl files on disk
  const names = new Set(agentNames);
  if (existsSync(dir)) {
    try {
      for (const f of readdirSync(dir)) {
        if (f.endsWith(".jsonl")) names.add(f.slice(0, -6));
      }
    } catch {}
  }

  const agents = {};
  let teamInstantTps = 0;
  let teamTokPerMin1m = 0;
  let teamTokPerMin5m = 0;
  let teamOutPerMin5m = 0;
  let teamTotalTokens = 0;
  let teamInputTokens = 0;
  let teamOutputTokens = 0;
  let teamCachedTokens = 0;
  let activeCount = 0;

  const oneMinAgo = nowMs - 60_000;
  const fiveMinAgo = nowMs - 5 * 60_000;
  const thirtyMinAgo = nowMs - 30 * 60_000;

  for (const name of names) {
    const persisted = readAgentSamples(dir, name);
    const extra = Array.isArray(extraSamplesByAgent[name]) ? extraSamplesByAgent[name] : [];

    // Deduplicate combined samples by id
    const seen = new Set();
    const samples = [];
    for (const s of [...persisted, ...extra]) {
      if (!s || !s.ts) continue;
      if (s.id) {
        if (seen.has(s.id)) continue;
        seen.add(s.id);
      }
      samples.push(s);
    }
    samples.sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());

    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let totalTokens = 0;
    let totalDurationMs = 0;
    let last1mTokens = 0;
    let last1mOutput = 0;
    let last5mTokens = 0;
    let last5mOutput = 0;
    let recentDurationMs = 0;
    let recentOutput = 0;
    const sources = new Set();
    let model = null;
    const sparkline30m = new Array(30).fill(0);

    for (const s of samples) {
      const t = new Date(s.ts).getTime();
      if (!Number.isFinite(t)) continue;
      const inp = safeInt(s.inputTokens);
      const out = safeInt(s.outputTokens);
      const cached = safeInt(s.cachedTokens);
      const tot = safeInt(s.totalTokens) || inp + out;
      const dur = safeInt(s.durationMs);

      inputTokens += inp;
      outputTokens += out;
      cachedTokens += cached;
      totalTokens += tot;
      totalDurationMs += dur;
      if (s.source) sources.add(s.source);
      if (s.model) model = s.model;

      if (t >= oneMinAgo && t <= nowMs + 5000) {
        last1mTokens += tot;
        last1mOutput += out;
        recentOutput += out;
        recentDurationMs += dur;
      }
      if (t >= fiveMinAgo && t <= nowMs + 5000) {
        last5mTokens += tot;
        last5mOutput += out;
      }
      if (t >= thirtyMinAgo && t <= nowMs + 5000) {
        const idx = Math.min(29, Math.max(0, Math.floor((t - thirtyMinAgo) / 60_000)));
        sparkline30m[idx] += tot;
      }
    }

    const latestSample = samples.at(-1) || null;
    const avgTokPerSec =
      totalDurationMs > 0 && outputTokens > 0
        ? Number((outputTokens / (totalDurationMs / 1000)).toFixed(1))
        : latestSample?.tokensPerSec || 0;

    const liveTokPerSec =
      recentDurationMs > 0 && recentOutput > 0
        ? Number((recentOutput / (recentDurationMs / 1000)).toFixed(1))
        : latestSample && nowMs - new Date(latestSample.ts).getTime() <= 120_000
          ? latestSample.tokensPerSec || 0
          : 0;

    const tokPerMin1m = last1mTokens;
    const tokPerMin5m = Math.round(last5mTokens / 5);
    const outPerMin5m = Math.round(last5mOutput / 5);

    const hb = heartbeats[name] || null;
    const hbAgeMs = hb?.updatedAt ? Math.max(0, nowMs - new Date(hb.updatedAt).getTime()) : Infinity;
    const hbFresh = Boolean(hb && hbAgeMs <= HEARTBEAT_TTL_MS && hb.state !== "idle");
    const sampleFresh = Boolean(latestSample && nowMs - new Date(latestSample.ts).getTime() <= HEARTBEAT_TTL_MS);
    const gitDirty = (gitByAgent[name]?.dirtyCount || 0) > 0;

    const presenceState = hbFresh
      ? hb.state
      : sampleFresh
        ? "thinking"
        : gitDirty
          ? "editing"
          : "idle";
    const isActive = presenceState !== "idle" && presenceState !== "waiting";
    if (isActive) activeCount += 1;

    agents[name] = {
      agent: name,
      hasTokenData: samples.length > 0,
      model: hb?.model || model || null,
      sources: [...sources],
      liveTokPerSec,
      lastBurstTokPerSec: latestSample?.tokensPerSec || avgTokPerSec || 0,
      avgTokPerSec,
      tokPerMin1m,
      outputPerMin1m: last1mOutput,
      tokPerMin5m,
      outputPerMin5m: outPerMin5m,
      sparkline30m,
      totals: {
        inputTokens,
        outputTokens,
        cachedTokens,
        totalTokens,
        turns: samples.length,
        totalDurationMs,
      },
      lastSampleAt: latestSample?.ts || null,
      presence: {
        state: presenceState,
        active: isActive,
        taskId: hb?.taskId || latestSample?.taskId || null,
        summary: hb?.summary || (gitDirty ? `${gitByAgent[name].dirtyCount} modified file(s) in worktree` : null),
        file: hb?.file || null,
        updatedAt: hb?.updatedAt || latestSample?.ts || null,
        ageMs: Number.isFinite(hbAgeMs) ? hbAgeMs : null,
      },
    };

    teamInstantTps += liveTokPerSec;
    teamTokPerMin1m += tokPerMin1m;
    teamTokPerMin5m += tokPerMin5m;
    teamOutPerMin5m += outPerMin5m;
    teamTotalTokens += totalTokens;
    teamInputTokens += inputTokens;
    teamOutputTokens += outputTokens;
    teamCachedTokens += cachedTokens;
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    team: {
      activeAgents: activeCount,
      totalAgents: names.size,
      liveTokPerSec: Number(teamInstantTps.toFixed(1)),
      tokPerMin1m: teamTokPerMin1m,
      tokPerMin5m: teamTokPerMin5m,
      outputPerMin5m: teamOutPerMin5m,
      totalTokens: teamTotalTokens,
      inputTokens: teamInputTokens,
      outputTokens: teamOutputTokens,
      cachedTokens: teamCachedTokens,
    },
    agents,
  };
}
