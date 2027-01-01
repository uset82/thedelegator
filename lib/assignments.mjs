/**
 * Assignments — the actions of the v2 contract, and the board's view of them.
 *
 *   assignTask             the lead gives one task to one agent, with receipts
 *   deliverAssignment      the agent delivers on the commit it tested
 *   decideDelivery         the lead accepts, or requests changes on, one delivery
 *   acknowledgeAssignment  the agent says: received, started, or blocked
 *   releaseAssignment      the owner allows one more start after an intervention
 *   buildAttention         who works, who waits for the lead, who needs the owner
 *
 * The CLI and the MCP server both call these, so each rule lives in one place.
 * See docs/v2-contract.md.
 */

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { MessageBus } from "./bus.mjs";
import { containsSecret, integrationCheck, resolveArchitectName } from "./board.mjs";
import { autoStartEnabled, readConsent } from "./consent.mjs";
import { assertSlotOperator, slotDisplay } from "./zcode-operator.mjs";
import { CODEX_CONNECTOR } from "./connectors/codex-app-server.mjs";
import { cleanChecked, saveCheck } from "./evidence.mjs";
import { assignmentMetadata, assignmentRequestMetadata, classifyDeliveryTier, decisionMetadata, deliveryMetadata, previewRequestMetadata, wakeEligibility } from "./protocol.mjs";
import { cleanFiles, HUMAN, activeLead, displayName, findMember, leadershipOf, reviewerFor, supervisionOf, wrongModel } from "./team.mjs";
import * as lanes from "./lanes.mjs";
import { askFirstFor } from "./threads.mjs";
import { assignmentFromMessage, buildAssignmentsSnapshot, listAssignmentRequests, listAssignments, listPreviewRequests, openAssignmentRequest, recordReceipt, resolveAssignment, wakeSummaries } from "./receipts.mjs";
import { attributeUsage, describeUsage, intervalRate, readUsageSamples, REPORTING } from "./usage.mjs";

const lower = (s) => String(s ?? "").trim().toLowerCase();
const short = (sha) => (sha ? String(sha).slice(0, 7) : "no SHA");
const messagesDir = (repoRoot, storageDir) => storageDir || join(repoRoot, ".delegator", "messages");
const busFor = (repoRoot, storageDir) => new MessageBus({ storageDir: messagesDir(repoRoot, storageDir), persist: true });
const sameSha = (a, b) => Boolean(a && b && (String(a).startsWith(String(b)) || String(b).startsWith(String(a))));

function gitOut(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** IM-02: the files a delivery commit changes. The tier gate reads git, never a caller's list. */
function changedFilesOf(commit, cwd) {
  const opts = { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 };
  const paths = (out) => [...new Set(String(out).split("\0").filter(Boolean))];
  try {
    const listed = paths(execFileSync("git", ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", "-z", commit], opts));
    if (listed.length) return listed;
  } catch {}
  // A merge commit has no single-parent diff-tree listing; compare it with its first parent.
  try {
    return paths(execFileSync("git", ["diff", "--name-only", "-z", `${commit}^`, commit], opts));
  } catch {
    return [];
  }
}

export { classifyDeliveryTier };

/** Resolve HEAD or a short SHA once in this checkout. Missing objects fail here. */
export function resolveCommit(sha, cwd = process.cwd()) {
  const asked = String(sha ?? "").trim();
  if (!asked) throw new Error("Name the commit you tested (--sha=<sha>, or --sha=HEAD in your worktree).");
  const spec = /^head$/i.test(asked) ? "HEAD" : asked;
  try {
    return gitOut(["rev-parse", "--verify", `${spec}^{commit}`], cwd).toLowerCase();
  } catch {
    throw new Error(`Commit ${asked} does not exist in ${cwd}.`);
  }
}

function isAncestor(older, newer, cwd) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", older, newer], { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    return true;
  } catch {
    return false;
  }
}

function testsKey(tests = {}) {
  return JSON.stringify({
    command: tests?.command ? String(tests.command) : null,
    result: tests?.result ? String(tests.result) : null,
    untested: tests?.untested ? String(tests.untested) : null,
  });
}

function leadOrHuman(manifest, ctx) {
  return activeLead(manifest, ctx).name || HUMAN;
}

/**
 * How the person signed before "human" was the one name for that: "owner", or
 * the name the team file has for the project's owner. It only counts in what
 * was written back then: nobody can sign with it now.
 */
function olderNames(manifest) {
  const owner = lower(manifest.leadership?.owner);
  return ["owner", owner, owner.split(/\s+/)[0]].filter((name) => name && !manifest.agents?.[name]);
}

function normalizeTrackId(track) {
  const id = lower(track);
  if (!id) return "main";
  if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(id)) throw new Error(`A track id is 1-24 lowercase letters, digits, "_" or "-" (e.g. second).`);
  return id;
}

/** The Second Leader; leadershipOf().secondLead once SL-01 lands, with a manifest fallback. */
function secondLeadName(manifest = {}) {
  const info = leadershipOf(manifest);
  const raw = info?.secondLead ?? manifest?.leadership?.secondLead ?? null;
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const key = lower(raw);
  const name = findMember(raw, manifest) ?? (manifest.agents?.[key] ? key : null);
  return name && name !== info.lead ? name : null;
}

/**
 * The team picture the shared Ask me first lock reads (lib/threads.mjs): who leads,
 * who is the second leader, who the members are, and the tracked assignments so a
 * cancelled receipt can settle a task's gate.
 */
function askFirstTeam({ repoRoot, storageDir = null, manifest = {}, messages = [] }) {
  return {
    lead: activeLead(manifest, { repoRoot, storageDir }).name,
    secondLead: secondLeadName(manifest),
    members: Object.keys(manifest.agents || {}),
    work: assignmentStates({ repoRoot, storageDir, manifest, messages }),
  };
}

/** Who may close a review by the team file alone: the lead, co-leads/coleaders and architects, and the person. */
function deciders(manifest = {}) {
  const set = new Set([resolveArchitectName(manifest), HUMAN, ...olderNames(manifest)]);
  const collaborative = manifest.leadership?.mode === "collaborative" || manifest.leadership?.equalCoLeaders === true;
  for (const [name, a] of Object.entries(manifest.agents || {})) {
    if (collaborative || a?.role === "architect" || a?.role === "reviewer" || a?.role === "coleader") {
      set.add(name);
    }
  }
  return set;
}

