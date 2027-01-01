/**
 * TheDelegator Agent-to-Agent Communication Protocol
 *
 * Defines structured message schemas, validation, and factory helpers for
 * seamless autonomous dialogue between Architect and Worker agents.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { presenceOf, seenAt } from "./presence.mjs";
import { WAKE_STATES, buildAssignmentsSnapshot, summarizeWakeEvents, wakeSummaries } from "./receipts.mjs";
import { stamp } from "./store.mjs";

export { WAKE_STATES };

export const MESSAGE_TYPES = {
  SPEC: "spec",
  TASK_ASSIGN: "task_assign",
  TASK_CLAIM: "task_claim",
  PROGRESS_REPORT: "progress_report",
  REVIEW_REQUEST: "review_request",
  REVIEW_DECISION: "review_decision",
  QUESTION: "question",
  HUMAN_INPUT: "human_input",
  SYSTEM_EVENT: "system_event",
  ASSIGNMENT_REQUEST: "assignment_request",
  PREVIEW_REQUEST: "preview_request",
};

export const ROLES = {
  ARCHITECT: "architect",
  COLEADER: "coleader",
  BUILDER: "builder",
  REVIEWER: "reviewer",
  SUPERVISOR: "supervisor",
  SYSTEM: "system",
};

/**
 * Validates a message object according to protocol requirements.
 */
export function validateMessage(msg) {
  if (!msg || typeof msg !== "object") return { valid: false, error: "Message must be an object" };
  if (!msg.sender || typeof msg.sender !== "string") return { valid: false, error: "Missing or invalid sender" };
  if (!msg.receiver || typeof msg.receiver !== "string") return { valid: false, error: "Missing or invalid receiver" };
  if (!msg.content || typeof msg.content !== "string") return { valid: false, error: "Missing or invalid content" };
  if (msg.type && !Object.values(MESSAGE_TYPES).includes(msg.type)) {
    return { valid: false, error: `Invalid message type '${msg.type}'` };
  }
  return { valid: true };
}

/**
 * Creates a normalized message envelope.
 *
 * History is ordered by timestamp, then id, and the id ends in random hex. Two
 * messages from one process in the same millisecond therefore tied, and a
 * reload could swap them. `stamp` never gives the same millisecond twice.
 */
export function createMessage({
  sender,
  receiver = "all",
  role = ROLES.BUILDER,
  type = MESSAGE_TYPES.PROGRESS_REPORT,
  content = "",
  metadata = {},
}) {
  const at = stamp();
  const id = `msg_${at}_${randomUUID().slice(0, 8)}`;
  const timestamp = new Date(at).toISOString();

  // Automatically detect if human intervention is explicitly requested
  const requiresHuman =
    metadata.requiresHuman ??
    Boolean(
      content.includes("@human") ||
      content.includes("@supervisor") ||
      content.includes("ESCALATION") ||
      content.includes("HUMAN_DECISION_REQUIRED")
    );

  const message = {
    id,
    timestamp,
    sender,
    receiver,
    role,
    type,
    content: content.trim(),
    metadata: {
      ...metadata,
      requiresHuman,
    },
  };

  const check = validateMessage(message);
  if (!check.valid) {
    throw new Error(`Protocol message validation failed: ${check.error}`);
  }

  return message;
}

// ── Structured metadata (docs/v2-contract.md) ───────────────────────────────
//
// Optional. A message without it means what it always meant. With it, an
// assignment gets receipts, a delivery names the commit it tested, and a
// decision closes the review of exactly one delivery.

export const TEST_RESULTS = Object.freeze(["passed", "failed", "not_run"]);
export const REVIEW_VERDICTS = Object.freeze(["accepted", "changes_requested"]);

const TASK_ID = /^[A-Z0-9][A-Z0-9_.-]{0,31}$/;
const FULL_SHA = /^[0-9a-f]{7,40}$/;

