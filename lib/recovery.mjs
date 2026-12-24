/**
 * Fault-Tolerant Checkpointing, Liveness Reconciliation & Atomic Ownership Transfer
 *
 * Enables equal technical co-leaders to survive token/usage limits, context
 * exhaustion, session termination, provider failures, or IDE crashes without:
 *   1. Losing implementation context (task ID, criteria, branch/SHA, tests, ADRs, blockers),
 *   2. Permitting two agents to own the same write lane simultaneously, or
 *   3. Assuming a silent agent has stopped executing without reconciling its state
 *      or obtaining explicit owner approval.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MessageBus } from "./bus.mjs";
import { containsSecret, inspectWorktreeGit, resolveAgentWorktree, resolveArchitectName } from "./board.mjs";
import { autoStartEnabled, pauseConsent, readConsent } from "./consent.mjs";
import { assertDisjoint } from "./lanes.mjs";
import { MESSAGE_TYPES, ROLES } from "./protocol.mjs";
import {
  buildAssignmentsSnapshot,
  listAssignments,
  normalizeTaskId,
  normalizeTests,
  recordReceipt,
  resolveAssignment,
} from "./receipts.mjs";
import { loadPersistedTasks, upsertTask } from "./tasks.mjs";
import { HEARTBEAT_TTL_MS, readHeartbeats } from "./telemetry.mjs";
import { assignTask } from "./assignments.mjs";
import { assertSlotOperator } from "./zcode-operator.mjs";

export const UNAVAILABLE_REASONS = Object.freeze([
  "token_limit",
  "usage_limit",
  "context_exhausted",
  "session_terminated",
  "provider_failure",
  "ide_crash",
  "temporary_unavailable",
  "voluntary_handoff",
]);

const DEFAULT_STALE_SIGNAL_MS = 5 * 60_000;
const ACTIVE_HB_STATES = new Set(["thinking", "editing", "testing"]);
const lower = (s) => String(s ?? "").trim().toLowerCase();

export function checkpointsDir({ repoRoot = process.cwd(), storageDir = null } = {}) {
  const base = storageDir ? dirname(storageDir) : join(repoRoot, ".delegator");
  return join(base, "checkpoints");
}

function atomicWriteJson(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

function normalizeStringList(input, maxItems = 25, maxLen = 400) {
  if (!input) return [];
  const arr = Array.isArray(input) ? input : [String(input)];
  return arr
    .map((x) => String(x ?? "").trim().slice(0, maxLen))
    .filter(Boolean)
    .slice(0, maxItems);
}

function messagesDirFor(repoRoot, storageDir) {
  return storageDir || join(repoRoot, ".delegator", "messages");
}

/**
 * Save a structured task checkpoint (and optional voluntary yield signal before
 * token/context exhaustion or session shutdown).
 */
export function saveTaskCheckpoint(options = {}) {
  assertSlotOperator(options.repoRoot, options.agent);
  return writeCheckpoint(options);
}

