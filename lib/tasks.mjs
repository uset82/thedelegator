/**
 * TheDelegator Structured Task Ledger & Quality Metrics
 *
 * Persists explicit task records in `.delegator/tasks.json` while reconciling
 * backwards-compatibly from `.delegator/messages/*.json` so existing logs
 * immediately populate the Kanban pipeline and agent quality scorecards.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// "accepted" is the lead's approval; "merged" is git's word that the commit is
// on the integration branch (or an explicit status update). They are not the
// same thing, and the board must never show one as the other.
export const TASK_STATUSES = ["assigned", "working", "needs_review", "rework", "accepted", "merged", "cancelled"];
const APPROVED = new Set(["accepted", "merged"]);
const VALID_STATUS = new Set(TASK_STATUSES);

export function resolveDelegatorDir(repoRoot = process.cwd(), storageDir = null) {
  return storageDir ? dirname(storageDir) : join(repoRoot, ".delegator");
}

function tasksFilePath(repoRoot, storageDir) {
  return join(resolveDelegatorDir(repoRoot, storageDir), "tasks.json");
}

export function loadPersistedTasks({ repoRoot, storageDir = null } = {}) {
  const file = tasksFilePath(repoRoot, storageDir);
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function savePersistedTasks({ repoRoot, storageDir = null, tasks = {} } = {}) {
  const file = tasksFilePath(repoRoot, storageDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(tasks, null, 2), "utf8");
  return tasks;
}

export function extractTaskIdFromMessage(msg = {}) {
  if (msg.metadata?.taskId && typeof msg.metadata.taskId === "string") {
    return msg.metadata.taskId.trim().toUpperCase();
  }
  const head = String(msg.content || "").slice(0, 260);
  const match =
    /(?:^|\b|#\s*)([A-Z]{1,3}\d+[a-z]?)(?:\s*[—:–-]|(?:\s+(?:rework|review_request|segunda|tercera|aprob|listo|tomad|hecho|seguimiento|[0-9a-f]{7})))/im.exec(
      head,
    ) || /\b([A-Z]{1,2}\d+[a-z]?)\b/.exec(head);
  return match ? match[1] : null;
}

function extractAllTaskIds(content = "") {
  const head = String(content || "").slice(0, 320);
  const found = new Set();
  for (const m of head.matchAll(/\b([A-Z]{1,2}\d+[a-z]?)\b/g)) {
    found.add(m[1]);
  }
  return [...found];
}

function extractCommit(msg = {}) {
  if (msg.metadata?.commit && /^[0-9a-f]{4,40}$/i.test(msg.metadata.commit)) {
    return msg.metadata.commit.slice(0, 7);
  }
  const head = String(msg.content || "").slice(0, 380);
  const m = /(?:commit|@|rework|C\d+|CL\d+|D\d+|A\d+)\s+`?([0-9a-f]{7,12})`?/i.exec(head) || /`([0-9a-f]{7,12})`/.exec(head);
  return m ? m[1].slice(0, 7) : null;
}

function extractTitle(content = "", taskId = "") {
  const firstLine = String(content || "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, "").trim())
    .find(Boolean) || "";
  const stripped = taskId
    ? firstLine.replace(new RegExp(`^${taskId}\\s*[—:–-]?\\s*`, "i"), "").trim()
    : firstLine;
  const clean = stripped || firstLine || taskId;
  return clean.length > 96 ? `${clean.slice(0, 95)}…` : clean;
}

export function verdictFromDecision(msg = {}) {
  const explicit = String(msg.metadata?.verdict || "").toLowerCase();
  if (explicit === "approved" || explicit === "merged") return "approved";
  if (explicit === "changes_requested" || explicit === "rework" || explicit === "rejected") return "changes_requested";

  const text = String(msg.content || "");
  const hasApproval = /\b(aprobad[oa]s?|fusionad[oa]s?|approved|merged)\b/i.test(text);
  const hardRework = /\b(cambios solicitados|changes requested|rechazad[oa]?|falso verde)\b/i.test(text);
  const softRework = /\b(rework|falta|reentrega|corrige|ajusta)\b/i.test(text);
  if (hardRework || (!hasApproval && softRework)) return "changes_requested";
  return "approved";
}

function msBetween(startIso, endIso) {
  if (!startIso || !endIso) return null;
  const delta = new Date(endIso).getTime() - new Date(startIso).getTime();
  return Number.isFinite(delta) && delta >= 0 ? delta : null;
}

/**
 * Reconciles explicit tasks from `.delegator/tasks.json` with message history.
 *
 * @param {Function} [isIntegrated] - (commit) => boolean; an accepted task whose
 *   commit is on the integration branch becomes "merged". Without it, accepted
 *   stays accepted: approval alone never claims a merge.
 */
