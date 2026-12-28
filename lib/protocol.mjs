/**
 * TheDelegator Agent-to-Agent Communication Protocol
 *
 * Defines structured message schemas, validation, and factory helpers for
 * seamless autonomous dialogue between Architect and Worker agents.
 */

import { randomUUID } from "node:crypto";
import { stamp } from "./store.mjs";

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

/** Metadata for a `review_request` answering one assignment, on the commit that was tested. */
export function deliveryMetadata({ taskId, assignmentId, sha, branch = null, tests = {} } = {}) {
  if (!assignmentId) throw new Error("A delivery names the assignment it answers.");
  const commit = String(sha ?? "").trim().toLowerCase();
  if (!FULL_SHA.test(commit)) throw new Error("A delivery names the commit that was tested: 7-40 hex characters.");
  const result = String(tests.result ?? "not_run").trim().toLowerCase();
  if (!TEST_RESULTS.includes(result)) throw new Error(`The test result is one of: ${TEST_RESULTS.join(", ")}.`);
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