function taskIdOf(value) {
  const id = String(value ?? "").trim().toUpperCase();
  if (!TASK_ID.test(id)) throw new Error("A task id is 1-32 letters, digits, '.', '_' or '-' (e.g. G1, C10).");
  return id;
}

function trackIdOf(value) {
  const id = String(value ?? "").trim().toLowerCase();
  if (!id) return null;
  if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(id)) throw new Error('A track id is 1-24 lowercase letters, digits, "_" or "-" (e.g. second).');
  return id;
}

/** Metadata for a `task_assign` that should be tracked with receipts. */
export function assignmentMetadata({ taskId, revision = 1, threadId = null, recoveryFrom = null, track = null, files = [] } = {}) {
  const rev = Number.parseInt(revision, 10);
  const trackId = trackIdOf(track);
  const fileList = cleanList(files, 60);
  return {
    taskId: taskIdOf(taskId),
    revision: Number.isFinite(rev) && rev > 0 ? rev : 1,
    ...(threadId ? { threadId: String(threadId).slice(0, 120) } : {}),
    ...(recoveryFrom && typeof recoveryFrom === "object" ? { recoveryFrom } : {}),
    ...(trackId ? { track: trackId } : {}),
    ...(fileList.length ? { files: fileList } : {}),
    receipts: true,
  };
}

/**
 * IM-02: Update 21's 2-Tier Hybrid Test-First Gate.
 *
 * These are the paths that need an independent IDE reviewer (Tier 2): permissions
 * and the page's write APIs, hooks, SkyWake, the team file, CI, packaging, and the
 * lane/decide/integrate gate itself. One of them anywhere in a delivery lifts the
 * whole delivery. Everything else is Tier 1: routine code, docs and tests may wait
 * for the human's Ship-or-Review once Tier 0 has passed.
 */
export const HIGH_RISK_PATHS = Object.freeze([
  { path: "lib/consent.mjs", why: "consent" },
  { path: "lib/security.mjs", why: "security" },
  { path: "lib/page.mjs", why: "page write APIs and CSP" },
  { path: "bin/hook.mjs", why: "hooks" },
  { dir: "lib/hooks/", why: "hooks" },
  { dir: "lib/skywake/", why: "SkyWake" },
  { path: "agents.manifest.json", why: "team file" },
  { path: ".delegator/agents.manifest.json", why: "team file" },
  { dir: ".github/", why: "CI" },
  { path: "package.json", why: "packaging" },
  { path: "test/manifests.check.mjs", why: "manifest checks" },
  { path: "lib/lanes.mjs", why: "lanes" },
  { path: "lib/assignments.mjs", why: "decide and deliver" },
  { path: "lib/integration.mjs", why: "integration" },
]);

const tierPath = (value) => String(value ?? "").trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
const tierRuleFor = (file) => {
  const lower = file.toLowerCase();
  return HIGH_RISK_PATHS.find((rule) => (rule.dir ? lower.startsWith(rule.dir) : lower === rule.path)) ?? null;
};

/**
 * Which review tier a delivery's changed files need.
 * @param {string[]} files repo-relative paths changed by the delivery
 * @returns {{ tier: "tier1"|"tier2", reasons: string[] }}
 */
export function classifyDeliveryTier(files = []) {
  const list = [...new Set((Array.isArray(files) ? files : files == null ? [] : [files]).map(tierPath).filter(Boolean))];
  const reasons = [];
  for (const file of list) {
    const rule = tierRuleFor(file);
    if (rule) reasons.push(`${file} (${rule.why})`);
  }
  return { tier: reasons.length ? "tier2" : "tier1", reasons };
}

/**
 * Optional Tier 0 evidence: the 0-token isolated gate on the delivered SHA.
 * It must name that SHA, and a green gate cannot be shown over failed or unrun tests.
 * Absent means the old flow (an independent reviewer), never a human Ship-or-Review.
 */