/**
 * Does a decision in the history count? `decidedAs` was written when it was
 * made, by whoever had the right to at that moment, so changing the team
 * later doesn't undo what was already decided.
 */
const canDecideWith = (manifest) => {
  const leads = deciders(manifest);
  return (sender, assignment, msg = null) =>
    sender !== assignment.agent && (Boolean(msg?.metadata?.decidedAs) || leads.has(sender) || sender === assignment.assignedBy);
};

/** The reviewer the task itself names, or null. */
export const taskReviewer = (messages, assignment) => messages.find((m) => m.id === assignment?.assignmentId)?.metadata?.reviewer ?? null;

/**
 * In what role `sender` may close a review of `author`'s work now, or null.
 * The backup only while it leads, or for the delegator's own work. A member
 * running another model than the one you asked for closes nothing.
 */
export function decidesAs({ manifest = {}, ctx = {}, sender, author, assignment = null, messages = [] }) {
  if (sender === HUMAN) return "user";
  if (!manifest.agents?.[sender] || sender === author || wrongModel(manifest, sender, ctx)) return null;
  const { lead, backup, reviewer } = leadershipOf(manifest);
  if (sender === lead) return "delegator";
  if (sender === secondLeadName(manifest)) return "second-lead";
  if (sender === activeLead(manifest, ctx).name) return "backup";
  if (sender === reviewer || (assignment && sender === taskReviewer(messages, assignment))) return "reviewer";
  if (sender === backup && author === lead) return "backup";
  if (assignment && sender === assignment.assignedBy) return "assigner";
  return deciders(manifest).has(sender) ? "co-lead" : null;
}

function findAssignment(messages, { assignmentId, taskId, agent }) {
  const all = listAssignments(messages);
  const a = resolveAssignment(all, { assignmentId, taskId, agent });
  if (!a) {
    if (assignmentId) throw new Error(`No assignment ${assignmentId} (with receipts) on the bus.`);
    // An IDE did what a chat message asked and wanted to confirm it as a task.
    const has = [...new Set(all.filter((x) => x.agent === agent && !x.superseded).map((x) => x.taskId))].slice(-5);
    throw new Error(`${taskId ? `No assignment of ${String(taskId).toUpperCase()} to ${agent || "?"}.` : "Say which task it is."} ${has.length ? `Tasks given to ${agent}: ${has.join(", ")}.` : `${agent || "It"} was given no task, so there is nothing to confirm. Tell the team with delegator_send.`}`);
  }
  return a;
}

/** Work that isn't finished yet, so somebody still has it. */
export const isOpen = (a) => !a.superseded && ["assigned", "received", "starting", "working", "changes_requested", "needs_intervention", "unconfirmed"].includes(a.state);

// ── who is available, and leasing their idle files ───────────────────────────

function gitDirtyFiles(cwd) {
  try {
    const raw = execFileSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const parts = raw.split("\0");
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i];
      if (!entry || entry.length < 4) continue;
      const status = entry.slice(0, 2);
      const path = entry.slice(3).replaceAll("\\", "/");
      if (status[0] === "R" || status[0] === "C") i++; // rename/copy: skip the previous path
      if (path) out.push(path);
    }
    return out;
  } catch {
    return [];
  }
}

function memberDirtyFiles(repoRoot, manifest) {
  const dirty = {};
  for (const path of gitDirtyFiles(repoRoot)) {
    const owner = lanes.ownerOf(path, manifest)?.agent ?? null;
    if (!owner || !manifest.agents?.[owner]) continue;
    (dirty[owner] ??= []).push(path);
  }
  for (const name of Object.keys(dirty)) dirty[name] = [...new Set(dirty[name])].sort();
  return dirty;
}

/**
 * Who is free to take work? A member is `busy` while any assignment is open
 * (assigned, received, starting, working, changes requested, needs
 * intervention, unconfirmed); otherwise `available`. `clean` means their own
 * lane has no uncommitted changes. Never reads or changes files.
 *
 * Returns an array of member rows. The array also carries `.available` and
 * `.busy` name lists, `.byName`, `.members` and `.generatedAt`.
 */
export function memberAvailability(ctx = {}, manifest = ctx.manifest ?? {}) {
  const repoRoot = ctx.repoRoot ?? process.cwd();
  const storageDir = ctx.storageDir ?? null;
  const now = typeof ctx.now === "number" ? ctx.now : Date.now();
  const messages = Array.isArray(ctx.messages) ? ctx.messages : busFor(repoRoot, storageDir).messages;
  const assignments = assignmentStates({ repoRoot, storageDir, manifest, messages, now });
  const dirty = memberDirtyFiles(repoRoot, manifest);
  const rows = Object.keys(manifest.agents ?? {}).map((name) => {
    const open = assignments.filter((a) => a.agent === name && isOpen(a));
    const current = open.find((a) => a.state === "working") ?? open[0] ?? null;
    const dirtyFiles = dirty[name] ?? [];
    const busy = open.length > 0;
    return {
      name,
      agent: name,
      show: displayName(name, manifest),
      ide: manifest.agents?.[name]?.ide ?? null,
      role: manifest.agents?.[name]?.role ?? null,
      available: !busy,
      busy,
      state: busy ? "busy" : "available",
      clean: dirtyFiles.length === 0,
      dirtyFiles,
      taskId: current?.taskId ?? null,
      assignmentId: current?.assignmentId ?? null,
      track: current ? current.track ?? "main" : null,
      assignedBy: current?.assignedBy ?? null,
      reason: busy ? `working on ${current?.taskId ?? "a task"} (${current?.state ?? "assigned"})` : "no open assignment",
      open: open.map((a) => ({
        taskId: a.taskId,
        assignmentId: a.assignmentId,
        state: a.state,
        track: a.track ?? "main",
        assignedBy: a.assignedBy,
      })),
    };
  });
  const out = rows.slice();
  out.available = rows.filter((r) => r.available).map((r) => r.name);
  out.busy = rows.filter((r) => r.busy).map((r) => r.name);
  out.members = rows.slice();
  out.byName = Object.fromEntries(rows.map((r) => [r.name, r]));
  out.generatedAt = new Date(now).toISOString();
  for (const row of rows) if (!(row.name in out)) out[row.name] = row;
  return out;
}

