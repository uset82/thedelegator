/**
 * The v2 contract through the doors agents and the owner actually use: the
 * MCP tools, and the hub's /api/assignments.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageBus } from "../lib/bus.mjs";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { Orchestrator } from "../lib/orchestrator.mjs";
import { createBridgeServer } from "../lib/server.mjs";
import { buildAttention, requestAssignment } from "../lib/assignments.mjs";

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

function repo() {
  const root = mkdtempSync(join(tmpdir(), "delegator-assignments-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe", encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(root, "agents.manifest.json"), JSON.stringify(manifest));
  git("add", "-A");
  git("commit", "-qm", "init");
  const storageDir = join(root, ".delegator", "messages");
  const mcp = createMcpStdioHandler({ repoRoot: root, manifest, storageDir });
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
