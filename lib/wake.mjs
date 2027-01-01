/**
 * SkyWake 2.0 waking rules (`lib/wake.mjs`).
 *
 * The agreement is docs/skywake.md. In short:
 *   - SkyWake first, for every IDE: `skywakeFly(ctx, { agent, ide, mode: "wake", text })`.
 *   - Pure code only as the reserve: when SkyWake says window_closed, screen_locked
 *     or not_allowed, or when the wake mode is pure-code. OpenCode's own local
 *     server may take the message directly because it reaches the visible window.
 *     No hidden `--resume` copy is started while the IDE's window is open.
 *   - Codex takes the same path as all other IDEs (SkyWake first); its own
 *     `codex-app-server` connection stays only as the reserve when its window
 *     is closed (`windowOpen === false`) and start permission was granted.
 *   - The lock holds only while one try runs and is always released.
 *   - Awake is honest: only seenAt for the duty, a receipt for it, or an answer
 *     after sentAt makes a sent wake `verified_awake`. A sign of life is not enough.
 *
 * Wake telemetry lives in `.delegator/supervision/wakes/<agent>.json`; the
 * schedule (tries, consecutive failures, warning, nextTryAt) lives in
 * `.delegator/supervision/wake-meta/<agent>.json`, so a hub restart continues
 * where it stopped.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { MessageBus } from "./bus.mjs";
import { CODEX_CONNECTOR, createCodexAppServerConnector } from "./connectors/codex-app-server.mjs";
import { resolveIdeSession, wakeViaPureCode } from "./connectors/ide-wake.mjs";
import { checkStartPermission, checkWakePermission, readConsent, readWakeMode } from "./consent.mjs";
import { createEngineEnvelope, dispatchEngineEnvelope } from "./device-engine.mjs";
import { resolveIde } from "./hooks/install.mjs";
import { situation, stepsFor } from "./obligations.mjs";
import { presenceOf, seenAt } from "./presence.mjs";
import { readReceipts, receiptsDir, recordWakeEvent, wakeSummaries } from "./receipts.mjs";
import {
  REASONS,
  buildSafeWakeText,
  skywakeFlights,
  skywakeFly,
  skywakeStatus,
  stopFlight,
} from "./skywake/engine.mjs";
import { targetFor } from "./skywake/targets.mjs";
import { ensureGitExcluded, fileKey, keepOutOfGit, readJson, stateDir, writeJson } from "./store.mjs";
import { displayName, ideOf } from "./team.mjs";

export { REASONS };

/** Retry delays after the 1st, 2nd, 3rd, 4th and 5th+ try (1, 2, 5, 10 then every 15 minutes). */
export const WAKE_SCHEDULE_MS = Object.freeze([60_000, 120_000, 300_000, 600_000, 900_000]);
/** Screen locked is not a failed try; try again after five minutes. */
export const SCREEN_LOCKED_RETRY_MS = 5 * 60_000;
/** An IDE that is out with no reset day is checked once every six hours. */
export const OUT_RETRY_MS = 6 * 60 * 60_000;
/** How long to wait before looking again when a reason doesn't count as a failure. */
export const DEFERRED_RETRY_MS = Object.freeze({
  screen_locked: SCREEN_LOCKED_RETRY_MS,
  user_active: 60_000,
  busy: 2 * 60_000,
  draft_waiting: 2 * 60_000,
  out: OUT_RETRY_MS,
});
/** Fallback wording for `out` until the core's REASONS table includes it. */
const OUT_REASON = Object.freeze({
  say: "It has reached its limit",
  help: "Top up its account or wait until the limit resets.",
  counts: false,
});
/** Other non-counting reasons (asks, denied, forbidden, stopped) wait two minutes. */
const deferredRetryMs = (reason) => DEFERRED_RETRY_MS[reason] ?? 2 * 60_000;
/** A verified-awake IDE that is silent again for this long is woken again while the task is open. */
export const SILENT_AFTER_AWAKE_MS = 10 * 60_000;
/** An IDE with a running tool is not stuck before this long (hooks speak only at tool edges). */
export const TOOL_RUNNING_STUCK_MS = 15 * 60_000;
/** After this long without a sign of life, a window that looks busy may only look so: evenBusy. */
export const EVEN_BUSY_MS = 15 * 60_000;
/** Consecutive failed tries before one warning to the user is written for a task. */
export const FAILED_TRIES_BEFORE_WARNING = 3;
/** A non-counting reason that holds one task this long is told to the user once. */
export const BLOCKED_REASON_WARN_MS = 30 * 60_000;
/** An IDE asking the user a question in its window notifies the user sooner (5 minutes). */
export const ASKS_REASON_WARN_MS = 5 * 60_000;
/** The kinds of work the Pulse Watchdog wakes an IDE for (kept in step with supervisor.mjs). */
const WAKE_DUTY_KINDS = Object.freeze(new Set(["work", "start", "answer", "review", "fix", "answered", "guide", "phase"]));

const clean = (v) => String(v ?? "").trim().toLowerCase();
const time = (iso) => {
  const t = Date.parse(iso ?? "");
  return Number.isFinite(t) ? t : 0;
};
const wakesDir = (ctx) => join(stateDir(ctx), "supervision", "wakes");
const wakeMetaFile = (ctx, agent) => join(stateDir(ctx), "supervision", "wake-meta", `${fileKey(clean(agent))}.json`);

