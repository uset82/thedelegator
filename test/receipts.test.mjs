import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageBus } from "../lib/bus.mjs";
import {
  assignmentFromMessage,
  buildAssignmentsSnapshot,
  readReceipts,
  recordReceipt,
  reserveStart,
} from "../lib/receipts.mjs";
import { childEnv } from "./helpers.mjs";

const RECEIPTS = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "lib", "receipts.mjs")).href;

function room() {
  const root = mkdtempSync(join(tmpdir(), "delegator-receipts-"));
  const storageDir = join(root, ".delegator", "messages");
  const bus = new MessageBus({ storageDir, persist: true });
  return { root, storageDir, bus, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const assign = (bus, { to = "codex", task = "G1", text = "verify in Chromium that restoring a favourite keeps the bass draft", from = "claude", ...meta } = {}) =>
  bus.publish({ sender: from, receiver: to, type: "task_assign", content: `${task} — ${text}`, metadata: { taskId: task, receipts: true, ...meta } });

const deliver = (bus, a, { sha = "8115ede", tests = { command: "npx playwright test garden", result: "passed", untested: "Firefox and WebKit" } } = {}) =>
  bus.publish({
    sender: a.receiver,
    receiver: "claude",
    type: "review_request",
    content: `${a.metadata.taskId} ready @ ${sha}`,
    metadata: { taskId: a.metadata.taskId, assignmentId: a.id, commit: sha, branch: `${a.receiver}/garden`, tests, receipts: true },
  });

const decide = (bus, a, { verdict, deliveryId, sha } = {}) =>
  bus.publish({
    sender: "claude",
    receiver: a.receiver,
    type: "review_decision",
    content: `${a.metadata.taskId}: ${verdict}`,
    metadata: { taskId: a.metadata.taskId, assignmentId: a.id, verdict, ...(deliveryId ? { deliveryId } : {}), ...(sha ? { sha } : {}) },
  });

const snap = (r, opts = {}) => buildAssignmentsSnapshot({ repoRoot: r.root, storageDir: r.storageDir, messages: r.bus.messages, lead: "claude", ...opts });
const stateOf = (snapshot, id) => snapshot.assignments.find((s) => s.assignmentId === id);

test("only task_assign messages that opt in become assignments: old messages keep their meaning", () => {
  const r = room();
  try {
    const legacy = r.bus.publish({ sender: "claude", receiver: "codex", type: "task_assign", content: "C10 — patch favourites", metadata: { taskId: "C10" } });
    const broadcast = r.bus.publish({ sender: "claude", receiver: "all", type: "task_assign", content: "C11 — everyone", metadata: { taskId: "C11", receipts: true } });
    const structured = assign(r.bus);
    assert.equal(assignmentFromMessage(legacy), null);
    assert.equal(assignmentFromMessage(broadcast), null, "an assignment needs one addressee");
    assert.equal(assignmentFromMessage(structured).taskId, "G1");
    assert.deepEqual(snap(r).assignments.map((s) => s.assignmentId), [structured.id]);
  } finally {
    r.cleanup();
  }
});

test("two assignments to Codex are received separately, and repeating an event changes nothing", () => {
  const r = room();
  try {
    const a = assign(r.bus, { task: "G1" });
    const b = assign(r.bus, { task: "G2", text: "check the hosted route" });

    const first = recordReceipt({ repoRoot: r.root, storageDir: r.storageDir, assignmentId: a.id, kind: "received", by: "codex", source: "connector" });
    const again = recordReceipt({ repoRoot: r.root, storageDir: r.storageDir, assignmentId: a.id, kind: "received", by: "codex", source: "connector" });
    assert.equal(first.recorded, true);
    assert.equal(again.duplicate, true);

    const before = snap(r);
    assert.equal(stateOf(before, a.id).state, "received");
    assert.equal(stateOf(before, b.id).state, "assigned", "B's receipt is its own; A's does not count for it");

    recordReceipt({ repoRoot: r.root, storageDir: r.storageDir, assignmentId: a.id, kind: "received", by: "codex", source: "connector" });
    const after = snap(r);
    assert.deepEqual(stateOf(after, a.id).history, stateOf(before, a.id).history, "a repeated event is not a new event");
    assert.equal(readReceipts({ repoRoot: r.root, storageDir: r.storageDir, assignmentId: a.id }).length, 1);
  } finally {
    r.cleanup();
  }
});

test("reading the receipts again after a reconnect gives the same state", () => {
  const r = room();
  try {
    const a = assign(r.bus);
    recordReceipt({ repoRoot: r.root, storageDir: r.storageDir, assignmentId: a.id, kind: "received", by: "codex", source: "connector" });
    reserveStart({ repoRoot: r.root, storageDir: r.storageDir, assignmentId: a.id, attempt: 1, by: "codex", instanceId: "x", threadId: "t1" });
    recordReceipt({ repoRoot: r.root, storageDir: r.storageDir, assignmentId: a.id, kind: "started", suffix: "a1", by: "codex", source: "connector", data: { attempt: 1, turnId: "turn-1", threadId: "t1" } });

    const fresh = new MessageBus({ storageDir: r.storageDir, persist: true }); // a new process
    const replayed = buildAssignmentsSnapshot({ repoRoot: r.root, storageDir: r.storageDir, messages: fresh.messages, lead: "claude" });
    const s = stateOf(replayed, a.id);
    assert.equal(s.state, "working");
    assert.equal(s.turn.turnId, "turn-1");
    assert.equal(s.turn.confirmedBy, "executor");
    assert.equal(s.lastSignal.text, "The executor confirmed the start");
  } finally {
    r.cleanup();
  }
});

test("a turn start is reserved by exactly one of several processes racing for it", async () => {
  const r = room();
  try {
    const a = assign(r.bus);
    const dir = join(r.root, ".delegator", "receipts");
    const script =
      `const { reserveStart } = await import(${JSON.stringify(RECEIPTS)});\n` +
      `const res = reserveStart({ dir: ${JSON.stringify(dir)}, assignmentId: ${JSON.stringify(a.id)}, attempt: 1, by: "codex", instanceId: String(process.pid) });\n` +
      `process.stdout.write(res.reserved ? "won" : "lost");`;
    const run = () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: childEnv() });
        let out = "";
        child.stdout.on("data", (d) => (out += d));
        child.on("error", reject);
        child.on("exit", () => resolve(out.trim()));
      });
    const results = await Promise.all(Array.from({ length: 6 }, run));
    assert.equal(results.filter((x) => x === "won").length, 1, `results: ${results.join(", ")}`);
    assert.equal(results.filter((x) => x === "lost").length, 5);
  } finally {
    r.cleanup();
  }
});