export function buildTaskLedger({ repoRoot, storageDir = null, messages = [], agentNames = [], architectName = "claude", isIntegrated = null } = {}) {
  const persisted = loadPersistedTasks({ repoRoot, storageDir });
  const tasks = {};

  // Seed derived tasks from chronological messages
  for (const msg of messages) {
    const sender = String(msg.sender || "").toLowerCase();
    const receiver = String(msg.receiver || "").toLowerCase();
    const type = msg.type || "progress_report";
    const ts = msg.timestamp || new Date().toISOString();
    const commit = extractCommit(msg);
    const branch = msg.metadata?.branch || null;

    if (type === "task_assign") {
      // Support multi-task assignment blocks (e.g. A1, A2 or C4, C5, C6)
      const lines = String(msg.content || "").split(/\r?\n/);
      const multiIds = [];
      for (const line of lines) {
        const lm = /^([A-Z]{1,2}\d+[a-z]?)\s*[—:–-]\s*(.+)$/.exec(line.trim());
        if (lm) multiIds.push({ id: lm[1], title: lm[2].trim().slice(0, 96) });
      }
      const targets = multiIds.length
        ? multiIds
        : (() => {
            const id = extractTaskIdFromMessage(msg);
            return id ? [{ id, title: extractTitle(msg.content, id) }] : [];
          })();

      for (const { id, title } of targets) {
        const t = (tasks[id] ||= {
          id,
          title,
          owner: receiver !== "all" ? receiver : null,
          assignedBy: sender,
          status: "assigned",
          assignedAt: ts,
          claimedAt: null,
          submittedAt: null,
          decidedAt: null,
          updatedAt: ts,
          commit: null,
          branch: null,
          reviewRounds: 0,
          reworkCount: 0,
          verdict: null,
          cycleTimeMs: null,
          firstPassApproved: null,
          source: "messages",
        });
        if (!t.owner && receiver !== "all") t.owner = receiver;
        if (!t.assignedAt) t.assignedAt = ts;
        t.updatedAt = ts;
      }
      continue;
    }

    if (type === "task_claim") {
      const id = extractTaskIdFromMessage(msg);
      if (!id) continue;
      const t = (tasks[id] ||= {
        id,
        title: extractTitle(msg.content, id),
        owner: sender,
        assignedBy: architectName,
        status: "working",
        assignedAt: ts,
        claimedAt: ts,
        submittedAt: null,
        decidedAt: null,
        updatedAt: ts,
        commit,
        branch,
        reviewRounds: 0,
        reworkCount: 0,
        verdict: null,
        cycleTimeMs: null,
        firstPassApproved: null,
        source: "messages",
      });
      t.owner = sender;
      if (!t.claimedAt) t.claimedAt = ts;
      if (t.status === "assigned" || t.status === "rework") t.status = "working";
      if (branch) t.branch = branch;
      t.updatedAt = ts;
      continue;
    }

    if (type === "review_request") {
      const id = extractTaskIdFromMessage(msg);
      if (!id) continue;
      const t = (tasks[id] ||= {
        id,
        title: extractTitle(msg.content, id),
        owner: sender,
        assignedBy: architectName,
        status: "needs_review",
        assignedAt: ts,
        claimedAt: ts,
        submittedAt: ts,
        decidedAt: null,
        updatedAt: ts,
        commit,
        branch,
        reviewRounds: 0,
        reworkCount: 0,
        verdict: null,
        cycleTimeMs: null,
        firstPassApproved: null,
        source: "messages",
      });
      t.owner = sender;
      t.status = "needs_review";
      t.submittedAt = ts;
      t.reviewRounds += 1;
      if (commit) t.commit = commit;
      if (branch) t.branch = branch;
      t.updatedAt = ts;
      continue;
    }

    if (type === "review_decision") {
      const verdict = verdictFromDecision(msg);
      const mentionedIds = extractAllTaskIds(msg.content);
      const explicitId = msg.metadata?.taskId ? String(msg.metadata.taskId).toUpperCase() : null;
      const candidateIds = explicitId ? [explicitId] : mentionedIds;

      const matched = [];
      for (const id of candidateIds) {
        if (tasks[id] && tasks[id].owner !== sender) matched.push(tasks[id]);
      }
      // With no task named, a decision addressed to one agent applies only when
      // that agent has exactly one open delivery: requesting changes on one of
      // two open deliveries must not reopen the other.
      if (!matched.length && receiver !== "all") {
        const open = Object.values(tasks).filter((t) => t.owner === receiver && t.status === "needs_review");
        if (open.length === 1) matched.push(open[0]);
      }

      for (const t of matched) {
        t.decidedAt = ts;
        t.updatedAt = ts;
        t.verdict = verdict;
        if (verdict === "changes_requested") {
          t.status = "rework";
          t.reworkCount += 1;
        } else {
          t.status = "accepted"; // git decides "merged", below
          t.acceptedAt = ts;
          t.cycleTimeMs = msBetween(t.claimedAt || t.assignedAt, t.submittedAt || ts) ?? msBetween(t.assignedAt, ts);
          t.firstPassApproved = t.reworkCount === 0 && t.reviewRounds <= 1;
        }
      }
    }
  }

  // Overlay explicit persisted tasks (from POST /api/tasks or MCP) when newer or absent
  for (const [id, raw] of Object.entries(persisted)) {
    if (!raw || typeof raw !== "object") continue;
    const existing = tasks[id];
    if (!existing || (raw.updatedAt && (!existing.updatedAt || raw.updatedAt >= existing.updatedAt))) {
      tasks[id] = {
        ...(existing || {}),
        ...raw,
        id,
        source: "ledger",
      };
    }
  }

  if (isIntegrated) {
    for (const t of Object.values(tasks)) {
      if (t.status === "accepted" && t.commit) {
        try {
          if (isIntegrated(t.commit)) {
            t.status = "merged";
            t.mergedVia = "git";
          }
        } catch {}
      }
    }
  }

  const list = Object.values(tasks).sort((a, b) =>
    String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")),
  );

  const byStatus = {
    assigned: [],
    working: [],
    needs_review: [],
    rework: [],
    accepted: [],
    merged: [],
    cancelled: [],
  };
  for (const t of list) {
    const bucket = VALID_STATUS.has(t.status) ? t.status : "assigned";
    byStatus[bucket].push(t);
  }

  const qualityByAgent = computeAgentQualityMetrics(list, agentNames);

  return {
    tasks,
    list,
    byStatus,
    qualityByAgent,
  };
}