// Reading every wake file (and every receipt file) for each member on each page
// refresh adds up. Keep the parsed answer while the folder is exactly as it was:
// any new or rewritten file changes the stamp, so a fresh wake is seen at once.
const folderKept = new Map();
function folderStamp(dir) {
  try {
    return readdirSync(dir)
      .sort()
      .map((name) => {
        try {
          const s = statSync(join(dir, name));
          return `${name}:${s.size}:${s.mtimeMs}`;
        } catch {
          return name;
        }
      })
      .join("|");
  } catch {
    return "-";
  }
}
function keptFor(dir, load, ms = 60_000) {
  const stamp = folderStamp(dir);
  const now = Date.now();
  const kept = folderKept.get(dir);
  if (kept && kept.stamp === stamp && now >= kept.at && now - kept.at < ms) return kept.value;
  const value = load();
  folderKept.set(dir, { stamp, at: now, value });
  if (folderKept.size > 16) folderKept.delete(folderKept.keys().next().value);
  return value;
}
function summariesOf(ctx, agent = null) {
  const all = keptFor(wakesDir(ctx), () => wakeSummaries(ctx));
  if (!agent) return all;
  const who = clean(agent);
  return { [who]: all[who] };
}

function memberIde(manifest, agent) {
  const cfg = manifest?.agents?.[agent] ?? {};
  // A member without `ide` in the team file still works when SkyWake has a
  // target for its name (vsc -> vscode, grok -> cursor).
  return resolveIde(agent, cfg) ?? ideOf(agent, cfg) ?? targetFor({ agent, ide: null })?.id ?? null;
}

/** Every IDE known to the team can be woken by SkyWake 2.0. */
export function isWakeableMember(ctx, agent) {
  const manifest = ctx?.manifest ?? {};
  return Boolean(memberIde(manifest, clean(agent)));
}

export function systemIdOf(platform = process.platform) {
  return platform === "win32" ? "windows" : platform === "darwin" ? "mac" : "linux";
}
export function systemLabelOf(platform = process.platform) {
  return platform === "win32" ? "Windows" : platform === "darwin" ? "macOS" : "Linux";
}
function pcName() {
  try {
    return hostname() || "local";
  } catch {
    return "local";
  }
}

const CORE = { skywakeFly, skywakeStatus, skywakeFlights, stopFlight, REASONS, buildSafeWakeText };

/**
 * The engine option is the module namespace of lib/skywake/engine.mjs, or a
 * pretend object with the same names, for the tests.
 */
export function wakeEngine(engine = null) {
  const e = engine ?? CORE;
  if (!e || typeof e.skywakeFly !== "function") {
    throw new Error("SkyWake engine must offer skywakeFly, skywakeStatus, skywakeFlights, stopFlight, REASONS and buildSafeWakeText.");
  }
  return e;
}

/** What the page shows: skywakeStatus({ fresh, wait }) (+ hubIsOld added by the page). */
export async function skywakeEngineStatus({ fresh = false, wait, engine = null } = {}) {
  return (engine ?? CORE).skywakeStatus({ fresh, wait });
}
export const cachedSkywakeEngineStatus = (opts = {}) => skywakeEngineStatus(opts);

/** Who is flying now, and the last flight of each IDE. */
export function wakeFlights(ctx, { engine = null } = {}) {
  try {
    const flights = (engine ?? CORE).skywakeFlights(ctx);
    return {
      now: Array.isArray(flights?.now) ? flights.now : [],
      last: flights?.last && typeof flights.last === "object" ? flights.last : {},
    };
  } catch {
    return { now: [], last: {} };
  }
}
export function stopSkywakeFlight(ctx, { flight = null, all = false, by = "human", engine = null } = {}) {
  try {
    const stopped = (engine ?? CORE).stopFlight(ctx, { flight, all, by });
    return { stopped: Number(stopped?.stopped ?? 0) };
  } catch {
    return { stopped: 0 };
  }
}

// ── reasons in plain words (written once, in the core) ───────────────────────

export function normalizeWakeReason(reason, reasons = REASONS) {
  const raw = String(reason ?? "").trim().toLowerCase();
  if (!raw) return "failed";
  if (raw === "out" || Object.prototype.hasOwnProperty.call(reasons ?? {}, raw) || Object.prototype.hasOwnProperty.call(REASONS, raw)) return raw;
  return "failed";
}
export function reasonSay(reason, reasons = REASONS) {
  if (!reason) return null;
  return reasons?.[reason]?.say ?? REASONS[reason]?.say ?? (reason === "out" ? OUT_REASON.say : REASONS.failed.say);
}
export function reasonCounts(reason, reasons = REASONS) {
  if (!reason) return true;
  const entry = reasons?.[reason] ?? REASONS[reason] ?? (reason === "out" ? OUT_REASON : null);
  return entry ? entry.counts !== false : true;
}
export function reasonHelp(reason, reasons = REASONS) {
  if (!reason) return REASONS.failed.help;
  return reasons?.[reason]?.help ?? REASONS[reason]?.help ?? (reason === "out" ? OUT_REASON.help : REASONS.failed.help);
}

