import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageBus } from "../lib/bus.mjs";
import {
  assignmentFromMessage,
  buildAssignmentsSnapshot,
  readReceipts,
  readWakeEvents,
  recordReceipt,
  recordWakeEvent,
  reserveStart,
  wakeSummaries,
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

test("UP6-05: wake telemetry is persisted per IDE and sent never claims verified_awake by itself", () => {
  const r = room();
  try {
    const ctx = { repoRoot: r.root, storageDir: r.storageDir };
    const a = assign(r.bus, { task: "G1" });
    const t0 = Date.parse(a.timestamp) + 45_000;

    const sent = recordWakeEvent(ctx, {
      agent: "codex",
      taskId: "G1",
      assignmentId: a.id,
      tier: "tier1",
      mode: "pure-code",
      state: "sent",
      detail: "pulse requested a turn",
      now: t0,
    });
    assert.equal(sent.recorded, true);
    assert.equal(sent.event.state, "sent");
    assert.equal(sent.event.agent, "codex");
    assert.equal(sent.lastWake.state, "sent");
    assert.equal(sent.lastWake.verified, false);

    const file = join(r.root, ".delegator", "supervision", "wakes", "codex.json");
    assert.equal(existsSync(file), true, "telemetry lives at .delegator/supervision/wakes/<agent>.json");
    assert.match(readFileSync(join(r.root, ".delegator", ".gitignore"), "utf8"), /\*/, ".delegator stays out of git");
    assert.equal(JSON.parse(readFileSync(file, "utf8")).agent, "codex");
    assert.equal(readFileSync(file, "utf8").includes("verified_awake"), false, "a sent wake never writes a verification");

    let summary = wakeSummaries(ctx).codex;
    assert.equal(summary.state, "sent");
    assert.equal(summary.verified, false);
    assert.equal(summary.attempts, 1);
    assert.equal(summary.lastWakeAt, new Date(t0).toISOString());
    assert.equal(summary.verifiedAt, null);
    assert.deepEqual(summary.totals, { sent: 1, verified_awake: 0, deferred: 0, failed: 0 });

    let snapshot = buildAssignmentsSnapshot({ repoRoot: r.root, storageDir: r.storageDir, messages: r.bus.messages, lead: "claude" });
    assert.equal(stateOf(snapshot, a.id).lastWake.state, "sent", "receipt views expose lastWake");
    assert.equal(stateOf(snapshot, a.id).lastWake.verified, false, "sent is never presented as verified awake");

    // The IDE actually reads the assignment: a receipt, then the explicit two-phase verification.
    recordReceipt({ repoRoot: r.root, storageDir: r.storageDir, assignmentId: a.id, kind: "received", by: "codex" });
    const verified = recordWakeEvent(ctx, {
      agent: "codex",
      taskId: "G1",
      assignmentId: a.id,
      tier: "tier1",
      mode: "pure-code",
      state: "verified_awake",
      detail: "received receipt + presence",
      now: t0 + 2_000,
    });
    assert.equal(verified.recorded, true);
    assert.equal(verified.event.sentEventId, sent.event.wakeId, "verification links to the sent wake it proves");
    assert.deepEqual(
      readWakeEvents(ctx, "codex").map((ev) => ev.state),
      ["sent", "verified_awake"],
    );
    summary = wakeSummaries(ctx).codex;
    assert.equal(summary.state, "verified_awake");
    assert.equal(summary.verified, true);
    assert.equal(summary.attempts, 0, "verification resets the retry budget");
    assert.equal(summary.lastWakeAt, new Date(t0).toISOString(), "lastWakeAt stays the actual dispatch");
    assert.equal(summary.verifiedAt, new Date(t0 + 2_000).toISOString());
    snapshot = buildAssignmentsSnapshot({ repoRoot: r.root, storageDir: r.storageDir, messages: r.bus.messages, lead: "claude" });
    assert.equal(stateOf(snapshot, a.id).lastWake.state, "verified_awake");
    assert.equal(stateOf(snapshot, a.id).lastWake.verified, true);

    // Recording the same verification again is an idempotent duplicate.
    const duplicate = recordWakeEvent(ctx, { agent: "codex", taskId: "G1", assignmentId: a.id, tier: "tier1", state: "verified_awake", now: t0 + 3_000 });
    assert.equal(duplicate.duplicate, true);
    assert.equal(readWakeEvents(ctx, "codex").length, 2);

    // No verification without a prior sent wake: that would be a false awake claim.
    assert.throws(
      () => recordWakeEvent(ctx, { agent: "antigravity", taskId: "A1", tier: "tier2", state: "verified_awake", now: t0 }),
      /no earlier sent wake/i,
    );
    assert.equal(readWakeEvents(ctx, "antigravity").length, 0, "a refused verification writes nothing");

    // deferred is not an attempt; failed is, and both are honest states.
    const deferred = recordWakeEvent(ctx, { agent: "antigravity", taskId: "A1", tier: "tier2", state: "deferred", detail: "cooldown", now: t0 });
    assert.equal(deferred.event.state, "deferred");
    assert.equal(wakeSummaries(ctx).antigravity.attempts, 0, "a deferred wake is not an attempt");
    recordWakeEvent(ctx, { agent: "antigravity", taskId: "A1", tier: "tier2", state: "sent", now: t0 + 1_000 });
    recordWakeEvent(ctx, { agent: "antigravity", taskId: "A1", tier: "tier2", state: "failed", detail: "target window not found", now: t0 + 2_000 });
    const failed = wakeSummaries(ctx).antigravity;
    assert.equal(failed.state, "failed");
    assert.equal(failed.verified, false);
    assert.equal(failed.attempts, 2, "sent + failed both count as attempts");
    assert.equal(failed.lastWakeAt, new Date(t0 + 2_000).toISOString());
    assert.equal(readWakeEvents(ctx).length, 5, "all agents' wake events are readable together");
    assert.equal(existsSync(join(r.root, ".delegator", "supervision", "wakes", "antigravity.json")), true, "one file per agent");

    // Invalid input is refused rather than stored as misleading telemetry.
    assert.throws(() => recordWakeEvent(ctx, { agent: "codex", tier: "tier1", state: "awake" }), /Unknown wake state/);
    assert.throws(() => recordWakeEvent(ctx, { agent: "codex", state: "sent" }), /tier/);
    assert.throws(() => recordWakeEvent(ctx, { agent: "", tier: "tier1", state: "sent" }), /agent name/);
    assert.throws(() => recordWakeEvent(ctx, { agent: "codex", taskId: "bad id!", tier: "tier1", state: "sent" }), /Invalid task id/);
  } finally {
    r.cleanup();
  }
});

test("SL10-03: Opensky and Win32 SkyWake wake receipts carry pointerFlown and keep the wake tier", () => {
  const r = room();
  try {
    const ctx = { repoRoot: r.root, storageDir: r.storageDir };
    const a = assign(r.bus, { task: "G1" });
    const t0 = Date.parse(a.timestamp) + 45_000;

    // Opensky drive: the overlay pointer flew and the receipt records both that and the tier.
    const opensky = recordWakeEvent(ctx, {
      agent: "opencode",
      taskId: "G1",
      assignmentId: a.id,
      tier: "opensky",
      mode: "drive",
      state: "sent",
      detail: "Flew Opensky overlay pointer and delivered the wake line",
      pointerFlown: true,
      now: t0,
    });
    assert.equal(opensky.recorded, true);
    assert.equal(opensky.event.state, "sent");
    assert.equal(opensky.event.tier, "opensky", "the wake tier is preserved");
    assert.equal(opensky.event.mode, "drive");
    assert.equal(opensky.event.pointerFlown, true, "a delivered pointer flight is recorded");
    assert.equal(opensky.lastWake.pointerFlown, true);
    assert.equal(opensky.lastWake.tier, "opensky");
    assert.equal(opensky.lastWake.state, "sent");
    assert.equal(opensky.lastWake.verified, false, "pointerFlown does not imply verified_awake");

    // Verification confirms the same sent wake: it inherits pointerFlown, tier and mode.
    const verified = recordWakeEvent(ctx, {
      agent: "opencode",
      taskId: "G1",
      assignmentId: a.id,
      state: "verified_awake",
      detail: "presence working after Opensky wake",
      now: t0 + 1_000,
    });
    assert.equal(verified.recorded, true);
    assert.equal(verified.event.pointerFlown, true, "verified_awake inherits the sent pointer flight");
    assert.equal(verified.event.tier, "opensky", "verified_awake keeps the sent wake's tier");
    assert.equal(verified.event.mode, "drive");
    assert.equal(verified.lastWake.verified, true);
    assert.equal(verified.lastWake.pointerFlown, true);
    assert.equal(verified.lastWake.tier, "opensky");
    assert.equal(verified.lastWake.attempts, 0, "verification still resets the retry budget");

    // Win32 SkyWake fallback: drive also records the pointer flight and its tier.
    const skywake = recordWakeEvent(ctx, {
      agent: "antigravity",
      taskId: "G1",
      tier: "skywake-win32",
      mode: "drive",
      state: "sent",
      detail: "Flew Win32 overlay pointer and submitted with Enter",
      pointerFlown: true,
      now: t0 + 2_000,
    });
    assert.equal(skywake.event.tier, "skywake-win32");
    assert.equal(skywake.event.mode, "drive");
    assert.equal(skywake.event.pointerFlown, true);
    let summary = wakeSummaries(ctx).antigravity;
    assert.equal(summary.state, "sent");
    assert.equal(summary.tier, "skywake-win32");
    assert.equal(summary.pointerFlown, true);
    assert.equal(summary.attempts, 1);
    assert.equal(summary.verified, false);

    // Background mode and pure-code wakes never fly the pointer, even if a caller says true.
    const background = recordWakeEvent(ctx, {
      agent: "zcode",
      taskId: "G1",
      tier: "skywake",
      mode: "background",
      state: "sent",
      pointerFlown: true,
      now: t0 + 3_000,
    });
    assert.equal(background.event.tier, "skywake");
    assert.equal(background.event.pointerFlown, false, "a background wake has no pointer flight");
    const pure = recordWakeEvent(ctx, {
      agent: "deepseek",
      taskId: "G1",
      tier: "pure-code",
      mode: "pure-code",
      state: "sent",
      now: t0 + 4_000,
    });
    assert.equal(pure.event.tier, "pure-code");
    assert.equal(pure.event.pointerFlown, false, "omitted pointerFlown is false, not assumed");

    // Reading the persisted ledger keeps pointerFlown and tier on each receipt.
    assert.deepEqual(
      readWakeEvents(ctx, "opencode").map((ev) => [ev.state, ev.pointerFlown, ev.tier]),
      [
        ["sent", true, "opensky"],
        ["verified_awake", true, "opensky"],
      ],
    );
    assert.deepEqual(
      readWakeEvents(ctx).map((ev) => [ev.agent, ev.tier, ev.pointerFlown]),
      [
        ["opencode", "opensky", true],
        ["opencode", "opensky", true],
        ["antigravity", "skywake-win32", true],
        ["zcode", "skywake", false],
        ["deepseek", "pure-code", false],
      ],
    );
    summary = wakeSummaries(ctx).zcode;
    assert.equal(summary.pointerFlown, false);
    assert.equal(summary.tier, "skywake");
    assert.equal(wakeSummaries(ctx).deepseek.pointerFlown, false);
  } finally {
    r.cleanup();
  }
});

test("SL10-03: dry-run, mouse abort and failed wakes never claim pointerFlown true", () => {
  const r = room();
  try {
    const ctx = { repoRoot: r.root, storageDir: r.storageDir };
    const t0 = Date.parse("2026-12-30T12:00:00.000Z");

    // Dry-run held for missing OS privilege: deferred, dry-run tier, no pointer flight.
    const dry = recordWakeEvent(ctx, {
      agent: "opencode",
      taskId: "G1",
      tier: "dry-run",
      mode: "dry-run",
      state: "deferred",
      detail: "Missing OS privileges: gnome_portal_remote_interaction",
      pointerFlown: true,
      now: t0,
    });
    assert.equal(dry.event.state, "deferred");
    assert.equal(dry.event.tier, "dry-run");
    assert.equal(dry.event.mode, "dry-run");
    assert.equal(dry.event.pointerFlown, false, "a dry-run must not claim pointerFlown true");
    assert.equal(dry.lastWake.pointerFlown, false);
    assert.equal(dry.lastWake.verified, false);
    assert.equal(dry.lastWake.attempts, 0, "a deferred dry-run is not an attempt");

    // Even a dry-run tier mislabeled as sent cannot claim the pointer flew.
    const drySent = recordWakeEvent(ctx, {
      agent: "workbuddy",
      taskId: "G1",
      tier: "dry-run",
      mode: "dry-run",
      state: "sent",
      pointerFlown: true,
      now: t0 + 500,
    });
    assert.equal(drySent.event.tier, "dry-run");
    assert.equal(drySent.event.pointerFlown, false);

    // User mouse/key abort on Opensky: the composite reports failed; never pointerFlown true.
    const abort = recordWakeEvent(ctx, {
      agent: "opencode",
      taskId: "G1",
      tier: "opensky",
      mode: "drive",
      state: "failed",
      detail: "Aborted Opensky pointer flight immediately on user input.",
      pointerFlown: true,
      now: t0 + 1_000,
    });
    assert.equal(abort.event.state, "failed");
    assert.equal(abort.event.tier, "opensky");
    assert.equal(abort.event.pointerFlown, false, "an aborted wake must not claim pointerFlown true");
    assert.equal(abort.lastWake.pointerFlown, false);
    assert.equal(abort.lastWake.verified, false);
    assert.equal(abort.lastWake.attempts, 1, "a failed wake still counts as an attempt");

    // A failed/aborted Opensky wake after the overlay partly flew (same_target_failed,
    // type_failed, enter_failed, enter_not_accepted) is still not a pointerFlown receipt.
    const partialAbort = recordWakeEvent(ctx, {
      agent: "grok",
      taskId: "G1",
      tier: "opensky",
      mode: "drive",
      state: "failed",
      detail: "Target IDE lost foreground focus before Enter; aborted submit.",
      pointerFlown: true,
      now: t0 + 1_500,
    });
    assert.equal(partialAbort.event.pointerFlown, false);
    assert.equal(partialAbort.lastWake.pointerFlown, false);

    // Win32 SkyWake deferred because the user is moving the mouse: no pointer flight.
    const skyAbort = recordWakeEvent(ctx, {
      agent: "zcode",
      taskId: "G1",
      tier: "skywake-win32",
      mode: "drive",
      state: "deferred",
      detail: "Deferred SkyWake while user is moving mouse.",
      pointerFlown: true,
      now: t0 + 2_000,
    });
    assert.equal(skyAbort.event.state, "deferred");
    assert.equal(skyAbort.event.tier, "skywake-win32");
    assert.equal(skyAbort.event.pointerFlown, false);
    assert.equal(skyAbort.lastWake.pointerFlown, false);
    assert.equal(skyAbort.lastWake.attempts, 0, "a deferred mouse abort is not an attempt");

    // An aborted/dry-run wake never becomes verified_awake; there was no sent wake to confirm.
    assert.throws(
      () => recordWakeEvent(ctx, { agent: "opencode", taskId: "G1", state: "verified_awake", now: t0 + 3_000 }),
      /no earlier sent wake/i,
    );

    // A genuine non-pointer wake keeps verified_awake honest without inventing pointerFlown.
    const pureSent = recordWakeEvent(ctx, {
      agent: "antigravity",
      taskId: "G1",
      tier: "pure-code",
      mode: "pure-code",
      state: "sent",
      now: t0 + 4_000,
    });
    assert.equal(pureSent.event.pointerFlown, false);
    const pureVerified = recordWakeEvent(ctx, { agent: "antigravity", taskId: "G1", state: "verified_awake", now: t0 + 5_000 });
    assert.equal(pureVerified.event.pointerFlown, false, "verified_awake inherits false when no pointer flew");
    assert.equal(pureVerified.lastWake.verified, true);
    assert.equal(pureVerified.lastWake.pointerFlown, false);
    assert.equal(pureVerified.lastWake.tier, "pure-code");

    const sums = wakeSummaries(ctx);
    assert.equal(sums.opencode.state, "failed");
    assert.equal(sums.opencode.pointerFlown, false);
    assert.equal(sums.opencode.tier, "opensky");
    assert.equal(sums.opencode.verified, false);
    assert.equal(sums.grok.pointerFlown, false);
    assert.equal(sums.workbuddy.tier, "dry-run");
    assert.equal(sums.workbuddy.pointerFlown, false);
    assert.equal(sums.zcode.attempts, 0);
    assert.equal(sums.zcode.pointerFlown, false);
    assert.equal(readWakeEvents(ctx).filter((ev) => ev.pointerFlown === true).length, 0, "no receipt claims a pointer flight");
  } finally {
    r.cleanup();
  }
});

test("SW20-04: wake receipts carry ide, pc, system, way, reason and nextTryAt; old Opensky/Win32 entries stay readable", () => {
  const r = room();
  try {
    const ctx = { repoRoot: r.root, storageDir: r.storageDir };
    const t0 = Date.parse("2026-12-30T18:00:00.000Z");
    const next = new Date(t0 + 60_000).toISOString();
    const sent = recordWakeEvent(ctx, {
      agent: "opencode",
      taskId: "G1",
      tier: "skywake",
      mode: "skywake",
      state: "sent",
      ide: "opencode",
      pc: "DESKTOP-7",
      system: "windows",
      way: "front",
      reason: null,
      nextTryAt: next,
      pointerFlown: true,
      detail: "Wake line left the box",
      now: t0,
    });
    assert.equal(sent.event.ide, "opencode");
    assert.equal(sent.event.pc, "DESKTOP-7");
    assert.equal(sent.event.system, "windows");
    assert.equal(sent.event.way, "front");
    assert.equal(sent.event.reason, null);
    assert.equal(sent.event.nextTryAt, next);
    assert.equal(sent.event.tier, "skywake");
    assert.equal(sent.event.pointerFlown, true);
    let summary = wakeSummaries(ctx).opencode;
    assert.equal(summary.ide, "opencode");
    assert.equal(summary.pc, "DESKTOP-7");
    assert.equal(summary.system, "windows");
    assert.equal(summary.way, "front");
    assert.equal(summary.reason, null);
    assert.equal(summary.nextTryAt, next);
    assert.equal(summary.tier, "skywake");
    assert.equal(summary.state, "sent");

    // verified_awake keeps the path fields from the sent wake it confirms.
    const verifiedNext = new Date(t0 + 600_000).toISOString();
    const verified = recordWakeEvent(ctx, { agent: "opencode", taskId: "G1", state: "verified_awake", nextTryAt: verifiedNext, now: t0 + 5_000 });
    assert.equal(verified.event.ide, "opencode");
    assert.equal(verified.event.pc, "DESKTOP-7");
    assert.equal(verified.event.system, "windows");
    assert.equal(verified.event.way, "front");
    assert.equal(verified.event.reason, null);
    assert.equal(verified.event.nextTryAt, verifiedNext);
    assert.equal(verified.event.tier, "skywake");
    assert.equal(verified.event.pointerFlown, true);

    // A failed/deferred try carries its plain reason and the next try time.
    const failedNext = new Date(t0 + 120_000).toISOString();
    const failed = recordWakeEvent(ctx, {
      agent: "zcode",
      taskId: "G2",
      tier: "skywake",
      mode: "skywake",
      state: "failed",
      reason: "no_chat_box",
      ide: "zcode",
      pc: "DESKTOP-7",
      system: "windows",
      way: "direct",
      nextTryAt: failedNext,
      now: t0 + 1_000,
    });
    assert.equal(failed.event.reason, "no_chat_box");
    assert.equal(failed.event.nextTryAt, failedNext);
    assert.equal(failed.lastWake.reason, "no_chat_box");
    assert.equal(failed.lastWake.nextTryAt, failedNext);
    assert.equal(failed.lastWake.state, "failed");

    // Old Opensky / Win32 entries without the new fields stay readable.
    const oldFile = join(r.root, ".delegator", "supervision", "wakes", "legacy.json");
    mkdirSync(dirname(oldFile), { recursive: true });
    writeFileSync(
      oldFile,
      JSON.stringify({
        version: 1,
        agent: "legacy",
        events: [
          { wakeId: "wake_old_1", agent: "legacy", taskId: "L1", tier: "opensky", mode: "drive", state: "sent", pointerFlown: true, detail: "Flew Opensky pointer", at: new Date(t0).toISOString(), seq: 1 },
          { wakeId: "wake_old_2", agent: "legacy", taskId: "L2", tier: "skywake-win32", mode: "drive", state: "failed", reason: "user_mouse_active", detail: "Deferred while mouse moved", at: new Date(t0 + 1_000).toISOString(), seq: 2 },
        ],
      }),
    );
    const oldEvents = readWakeEvents(ctx, "legacy");
    assert.equal(oldEvents.length, 2);
    assert.equal(oldEvents[0].tier, "opensky");
    assert.equal(oldEvents[0].pointerFlown, true);
    assert.equal(oldEvents[0].ide, null);
    assert.equal(oldEvents[0].pc, null);
    assert.equal(oldEvents[0].system, null);
    assert.equal(oldEvents[0].way, null);
    assert.equal(oldEvents[0].nextTryAt, null);
    assert.equal(oldEvents[1].tier, "skywake-win32");
    assert.equal(oldEvents[1].reason, "user_mouse_active");
    const oldSummary = wakeSummaries(ctx).legacy;
    assert.equal(oldSummary.tier, "skywake-win32");
    assert.equal(oldSummary.state, "failed");
    assert.equal(oldSummary.reason, "user_mouse_active");
    assert.equal(oldSummary.pointerFlown, false);

    assert.throws(
      () => recordWakeEvent(ctx, { agent: "opencode", tier: "skywake", state: "sent", nextTryAt: "not-a-date" }),
      /Invalid nextTryAt/,
    );
  } finally {
    r.cleanup();
  }
});
