/**
 * Assignment receipts — what happened to one concrete assignment, and the proof.
 *
 * An assignment is a `task_assign` message addressed to one agent and carrying
 * `metadata.taskId`. Its id is the message id. What happens to it afterwards is
 * a list of events, each from exactly one place:
 *
 *   received, declined, start_requested, started, start_unconfirmed,
 *   intervention, released, turn_completed, cancelled
 *       → written here, one file per event, in `.delegator/receipts/`;
 *   claimed, delivered, decided
 *       → read from the structured `task_claim` / `review_request` /
 *         `review_decision` messages, so the bus stays their only record;
 *   integrated
 *       → asked of git when a snapshot is built.
 *
 * A stored event's file name is its id, and the file is created exclusively.
 * Recording an event twice is therefore a no-op from any process, and reserving
 * a turn start is atomic: of two instances, a reconnect, or the same message
 * delivered twice, exactly one reservation wins.
 *
 * Reading never changes anything: a snapshot is a pure function of the
 * messages, the receipt files and git.
 */

import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stamp } from "./store.mjs";

/** Event kinds stored as receipt files. */
export const RECEIPT_KINDS = Object.freeze([
  "received",
  "queued",
  "declined",
  "start_requested",
  "started",
  "start_unconfirmed",
  "intervention",
  "released",
  "turn_completed",
  "transferred",
  "cancelled",
]);
const STORED = new Set(RECEIPT_KINDS);

export const ASSIGNMENT_STATES = Object.freeze([
  "assigned",
  "received",
  "starting",
  "working",
  "unconfirmed",
  "needs_intervention",
  "delivered",
  "changes_requested",
  "accepted",
  "integrated",
  "transferred",
  "cancelled",
]);

export const VERDICTS = Object.freeze({ ACCEPTED: "accepted", CHANGES_REQUESTED: "changes_requested" });

/** Who can move an assignment forward. */
export const WAITING_ON = Object.freeze({ AGENT: "agent", LEAD: "lead", OWNER: "owner" });

const ID_RE = /^[A-Za-z0-9_.-]{1,96}$/;
const SHA_RE = /^[0-9a-f]{4,40}$/i;
const HALF_WRITTEN_MS = 10_000;
const DEFAULT_GRACE_MS = 60_000;
const TERMINAL = new Set(["integrated", "cancelled", "transferred"]);

// ── storage ──────────────────────────────────────────────────────────────────

export function receiptsDir({ repoRoot = process.cwd(), storageDir = null } = {}) {
  return join(storageDir ? dirname(storageDir) : join(repoRoot, ".delegator"), "receipts");
}

const cleanSuffix = (s) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);

export function eventIdFor(assignmentId, kind, suffix = "") {
  const tail = cleanSuffix(suffix);
  return `${assignmentId}__${kind}${tail ? `__${tail}` : ""}`;
}

/** Create `path` holding `content` only if nothing is there yet. True when this call created it. */
function createExclusive(path, content) {
  const tmp = join(dirname(path), `.tmp-${process.pid}-${randomUUID().slice(0, 8)}`);
  writeFileSync(tmp, content, "utf8");
  try {
    linkSync(tmp, path); // atomic, and refuses an existing name
    return true;
  } catch (err) {
    if (err.code === "EEXIST") return false;
    // A filesystem without hard links: exclusive create, then write.
    try {
      writeFileSync(path, content, { encoding: "utf8", flag: "wx" });
      return true;
    } catch (err2) {
      if (err2.code === "EEXIST") return false;
      throw err2;
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch {}
  }
}

function readEventFile(path) {
  try {
    const ev = JSON.parse(readFileSync(path, "utf8"));
    return ev && typeof ev === "object" && ev.eventId && ev.assignmentId && ev.kind ? ev : null;
  } catch {
    return null; // half-written or broken; readReceipts decides whether to wait for it
  }
}

/** Plain JSON data only, bounded, so a receipt can never carry a transcript. */
function boundedData(value, depth = 0) {
  if (value == null) return null;
  if (typeof value === "string") return value.slice(0, 500);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (depth >= 3) return null;
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => boundedData(v, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 30)) {
      const clean = boundedData(v, depth + 1);
      if (clean !== null && clean !== undefined) out[k] = clean;
    }
    return out;
  }
  return null;
}

/**
 * Record one event for one assignment. Recording the same event again — same
 * assignment, kind and suffix — changes nothing and reports `duplicate: true`.
 */