export function deliveryTier0(tier0, { commit = null, tests = {} } = {}) {
  if (tier0 === null || tier0 === undefined) return null;
  if (typeof tier0 !== "object" || Array.isArray(tier0)) throw new Error("Tier 0 evidence is an object: { passed, sha, commands, checkedAt, summary }.");
  if (typeof tier0.passed !== "boolean") throw new Error("Tier 0 evidence says passed: true or false.");
  const asked = String(tier0.sha ?? "").trim().toLowerCase();
  if (asked && !FULL_SHA.test(asked)) throw new Error("Tier 0 evidence names the commit it checked: 7-40 hex characters.");
  if (commit && asked && !(String(commit).startsWith(asked) || asked.startsWith(String(commit)))) {
    throw new Error(`Tier 0 evidence checked ${asked}, not the delivered commit ${commit}.`);
  }
  const evidenceSha = asked || (commit ? String(commit).toLowerCase() : null);
  const result = String(tests?.result ?? "").trim().toLowerCase();
  if (tier0.passed === true && result !== "passed") throw new Error("Tier 0 passed cannot be shown as working when the delivery's test result is not passed.");
  const commands = cleanList(tier0.commands, 20).map((command) => String(command).slice(0, 300));
  const checkedAt = tier0.checkedAt ? String(tier0.checkedAt).slice(0, 60) : new Date().toISOString();
  const summary = tier0.summary ? String(tier0.summary).trim().slice(0, 500) : null;
  return {
    passed: tier0.passed,
    ...(evidenceSha ? { sha: evidenceSha } : {}),
    commands,
    checkedAt,
    ...(summary ? { summary } : {}),
  };
}

/**
 * Metadata for a `review_request` answering one assignment, on the commit that was tested.
 *
 * `reviewTier` and `tierReasons` always say what the gate saw; `files` lets the
 * pure helper classify here, and a high-risk file can never be talked down to Tier 1.
 * `tier0` stays absent when the isolated gate did not run (older callers keep working).
 */
export function deliveryMetadata({
  taskId,
  assignmentId,
  sha,
  branch = null,
  tests = {},
  files = null,
  reviewTier = null,
  tierReasons = null,
  tier0 = null,
  humanRequestedReview = false,
} = {}) {
  if (!assignmentId) throw new Error("A delivery names the assignment it answers.");
  const commit = String(sha ?? "").trim().toLowerCase();
  if (!FULL_SHA.test(commit)) throw new Error("A delivery names the commit that was tested: 7-40 hex characters.");
  const result = String(tests.result ?? "not_run").trim().toLowerCase();
  if (!TEST_RESULTS.includes(result)) throw new Error(`The test result is one of: ${TEST_RESULTS.join(", ")}.`);
  const classified = files == null ? null : classifyDeliveryTier(files);
  const asked = reviewTier == null || reviewTier === "" ? null : String(reviewTier).trim().toLowerCase();
  if (asked && asked !== "tier1" && asked !== "tier2") throw new Error("reviewTier is tier1 or tier2.");
  const tier = classified?.tier === "tier2" || asked === "tier2" ? "tier2" : "tier1";
  const reasons = [...new Set([...(classified?.reasons ?? []), ...cleanList(tierReasons, 40)])];
  const evidence = deliveryTier0(tier0, { commit, tests });
  return {
    taskId: taskIdOf(taskId),
    assignmentId: String(assignmentId),
    commit, // the field older readers know
    sha: commit,
    ...(branch ? { branch: String(branch).slice(0, 200) } : {}),
    tests: {
      command: tests.command ? String(tests.command).slice(0, 300) : null,
      result,
      untested: tests.untested ? String(tests.untested).slice(0, 500) : null,
    },
    reviewTier: tier,
    tierReasons: reasons,
    ...(evidence ? { tier0: evidence } : {}),
    ...(humanRequestedReview === true ? { humanRequestedReview: true } : {}),
    receipts: true,
  };
}

const REQUEST_KEY = /^[A-Za-z0-9_.:-]{1,96}$/;

