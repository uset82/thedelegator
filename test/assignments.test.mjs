/**
 * The v2 contract through the doors agents and the owner actually use: the
 * MCP tools, and the hub's /api/assignments.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageBus } from "../lib/bus.mjs";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { Orchestrator } from "../lib/orchestrator.mjs";
import { createBridgeServer } from "../lib/server.mjs";
import { allowedNow } from "../lib/cases.mjs";
import * as lanes from "../lib/lanes.mjs";
import {
  assignTask,
  buildAttention,
  decideDelivery,
  decidesAs,
  deliverAssignment,
  memberAvailability,
  requestAssignment,
} from "../lib/assignments.mjs";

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