/** What the user was asked about a takeover (takeover.mjs) is no question any more: somebody else has it by now, or it was delivered since. */
export function movedOn(asked, { work, manifest }) {
  if (asked.what === "shared") return findMember(manifest.shared?.owner, manifest) !== asked.from;
  if (!asked.assignmentId) return false; // it was never given as a task with receipts, so nothing tells
  const a = work.find((x) => x.assignmentId === asked.assignmentId);
  if (!a || a.superseded || ["cancelled", "transferred", "integrated"].includes(a.state)) return true;
  return (a.latestDelivery?.deliveryId ?? null) !== asked.deliveryId || (a.state === "accepted" && asked.state !== "accepted");
}

/** The state of every tracked assignment, newest first, from its messages and receipts. */
export function assignmentStates({ repoRoot, storageDir = null, manifest = {}, messages = [], now = Date.now() }) {
  const { assignments } = buildAssignmentsSnapshot({
    repoRoot,
    storageDir: messagesDir(repoRoot, storageDir),
    messages,
    lead: resolveArchitectName(manifest),
    canDecide: canDecideWith(manifest),
    now,
  });
  // Whoever left the team doesn't keep a task that somebody else has now.
  const here = (a) => Boolean(manifest.agents?.[a.agent]);
  for (const a of assignments) if (!here(a) && isOpen(a) && assignments.some((b) => b.taskId === a.taskId && here(b) && b.assignedAt > a.assignedAt)) a.superseded = true;
  return assignments;
}

/**
 * Open, non-superseded assignments that need an honest wake nudge now, with
 * manifest-aware receipt states: `assigned` with no received/started receipt
 * past the grace window, `changes_requested` whose review decision is unseen
 * past the grace window, or `working` whose owner's presence and lastSignal
 * have BOTH been silent for `stuckWorkingMs` (default 3 minutes) while not
 * actively working another assignment. Active working IDEs are left alone.
 * Cooldown / max attempts (from wake telemetry) cap retries so no IDE is ever
 * spammed. `wakeRecords` accepts `wakeSummaries(ctx)`, an event array, or is
 * left empty to read `.delegator/supervision/wakes/`.
 */
export function assignmentsNeedingWake(
  ctx = {},
  { now = Date.now(), graceMs = 45_000, cooldownMs = 60_000, maxAttempts = 3, stuckWorkingMs = 180_000, wakeRecords = {} } = {},
) {
  const at = wakeNow(now);
  const manifest = ctx.manifest ?? {};
  const repoRoot = ctx.repoRoot ?? process.cwd();
  const storageDir = ctx.storageDir ?? null;
  const messages = Array.isArray(ctx.messages) ? ctx.messages : busFor(repoRoot, storageDir).messages;
  const states = Array.isArray(ctx.states) ? ctx.states : assignmentStates({ repoRoot, storageDir, manifest, messages, now: at });
  const options = {
    now: at,
    wakeRecords,
    graceMs,
    cooldownMs,
    maxAttempts,
    stuckWorkingMs,
  };
  return wakeEligibility(states, { ...ctx, repoRoot, storageDir, manifest, messages }, options);
}

/** `now` as milliseconds, accepting a Date or an ISO string like the other wake helpers. */
function wakeNow(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : Date.now();
  }
  if (typeof value === "string" && value.trim()) {
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : Date.now();
  }
  return Date.now();
}

const stateOf = ({ assignmentId, ...context }) => assignmentStates(context).find((s) => s.assignmentId === assignmentId);