test("requesting changes on one of two open deliveries does not reopen the other", () => {
  const r = room();
  try {
    const g1 = assign(r.bus, { task: "G1" });
    const g2 = assign(r.bus, { task: "G2", text: "verify the hosted route" });
    const d1 = deliver(r.bus, g1, { sha: "1111111" });
    deliver(r.bus, g2, { sha: "2222222" });

    // Addressed to codex, naming both tasks in prose — only the metadata binds it.
    r.bus.publish({
      sender: "claude",
      receiver: "codex",
      type: "review_decision",
      content: "G1 needs the Firefox case; G2 looks fine so far",
      metadata: { taskId: "G1", assignmentId: g1.id, deliveryId: d1.id, verdict: "changes_requested" },
    });

    const s = snap(r);
    assert.equal(stateOf(s, g1.id).state, "changes_requested");
    assert.equal(stateOf(s, g1.id).waitingOn, "agent");
    assert.equal(stateOf(s, g2.id).state, "delivered", "the other delivery is untouched");
    assert.equal(stateOf(s, g2.id).waitingOn, "lead");
  } finally {
    r.cleanup();
  }
});

test("tests passed, review accepted and integrated are three different things", () => {
  const r = room();
  try {
    const a = assign(r.bus);
    deliver(r.bus, a, { sha: "8115ede" });
    let s = stateOf(snap(r), a.id);
    assert.deepEqual(s.checks, { tests: "passed", review: "pending", integrated: false });
    assert.equal(s.waitingOn, "lead");

    decide(r.bus, a, { verdict: "approved" }); // the old word: still acceptance, never integration
    s = stateOf(snap(r), a.id);
    assert.equal(s.state, "accepted");
    assert.deepEqual(s.checks, { tests: "passed", review: "accepted", integrated: false });
    assert.match(s.nextStep, /still has to integrate 8115ede/);

    s = stateOf(snap(r, { isIntegrated: (sha) => (sha.startsWith("8115ede") ? "main" : null) }), a.id);
    assert.equal(s.state, "integrated");
    assert.deepEqual(s.checks, { tests: "passed", review: "accepted", integrated: true });
    assert.equal(s.waitingOn, null);
  } finally {
    r.cleanup();
  }
});

test("a decision binds to its delivery: one about a superseded delivery moves nothing", () => {
  const r = room();
  try {
    const a = assign(r.bus);
    const first = deliver(r.bus, a, { sha: "aaaaaaa" });
    deliver(r.bus, a, { sha: "bbbbbbb" });
    decide(r.bus, a, { verdict: "accepted", deliveryId: first.id });

    const s = stateOf(snap(r), a.id);
    assert.equal(s.state, "delivered", "the newer delivery is still waiting for review");
    assert.equal(s.latestDelivery.sha, "bbbbbbb");
    assert.equal(s.deliveries[0].decision.stale, true);
    assert.equal(s.checks.review, "pending");
  } finally {
    r.cleanup();
  }
});