export function upsertTask({ repoRoot, storageDir = null, patch = {} } = {}) {
  const id = String(patch.id || "").trim().toUpperCase();
  if (!id || !/^[A-Z0-9_-]{1,32}$/i.test(id)) {
    throw new Error("Invalid task id (use 1-32 alphanumeric, dash or underscore characters).");
  }
  const status = patch.status ? String(patch.status).toLowerCase() : "assigned";
  if (!VALID_STATUS.has(status)) {
    throw new Error(`Invalid task status '${status}'. Must be one of: ${TASK_STATUSES.join(", ")}`);
  }

  const persisted = loadPersistedTasks({ repoRoot, storageDir });
  const now = new Date().toISOString();
  const prev = persisted[id] || {};
  const next = {
    id,
    title: patch.title ?? prev.title ?? id,
    owner: patch.owner ? String(patch.owner).toLowerCase() : prev.owner ?? null,
    assignedBy: patch.assignedBy ? String(patch.assignedBy).toLowerCase() : prev.assignedBy ?? "human",
    status,
    assignedAt: prev.assignedAt || now,
    claimedAt: status === "working" && !prev.claimedAt ? now : prev.claimedAt ?? null,
    submittedAt: status === "needs_review" ? now : prev.submittedAt ?? null,
    decidedAt: APPROVED.has(status) || status === "rework" ? (status === "merged" && prev.decidedAt ? prev.decidedAt : now) : prev.decidedAt ?? null,
    updatedAt: now,
    commit: patch.commit ?? prev.commit ?? null,
    branch: patch.branch ?? prev.branch ?? null,
    reviewRounds:
      patch.reviewRounds ??
      (status === "needs_review" && prev.status !== "needs_review" ? (prev.reviewRounds || 0) + 1 : prev.reviewRounds || 0),
    reworkCount:
      patch.reworkCount ??
      (status === "rework" && prev.status !== "rework" ? (prev.reworkCount || 0) + 1 : prev.reworkCount || 0),
    verdict:
      patch.verdict ?? (APPROVED.has(status) ? "approved" : status === "rework" ? "changes_requested" : prev.verdict ?? null),
    // Cycle time ends at the lead's approval; a later merge does not stretch it.
    cycleTimeMs:
      APPROVED.has(status)
        ? prev.status === "accepted" && status === "merged" && prev.cycleTimeMs != null
          ? prev.cycleTimeMs
          : msBetween(prev.claimedAt || prev.assignedAt || now, now)
        : status === "rework"
          ? null
          : prev.cycleTimeMs ?? null,
    firstPassApproved:
      APPROVED.has(status) ? (prev.reworkCount || 0) === 0 && (prev.reviewRounds || 1) <= 1 : prev.firstPassApproved ?? null,
    notes: patch.notes ?? prev.notes ?? null,
  };

  persisted[id] = next;
  savePersistedTasks({ repoRoot, storageDir, tasks: persisted });
  return next;
}