export function recordReceipt({
  repoRoot,
  storageDir = null,
  dir = null,
  assignmentId,
  kind,
  suffix = "",
  by = null,
  instanceId = null,
  source = null,
  data = {},
  at = null,
} = {}) {
  if (!ID_RE.test(String(assignmentId || ""))) throw new Error(`Invalid assignment id '${assignmentId}'`);
  if (!STORED.has(kind)) throw new Error(`Unknown receipt kind '${kind}'. Use one of: ${RECEIPT_KINDS.join(", ")}`);
  const folder = dir || receiptsDir({ repoRoot, storageDir });
  mkdirSync(folder, { recursive: true });

  const eventId = eventIdFor(assignmentId, kind, suffix);
  const event = {
    eventId,
    assignmentId,
    kind,
    at: new Date(at || stamp()).toISOString(),
    by: by ? String(by).trim().toLowerCase().slice(0, 40) : null,
    instanceId: instanceId ? String(instanceId).slice(0, 120) : null,
    source: source ? String(source).slice(0, 40) : null,
    data: boundedData(data) || {},
  };
  const path = join(folder, `${eventId}.json`);
  if (createExclusive(path, JSON.stringify(event, null, 2))) return { recorded: true, duplicate: false, event };
  return { recorded: false, duplicate: true, event: readEventFile(path) || event };
}

const timeOf = (iso) => {
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : 0;
};
const byAt = (a, b) => timeOf(a.at) - timeOf(b.at) || String(a.eventId).localeCompare(String(b.eventId));

/** Every stored event (optionally for one assignment), oldest first. Safe to call after a reconnect. */
export function readReceipts({ repoRoot, storageDir = null, dir = null, assignmentId = null } = {}) {
  const folder = dir || receiptsDir({ repoRoot, storageDir });
  if (!existsSync(folder)) return [];
  const prefix = assignmentId ? `${assignmentId}__` : null;
  const out = [];
  let names = [];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  for (const name of names) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    if (prefix && !name.startsWith(prefix)) continue;
    const path = join(folder, name);
    const ev = readEventFile(path);
    if (ev) {
      out.push(ev);
      continue;
    }
    // Still being written by another process: a later read gets it.
    try {
      if (Date.now() - statSync(path).mtimeMs < HALF_WRITTEN_MS) continue;
    } catch {}
  }
  return out.sort(byAt);
}

// ── assignments, from messages ───────────────────────────────────────────────

export function normalizeTaskId(value) {
  const id = String(value ?? "").trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9_.-]{0,31}$/.test(id) ? id : null;
}

export function normalizeVerdict(value) {
  const v = String(value ?? "").trim().toLowerCase();
  // "merged" and "approved" were used for acceptance before. Acceptance is
  // not integration: git decides that.
  if (["accepted", "approved", "approve", "accept", "merged", "lgtm"].includes(v)) return VERDICTS.ACCEPTED;
  if (["changes_requested", "changes", "rework", "rejected", "reject", "request_changes"].includes(v)) {
    return VERDICTS.CHANGES_REQUESTED;
  }
  return null;
}

const normalizeSha = (value) => {
  const sha = String(value ?? "").trim().toLowerCase();
  return SHA_RE.test(sha) ? sha : null;
};

const sameSha = (a, b) => Boolean(a && b && (a.startsWith(b) || b.startsWith(a)));

function titleOf(content, taskId) {
  const first =
    String(content || "")
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*/, "").trim())
      .find(Boolean) || taskId;
  const stripped = first.replace(new RegExp(`^${taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[—:–-]?\\s*`, "i"), "").trim();
  const title = stripped || first;
  return title.length > 96 ? `${title.slice(0, 95)}…` : title;
}

/**
 * The assignment a `task_assign` message makes, or null when it is not a
 * structured one. Structured means `metadata.receipts === true` (set by
 * `delegator assign` and the MCP tools) plus a task id and one addressee, so
 * older messages keep meaning exactly what they meant.
 */
export function assignmentFromMessage(msg) {
  if (!msg || msg.type !== "task_assign" || msg.metadata?.receipts !== true) return null;
  const taskId = normalizeTaskId(msg.metadata?.taskId);
  const agent = String(msg.receiver || "").trim().toLowerCase();
  if (!taskId || !agent || agent === "all" || agent === "*") return null;
  if (!ID_RE.test(String(msg.id || ""))) return null;
  const revision = Number.parseInt(msg.metadata?.revision, 10);
  return {
    assignmentId: msg.id,
    taskId,
    revision: Number.isFinite(revision) && revision > 0 ? revision : 1,
    agent,
    assignedBy: String(msg.sender || "").trim().toLowerCase(),
    assignedAt: msg.timestamp,
    title: titleOf(msg.content, taskId),
    threadId: msg.metadata?.threadId ? String(msg.metadata.threadId).slice(0, 120) : null,
    recoveryFrom: msg.metadata?.recoveryFrom && typeof msg.metadata.recoveryFrom === "object" ? msg.metadata.recoveryFrom : null,
    track: /^[a-z0-9][a-z0-9_-]{0,23}$/.test(String(msg.metadata?.track ?? "")) ? String(msg.metadata.track) : "main",
    files: Array.isArray(msg.metadata?.files) ? msg.metadata.files.map(String).slice(0, 60) : [],
  };
}

