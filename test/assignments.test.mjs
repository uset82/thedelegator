/**
 * The v2 contract through the doors agents and the owner actually use: the
 * MCP tools, and the hub's /api/assignments.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageBus } from "../lib/bus.mjs";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { Orchestrator } from "../lib/orchestrator.mjs";
import { createBridgeServer } from "../lib/server.mjs";
import { allowedNow } from "../lib/cases.mjs";
import * as lanes from "../lib/lanes.mjs";
import { giveBack, markSeen, noteWindow } from "../lib/presence.mjs";
import { assignmentsNeedingWake as protocolAssignmentsNeedingWake } from "../lib/protocol.mjs";
import { recordReceipt, recordWakeEvent } from "../lib/receipts.mjs";
import {
  acknowledgeAssignment,
  assignTask,
  assignmentStates,
  assignmentsNeedingWake,
  buildAttention,
  cancelAssignment,
  classifyDeliveryTier,
  decideDelivery,
  decidesAs,
  deliverAssignment,
  memberAvailability,
  requestAssignment,
} from "../lib/assignments.mjs";
import { reassignTask } from "../lib/recovery.mjs";
import { withdraw } from "../lib/guidance.mjs";

const manifest = {
  version: 1,
  project: "garden",
  defaultBranch: "main",
  shared: { owner: "claude", paths: ["package.json"] },
  agents: {
    claude: { role: "architect", branch: "feat/claude", owns: ["docs/**"] },
    antigravity: { role: "reviewer", branch: "feat/antigravity", owns: ["server/**"] },
    codex: { role: "builder", branch: "codex/garden", owns: ["web/**"] },
    deepseek: { role: "builder", branch: "feat/deepseek", owns: ["tests/**"] },
  },
};

function repo(team = manifest) {
  const root = mkdtempSync(join(tmpdir(), "delegator-assignments-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe", encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(root, "agents.manifest.json"), JSON.stringify(team));
  git("add", "-A");
  git("commit", "-qm", "init");
  const storageDir = join(root, ".delegator", "messages");
  const mcp = createMcpStdioHandler({ repoRoot: root, manifest: team, storageDir });
  const call = async (name, args) => mcp.callTool(name, args);
  return { root, storageDir, git, call, cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}

test("MCP: assign → inbox leaves a receipt → started → deliver on a SHA → only the lead closes the review", async () => {
  const r = repo();
  try {
    const sha = r.git("rev-parse", "HEAD");
    const assigned = await r.call("delegator_assign", { sender: "claude", receiver: "codex", taskId: "g1", content: "verify the favourite restore in Chromium" });
    assert.equal(assigned.taskId, "G1");

    const inbox = await r.call("delegator_inbox", { agent: "codex" });
    assert.equal(inbox.receipts, 1, "reading the assignment in its own turn is a receipt");
    let view = await r.call("delegator_assignments", { agent: "codex" });
    assert.equal(view.assignments[0].state, "received");
    assert.equal(view.assignments[0].lastSignal.text, "The agent read the assignment");

    await r.call("delegator_receipt", { agent: "codex", taskId: "G1", state: "started", key: "turn-1" });
    const again = await r.call("delegator_receipt", { agent: "codex", taskId: "G1", state: "started", key: "turn-1" });
    assert.equal(again.duplicate, true, "the same key never records twice");

    await assert.rejects(() => r.call("delegator_deliver", { agent: "deepseek", taskId: "G1", sha, testResult: "passed" }), /No assignment of G1 to deepseek\. deepseek was given no task, so there is nothing to confirm\. Tell the team with delegator_send\./);
    await assert.rejects(() => r.call("delegator_receipt", { agent: "codex", taskId: "G2", state: "started" }), /No assignment of G2 to codex\. Tasks given to codex: G1\./);
    await assert.rejects(() => r.call("delegator_deliver", { agent: "codex", taskId: "G1", sha: "not-a-sha", testResult: "passed" }), /does not exist|commit that was tested/);
    const delivery = await r.call("delegator_deliver", {
      agent: "codex",
      taskId: "G1",
      sha,
      branch: "codex/garden",
      testCommand: "npx playwright test garden --project=chromium",
      testResult: "passed",
      untested: "Firefox",
      content: "restore keeps the bass draft",
    });
    assert.equal(delivery.receiver, "claude", "the review request goes back to whoever assigned it");

    await assert.rejects(() => r.call("delegator_decide", { sender: "codex", taskId: "G1", agent: "codex", verdict: "accepted" }), /own delivery/);
    await assert.rejects(() => r.call("delegator_decide", { sender: "deepseek", taskId: "G1", agent: "codex", verdict: "accepted" }), /Only the lead/);

    // A raw message cannot do what the tool refuses: a builder's "approval" does not count.
    await r.call("delegator_send", { sender: "deepseek", receiver: "codex", type: "review_decision", content: "G1 lgtm", taskId: "G1", verdict: "approved" });
    view = await r.call("delegator_assignments", {});
    assert.equal(view.assignments.find((a) => a.taskId === "G1").state, "delivered");
    assert.equal(view.waitingOnLead.length, 1);

    const decision = await r.call("delegator_decide", { sender: "claude", taskId: "G1", agent: "codex", verdict: "changes_requested", content: "add Firefox" });
    assert.equal(decision.deliveryId, delivery.deliveryId);
    view = await r.call("delegator_assignments", {});
    const g1 = view.assignments.find((a) => a.taskId === "G1");
    assert.equal(g1.state, "changes_requested");
    assert.deepEqual(g1.checks, { tests: "passed", review: "changes_requested", integrated: false });
  } finally {
    r.cleanup();
  }
});

test("MCP: a task_assign sent with delegator_send and a task id is tracked too; a broadcast is not", async () => {
  const r = repo();
  try {
    await r.call("delegator_send", { sender: "claude", receiver: "deepseek", type: "task_assign", content: "D7 — test the IDE recipes", taskId: "D7" });
    await r.call("delegator_send", { sender: "claude", receiver: "all", type: "task_assign", content: "X1 — everyone read the contract", taskId: "X1" });
    const view = await r.call("delegator_assignments", {});
    assert.deepEqual(view.assignments.map((a) => a.taskId), ["D7"]);
    assert.equal(view.team.find((t) => t.agent === "deepseek").assignment.taskId, "D7");
    assert.equal(view.team[0].agent, "claude", "the lead comes first");
    assert.equal(view.team[0].role, "lead");
    assert.equal(view.team[1].role, "co-lead");
  } finally {
    r.cleanup();
  }
});

test("MCP: an agent can say it is blocked; the owner sees why", async () => {
  const r = repo();
  try {
    await r.call("delegator_assign", { sender: "claude", receiver: "antigravity", taskId: "A3", content: "verify the hosted route" });
    await assert.rejects(() => r.call("delegator_receipt", { agent: "antigravity", taskId: "A3", state: "blocked" }), /what blocks you/);
    await r.call("delegator_receipt", { agent: "antigravity", taskId: "A3", state: "blocked", note: "staging needs a login only the owner has" });
    const view = await r.call("delegator_assignments", {});
    assert.equal(view.needsYou.length, 1);
    assert.match(view.needsYou[0].nextStep, /Antigravity is blocked: staging needs a login only the owner has/);
  } finally {
    r.cleanup();
  }
});

test("hub: /api/assignments and /api/board carry the owner's list, behind the same local-only guard", async () => {
  const r = repo();
  const bus = new MessageBus({ storageDir: r.storageDir, persist: true });
  const orchestrator = new Orchestrator({ manifest: structuredClone(manifest), repoRoot: r.root, bus, architect: "claude", autoVerify: false });
  const hub = createBridgeServer({ orchestrator, port: 0 });
  try {
    const url = await hub.listen(0);
    bus.publish({
      sender: "claude",
      receiver: "deepseek",
      type: "task_assign",
      content: "D7 — test the IDE recipes",
      metadata: { taskId: "D7", receipts: true },
      // two minutes old: past the grace period, so it is the owner's now
      id: `msg_${Date.now() - 120_000}_abcdef12`,
      timestamp: new Date(Date.now() - 120_000).toISOString(),
    });

    const view = await (await fetch(`${url}/api/assignments`)).json();
    assert.equal(view.needsYou.length, 1);
    assert.match(view.needsYou[0].nextStep, /open the task in Deepseek's IDE/);

    const board = await (await fetch(`${url}/api/board`)).json();
    assert.equal(board.assignments.needsYou[0].taskId, "D7");

    const foreign = await fetch(`${url}/api/assignments`, { headers: { Origin: "https://evil.example" } });
    assert.equal(foreign.status, 403);
  } finally {
    await hub.close();
    bus.close();
    r.cleanup();
  }
});

test("a pending assignment request is visible and is not an accepted delivery", () => {
  const r = repo();
  try {
    const first = requestAssignment({
      repoRoot: r.root,
      storageDir: r.storageDir,
      manifest,
      agent: "codex",
      proposedTaskId: "CH2.10",
      planPhase: "p2",
      title: "chapter groundwork",
    });
    const again = requestAssignment({
      repoRoot: r.root,
      storageDir: r.storageDir,
      manifest,
      agent: "codex",
      proposedTaskId: "CH2.10",
      planPhase: "p2",
    });
    assert.equal(again.duplicate, true);
    assert.equal(again.requestId, first.requestId);
    const view = buildAttention({ repoRoot: r.root, storageDir: r.storageDir, manifest });
    assert.equal(view.requested.length, 1);
    assert.equal(view.assignments.length, 0);
    assert.equal(view.requested[0].state, "requested");
  } finally {
    r.cleanup();
  }
});

// ── SL-03: Second Leader, member availability, and idle-file leases ─────────

const secondLeadManifest = () => ({
  ...structuredClone(manifest),
  leadership: { lead: "claude", secondLead: "deepseek", reviewer: "antigravity" },
});

test("SL-03: memberAvailability tracks busy/available/clean lanes and decidesAs returns second-lead", () => {
  const team = secondLeadManifest();
  const r = repo(team);
  try {
    const ctx = { repoRoot: r.root, storageDir: r.storageDir, manifest: team };
    let availability = memberAvailability(ctx, team);
    assert.equal(Array.isArray(availability), true);
    assert.deepEqual(availability.map((row) => row.name), ["claude", "antigravity", "codex", "deepseek"]);
    assert.deepEqual([...availability.available].sort(), ["antigravity", "claude", "codex", "deepseek"]);
    assert.deepEqual(availability.busy, []);
    assert.equal(availability.members.length, 4);
    assert.equal(availability.byName.codex.state, "available");
    assert.equal(availability.byName.codex.available, true);
    assert.equal(availability.byName.codex.busy, false);
    assert.equal(availability.byName.codex.clean, true);
    assert.deepEqual(availability.byName.codex.dirtyFiles, []);
    assert.equal(availability.byName.codex.taskId, null);

    const sha = r.git("rev-parse", "HEAD");
    const assigned = assignTask({ ...ctx, sender: "claude", receiver: "codex", taskId: "M1", content: "main track work" });
    assert.equal(assigned.receiver, "codex");
    assert.equal(assigned.track, "main", "track defaults to main");
    assert.deepEqual(assigned.files, []);
    assert.deepEqual(assigned.leases, []);

    availability = memberAvailability(ctx, team);
    assert.deepEqual(availability.busy, ["codex"]);
    assert.deepEqual([...availability.available].sort(), ["antigravity", "claude", "deepseek"]);
    const busy = availability.byName.codex;
    assert.equal(busy.busy, true);
    assert.equal(busy.available, false);
    assert.equal(busy.state, "busy");
    assert.equal(busy.taskId, "M1");
    assert.equal(busy.track, "main");
    assert.equal(busy.assignedBy, "claude");
    assert.equal(busy.clean, true);

    const base = {
      manifest: team,
      ctx: { repoRoot: r.root, storageDir: r.storageDir },
      assignment: { agent: "codex", assignedBy: "claude", taskId: "M1" },
    };
    assert.equal(decidesAs({ ...base, sender: "deepseek", author: "codex" }), "second-lead");
    assert.equal(decidesAs({ ...base, sender: "deepseek", author: "deepseek" }), null, "never its own work");
    assert.equal(decidesAs({ ...base, sender: "claude", author: "codex" }), "delegator");
    assert.equal(decidesAs({ ...base, sender: "antigravity", author: "codex" }), "reviewer");
    assert.equal(decidesAs({ ...base, sender: "codex", author: "codex" }), null);

    deliverAssignment({ repoRoot: r.root, storageDir: r.storageDir, manifest: team, agent: "codex", taskId: "M1", sha, tests: { command: "node --test", result: "passed" } });
    const decided = decideDelivery({
      repoRoot: r.root,
      storageDir: r.storageDir,
      manifest: team,
      sender: "deepseek",
      taskId: "M1",
      agent: "codex",
      verdict: "accepted",
      checked: `ran node --test on ${sha}`,
    });
    assert.equal(decided.verdict, "accepted");
    assert.equal(decided.decidedAs, "second-lead");
    availability = memberAvailability(ctx, team);
    assert.equal(availability.byName.codex.busy, false, "an accepted task frees the IDE");
    assert.equal(availability.byName.codex.available, true);
  } finally {
    r.cleanup();
  }
});

test("SL-03: secondLead cannot pull a busy Main-track IDE; idle clean teammate files are leased", () => {
  const team = secondLeadManifest();
  const r = repo(team);
  try {
    const ctx = { repoRoot: r.root, storageDir: r.storageDir, manifest: team };
    const canLease = typeof lanes.leaseIdleFilesForTask === "function";

    // Idle, clean codex owns web/**: a second-track task for antigravity leases those files.
    const leased = assignTask({ ...ctx, sender: "deepseek", receiver: "antigravity", taskId: "S1", content: "build the parallel page", track: "second", files: ["web/**"] });
    assert.equal(leased.track, "second");
    assert.deepEqual(leased.files, ["web/**"]);
    if (canLease) {
      assert.equal(leased.leases.length, 1, "assignTask invokes WorkBuddy's leaseIdleFilesForTask");
      assert.equal(leased.leases[0].ok, true);
      assert.equal(leased.leases[0].owner, "codex");
      assert.equal(leased.leases[0].agent, "antigravity");
      assert.deepEqual(leased.leases[0].files, ["web/**"]);
      assert.equal(leased.leases[0].taskId, "S1");
      assert.ok(allowedNow({ repoRoot: r.root, storageDir: r.storageDir }, "antigravity").some((a) => a.files.includes("web/**")), "the allow list used by edit/commit hooks holds the lease");
    } else {
      assert.equal(leased.leases.length, 0, "the lease call is skipped until WorkBuddy's SL-04 export lands");
    }
    let board = buildAttention({ repoRoot: r.root, storageDir: r.storageDir, manifest: team, now: Date.now() });
    const s1 = board.assignments.find((a) => a.taskId === "S1");
    assert.equal(s1.track, "second");
    assert.deepEqual(s1.files, ["web/**"]);
    const view1 = board.assignments.find((a) => a.taskId === "S1");
    assert.equal(view1.track, "second");
    assert.deepEqual(view1.files, ["web/**"]);

    // A dirty owner blocks the lease and the whole assignment (nothing is published).
    mkdirSync(join(r.root, "web"), { recursive: true });
    writeFileSync(join(r.root, "web", "wip.js"), "export const wip = true;\n");
    let availability = memberAvailability(ctx, team);
    assert.equal(availability.byName.codex.available, true);
    assert.equal(availability.byName.codex.clean, false);
    assert.deepEqual(availability.byName.codex.dirtyFiles, ["web/wip.js"]);
    assert.throws(() => assignTask({ ...ctx, sender: "deepseek", receiver: "antigravity", taskId: "S2", content: "borrow dirty files", track: "second", files: ["web/wip.js"] }), /uncommitted|clean/i);
    board = buildAttention({ repoRoot: r.root, storageDir: r.storageDir, manifest: team, now: Date.now() });
    assert.equal(board.assignments.some((a) => a.taskId === "S2"), false, "the refused assignment is not published");
    if (canLease) assert.equal(allowedNow({ repoRoot: r.root, storageDir: r.storageDir }, "antigravity").some((a) => a.files.includes("web/wip.js")), false, "no lease is written for a dirty owner");
    rmSync(join(r.root, "web", "wip.js"), { force: true });

    // A Main-track task makes codex busy: the Second Leader cannot pull it or lease its files.
    const mainTask = assignTask({ ...ctx, sender: "claude", receiver: "codex", taskId: "M2", content: "main track page" });
    assert.equal(mainTask.track, "main");
    assert.throws(() => assignTask({ ...ctx, sender: "deepseek", receiver: "codex", taskId: "S3", content: "pull codex", track: "second" }), /Main track|active task|cannot pull/i);
    assert.throws(() => assignTask({ ...ctx, sender: "deepseek", receiver: "antigravity", taskId: "S4", content: "borrow busy files", track: "second", files: ["web/**"] }), /busy|available/i);
    board = buildAttention({ repoRoot: r.root, storageDir: r.storageDir, manifest: team, now: Date.now() });
    assert.equal(board.assignments.some((a) => a.taskId === "S3" || a.taskId === "S4" || a.taskId === "S5"), false, "no refused task was published");

    // Files the assignee already owns need no lease.
    const own = assignTask({ ...ctx, sender: "deepseek", receiver: "antigravity", taskId: "S6", content: "own server files", track: "second", files: ["server/**"] });
    assert.equal(own.leases.length, 0);
    assert.deepEqual(own.files, ["server/**"]);
    assert.equal(memberAvailability(ctx, team).byName.codex.dirtyFiles.length, 0);
  } finally {
    r.cleanup();
  }
});

// ── UP6-05: assignment wake eligibility and honest telemetry ────────────────

test("UP6-05: assignmentsNeedingWake respects grace, cooldown, presence and max attempts", () => {
  const r = repo();
  try {
    const ctx = { repoRoot: r.root, storageDir: r.storageDir, manifest };
    const a = assignTask({ ...ctx, sender: "claude", receiver: "codex", taskId: "W1", content: "nudge until read" });
    const assignedAt = Date.parse(a.timestamp);
    const graceEnd = assignedAt + 45_000;

    assert.equal(assignmentsNeedingWake(ctx, { now: graceEnd - 1 }).length, 0, "inside the default 45s grace window");
    assert.equal(assignmentsNeedingWake(ctx, { now: assignedAt + 1_000, graceMs: 1_000 }).length, 1, "graceMs is configurable");
    assert.equal(buildAttention(ctx).assignments[0].lastWake, null, "no wake telemetry yet");

    let due = assignmentsNeedingWake(ctx, { now: graceEnd });
    assert.equal(due.length, 1);
    assert.equal(due[0].taskId, "W1");
    assert.equal(due[0].agent, "codex");
    assert.equal(due[0].wakeReason, "assigned_unseen");
    assert.equal(due[0].wakeAttempts, 0);
    assert.equal(due[0].maxWakeAttempts, 3);
    assert.equal(protocolAssignmentsNeedingWake(ctx, { now: graceEnd }).length, 1, "protocol.mjs exports the same eligibility");

    const sent = recordWakeEvent(ctx, {
      agent: "codex",
      taskId: "W1",
      assignmentId: a.assignmentId,
      tier: "tier1",
      mode: "pure-code",
      state: "sent",
      detail: "pulse turn",
      now: graceEnd,
    });
    assert.equal(sent.recorded, true);
    const view = buildAttention(ctx);
    const viewA = view.assignments.find((x) => x.taskId === "W1");
    assert.equal(viewA.lastWake.state, "sent");
    assert.equal(viewA.lastWake.verified, false, "sent never claims verified_awake");
    assert.equal(view.team.find((t) => t.agent === "codex").lastWake.state, "sent", "team rows expose lastWake too");

    assert.equal(assignmentsNeedingWake(ctx, { now: graceEnd + 59_999 }).length, 0, "cooldown blocks a second wake");
    const wakeAt = graceEnd + 60_000;
    due = assignmentsNeedingWake(ctx, { now: wakeAt });
    assert.equal(due.length, 1);
    assert.equal(due[0].wakeAttempts, 1, "the sent wake counted as one attempt");
    assert.equal(due[0].lastWakeAt, new Date(graceEnd).toISOString());
    assert.equal(
      assignmentsNeedingWake(ctx, { now: wakeAt, wakeRecords: { codex: { attempts: 0, lastWakeAt: new Date(wakeAt - 30_000).toISOString() } } }).length,
      0,
      "explicit wakeRecords cooldown is honored",
    );
    assert.equal(
      assignmentsNeedingWake(ctx, { now: wakeAt, wakeRecords: { codex: { attempts: 3, lastWakeAt: new Date(wakeAt - 120_000).toISOString() } } }).length,
      0,
      "explicit wakeRecords maxAttempts is honored",
    );

    // A currently working IDE is not woken on top of its own turn.
    noteWindow(ctx, { agent: "codex", session: "s1", turn: "working", now: wakeAt + 1_000 });
    assert.equal(assignmentsNeedingWake(ctx, { now: wakeAt + 1_001 }).length, 0, "working IDEs are left alone");
    noteWindow(ctx, { agent: "codex", session: "s1", turn: "idle", now: wakeAt + 1_002 });
    assert.equal(assignmentsNeedingWake(ctx, { now: wakeAt + 1_003 }).length, 1, "an idle IDE is due again once cooldown is over");

    recordWakeEvent(ctx, { agent: "codex", taskId: "W1", assignmentId: a.assignmentId, tier: "tier1", mode: "pure-code", state: "sent", now: wakeAt });
    recordWakeEvent(ctx, { agent: "codex", taskId: "W1", assignmentId: a.assignmentId, tier: "tier1", mode: "pure-code", state: "sent", now: wakeAt + 60_000 });
    assert.equal(assignmentsNeedingWake(ctx, { now: wakeAt + 90_000 }).length, 0, "still inside cooldown after the third attempt");
    assert.equal(assignmentsNeedingWake(ctx, { now: wakeAt + 60_000 + 60_000 }).length, 0, "maxAttempts caps retries");
    assert.equal(assignmentsNeedingWake(ctx, { now: wakeAt + 10_000_000 }).length, 0, "the cap holds without verification");

    // Honest verification resets the retry budget.
    const verified = recordWakeEvent(ctx, {
      agent: "codex",
      taskId: "W1",
      assignmentId: a.assignmentId,
      tier: "tier1",
      mode: "pure-code",
      state: "verified_awake",
      detail: "presence working / heartbeat",
      now: wakeAt + 60_001,
    });
    assert.equal(verified.recorded, true);
    assert.equal(buildAttention(ctx).assignments.find((x) => x.taskId === "W1").lastWake.state, "verified_awake");
    const after = assignmentsNeedingWake(ctx, { now: wakeAt + 60_000 + 60_000 });
    assert.equal(after.length, 1, "after verified_awake the agent can be woken again for unseen work");
    assert.equal(after[0].wakeAttempts, 0);
  } finally {
    r.cleanup();
  }
});

test("UP6-05: a changes_requested assignment is woken only while the review decision is unseen", () => {
  const r = repo();
  try {
    const ctx = { repoRoot: r.root, storageDir: r.storageDir, manifest };
    const sha = r.git("rev-parse", "HEAD");
    assignTask({ ...ctx, sender: "claude", receiver: "codex", taskId: "W2", content: "deliver, then rework" });
    deliverAssignment({ ...ctx, agent: "codex", taskId: "W2", sha, tests: { command: "node --test", result: "passed" } });
    decideDelivery({ ...ctx, sender: "claude", taskId: "W2", agent: "codex", verdict: "changes_requested", content: "add the missing case" });
    const view = buildAttention(ctx);
    const row = view.assignments.find((x) => x.taskId === "W2");
    assert.equal(row.state, "changes_requested");
    const decision = row.delivery.decision;
    assert.ok(decision?.decisionId);
    const decidedAt = Date.parse(decision.at);

    assert.equal(assignmentsNeedingWake(ctx, { now: decidedAt + 44_999 }).length, 0, "grace after the review decision");
    const due = assignmentsNeedingWake(ctx, { now: decidedAt + 45_000 });
    assert.equal(due.length, 1);
    assert.equal(due[0].wakeReason, "changes_requested_unseen");

    // Once the agent has actually seen the decision, no wake is needed.
    markSeen(ctx, { agent: "codex", ids: [decision.decisionId] });
    assert.equal(assignmentsNeedingWake(ctx, { now: decidedAt + 45_000 }).length, 0, "seen decision needs no wake");
    giveBack(ctx, { agent: "codex", ids: [decision.decisionId] });

    // Starting the rework is also an acknowledgement, even though the reducer keeps state changes_requested.
    acknowledgeAssignment({ ...ctx, agent: "codex", taskId: "W2", state: "started", key: "rework-1" });
    assert.equal(assignmentsNeedingWake(ctx, { now: Date.now() + 120_000 }).length, 0, "started rework is not woken again");
  } finally {
    r.cleanup();
  }
});

test("UP6-05: one wake row per IDE, and an IDE working another assignment is left alone", () => {
  const r = repo();
  try {
    const ctx = { repoRoot: r.root, storageDir: r.storageDir, manifest };
    const first = assignTask({ ...ctx, sender: "claude", receiver: "codex", taskId: "P1", content: "first unseen task" });
    assignTask({ ...ctx, sender: "claude", receiver: "codex", taskId: "P2", content: "second unseen task" });
    const at = Date.parse(first.timestamp) + 50_000;

    let due = assignmentsNeedingWake(ctx, { now: at });
    assert.equal(due.length, 1, "two unseen tasks for one IDE produce one wake row");
    assert.equal(due[0].taskId, "P1", "the oldest waiting task is picked");

    acknowledgeAssignment({ ...ctx, agent: "codex", taskId: "P2", state: "started", key: "start-1" });
    due = assignmentsNeedingWake(ctx, { now: at + 1_000 });
    assert.equal(due.length, 0, "an IDE already working another assignment is left alone");
  } finally {
    r.cleanup();
  }
});

// ── UP61-02: stuck-working wake eligibility ─────────────────────────────────

test("UP61-02: a working assignment silent past stuckWorkingMs is woken as stuck_working", () => {
  const r = repo();
  try {
    const ctx = { repoRoot: r.root, storageDir: r.storageDir, manifest };
    const a = assignTask({ ...ctx, sender: "claude", receiver: "codex", taskId: "S1", content: "long running task" });
    acknowledgeAssignment({ ...ctx, agent: "codex", taskId: "S1", state: "started", key: "run-1" });
    const started = buildAttention(ctx).assignments.find((x) => x.taskId === "S1");
    assert.equal(started.state, "working");
    const t0 = Date.parse(started.lastSignal.at);

    // Active working (< stuckWorkingMs) is untouched; at the boundary it is stuck.
    assert.equal(assignmentsNeedingWake(ctx, { now: t0 + 179_999 }).length, 0, "under 3m a working IDE stays untouched");
    let due = assignmentsNeedingWake(ctx, { now: t0 + 180_000 });
    assert.equal(due.length, 1);
    assert.equal(due[0].taskId, "S1");
    assert.equal(due[0].wakeReason, "stuck_working");
    assert.equal(due[0].wakeAttempts, 0);
    assert.equal(due[0].maxWakeAttempts, 3);
    assert.equal(due[0].wakeStuckWorkingMs, 180_000);
    assert.equal(due[0].wakeReferenceAt, new Date(t0).toISOString());
    assert.equal(due[0].wakeDueAt, new Date(t0 + 180_000).toISOString());
    assert.equal(protocolAssignmentsNeedingWake(ctx, { now: t0 + 180_000 }).length, 1, "protocol.mjs exports stuck_working too");

    // stuckWorkingMs is configurable.
    assert.equal(assignmentsNeedingWake(ctx, { now: t0 + 9_999, stuckWorkingMs: 10_000 }).length, 0);
    const custom = assignmentsNeedingWake(ctx, { now: t0 + 10_000, stuckWorkingMs: 10_000 });
    assert.equal(custom.length, 1);
    assert.equal(custom[0].wakeReason, "stuck_working");
    assert.equal(custom[0].wakeStuckWorkingMs, 10_000);
    assert.equal(custom[0].wakeDueAt, new Date(t0 + 10_000).toISOString());

    // Fresh presence keeps the IDE active even when lastSignal is old; both must be silent.
    noteWindow(ctx, { agent: "codex", session: "s1", turn: "working", now: t0 + 180_000 });
    assert.equal(assignmentsNeedingWake(ctx, { now: t0 + 180_000 }).length, 0, "fresh presence keeps active working untouched");
    assert.equal(assignmentsNeedingWake(ctx, { now: t0 + 180_000 + 179_999 }).length, 0, "lastSignal is old but presence is still fresh");
    due = assignmentsNeedingWake(ctx, { now: t0 + 180_000 + 180_000 });
    assert.equal(due.length, 1, "both presence and lastSignal silent >= stuckWorkingMs");
    assert.equal(due[0].wakeReason, "stuck_working");
    assert.equal(due[0].wakeReferenceAt, new Date(t0 + 180_000).toISOString(), "reference is the most recent sign of life");
    assert.equal(due[0].wakeDueAt, new Date(t0 + 360_000).toISOString());

    // A fresh lastSignal also keeps it active when presence is old.
    recordReceipt({
      repoRoot: r.root,
      storageDir: r.storageDir,
      assignmentId: a.assignmentId,
      kind: "started",
      suffix: "a1-agent-refresh",
      by: "codex",
      source: "mcp",
      at: t0 + 200_000,
    });
    assert.equal(assignmentsNeedingWake(ctx, { now: t0 + 200_000 + 179_999 }).length, 0, "fresh lastSignal keeps it active");
    due = assignmentsNeedingWake(ctx, { now: t0 + 200_000 + 180_000 });
    assert.equal(due.length, 1);
    assert.equal(due[0].wakeReason, "stuck_working");
    assert.equal(due[0].wakeReferenceAt, new Date(t0 + 200_000).toISOString());

    // Cooldown and maxAttempts cap stuck-working nudges like any other wake.
    const dueAt = t0 + 200_000 + 180_000;
    recordWakeEvent(ctx, {
      agent: "codex",
      taskId: "S1",
      assignmentId: a.assignmentId,
      tier: "pure-code",
      mode: "pure-code",
      state: "sent",
      now: dueAt,
    });
    assert.equal(assignmentsNeedingWake(ctx, { now: dueAt + 59_999 }).length, 0, "cooldown applies to stuck_working");
    const afterCooldown = assignmentsNeedingWake(ctx, { now: dueAt + 60_000 });
    assert.equal(afterCooldown.length, 1);
    assert.equal(afterCooldown[0].wakeReason, "stuck_working");
    assert.equal(afterCooldown[0].wakeAttempts, 1);
    recordWakeEvent(ctx, { agent: "codex", taskId: "S1", assignmentId: a.assignmentId, tier: "pure-code", mode: "pure-code", state: "sent", now: dueAt + 60_000 });
    recordWakeEvent(ctx, { agent: "codex", taskId: "S1", assignmentId: a.assignmentId, tier: "pure-code", mode: "pure-code", state: "sent", now: dueAt + 120_000 });
    assert.equal(assignmentsNeedingWake(ctx, { now: dueAt + 180_000 }).length, 0, "maxAttempts caps stuck_working retries");
    assert.equal(assignmentsNeedingWake(ctx, { now: dueAt + 10_000_000 }).length, 0, "the cap holds without verified_awake");
    assert.equal(
      assignmentsNeedingWake(ctx, { now: dueAt + 10_000_000, wakeRecords: { codex: { attempts: 0, lastWakeAt: null } } }).length,
      1,
      "explicit wakeRecords can supply a fresh retry budget",
    );
  } finally {
    r.cleanup();
  }
});

test("UP61-02: an owner actively working a newer assignment is left alone; a newer assigned task does not hide the stuck one", () => {
  const r = repo();
  try {
    const ctx = { repoRoot: r.root, storageDir: r.storageDir, manifest };
    const t0 = Date.now() - 5_000;
    const a = assignTask({ ...ctx, sender: "claude", receiver: "codex", taskId: "S2", content: "older task that stalled" });
    recordReceipt({
      repoRoot: r.root,
      storageDir: r.storageDir,
      assignmentId: a.assignmentId,
      kind: "started",
      suffix: "a1-agent-old",
      by: "codex",
      source: "mcp",
      at: t0,
    });
    const b = assignTask({ ...ctx, sender: "claude", receiver: "codex", taskId: "S3", content: "newer task" });
    assert.ok(Date.parse(b.timestamp) > t0);

    // At +200s S2 is silent past 3m and S3 is only assigned (not working), so S2 is
    // the oldest eligible row and the owner is not actively working anything newer.
    let due = assignmentsNeedingWake(ctx, { now: t0 + 200_000 });
    assert.equal(due.length, 1, "one wake row per IDE");
    assert.equal(due[0].taskId, "S2");
    assert.equal(due[0].wakeReason, "stuck_working", "the older working task is the stale one");

    // S3 starts and is actively working (fresh lastSignal): the owner is busy on
    // the newer assignment, so the older stuck task is not nudged.
    recordReceipt({
      repoRoot: r.root,
      storageDir: r.storageDir,
      assignmentId: b.assignmentId,
      kind: "started",
      suffix: "a1-agent-new",
      by: "codex",
      source: "mcp",
      at: t0 + 200_000,
    });
    assert.equal(assignmentsNeedingWake(ctx, { now: t0 + 250_000 }).length, 0, "owner actively working the newer assignment is left alone");
    assert.equal(assignmentsNeedingWake(ctx, { now: t0 + 200_000 + 179_999 }).length, 0, "still active before stuckWorkingMs");

    // Once S3 is silent too, both working tasks are stuck; one-row-per-agent returns
    // only the oldest waiting task (S2) so the IDE is never spammed.
    due = assignmentsNeedingWake(ctx, { now: t0 + 200_000 + 180_000 });
    assert.equal(due.length, 1, "both working tasks stuck still produce one row per IDE");
    assert.equal(due[0].taskId, "S2");
    assert.equal(due[0].wakeReason, "stuck_working");
  } finally {
    r.cleanup();
  }
});

test("UP61-02/SW20-04: a running tool is given 15 minutes before an IDE counts as stuck", () => {
  const r = repo();
  try {
    const ctx = { repoRoot: r.root, storageDir: r.storageDir, manifest };
    const a = assignTask({ ...ctx, sender: "claude", receiver: "codex", taskId: "S4", content: "run a five minute test suite" });
    acknowledgeAssignment({ ...ctx, agent: "codex", taskId: "S4", state: "started", key: "tool-run" });
    const t0 = Date.parse(buildAttention(ctx).assignments.find((x) => x.taskId === "S4").lastSignal.at);
    // Hooks speak before and after a tool: while the test command runs there is
    // a sign of life in `doing`, but no new hook for minutes.
    noteWindow(ctx, { agent: "codex", session: "s4", turn: "working", doing: { text: "Running tests", at: new Date(t0).toISOString() }, now: t0 });

    assert.equal(assignmentsNeedingWake(ctx, { now: t0 + 180_000 }).length, 0, "3 minutes into a tool run is not stuck");
    assert.equal(assignmentsNeedingWake(ctx, { now: t0 + 300_000 }).length, 0, "a 5 minute test run is still a running tool");
    assert.equal(assignmentsNeedingWake(ctx, { now: t0 + 15 * 60_000 - 1 }).length, 0, "just before 15 minutes it is still not stuck");
    const due = assignmentsNeedingWake(ctx, { now: t0 + 15 * 60_000 });
    assert.equal(due.length, 1, "after 15 minutes a running tool no longer protects it");
    assert.equal(due[0].taskId, "S4");
    assert.equal(due[0].wakeReason, "stuck_working");
    assert.equal(due[0].wakeStuckWorkingMs, 15 * 60_000);
  } finally {
    r.cleanup();
  }
});

// ── CM-05: the Ask me first lock in assignments (points 5, 6, 7) ──────────────

const CM05_ATTACHMENT = {
  id: "att-1", name: "notes.txt", path: "docs/notes.txt", kind: "file", source: "repo",
  size: 12, fileCount: 1, mime: "text/plain", hash: "a".repeat(64), previewUrl: null,
};

const cm05 = (r, extra = {}) => ({ repoRoot: r.root, storageDir: r.storageDir, manifest, ...extra });

function cm05Message(r, id) {
  return new MessageBus({ storageDir: r.storageDir }).messages.find((m) => m.id === id);
}

function cm05Say(r, { sender = "human", receiver = "codex", type = "human_input", content = "yes", metadata = {} } = {}) {
  const bus = new MessageBus({ storageDir: r.storageDir });
  return bus.publish({ sender, receiver, role: sender === "human" ? "human" : "builder", type, content, metadata: { chat: "everyone", ...metadata } });
}

test("CM-05 point 7: askFirst and attachments are in the first task_assign publish; an IDE's askFirst is dropped", () => {
  const r = repo();
  try {
    const printed = [];
    const original = MessageBus.prototype.publish;
    MessageBus.prototype.publish = function (options) {
      printed.push({ type: options.type, sender: options.sender, metadata: structuredClone(options.metadata ?? {}) });
      return original.call(this, options);
    };
    let assigned;
    try {
      assigned = assignTask({ ...cm05(r), sender: "human", receiver: "codex", taskId: "AF1", content: "plan first, then build it", askFirst: true, attachments: [CM05_ATTACHMENT] });
    } finally {
      MessageBus.prototype.publish = original;
    }
    const first = printed.filter((one) => one.type === "task_assign");
    assert.equal(first.length, 1, "one task_assign is published");
    assert.equal(first[0].sender, "human");
    assert.equal(first[0].metadata.askFirst, true, "askFirst is in the very first publish");
    assert.deepEqual(first[0].metadata.attachments, [CM05_ATTACHMENT], "attachments are in the very first publish");
    const stored = cm05Message(r, assigned.assignmentId);
    assert.equal(stored.metadata.askFirst, true, "another process reads askFirst from the file");
    assert.deepEqual(stored.metadata.attachments, [CM05_ATTACHMENT], "another process reads attachments from the file");
    const raw = readdirSync(r.storageDir).filter((f) => f.endsWith(".json"))
      .map((f) => JSON.parse(readFileSync(join(r.storageDir, f), "utf8")))
      .find((m) => m.id === assigned.assignmentId);
    assert.equal(raw.metadata.askFirst, true, "the stored JSON itself has askFirst");
    assert.deepEqual(raw.metadata.attachments, [CM05_ATTACHMENT], "the stored JSON itself has attachments");

    // askFirst and attachments are honored only for the human/page; an IDE's are dropped.
    const byLead = assignTask({ ...cm05(r), sender: "claude", receiver: "deepseek", taskId: "AF2", content: "an IDE asks first", askFirst: true });
    assert.notEqual(cm05Message(r, byLead.assignmentId).metadata.askFirst, true, "an IDE's askFirst is dropped");
    const withFiles = assignTask({ ...cm05(r), sender: "antigravity", receiver: "deepseek", taskId: "AF5", content: "an IDE attaches files", askFirst: true, attachments: [{ path: "../../secret", hash: "made up" }] });
    const ideMsg = cm05Message(r, withFiles.assignmentId);
    assert.equal(ideMsg.metadata.askFirst, undefined, "an IDE's askFirst is dropped, attachments and all");
    assert.equal(ideMsg.metadata.attachments, undefined, "an IDE's attachments are dropped");
    const stringly = assignTask({ ...cm05(r), sender: "human", receiver: "deepseek", taskId: "AF3", content: "a string is not a yes", askFirst: "true" });
    assert.notEqual(cm05Message(r, stringly.assignmentId).metadata.askFirst, true, "only boolean true asks first");
    const plain = assignTask({ ...cm05(r), sender: "human", receiver: "deepseek", taskId: "AF4", content: "no flags" });
    const plainMsg = cm05Message(r, plain.assignmentId);
    assert.equal(plainMsg.metadata.askFirst, undefined, "no askFirst when it was not asked");
    assert.equal(plainMsg.metadata.attachments, undefined, "no attachments when none were given");
  } finally {
    r.cleanup();
  }
});

test("CM-05 point 6: an IDE waiting for the user's yes cannot assign tasks; approval or a real cancel releases it", () => {
  const r = repo();
  try {
    const locked = assignTask({ ...cm05(r), sender: "human", receiver: "codex", taskId: "AF1", content: "plan first", askFirst: true });
    const before = new MessageBus({ storageDir: r.storageDir }).messages.length;
    assert.throws(
      () => assignTask({ ...cm05(r), sender: "codex", receiver: "deepseek", taskId: "AF2", content: "delegate it away" }),
      /You are waiting for the user's yes on Ask me first, so you cannot assign tasks yet\./,
    );
    assert.equal(new MessageBus({ storageDir: r.storageDir }).messages.length, before, "the refused assignTask publishes nothing");

    // metadata.cancels does not settle a task; only the human's yes or a real withdrawal does.
    cm05Say(r, { metadata: { cancels: locked.assignmentId } });
    assert.throws(
      () => assignTask({ ...cm05(r), sender: "codex", receiver: "deepseek", taskId: "AF3", content: "still locked" }),
      /You are waiting for the user's yes on Ask me first, so you cannot assign tasks yet\./,
    );
    cm05Say(r, { metadata: { approvedAskFirst: locked.assignmentId } });
    const released = assignTask({ ...cm05(r), sender: "codex", receiver: "deepseek", taskId: "AF4", content: "now it may hand work on" });
    assert.equal(cm05Message(r, released.assignmentId).sender, "codex");

    // A chat askFirst (not a task) locks its IDE the same way; the human's cancel releases it.
    const ask = cm05Say(r, { type: "question", receiver: "codex", metadata: { askFirst: true } });
    assert.throws(
      () => assignTask({ ...cm05(r), sender: "codex", receiver: "deepseek", taskId: "AF5", content: "hand it on" }),
      /You are waiting for the user's yes on Ask me first, so you cannot assign tasks yet\./,
    );
    cm05Say(r, { metadata: { cancels: ask.id } });
    const freed = assignTask({ ...cm05(r), sender: "codex", receiver: "deepseek", taskId: "AF6", content: "the message lock is gone" });
    assert.equal(cm05Message(r, freed.assignmentId).sender, "codex");
  } finally {
    r.cleanup();
  }
});

test("CM-05 point 5: delivery is refused while the agent waits for the user's yes; approval and cancellation release it", () => {
  const r = repo();
  try {
    const sha = r.git("rev-parse", "HEAD");
    const locked = assignTask({ ...cm05(r), sender: "human", receiver: "codex", taskId: "AF1", content: "plan first", askFirst: true });
    assert.throws(
      () => deliverAssignment({ ...cm05(r), agent: "codex", taskId: "AF1", sha, tests: { command: "node --test test/assignments.test.mjs", result: "passed" } }),
      /Ask me first is still waiting for the user's yes\./,
    );
    cm05Say(r, { metadata: { approvedAskFirst: locked.assignmentId } });
    const delivered = deliverAssignment({ ...cm05(r), agent: "codex", taskId: "AF1", sha, tests: { command: "node --test test/assignments.test.mjs", result: "passed" } });
    assert.ok(delivered.deliveryId, JSON.stringify(delivered));

    // A message askFirst blocks delivery of an older task too, until the human cancels it.
    assignTask({ ...cm05(r), sender: "claude", receiver: "codex", taskId: "D2", content: "ordinary task" });
    const ask = cm05Say(r, { type: "question", receiver: "codex", metadata: { askFirst: true } });
    assert.throws(
      () => deliverAssignment({ ...cm05(r), agent: "codex", taskId: "D2", sha, tests: { command: "node --test test/assignments.test.mjs", result: "passed" } }),
      /Ask me first is still waiting for the user's yes\./,
    );
    cm05Say(r, { metadata: { cancels: ask.id } });
    const later = deliverAssignment({ ...cm05(r), agent: "codex", taskId: "D2", sha, tests: { command: "node --test test/assignments.test.mjs", result: "passed" } });
    assert.ok(later.deliveryId, JSON.stringify(later));
  } finally {
    r.cleanup();
  }
});

// ── CM-05 follow-up: handover while waiting, IDE attachments, Stop here ───────

test("CM-05 handover: a waiting IDE gives its other task away with reassignTask; the new owner has it as assigned", () => {
  const r = repo();
  try {
    assignTask({ ...cm05(r), sender: "human", receiver: "codex", taskId: "L1", content: "plan first", askFirst: true });
    assignTask({ ...cm05(r), sender: "human", receiver: "codex", taskId: "W1", content: "other work" });
    assert.throws(
      () => assignTask({ ...cm05(r), sender: "codex", receiver: "deepseek", taskId: "W2", content: "not a handover" }),
      /You are waiting for the user's yes on Ask me first, so you cannot assign tasks yet\./,
      "codex really waits on L1 before the hand-over",
    );
    const moved = reassignTask({ ...cm05(r), taskId: "W1", fromAgent: "codex", toAgent: "deepseek", by: "codex", reason: "handover" });
    assert.equal(moved.reassigned, true, JSON.stringify(moved));
    assert.equal(moved.toAgent, "deepseek");
    const states = assignmentStates({ repoRoot: r.root, storageDir: r.storageDir, manifest, messages: new MessageBus({ storageDir: r.storageDir }).messages });
    const owner = states.find((a) => a.taskId === "W1" && a.agent === "deepseek" && !["cancelled", "transferred"].includes(a.state));
    assert.equal(owner?.state, "assigned", "deepseek has W1 as assigned: " + JSON.stringify(states.map((a) => [a.taskId, a.agent, a.state])));
  } finally {
    r.cleanup();
  }
});

test("CM-05 handover: an approved takeover by a waiting lead goes through", () => {
  const r = repo();
  try {
    assignTask({ ...cm05(r), sender: "human", receiver: "claude", taskId: "L1", content: "plan first", askFirst: true });
    assignTask({ ...cm05(r), sender: "human", receiver: "claude", taskId: "T1", content: "lead work" });
    const moved = reassignTask({ ...cm05(r), taskId: "T1", fromAgent: "claude", toAgent: "codex", by: "claude", approved: { proposal: "p1" } });
    assert.equal(moved.reassigned, true, JSON.stringify(moved));
    assert.equal(moved.toAgent, "codex");
    assert.equal(moved.reconciliationMode, "owner_approved", JSON.stringify(moved));
    const states = assignmentStates({ repoRoot: r.root, storageDir: r.storageDir, manifest, messages: new MessageBus({ storageDir: r.storageDir }).messages });
    const owner = states.find((a) => a.taskId === "T1" && a.agent === "codex" && !["cancelled", "transferred"].includes(a.state));
    assert.equal(owner?.state, "assigned", "codex has T1 as assigned: " + JSON.stringify(states.map((a) => [a.taskId, a.agent, a.state])));
  } finally {
    r.cleanup();
  }
});

test("CM-05 stop: after the user withdraws L1 the same IDE can deliver its other task; a cancelled receipt frees it too", () => {
  // Stop here on the task card: guidance.withdraw records the cancellation and posts the withdrawal.
  {
    const r = repo();
    try {
      const sha = r.git("rev-parse", "HEAD");
      assignTask({ ...cm05(r), sender: "claude", receiver: "codex", taskId: "D2", content: "ordinary task" });
      assignTask({ ...cm05(r), sender: "human", receiver: "codex", taskId: "L1", content: "plan first", askFirst: true });
      assert.throws(
        () => deliverAssignment({ ...cm05(r), agent: "codex", taskId: "D2", sha, tests: { command: "node --test test/assignments.test.mjs", result: "passed" } }),
        /Ask me first is still waiting for the user's yes\./,
        "before the withdrawal D2 cannot be delivered",
      );
      const ctx = { repoRoot: r.root, storageDir: r.storageDir, manifest, bus: new MessageBus({ storageDir: r.storageDir }) };
      const left = withdraw(ctx, { by: "human", agent: "codex", taskId: "L1" });
      assert.equal(left.taskId, "L1", JSON.stringify(left));
      const delivered = deliverAssignment({ ...cm05(r), agent: "codex", taskId: "D2", sha, tests: { command: "node --test test/assignments.test.mjs", result: "passed" } });
      assert.ok(delivered.deliveryId, "Stop here frees the IDE: " + JSON.stringify(delivered));
    } finally {
      r.cleanup();
    }
  }
  // A cancelled receipt with no withdrawal message: the work states handed to askFirstFor
  // are what settle the lock here.
  {
    const r = repo();
    try {
      const sha = r.git("rev-parse", "HEAD");
      assignTask({ ...cm05(r), sender: "claude", receiver: "codex", taskId: "D3", content: "ordinary task" });
      const locked = assignTask({ ...cm05(r), sender: "human", receiver: "codex", taskId: "L2", content: "plan first", askFirst: true });
      assert.throws(
        () => deliverAssignment({ ...cm05(r), agent: "codex", taskId: "D3", sha, tests: { command: "node --test test/assignments.test.mjs", result: "passed" } }),
        /Ask me first is still waiting for the user's yes\./,
      );
      cancelAssignment({ ...cm05(r), assignmentId: locked.assignmentId, by: "human", source: "cli" });
      const delivered = deliverAssignment({ ...cm05(r), agent: "codex", taskId: "D3", sha, tests: { command: "node --test test/assignments.test.mjs", result: "passed" } });
      assert.ok(delivered.deliveryId, "a cancelled receipt frees the IDE: " + JSON.stringify(delivered));
    } finally {
      r.cleanup();
    }
  }
});

test("IM-02: Tier 1 green deliveries go to the human, Tier 2 to an independent IDE; askFirst holds either until yes", () => {
  const r = repo();
  try {
    mkdirSync(join(r.root, "docs"), { recursive: true });
    writeFileSync(join(r.root, "docs", "im02.md"), "routine work\n");
    r.git("add", "--", "docs/im02.md");
    r.git("commit", "-qm", "docs: routine");
    const routine = r.git("rev-parse", "HEAD");
    assert.deepEqual(classifyDeliveryTier(["docs/im02.md"]), { tier: "tier1", reasons: [] });
    assert.equal(classifyDeliveryTier(["lib/skywake/engine.mjs"]).tier, "tier2");

    const ctx = { repoRoot: r.root, storageDir: r.storageDir, manifest };
    const gate = (sha) => ({ passed: true, sha, commands: ["node --test test/assignments.test.mjs"], summary: "isolated gate passed" });

    // Tier 1 + Tier 0 green -> the human. A builder cannot close its own review.
    let a = assignTask({ ...ctx, sender: "claude", receiver: "codex", taskId: "IM1", content: "Routine docs" });
    let delivered = deliverAssignment({ ...ctx, agent: "codex", assignmentId: a.assignmentId, taskId: "IM1", sha: routine, tests: { command: "node --test test/assignments.test.mjs", result: "passed" }, tier0: gate(routine) });
    assert.equal(delivered.receiver, "human");
    assert.equal(new MessageBus({ storageDir: r.storageDir }).messages.find((m) => m.id === delivered.deliveryId).metadata.reviewTier, "tier1");
    assert.throws(() => decideDelivery({ ...ctx, sender: "codex", taskId: "IM1", agent: "codex", verdict: "accepted" }), /own delivery/);
    const accepted = decideDelivery({ ...ctx, sender: "human", taskId: "IM1", agent: "codex", verdict: "accepted" });
    assert.deepEqual([accepted.verdict, accepted.decidedAs], ["accepted", "user"]);

    // Tier 2 (a skywake file) + Tier 0 green -> an independent IDE, never the author.
    mkdirSync(join(r.root, "lib", "skywake"), { recursive: true });
    writeFileSync(join(r.root, "lib", "skywake", "im02-probe.mjs"), "export const probe = true;\n");
    r.git("add", "--", "lib/skywake/im02-probe.mjs");
    r.git("commit", "-qm", "feat: probe");
    const risky = r.git("rev-parse", "HEAD");
    a = assignTask({ ...ctx, sender: "claude", receiver: "codex", taskId: "IM2", content: "Routine docs" });
    delivered = deliverAssignment({ ...ctx, agent: "codex", assignmentId: a.assignmentId, taskId: "IM2", sha: risky, tests: { command: "node --test test/assignments.test.mjs", result: "passed" }, tier0: gate(risky) });
    assert.equal(delivered.receiver, "claude");
    assert.notEqual(delivered.receiver, "codex");
    assert.notEqual(delivered.receiver, "human");
    const meta2 = new MessageBus({ storageDir: r.storageDir }).messages.find((m) => m.id === delivered.deliveryId).metadata;
    assert.equal(meta2.reviewTier, "tier2");
    assert.match(meta2.tierReasons.join(" "), /lib\/skywake\/im02-probe\.mjs/);

    // Ask me first still holds delivery, even with green Tier 0 evidence; the human's yes lets it route.
    const locked = assignTask({ ...ctx, sender: "human", receiver: "codex", taskId: "IM3", content: "Plan first", askFirst: true });
    assert.throws(
      () => deliverAssignment({ ...ctx, agent: "codex", assignmentId: locked.assignmentId, taskId: "IM3", sha: routine, tests: { command: "node --test test/assignments.test.mjs", result: "passed" }, tier0: gate(routine) }),
      /Ask me first is still waiting for the user's yes\./,
    );
    new MessageBus({ storageDir: r.storageDir }).publish({ sender: "human", receiver: "codex", role: "human", type: "human_input", content: "yes", metadata: { chat: "everyone", approvedAskFirst: locked.assignmentId } });
    const after = deliverAssignment({ ...ctx, agent: "codex", assignmentId: locked.assignmentId, taskId: "IM3", sha: routine, tests: { command: "node --test test/assignments.test.mjs", result: "passed" }, tier0: gate(routine) });
    assert.equal(after.receiver, "human");
  } finally {
    r.cleanup();
  }
});