test("a decision that names another commit than the one delivered is kept but not applied", () => {
  const r = room();
  try {
    const a = assign(r.bus);
    deliver(r.bus, a, { sha: "aaaaaaa" });
    decide(r.bus, a, { verdict: "accepted", sha: "ccccccc" });
    const s = stateOf(snap(r), a.id);
    assert.equal(s.state, "delivered");
    assert.equal(s.latestDelivery.decision.shaMismatch, true);
    assert.match(s.nextStep, /named ccccccc, not the delivered commit/);
  } finally {
    r.cleanup();
  }
});

test("an agent whose IDE cannot be started shows up as needing the owner, with the next step", () => {
  const r = room();
  try {
    const a = assign(r.bus, { to: "deepseek", task: "D7", text: "test the IDE recipes" });
    const fresh = snap(r, { now: Date.parse(a.timestamp) + 5_000 });
    assert.equal(fresh.attention.length, 0, "inside the grace period it is still on its way");
    assert.equal(stateOf(fresh, a.id).waitingOn, "agent");

    const later = snap(r, { now: Date.parse(a.timestamp) + 120_000 });
    assert.equal(later.attention.length, 1);
    assert.equal(later.attention[0].taskId, "D7");
    assert.match(later.attention[0].nextStep, /Next: open the task in Deepseek's IDE/);
    assert.equal(later.attention[0].lastSignal.text, "Assignment stored; no receipt yet");
  } finally {
    r.cleanup();
  }
});

test("a lost start without a turn needs the owner, and release allows exactly one more attempt", () => {
  const r = room();
  try {
    const a = assign(r.bus);
    const base = { repoRoot: r.root, storageDir: r.storageDir, assignmentId: a.id, by: "codex", source: "connector" };
    recordReceipt({ ...base, kind: "received" });
    assert.equal(reserveStart({ ...base, attempt: 1, instanceId: "i1" }).reserved, true);
    recordReceipt({ ...base, kind: "start_unconfirmed", suffix: "a1", data: { attempt: 1 } });
    recordReceipt({ ...base, kind: "intervention", suffix: "a1-start_unconfirmed", data: { attempt: 1, reason: "start_unconfirmed" } });

    let s = stateOf(snap(r), a.id);
    assert.equal(s.state, "needs_intervention");
    assert.equal(s.waitingOn, "owner");
    assert.match(s.nextStep, /never confirmed/);
    assert.equal(reserveStart({ ...base, attempt: 1, instanceId: "i2" }).reserved, false, "the same attempt cannot start twice");

    recordReceipt({ ...base, kind: "released", suffix: "a1", by: "owner", source: "cli", data: { attempt: 1 } });
    s = stateOf(snap(r), a.id);
    assert.equal(s.state, "received");
    assert.equal(s.attempt, 2);
    assert.equal(reserveStart({ ...base, attempt: 2, instanceId: "i2" }).reserved, true);
    assert.equal(reserveStart({ ...base, attempt: 2, instanceId: "i3" }).reserved, false);
  } finally {
    r.cleanup();
  }
});

test("a claim by the agent itself counts as a start, labelled as the agent's word", () => {
  const r = room();
  try {
    const a = assign(r.bus, { to: "antigravity", task: "A3" });
    r.bus.publish({ sender: "antigravity", receiver: "claude", type: "task_claim", content: "A3 on it", metadata: { taskId: "A3", assignmentId: a.id } });
    const s = stateOf(snap(r), a.id);
    assert.equal(s.state, "working");
    assert.equal(s.turn.confirmedBy, "agent");
    assert.equal(s.lastSignal.text, "The agent claimed the task");
  } finally {
    r.cleanup();
  }
});

test("pending assignment requests appear on the snapshot and are not assignments", () => {
  const r = room();
  try {
    r.bus.publish({
      sender: "codex",
      receiver: "claude",
      type: "assignment_request",
      content: "CH2.10 — request assignment",
      metadata: { kind: "assignment_request", proposedTaskId: "CH2.10", planPhase: "p2", requestKey: "CH2.10:nosha", questionIds: ["q1"], state: "requested" },
    });
    const s = snap(r);
    assert.equal(s.assignments.length, 0);
    assert.equal(s.requested.length, 1);
    assert.equal(s.requested[0].proposedTaskId, "CH2.10");
    assert.equal(s.requested[0].state, "requested");
  } finally {
    r.cleanup();
  }
});

test("a newer revision of the same task replaces the open older one", () => {
  const r = room();
  try {
    const v1 = assign(r.bus, { task: "G1" });
    deliver(r.bus, v1, { sha: "aaaaaaa" });
    decide(r.bus, v1, { verdict: "changes_requested" });
    const v2 = assign(r.bus, { task: "G1", revision: 2, text: "add the Firefox case" });
    const s = snap(r);
    assert.equal(stateOf(s, v1.id).superseded, true);
    assert.equal(stateOf(s, v1.id).waitingOn, null);
    assert.equal(stateOf(s, v2.id).revision, 2);
    assert.equal(s.byAgent.codex.assignmentId, v2.id);
  } finally {
    r.cleanup();
  }
});