/** Structured assignments in a message history, oldest first. */
export function listAssignments(messages = []) {
  const out = [];
  for (const msg of messages) {
    const a = assignmentFromMessage(msg);
    if (a) out.push(a);
  }
  return out.sort((a, b) => timeOf(a.assignedAt) - timeOf(b.assignedAt));
}

/** A builder's request for planned work. Visible, never accepted as a delivery. */
export function assignmentRequestFromMessage(msg) {
  if (!msg || (msg.type !== "assignment_request" && msg.metadata?.kind !== "assignment_request")) return null;
  const proposedTaskId = normalizeTaskId(msg.metadata?.proposedTaskId || msg.metadata?.taskId);
  const agent = String(msg.sender || "").trim().toLowerCase();
  if (!proposedTaskId || !agent || !ID_RE.test(String(msg.id || ""))) return null;
  return {
    requestId: msg.id,
    proposedTaskId,
    planPhase: msg.metadata?.planPhase ? String(msg.metadata.planPhase) : null,
    agent,
    title: msg.metadata?.title || titleOf(msg.content, proposedTaskId),
    sha: normalizeSha(msg.metadata?.sha || msg.metadata?.commit),
    tests: normalizeTests(msg.metadata?.tests),
    caveats: msg.metadata?.caveats ? String(msg.metadata.caveats) : null,
    questionIds: Array.isArray(msg.metadata?.questionIds) ? msg.metadata.questionIds.map(String) : [],
    requestKey: msg.metadata?.requestKey ? String(msg.metadata.requestKey) : `${proposedTaskId}:${normalizeSha(msg.metadata?.sha) || "nosha"}`,
    askedAt: msg.timestamp,
    content: String(msg.content || ""),
    state: "requested",
  };
}

export function previewRequestFromMessage(msg) {
  if (!msg || (msg.type !== "preview_request" && msg.metadata?.kind !== "preview_request")) return null;
  const taskId = normalizeTaskId(msg.metadata?.taskId);
  const agent = String(msg.sender || "").trim().toLowerCase();
  if (!taskId || !agent || !ID_RE.test(String(msg.id || ""))) return null;
  return {
    previewId: msg.id,
    taskId,
    agent,
    sha: normalizeSha(msg.metadata?.sha || msg.metadata?.commit),
    files: Array.isArray(msg.metadata?.files) ? msg.metadata.files.map(String) : [],
    summary: msg.metadata?.summary ? String(msg.metadata.summary) : String(msg.content || ""),
    tests: normalizeTests(msg.metadata?.tests),
    askedAt: msg.timestamp,
    preview: true,
  };
}

function resolutionOf(messages, requestId) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.metadata?.kind !== "assignment_resolution") continue;
    const ids = Array.isArray(msg.metadata?.requestIds) ? msg.metadata.requestIds : [];
    if (ids.includes(requestId)) {
      return {
        action: msg.metadata.action || null,
        taskId: msg.metadata.taskId || null,
        assignmentId: msg.metadata.assignmentId || null,
        reason: msg.metadata.reason || null,
        at: msg.timestamp,
        by: String(msg.sender || "").toLowerCase(),
      };
    }
  }
  return null;
}

/** Open and resolved assignment requests, oldest first. */
export function listAssignmentRequests(messages = []) {
  const out = [];
  for (const msg of messages) {
    const req = assignmentRequestFromMessage(msg);
    if (!req) continue;
    const resolved = resolutionOf(messages, req.requestId);
    out.push(resolved ? { ...req, state: resolved.action === "decline" ? "declined" : "resolved", resolution: resolved } : req);
  }
  return out.sort((a, b) => timeOf(a.askedAt) - timeOf(b.askedAt));
}

export function listPreviewRequests(messages = []) {
  return messages.map(previewRequestFromMessage).filter(Boolean);
}

export function openAssignmentRequest(messages, { agent, proposedTaskId, sha = null, requestKey = null } = {}) {
  const who = String(agent || "").trim().toLowerCase();
  const task = normalizeTaskId(proposedTaskId);
  const key = requestKey || (task ? `${task}:${normalizeSha(sha) || "nosha"}` : null);
  return listAssignmentRequests(messages).find((r) => r.state === "requested" && r.agent === who && (key ? r.requestKey === key : r.proposedTaskId === task)) || null;
}