export function assignTask({ repoRoot, storageDir = null, manifest = {}, sender, receiver, taskId, content, revision = 1, threadId = null, reviewer = null, recoveryFrom = null, track = null, files = [], askFirst = false, attachments = [] } = {}) {
  const from = lower(sender);
  assertSlotOperator(repoRoot, from);
  const to = findMember(receiver, manifest) ?? lower(receiver);
  if (!from) throw new Error("Say who assigns it (sender / --from).");
  const known = `Known: ${Object.keys(manifest.agents || {}).join(", ") || "none"}.`;
  if (from !== HUMAN && !manifest.agents?.[from]) throw new Error(`Unknown sender '${from}'. ${known}`);
  if (!manifest.agents?.[to]) throw new Error(`Unknown agent '${to}'. ${known}`);
  const checks = lower(reviewer) ? (findMember(reviewer, manifest) ?? (lower(reviewer) === HUMAN ? HUMAN : null)) : null;
  if (lower(reviewer) && !checks) throw new Error(`Unknown reviewer '${reviewer}'. ${known}`);
  if (checks === to) throw new Error(`${displayName(to, manifest)} can't review its own work. Name another reviewer, or none.`);
  const ctx = { repoRoot, storageDir };
  const bus = busFor(repoRoot, storageDir);
  // CM-05 point 6: an IDE waiting for the user's yes on Ask me first cannot hand its
  // work to somebody else. Questions and other talk stay allowed; only the human
  // (who also posts from the page) is never stopped here. A recovery hand-over is
  // let through: only reassignTask passes recoveryFrom, and the lock travels with
  // the task it is about anyway.
  if (from !== HUMAN && !recoveryFrom && askFirstFor(bus.messages, from, askFirstTeam({ repoRoot, storageDir, manifest, messages: bus.messages })).length) {
    throw new Error("You are waiting for the user's yes on Ask me first, so you cannot assign tasks yet.");
  }
  const text = String(content ?? "").trim();
  if (!text) throw new Error("An assignment needs a description.");
  if (containsSecret(text)) throw new Error("Refused: the assignment appears to contain a secret.");
  const trackId = normalizeTrackId(track);
  const taskFiles = cleanFiles(files);
  const metadata = assignmentMetadata({ taskId, revision, threadId, recoveryFrom, track: trackId, files: taskFiles });
  // CM-05 point 7: the flag and the attachments go into the first task_assign write
  // itself (never stamped on afterwards), so another process sees them at once. Only
  // the human, who also posts from the page, can ask for a yes first or attach
  // files; an IDE's askFirst and attachments are dropped.
  if (askFirst === true && from === HUMAN) metadata.askFirst = true;
  if (from === HUMAN && Array.isArray(attachments) && attachments.length) metadata.attachments = attachments;
  const body = text.toUpperCase().startsWith(metadata.taskId) ? text : `${metadata.taskId} — ${text}`;
  if (checks) metadata.reviewer = checks;
  const lead = activeLead(manifest, ctx).name;
  const second = secondLeadName(manifest);
  const bySecond = Boolean(second && from === second && from !== lead);
  if (bySecond) {
    const blockers = assignmentStates({ repoRoot, storageDir, manifest, messages: bus.messages })
      .filter((a) => a.agent === to && isOpen(a) && (a.track ?? "main") === "main");
    if (blockers.length) {
      const current = blockers.find((a) => a.state === "working") ?? blockers[0];
      throw new Error(`${displayName(to, manifest)} is ${current.state} on ${current.taskId} on the Main track; the Second Leader cannot pull an IDE away from the Main Delegator's active task.`);
    }
  }
  // Files owned by an available, clean teammate are leased to the assignee.
  const leases = [];
  if (taskFiles.length) {
    const byOwner = new Map();
    for (const file of taskFiles) {
      const owner = lanes.ownerOf(file, manifest)?.agent ?? null;
      if (!owner || owner === to || owner === from || !manifest.agents?.[owner]) continue;
      if (!byOwner.has(owner)) byOwner.set(owner, []);
      byOwner.get(owner).push(file);
    }
    for (const [owner, owned] of byOwner) {
      const row = memberAvailability(ctx, manifest).byName?.[owner];
      if (bySecond) {
        if (!row?.available || row?.busy) {
          throw new Error(`${displayName(owner, manifest)} is busy${row?.taskId ? ` on ${row.taskId}` : ""}; the Second Leader can only take files from an available teammate.`);
        }
        if (!row?.clean) {
          throw new Error(`${displayName(owner, manifest)} still has uncommitted changes (${row.dirtyFiles.slice(0, 4).join(", ")}); files can only be leased from a clean teammate.`);
        }
      } else if (!row?.available || !row?.clean) {
        continue; // the lead keeps its existing freedom; only idle files are leased
      }
      // WorkBuddy owns leaseIdleFilesForTask in lib/lanes.mjs (SL-04). Until its export is present, skip leasing.
      if (typeof lanes.leaseIdleFilesForTask !== "function") continue;
      const lease = lanes.leaseIdleFilesForTask({
        repoRoot,
        storageDir,
        manifest,
        taskId: metadata.taskId,
        agent: to,
        owner,
        files: owned,
        by: from,
        minutes: 120,
        now: Date.now(),
        reason: `Leased from idle teammate ${owner} for ${metadata.taskId}`,
      });
      if (lease && lease.ok === false) throw new Error(lease.error || `Could not lease ${owned.join(", ")} from ${owner} for ${metadata.taskId}.`);
      if (lease) leases.push(lease);
    }
  }
  const msg = bus.publish({
    sender: from,
    receiver: to,
    role: manifest.agents?.[from]?.role || (from === "human" ? "supervisor" : "architect"),
    type: "task_assign",
    content: body,
    metadata,
  });
  return { assignmentId: msg.id, taskId: metadata.taskId, revision: metadata.revision, receiver: to, track: trackId, files: taskFiles, leases, timestamp: msg.timestamp };
}