const cleanList = (value, max = 20) =>
  (Array.isArray(value) ? value : value ? [value] : [])
    .map((item) => String(item ?? "").trim())
    .filter(Boolean)
    .slice(0, max);

const cleanSha = (value) => {
  const sha = String(value ?? "").trim().toLowerCase();
  return sha && FULL_SHA.test(sha) ? sha : sha || null;
};

/** Metadata for a builder asking to be assigned planned work. Not a formal assignment. */
export function assignmentRequestMetadata({
  proposedTaskId,
  planPhase = null,
  sha = null,
  tests = {},
  caveats = null,
  questionIds = [],
  requestKey = null,
  title = null,
} = {}) {
  const taskId = taskIdOf(proposedTaskId);
  const key = String(requestKey ?? "").trim() || `${taskId}:${cleanSha(sha) || "nosha"}`;
  if (!REQUEST_KEY.test(key)) throw new Error("A request key is 1-96 letters, digits, '.', '_', ':' or '-'.");
  const result = String(tests?.result ?? "").trim().toLowerCase();
  return {
    kind: "assignment_request",
    proposedTaskId: taskId,
    ...(planPhase ? { planPhase: String(planPhase).trim().slice(0, 80) } : {}),
    ...(cleanSha(sha) ? { sha: cleanSha(sha), commit: cleanSha(sha) } : {}),
    tests: {
      command: tests?.command ? String(tests.command).slice(0, 300) : null,
      result: TEST_RESULTS.includes(result) ? result : null,
      untested: tests?.untested ? String(tests.untested).slice(0, 500) : null,
    },
    ...(caveats ? { caveats: String(caveats).slice(0, 500) } : {}),
    questionIds: cleanList(questionIds),
    requestKey: key,
    ...(title ? { title: String(title).slice(0, 120) } : {}),
    state: "requested",
  };
}

/** Metadata for early WIP feedback. A preview is never a formal delivery. */
export function previewRequestMetadata({ taskId, sha = null, files = [], summary = null, tests = {} } = {}) {
  const result = String(tests?.result ?? "").trim().toLowerCase();
  return {
    kind: "preview_request",
    taskId: taskIdOf(taskId),
    ...(cleanSha(sha) ? { sha: cleanSha(sha), commit: cleanSha(sha) } : {}),
    files: cleanList(files, 40),
    ...(summary ? { summary: String(summary).slice(0, 500) } : {}),
    tests: {
      command: tests?.command ? String(tests.command).slice(0, 300) : null,
      result: TEST_RESULTS.includes(result) ? result : null,
      untested: tests?.untested ? String(tests.untested).slice(0, 500) : null,
    },
    preview: true,
    receipts: false,
  };
}

/** Metadata for a `review_decision` on exactly one delivery. Acceptance is not integration. */
export function decisionMetadata({ taskId, assignmentId, deliveryId, sha = null, verdict } = {}) {
  const v = String(verdict ?? "").trim().toLowerCase();
  const normalized = v === "approved" || v === "approve" || v === "accept" ? "accepted" : v === "rework" ? "changes_requested" : v;
  if (!REVIEW_VERDICTS.includes(normalized)) throw new Error(`A decision is one of: ${REVIEW_VERDICTS.join(", ")}.`);
  if (!assignmentId || !deliveryId) throw new Error("A decision names the assignment and the delivery it closes.");
  const commit = sha ? String(sha).trim().toLowerCase() : null;
  return {
    taskId: taskIdOf(taskId),
    assignmentId: String(assignmentId),
    deliveryId: String(deliveryId),
    ...(commit ? { sha: commit, commit } : {}),
    verdict: normalized,
    receipts: true,
  };
}

/**
 * Formats a message for LLM context injection.
 */
