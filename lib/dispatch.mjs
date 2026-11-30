/**
 * Dispatch — the receiving side of an assignment, for an agent whose IDE can
 * be started from here (today: Codex, through its App Server).
 *
 * For one assignment addressed to the agent:
 *
 *   1. record that it was received (once, whichever instance sees it first);
 *   2. check the owner's start permission: agent, project, conversation;
 *   3. queue it if a turn is already running in that conversation;
 *   4. reserve the start — one reservation per attempt, across processes;
 *   5. start the turn, tagged with the reservation id;
 *   6. if the start request left but its reply was lost, look for the tagged
 *      turn. Found: bind it. Not found: stop and ask the owner.
 *      A second turn is never started on doubt.
 *
 * `startConnectLoop` runs that for every new assignment, one turn at a time,
 * and records how each turn ends and what it used.
 */

import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MessageBus } from "./bus.mjs";
import { checkStartPermission, readConsent } from "./consent.mjs";
import { codexUsageSample } from "./connectors/codex-app-server.mjs";
import {
  assignmentFromMessage,
  eventsFromMessages,
  listAssignments,
  readReceipts,
  recordReceipt,
  reduceAssignment,
  reserveStart,
} from "./receipts.mjs";
import { recordUsageSample } from "./usage.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "delegator.mjs");

export const defaultInstanceId = (agent) => `${agent}@${hostname()}:${process.pid}`;

/** What the agent reads at the start of its turn: the assignment, its lane, and how to deliver. */
export function turnText({ assignment, message, manifest = {}, cli = CLI }) {
  const lanes = (manifest.agents?.[assignment.agent]?.owns || []).join(", ") || "see agents.manifest.json";
  const q = (s) => `"${s}"`;
  return [
    `[TheDelegator] ${assignment.taskId} (revision ${assignment.revision}) from ${assignment.assignedBy}. Assignment id: ${assignment.assignmentId}`,
    "",
    String(message?.content || "").trim(),
    "",
    `Your lane: ${lanes}. Starting this turn does not widen it and gives no right to integrate or publish.`,
    "When you are done, deliver for review in one step, from your worktree:",
    `  node ${q(cli)} deliver --agent=${assignment.agent} --assignment=${assignment.assignmentId} --sha=<tested commit> --branch=<branch> --test-cmd=${q("<command>")} --test-result=passed|failed|not_run --untested=${q("<what you did not test>")} --text=${q("<summary>")}`,
    "or call the MCP tool delegator_deliver with the same fields. Name the commit you tested; never create an empty commit to justify a test.",
  ].join("\n");
}

function stateOf({ repoRoot, storageDir, dir, assignment, messages }) {
  const events = [
    ...readReceipts({ repoRoot, storageDir, dir, assignmentId: assignment.assignmentId }),
    ...eventsFromMessages(messages, listAssignments(messages)).filter((e) => e.assignmentId === assignment.assignmentId),
  ];
  return reduceAssignment(assignment, events);
}

/**
 * Look for the turn a lost start reply may have created, by its tag.
 * Records `started` (found) or an intervention (not found, or could not look).
 */
export async function reconcileStart({ repoRoot, storageDir = null, dir = null, assignment, attempt, clientId, threadId, connector, agent, instanceId }) {
  const rec = (kind, suffix, data) =>
    recordReceipt({ repoRoot, storageDir, dir, assignmentId: assignment.assignmentId, kind, suffix, by: agent, instanceId, source: "connector", data });
  try {
    const found = await connector.findTurnByClientId({ threadId, clientId });
    if (found?.turnId) {
      rec("started", `a${attempt}`, { attempt, turnId: found.turnId, threadId, via: "reconcile" });
      if (found.status && found.status !== "inProgress") {
        rec("turn_completed", found.turnId, { turnId: found.turnId, status: found.status });
      }
      return { outcome: "reconciled", turnId: found.turnId, status: found.status ?? null };
    }
    rec("intervention", `a${attempt}-start_unconfirmed`, { attempt, reason: "start_unconfirmed", detail: "no turn in the conversation carries this assignment's tag" });
  } catch (err) {
    rec("intervention", `a${attempt}-start_unconfirmed`, { attempt, reason: "start_unconfirmed", detail: `could not look: ${err.message}` });
  }
  return { outcome: "intervention", reason: "start_unconfirmed" };
}