export function deliverAssignment({
  repoRoot,
  storageDir = null,
  manifest = {},
  agent,
  assignmentId = null,
  taskId = null,
  sha,
  branch = null,
  tests = {},
  checked = null,
  content = "",
  cwd = null,
  replace = false,
  replaceReason = null,
  tier0 = null,
  humanRequestedReview = false,
} = {}) {
  const who = lower(agent);
  assertSlotOperator(repoRoot, who);
  const bus = busFor(repoRoot, storageDir);
  const a = findAssignment(bus.messages, { assignmentId, taskId, agent: who });
  if (a.agent !== who) throw new Error(`${a.taskId} (${a.assignmentId}) is assigned to ${a.agent}, not ${who}.`);
  // CM-05 point 5: an IDE waiting for the user's yes on Ask me first may not deliver
  // until the human says yes (or the request is cancelled / withdrawn).
  if (askFirstFor(bus.messages, who, askFirstTeam({ repoRoot, storageDir, manifest, messages: bus.messages })).length) {
    throw new Error("Ask me first is still waiting for the user's yes.");
  }

  const checkout = cwd || repoRoot || process.cwd();
  const commit = resolveCommit(sha, checkout);
  const summary = String(content ?? "").trim() || `${a.taskId} delivered for review`;
  if (containsSecret([summary, tests.command, tests.untested, replaceReason].filter(Boolean).join("\n"))) {
    throw new Error("Refused: the delivery appears to contain a secret.");
  }

  // IM-02: the tier comes from the files this commit really changes, never from a
  // caller. A reviewer named on the task, or an explicit human request for a code
  // review, keeps an independent IDE reviewer even on a green Tier 1 delivery. Only
  // a Tier 1 delivery with passing Tier 0 evidence waits for the human's Ship-or-
  // Review. Without Tier 0 it behaves as before (an independent reviewer).
  const changedFiles = changedFilesOf(commit, checkout);
  const named = taskReviewer(bus.messages, a) ?? null;
  const askedLLM = humanRequestedReview === true || Boolean(named && named !== HUMAN);
  const metadata = deliveryMetadata({
    taskId: a.taskId,
    assignmentId: a.assignmentId,
    sha: commit,
    branch,
    tests,
    files: changedFiles,
    tier0,
    humanRequestedReview: askedLLM,
  });
  const ctx = { repoRoot, storageDir };
  const receiver =
    metadata.reviewTier === "tier1" && metadata.tier0?.passed === true && !askedLLM
      ? HUMAN
      : reviewerFor({ manifest, ctx, author: who, assignedBy: a.assignedBy, named });

  const s = stateOf({ repoRoot, storageDir, manifest, messages: bus.messages, assignmentId: a.assignmentId });
  const latest = s?.latestDelivery ?? null;
  const openReview = latest && !latest.decision;
  const newEvidence = tier0 != null || humanRequestedReview === true;
  if (latest && sameSha(commit, latest.sha) && testsKey(tests) === testsKey(latest.tests || {}) && openReview) {
    const prev = bus.messages.find((m) => m.id === latest.deliveryId) ?? null;
    const prevMeta = prev?.metadata ?? {};
    // An identical retry stays one delivery. New Tier 0 evidence or a changed review
    // request (a human-requested review) is a new delivery on the same SHA. A default
    // checkedAt is not evidence that differs: only one the caller gave must match.
    const prevTier0 = prevMeta.tier0 ?? null;
    const nextTier0 = metadata.tier0 ?? null;
    const sameTier0 =
      prevTier0 === null || nextTier0 === null
        ? prevTier0 === nextTier0
        : prevTier0.passed === nextTier0.passed &&
          prevTier0.sha === nextTier0.sha &&
          JSON.stringify(prevTier0.commands ?? []) === JSON.stringify(nextTier0.commands ?? []) &&
          (prevTier0.summary ?? null) === (nextTier0.summary ?? null) &&
          (!tier0?.checkedAt || prevTier0.checkedAt === nextTier0.checkedAt);
    const sameEvidence =
      !newEvidence ||
      (prev?.receiver === receiver &&
        prevMeta.reviewTier === metadata.reviewTier &&
        sameTier0 &&
        Boolean(prevMeta.humanRequestedReview) === Boolean(metadata.humanRequestedReview));
    if (sameEvidence) {
      return {
        deliveryId: latest.deliveryId,
        assignmentId: a.assignmentId,
        taskId: a.taskId,
        sha: latest.sha,
        receiver: prev?.receiver ?? receiver,
        duplicate: true,
        reviewTier: prevMeta.reviewTier ?? metadata.reviewTier,
        tierReasons: prevMeta.tierReasons ?? metadata.tierReasons,
      };
    }
  }
  if (latest?.sha && !sameSha(commit, latest.sha)) {
    const older = isAncestor(commit, latest.sha, checkout);
    const descends = isAncestor(latest.sha, commit, checkout);
    if ((older || !descends) && !replace) {
      throw new Error(
        older
          ? `Stale delivery: ${short(commit)} is an ancestor of the latest delivery ${short(latest.sha)}. Pass replace: true and replaceReason to replace it.`
          : `Delivery ${short(commit)} does not descend from the latest delivery ${short(latest.sha)}. Pass replace: true and replaceReason for a rebase or changed evidence.`,
      );
    }
    if (replace && !String(replaceReason ?? "").trim()) throw new Error("Say why this delivery replaces the latest one (replaceReason).");
  }

  metadata.revision = a.revision;
  metadata.deliverySha = commit;
  if (replace) {
    metadata.replace = true;
    metadata.replaceReason = String(replaceReason).trim().slice(0, 300);
  }
  const how = cleanChecked(checked);
  if (how) metadata.checked = how;
  const body = [
    summary.toUpperCase().startsWith(a.taskId) ? summary : `${a.taskId} — ${summary}`,
    "",
    `Tested commit: ${metadata.sha}${metadata.branch ? ` on ${metadata.branch}` : ""}`,
    `Test: ${metadata.tests.command || "(no command given)"} → ${metadata.tests.result}`,
    `Not tested: ${metadata.tests.untested || "(not stated)"}`,
  ].join("\n");
  const msg = bus.publish({
    sender: who,
    receiver,
    role: manifest.agents?.[who]?.role || "builder",
    type: "review_request",
    content: body,
    metadata,
  });
  saveCheck({ repoRoot, storageDir }, { by: who, checked: how, messageId: msg.id, taskId: a.taskId });
  return { deliveryId: msg.id, assignmentId: a.assignmentId, taskId: a.taskId, revision: a.revision, sha: metadata.sha, receiver: msg.receiver, reviewTier: metadata.reviewTier, tierReasons: metadata.tierReasons };
}

export function decideDelivery({
  repoRoot,
  storageDir = null,
  manifest = {},
  sender,
  assignmentId = null,
  taskId = null,
  agent = null,
  deliveryId = null,
  sha = null,
  verdict,
  checked = null,
  content = "",
} = {}) {
  const from = lower(sender);
  assertSlotOperator(repoRoot, from);
  const bus = busFor(repoRoot, storageDir);
  const a = findAssignment(bus.messages, { assignmentId, taskId, agent: lower(agent) });
  if (from === a.agent) throw new Error("An agent cannot close the review of its own delivery.");
  const ctx = { repoRoot, storageDir };
  const decidedAs = decidesAs({ manifest, ctx, sender: from, author: a.agent, assignment: a, messages: bus.messages });
  if (!decidedAs) {
    const model = wrongModel(manifest, from, ctx);
    if (model) throw new Error(`${displayName(from, manifest)} should run ${model.wanted} and is running ${model.running}, so it can't close reviews now. The user knows.`);
    throw new Error(`Only the lead (${resolveArchitectName(manifest)}), the Second Leader, a co-lead, the user, or whoever assigned ${a.taskId} can close its review.`);
  }
  const s = stateOf({ repoRoot, storageDir, manifest, messages: bus.messages, assignmentId: a.assignmentId });
  const preview = deliveryId ? listPreviewRequests(bus.messages).find((p) => p.previewId === deliveryId) : null;
  if (preview) throw new Error(`${deliveryId} is a WIP preview, not a formal delivery. A preview cannot be accepted.`);
  const delivery = deliveryId ? s.deliveries.find((d) => d.deliveryId === deliveryId) : s.latestDelivery;
  if (!delivery) throw new Error(deliveryId ? `${deliveryId} is not a delivery of ${a.assignmentId}.` : `${a.taskId} has no delivery to review yet.`);
  if (delivery !== s.latestDelivery) {
    throw new Error(`That delivery was replaced by ${s.latestDelivery.deliveryId} (${short(s.latestDelivery.sha)}); review the newer one.`);
  }
  if (sha && delivery.sha && !sameSha(sha, delivery.sha)) {
    throw new Error(`That decision names ${short(sha)}, not the latest delivery ${short(delivery.sha)}.`);
  }
  if (String(verdict ?? "").trim().toLowerCase() === "accepted" && listPreviewRequests(bus.messages).some((p) => p.previewId === delivery.deliveryId)) {
    throw new Error("A WIP preview cannot be accepted. Ask for a formal delivery on a tested commit.");
  }
  const metadata = decisionMetadata({ taskId: a.taskId, assignmentId: a.assignmentId, deliveryId: delivery.deliveryId, sha: delivery.sha, verdict });
  metadata.decidedAs = decidedAs;
  const how = cleanChecked(checked);
  if (how) metadata.checked = how;
  else if (metadata.verdict === "accepted" && decidedAs !== "user" && supervisionOf(manifest).mode === "block") {
    const run = manifest.checks?.verify ? `run ${manifest.checks.verify}` : "run its tests, or use a real tool";
    throw new Error(`Check it before you accept it: ${run} on commit ${short(delivery.sha)}, then decide again and say in \`checked\` what you ran and what it showed.`);
  }
  const label = metadata.verdict === "accepted" ? "review accepted (not integrated yet)" : "changes requested";
  const note = String(content ?? "").trim();
  if (note && containsSecret(note)) throw new Error("Refused: the decision appears to contain a secret.");
  const msg = bus.publish({
    sender: from,
    receiver: a.agent,
    role: manifest.agents?.[from]?.role || "architect",
    type: "review_decision",
    content: `${a.taskId} @ ${short(delivery.sha)}: ${label}${note ? `\n\n${note}` : ""}`,
    metadata,
  });
  saveCheck(ctx, { by: from, checked: how, messageId: msg.id, taskId: a.taskId });
  return { decisionId: msg.id, assignmentId: a.assignmentId, deliveryId: delivery.deliveryId, sha: delivery.sha, verdict: metadata.verdict, decidedAs };
}