export function formatMessageForLLM(msg) {
  const senderBadge = msg.role ? `[${msg.sender.toUpperCase()} - ${msg.role.toUpperCase()}]` : `[${msg.sender.toUpperCase()}]`;
  const typeBadge = msg.type ? `(${msg.type.toUpperCase()})` : "";
  const header = `--- ${senderBadge} ${typeBadge} (${msg.timestamp}) ---`;

  let extra = "";
  if (msg.metadata?.branch) extra += `Branch: ${msg.metadata.branch}\n`;
  if (msg.metadata?.commit) extra += `Commit: ${msg.metadata.commit}\n`;
  if (msg.metadata?.changedFiles?.length) {
    extra += `Changed Files:\n  - ${msg.metadata.changedFiles.join("\n  - ")}\n`;
  }
  if (msg.metadata?.laneCheck) {
    extra += `Lane Check: ${msg.metadata.laneCheck.status}\n`;
  }

  return `${header}\n${extra ? extra + "\n" : ""}${msg.content}\n`;
}

// ── assignment wake eligibility (UP6-05, UP61-02) ───────────────────────────
//
// A wake is due for an open, non-superseded assignment when its assignee is
// not working on it yet:
//   * `assigned` with no received/started receipt, past the grace window;
//   * `changes_requested` whose review decision is unseen, past the grace window;
//   * `working` whose owner's presence and lastSignal have BOTH been silent for
//     at least `stuckWorkingMs` (default 3 minutes) and the owner is not
//     actively working another assignment.
// Cooldown (since the last real attempt) and max attempts (since the last
// verified_awake) cap nudges, so no IDE is ever spammed.

export const WAKE_GRACE_MS = 45_000;
export const WAKE_COOLDOWN_MS = 60_000;
export const WAKE_MAX_ATTEMPTS = 3;
export const WAKE_STUCK_WORKING_MS = 180_000;
/** An IDE with a tool still running is not stuck before 15 minutes (hooks speak only at tool edges). */
export const WAKE_TOOL_RUNNING_MS = 15 * 60_000;
export const WAKE_DEFAULTS = Object.freeze({
  graceMs: WAKE_GRACE_MS,
  cooldownMs: WAKE_COOLDOWN_MS,
  maxAttempts: WAKE_MAX_ATTEMPTS,
  stuckWorkingMs: WAKE_STUCK_WORKING_MS,
});

const WAKE_TARGET_STATES = new Set(["assigned", "changes_requested"]);
const WAKE_ACK_KINDS = new Set(["received", "started", "claimed"]);

const wakeTime = (value) => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === "string" && value.trim()) {
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : null;
  }
  return null;
};

/** Read message JSON files when a caller did not pass `ctx.messages`. */
function readMessagesForWake(ctx = {}) {
  const repoRoot = ctx.repoRoot ?? process.cwd();
  const dir = ctx.messagesDir ?? ctx.storageDir ?? join(repoRoot, ".delegator", "messages");
  if (!existsSync(dir)) return [];
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    try {
      const msg = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (msg && typeof msg === "object" && msg.sender && msg.receiver) out.push(msg);
    } catch {}
  }
  return out.sort((a, b) => (wakeTime(a.timestamp) ?? 0) - (wakeTime(b.timestamp) ?? 0) || String(a.id ?? "").localeCompare(String(b.id ?? "")));
}

/** Accept a summaries map, an event array, `{ byAgent }`, or fall back to disk. */
function wakeRecordMap(ctx, wakeRecords) {
  let raw = wakeRecords;
  if (raw instanceof Map) raw = Object.fromEntries(raw);
  if (raw && typeof raw === "object" && !Array.isArray(raw) && raw.byAgent && typeof raw.byAgent === "object") raw = raw.byAgent;
  if (Array.isArray(raw)) {
    const byAgent = {};
    for (const ev of raw) {
      const who = String(ev?.agent ?? "").trim().toLowerCase();
      if (!who) continue;
      (byAgent[who] ??= []).push(ev);
    }
    return Object.fromEntries(Object.entries(byAgent).map(([who, events]) => [who, summarizeWakeEvents(who, events)]));
  }
  if (raw && typeof raw === "object" && Object.keys(raw).length > 0) return raw;
  try {
    return wakeSummaries(ctx);
  } catch {
    return {};
  }
}