/**
 * Handle one assignment message for `agent`. Safe to call any number of times,
 * from any number of processes: the receipts decide what already happened.
 */
export async function dispatchAssignment({
  repoRoot,
  storageDir = null,
  dir = null,
  messages = [],
  message,
  agent,
  connector,
  consent = null,
  project = repoRoot,
  manifest = {},
  instanceId = defaultInstanceId(agent),
  activeTurn = null,
} = {}) {
  const a = assignmentFromMessage(message);
  if (!a || a.agent !== agent) return { outcome: "skipped" };
  const history = messages.some((m) => m.id === message.id) ? messages : [...messages, message];
  const rec = (kind, suffix, data) =>
    recordReceipt({ repoRoot, storageDir, dir, assignmentId: a.assignmentId, kind, suffix, by: agent, instanceId, source: "connector", data });
  const now = () => stateOf({ repoRoot, storageDir, dir, assignment: a, messages: history });

  rec("received", "", { connector: connector.name });
  const s = now();
  if (!["assigned", "received"].includes(s.state)) return { outcome: "already_handled", state: s };

  const perm = checkStartPermission({
    consent: consent || readConsent({ repoRoot, storageDir }),
    agent,
    project,
    assignment: a,
    connector: connector.name,
    capabilities: connector.capabilities(),
  });
  if (!perm.ok) {
    rec("declined", `a${s.attempt}`, { attempt: s.attempt, reason: perm.reason, detail: perm.detail });
    return { outcome: "declined", reason: perm.reason, state: now() };
  }

  if (activeTurn && activeTurn.assignmentId !== a.assignmentId) {
    rec("queued", `a${s.attempt}-${activeTurn.assignmentId}`, { attempt: s.attempt, behind: activeTurn.assignmentId, behindTaskId: activeTurn.taskId });
    return { outcome: "queued", state: now() };
  }

  const reservation = reserveStart({
    repoRoot,
    storageDir,
    dir,
    assignmentId: a.assignmentId,
    attempt: s.attempt,
    by: agent,
    instanceId,
    connector: connector.name,
    threadId: perm.threadId,
  });
  if (!reservation.reserved) return { outcome: "duplicate", state: now() };

  try {
    const turn = await connector.startTurn({ threadId: perm.threadId, text: turnText({ assignment: a, message, manifest }), clientId: reservation.clientId });
    rec("started", `a${s.attempt}`, { attempt: s.attempt, turnId: turn.turnId, threadId: perm.threadId, via: "start" });
    return { outcome: "started", turnId: turn.turnId, state: now() };
  } catch (err) {
    if (!err.turnStartSent || err.rejectedByServer) {
      // Nothing started: the request never left, or Codex said no.
      rec("intervention", `a${s.attempt}-start_failed`, { attempt: s.attempt, reason: "start_failed", detail: err.message });
      return { outcome: "intervention", reason: "start_failed", state: now() };
    }
    rec("start_unconfirmed", `a${s.attempt}`, { attempt: s.attempt, detail: err.message });
    const res = await reconcileStart({
      repoRoot,
      storageDir,
      dir,
      assignment: a,
      attempt: s.attempt,
      clientId: reservation.clientId,
      threadId: perm.threadId,
      connector,
      agent,
      instanceId,
    });
    return { ...res, state: now() };
  }
}