/**
 * A builder asks to be assigned planned work. Identical open requests from the
 * same agent, task and SHA collapse to one pending item. This is not a delivery.
 */
export function requestAssignment({
  repoRoot,
  storageDir = null,
  manifest = {},
  agent,
  proposedTaskId,
  planPhase = null,
  title = null,
  sha = null,
  tests = {},
  caveats = null,
  questionIds = [],
  content = "",
} = {}) {
  const who = lower(agent);
  assertSlotOperator(repoRoot, who);
  if (!manifest.agents?.[who]) throw new Error(`Unknown agent '${who}'.`);
  const metadata = assignmentRequestMetadata({ proposedTaskId, planPhase, sha, tests, caveats, questionIds, title });
  const bus = busFor(repoRoot, storageDir);
  const existing = openAssignmentRequest(bus.messages, { agent: who, proposedTaskId: metadata.proposedTaskId, sha: metadata.sha, requestKey: metadata.requestKey });
  if (existing) return { ...existing, duplicate: true };
  const text = String(content ?? "").trim() || `${metadata.proposedTaskId} — request assignment${title ? `: ${title}` : ""}`;
  if (containsSecret([text, caveats, tests.command].filter(Boolean).join("\n"))) throw new Error("Refused: the request appears to contain a secret.");
  const to = leadOrHuman(manifest, { repoRoot, storageDir });
  const msg = bus.publish({
    sender: who,
    receiver: to,
    role: manifest.agents?.[who]?.role || "builder",
    type: "assignment_request",
    content: text,
    metadata,
  });
  return { requestId: msg.id, ...metadata, agent: who, askedAt: msg.timestamp, duplicate: false };
}

/**
 * The lead groups, links, assigns or declines pending requests.
 * Requested work stays unapprovable until a formal assignment exists.
 */
export function resolveAssignmentRequest({
  repoRoot,
  storageDir = null,
  manifest = {},
  sender,
  requestIds = [],
  action,
  taskId = null,
  receiver = null,
  assignmentId = null,
  reviewer = null,
  reason = null,
  content = "",
} = {}) {
  const from = lower(sender);
  assertSlotOperator(repoRoot, from);
  const lead = leadOrHuman(manifest, { repoRoot, storageDir });
  if (from !== HUMAN && from !== lead && from !== resolveArchitectName(manifest)) {
    throw new Error(`Only the lead (${lead}) or the user can resolve assignment requests.`);
  }
  const verb = String(action ?? "").trim().toLowerCase();
  if (!["assign", "link", "decline"].includes(verb)) throw new Error('action is one of: assign, link, decline.');
  const ids = (Array.isArray(requestIds) ? requestIds : [requestIds]).map((id) => String(id ?? "").trim()).filter(Boolean);
  if (!ids.length) throw new Error("Name the request ids to resolve.");
  const bus = busFor(repoRoot, storageDir);
  const open = listAssignmentRequests(bus.messages).filter((r) => r.state === "requested");
  const chosen = ids.map((id) => open.find((r) => r.requestId === id)).filter(Boolean);
  if (chosen.length !== ids.length) throw new Error("One of those requests is missing or already resolved.");
  if (verb === "decline" && !String(reason ?? "").trim()) throw new Error("Say why the request is declined.");

  const evidence = chosen.map((r) => ({
    requestId: r.requestId,
    proposedTaskId: r.proposedTaskId,
    planPhase: r.planPhase,
    sha: r.sha,
    tests: r.tests,
    caveats: r.caveats,
    questionIds: r.questionIds,
  }));
  const resolvedQuestionIds = [...new Set(chosen.flatMap((r) => r.questionIds))];
  let assigned = null;
  if (verb === "assign") {
    const to = lower(receiver) || chosen[0].agent;
    const id = taskId || chosen[0].proposedTaskId;
    const body = String(content ?? "").trim() || `Grouped ${chosen.map((r) => r.proposedTaskId).join(", ")} into ${String(id).toUpperCase()}`;
    assigned = assignTask({ repoRoot, storageDir, manifest, sender: from, receiver: to, taskId: id, content: body, reviewer });
  } else if (verb === "link") {
    const all = listAssignments(bus.messages);
    assigned = resolveAssignment(all, { assignmentId, taskId, agent: lower(receiver) || chosen[0].agent });
    if (!assigned) throw new Error("Link needs an existing assignmentId, or taskId and receiver.");
  }

  const resolution = {
    kind: "assignment_resolution",
    action: verb,
    requestIds: ids,
    evidence,
    resolvedQuestionIds,
    ...(assigned ? { taskId: assigned.taskId, assignmentId: assigned.assignmentId } : {}),
    ...(reason ? { reason: String(reason).slice(0, 300) } : {}),
    ...(verb === "assign" && assignmentId ? { supersedes: assignmentId } : {}),
  };
  const msg = bus.publish({
    sender: from,
    receiver: chosen[0].agent,
    role: manifest.agents?.[from]?.role || (from === HUMAN ? "supervisor" : "architect"),
    type: "progress_report",
    content: String(content ?? "").trim() || `${verb} ${ids.length} assignment request(s)`,
    metadata: { ...resolution, ...(resolvedQuestionIds.length ? { resolves: resolvedQuestionIds } : {}) },
  });
  return { resolutionId: msg.id, action: verb, requestIds: ids, evidence, resolvedQuestionIds, assignment: assigned };
}