/**
 * Which assignment a later message is about: its `metadata.assignmentId`, or
 * else the newest assignment of `metadata.taskId` to `agent` made before it.
 */
export function resolveAssignment(assignments, { assignmentId = null, taskId = null, agent = null, before = null } = {}) {
  if (assignmentId) return assignments.find((a) => a.assignmentId === assignmentId) || null;
  const task = normalizeTaskId(taskId);
  const who = String(agent || "").trim().toLowerCase();
  if (!task || !who) return null;
  const limit = before ? timeOf(before) : Infinity;
  let found = null;
  for (const a of assignments) {
    if (a.taskId === task && a.agent === who && timeOf(a.assignedAt) <= limit) found = a;
  }
  return found;
}

/**
 * Events carried by structured messages: claims, deliveries and decisions.
 * Their ids derive from the message id, so they never duplicate a stored one.
 *
 * A decision counts only from someone allowed to close the review
 * (`canDecide(sender, assignment, message)`); an agent never accepts its own delivery.
 */
export function eventsFromMessages(messages = [], assignments = listAssignments(messages), { canDecide = null } = {}) {
  const events = [];
  for (const msg of messages) {
    const meta = msg?.metadata || {};
    const sender = String(msg?.sender || "").trim().toLowerCase();
    const receiver = String(msg?.receiver || "").trim().toLowerCase();

    if (msg?.type === "task_claim") {
      const a = resolveAssignment(assignments, { assignmentId: meta.assignmentId, taskId: meta.taskId, agent: sender, before: msg.timestamp });
      if (!a || a.agent !== sender) continue;
      events.push({
        eventId: `${a.assignmentId}__claimed__${msg.id}`,
        assignmentId: a.assignmentId,
        kind: "started",
        at: msg.timestamp,
        by: sender,
        source: "bus",
        data: { via: "claim", messageId: msg.id, attempt: null },
      });
    }

    if (msg?.type === "review_request") {
      const a = resolveAssignment(assignments, { assignmentId: meta.assignmentId, taskId: meta.taskId, agent: sender, before: msg.timestamp });
      if (!a || a.agent !== sender) continue;
      events.push({
        eventId: `${a.assignmentId}__delivered__${msg.id}`,
        assignmentId: a.assignmentId,
        kind: "delivered",
        at: msg.timestamp,
        by: sender,
        source: "bus",
        data: {
          deliveryId: msg.id,
          sha: normalizeSha(meta.sha || meta.commit),
          branch: meta.branch ? String(meta.branch).slice(0, 200) : null,
          tests: normalizeTests(meta.tests),
        },
      });
    }

    if (msg?.type === "review_decision") {
      const verdict = normalizeVerdict(meta.verdict);
      if (!verdict) continue; // a comment, not a decision
      // A decision is addressed to the agent who delivered.
      const a = resolveAssignment(assignments, { assignmentId: meta.assignmentId, taskId: meta.taskId, agent: receiver, before: msg.timestamp });
      if (!a || sender === a.agent) continue;
      if (canDecide && !canDecide(sender, a, msg)) continue;
      events.push({
        eventId: `${a.assignmentId}__decided__${msg.id}`,
        assignmentId: a.assignmentId,
        kind: "decided",
        at: msg.timestamp,
        by: sender,
        source: "bus",
        data: {
          decisionId: msg.id,
          deliveryId: meta.deliveryId ? String(meta.deliveryId) : null,
          sha: normalizeSha(meta.sha || meta.commit),
          verdict,
        },
      });
    }
  }
  return events;
}

export function normalizeTests(tests) {
  if (!tests || typeof tests !== "object") return null;
  const result = String(tests.result || "").trim().toLowerCase();
  return {
    command: tests.command ? String(tests.command).slice(0, 300) : null,
    result: ["passed", "failed", "not_run"].includes(result) ? result : null,
    untested: tests.untested ? String(tests.untested).slice(0, 500) : null,
  };
}

// ── the reducer ──────────────────────────────────────────────────────────────

const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const short = (sha) => (sha ? sha.slice(0, 7) : "no SHA");

