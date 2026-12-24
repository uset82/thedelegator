/**
 * Model usage, counted honestly.
 *
 * Connectors report token counters in different shapes: per call or per turn
 * (deltas), or a running total per session (cumulative). Summing them as if
 * they were all deltas double counts — a running total of 100 → 130 → 160 is
 * 60 new tokens, not 390. This module turns samples into an attributable
 * amount and says how much of it is known:
 *
 *   - cumulative counters are differenced per stream (a session / thread),
 *     against a base taken when the task attached;
 *   - a repeated sample adds nothing; a new stream starts from its own zero;
 *     a counter that goes down starts a new segment instead of going negative;
 *   - history from before the task attached is not the task's: without a way
 *     to know the base, the result is marked `partial`, not guessed;
 *   - a rate needs two comparable samples of the same turn, and says over
 *     which interval it was measured. It is an interval average, never the
 *     model's instantaneous speed, and never includes waiting for a review;
 *   - "no data" is not zero.
 *
 * Stored samples hold ids, timestamps, scope, source and counters. Never
 * prompts, replies, keys or traces: anything else a connector passes is dropped.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const METRICS = Object.freeze(["inputTokens", "outputTokens", "cachedInputTokens", "reasoningOutputTokens"]);
export const SCOPES = Object.freeze(["call", "turn", "session"]);
export const KINDS = Object.freeze(["delta", "cumulative"]);
/** How a connector reports usage, declared up front so the board can say so before any sample arrives. */
export const REPORTING = Object.freeze({ LIVE: "live", FINAL: "final", NONE: "none" });

const MIN_RATE_INTERVAL_MS = 1000;
const MAX_RATE_INTERVAL_MS = 5 * 60_000;
const NAME_RE = /^[a-z0-9_-]{1,40}$/;

const count = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
};
const ident = (v, max = 120) => (v == null || v === "" ? null : String(v).slice(0, max));
const timeOf = (iso) => {
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : NaN;
};

/** Keep only what a usage sample may hold. Throws on a sample that cannot be attributed. */
export function cleanSample(sample = {}) {
  const agent = String(sample.agent || "").trim().toLowerCase();
  if (!NAME_RE.test(agent)) throw new Error("A usage sample needs an agent name.");
  const scope = SCOPES.includes(sample.scope) ? sample.scope : null;
  const kind = KINDS.includes(sample.kind) ? sample.kind : null;
  if (!scope || !kind) throw new Error("A usage sample must declare its scope (call | turn | session) and kind (delta | cumulative).");
  const ts = new Date(sample.ts ?? Date.now());
  if (!Number.isFinite(ts.getTime())) throw new Error("A usage sample needs a valid timestamp.");

  const out = {
    sampleId: ident(sample.sampleId),
    agent,
    connector: ident(sample.connector, 60),
    source: ident(sample.source, 40),
    model: ident(sample.model, 80),
    streamId: ident(sample.streamId),
    turnId: ident(sample.turnId),
    assignmentId: ident(sample.assignmentId),
    taskId: ident(sample.taskId, 32),
    ts: ts.toISOString(),
    scope,
    kind,
    final: Boolean(sample.final),
    newStream: Boolean(sample.newStream),
    ...(sample.historical === true ? { historical: true } : {}),
  };
  for (const m of METRICS) {
    const v = count(sample[m]);
    if (v !== null) out[m] = v;
  }
  if (sample.previous && typeof sample.previous === "object") {
    const prev = {};
    for (const m of METRICS) {
      const v = count(sample.previous[m]);
      if (v !== null) prev[m] = v;
    }
    if (Object.keys(prev).length) out.previous = prev;
  }
  if (kind === "cumulative" && !out.streamId) throw new Error("A cumulative sample needs the stream (session / thread) it counts.");
  return out;
}

export function usageDir({ repoRoot = process.cwd(), storageDir = null } = {}) {
  return join(storageDir ? dirname(storageDir) : join(repoRoot, ".delegator"), "usage");
}

export function recordUsageSample({ repoRoot, storageDir = null, dir = null, sample } = {}) {
  const clean = cleanSample(sample);
  const folder = dir || usageDir({ repoRoot, storageDir });
  mkdirSync(folder, { recursive: true });
  appendFileSync(join(folder, `${clean.agent}.jsonl`), `${JSON.stringify(clean)}\n`, "utf8");
  return clean;
}

export function readUsageSamples({ repoRoot, storageDir = null, dir = null, agent } = {}) {
  const folder = dir || usageDir({ repoRoot, storageDir });
  const name = String(agent || "").trim().toLowerCase();
  if (!NAME_RE.test(name)) return [];
  const file = join(folder, `${name}.jsonl`);
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(cleanSample(JSON.parse(line)));
    } catch {
      // a half-written last line, or a sample that cannot be attributed
    }
  }
  return out;
}

const emptyTotals = () => Object.fromEntries(METRICS.map((m) => [m, 0]));

/**
 * How much usage these samples add, after removing double counting.
 *
 * @param {Object[]} samples
 * @param {Object} [filter] - keep samples matching `turnId`, `assignmentId` or `streamId`
 * @param {Object} [bases]  - known counter values per streamId when the task attached
 * @returns {{ totals: Object|null, coverage: "complete"|"partial"|"none", samples: number,
 *             firstAt: string|null, lastAt: string|null, final: boolean, streams: number, resets: number }}
 */