/** Early WIP feedback. Never a formal delivery and never acceptable. */
export function requestPreview({
  repoRoot,
  storageDir = null,
  manifest = {},
  agent,
  taskId,
  sha = null,
  files = [],
  summary = "",
  tests = {},
} = {}) {
  const who = lower(agent);
  assertSlotOperator(repoRoot, who);
  const bus = busFor(repoRoot, storageDir);
  const a = findAssignment(bus.messages, { taskId, agent: who });
  if (a.agent !== who) throw new Error(`${a.taskId} is assigned to ${a.agent}, not ${who}.`);
  const metadata = previewRequestMetadata({ taskId: a.taskId, sha, files, summary, tests });
  const text = String(summary ?? "").trim() || `${a.taskId} — WIP preview`;
  if (containsSecret([text, tests.command].filter(Boolean).join("\n"))) throw new Error("Refused: the preview appears to contain a secret.");
  const msg = bus.publish({
    sender: who,
    receiver: reviewerFor({ manifest, ctx: { repoRoot, storageDir }, author: who, assignedBy: a.assignedBy, named: taskReviewer(bus.messages, a) }),
    role: manifest.agents?.[who]?.role || "builder",
    type: "preview_request",
    content: text,
    metadata: { ...metadata, assignmentId: a.assignmentId },
  });
  return { previewId: msg.id, assignmentId: a.assignmentId, taskId: a.taskId, preview: true, sha: metadata.sha ?? null };
}

/** The agent's own word about an assignment addressed to it. */
export function acknowledgeAssignment({ repoRoot, storageDir = null, manifest = {}, agent, assignmentId = null, taskId = null, state, note = null, inspectedSha = null, source = "mcp", key = null, sure = true } = {}) {
  const who = lower(agent);
  assertSlotOperator(repoRoot, who);
  const bus = busFor(repoRoot, storageDir);
  const a = findAssignment(bus.messages, { assignmentId, taskId, agent: who });
  if (a.agent !== who) throw new Error(`${a.taskId} (${a.assignmentId}) is assigned to ${a.agent}, not ${who}.`);
  if (note && containsSecret(note)) throw new Error("Refused: the note appears to contain a secret.");
  const s = stateOf({ repoRoot, storageDir, manifest, messages: bus.messages, assignmentId: a.assignmentId });
  if (s.state === "transferred") {
    throw new Error(`${a.taskId} (${a.assignmentId}) was transferred away from ${who}; wait for a fresh assignment.`);
  }
  const tag = String(key || Date.now()).replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40) || String(Date.now());
  const base = { repoRoot, storageDir: messagesDir(repoRoot, storageDir), assignmentId: a.assignmentId, by: who, source };

  if (state === "received") return recordReceipt({ ...base, kind: "received", data: { note } });
  if (state === "started") {
    const requiredSha = a.recoveryFrom?.sha ? String(a.recoveryFrom.sha).trim().toLowerCase() : null;
    if (requiredSha) {
      const givenSha = String(inspectedSha ?? "").trim().toLowerCase();
      const matches = Boolean(givenSha && givenSha.length >= 4 && (requiredSha.startsWith(givenSha) || givenSha.startsWith(requiredSha)));
      if (!matches) {
        throw new Error(
          `Recovery verification required: ${a.taskId} was recovered from ${a.recoveryFrom.agent} @ ${requiredSha.slice(0, 7)}. Inspect the last verified commit/checkpoint first and pass inspectedSha="${requiredSha.slice(0, 7)}".`,
        );
      }
    }
    return recordReceipt({
      ...base,
      kind: "started",
      suffix: `a${s.attempt}-agent-${tag}`,
      data: { attempt: s.attempt, via: source, note, ...(inspectedSha ? { inspectedSha: String(inspectedSha).trim().toLowerCase() } : {}) },
    });
  }
  if (state === "blocked") {
    if (!note) throw new Error("Say what blocks you, so the owner knows what to do.");
    return recordReceipt({ ...base, kind: "intervention", suffix: `a${s.attempt}-blocked-${tag}`, data: { attempt: s.attempt, reason: "blocked", detail: note, ...(sure ? {} : { unsure: true }) } });
  }
  throw new Error("state is one of: received, started, blocked.");
}

/** Owner only: after an intervention, allow exactly one more start. */
export function releaseAssignment({ repoRoot, storageDir = null, manifest = {}, assignmentId, by = "owner" } = {}) {
  assertSlotOperator(repoRoot, by);
  const bus = busFor(repoRoot, storageDir);
  const a = findAssignment(bus.messages, { assignmentId });
  const s = stateOf({ repoRoot, storageDir, manifest, messages: bus.messages, assignmentId: a.assignmentId });
  if (!["needs_intervention", "unconfirmed"].includes(s.state)) throw new Error(`${a.taskId} is ${s.state}; only an assignment waiting for the owner can be released.`);
  return recordReceipt({
    repoRoot,
    storageDir: messagesDir(repoRoot, storageDir),
    assignmentId: a.assignmentId,
    kind: "released",
    suffix: `a${s.attempt}`,
    by,
    source: "cli",
    data: { attempt: s.attempt },
  });
}