function signalFor(ev, state) {
  const sha = ev.data?.sha ? short(ev.data.sha) : null;
  switch (ev.kind) {
    case "received":
      return ev.source === "connector" ? "The connector received the assignment" : "The agent read the assignment";
    case "queued":
      return "Queued behind another turn in the same conversation";
    case "declined":
      return "Auto-start refused";
    case "start_requested":
      return "Turn start requested";
    case "started":
      if (ev.data?.via === "claim") return "The agent claimed the task";
      if (ev.source === "connector") return ev.data?.via === "reconcile" ? "The executor's turn was found after a lost reply" : "The executor confirmed the start";
      return "The agent confirmed the start";
    case "start_unconfirmed":
      return "Start requested, confirmation lost";
    case "intervention":
      return "Needs the owner";
    case "released":
      return "The owner allowed another start";
    case "turn_completed":
      return `Turn ${ev.data?.status || "ended"}`;
    case "delivered":
      return `Delivered for review @ ${sha || "no SHA"}`;
    case "decided":
      return ev.data?.verdict === VERDICTS.ACCEPTED ? `Review accepted @ ${sha || short(state?.latestDelivery?.sha)}` : `Changes requested @ ${sha || short(state?.latestDelivery?.sha)}`;
    case "integrated":
      return `Integrated @ ${sha} (seen in git)`;
    case "transferred":
      return `Transferred to ${ev.data?.toAgent || "another co-leader"}${ev.data?.reason ? ` (${ev.data.reason})` : ""}`;
    case "cancelled":
      return "Cancelled";
    default:
      return ev.kind;
  }
}

function apply(s, ev) {
  const d = ev.data || {};
  const attempt = Number.isFinite(d.attempt) ? d.attempt : null;
  const current = attempt === null || attempt === s.attempt;
  s.lastSignal = { kind: ev.kind, at: ev.at, by: ev.by, source: ev.source || null, text: signalFor(ev, s) };
  s.history.push({ kind: ev.kind, at: ev.at, by: ev.by, source: ev.source || null, eventId: ev.eventId });

  if ((s.state === "cancelled" || s.state === "transferred") && ev.kind !== "integrated") return;

  switch (ev.kind) {
    case "received":
      s.receivedAt ||= ev.at;
      if (s.state === "assigned") s.state = "received";
      break;
    case "queued":
      if (!current) break;
      s.queuedBehind = { assignmentId: d.behind || null, taskId: d.behindTaskId || null };
      break;
    case "declined":
      if (!current) break;
      s.state = "needs_intervention";
      s.reason = d.reason || "declined";
      s.reasonDetail = d.detail || null;
      break;
    case "start_requested":
      if (!current) break;
      s.state = "starting";
      s.turn = { clientId: d.clientId || null, threadId: d.threadId || null, connector: d.connector || null, requestedAt: ev.at };
      break;
    case "started":
      // A claim carries no attempt: the agent saying "I'm on it" counts
      // whichever way the work reached it, including after the owner stepped in.
      if (!current) break;
      s.turn = {
        ...(s.turn || {}),
        turnId: d.turnId || s.turn?.turnId || null,
        threadId: d.threadId || s.turn?.threadId || null,
        startedAt: s.turn?.startedAt || ev.at,
        via: d.via || ev.source || null,
        confirmedBy: ev.source === "connector" ? "executor" : "agent",
      };
      s.queuedBehind = null;
      if (["assigned", "received", "starting", "unconfirmed", "needs_intervention"].includes(s.state)) {
        s.state = "working";
        s.reason = null;
        s.reasonDetail = null;
      }
      break;
    case "start_unconfirmed":
      if (!current) break;
      if (s.state === "starting") s.state = "unconfirmed";
      break;
    case "intervention":
      if (!current) break;
      // Written in its name, but it isn't certain by whom. What was certain already stays so.
      s.unsure = Boolean(d.unsure) && (s.unsure || s.state !== "needs_intervention");
      s.state = "needs_intervention";
      s.reason = d.reason || "intervention";
      s.reasonDetail = d.detail || null;
      break;
    case "released":
      if (attempt !== null && attempt !== s.attempt) break;
      s.attempt += 1;
      s.state = s.receivedAt ? "received" : "assigned";
      s.reason = null;
      s.reasonDetail = null;
      s.turn = null;
      break;
    case "turn_completed":
      if (s.turn && (!d.turnId || !s.turn.turnId || s.turn.turnId === d.turnId)) {
        s.turn.status = d.status || "completed";
        s.turn.completedAt = ev.at;
        if (Number.isFinite(d.declinedApprovals)) s.turn.declinedApprovals = d.declinedApprovals;
        if (Number.isFinite(d.durationMs)) s.turn.durationMs = d.durationMs;
      }
      break;
    case "delivered": {
      const delivery = { deliveryId: d.deliveryId, sha: d.sha || null, branch: d.branch || null, tests: d.tests || null, at: ev.at, by: ev.by, decisions: [] };
      s.deliveries.push(delivery);
      s.latestDelivery = delivery;
      s.state = "delivered";
      s.reason = null;
      s.reasonDetail = null;
      break;
    }
    case "decided": {
      const target = d.deliveryId
        ? s.deliveries.find((x) => x.deliveryId === d.deliveryId)
        : s.latestDelivery; // the newest delivery made before this decision
      const decision = { decisionId: d.decisionId, verdict: d.verdict, sha: d.sha || null, at: ev.at, by: ev.by };
      if (!target) {
        s.orphanDecisions.push(decision);
        break;
      }
      if (decision.sha && target.sha && !sameSha(decision.sha, target.sha)) {
        decision.shaMismatch = true; // the lead reviewed another commit than the one delivered
      }
      target.decisions.push(decision);
      target.decision = decision;
      if (target !== s.latestDelivery) {
        decision.stale = true; // about a superseded delivery: kept, but it moves nothing
        break;
      }
      if (decision.shaMismatch) break;
      s.state = d.verdict === VERDICTS.ACCEPTED ? "accepted" : "changes_requested";
      break;
    }
    case "integrated":
      s.integrated = { sha: d.sha, ref: d.ref || null, at: ev.at };
      if (s.state === "accepted" && sameSha(d.sha, s.latestDelivery?.sha)) s.state = "integrated";
      break;
    case "transferred":
      s.state = "transferred";
      s.transferredTo = {
        agent: d.toAgent || null,
        reason: d.reason || null,
        movedLanes: Array.isArray(d.movedLanes) ? d.movedLanes : [],
        at: ev.at,
      };
      break;
    case "cancelled":
      s.state = "cancelled";
      break;
    default:
      break;
  }
}