/**
 * Follow the bus for one agent and start its assignments, one turn at a time.
 *
 * Only assignments made after the owner granted permission are touched; older
 * ones stay in the manual inbox. Stopping the loop loses nothing: assignments
 * stay on the bus, receipts stay on disk, and the agent can read them by hand.
 */
export function startConnectLoop({
  repoRoot,
  storageDir = null,
  dir = null,
  manifest = {},
  agent,
  connector,
  project = repoRoot,
  instanceId = defaultInstanceId(agent),
  log = () => {},
  pollMs = 3000,
  staleStartMs = 60_000,
} = {}) {
  const messagesDir = storageDir || join(repoRoot, ".delegator", "messages");
  const bus = new MessageBus({ storageDir: messagesDir, persist: true, watch: true });
  const declinedApprovals = new Map(); // turnId -> count
  const earlyCompletions = new Map(); // turnId -> turn_completed event
  let running = false;
  let again = false;
  let stopped = false;
  let firstPass = true;
  let halted = null;

  const rec = (assignmentId, kind, suffix, data) =>
    recordReceipt({ repoRoot, storageDir: messagesDir, dir, assignmentId, kind, suffix, by: agent, instanceId, source: "connector", data });

  function snapshot() {
    const messages = bus.messages;
    const all = listAssignments(messages);
    const stored = readReceipts({ repoRoot, storageDir: messagesDir, dir });
    const derived = eventsFromMessages(messages, all);
    const mine = all.filter((a) => a.agent === agent);
    const states = mine.map((a) => ({
      a,
      s: reduceAssignment(
        a,
        [...stored, ...derived].filter((e) => e.assignmentId === a.assignmentId),
      ),
    }));
    return { messages, states };
  }

  function assignmentForTurn(turnId) {
    if (!turnId) return null;
    return snapshot().states.find(({ s }) => s.turn?.turnId === turnId)?.a || null;
  }

  async function step() {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        const consent = readConsent({ repoRoot, storageDir: messagesDir });
        const grant = consent.agents?.[agent];
        const since = grant?.grantedAt ? new Date(grant.grantedAt).getTime() : Infinity;
        const { messages, states } = snapshot();
        const inScope = states.filter(({ a }) => new Date(a.assignedAt).getTime() >= since);

        // Starts that never got an answer, left by a process that died.
        for (const { a, s } of inScope) {
          const age = Date.now() - new Date(s.turn?.requestedAt || 0).getTime();
          if ((s.state === "starting" && age > staleStartMs) || s.state === "unconfirmed") {
            if (s.state === "starting") rec(a.assignmentId, "start_unconfirmed", `a${s.attempt}`, { attempt: s.attempt, detail: "the instance that requested the start stopped answering" });
            const res = await reconcileStart({
              repoRoot,
              storageDir: messagesDir,
              dir,
              assignment: a,
              attempt: s.attempt,
              clientId: s.turn?.clientId,
              threadId: s.turn?.threadId || grant?.threadId,
              connector,
              agent,
              instanceId,
            });
            log(`${a.taskId}: lost start reply → ${res.outcome}`);
          }
        }

        // Turns this connector started before a restart: their end was never seen.
        if (firstPass) {
          for (const { a, s } of inScope) {
            if (s.state !== "working" || s.turn?.confirmedBy !== "executor" || s.turn?.status || !s.turn?.turnId) continue;
            try {
              const found = s.turn.clientId ? await connector.findTurnByClientId({ threadId: s.turn.threadId, clientId: s.turn.clientId }) : null;
              if (found?.status && found.status !== "inProgress") {
                rec(a.assignmentId, "turn_completed", found.turnId, { turnId: found.turnId, status: found.status });
              } else {
                rec(a.assignmentId, "intervention", `a${s.attempt}-turn_orphaned`, { attempt: s.attempt, reason: "turn_orphaned", detail: "connector restarted mid-turn" });
              }
            } catch (err) {
              rec(a.assignmentId, "intervention", `a${s.attempt}-turn_orphaned`, { attempt: s.attempt, reason: "turn_orphaned", detail: err.message });
            }
          }
          firstPass = false;
        }

        flushCompletions();

        // One turn at a time per conversation. After a refused start, stop
        // starting anything until someone looks: the cause is rarely one task.
        if (halted) continue;
        const fresh = snapshot().states.filter(({ a }) => new Date(a.assignedAt).getTime() >= since);
        const active = fresh.find(({ s }) => s.state === "working" && s.turn?.confirmedBy === "executor" && !s.turn?.status);
        const waiting = fresh.filter(({ s }) => ["assigned", "received"].includes(s.state));
        for (const { a } of waiting) {
          const message = messages.find((m) => m.id === a.assignmentId);
          const res = await dispatchAssignment({
            repoRoot,
            storageDir: messagesDir,
            dir,
            messages,
            message,
            agent,
            connector,
            consent,
            project,
            manifest,
            instanceId,
            activeTurn: active ? { assignmentId: active.a.assignmentId, taskId: active.a.taskId } : null,
          });
          if (res.outcome !== "already_handled" && res.outcome !== "skipped") log(`${a.taskId}: ${res.outcome}${res.reason ? ` (${res.reason})` : ""}${res.turnId ? ` turn ${res.turnId}` : ""}`);
          if (res.outcome === "intervention" && res.reason === "start_failed") {
            halted = res.reason;
            log(`auto-start halted: ${a.taskId} could not be started. Fix the cause, then restart \`delegator connect ${agent}\`.`);
          }
          if (["started", "reconciled", "intervention"].includes(res.outcome)) break; // the rest queue behind it
        }
        flushCompletions();
      } while (again && !stopped);
    } catch (err) {
      log(`connect loop: ${err.message}`);
    } finally {
      running = false;
    }
  }

  // A very short turn can end before its start reply is processed; its end
  // waits here until the `started` receipt names the turn.
  function recordCompletion(ev) {
    const a = assignmentForTurn(ev.turnId);
    if (!a) return false;
    rec(a.assignmentId, "turn_completed", ev.turnId, {
      turnId: ev.turnId,
      status: ev.status,
      durationMs: ev.durationMs,
      declinedApprovals: declinedApprovals.get(ev.turnId) || 0,
    });
    log(`${a.taskId}: turn ${ev.status}`);
    return true;
  }
  function flushCompletions() {
    for (const [turnId, ev] of earlyCompletions) if (recordCompletion(ev)) earlyCompletions.delete(turnId);
  }

  const offTurn = connector.on("turn_completed", (ev) => {
    if (!recordCompletion(ev) && ev.turnId) earlyCompletions.set(ev.turnId, ev);
    void step(); // the next assignment may start now
  });
  const offUsage = connector.on("usage", (ev) => {
    const a = assignmentForTurn(ev.turnId);
    const sample = codexUsageSample({ agent, assignmentId: a?.assignmentId ?? null, taskId: a?.taskId ?? null, notification: ev });
    if (sample) {
      try {
        recordUsageSample({ repoRoot, storageDir: messagesDir, sample });
      } catch {}
    }
  });
  const offApproval = connector.on("approval_requested", (ev) => {
    if (ev.turnId) declinedApprovals.set(ev.turnId, (declinedApprovals.get(ev.turnId) || 0) + 1);
    log(`declined an approval request (${ev.method}); the connector never approves`);
  });

  bus.on("message", (msg) => {
    if (msg.type === "task_assign" && String(msg.receiver).toLowerCase() === agent) void step();
  });
  const timer = setInterval(() => void step(), pollMs);
  timer.unref?.();
  void step();

  return {
    step,
    async stop() {
      stopped = true;
      clearInterval(timer);
      offTurn();
      offUsage();
      offApproval();
      bus.close();
      await connector.close?.();
    },
  };
}