export function cancelAssignment({ repoRoot, storageDir = null, assignmentId, by = "owner", source = "cli" } = {}) {
  assertSlotOperator(repoRoot, by);
  const bus = busFor(repoRoot, storageDir);
  const a = findAssignment(bus.messages, { assignmentId });
  return recordReceipt({ repoRoot, storageDir: messagesDir(repoRoot, storageDir), assignmentId: a.assignmentId, kind: "cancelled", by, source });
}

/** An agent read these messages in its own turn: a receipt for each assignment addressed to it. */
export function receiptsFromInbox({ repoRoot, storageDir = null, agent, messages = [] } = {}) {
  const who = lower(agent);
  assertSlotOperator(repoRoot, who);
  let count = 0;
  for (const msg of messages) {
    const a = assignmentFromMessage(msg);
    if (!a || a.agent !== who) continue;
    const res = recordReceipt({ repoRoot, storageDir: messagesDir(repoRoot, storageDir), assignmentId: a.assignmentId, kind: "received", by: who, source: "mcp" });
    if (res.recorded) count++;
  }
  return count;
}

// ── the board's view ─────────────────────────────────────────────────────────

function view(s, usage) {
  return {
    assignmentId: s.assignmentId,
    taskId: s.taskId,
    revision: s.revision,
    title: s.title,
    track: s.track ?? "main",
    files: Array.isArray(s.files) ? s.files : [],
    agent: s.agent,
    assignedBy: s.assignedBy,
    assignedAt: s.assignedAt,
    state: s.state,
    waitingOn: s.waitingOn,
    reason: s.reason,
    nextStep: s.nextStep,
    lastSignal: s.lastSignal,
    lastWake: s.lastWake ?? null,
    checks: s.checks,
    superseded: Boolean(s.superseded),
    queuedBehind: s.queuedBehind,
    turn: s.turn
      ? {
          turnId: s.turn.turnId || null,
          threadId: s.turn.threadId || null,
          status: s.turn.status || null,
          startedAt: s.turn.startedAt || null,
          completedAt: s.turn.completedAt || null,
          durationMs: s.turn.durationMs ?? null,
          confirmedBy: s.turn.confirmedBy || null,
        }
      : null,
    delivery: s.latestDelivery
      ? {
          deliveryId: s.latestDelivery.deliveryId,
          sha: s.latestDelivery.sha,
          branch: s.latestDelivery.branch,
          tests: s.latestDelivery.tests,
          at: s.latestDelivery.at,
          decision: s.latestDelivery.decision || null,
        }
      : null,
    deliveries: s.deliveries.length,
    usage: usage(s),
  };
}

/**
 * Who works, who waits for the lead, who needs the owner — and the last
 * verifiable signal behind each claim. Built from the bus, the receipts, the
 * owner's start permissions, git, and usage samples; reading changes nothing.
 */
export function buildAttention({ repoRoot, storageDir = null, manifest = {}, messages = null, now = Date.now(), graceMs = undefined } = {}) {
  const dir = messagesDir(repoRoot, storageDir);
  const history = messages || busFor(repoRoot, storageDir).messages;
  const lead = resolveArchitectName(manifest);
  const consent = readConsent({ repoRoot, storageDir: dir });
  const agents = manifest.agents || {};

  const autoStartFor = (agent, a) => {
    if (!autoStartEnabled(consent, agent)) return false;
    const granted = consent.agents[agent]?.grantedAt;
    return !granted || new Date(a.assignedAt) >= new Date(granted);
  };

  const isIntegrated = integrationCheck(manifest, repoRoot);
  const wakes = wakeSummaries({ repoRoot, storageDir: dir });

  const snap = buildAssignmentsSnapshot({
    repoRoot,
    storageDir: dir,
    messages: history,
    lead,
    now,
    ...(graceMs !== undefined ? { graceMs } : {}),
    isIntegrated,
    autoStartFor,
    canDecide: canDecideWith(manifest),
    wakes,
  });

  const samples = new Map();
  const usage = (s) => {
    const connector = consent.agents?.[s.agent]?.connector || null;
    const reporting = connector === CODEX_CONNECTOR ? REPORTING.LIVE : REPORTING.NONE;
    if (!samples.has(s.agent)) samples.set(s.agent, readUsageSamples({ repoRoot, storageDir: dir, agent: s.agent }));
    const turnId = s.turn?.turnId || null;
    const attribution = turnId ? attributeUsage(samples.get(s.agent), { turnId }) : null;
    const running = s.state === "working" && !s.turn?.status;
    const rate = turnId && running ? intervalRate(samples.get(s.agent), { turnId }) : null;
    return {
      ...describeUsage({ reporting, attribution, rate, connector: attribution?.totals ? connector : null, running }),
      totals: attribution?.totals || null,
      coverage: attribution?.coverage || "none",
      rate,
    };
  };

  const order = [lead, ...Object.keys(agents).filter((n) => n !== lead)].filter((n, i, all) => all.indexOf(n) === i);
  const team = order.map((name) => {
    const s = snap.byAgent[name] || null;
    return {
      agent: name,
      title: agents[name]?.title || name,
      ...slotDisplay(repoRoot, name),
      role:
        name === lead
          ? "lead"
          : agents[name]?.role === "reviewer" || agents[name]?.role === "coleader" || manifest.leadership?.mode === "collaborative"
            ? "co-lead"
            : agents[name]?.role || "builder",
      autoStart: autoStartEnabled(consent, name),
      assignment: s ? view(s, usage) : null,
      lastWake: wakes[name] ?? null,
    };
  });

  return {
    generatedAt: new Date(now).toISOString(),
    lead,
    needsYou: snap.attention.map((s) => view(s, usage)),
    waitingOnLead: snap.waitingOnLead.map((s) => view(s, usage)),
    team,
    assignments: snap.assignments.map((s) => view(s, usage)),
    requested: snap.requested ?? listAssignmentRequests(history).filter((r) => r.state === "requested"),
    previews: snap.previews ?? listPreviewRequests(history),
    counts: snap.counts,
  };
}