// Next steps carry no running age ("after 7 min"): the last signal's time says
// how long, and text that changes every minute would be re-announced to screen
// readers every minute for nothing.
const DECLINE_TEXT = {
  no_permission: (A, a) => `Auto-start is not allowed for ${A}. Next: open the task in ${A}'s IDE, or allow it with \`delegator consent grant ${a} --thread=<id>\`.`,
  paused: (A, a) => `Auto-start for ${A} is paused. Next: \`delegator consent resume ${a}\`, or open the task in ${A}'s IDE.`,
  revoked: (A) => `Auto-start for ${A} was revoked. Next: open the task in ${A}'s IDE.`,
  wrong_project: (A) => `${A} may only auto-start in another project. Next: open the task in ${A}'s IDE.`,
  no_thread: (A, a) => `No conversation is authorized for ${A}. Next: \`delegator consent grant ${a} --thread=<id>\`, or open the task in the IDE.`,
  wrong_thread: (A) => `The assignment names a different conversation than the one ${A} may start in. Next: open the task in the right thread.`,
  ide_cannot_start: (A) => `${A}'s IDE cannot start the turn from here. Next: open the task in ${A}'s IDE.`,
  assigned_before_permission: (A) => `Assigned before auto-start was allowed for ${A}, so it will not start by itself. Next: open it in the IDE or assign it again.`,
  start_unconfirmed: (A, a, s) =>
    `The start was requested but never confirmed, and no matching turn was found. Next: check ${A}'s conversation, then \`delegator receipts release ${s.assignmentId}\` to allow one more start.`,
  start_failed: (A, a, s) => `${A}'s IDE refused to start the turn${s.reasonDetail ? ` (${s.reasonDetail})` : ""}. Next: open the task in ${A}'s IDE.`,
  approval_requested: (A) => `${A} asked for an approval the connector may not give. Next: finish that step in ${A}'s IDE.`,
  turn_orphaned: (A) => `The connector restarted while ${A}'s turn was running, so its end was never seen. Next: check ${A}'s conversation.`,
  blocked: (A, a, s) => `${A} is blocked${s.reasonDetail ? `: ${s.reasonDetail}` : ""}.`,
};