/** Shape a supplied wake record (summary, event array or lastWake) for gating. */
function wakeRecordOf(agent, raw) {
  if (!raw) return { attempts: 0, lastWakeAt: null, state: null };
  if (Array.isArray(raw)) {
    const s = summarizeWakeEvents(agent, raw);
    return { attempts: s.attempts, lastWakeAt: wakeTime(s.lastWakeAt), state: s.state };
  }
  if (typeof raw !== "object") return { attempts: 0, lastWakeAt: null, state: null };
  if (Array.isArray(raw.events)) {
    const s = summarizeWakeEvents(agent, raw.events);
    return { attempts: s.attempts, lastWakeAt: wakeTime(s.lastWakeAt), state: s.state };
  }
  if (raw.lastWake && typeof raw.lastWake === "object" && raw.attempts === undefined && raw.lastWakeAt === undefined) {
    return wakeRecordOf(agent, raw.lastWake);
  }
  const attempts = Number(raw.attempts);
  const hasLastWakeAt = Object.prototype.hasOwnProperty.call(raw, "lastWakeAt");
  const lastWakeAt = wakeTime(
    hasLastWakeAt ? raw.lastWakeAt : raw.lastAttemptAt ?? raw.at ?? raw.lastEvent?.at ?? raw.lastEventAt ?? raw.lastWake?.at,
  );
  return {
    attempts: Number.isFinite(attempts) && attempts > 0 ? Math.floor(attempts) : 0,
    lastWakeAt,
    state: raw.state ?? raw.lastState ?? raw.lastEvent?.state ?? null,
  };
}

function wakeRecordFor(map, agent, assignmentId, taskId = null) {
  const who = String(agent ?? "").trim().toLowerCase();
  const candidates = [];
  if (who && map[who]) candidates.push(map[who]);
  if (assignmentId && map[assignmentId]) candidates.push(map[assignmentId]);
  if (taskId && map[taskId]) candidates.push(map[taskId]);
  if (!candidates.length) {
    const key = Object.keys(map).find((k) => k.toLowerCase() === who);
    if (key) candidates.push(map[key]);
  }
  for (const raw of candidates) {
    const rec = wakeRecordOf(who, raw);
    if (rec.attempts > 0 || rec.lastWakeAt !== null || rec.state) return rec;
  }
  // A bare summary (`{ lastWakeAt, attempts }`) or a single `lastWake` object.
  if (!Array.isArray(map)) {
    const single = wakeRecordOf(who, map);
    if (single.attempts > 0 || single.lastWakeAt !== null || single.state) return single;
  }
  return { attempts: 0, lastWakeAt: null, state: null };
}

/**
 * Filter already-resolved assignment states to those that need a wake now.
 * Pure apart from reading presence/seen/wake records for `ctx`; returns full
 * state rows (oldest waiting first) augmented with the wake decision fields,
 * at most one row per agent so one wake turn serves every task that IDE has.
 */