function writeCheckpoint({
  repoRoot = process.cwd(),
  storageDir = null,
  manifest = {},
  agent,
  taskId,
  sha = null,
  branch = null,
  acceptanceCriteria = [],
  summary = "",
  remainingWork = [],
  tests = null,
  decisions = [],
  blockers = [],
  unavailableReason = null,
  yielded = false,
  now = new Date(),
} = {}) {
  const who = lower(agent);
  if (!who) throw new Error("Missing checkpoint agent name.");
  const id = normalizeTaskId(taskId);
  if (!id) throw new Error("Invalid or missing checkpoint taskId.");

  const agentCfg = manifest.agents?.[who] || {};
  const wtPath = resolveAgentWorktree(who, agentCfg, manifest, repoRoot);
  const integrationBranch = manifest.integrationBranch || manifest.defaultBranch || "main";
  const gitState = inspectWorktreeGit(wtPath, integrationBranch);

  const resolvedSha = sha ? String(sha).trim().toLowerCase() : gitState.headSha || null;
  const resolvedBranch = branch ? String(branch).trim() : gitState.branch || agentCfg.branch || null;
  const normalizedCriteria = normalizeStringList(acceptanceCriteria);
  const normalizedRemaining = normalizeStringList(remainingWork);
  const normalizedDecisions = normalizeStringList(decisions);
  const normalizedBlockers = normalizeStringList(blockers);
  const cleanSummary = String(summary ?? "").trim().slice(0, 2000);
  const normalizedTests = tests ? normalizeTests(tests) : null;
  const reason = unavailableReason && UNAVAILABLE_REASONS.includes(String(unavailableReason))
    ? String(unavailableReason)
    : unavailableReason
      ? "temporary_unavailable"
      : null;

  const secretBlob = [
    cleanSummary,
    ...normalizedCriteria,
    ...normalizedRemaining,
    ...normalizedDecisions,
    ...normalizedBlockers,
    normalizedTests?.command,
    normalizedTests?.untested,
  ]
    .filter(Boolean)
    .join("\n");
  if (containsSecret(secretBlob)) {
    throw new Error("Refused: checkpoint contains a secret (API key, token, or database URL).");
  }

  const ts = new Date(now).toISOString();
  const prev = readTaskCheckpoint({ repoRoot, storageDir, taskId: id });
  const record = {
    version: 1,
    checkpointId: `ckpt_${Date.now()}_${randomUUID().slice(0, 8)}`,
    taskId: id,
    agent: who,
    createdAt: ts,
    branch: resolvedBranch,
    commitSha: resolvedSha,
    worktreeDirtyCount: gitState.dirtyCount || 0,
    worktreeDirtyFiles: gitState.dirtyFiles || [],
    acceptanceCriteria: normalizedCriteria.length ? normalizedCriteria : prev?.acceptanceCriteria || [],
    summary: cleanSummary || prev?.summary || "",
    remainingWork: normalizedRemaining,
    tests: normalizedTests || prev?.tests || null,
    decisions: normalizedDecisions.length ? normalizedDecisions : prev?.decisions || [],
    blockers: normalizedBlockers,
    unavailableReason: reason,
    yielded: Boolean(yielded),
  };

  const dir = checkpointsDir({ repoRoot, storageDir });
  const latestFile = join(dir, `${id}.json`);
  const historyFile = join(dir, `${id}__${ts.replace(/[:.]/g, "-")}_${record.checkpointId.slice(-6)}.json`);
  atomicWriteJson(historyFile, record);
  atomicWriteJson(latestFile, record);

  const msgDir = messagesDirFor(repoRoot, storageDir);
  upsertTask({
    repoRoot,
    storageDir: msgDir,
    patch: {
      id,
      owner: who,
      branch: resolvedBranch || undefined,
      commit: resolvedSha || undefined,
      notes: cleanSummary || undefined,
    },
  });

  if (yielded) {
    const bus = new MessageBus({ storageDir: msgDir, persist: true, watch: false });
    const active = resolveAssignment(listAssignments(bus.messages), { taskId: id, agent: who });
    if (active) {
      recordReceipt({
        repoRoot,
        storageDir: msgDir,
        assignmentId: active.assignmentId,
        kind: "intervention",
        suffix: `yield-${record.checkpointId.slice(-8)}`,
        by: who,
        source: "checkpoint",
        data: {
          reason: "blocked",
          detail: `Yielded at checkpoint ${record.checkpointId}${reason ? ` (${reason})` : ""}${resolvedSha ? ` @ ${resolvedSha.slice(0, 7)}` : ""}`,
        },
        at: ts,
      });
    }
    bus.publish({
      sender: who,
      receiver: "all",
      role: agentCfg.role || ROLES.COLEADER,
      type: MESSAGE_TYPES.PROGRESS_REPORT,
      content: `${id} — Checkpoint saved${resolvedSha ? ` @ ${resolvedSha.slice(0, 7)}` : ""}${reason ? ` (${reason})` : ""}. Yielded cleanly for peer takeover.\nSummary: ${cleanSummary || "progress saved"}${normalizedRemaining.length ? `\nRemaining: ${normalizedRemaining.join("; ")}` : ""}`,
      metadata: {
        taskId: id,
        ...(resolvedBranch ? { branch: resolvedBranch } : {}),
        ...(resolvedSha ? { commit: resolvedSha } : {}),
        checkpointId: record.checkpointId,
        yielded: true,
      },
    });
  }

  return record;
}