function derive(s, { now, graceMs, autoStart, lead }) {
  const A = cap(s.agent);
  const L = cap(lead || "the lead");
  const age = now - timeOf(s.lastSignal?.at || s.assignedAt);
  s.waitingOn = null;
  s.nextStep = null;

  switch (s.state) {
    case "assigned":
      if (age < graceMs) {
        s.waitingOn = WAITING_ON.AGENT;
        s.nextStep = `Waiting for ${A} to receive it.`;
      } else if (autoStart) {
        s.waitingOn = WAITING_ON.OWNER;
        s.reason = "no_receipt";
        s.nextStep = `Auto-start is on for ${A}, but no connector has picked this up. Next: run \`delegator connect ${s.agent}\`.`;
      } else {
        s.waitingOn = WAITING_ON.OWNER;
        s.reason = "no_receipt";
        s.nextStep = `${A} has not received ${s.taskId}, and its IDE cannot be started from here. Next: open the task in ${A}'s IDE.`;
      }
      break;
    case "received":
      if (s.queuedBehind) {
        s.waitingOn = WAITING_ON.AGENT;
        s.nextStep = `Queued behind ${s.queuedBehind.taskId || "another task"}: ${A}'s conversation runs one turn at a time.`;
      } else if (autoStart && age >= graceMs) {
        s.waitingOn = WAITING_ON.OWNER;
        s.reason = "not_started";
        s.nextStep = `${A} received it, but no turn has started. Next: check \`delegator connect ${s.agent}\`.`;
      } else {
        s.waitingOn = WAITING_ON.AGENT;
        s.nextStep = `${A} has it; waiting for the start to be confirmed.`;
      }
      break;
    case "starting":
      if (age >= graceMs) {
        s.waitingOn = WAITING_ON.OWNER;
        s.reason = "start_stuck";
        s.nextStep = `A turn start was requested and never confirmed. Next: check ${A}'s conversation before anything is retried.`;
      } else {
        s.waitingOn = WAITING_ON.AGENT;
        s.nextStep = `Starting ${A}'s turn…`;
      }
      break;
    case "unconfirmed":
      s.waitingOn = WAITING_ON.OWNER;
      s.reason ||= "start_unconfirmed";
      s.nextStep = DECLINE_TEXT.start_unconfirmed(A, s.agent, s);
      break;
    case "needs_intervention":
      s.waitingOn = WAITING_ON.OWNER;
      s.nextStep = (DECLINE_TEXT[s.reason] || DECLINE_TEXT.blocked)(A, s.agent, s);
      break;
    case "working": {
      const t = s.turn || {};
      if (t.status && t.status !== "completed" && t.status !== "inProgress") {
        s.waitingOn = WAITING_ON.OWNER;
        s.reason = "turn_failed";
        s.nextStep = `${A}'s turn ended (${t.status}) without a delivery. Next: look at ${A}'s conversation.`;
      } else if (t.status === "completed") {
        s.waitingOn = WAITING_ON.OWNER;
        s.reason = "no_delivery";
        s.nextStep = `${A}'s turn finished without delivering for review.${t.declinedApprovals ? ` It asked for ${t.declinedApprovals} approval(s) the connector declined.` : ""} Next: ask ${A} for the delivery, or open the conversation.`;
      } else {
        s.waitingOn = WAITING_ON.AGENT;
        s.nextStep = `${A} is working on ${s.taskId}.`;
      }
      break;
    }
    case "delivered": {
      const d = s.latestDelivery;
      s.waitingOn = WAITING_ON.LEAD;
      s.nextStep = `Waiting for ${L} to review ${short(d?.sha)}.`;
      if (d && !d.sha) s.nextStep += " The delivery names no SHA — ask for one before reviewing.";
      if (d?.decision?.shaMismatch) {
        s.nextStep += ` The last decision named ${short(d.decision.sha)}, not the delivered commit, so it was not applied.`;
      }
      break;
    }
    case "changes_requested":
      s.waitingOn = WAITING_ON.AGENT;
      s.nextStep = `${A} has to address the review of ${short(s.latestDelivery?.sha)}.`;
      break;
    case "accepted":
      s.waitingOn = WAITING_ON.LEAD;
      s.nextStep = `Accepted; ${L} still has to integrate ${short(s.latestDelivery?.sha)}.`;
      break;
    default:
      break;
  }

  // The three greens, never merged into one.
  const tests = s.latestDelivery?.tests?.result || null;
  const decision = s.latestDelivery?.decision;
  s.checks = {
    tests: tests || (s.latestDelivery ? "unknown" : null),
    review: decision && !decision.stale && !decision.shaMismatch ? decision.verdict : s.latestDelivery ? "pending" : null,
    integrated: s.state === "integrated",
  };
  return s;
}

/**
 * The state of one assignment from its events (stored + derived), in time order.
 * Applying the same events in the same order always gives the same state.
 */
export function reduceAssignment(assignment, events = [], { now = Date.now(), graceMs = DEFAULT_GRACE_MS, autoStart = false, lead = null } = {}) {
  const s = {
    ...assignment,
    state: "assigned",
    waitingOn: null,
    reason: null,
    reasonDetail: null,
    unsure: false,
    nextStep: null,
    attempt: 1,
    receivedAt: null,
    queuedBehind: null,
    turn: null,
    deliveries: [],
    latestDelivery: null,
    orphanDecisions: [],
    integrated: null,
    lastSignal: { kind: "assigned", at: assignment.assignedAt, by: assignment.assignedBy, source: "bus", text: "Assignment stored; no receipt yet" },
    history: [],
  };
  const seen = new Set();
  for (const ev of [...events].sort(byAt)) {
    if (!ev || ev.assignmentId !== assignment.assignmentId || seen.has(ev.eventId)) continue;
    seen.add(ev.eventId);
    apply(s, ev);
  }
  return derive(s, { now, graceMs, autoStart, lead });
}