export function attributeUsage(samples = [], { turnId = null, assignmentId = null, streamId = null, bases = {} } = {}) {
  const picked = samples
    .filter((s) => (!turnId || s.turnId === turnId) && (!assignmentId || s.assignmentId === assignmentId) && (!streamId || s.streamId === streamId))
    .filter((s) => Number.isFinite(timeOf(s.ts)))
    .sort((a, b) => timeOf(a.ts) - timeOf(b.ts));

  if (!picked.length) {
    return { totals: null, coverage: "none", samples: 0, firstAt: null, lastAt: null, final: false, streams: 0, resets: 0 };
  }

  const totals = emptyTotals();
  const lastByStream = new Map();
  const seenIds = new Set();
  let coverage = "complete";
  let resets = 0;
  let counted = 0;

  for (const s of picked) {
    if (s.sampleId) {
      if (seenIds.has(s.sampleId)) continue; // the same sample, delivered again
      seenIds.add(s.sampleId);
    }
    counted++;

    if (s.kind === "delta") {
      for (const m of METRICS) totals[m] += s[m] || 0;
      continue;
    }

    const prev = lastByStream.get(s.streamId);
    if (!prev) {
      // First time this stream is seen for this task: what was it before?
      const base = bases[s.streamId] || s.previous || (s.newStream ? emptyTotals() : null);
      if (base) {
        for (const m of METRICS) {
          const now = s[m] ?? 0;
          const before = base[m] ?? 0;
          totals[m] += now >= before ? now - before : now;
        }
      } else {
        coverage = "partial"; // we only know what happened after this sample
      }
    } else {
      let wentDown = false;
      for (const m of METRICS) if ((s[m] ?? 0) < (prev[m] ?? 0)) wentDown = true;
      if (wentDown) resets++;
      for (const m of METRICS) {
        const now = s[m] ?? 0;
        const before = prev[m] ?? 0;
        // Equal: a repeat, adds nothing. Lower: the counter restarted; what it shows now is new.
        totals[m] += wentDown ? now : Math.max(0, now - before);
      }
    }
    lastByStream.set(s.streamId, s);
  }

  return {
    totals,
    coverage,
    samples: counted,
    firstAt: picked[0].ts,
    lastAt: picked.at(-1).ts,
    final: picked.some((s) => s.final),
    streams: new Set(picked.map((s) => s.streamId).filter(Boolean)).size,
    resets,
  };
}

/**
 * Output rate between the last two comparable samples of one turn.
 * Comparable: same turn and stream, both cumulative, at least `minIntervalMs`
 * apart and at most `maxIntervalMs`. Samples from different turns are never
 * paired, so time spent waiting for a review cannot dilute or inflate a rate.
 *
 * @returns {{ perMinute: number, windowMs: number, from: string, to: string, metric: string } | null}
 */
export function intervalRate(samples = [], { turnId, metric = "outputTokens", minIntervalMs = MIN_RATE_INTERVAL_MS, maxIntervalMs = MAX_RATE_INTERVAL_MS } = {}) {
  if (!turnId) return null;
  const series = samples
    .filter((s) => s.turnId === turnId && s.kind === "cumulative" && Number.isFinite(s[metric]))
    .sort((a, b) => timeOf(a.ts) - timeOf(b.ts));
  if (series.length < 2) return null;

  const last = series.at(-1);
  for (let i = series.length - 2; i >= 0; i--) {
    const earlier = series[i];
    if (earlier.streamId !== last.streamId) continue;
    const windowMs = timeOf(last.ts) - timeOf(earlier.ts);
    if (windowMs < minIntervalMs) continue; // too close: bursts look like thousands of tokens per second
    if (windowMs > maxIntervalMs) return null; // too far apart to say anything current
    const delta = last[metric] - earlier[metric];
    if (delta < 0) return null; // a reset in between
    return { perMinute: Math.round((delta / windowMs) * 60_000), windowMs, from: earlier.ts, to: last.ts, metric };
  }
  return null;
}

const fmt = (n) => Number(n || 0).toLocaleString("en-US");
const seconds = (ms) => {
  const s = Math.round(ms / 1000);
  return s < 120 ? `${s} s` : `${Math.round(s / 60)} min`;
};

/**
 * What the board should say about one task's usage, in one line plus detail.
 * The wording follows the contract: say what is known, where it came from and
 * when — and say "no data" instead of drawing a zero.
 */
export function describeUsage({ reporting = REPORTING.NONE, attribution = null, rate = null, connector = null, running = false } = {}) {
  const a = attribution || { coverage: "none", totals: null };
  const source = connector ? ` · ${connector}` : "";

  if (a.coverage === "none" || !a.totals) {
    if (reporting === REPORTING.FINAL && running) return { status: "final_only", label: "This IDE reports at the end", detail: null };
    if (reporting === REPORTING.FINAL) return { status: "none", label: "No data yet", detail: "This IDE reports usage when the turn ends." };
    return { status: "none", label: "No data", detail: reporting === REPORTING.NONE ? "No usage from this IDE can be tied to this task." : null };
  }

  const parts = [`${fmt(a.totals.outputTokens)} output`, `${fmt(a.totals.inputTokens)} input`];
  if (a.totals.cachedInputTokens) parts.push(`${fmt(a.totals.cachedInputTokens)} cached`);
  const label = `${parts.join(" · ")} tokens${source}`;
  const detail = [];
  if (a.coverage === "partial") detail.push("Partial since connection");
  if (rate) detail.push(`${fmt(rate.perMinute)} output tokens/min over the last ${seconds(rate.windowMs)}`);
  if (a.lastAt) detail.push(`updated ${a.lastAt}`);
  if (reporting === REPORTING.FINAL && running) detail.push("this IDE reports at the end; numbers may change");
  return { status: a.coverage === "partial" ? "partial" : "known", label, detail: detail.join(" · ") || null };
}