export function computeAgentQualityMetrics(taskList = [], agentNames = []) {
  const result = {};
  const all = new Set([...agentNames, ...taskList.map((t) => t.owner).filter(Boolean)]);

  for (const name of all) {
    const mine = taskList.filter((t) => t.owner === name);
    const merged = mine.filter((t) => t.status === "merged");
    // Quality is about the review: accepted counts whether or not it is merged yet.
    const approved = mine.filter((t) => APPROVED.has(t.status));
    const firstPass = approved.filter((t) => t.firstPassApproved === true);
    const reworkTotal = mine.reduce((sum, t) => sum + (t.reworkCount || 0), 0);
    const reviewRoundsTotal = mine.reduce((sum, t) => sum + (t.reviewRounds || 0), 0);
    const cycleSamples = approved.map((t) => t.cycleTimeMs).filter((n) => typeof n === "number" && n >= 0);
    const avgCycleTimeMs = cycleSamples.length
      ? Math.round(cycleSamples.reduce((a, b) => a + b, 0) / cycleSamples.length)
      : null;

    result[name] = {
      totalTasks: mine.length,
      mergedCount: merged.length,
      acceptedCount: approved.length,
      activeCount: mine.filter((t) => t.status === "working" || t.status === "rework" || t.status === "assigned").length,
      needsReviewCount: mine.filter((t) => t.status === "needs_review").length,
      reworkCount: reworkTotal,
      reviewRoundsTotal,
      firstPassRate: approved.length ? Math.round((firstPass.length / approved.length) * 100) : null,
      avgCycleTimeMs,
    };
  }
  return result;
}