/** The attempt a new start must reserve, and whether one may be reserved at all. */
export function startAttempt(state) {
  const open = ["assigned", "received"].includes(state.state);
  return { attempt: state.attempt, allowed: open };
}

/**
 * Reserve the right to start a turn for this assignment. Exactly one caller
 * per attempt gets `reserved: true`; everyone else sees the existing reservation.
 * `clientId` is what the connector hands the IDE so the turn can be found later.
 */
export function reserveStart({ repoRoot, storageDir = null, dir = null, assignmentId, attempt = 1, by, instanceId, connector = null, threadId = null } = {}) {
  const clientId = `${assignmentId}__a${attempt}`;
  const res = recordReceipt({
    repoRoot,
    storageDir,
    dir,
    assignmentId,
    kind: "start_requested",
    suffix: `a${attempt}`,
    by,
    instanceId,
    source: "connector",
    data: { attempt, clientId, connector, threadId },
  });
  return { reserved: res.recorded, clientId, event: res.event };
}

/**
 * Everything the board needs about structured assignments: each one's state,
 * who it waits on, and the owner's to-do list.
 *
 * @param {Object} opts
 * @param {Object[]} opts.messages   - bus history
 * @param {Function} [opts.isIntegrated] - (sha) => ref name | null, asked for accepted deliveries only
 * @param {Function} [opts.autoStartFor] - (agent, assignment) => boolean
 */
export function buildAssignmentsSnapshot({
  repoRoot,
  storageDir = null,
  dir = null,
  messages = [],
  lead = null,
  now = Date.now(),
  graceMs = DEFAULT_GRACE_MS,
  isIntegrated = null,
  autoStartFor = null,
  canDecide = null,
} = {}) {
  const assignments = listAssignments(messages);
  const stored = readReceipts({ repoRoot, storageDir, dir });
  const derived = eventsFromMessages(messages, assignments, { canDecide });

  const byAssignment = new Map(assignments.map((a) => [a.assignmentId, []]));
  for (const ev of [...stored, ...derived]) byAssignment.get(ev.assignmentId)?.push(ev);

  const states = [];
  for (const a of assignments) {
    const events = byAssignment.get(a.assignmentId);
    let s = reduceAssignment(a, events, { now, graceMs, autoStart: Boolean(autoStartFor?.(a.agent, a)), lead });
    if (isIntegrated && s.state === "accepted" && s.latestDelivery?.sha) {
      const ref = isIntegrated(s.latestDelivery.sha);
      if (ref) {
        events.push({
          eventId: `${a.assignmentId}__integrated__${s.latestDelivery.sha}`,
          assignmentId: a.assignmentId,
          kind: "integrated",
          // Messages can be stamped a little ahead of the clock.
          at: new Date(Math.max(now, timeOf(s.lastSignal.at) + 1)).toISOString(),
          by: null,
          source: "git",
          data: { sha: s.latestDelivery.sha, ref },
        });
        s = reduceAssignment(a, events, { now, graceMs, autoStart: Boolean(autoStartFor?.(a.agent, a)), lead });
      }
    }
    states.push(s);
  }

  // A newer revision of the same task to the same agent replaces an open older
  // one: the old one keeps its history but no longer waits on anybody.
  const newest = new Map();
  for (const s of states) newest.set(`${s.agent}|${s.taskId}`, s.assignmentId);
  for (const s of states) {
    if (newest.get(`${s.agent}|${s.taskId}`) !== s.assignmentId && !TERMINAL.has(s.state)) {
      s.superseded = true;
      s.waitingOn = null;
      s.nextStep = `Replaced by a newer assignment of ${s.taskId}.`;
    }
  }

  // Newest first; the latest assignment per agent is what the team view shows.
  states.sort((x, y) => timeOf(y.assignedAt) - timeOf(x.assignedAt));
  const byAgent = {};
  for (const s of states) {
    const prev = byAgent[s.agent];
    if (!prev || (TERMINAL.has(prev.state) && !TERMINAL.has(s.state))) byAgent[s.agent] = s;
  }

  const attention = states.filter((s) => s.waitingOn === WAITING_ON.OWNER);
  const waitingOnLead = states.filter((s) => s.waitingOn === WAITING_ON.LEAD);
  const requested = listAssignmentRequests(messages).filter((r) => r.state === "requested");
  const previews = listPreviewRequests(messages);
  return {
    generatedAt: new Date(now).toISOString(),
    lead,
    assignments: states,
    byAgent,
    attention,
    waitingOnLead,
    requested,
    previews,
    counts: Object.fromEntries(ASSIGNMENT_STATES.map((st) => [st, states.filter((s) => s.state === st).length])),
  };
}