export function readTaskCheckpoint({ repoRoot = process.cwd(), storageDir = null, taskId } = {}) {
  const id = normalizeTaskId(taskId);
  if (!id) return null;
  const file = join(checkpointsDir({ repoRoot, storageDir }), `${id}.json`);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Assemble complete verified recovery state for a task and its current owner:
 * checkpoint, task ledger entry, tracked assignment/turn status, live heartbeat,
 * auto-start consent, and actual Git worktree state.
 */
export function inspectRecoveryState({
  repoRoot = process.cwd(),
  storageDir = null,
  manifest = {},
  taskId,
  agent = null,
  nowMs = Date.now(),
} = {}) {
  const id = normalizeTaskId(taskId);
  if (!id) throw new Error("Invalid or missing taskId.");

  const msgDir = messagesDirFor(repoRoot, storageDir);
  const bus = new MessageBus({ storageDir: msgDir, persist: true, watch: false });
  const persistedTasks = loadPersistedTasks({ repoRoot, storageDir: msgDir });
  const checkpoint = readTaskCheckpoint({ repoRoot, storageDir: msgDir, taskId: id });
  const snap = buildAssignmentsSnapshot({
    repoRoot,
    storageDir: msgDir,
    messages: bus.messages,
    lead: resolveArchitectName(manifest),
    now: nowMs,
  });

  const matchingAssignments = snap.assignments.filter(
    (s) => s.taskId === id && !s.superseded && !["cancelled", "transferred", "integrated"].includes(s.state),
  );
  const activeAssignment = agent
    ? matchingAssignments.find((s) => s.agent === lower(agent)) || matchingAssignments[0] || null
    : matchingAssignments[0] || null;

  const incumbent = lower(agent || activeAssignment?.agent || persistedTasks[id]?.owner || checkpoint?.agent || "");
  const incumbentCfg = incumbent ? manifest.agents?.[incumbent] || null : null;
  const integrationBranch = manifest.integrationBranch || manifest.defaultBranch || "main";
  const worktreePath = incumbent ? resolveAgentWorktree(incumbent, incumbentCfg || {}, manifest, repoRoot) : null;
  const git = worktreePath ? inspectWorktreeGit(worktreePath, integrationBranch) : null;

  const heartbeats = readHeartbeats({ repoRoot, storageDir: msgDir });
  const hb = incumbent ? heartbeats[incumbent] || null : null;
  const hbAgeMs = hb?.updatedAt ? Math.max(0, nowMs - new Date(hb.updatedAt).getTime()) : null;
  const hbActive = Boolean(hb && hbAgeMs !== null && hbAgeMs <= HEARTBEAT_TTL_MS && ACTIVE_HB_STATES.has(hb.state));

  const consent = readConsent({ repoRoot, storageDir: msgDir });
  const autoStart = incumbent ? autoStartEnabled(consent, incumbent) : false;

  const lastVerifiedSha = checkpoint?.commitSha || activeAssignment?.latestDelivery?.sha || persistedTasks[id]?.commit || git?.headSha || null;
  const lastVerifiedBranch = checkpoint?.branch || activeAssignment?.latestDelivery?.branch || persistedTasks[id]?.branch || git?.branch || incumbentCfg?.branch || null;

  return {
    taskId: id,
    incumbent: incumbent || null,
    incumbentRegistered: Boolean(incumbentCfg),
    ownedLanes: incumbentCfg?.owns ? [...incumbentCfg.owns] : [],
    lastVerifiedSha,
    lastVerifiedBranch,
    checkpoint,
    taskCard: persistedTasks[id] || null,
    assignment: activeAssignment
      ? {
          assignmentId: activeAssignment.assignmentId,
          revision: activeAssignment.revision,
          agent: activeAssignment.agent,
          state: activeAssignment.state,
          waitingOn: activeAssignment.waitingOn,
          lastSignal: activeAssignment.lastSignal,
          turn: activeAssignment.turn,
        }
      : null,
    heartbeat: hb ? { ...hb, ageMs: hbAgeMs, active: hbActive } : null,
    autoStartEnabled: autoStart,
    git: git
      ? {
          path: git.path,
          isGit: git.isGit,
          branch: git.branch,
          headSha: git.headSha,
          headSubject: git.headSubject,
          dirtyCount: git.dirtyCount,
          dirtyFiles: git.dirtyFiles,
          aheadCount: git.aheadCount,
        }
      : null,
  };
}

/**
 * Reconciles whether it is safe to transfer ownership away from an incumbent
 * agent without risking dual execution or lost uncommitted work.
 */
export function reconcileAgentBeforeTakeover({
  inspection,
  approvedByOwner = false,
  staleMs = DEFAULT_STALE_SIGNAL_MS,
  nowMs = Date.now(),
} = {}) {
  const warnings = [];
  const blockers = [];

  if (!inspection?.incumbent) {
    return { ok: true, mode: "unowned", warnings, blockers };
  }

  const yieldedCleanly = Boolean(
    inspection.checkpoint?.yielded && inspection.checkpoint.agent === inspection.incumbent,
  );

  if (inspection.heartbeat?.active && !yieldedCleanly) {
    blockers.push(
      `${inspection.incumbent} emitted an active '${inspection.heartbeat.state}' heartbeat ${Math.round((inspection.heartbeat.ageMs || 0) / 1000)}s ago.`,
    );
  }

  const assignState = inspection.assignment?.state || null;
  const turnStatus = inspection.assignment?.turn?.status || null;
  if (
    !yieldedCleanly &&
    (assignState === "starting" ||
      assignState === "unconfirmed" ||
      (assignState === "working" && inspection.assignment?.turn?.confirmedBy === "executor" && !turnStatus))
  ) {
    blockers.push(
      `${inspection.incumbent} has an uncompleted connector turn in state '${assignState}' (assignment ${inspection.assignment.assignmentId}).`,
    );
  }

  if ((inspection.git?.dirtyCount || 0) > 0) {
    const msg = `${inspection.incumbent}'s worktree (${inspection.git.path}) has ${inspection.git.dirtyCount} uncommitted file(s): ${inspection.git.dirtyFiles.join(", ")}.`;
    if (approvedByOwner) warnings.push(msg);
    else blockers.push(msg);
  }

  if (!yieldedCleanly && inspection.assignment?.lastSignal?.at) {
    const signalAge = Math.max(0, nowMs - new Date(inspection.assignment.lastSignal.at).getTime());
    if (assignState === "working" && signalAge < staleMs) {
      blockers.push(
        `${inspection.incumbent}'s assignment is '${assignState}' with a recent signal (${Math.round(signalAge / 1000)}s < ${Math.round(staleMs / 1000)}s threshold) and no voluntary yield checkpoint.`,
      );
    }
  }

  if (approvedByOwner) {
    if (blockers.length) warnings.push(...blockers);
    return { ok: true, mode: "owner_approved", warnings, blockers: [] };
  }

  if (blockers.length > 0) {
    return {
      ok: false,
      mode: "reconciliation_required",
      warnings,
      blockers,
      error: `Takeover refused — cannot assume '${inspection.incumbent}' has stopped executing:\n- ${blockers.join("\n- ")}\nReconcile '${inspection.incumbent}' (have it record a yielded checkpoint / clean its worktree) or obtain owner approval (--approve-takeover / approvedByOwner=true).`,
    };
  }

  return { ok: true, mode: yieldedCleanly ? "voluntary_yield" : "reconciled_inactive", warnings, blockers: [] };
}

function isAnchorLane(glob, agentName) {
  const prefix = `lanes/${agentName}/`;
  return glob === `lanes/${agentName}/**` || glob.startsWith(prefix);
}

/**
 * Atomically transfer task ownership (and optionally specific write lanes in
 * `agents.manifest.json`) from `fromAgent` to `toAgent` after reconciliation.
 */
export function reassignTask({
  repoRoot = process.cwd(),
  storageDir = null,
  manifestPath = join(repoRoot, "agents.manifest.json"),
  manifest = null,
  taskId,
  fromAgent = null,
  toAgent,
  by = "owner",
  lanes = [],
  reason = "temporary_unavailable",
  approvedByOwner = false,
  staleMs = DEFAULT_STALE_SIGNAL_MS,
  summary = "",
  remainingWork = [],
  acceptanceCriteria = [],
  nowMs = Date.now(),
} = {}) {
  assertSlotOperator(repoRoot, by);
  const loadedManifest = manifest
    ? structuredClone(manifest)
    : JSON.parse(readFileSync(manifestPath, "utf8"));
  const target = lower(toAgent);
  const actor = lower(by) || "owner";
  if (!target || !loadedManifest.agents?.[target]) {
    throw new Error(`Unknown target agent '${toAgent}'. Known: ${Object.keys(loadedManifest.agents || {}).join(", ")}.`);
  }

  const inspection = inspectRecoveryState({
    repoRoot,
    storageDir,
    manifest: loadedManifest,
    taskId,
    agent: fromAgent,
    nowMs,
  });
  const source = lower(fromAgent || inspection.incumbent || "");
  if (!source) {
    throw new Error(`Cannot determine current owner of ${inspection.taskId}; pass fromAgent explicitly.`);
  }
  if (source === target) {
    throw new Error(`Source and replacement agent are both '${target}'.`);
  }
  if (!loadedManifest.agents?.[source]) {
    throw new Error(`Unknown source agent '${source}'.`);
  }

  const ownerApproved = Boolean(approvedByOwner && (actor === "owner" || actor === "human" || actor === "carlos"));
  if (approvedByOwner && !ownerApproved) {
    throw new Error("approvedByOwner takeover override requires owner authorization (by='owner' | 'human' | 'carlos').");
  }

  const reconciliation = reconcileAgentBeforeTakeover({
    inspection,
    approvedByOwner: ownerApproved,
    staleMs,
    nowMs,
  });
  if (!reconciliation.ok) {
    const err = new Error(reconciliation.error);
    err.code = "RECONCILIATION_REQUIRED";
    err.reconciliation = reconciliation;
    err.inspection = inspection;
    throw err;
  }

  const msgDir = messagesDirFor(repoRoot, storageDir);

  // 1. Pause incumbent auto-start consent if enabled so a background connector cannot race
  let pausedIncumbentConsent = false;
  if (inspection.autoStartEnabled) {
    try {
      pauseConsent({ repoRoot, storageDir: msgDir, agent: source });
      pausedIncumbentConsent = true;
    } catch {}
  }

  // 2. Transfer requested write lanes atomically in agents.manifest.json BEFORE issuing new assignment
  const requestedLanes = normalizeStringList(lanes, 50, 240);
  const movedLanes = [];
  if (requestedLanes.length > 0) {
    const srcOwns = [...(loadedManifest.agents[source].owns || [])];
    const dstOwns = [...(loadedManifest.agents[target].owns || [])];

    for (const glob of requestedLanes) {
      if (isAnchorLane(glob, source)) {
        throw new Error(`Refused to transfer '${source}'s personal anchor lane '${glob}'.`);
      }
      const idx = srcOwns.indexOf(glob);
      if (idx === -1) {
        throw new Error(`Cannot transfer lane '${glob}': it is not currently owned by '${source}'.`);
      }
      srcOwns.splice(idx, 1);
      if (!dstOwns.includes(glob)) dstOwns.push(glob);
      movedLanes.push(glob);
    }

    if (srcOwns.length === 0) {
      srcOwns.push(`lanes/${source}/**`);
    }

    loadedManifest.agents[source].owns = srcOwns;
    loadedManifest.agents[target].owns = dstOwns;

    const problems = assertDisjoint(loadedManifest);
    if (problems.length > 0) {
      throw new Error(`Refused lane transfer — resulting manifest is not disjoint: ${problems.join("; ")}`);
    }
    if (existsSync(manifestPath)) {
      atomicWriteJson(manifestPath, loadedManifest);
    }
  }

  // 3. Mark predecessor's active assignment as 'transferred' exclusively so dual task ownership is impossible
  const prevRevision = inspection.assignment?.revision || 1;
  const nextRevision = prevRevision + 1;
  if (inspection.assignment?.assignmentId) {
    recordReceipt({
      repoRoot,
      storageDir: msgDir,
      assignmentId: inspection.assignment.assignmentId,
      kind: "transferred",
      by: actor,
      source: "recovery",
      data: {
        toAgent: target,
        reason,
        movedLanes,
        mode: reconciliation.mode,
      },
    });
  }

  // 4. Snapshot/refresh recovery checkpoint preserving all context
  // The handoff actor has been checked above. The source remains the
  // historical author even if a different peer is carrying out recovery.
  const ckpt = writeCheckpoint({
    repoRoot,
    storageDir: msgDir,
    manifest: loadedManifest,
    agent: source,
    taskId: inspection.taskId,
    sha: inspection.lastVerifiedSha,
    branch: inspection.lastVerifiedBranch,
    acceptanceCriteria: acceptanceCriteria.length ? acceptanceCriteria : inspection.checkpoint?.acceptanceCriteria || [],
    summary: summary || inspection.checkpoint?.summary || `Transferred from ${source} to ${target} (${reason})`,
    remainingWork: remainingWork.length ? remainingWork : inspection.checkpoint?.remainingWork || [],
    tests: inspection.checkpoint?.tests || null,
    decisions: inspection.checkpoint?.decisions || [],
    blockers: inspection.checkpoint?.blockers || [],
    unavailableReason: reason,
    yielded: false,
  });

  // 5. Issue tracked assignment (rev + 1) to replacement agent with recoveryFrom metadata
  const recoveryFrom = {
    agent: source,
    assignmentId: inspection.assignment?.assignmentId || null,
    branch: inspection.lastVerifiedBranch || null,
    sha: inspection.lastVerifiedSha || null,
    checkpointId: ckpt.checkpointId,
    reason,
    transferredAt: new Date(nowMs).toISOString(),
  };

  const handoffBrief = [
    `${inspection.taskId} — Recovered from ${source} (${reason}; mode: ${reconciliation.mode}).`,
    inspection.lastVerifiedSha
      ? `Last verified state: ${inspection.lastVerifiedSha} on ${inspection.lastVerifiedBranch || "unknown branch"}. You MUST inspect this commit and pass inspectedSha="${inspection.lastVerifiedSha.slice(0, 7)}" when recording 'started'.`
      : "No prior commit SHA recorded; inspect checkpoint details before starting.",
    movedLanes.length ? `Transferred write lanes now owned by ${target}: ${movedLanes.join(", ")}` : null,
    ckpt.summary ? `Checkpoint summary: ${ckpt.summary}` : null,
    ckpt.remainingWork?.length ? `Remaining work: ${ckpt.remainingWork.join("; ")}` : null,
    ckpt.acceptanceCriteria?.length ? `Acceptance criteria: ${ckpt.acceptanceCriteria.join("; ")}` : null,
    ckpt.decisions?.length ? `Decisions: ${ckpt.decisions.join("; ")}` : null,
    ckpt.blockers?.length ? `Known blockers: ${ckpt.blockers.join("; ")}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  const assigned = assignTask({
    repoRoot,
    storageDir: msgDir,
    manifest: loadedManifest,
    sender: actor,
    receiver: target,
    taskId: inspection.taskId,
    content: handoffBrief,
    revision: nextRevision,
    recoveryFrom,
  });

  upsertTask({
    repoRoot,
    storageDir: msgDir,
    patch: {
      id: inspection.taskId,
      owner: target,
      assignedBy: actor,
      status: "assigned",
      branch: loadedManifest.agents[target]?.branch || inspection.lastVerifiedBranch || null,
      commit: inspection.lastVerifiedSha || null,
      notes: `Recovered from ${source} (${reason}) at checkpoint ${ckpt.checkpointId}`,
    },
  });

  return {
    reassigned: true,
    taskId: inspection.taskId,
    fromAgent: source,
    toAgent: target,
    revision: nextRevision,
    assignmentId: assigned.assignmentId,
    previousAssignmentId: inspection.assignment?.assignmentId || null,
    movedLanes,
    pausedIncumbentConsent,
    reconciliationMode: reconciliation.mode,
    warnings: reconciliation.warnings,
    recoveryFrom,
    checkpoint: ckpt,
    manifest: loadedManifest,
  };
}

/**
 * Atomically rotate `manifest.shared.owner` (the active shared-file & integration
 * steward) between equal technical co-leaders when the current steward becomes
 * unavailable or yields stewardship.
 */
export function transferSharedLeadership({
  repoRoot = process.cwd(),
  storageDir = null,
  manifestPath = join(repoRoot, "agents.manifest.json"),
  manifest = null,
  fromAgent = null,
  toAgent,
  by = "owner",
  reason = "stewardship_rotation",
  approvedByOwner = false,
  nowMs = Date.now(),
} = {}) {
  assertSlotOperator(repoRoot, by);
  const loadedManifest = manifest
    ? structuredClone(manifest)
    : JSON.parse(readFileSync(manifestPath, "utf8"));
  const currentOwner = lower(fromAgent || loadedManifest.shared?.owner || resolveArchitectName(loadedManifest));
  const nextOwner = lower(toAgent);
  const actor = lower(by) || "owner";

  if (!nextOwner || !loadedManifest.agents?.[nextOwner]) {
    throw new Error(`Unknown replacement co-leader '${toAgent}'. Known: ${Object.keys(loadedManifest.agents || {}).join(", ")}.`);
  }
  if (currentOwner === nextOwner) {
    return { transferred: false, previousOwner: currentOwner, newOwner: nextOwner, manifest: loadedManifest };
  }

  const ownerApproved = Boolean(approvedByOwner && (actor === "owner" || actor === "human" || actor === "carlos"));
  if (approvedByOwner && !ownerApproved) {
    throw new Error("approvedByOwner leadership transfer override requires owner authorization (by='owner' | 'human' | 'carlos').");
  }

  const msgDir = messagesDirFor(repoRoot, storageDir);
  const heartbeats = readHeartbeats({ repoRoot, storageDir: msgDir });
  const hb = heartbeats[currentOwner] || null;
  const hbAgeMs = hb?.updatedAt ? Math.max(0, nowMs - new Date(hb.updatedAt).getTime()) : null;
  const hbActive = Boolean(hb && hbAgeMs !== null && hbAgeMs <= HEARTBEAT_TTL_MS && ACTIVE_HB_STATES.has(hb.state));

  const currentCfg = loadedManifest.agents?.[currentOwner] || {};
  const wtPath = resolveAgentWorktree(currentOwner, currentCfg, loadedManifest, repoRoot);
  const git = inspectWorktreeGit(wtPath, loadedManifest.integrationBranch || loadedManifest.defaultBranch || "main");

  const selfYield = actor === currentOwner;
  if (!selfYield && !ownerApproved) {
    const reasons = [];
    if (hbActive) reasons.push(`'${currentOwner}' has a fresh '${hb.state}' heartbeat (${Math.round((hbAgeMs || 0) / 1000)}s ago).`);
    if (git.dirtyCount > 0) reasons.push(`'${currentOwner}'s worktree has ${git.dirtyCount} uncommitted file(s): ${git.dirtyFiles.join(", ")}.`);
    if (reasons.length > 0) {
      throw new Error(
        `Shared-stewardship transfer refused:\n- ${reasons.join("\n- ")}\nHave '${currentOwner}' initiate the transfer or pass owner approval (--approve-takeover).`,
      );
    }
  }

  loadedManifest.shared = {
    ...(loadedManifest.shared || { paths: [] }),
    owner: nextOwner,
  };
  if (existsSync(manifestPath)) {
    atomicWriteJson(manifestPath, loadedManifest);
  }

  const bus = new MessageBus({ storageDir: msgDir, persist: true, watch: false });
  bus.publish({
    sender: actor === "owner" || actor === "carlos" ? "human" : actor,
    receiver: "all",
    role: actor === "owner" || actor === "human" || actor === "carlos" ? ROLES.SUPERVISOR : ROLES.COLEADER,
    type: MESSAGE_TYPES.SYSTEM_EVENT,
    content: `Shared-file stewardship (shared.owner) transferred atomically from ${currentOwner} to ${nextOwner} (${reason}).`,
    metadata: {
      previousOwner: currentOwner,
      newOwner: nextOwner,
      reason,
    },
  });

  return {
    transferred: true,
    previousOwner: currentOwner,
    newOwner: nextOwner,
    reason,
    manifest: loadedManifest,
  };
}
