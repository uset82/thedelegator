/**
 * Fault-Tolerant Checkpointing, Liveness Reconciliation & Atomic Ownership Transfer
 *
 * Enables equal technical co-leaders to survive token/usage limits, context
 * exhaustion, session termination, provider failures, or IDE crashes without:
 *   1. Losing implementation context (task ID, criteria, branch/SHA, tests, ADRs, blockers),
 *   2. Permitting two agents to own the same write lane simultaneously, or
 *   3. Assuming a silent agent has stopped executing without reconciling its state.
 *
 * What isn't safe by itself needs the user's yes. takeover.mjs asks for it.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MessageBus } from "./bus.mjs";
import { containsSecret, inspectWorktreeGit, resolveAgentWorktree, resolveArchitectName } from "./board.mjs";
import { allowFiles } from "./cases.mjs";
import { autoStartEnabled, pauseConsent, readConsent } from "./consent.mjs";
import { assertDisjoint, matches } from "./lanes.mjs";
import { dropTouched, touched } from "./presence.mjs";
import { MESSAGE_TYPES, ROLES } from "./protocol.mjs";
import { stamp } from "./store.mjs";
import {
  buildAssignmentsSnapshot,
  listAssignments,
  normalizeTaskId,
  normalizeTests,
  recordReceipt,
  resolveAssignment,
} from "./receipts.mjs";
import { loadPersistedTasks, upsertTask } from "./tasks.mjs";
import { HUMAN, displayName, findMember, validNames } from "./team.mjs";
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

/** The `code` of the error for a takeover that only the user can allow. Its `takeover` says what the user has to know. */
export const NEEDS_THE_USER = "RECONCILIATION_REQUIRED";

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
 *
 * `sure`: it is certain that `agent` itself says so (caller.mjs). A yield frees
 * the task for the others only then. Anybody can write a name.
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
  sure = false,
  now = stamp(), // like every receipt, so that this one doesn't look older than the one before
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
    sure: Boolean(yielded && sure),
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
          ...(record.sure ? { detail: `Yielded at checkpoint ${record.checkpointId}${reason ? ` (${reason})` : ""}${resolvedSha ? ` @ ${resolvedSha.slice(0, 7)}` : ""}` } : { detail: givenUp(id, displayName(who, manifest)), unsure: true }),
        },
        at: ts,
      });
    }
    bus.publish({
      sender: who,
      receiver: "all",
      role: agentCfg.role || ROLES.COLEADER,
      type: MESSAGE_TYPES.PROGRESS_REPORT,
      content: `${id} — Checkpoint saved${resolvedSha ? ` @ ${resolvedSha.slice(0, 7)}` : ""}${reason ? ` (${reason})` : ""}. ${record.sure ? "Yielded cleanly for peer takeover" : givenUp(id, displayName(who, manifest))}.\nSummary: ${cleanSummary || "progress saved"}${normalizedRemaining.length ? `\nRemaining: ${normalizedRemaining.join("; ")}` : ""}`,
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

/** What the user reads about a yield when it isn't certain who that was. */
export const givenUp = (what, who) => `Somebody gave ${what} up in the name of ${who}, and it isn't certain who that was`;

/** What the one that yielded has to know when it isn't certain who that was, or null. */
export const yieldNote = ({ yielded, sure, agent, taskId }, manifest) =>
  yielded && !sure ? `It isn't certain that you are ${displayName(agent, manifest)}, so this doesn't free ${taskId} by itself: when somebody takes it in the next ${DEFAULT_STALE_SIGNAL_MS / 60_000} minutes, the user is asked.` : null;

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
  // An open assignment says who has it. Anybody can save a checkpoint, and that
  // changes the card too, so those two only count when there is no assignment.
  const holding = matchingAssignments.length ? matchingAssignments.map((s) => s.agent) : [persistedTasks[id]?.owner, checkpoint?.agent];
  const holders = [...new Set(holding.map(lower).filter(Boolean))];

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
    holders,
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
          deliveryId: activeAssignment.latestDelivery?.deliveryId ?? null,
          waitingOn: activeAssignment.waitingOn,
          unsure: activeAssignment.state === "needs_intervention" && activeAssignment.unsure,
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
 * agent without risking dual execution or lost uncommitted work. `signs` is
 * what speaks against it, for the question to the user.
 */
export function reconcileAgentBeforeTakeover({
  inspection,
  approved = false,
  staleMs = DEFAULT_STALE_SIGNAL_MS,
  nowMs = Date.now(),
} = {}) {
  const blockers = [];
  const signs = [];
  const block = (sign, text) => {
    signs.push(sign);
    blockers.push(text);
  };

  if (!inspection?.incumbent) {
    return { ok: true, mode: "unowned", warnings: [], blockers, signs };
  }

  const { state: assignState = null, turn = null, lastSignal = null, unsure = false } = inspection.assignment ?? {};
  // It counts until that one goes on with the task, or gets it again.
  const yielded = inspection.checkpoint?.yielded && inspection.checkpoint.agent === inspection.incumbent && [null, "needs_intervention"].includes(assignState);
  const yieldedCleanly = Boolean(yielded && inspection.checkpoint.sure);
  const signalAge = lastSignal?.at ? Math.max(0, nowMs - new Date(lastSignal.at).getTime()) : Infinity;

  // Somebody else may have written that to get the task, while the one that has it still works.
  if (yielded && !yieldedCleanly && nowMs - new Date(inspection.checkpoint.createdAt).getTime() < staleMs) {
    block({ sign: "unsure" }, `${inspection.taskId} was given up in the name of '${inspection.incumbent}', and it isn't certain who that was.`);
  } else if (unsure && !yieldedCleanly && signalAge < staleMs) {
    block({ sign: "unsure", blocked: true }, `${inspection.taskId} was reported as blocked in the name of '${inspection.incumbent}', and it isn't certain who that was.`);
  }

  if (inspection.heartbeat?.active && !yieldedCleanly) {
    block(
      { sign: "active", doing: inspection.heartbeat.state },
      `${inspection.incumbent} emitted an active '${inspection.heartbeat.state}' heartbeat ${Math.round((inspection.heartbeat.ageMs || 0) / 1000)}s ago.`,
    );
  }

  if (
    !yieldedCleanly &&
    (assignState === "starting" ||
      assignState === "unconfirmed" ||
      // One that was only requested has no confirmedBy yet.
      ((assignState === "working" || unsure) && turn && turn.confirmedBy !== "agent" && !turn.status))
  ) {
    block(
      { sign: "turn" },
      `${inspection.incumbent} has an uncompleted connector turn in state '${assignState}' (assignment ${inspection.assignment.assignmentId}).`,
    );
  }

  if ((inspection.git?.dirtyCount || 0) > 0) {
    block(
      { sign: "uncommitted", files: inspection.git.dirtyFiles },
      `${inspection.incumbent}'s worktree (${inspection.git.path}) has ${inspection.git.dirtyCount} uncommitted file(s): ${inspection.git.dirtyFiles.join(", ")}.`,
    );
  }

  if (!yieldedCleanly && assignState === "working" && signalAge < staleMs) {
    block(
      { sign: "reported", minutes: Math.round(staleMs / 60_000) },
      `${inspection.incumbent}'s assignment is '${assignState}' with a recent signal (${Math.round(signalAge / 1000)}s < ${Math.round(staleMs / 1000)}s threshold) and no voluntary yield checkpoint.`,
    );
  }

  if (approved) {
    return { ok: true, mode: "owner_approved", warnings: blockers, blockers: [], signs };
  }

  if (blockers.length > 0) {
    return {
      ok: false,
      mode: "reconciliation_required",
      warnings: [],
      blockers,
      signs,
      error: `Takeover refused — cannot assume '${inspection.incumbent}' has stopped executing:\n- ${blockers.join("\n- ")}\nHave '${inspection.incumbent}' commit its files and save a yielded checkpoint, or let the user decide: delegator_reassign asks them.`,
    };
  }

  return { ok: true, mode: yieldedCleanly ? "voluntary_yield" : "reconciled_inactive", warnings: [], blockers: [], signs };
}

/** "R  old.js -> new.js", as git says it, is new.js. */
export const fileIn = (line) => line.replace(/^\S{1,2}\s+/, "").replace(/^.* -> /, "").replace(/^"(.*)"$/, "$1");

/**
 * What somebody changed while the files were its own may stay, because the next
 * one goes on with it. Without this it would be told to take that back.
 */
export function leaveAsItIs(ctx, { agent, files, by }) {
  allowFiles(ctx, { agent, files, minutes: 0, by, reason: "The files were its own until now." });
  for (const t of touched(ctx, agent)) if (matches(t.path, files)) dropTouched(ctx, agent, t.path);
}

/** Who signs a hand-over: a member, or the user. That it is the user, the caller has to know. */
function signerIn(name, manifest) {
  const id = lower(name) === HUMAN ? HUMAN : findMember(name, manifest);
  if (!id) throw new Error(`Nobody here is called "${name}". Valid names: ${validNames(manifest)}.`);
  return id;
}

function isAnchorLane(glob, agentName) {
  const prefix = `lanes/${agentName}/`;
  return glob === `lanes/${agentName}/**` || glob.startsWith(prefix);
}

/** Move write lanes from one member to another in this copy of the team file, or say why that can't be. */
function moveLanes(manifest, { source, target, lanes }) {
  const requestedLanes = normalizeStringList(lanes, 50, 240);
  if (requestedLanes.length === 0) return [];
  const srcOwns = [...(manifest.agents[source].owns || [])];
  const dstOwns = [...(manifest.agents[target].owns || [])];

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
  }

  if (srcOwns.length === 0) {
    srcOwns.push(`lanes/${source}/**`);
  }

  manifest.agents[source].owns = srcOwns;
  manifest.agents[target].owns = dstOwns;

  const problems = assertDisjoint(manifest);
  if (problems.length > 0) {
    throw new Error(`Refused lane transfer — resulting manifest is not disjoint: ${problems.join("; ")}`);
  }
  return requestedLanes;
}

/**
 * Atomically transfer task ownership (and optionally specific write lanes in
 * `agents.manifest.json`) from `fromAgent` to `toAgent` after reconciliation.
 *
 * What isn't safe by itself is refused with the code NEEDS_THE_USER. `approved`
 * is the user's yes to this one takeover, `{ proposal }` when it answers a
 * question. Pass it on only when it comes from the page or the user's own
 * terminal, never because a caller says so.
 *
 * `check(takeover)` can still object, by throwing, before anything changes. It
 * isn't asked about what the user approved or what the other one gave up itself.
 */
export function reassignTask({
  repoRoot = process.cwd(),
  storageDir = null,
  manifestPath = join(repoRoot, "agents.manifest.json"),
  manifest = null,
  taskId,
  fromAgent = null,
  toAgent,
  by = null,
  lanes = [],
  reason = "temporary_unavailable",
  approved = null,
  check = null,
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
  const target = findMember(toAgent, loadedManifest);
  if (!target) {
    throw new Error(`Unknown target agent '${toAgent}'. Known: ${Object.keys(loadedManifest.agents || {}).join(", ")}.`);
  }
  const actor = signerIn(by || target, loadedManifest);

  const named = fromAgent ? (findMember(fromAgent, loadedManifest) ?? lower(fromAgent)) : null;
  const inspection = inspectRecoveryState({
    repoRoot,
    storageDir,
    manifest: loadedManifest,
    taskId,
    agent: named,
    nowMs,
  });
  const source = named || inspection.incumbent || "";
  if (!source) {
    throw new Error(`Cannot determine current owner of ${inspection.taskId}; pass fromAgent explicitly.`);
  }
  if (source === target) {
    throw new Error(`Source and replacement agent are both '${target}'.`);
  }
  if (!loadedManifest.agents?.[source]) {
    throw new Error(`Unknown source agent '${source}'.`);
  }
  // Naming somebody else would look at the wrong one, and find it idle.
  if (inspection.holders.length > 0 && !inspection.holders.includes(source)) {
    const show = (name) => displayName(name, loadedManifest);
    throw new Error(`${inspection.taskId} is with ${show(inspection.holders[0])}, not with ${show(source)}. Name the one who has it, or leave the name out.`);
  }

  // All of it is checked before the first change, so what is refused changes nothing.
  const said = [summary, reason, ...normalizeStringList(remainingWork), ...normalizeStringList(acceptanceCriteria)].join("\n");
  if (containsSecret(said)) throw new Error("Refused: the hand-over contains a secret (API key, token, or database URL).");
  const movedLanes = moveLanes(loadedManifest, { source, target, lanes });

  const reconciliation = reconcileAgentBeforeTakeover({
    inspection,
    approved: Boolean(approved),
    staleMs,
    nowMs,
  });
  const { assignmentId = null, state = null, deliveryId = null } = inspection.assignment ?? {};
  const takeover = { what: "task", taskId: inspection.taskId, from: source, to: target, lanes: movedLanes, assignmentId, state, deliveryId };
  if (!approved && reconciliation.mode !== "voluntary_yield") check?.(takeover);
  if (!reconciliation.ok) {
    throw Object.assign(new Error(reconciliation.error), { code: NEEDS_THE_USER, takeover: { ...takeover, signs: reconciliation.signs } });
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
  if (movedLanes.length > 0) {
    if (existsSync(manifestPath)) atomicWriteJson(manifestPath, loadedManifest);
    leaveAsItIs({ repoRoot, storageDir: msgDir }, { agent: source, files: movedLanes, by: actor });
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
        ...(approved ? { approvedBy: HUMAN, proposal: approved.proposal ?? null } : {}),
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
    inspection.git.dirtyCount > 0 ? `Not committed yet, in ${inspection.git.path}: ${inspection.git.dirtyFiles.map(fileIn).join(", ")}. Look at that before you start.` : null,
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
 * unavailable or yields stewardship. While nobody has the shared files they are
 * the user's to give. `approved` and `check` are what they are in reassignTask.
 *
 * The one that has them can give them away. `sure`: it is certain that `by` is
 * the one that asks (caller.mjs).
 */
export function transferSharedLeadership({
  repoRoot = process.cwd(),
  storageDir = null,
  manifestPath = join(repoRoot, "agents.manifest.json"),
  manifest = null,
  fromAgent = null,
  toAgent,
  by = null,
  reason = "stewardship_rotation",
  sure = false,
  approved = null,
  check = null,
  nowMs = Date.now(),
} = {}) {
  assertSlotOperator(repoRoot, by);
  const loadedManifest = manifest
    ? structuredClone(manifest)
    : JSON.parse(readFileSync(manifestPath, "utf8"));
  const show = (name) => displayName(name, loadedManifest);
  const currentOwner = findMember(loadedManifest.shared?.owner, loadedManifest);
  const nextOwner = findMember(toAgent, loadedManifest);
  if (!nextOwner) {
    throw new Error(`Unknown replacement co-leader '${toAgent}'. Known: ${Object.keys(loadedManifest.agents || {}).join(", ")}.`);
  }
  const actor = signerIn(by || nextOwner, loadedManifest);
  // Naming somebody else would look at the wrong one, and find it idle.
  if (fromAgent && (findMember(fromAgent, loadedManifest) ?? lower(fromAgent)) !== currentOwner) {
    throw new Error(`The shared files are with ${currentOwner ? show(currentOwner) : "nobody"}, not with ${show(fromAgent)}. Leave the name out.`);
  }
  if (containsSecret(reason)) throw new Error("Refused: the reason contains a secret (API key, token, or database URL).");
  if (currentOwner === nextOwner) {
    return { transferred: false, previousOwner: currentOwner, newOwner: nextOwner, manifest: loadedManifest };
  }

  const msgDir = messagesDirFor(repoRoot, storageDir);
  const givesAway = actor === currentOwner && sure;
  const signs = [];
  const reasons = [];
  if (!currentOwner) {
    signs.push({ sign: "nobody" });
    reasons.push("Nobody has them, so only the user gives them to somebody.");
  } else if (!givesAway) {
    if (actor === currentOwner) {
      signs.push({ sign: "unsure" });
      reasons.push(`They were given up in the name of '${currentOwner}', and it isn't certain who that was.`);
    }
    const hb = readHeartbeats({ repoRoot, storageDir: msgDir })[currentOwner] || null;
    const hbAgeMs = hb?.updatedAt ? Math.max(0, nowMs - new Date(hb.updatedAt).getTime()) : null;
    if (hb && hbAgeMs !== null && hbAgeMs <= HEARTBEAT_TTL_MS && ACTIVE_HB_STATES.has(hb.state)) {
      signs.push({ sign: "active", doing: hb.state });
      reasons.push(`'${currentOwner}' has a fresh '${hb.state}' heartbeat (${Math.round(hbAgeMs / 1000)}s ago).`);
    }
    const wtPath = resolveAgentWorktree(currentOwner, loadedManifest.agents[currentOwner], loadedManifest, repoRoot);
    const git = inspectWorktreeGit(wtPath, loadedManifest.integrationBranch || loadedManifest.defaultBranch || "main");
    if (git.dirtyCount > 0) {
      signs.push({ sign: "uncommitted", files: git.dirtyFiles });
      reasons.push(`'${currentOwner}'s worktree has ${git.dirtyCount} uncommitted file(s): ${git.dirtyFiles.join(", ")}.`);
    }
  }
  const takeover = { what: "shared", taskId: null, from: currentOwner, to: nextOwner };
  if (!approved && !givesAway) check?.(takeover);
  if (signs.length > 0 && !approved) {
    throw Object.assign(
      new Error(`Shared-stewardship transfer refused:\n- ${reasons.join("\n- ")}\n${currentOwner ? `Have '${currentOwner}' initiate the transfer, or let` : "Let"} the user decide: delegator_transfer_lead asks them.`),
      { code: NEEDS_THE_USER, takeover: { ...takeover, signs } },
    );
  }

  loadedManifest.shared = {
    ...(loadedManifest.shared || { paths: [] }),
    owner: nextOwner,
  };
  if (existsSync(manifestPath)) {
    atomicWriteJson(manifestPath, loadedManifest);
  }
  if (currentOwner) leaveAsItIs({ repoRoot, storageDir: msgDir }, { agent: currentOwner, files: loadedManifest.shared.paths ?? [], by: actor });

  const bus = new MessageBus({ storageDir: msgDir, persist: true, watch: false });
  bus.publish({
    sender: actor,
    receiver: "all",
    role: actor === HUMAN ? ROLES.SUPERVISOR : ROLES.COLEADER,
    type: MESSAGE_TYPES.SYSTEM_EVENT,
    content: `Shared-file stewardship (shared.owner) transferred atomically from ${currentOwner ?? "nobody"} to ${nextOwner} (${reason}).`,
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