export function wakeEligibility(
  states = [],
  ctx = {},
  {
    now = Date.now(),
    graceMs = WAKE_GRACE_MS,
    cooldownMs = WAKE_COOLDOWN_MS,
    maxAttempts = WAKE_MAX_ATTEMPTS,
    stuckWorkingMs = WAKE_STUCK_WORKING_MS,
    wakeRecords = {},
  } = {},
) {
  const at = wakeTime(now) ?? Date.now();
  const grace = Math.max(0, wakeTime(graceMs) ?? WAKE_GRACE_MS);
  const cooldown = Math.max(0, wakeTime(cooldownMs) ?? WAKE_COOLDOWN_MS);
  const stuck = Math.max(0, wakeTime(stuckWorkingMs) ?? WAKE_STUCK_WORKING_MS);
  const capRaw = Number(maxAttempts);
  const cap = Number.isFinite(capRaw) ? Math.max(0, Math.floor(capRaw)) : WAKE_MAX_ATTEMPTS;
  const list = (Array.isArray(states) ? states : []).filter(Boolean);
  const wakes = wakeRecordMap(ctx, wakeRecords);
  const manifestAgents =
    ctx.manifest && typeof ctx.manifest === "object" && ctx.manifest.agents && typeof ctx.manifest.agents === "object" ? ctx.manifest.agents : null;

  // Presence is read once per agent for both active-working detection and the
  // stuck-working silence check.
  const presenceCache = new Map();
  const presenceFor = (agent) => {
    if (!presenceCache.has(agent)) {
      let presence = null;
      try {
        presence = presenceOf(ctx, agent, { now: at });
      } catch {
        presence = null;
      }
      presenceCache.set(agent, presence);
    }
    return presenceCache.get(agent);
  };
  const lastSignalAtOf = (s) => wakeTime(s.lastSignal?.at ?? s.turn?.startedAt ?? s.receivedAt ?? s.assignedAt);
  const stuckFor = (presence) => (presence?.state === "working" && presence.doing ? Math.max(stuck, WAKE_TOOL_RUNNING_MS) : stuck);

  // An IDE actively executing (or starting) a turn is not woken on top of
  // itself. A `working` assignment only counts as active while its own last
  // signal or its owner's presence is fresh; once both are silent for
  // `stuckWorkingMs` it becomes a stuck-working wake candidate instead.
  const activeAgents = new Set();
  for (const s of list) {
    if (s.superseded) continue;
    const who = String(s.agent ?? "").trim().toLowerCase();
    if (!who) continue;
    if (s.state === "starting") {
      activeAgents.add(who);
      continue;
    }
    if (s.state !== "working") continue;
    const presence = presenceFor(who);
    const effectiveStuck = stuckFor(presence);
    const signalAt = lastSignalAtOf(s);
    const signalRecent = signalAt !== null && at - signalAt < effectiveStuck;
    const presenceAt = wakeTime(presence?.at);
    const presenceRecent = presenceAt !== null && at - presenceAt < effectiveStuck;
    if (signalRecent || presenceRecent) activeAgents.add(who);
  }

  const due = [];
  for (const s of list) {
    if (s.superseded || !s.assignmentId) continue;
    const isWorking = s.state === "working";
    if (!isWorking && !WAKE_TARGET_STATES.has(s.state)) continue;
    const agent = String(s.agent ?? "").trim().toLowerCase();
    if (!agent) continue;
    if (manifestAgents && !manifestAgents[agent]) continue;
    // The owner is actively working (or starting) some assignment: leave every
    // task for that IDE alone, including an older working one.
    if (activeAgents.has(agent)) continue;

    const presence = presenceFor(agent);
    // Legacy active-working skip for unseen/rework tasks: a reported working
    // presence means the IDE is busy even without a tracked working assignment.
    if (!isWorking && presence?.state === "working") continue;

    const history = Array.isArray(s.history) ? s.history : [];
    let refMs = null;
    let wakeReason = null;
    let threshold = grace;
    if (isWorking) {
      // Both presence and lastSignal must be silent for stuckWorkingMs: the
      // most recent sign of life from either source must be old enough.
      // A running tool keeps the IDE active for at least 15 minutes, because
      // hooks only speak before and after a tool.
      const effectiveStuck = stuckFor(presence);
      const signalAt = lastSignalAtOf(s);
      const presenceAt = wakeTime(presence?.at);
      const lastActivity = Math.max(signalAt ?? Number.NEGATIVE_INFINITY, presenceAt ?? Number.NEGATIVE_INFINITY);
      refMs = Number.isFinite(lastActivity) ? lastActivity : wakeTime(s.assignedAt);
      if (refMs === null) continue;
      if (at - refMs < effectiveStuck) continue;
      wakeReason = "stuck_working";
      threshold = effectiveStuck;
    } else if (s.state === "assigned") {
      // No received/started receipt yet; state "assigned" already implies it,
      // and the explicit check keeps a malformed state from being nudged.
      if (history.some((h) => h && (h.kind === "received" || h.kind === "started"))) continue;
      refMs = wakeTime(s.assignedAt);
      wakeReason = "assigned_unseen";
    } else {
      const decision = s.latestDelivery?.decision ?? null;
      const decisionId = decision?.decisionId ?? null;
      if (decisionId && seenAt(ctx, decisionId, agent)) continue;
      const decidedMs = wakeTime(decision?.at ?? s.lastSignal?.at ?? s.assignedAt);
      const acknowledged = history.some(
        (h) => h && WAKE_ACK_KINDS.has(h.kind) && (wakeTime(h.at) ?? 0) > (decidedMs ?? 0),
      );
      if (acknowledged) continue;
      refMs = decidedMs;
      wakeReason = "changes_requested_unseen";
    }
    if (refMs === null) continue;
    if (at - refMs < threshold) continue;

    const rec = wakeRecordFor(wakes, agent, s.assignmentId, s.taskId);
    if (cap <= rec.attempts) continue;
    if (rec.lastWakeAt !== null && at - rec.lastWakeAt < cooldown) continue;

    due.push({
      ...s,
      wakeReason,
      wakeReferenceAt: new Date(refMs).toISOString(),
      wakeDueAt: new Date(refMs + threshold).toISOString(),
      wakeAttempts: rec.attempts,
      maxWakeAttempts: cap,
      lastWakeAt: rec.lastWakeAt !== null ? new Date(rec.lastWakeAt).toISOString() : null,
      nextWakeAt: rec.lastWakeAt !== null ? new Date(rec.lastWakeAt + cooldown).toISOString() : null,
      wakeGraceMs: grace,
      wakeCooldownMs: cooldown,
      wakeStuckWorkingMs: isWorking ? threshold : stuck,
    });
  }

  due.sort(
    (a, b) =>
      (wakeTime(a.wakeReferenceAt) ?? 0) - (wakeTime(b.wakeReferenceAt) ?? 0) ||
      String(a.assignmentId).localeCompare(String(b.assignmentId)),
  );
  const onePerAgent = new Set();
  return due.filter((a) => {
    const who = String(a.agent).trim().toLowerCase();
    if (onePerAgent.has(who)) return false;
    onePerAgent.add(who);
    return true;
  });
}

