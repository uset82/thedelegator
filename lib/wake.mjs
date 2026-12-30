/**
 * SkyWake 2.0 waking rules (`lib/wake.mjs`).
 *
 * The agreement is docs/skywake.md. In short:
 *   - SkyWake first, for every IDE: `skywakeFly(ctx, { agent, ide, mode: "wake", text })`.
 *   - Pure code only as the reserve: when SkyWake says window_closed, screen_locked
 *     or not_allowed, or when the wake mode is pure-code. OpenCode's own local
 *     server may take the message directly because it reaches the visible window.
 *     No hidden `--resume` copy is started while the IDE's window is open.
 *   - Codex keeps its own way (`codex-app-server`).
 *   - The lock holds only while one try runs and is always released.
 *   - Awake is honest: only seenAt for the duty, a receipt for it, or an answer
 *     after sentAt makes a sent wake `verified_awake`. A sign of life is not enough.
 *
 * Wake telemetry lives in `.delegator/supervision/wakes/<agent>.json`; the
 * schedule (tries, consecutive failures, warning, nextTryAt) lives in
 * `.delegator/supervision/wake-meta/<agent>.json`, so a hub restart continues
 * where it stopped.
 */

import { existsSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { MessageBus } from "./bus.mjs";
import { CODEX_CONNECTOR, createCodexAppServerConnector } from "./connectors/codex-app-server.mjs";
import { resolveIdeSession, wakeViaPureCode } from "./connectors/ide-wake.mjs";
import { checkStartPermission, checkWakePermission, readConsent, readWakeMode } from "./consent.mjs";
import { createEngineEnvelope, dispatchEngineEnvelope } from "./device-engine.mjs";
import { resolveIde } from "./hooks/install.mjs";
import { presenceOf, seenAt } from "./presence.mjs";
import { readReceipts, recordWakeEvent, wakeSummaries } from "./receipts.mjs";
import { ensureGitExcluded, fileKey, keepOutOfGit, readJson, stateDir, writeJson } from "./store.mjs";
import { displayName, ideOf } from "./team.mjs";

/** Retry delays after the 1st, 2nd, 3rd, 4th and 5th+ try (1, 2, 5, 10 then every 15 minutes). */
export const WAKE_SCHEDULE_MS = Object.freeze([60_000, 120_000, 300_000, 600_000, 900_000]);
/** Screen locked is not a failed try; try again after five minutes. */
export const SCREEN_LOCKED_RETRY_MS = 5 * 60_000;
/** A verified-awake IDE that is silent again for this long is woken again while the task is open. */
export const SILENT_AFTER_AWAKE_MS = 10 * 60_000;
/** An IDE with a running tool is not stuck before this long (hooks speak only at tool edges). */
export const TOOL_RUNNING_STUCK_MS = 15 * 60_000;
/** Consecutive failed tries before one warning to the user is written for a task. */
export const FAILED_TRIES_BEFORE_WARNING = 3;

/** Plain words for every reason in the agreement, and whether it is a failed try. */
export const DEFAULT_REASONS = Object.freeze({
  window_closed: { say: "Its window isn't open", counts: true },
  screen_locked: { say: "The screen is locked", counts: false },
  not_allowed: { say: "The system won't allow SkyWake to do that", counts: true },
  user_active: { say: "You are using that window right now", counts: false },
  changed: { say: "The window changed while it was being woken", counts: true },
  no_way: { say: "That program can't be driven from outside", counts: true },
  not_in_front: { say: "The window stayed in the background", counts: true },
  no_chat_box: { say: "Its chat box wasn't found", counts: true },
  draft_waiting: { say: "You have a half-written draft in its chat box", counts: false },
  not_sent: { say: "The wake line stayed in its chat box", counts: true },
  busy: { say: "Another IDE is flying in that window", counts: false },
  asks: { say: "A risky step is waiting for your click", counts: false },
  denied: { say: "You said no", counts: false },
  forbidden: { say: "SkyWake never goes there", counts: false },
  stopped: { say: "You pressed Stop", counts: false },
  failed: { say: "Something else went wrong", counts: true },
});

const REASON_ALIASES = Object.freeze({
  user_mouse_active: "user_active",
  user_input_active: "user_active",
  useractive: "user_active",
  missing_privilege: "not_allowed",
  opensky_required: "not_allowed",
  opensky_not_installed: "not_allowed",
  opensky_not_available: "not_allowed",
  unsupported_platform: "not_allowed",
  foreign_process_rejected: "not_allowed",
  window_not_found: "window_closed",
  target_not_found: "window_closed",
  no_window: "window_closed",
  composer_not_found: "no_chat_box",
  no_composer: "no_chat_box",
  same_target_failed: "changed",
  enter_not_accepted: "not_sent",
  enter_failed: "not_sent",
  type_failed: "not_sent",
  locked: "screen_locked",
  deferred: "user_active",
});

const REASON_HELP = Object.freeze({
  window_closed: "Open its window once, or let SkyWake start it if that is allowed.",
  screen_locked: "Unlock the screen; it will try again on its own.",
  not_allowed: "Check that SkyWake is allowed to control windows on this PC (permissions and the program).",
  user_active: "It will try again when you are not working in that window.",
  changed: "Try again; the window changed while it was being woken.",
  no_way: "This program can't be driven from outside; wake it yourself once.",
  not_in_front: "Keep its window reachable and SkyWake will try again.",
  no_chat_box: "Open its chat box so SkyWake can find it.",
  draft_waiting: "Send or clear the half-written draft in its chat box.",
  not_sent: "Check its chat box; the wake line did not leave the box.",
  busy: "Another wake is using that window; it will try again shortly.",
  asks: "Answer the question card in the chat so it can go on.",
  denied: "You said no; it will not retry that step.",
  forbidden: "SkyWake never goes there; wake it yourself.",
  stopped: "You pressed Stop; it will try again while the task is open.",
  failed: "Check SkyWake on the Team page and try again.",
});

const clean = (v) => String(v ?? "").trim().toLowerCase();
const time = (iso) => {
  const t = Date.parse(iso ?? "");
  return Number.isFinite(t) ? t : 0;
};
const wakesDir = (ctx) => join(stateDir(ctx), "supervision", "wakes");
const wakeMetaFile = (ctx, agent) => join(stateDir(ctx), "supervision", "wake-meta", `${fileKey(clean(agent))}.json`);

function memberIde(manifest, agent) {
  const cfg = manifest?.agents?.[agent] ?? {};
  return resolveIde(agent, cfg) ?? ideOf(agent, cfg) ?? null;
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

function fallbackStatus() {
  return {
    version: "2.0",
    system: systemIdOf(),
    systemLabel: systemLabelOf(),
    pc: pcName(),
    display: "none",
    ready: false,
    ways: [],
    missing: [
      {
        id: "skywake_core",
        say: "SkyWake 2.0 is not ready in this copy of TheDelegator",
        fix: "Update TheDelegator so lib/skywake/engine.mjs is present.",
      },
    ],
  };
}

// ── the core engine, loaded lazily so tests can pass a pretend one ───────────

let corePromise = null;
function loadCore() {
  if (!corePromise) corePromise = import("./skywake/engine.mjs").catch(() => null);
  return corePromise;
}

const FALLBACK_ENGINE = {
  __skywakeFallback: true,
  skywakeStatus: async () => fallbackStatus(),
  skywakeFly: async (_ctx, { agent, ide } = {}) => ({
    ok: false,
    reason: "not_allowed",
    detail: "SkyWake 2.0 is not available in this copy of TheDelegator yet.",
    flew: false,
    sent: false,
    agent: agent ?? null,
    ide: ide ?? null,
    tier: "skywake",
    system: systemIdOf(),
    systemLabel: systemLabelOf(),
    pc: pcName(),
    at: new Date().toISOString(),
    ms: 0,
  }),
  skywakeFlights: () => ({ now: [], last: {} }),
  stopFlight: () => ({ stopped: 0 }),
  REASONS: DEFAULT_REASONS,
  buildSafeWakeText: safeWakeText,
};

/** Shape a core namespace or a pretend engine object into one interface. */
export function engineApi(engine = null) {
  if (!engine || typeof engine !== "object") return null;
  const e = engine.default && typeof engine.default === "object" && (engine.default.skywakeFly ?? engine.default.fly) ? engine.default : engine;
  const fly = e.skywakeFly ?? e.fly ?? e.flySkywake;
  if (typeof fly !== "function") return null;
  const statusFn = e.skywakeStatus ?? e.status;
  const flightsFn = e.skywakeFlights ?? e.flights;
  const stopFn = e.stopFlight ?? e.stop;
  const buildFn = e.buildSafeWakeText ?? e.buildText;
  return {
    raw: e,
    fallback: Boolean(e.__skywakeFallback),
    fly: (ctx, opts = {}) => fly.call(e, ctx, opts),
    status: typeof statusFn === "function" ? (opts = {}) => statusFn.call(e, opts) : null,
    flights: typeof flightsFn === "function" ? (ctx) => flightsFn.call(e, ctx) : () => ({ now: [], last: {} }),
    stop: typeof stopFn === "function" ? (ctx, opts = {}) => stopFn.call(e, ctx, opts) : () => ({ stopped: 0 }),
    reasons: e.REASONS ?? e.reasons ?? DEFAULT_REASONS,
    buildText: typeof buildFn === "function" ? (who, duty) => buildFn.call(e, who, duty) : (who, duty) => safeWakeText(who, duty),
  };
}

/** The pretend engine passed by a test, else lib/skywake/engine.mjs, else the honest fallback. */
export async function wakeEngine(engine = null) {
  if (engine) {
    const api = engineApi(engine);
    if (api) return api;
  }
  const mod = await loadCore();
  if (mod) {
    const api = engineApi(mod);
    if (api) return api;
  }
  return engineApi(FALLBACK_ENGINE);
}

/** What the page and `delegator skywake status` show: skywakeStatus() (+ hubIsOld added by the page). */
export async function skywakeEngineStatus({ fresh = false, engine = null } = {}) {
  const api = await wakeEngine(engine);
  if (api.status) {
    try {
      const status = await api.status({ fresh });
      if (status && typeof status === "object") return status;
    } catch {}
  }
  return fallbackStatus();
}
export const cachedSkywakeEngineStatus = (opts = {}) => skywakeEngineStatus(opts);

/** Same, for the rest of the page/wake module that needs flights and Stop. */
export async function wakeFlights(ctx, { engine = null } = {}) {
  const api = await wakeEngine(engine);
  try {
    const flights = await api.flights(ctx);
    return {
      now: Array.isArray(flights?.now) ? flights.now : [],
      last: flights?.last && typeof flights.last === "object" ? flights.last : {},
    };
  } catch {
    return { now: [], last: {} };
  }
}
export async function stopSkywakeFlight(ctx, { flight = null, all = false, by = "human", engine = null } = {}) {
  const api = await wakeEngine(engine);
  try {
    const stopped = await api.stop(ctx, { flight, all, by });
    return { stopped: Number(stopped?.stopped ?? 0) };
  } catch {
    return { stopped: 0 };
  }
}

// ── reasons in plain words ───────────────────────────────────────────────────

export function normalizeWakeReason(reason) {
  const raw = String(reason ?? "").trim().toLowerCase();
  if (!raw) return "failed";
  if (REASON_ALIASES[raw]) return REASON_ALIASES[raw];
  if (Object.prototype.hasOwnProperty.call(DEFAULT_REASONS, raw)) return raw;
  return "failed";
}
export function reasonSay(reason, reasons = DEFAULT_REASONS) {
  if (!reason) return null;
  return reasons?.[reason]?.say ?? DEFAULT_REASONS[reason]?.say ?? "Something else went wrong";
}
export function reasonCounts(reason, reasons = DEFAULT_REASONS) {
  if (!reason) return true;
  const entry = reasons?.[reason] ?? DEFAULT_REASONS[reason];
  return entry ? entry.counts !== false : true;
}
export function reasonHelp(reason) {
  return REASON_HELP[reason] ?? REASON_HELP.failed;
}

/** The delay before the next try after `tries` tries have been made. */
export function wakeRetryDelayMs(tries) {
  const n = Math.max(0, Math.trunc(Number(tries) || 0));
  return WAKE_SCHEDULE_MS[Math.min(Math.max(0, n - 1), WAKE_SCHEDULE_MS.length - 1)];
}

export function safeWakeText(agent, customText = null) {
  const safeAgent = String(agent ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
  if (!safeAgent) throw new Error("Invalid agent name for SkyWake.");
  const fallback = `[TheDelegator] New team work is waiting for ${safeAgent}. Call delegator_next with agent "${safeAgent}" and handle your next step.`;
  if (!customText) return fallback;
  const oneLine = String(customText)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\b(?:sk|ghp|gho|ghs|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/[^\x20-\x7E]/g, "")
    .trim()
    .slice(0, 260);
  if (!oneLine || oneLine.includes("[redacted]")) return fallback;
  return oneLine;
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
  const summary = wakeSummaries(ctx, who)?.[who] ?? null;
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
  const nextMeta = { ...prevMeta, ...patch, agent: who, pointerFlown };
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
        tier: nextMeta.tier || nextMeta.connector || "skywake",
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
export function verifyPendingWakes(ctx = {}, { now = Date.now() } = {}) {
  if (!ctx?.repoRoot) return [];
  const summaries = wakeSummaries(ctx);
  const verified = [];
  let receipts = null;
  let messages = null;
  for (const [who, sum] of Object.entries(summaries)) {
    if (!sum || sum.state !== "sent") continue;
    const rec = readWakeRecord(ctx, who);
    if (!rec || !rec.dutyKey) continue;
    const sentMs = time(rec.sentAt ?? rec.at);
    if (!sentMs) continue;
    receipts ??= readReceipts({ repoRoot: ctx.repoRoot, storageDir: ctx.storageDir ?? null });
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
  const ide = memberIde(manifest, clean(agent));
  const consent = readConsent({ repoRoot, storageDir });
  if (ide === "codex") return checkStartPermission({ consent, agent: clean(agent), project: repoRoot, connector: CODEX_CONNECTOR }).ok;
  return checkWakePermission({ consent, agent: clean(agent), project: repoRoot }).ok;
}

// ── waking ───────────────────────────────────────────────────────────────────

const running = new Set();

async function wakeCodex(fullCtx, { consent, who, show, ide, mode, dryRun, demo, connect }) {
  const { repoRoot } = fullCtx;
  if (dryRun) {
    return {
      ok: true,
      agent: who,
      ide,
      dryRun: true,
      wakeMode: mode,
      state: "look",
      recommendedTier: "codex-app-server",
      reason: null,
      reasonSay: null,
      detail: "Codex is woken through its own connection; nothing was started.",
    };
  }
  if (demo) throw new Error(`${show} is woken through its own connection; there is no window flight to show.`);
  if (mode === "off") {
    throw new Error(`You haven't allowed ${show} to be started from here (Auto-Wake is set to Manual only). Allow it once: delegator consent grant ${who} --thread=<conversation id>`);
  }
  const allowed = checkStartPermission({ consent, agent: who, project: repoRoot, connector: CODEX_CONNECTOR });
  if (!allowed.ok) {
    throw new Error(`You haven't allowed ${show} to be started from here (${allowed.detail}). Allow it once: delegator consent grant ${who} --thread=<conversation id>`);
  }
  const key = `${repoRoot} ${who}`;
  if (running.has(key)) throw new Error(`${show} was woken already and is still at work.`);
  running.add(key);

  const connector = connect({ cwd: repoRoot });
  const end = () => {
    running.delete(key);
    Promise.resolve(connector.close?.()).catch(() => {});
  };
  try {
    const turn = await connector.startTurn({
      threadId: allowed.threadId,
      text: `[TheDelegator] The user asks you to read the team's messages. Call delegator_next with agent "${who}", do that step, and answer what waits for you.`,
      clientId: `wake-${Date.now()}`,
    });
    connector.on("turn_completed", (e) => {
      if (!turn.turnId || !e.turnId || e.turnId === turn.turnId) end();
    });
    connector.on("exit", end);
    return { agent: who, turnId: turn.turnId };
  } catch (err) {
    end();
    throw new Error(`${show} couldn't be woken: ${err.message}`);
  }
}

function describeFly(res, { who, ide, at, mode = "wake" } = {}) {
  const r = res && typeof res === "object" ? res : {};
  const ok = r.ok === true && (mode !== "wake" || r.sent !== false);
  return {
    ok,
    sent: r.sent === true || (mode === "wake" && r.sent === undefined && ok),
    flew: r.flew === true || r.pointerFlown === true,
    pointerFlown: r.pointerFlown === true || r.flew === true,
    reason: r.reason ?? null,
    detail: r.detail ?? "",
    way: r.way ?? null,
    tier: r.tier ?? "skywake",
    system: r.system ?? systemIdOf(),
    systemLabel: r.systemLabel ?? systemLabelOf(),
    pc: r.pc ?? pcName(),
    at: r.at ?? new Date(at).toISOString(),
    ms: r.ms ?? null,
    agent: r.agent ?? who,
    ide: r.ide ?? ide,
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
  const {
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
  const fullCtx = { repoRoot, storageDir, manifest };
  const who = clean(agent);
  const show = displayName(who, manifest);
  const ide = memberIde(manifest, who);

  if (!isWakeableMember(fullCtx, who)) {
    throw new Error(`${show} can't be woken from outside. Write one word in its own window.`);
  }

  const consent = readConsent({ repoRoot, storageDir });
  const mode = readWakeMode(consent, who);

  if (ide === "codex") return wakeCodex(fullCtx, { consent, who, show, ide, mode, dryRun, demo, connect });

  if (!dryRun) {
    const allowed = checkWakePermission({ consent, agent: who, project: repoRoot });
    if (!allowed.ok || mode === "off") {
      throw new Error(`You haven't allowed ${show} to be woken from here (${allowed.detail || "Auto-Wake is set to Manual only"}). Allow it once: delegator consent grant ${who} --mode=skywake`);
    }
  }

  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const atIso = new Date(at).toISOString();
  const api = await wakeEngine(engine);
  const reasons = api.reasons ?? DEFAULT_REASONS;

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
        nextTryAt: atIso,
        busy: true,
      };
    }
    running.add(key);
    try {
      // Dry run: only looks. Touches nothing, starts nothing, writes no record.
      if (isDry) {
        let look;
        try {
          look = await api.fly(fullCtx, { agent: who, ide, mode: "look", signal });
        } catch (err) {
          look = { ok: false, reason: "failed", detail: err.message };
        }
        const d = describeFly(look, { who, ide, at, mode: "look" });
        const reason = d.ok ? null : normalizeWakeReason(look?.reason);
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
          way: d.way,
          tier: d.tier || "skywake",
          system: d.system,
          systemLabel: d.systemLabel,
          pc: d.pc,
          at: d.at,
          ms: d.ms,
          ...(Array.isArray(look?.windows) ? { windows: look.windows } : {}),
        };
      }

      // Demo: only flies the pointer. Touches no text and writes no wake record.
      if (demo) {
        let flight;
        try {
          flight = await api.fly(fullCtx, { agent: who, ide, mode: "demo", signal });
        } catch (err) {
          flight = { ok: false, reason: "failed", detail: err.message };
        }
        const d = describeFly(flight, { who, ide, at, mode: "demo" });
        const reason = d.ok ? null : normalizeWakeReason(flight?.reason);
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
        };
      }

      // Live wake.
      const threadId = consent?.agents?.[who]?.threadId ?? null;
      let wakeText;
      try {
        wakeText = api.buildText(who, dutyText) || safeWakeText(who, dutyText);
      } catch {
        wakeText = safeWakeText(who, dutyText);
      }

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
        sessionId: pure.sessionId ?? null,
      });

      let lookCache;
      const look = async () => {
        if (lookCache === undefined) {
          try {
            lookCache = await api.fly(fullCtx, { agent: who, ide, mode: "look", signal });
          } catch (err) {
            lookCache = { ok: false, reason: "failed", detail: err.message };
          }
        }
        return lookCache;
      };
      const windowClosed = (probe) => Boolean(probe && probe.ok !== true && normalizeWakeReason(probe.reason) === "window_closed");
      const windowClosedOrLocked = (probe) => Boolean(probe && probe.ok !== true && ["window_closed", "screen_locked"].includes(normalizeWakeReason(probe.reason)));

      let outcome = null;

      if (mode !== "pure-code") {
        // 1) SkyWake first, for every IDE.
        let flyRes;
        try {
          flyRes = await api.fly(fullCtx, { agent: who, ide, mode: "wake", text: wakeText, signal });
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
            ms: d.ms,
          };
        } else {
          const reason = normalizeWakeReason(flyRes?.reason ?? d.reason);
          const detail = d.detail || reasonSay(reason, reasons);
          // OpenCode's own local server reaches its visible window, so it may
          // take the message directly whenever SkyWake could not.
          if (ide === "opencode") {
            const http = await tryPure(true);
            if (http?.ok) outcome = fromPure(http);
          }
          if (!outcome) {
            let allowCode = ["window_closed", "screen_locked", "not_allowed"].includes(reason) || api.fallback;
            // Never a hidden copy while the window is open, whatever the reason was:
            // for not_allowed, look first and only fall back when the window is gone.
            if (allowCode && reason === "not_allowed" && !api.fallback) {
              const probe = await look();
              allowCode = windowClosed(probe) || windowClosedOrLocked(probe);
            }
            if (allowCode) {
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
                  system: d.system,
                  systemLabel: d.systemLabel,
                  pc: d.pc,
                  ms: d.ms,
                };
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
                system: d.system,
                systemLabel: d.systemLabel,
                pc: d.pc,
                ms: d.ms,
              };
            }
          }
        }
      } else {
        // Pure-code mode: never touch a window, never start a hidden copy while
        // the window is open. OpenCode's local server is still allowed.
        if (ide === "opencode") {
          const http = await tryPure(true);
          if (http?.ok) outcome = fromPure(http);
        }
        if (!outcome) {
          let allowCode = api.fallback;
          if (!allowCode) {
            const probe = await look();
            allowCode = windowClosedOrLocked(probe);
          }
          if (allowCode) {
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
              };
            }
          } else {
            outcome = {
              ok: false,
              sent: false,
              tier: "pure-code",
              pointerFlown: false,
              flew: false,
              reason: "not_allowed",
              detail: `${show}'s window is open; Code only won't start a hidden copy.`,
            };
          }
        }
      }

      const okSent = Boolean(outcome?.ok);
      const rawReason = okSent ? null : normalizeWakeReason(outcome?.reason);
      const counts = okSent ? false : reasonCounts(rawReason, reasons);
      const state = okSent ? "sent" : counts ? "failed" : "deferred";
      const reasonText = rawReason ? reasonSay(rawReason, reasons) : null;
      const detail = outcome?.detail || reasonText || "";
      const way = outcome?.way ?? null;
      const tier = outcome?.tier ?? (mode === "pure-code" ? "pure-code" : "skywake");
      const pointerFlown = okSent ? Boolean(outcome?.pointerFlown) : false;
      const system = outcome?.system ?? systemIdOf();
      const systemLabel = outcome?.systemLabel ?? systemLabelOf();
      const pc = outcome?.pc ?? pcName();

      const prev = readWakeRecord(fullCtx, who);
      const continuing = Boolean(dutyKey && prev && prev.dutyKey === dutyKey && !resetCycle);
      const prevWasUnverifiedSent = continuing && prev.state === "sent" && !prev.verifiedAwakeAt;
      const tries = (continuing ? Number(prev.tries ?? prev.attempts ?? 0) : 0) + 1;
      let failedTries = (continuing ? Number(prev.failedTries ?? 0) : 0) + (prevWasUnverifiedSent ? 1 : 0);
      if (!okSent && counts) failedTries += 1;
      let nextMs;
      if (okSent || counts) nextMs = at + wakeRetryDelayMs(tries);
      else nextMs = rawReason === "screen_locked" ? at + SCREEN_LOCKED_RETRY_MS : at;
      const nextTryAt = new Date(nextMs).toISOString();
      const warnedAt = dutyKey && prev?.dutyKey === dutyKey ? prev.warnedAt ?? null : null;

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
        sentAt: atIso,
        verifiedAwakeAt: null,
        pointerFlown,
        attempts: tries,
        tries,
        failedTries,
        warnedAt,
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
        system,
        systemLabel,
        pc,
        at: atIso,
        ms: outcome?.ms ?? null,
        wakeMode: mode,
        tries,
        failedTries,
        nextTryAt,
        ...(outcome?.sessionId ? { sessionId: outcome.sessionId } : {}),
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