function cleanUntil(value) {
  if (value === null || value === undefined || value === "") return null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** The delay before the next try after `tries` tries have been made. */
export function wakeRetryDelayMs(tries) {
  const n = Math.max(0, Math.trunc(Number(tries) || 0));
  return WAKE_SCHEDULE_MS[Math.min(Math.max(0, n - 1), WAKE_SCHEDULE_MS.length - 1)];
}

/**
 * delegator_next showed this IDE its step. If that is the duty a sent wake is
 * waiting for, it has read the task: readAt >= sentAt verifies the wake.
 * Seeing the task only once before the wake (seenAt) is not proof again.
 */
export function noteWakeRead(ctx, agent, step, { now = Date.now() } = {}) {
  try {
    if (!ctx?.repoRoot || !agent || !step) return null;
    const rec = readWakeRecord(ctx, agent);
    if (!rec || rec.state !== "sent" || !rec.dutyKey) return null;
    const ids = [step.id, ...(Array.isArray(step.ids) ? step.ids : [])].filter(Boolean);
    if (!ids.includes(rec.dutyKey)) return null;
    return writeWakeRecord(ctx, agent, { readAt: new Date(now).toISOString() });
  } catch {
    return null;
  }
}

/** Kept for the page/UI while old receipts (opensky, skywake-win32) stay readable. */
export function lastWakeTierOf(rec) {
  if (!rec || (!rec.tier && !rec.connector)) return null;
  const raw = String(rec.tier || rec.connector || "").trim().toLowerCase();
  if (rec.dryRun || rec.dryRunOnly || raw === "dry-run" || rec.reason === "missing_privilege") return "dry-run";
  if (raw === "opensky" || raw === "skywake-win32") return raw === "opensky" ? "opensky" : "skywake";
  if (raw === "skywake") return "skywake";
  if (raw === "pure-code" || raw.startsWith("opencode-") || raw.endsWith("-cli") || raw.endsWith("-cjs") || raw === CODEX_CONNECTOR) return "pure-code";
  return raw || null;
}

export function readWakeRecord(ctx, agent) {
  if (!agent) return null;
  const who = clean(agent);
  const summary = summariesOf(ctx, who)?.[who] ?? null;
  const meta = readJson(wakeMetaFile(ctx, who), null) ?? {};
  if (!summary && !Object.keys(meta).length) return null;
  const reason = meta.reason ?? summary?.reason ?? null;
  const tries = Number.isFinite(Number(meta.tries))
    ? Number(meta.tries)
    : Number.isFinite(Number(meta.attempts))
      ? Number(meta.attempts)
      : Number(summary?.attempts ?? 0);
  return {
    ...(summary ?? {}),
    ...meta,
    agent: who,
    state: summary?.state ?? meta.state ?? null,
    tier: summary?.tier ?? meta.tier ?? null,
    connector: meta.connector ?? summary?.tier ?? null,
    ide: meta.ide ?? summary?.ide ?? null,
    pc: meta.pc ?? summary?.pc ?? null,
    system: meta.system ?? summary?.system ?? null,
    way: meta.way ?? summary?.way ?? null,
    reason,
    reasonSay: reason ? reasonSay(reason) : null,
    nextTryAt: meta.nextTryAt ?? summary?.nextTryAt ?? null,
    until: meta.until !== undefined ? cleanUntil(meta.until) : cleanUntil(summary?.until),
    sentAt: meta.sentAt ?? summary?.lastWakeAt ?? summary?.at ?? null,
    verifiedAwakeAt: meta.verifiedAwakeAt ?? summary?.verifiedAt ?? null,
    at: summary?.at ?? meta.sentAt ?? null,
    pointerFlown: meta.pointerFlown !== undefined ? Boolean(meta.pointerFlown) : Boolean(summary?.pointerFlown),
    attempts: tries,
    tries,
    failedTries: Number(meta.failedTries ?? 0),
    warnedAt: meta.warnedAt ?? null,
    detail: meta.detail ?? summary?.detail ?? null,
  };
}

/** Old receipts say opensky or skywake-win32; a new record names the hand that is here now. */
const OLD_HANDS = new Set(["opensky", "skywake-win32"]);
const handsName = (v) => {
  const raw = String(v ?? "").trim();
  return OLD_HANDS.has(raw.toLowerCase()) ? "skywake" : raw;
};

/** Write the wake record (meta for the schedule, event for the ledger). */
export function writeWakeRecord(ctx, agent, patch = {}) {
  const who = clean(agent);
  const prevMeta = readJson(wakeMetaFile(ctx, who), null) ?? {};
  const state = patch.state && ["sent", "verified_awake", "deferred", "failed"].includes(patch.state) ? patch.state : null;
  const pointerFlown =
    patch.pointerFlown !== undefined
      ? Boolean(patch.pointerFlown)
      : state === "sent" || state === "failed" || state === "deferred"
        ? false
        : Boolean(prevMeta.pointerFlown);
  // A block that ended is no longer a block: clear its clock unless the caller
  // is writing the new deferred state itself.
  const ended = state && state !== "deferred" && patch.blockedSince === undefined ? { blockedSince: null, blockedWarnedAt: null } : {};
  const clearedOut =
    state && (state === "sent" || state === "verified_awake" || (patch.reason !== undefined && patch.reason !== "out"))
      ? {
          ...(patch.until === undefined ? { until: null } : {}),
          ...(patch.outNotifiedAt === undefined ? { outNotifiedAt: null, outNotifiedKey: null } : {}),
        }
      : {};
  const nextMeta = { ...prevMeta, ...patch, ...ended, ...clearedOut, agent: who, pointerFlown };
  // Opensky is gone. A new record always carries a current hand and mode, even
  // when the patch has none and an old record for this member says opensky.
  // Old events already in the ledger are not touched.
  nextMeta.tier = handsName(nextMeta.tier ?? nextMeta.connector) || "skywake";
  if (nextMeta.connector !== undefined && nextMeta.connector !== null) nextMeta.connector = handsName(nextMeta.connector) || nextMeta.tier;
  if (String(nextMeta.mode ?? "").toLowerCase() === "drive") nextMeta.mode = nextMeta.tier === "pure-code" ? "pure-code" : "skywake";
  writeJson(wakeMetaFile(ctx, who), nextMeta);

  if (state) {
    const eventNow =
      state === "verified_awake" && patch.verifiedAwakeAt
        ? Date.parse(patch.verifiedAwakeAt)
        : patch.sentAt
          ? Date.parse(patch.sentAt)
          : Date.now();
    try {
      recordWakeEvent(ctx, {
        agent: who,
        taskId: nextMeta.taskId ?? null,
        assignmentId: nextMeta.assignmentId ?? null,
        tier: nextMeta.tier || "skywake",
        mode: nextMeta.mode ?? null,
        state,
        detail: nextMeta.detail || nextMeta.reason || "",
        pointerFlown: nextMeta.pointerFlown,
        ide: nextMeta.ide ?? null,
        pc: nextMeta.pc ?? null,
        system: nextMeta.system ?? null,
        way: nextMeta.way ?? null,
        reason: nextMeta.reason ?? null,
        nextTryAt: nextMeta.nextTryAt ?? null,
        now: Number.isFinite(eventNow) ? eventNow : Date.now(),
      });
    } catch {}
  }
  keepOutOfGit(stateDir(ctx));
  if (ctx?.repoRoot) ensureGitExcluded(ctx.repoRoot);
  return readWakeRecord(ctx, who);
}

// ── honest awake: only seeing, a receipt or an answer after sentAt ───────────

function busMessagesOf(ctx) {
  try {
    const dir = ctx.storageDir ?? join(ctx.repoRoot, ".delegator", "messages");
    return new MessageBus({ storageDir: dir, persist: true, watch: false }).messages;
  } catch {
    return [];
  }
}

/** Did `who` see that duty, send a receipt for it, or answer it after sentMs? */
export function wakeEvidence(ctx, who, rec, { sentMs, receipts = null, messages = null } = {}) {
  const agent = clean(who);
  if (!rec || !sentMs) return null;
  const ids = [rec.dutyKey, rec.shownId, rec.messageId, rec.assignmentId].filter(Boolean);
  for (const id of ids) {
    const at = seenAt(ctx, id, agent);
    if (at && time(at) >= sentMs) return { kind: "seen", at, detail: `It saw ${rec.taskId || rec.dutyKey}` };
  }
  // delegator_next showing the woken duty is reading it, even when the task
  // was first seen before the wake (seenAt keeps only the first time).
  if (rec.readAt && time(rec.readAt) >= sentMs) {
    return { kind: "read", at: rec.readAt, detail: `It read ${rec.taskId || rec.dutyKey}` };
  }
  const allReceipts = receipts ?? readReceipts({ repoRoot: ctx.repoRoot, storageDir: ctx.storageDir ?? null });
  for (const ev of allReceipts) {
    if (String(ev?.by ?? "").toLowerCase() !== agent || time(ev.at) < sentMs) continue;
    if (rec.assignmentId && ev.assignmentId === rec.assignmentId) return { kind: "receipt", at: ev.at, detail: `It confirmed ${ev.kind} for ${rec.taskId || rec.assignmentId}` };
    if (!rec.assignmentId && ids.some((id) => ev.assignmentId === id)) return { kind: "receipt", at: ev.at, detail: `It confirmed ${ev.kind}` };
  }
  const taskId = String(rec.taskId ?? "").toUpperCase();
  const allMessages = messages ?? busMessagesOf(ctx);
  for (const m of allMessages) {
    if (String(m?.sender ?? "").toLowerCase() !== agent) continue;
    const at = time(m.timestamp);
    if (at < sentMs) continue;
    const meta = m.metadata ?? {};
    if (rec.assignmentId && meta.assignmentId === rec.assignmentId) return { kind: "answered", at: m.timestamp, detail: `It answered ${rec.taskId || rec.dutyKey}` };
    if (rec.assignmentId && meta.assignmentId && meta.assignmentId !== rec.assignmentId) continue;
    if (taskId && String(meta.taskId ?? "").toUpperCase() === taskId) return { kind: "answered", at: m.timestamp, detail: `It answered ${rec.taskId}` };
    const repliedTo = m.replyTo ?? meta.replyTo ?? null;
    if (repliedTo && [rec.messageId, rec.shownId, rec.dutyKey, rec.assignmentId].filter(Boolean).includes(repliedTo)) {
      return { kind: "answered", at: m.timestamp, detail: `It answered ${rec.taskId || rec.dutyKey}` };
    }
  }
  return null;
}

/**
 * Flip a `sent` wake to `verified_awake` only when that IDE, after sentAt, saw
 * that task (seenAt for the duty), sent a receipt for it or answered it. A
 * mere presence change or sign of life never verifies a wake.
 */
export function verifyPendingWakes(ctx = {}, { now = Date.now(), messages: givenMessages = null, receipts: givenReceipts = null } = {}) {
  if (!ctx?.repoRoot) return [];
  const summaries = summariesOf(ctx);
  const verified = [];
  // The hub already has its messages in memory; reuse them instead of reading
  // every message file again for a check that may find nothing to verify.
  let receipts = givenReceipts;
  let messages = givenMessages;
  const receiptsOnce = () => (receipts ??= keptFor(receiptsDir({ repoRoot: ctx.repoRoot, storageDir: ctx.storageDir ?? null }), () => readReceipts({ repoRoot: ctx.repoRoot, storageDir: ctx.storageDir ?? null })));
  for (const [who, sum] of Object.entries(summaries)) {
    if (!sum || sum.state !== "sent") continue;
    const rec = readWakeRecord(ctx, who);
    if (!rec || !rec.dutyKey) continue;
    const sentMs = time(rec.sentAt ?? rec.at);
    if (!sentMs) continue;
    receipts = receiptsOnce();
    messages ??= busMessagesOf(ctx);
    const evidence = wakeEvidence(ctx, who, rec, { sentMs, receipts, messages });
    if (!evidence) continue;
    const updatedNow = Math.max(now, sentMs + 1);
    const verifiedAt = new Date(updatedNow).toISOString();
    const updated = writeWakeRecord(ctx, who, {
      state: "verified_awake",
      verifiedAwakeAt: verifiedAt,
      reason: null,
      detail: `Verified awake: ${evidence.detail}`,
      nextTryAt: new Date(updatedNow + SILENT_AFTER_AWAKE_MS).toISOString(),
    });
    verified.push(updated);
  }
  return verified;
}

export function formatWakeSummary(rec) {
  if (!rec || !rec.state) return null;
  const via = lastWakeTierOf(rec) || rec.connector || rec.tier || "wake";
  if (rec.state === "verified_awake") return `Verified awake via ${via}`;
  if (rec.state === "sent") return `Sent via ${via} (awaiting reply)`;
  if (rec.state === "deferred") return `Deferred: ${rec.reasonSay || rec.reason || "try again soon"}`;
  if (rec.state === "failed") return `Wake failed: ${rec.reasonSay || rec.detail || rec.reason || via}`;
  return null;
}

/** Did you allow this one to be started or woken from here? */
export function canWake({ repoRoot, storageDir = null, manifest = {} }, agent) {
  const ctx = { repoRoot, storageDir, manifest };
  if (!isWakeableMember(ctx, agent)) return false;
  const consent = readConsent({ repoRoot, storageDir });
  return checkWakePermission({ consent, agent: clean(agent), project: repoRoot }).ok;
}

// ── waking ───────────────────────────────────────────────────────────────────

const running = new Set();

/**
 * Reserve connection for Codex when its window isn't open (`windowOpen === false`).
 * Returns null when the user has not granted start permission so the caller keeps
 * SkyWake's `window_closed` answer instead of complaining about Codex permission.
 */
async function wakeCodex(fullCtx, { consent, who, show, connect, text }) {
  const { repoRoot } = fullCtx;
  const allowed = checkStartPermission({ consent, agent: who, project: repoRoot, connector: CODEX_CONNECTOR });
  if (!allowed.ok) return null;

  const connector = connect({ cwd: repoRoot });
  let closed = false;
  const end = () => {
    if (closed) return;
    closed = true;
    Promise.resolve(connector.close?.()).catch(() => {});
  };
  try {
    const turn = await connector.startTurn({
      threadId: allowed.threadId,
      text: text || `[TheDelegator] The user asks you to read the team's messages. Call delegator_next with agent "${who}", do that step, and answer what waits for you.`,
      clientId: `wake-${Date.now()}`,
    });
    connector.on("turn_completed", (e) => {
      if (!turn.turnId || !e.turnId || e.turnId === turn.turnId) end();
    });
    connector.on("exit", end);
    return {
      ok: true,
      tier: "pure-code",
      connector: CODEX_CONNECTOR,
      way: CODEX_CONNECTOR,
      turnId: turn.turnId ?? null,
      detail: `Sent via ${CODEX_CONNECTOR}${turn.turnId ? ` (turn ${turn.turnId})` : ""}`,
      at: new Date().toISOString(),
    };
  } catch (err) {
    end();
    return { ok: false, detail: `${show} couldn't be woken: ${err.message}` };
  }
}

function describeFly(res, { who, ide, at, mode = "wake" } = {}) {
  const r = res && typeof res === "object" ? res : {};
  // A wake counts as sent only when the core says the line left the chat box:
  // ok without `sent: true` is not a wake. A demo can be ok with flew: false
  // when animations are off.
  const sent = r.sent === true;
  const ok = r.ok === true && (mode !== "wake" || sent);
  return {
    ok,
    sent,
    flew: r.flew === true || r.pointerFlown === true,
    pointerFlown: r.pointerFlown === true || r.flew === true,
    reason: r.reason ?? null,
    detail: r.detail ?? "",
    until: cleanUntil(r.until),
    way: r.way ?? null,
    tier: r.tier ?? "skywake",
    system: r.system ?? systemIdOf(),
    systemLabel: r.systemLabel ?? systemLabelOf(),
    pc: r.pc ?? pcName(),
    at: r.at ?? new Date(at).toISOString(),
    ms: r.ms ?? null,
    agent: r.agent ?? who,
    ide: r.ide ?? ide,
    windowOpen: r.windowOpen === true ? true : r.windowOpen === false ? false : null,
  };
}

/**
 * Wake one IDE. SkyWake first, pure code only as the reserve for a closed,
 * locked or not-allowed window (or pure-code mode); never a hidden copy while
 * the window is open. `dryRun` only looks and `demo` only flies the pointer.
 *
 * @param {object} ctx { repoRoot, storageDir, manifest }
 * @param {string} agent
 * @param {object} [options] engine (for tests), connect, dryRun, demo, dutyKey,
 *   taskId, assignmentId, shownId, messageId, dutyText, now, pureCodeOpts,
 *   signal, remoteNode, deviceDir, resetCycle
 */
export async function wake(ctx, agent, options = {}) {
  let {
    connect = createCodexAppServerConnector,
    dryRun = false,
    demo = false,
    dutyKey = null,
    taskId = null,
    assignmentId = null,
    shownId = null,
    messageId = null,
    dutyText = null,
    now = Date.now(),
    pureCodeOpts = {},
    engine = null,
    signal = null,
    remoteNode = null,
    deviceDir = null,
    resetCycle = false,
  } = options;

  const { repoRoot, storageDir = null, manifest = {} } = ctx;
  // Keep extra context fields (a pretend `helper` for the engine in tests, for instance).
  const fullCtx = { ...ctx, repoRoot, storageDir, manifest };
  const who = clean(agent);
  const show = displayName(who, manifest);
  const ide = memberIde(manifest, who);

  if (!isWakeableMember(fullCtx, who)) {
    throw new Error(`${show} can't be woken from outside. Write one word in its own window.`);
  }

  const consent = readConsent({ repoRoot, storageDir });
  const mode = readWakeMode(consent, who);

  if (!dryRun) {
    const allowed = checkWakePermission({ consent, agent: who, project: repoRoot });
    if (!allowed.ok || mode === "off") {
      throw new Error(`You haven't allowed ${show} to be woken from here (${allowed.detail || "Auto-Wake is set to Manual only"}). Allow it once: delegator consent grant ${who} --mode=skywake`);
    }
  }

  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const atIso = new Date(at).toISOString();
  const api = await wakeEngine(engine);
  const reasons = api.REASONS ?? REASONS;

  // A wake asked for on the page or with `delegator wake` carries no duty of
  // its own. Tie it to the work that IDE owes right now, as the Pulse Watchdog
  // does, so seeing that work later makes the wake count as verified awake.
  if (!dryRun && !demo && !dutyKey) {
    try {
      const mail = new MessageBus({ storageDir: storageDir ?? join(repoRoot, ".delegator", "messages"), persist: true, watch: false });
      const s = situation({ repoRoot, storageDir, manifest, bus: mail, now: at });
      const due = stepsFor(s, who);
      const top = due.find((st) => WAKE_DUTY_KINDS.has(st.kind)) ?? due[0] ?? null;
      if (top) {
        dutyKey = top.id;
        taskId ??= top.taskId ?? null;
        assignmentId ??= top.assignmentId ?? null;
        shownId ??= top.shownId ?? null;
        messageId ??= top.messageId ?? null;
      }
    } catch {}
  }

  const envelope = createEngineEnvelope({
    method: "engine.wake",
    nodeId: remoteNode?.nodeId || "local",
    project: manifest?.project || basename(repoRoot),
    agent: who,
    params: { dryRun: Boolean(dryRun), tier: mode === "pure-code" ? "pure-code" : "skywake" },
  });

  const localWakeHandler = async ({ params } = {}) => {
    const isDry = Boolean(params?.dryRun ?? dryRun);
    const key = `${repoRoot} ${who}`;
    if (running.has(key)) {
      const busyReason = "busy";
      return {
        ok: false,
        agent: who,
        ide,
        state: "deferred",
        sent: false,
        flew: false,
        pointerFlown: false,
        reason: busyReason,
        reasonSay: reasonSay(busyReason, reasons),
        detail: `${show} is being woken already; try again soon.`,
        way: null,
        tier: mode === "pure-code" ? "pure-code" : "skywake",
        system: systemIdOf(),
        systemLabel: systemLabelOf(),
        pc: pcName(),
        at: atIso,
        ms: null,
        wakeMode: mode,
        nextTryAt: new Date(at + deferredRetryMs(busyReason)).toISOString(),
        busy: true,
      };
    }
    running.add(key);
    try {
      // Dry run: only looks. Touches nothing, starts nothing, writes no record.
      if (isDry) {
        let look;
        try {
          look = await api.skywakeFly(fullCtx, { agent: who, ide, mode: "look", signal });
        } catch (err) {
          look = { ok: false, reason: "failed", detail: err.message };
        }
        const d = describeFly(look, { who, ide, at, mode: "look" });
        const reason = d.ok ? null : normalizeWakeReason(look?.reason, reasons);
        return {
          ok: d.ok,
          agent: who,
          ide,
          dryRun: true,
          wakeMode: mode,
          state: "look",
          sent: false,
          flew: false,
          pointerFlown: false,
          reason,
          reasonSay: reason ? reasonSay(reason, reasons) : null,
          detail: d.detail || (reason ? reasonSay(reason, reasons) : "Looked; nothing was touched."),
          until: d.until,
          way: d.way,
          tier: d.tier || "skywake",
          system: d.system,
          systemLabel: d.systemLabel,
          pc: d.pc,
          at: d.at,
          ms: d.ms,
          windowOpen: d.windowOpen,
          ...(Array.isArray(look?.windows) ? { windows: look.windows } : {}),
        };
      }

      // Demo: only flies the pointer. Touches no text and writes no wake record.
      if (demo) {
        let flight;
        try {
          flight = await api.skywakeFly(fullCtx, { agent: who, ide, mode: "demo", signal });
        } catch (err) {
          flight = { ok: false, reason: "failed", detail: err.message };
        }
        const d = describeFly(flight, { who, ide, at, mode: "demo" });
        const reason = d.ok ? null : normalizeWakeReason(flight?.reason, reasons);
        const counts = reason ? reasonCounts(reason, reasons) : false;
        return {
          ok: d.ok,
          agent: who,
          ide,
          demo: true,
          dryRun: false,
          wakeMode: mode,
          state: d.ok ? "demo" : counts ? "failed" : "deferred",
          sent: false,
          flew: d.flew,
          pointerFlown: d.pointerFlown,
          reason,
          reasonSay: reason ? reasonSay(reason, reasons) : null,
          detail: d.detail || (reason ? reasonSay(reason, reasons) : ""),
          way: d.way,
          tier: d.tier || "skywake",
          system: d.system,
          systemLabel: d.systemLabel,
          pc: d.pc,
          at: d.at,
          ms: d.ms,
          windowOpen: d.windowOpen,
        };
      }

      // Live wake.
      const threadId = consent?.agents?.[who]?.threadId ?? null;
      const wakeText = api.buildSafeWakeText(who, dutyText);

      const tryPure = async (onlyServer) => {
        if (onlyServer) {
          const session = resolveIdeSession(fullCtx, who, ide, {
            threadId,
            serverUrl: pureCodeOpts.serverUrl,
            home: pureCodeOpts.home,
            platform: pureCodeOpts.platform,
          });
          if (!session?.serverUrl || !session?.sessionId) return null;
          // A local HTTP prompt reaches the visible window. Never let this route
          // fall through to a hidden --resume CLI process.
          const refuseSpawn = () => {
            throw new Error("hidden resume disabled");
          };
          try {
            return await wakeViaPureCode(fullCtx, { agent: who, ide, threadId, text: wakeText, dryRun: false, ...pureCodeOpts, spawnImpl: refuseSpawn });
          } catch {
            return null;
          }
        }
        try {
          return await wakeViaPureCode(fullCtx, { agent: who, ide, threadId, text: wakeText, dryRun: false, ...pureCodeOpts });
        } catch (err) {
          return { ok: false, detail: err.message };
        }
      };

      const fromPure = (pure) => ({
        ok: true,
        sent: true,
        tier: pure.tier ?? "pure-code",
        connector: pure.connector ?? pure.way ?? "pure-code",
        way: pure.connector ?? pure.way ?? "pure-code",
        pointerFlown: false,
        flew: false,
        detail: pure.detail ?? `Sent via ${pure.connector ?? "pure code"}`,
        system: systemIdOf(),
        systemLabel: systemLabelOf(),
        pc: pcName(),
        ms: null,
        at: pure.at ?? new Date().toISOString(),
        sessionId: pure.sessionId ?? null,
        ...(pure.turnId ? { turnId: pure.turnId } : {}),
      });

      // Granting codex-app-server start permission stores wakeMode "pure-code" in
      // consent.mjs, while Codex still tries SkyWake first and keeps wakeCodex as reserve.
      const trySkywakeFirst =
        mode !== "pure-code" || (ide === "codex" && consent?.agents?.[who]?.connector === CODEX_CONNECTOR);
      let outcome = null;

      if (trySkywakeFirst) {
        // 1) SkyWake first, for every IDE.
        let flyRes;
        try {
          // A window can still look busy when the turn ended long ago. After
          // 15 minutes without a sign of life, write the line anyway: if the
          // IDE is really working, the line waits in its queue.
          const lastSignAt = time(presenceOf(fullCtx, who, { now: at }).at);
          const evenBusy = lastSignAt > 0 && at - lastSignAt >= EVEN_BUSY_MS;
          flyRes = await api.skywakeFly(fullCtx, { agent: who, ide, mode: "wake", text: wakeText, evenBusy, signal });
        } catch (err) {
          flyRes = { ok: false, reason: "failed", detail: err.message };
        }
        const d = describeFly(flyRes, { who, ide, at, mode: "wake" });
        if (d.ok) {
          outcome = {
            ok: true,
            sent: true,
            tier: d.tier || "skywake",
            connector: d.way ?? "skywake",
            way: d.way ?? null,
            pointerFlown: d.pointerFlown,
            flew: d.flew,
            detail: d.detail || "Sent the wake line via SkyWake",
            system: d.system,
            systemLabel: d.systemLabel,
            pc: d.pc,
            at: d.at,
            ms: d.ms,
          };
        } else {
          const reason = normalizeWakeReason(flyRes?.reason ?? d.reason, reasons);
          const detail = d.detail || reasonSay(reason, reasons);
          // OpenCode's own local server reaches its visible window, so it may
          // take the message directly whenever SkyWake could not.
          if (ide === "opencode") {
            const http = await tryPure(true);
            if (http?.ok) outcome = fromPure(http);
          }
          if (!outcome) {
            // Every skywakeFly answer says whether that IDE has a window open.
            // Only windowOpen === false allows the pure-code / Codex reserve; true and
            // null both count as open, whatever the reason was.
            const allowCode = d.windowOpen === false;
            if (allowCode) {
              if (ide === "codex") {
                const codexRes = await wakeCodex(fullCtx, { consent, who, show, connect, text: wakeText });
                if (codexRes?.ok) outcome = fromPure(codexRes);
                else {
                  outcome = {
                    ok: false,
                    sent: false,
                    tier: "skywake",
                    way: d.way ?? null,
                    pointerFlown: false,
                    flew: false,
                    reason: codexRes ? "failed" : reason,
                    detail: codexRes?.detail || detail || reasonSay(reason, reasons),
                    until: d.until,
                    system: d.system,
                    systemLabel: d.systemLabel,
                    pc: d.pc,
                    at: d.at,
                    ms: d.ms,
                  };
                }
              } else {
                const pure = await tryPure(false);
                if (pure?.ok) outcome = fromPure(pure);
                else {
                  outcome = {
                    ok: false,
                    sent: false,
                    tier: "skywake",
                    way: d.way ?? null,
                    pointerFlown: false,
                    flew: false,
                    reason,
                    detail: detail || "SkyWake couldn't wake it and code couldn't start a turn",
                    until: d.until,
                    system: d.system,
                    systemLabel: d.systemLabel,
                    pc: d.pc,
                    at: d.at,
                    ms: d.ms,
                  };
                }
              }
            } else {
              outcome = {
                ok: false,
                sent: false,
                tier: "skywake",
                way: d.way ?? null,
                pointerFlown: false,
                flew: false,
                reason,
                detail,
                until: d.until,
                system: d.system,
                systemLabel: d.systemLabel,
                pc: d.pc,
                at: d.at,
                ms: d.ms,
              };
            }
          }
        }
      } else {
        // Pure-code mode: never touch a window, never start a hidden copy while
        // the window is open. One "look" says whether it is open. OpenCode's
        // own local server reaches the visible window and is always allowed.
        if (ide === "opencode") {
          const http = await tryPure(true);
          if (http?.ok) outcome = fromPure(http);
        }
        if (!outcome) {
          let look = null;
          try {
            look = await api.skywakeFly(fullCtx, { agent: who, ide, mode: "look", signal });
          } catch (err) {
            look = { ok: false, reason: "failed", detail: err.message, windowOpen: null };
          }
          const d = describeFly(look, { who, ide, at, mode: "look" });
          const allowCode = d.windowOpen === false;
          if (allowCode) {
            if (ide === "codex") {
              const codexRes = await wakeCodex(fullCtx, { consent, who, show, connect, text: wakeText });
              if (codexRes?.ok) outcome = fromPure(codexRes);
              else {
                const closedReason = codexRes ? "failed" : "window_closed";
                outcome = {
                  ok: false,
                  sent: false,
                  tier: "pure-code",
                  pointerFlown: false,
                  flew: false,
                  reason: closedReason,
                  detail: codexRes?.detail || d.detail || reasonSay(closedReason, reasons),
                  at: d.at,
                };
              }
            } else {
              const pure = await tryPure(false);
              if (pure?.ok) outcome = fromPure(pure);
              else {
                outcome = {
                  ok: false,
                  sent: false,
                  tier: "pure-code",
                  pointerFlown: false,
                  flew: false,
                  reason: "failed",
                  detail: pure?.detail || "Pure code couldn't start a turn",
                  at: d.at,
                };
              }
            }
          } else {
            outcome = {
              ok: false,
              sent: false,
              tier: "pure-code",
              pointerFlown: false,
              flew: false,
              reason: "not_allowed",
              detail: `${show}'s window is open (or it couldn't be checked); Code only won't start a hidden copy.`,
              at: d.at,
            };
          }
        }
      }

      const okSent = outcome?.ok === true && outcome?.sent === true;
      const rawReason = okSent ? null : normalizeWakeReason(outcome?.reason, reasons);
      const counts = okSent ? false : reasonCounts(rawReason, reasons);
      const state = okSent ? "sent" : counts ? "failed" : "deferred";
      const reasonText = rawReason ? reasonSay(rawReason, reasons) : null;
      const detail = outcome?.detail || reasonText || "";
      const outUntil = !okSent && rawReason === "out" ? cleanUntil(outcome?.until) : null;
      const way = outcome?.way ?? null;
      const tier = outcome?.tier ?? (mode === "pure-code" ? "pure-code" : "skywake");
      const pointerFlown = okSent ? Boolean(outcome?.pointerFlown) : false;
      const system = outcome?.system ?? systemIdOf();
      const systemLabel = outcome?.systemLabel ?? systemLabelOf();
      const pc = outcome?.pc ?? pcName();

      const prev = readWakeRecord(fullCtx, who);
      const continuing = Boolean(dutyKey && prev && prev.dutyKey === dutyKey && !resetCycle);
      const prevWasUnverifiedSent = continuing && prev.state === "sent" && !prev.verifiedAwakeAt;
      // When the line was sent is when the flight reports it (its `at`), not
      // when the pulse started: the flight may have taken a minute. Nothing
      // from before that time counts as an answer to the line.
      const reportedMs = Date.parse(outcome?.at ?? "");
      const sentAtMs = Number.isFinite(reportedMs) && reportedMs > at ? reportedMs : at;
      const sentIso = new Date(sentAtMs).toISOString();
      const counted = okSent || counts;
      // A deferral is no try: only a sent wake or a reason that counts moves
      // the retry schedule on.
      const tries = (continuing ? Number(prev.tries ?? prev.attempts ?? 0) : 0) + (counted ? 1 : 0);
      let failedTries = (continuing ? Number(prev.failedTries ?? 0) : 0) + (prevWasUnverifiedSent ? 1 : 0);
      if (!okSent && counts) failedTries += 1;
      let nextMs;
      if (counted) nextMs = sentAtMs + wakeRetryDelayMs(tries);
      else if (rawReason === "out") {
        const untilMs = outUntil ? Date.parse(outUntil) : 0;
        nextMs = untilMs > sentAtMs ? untilMs : sentAtMs + deferredRetryMs("out");
      } else nextMs = sentAtMs + deferredRetryMs(rawReason);
      const nextTryAt = new Date(nextMs).toISOString();
      const warnedAt = dutyKey && prev?.dutyKey === dutyKey ? prev.warnedAt ?? null : null;
      // A non-counting reason isn't a failure, but the same one holding the
      // same task for half an hour is worth one message to the user. `out` has
      // its own one-time notice to the lead and waits until its reset day (or 6h).
      const blocked = !okSent && !counts && Boolean(rawReason) && rawReason !== "out";
      const sameBlock = blocked && prev && prev.dutyKey === (dutyKey ?? null) && prev.state === "deferred" && prev.reason === rawReason;
      const blockedSince = blocked ? (sameBlock && prev.blockedSince ? prev.blockedSince : sentIso) : null;
      const blockedWarnedAt = sameBlock ? prev.blockedWarnedAt ?? null : null;

      const patch = {
        dutyKey: dutyKey ?? null,
        taskId: taskId ?? null,
        assignmentId: assignmentId ?? null,
        shownId: shownId ?? null,
        messageId: messageId ?? null,
        ide,
        pc,
        system,
        way,
        tier,
        connector: outcome?.connector ?? way ?? tier,
        mode,
        state,
        reason: rawReason,
        detail,
        until: outUntil,
        sentAt: sentIso,
        readAt: null,
        verifiedAwakeAt: null,
        pointerFlown,
        attempts: tries,
        tries,
        failedTries,
        warnedAt,
        blockedSince,
        blockedWarnedAt,
        nextTryAt,
        baselinePresenceAt: presenceOf(fullCtx, who, { now: at }).at ?? null,
      };
      writeWakeRecord(fullCtx, who, patch);

      return {
        ok: okSent,
        agent: who,
        ide,
        state,
        sent: okSent,
        flew: Boolean(outcome?.flew ?? false),
        pointerFlown,
        way,
        tier,
        connector: patch.connector,
        reason: rawReason,
        reasonSay: reasonText,
        detail,
        until: outUntil,
        system,
        systemLabel,
        pc,
        at: sentIso,
        ms: outcome?.ms ?? null,
        wakeMode: mode,
        tries,
        failedTries,
        nextTryAt,
        ...(outcome?.sessionId ? { sessionId: outcome.sessionId } : {}),
        ...(outcome?.turnId ? { turnId: outcome.turnId } : {}),
        ...(rawReason === "busy" ? { busy: true } : {}),
      };
    } finally {
      running.delete(key);
    }
  };

  return dispatchEngineEnvelope(envelope, {
    target: remoteNode || { nodeId: "local" },
    deviceDir,
    handlers: { "engine.wake": localWakeHandler },
  });
}