/**
 * Assignments that need a wake now, with manifest-aware receipt states.
 *
 * Uses pre-resolved `ctx.states` when supplied; otherwise builds the snapshot
 * from `ctx.messages` or the persisted message folder. `wakeRecords` accepts
 * the map from `wakeSummaries(ctx)`, an event array from `readWakeEvents(ctx)`,
 * or is left empty to read the persisted wake history.
 */
export function assignmentsNeedingWake(
  ctx = {},
  {
    now = Date.now(),
    graceMs = WAKE_GRACE_MS,
    cooldownMs = WAKE_COOLDOWN_MS,
    maxAttempts = WAKE_MAX_ATTEMPTS,
    stuckWorkingMs = WAKE_STUCK_WORKING_MS,
    wakeRecords = {},
  } = {},
) {
  const at = wakeTime(now) ?? Date.now();
  let states = Array.isArray(ctx.states) ? ctx.states : Array.isArray(ctx.assignments) ? ctx.assignments : null;
  if (!states) {
    const repoRoot = ctx.repoRoot ?? process.cwd();
    states = buildAssignmentsSnapshot({
      repoRoot,
      storageDir: ctx.storageDir ?? null,
      dir: ctx.receiptsDir ?? null,
      messages: Array.isArray(ctx.messages) ? ctx.messages : readMessagesForWake(ctx),
      lead: ctx.lead ?? null,
      now: at,
      canDecide: typeof ctx.canDecide === "function" ? ctx.canDecide : null,
    }).assignments;
  }
  return wakeEligibility(states, ctx, { now: at, graceMs, cooldownMs, maxAttempts, stuckWorkingMs, wakeRecords });
}
