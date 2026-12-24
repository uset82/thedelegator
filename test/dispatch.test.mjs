import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MessageBus } from "../lib/bus.mjs";
import { grantConsent, pauseConsent } from "../lib/consent.mjs";
import { createCodexAppServerConnector } from "../lib/connectors/codex-app-server.mjs";
import { dispatchAssignment, startConnectLoop } from "../lib/dispatch.mjs";
import { buildAssignmentsSnapshot } from "../lib/receipts.mjs";
import { attributeUsage, readUsageSamples } from "../lib/usage.mjs";
import { childEnv, eventually } from "./helpers.mjs";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-codex-app-server.mjs");
const LONG_AGO = "2026-01-01T00:00:00Z";

function room() {
  const root = mkdtempSync(join(tmpdir(), "delegator-dispatch-"));
  const storageDir = join(root, ".delegator", "messages");
  const bus = new MessageBus({ storageDir, persist: true });
  const state = join(root, "fake-codex.json");
  const connectors = [];
  // Start-up gets a generous timeout (the suite runs files in parallel); only
  // the turn/start reply, which some modes drop on purpose, gets a short one.
  const connector = ({ mode = "normal", turnStartTimeoutMs = 10_000, turnMs = 60 } = {}) => {
    const c = createCodexAppServerConnector({
      command: process.execPath,
      args: [FAKE],
      env: { ...childEnv(), FAKE_CODEX_STATE: state, FAKE_CODEX_MODE: mode, FAKE_CODEX_THREADS: "thread-1", FAKE_CODEX_TURN_MS: String(turnMs) },
      requestTimeoutMs: 15_000,
      turnStartTimeoutMs,
    });
    connectors.push(c);
    return c;
  };
  const fake = () => (existsSync(state) ? JSON.parse(readFileSync(state, "utf8")) : { turnStarts: 0, threads: {}, answers: [] });
  const assign = (task = "G1", meta = {}) =>
    bus.publish({
      sender: "claude",
      receiver: "codex",
      type: "task_assign",
      content: `${task} — verify in Chromium that restoring a favourite keeps the bass draft`,
      metadata: { taskId: task, receipts: true, ...meta },
    });
  const snap = (opts = {}) => buildAssignmentsSnapshot({ repoRoot: root, storageDir, messages: new MessageBus({ storageDir, persist: true }).messages, lead: "claude", ...opts });
  const cleanup = async () => {
    for (const c of connectors) await c.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { root, storageDir, bus, connector, fake, assign, snap, cleanup };
}

const allow = (r) => grantConsent({ repoRoot: r.root, agent: "codex", connector: "codex-app-server", threadId: "thread-1", now: LONG_AGO });
const base = (r, extra = {}) => ({ repoRoot: r.root, storageDir: r.storageDir, messages: r.bus.messages, agent: "codex", ...extra });

/** A connector that must never be asked to start anything. */
const forbidden = (caps = { canStartTurn: true, canFindTurn: true }) => ({
  name: "codex-app-server",
  capabilities: () => caps,
  startTurn: () => {
    throw new Error("startTurn must not be called");
  },
  findTurnByClientId: () => {
    throw new Error("findTurnByClientId must not be called");
  },
  on: () => () => {},
});

test("one assignment starts exactly one Codex turn — two instances and a duplicate delivery included", async () => {
  const r = room();
  try {
    allow(r);
    const msg = r.assign();
    const c1 = r.connector();
    const c2 = r.connector();
    const outcomes = await Promise.all([
      dispatchAssignment(base(r, { message: msg, connector: c1, instanceId: "codex@A" })),
      dispatchAssignment(base(r, { message: msg, connector: c2, instanceId: "codex@B" })),
      dispatchAssignment(base(r, { message: msg, connector: c1, instanceId: "codex@A" })),
    ]);
    assert.equal(outcomes.filter((o) => o.outcome === "started").length, 1, JSON.stringify(outcomes.map((o) => o.outcome)));
    assert.equal(r.fake().turnStarts, 1);
    const s = r.snap().assignments[0];
    assert.equal(s.state, "working");
    assert.equal(s.turn.confirmedBy, "executor");
    assert.equal(s.lastSignal.text, "The executor confirmed the start");
  } finally {
    await r.cleanup();
  }
});

test("a lost start reply is matched to the original turn — never a second one", async () => {
  const r = room();
  try {
    allow(r);
    const msg = r.assign();
    const res = await dispatchAssignment(base(r, { message: msg, connector: r.connector({ mode: "drop_reply", turnStartTimeoutMs: 400 }) }));
    assert.equal(res.outcome, "reconciled");
    assert.equal(r.fake().turnStarts, 1);
    const turnId = r.fake().threads["thread-1"].turns[0].id;
    assert.equal(res.turnId, turnId);

    const again = await dispatchAssignment(base(r, { message: msg, connector: r.connector() }));
    assert.equal(again.outcome, "already_handled");
    assert.equal(r.fake().turnStarts, 1);
    assert.equal(r.snap().assignments[0].lastSignal.text, "The executor's turn was found after a lost reply");
  } finally {
    await r.cleanup();
  }
});

test("when the turn cannot be found after a lost reply, the owner is asked and nothing is retried", async () => {
  const r = room();
  try {
    allow(r);
    const msg = r.assign();
    const res = await dispatchAssignment(base(r, { message: msg, connector: r.connector({ mode: "drop_reply_no_turn", turnStartTimeoutMs: 300 }) }));
    assert.equal(res.outcome, "intervention");
    assert.equal(res.reason, "start_unconfirmed");

    const again = await dispatchAssignment(base(r, { message: msg, connector: r.connector() }));
    assert.equal(again.outcome, "already_handled", "doubt is never resolved by starting again");
    assert.equal(r.fake().turnStarts, 0);

    const snapshot = r.snap();
    assert.equal(snapshot.attention.length, 1);
    assert.match(snapshot.attention[0].nextStep, /never confirmed/);
  } finally {
    await r.cleanup();
  }
});

test("permission off, paused, another conversation, an older assignment or an IDE that cannot start: nothing starts", async () => {
  const cases = [
    { name: "no permission", setup: () => {}, reason: "no_permission" },
    { name: "paused", setup: (r) => (allow(r), pauseConsent({ repoRoot: r.root, agent: "codex" })), reason: "paused" },
    { name: "other thread", setup: allow, meta: { threadId: "thread-9" }, reason: "wrong_thread" },
    { name: "cannot start", setup: allow, caps: { canStartTurn: false }, reason: "ide_cannot_start" },
    { name: "before permission", setup: (r) => grantConsent({ repoRoot: r.root, agent: "codex", connector: "codex-app-server", threadId: "thread-1", now: "2099-01-01T00:00:00Z" }), reason: "assigned_before_permission" },
  ];
  for (const c of cases) {
    const r = room();
    try {
      c.setup(r);
      const msg = r.assign("G1", c.meta || {});
      const res = await dispatchAssignment(base(r, { message: msg, connector: forbidden(c.caps) }));
      assert.equal(res.outcome, "declined", c.name);
      assert.equal(res.reason, c.reason, c.name);
      const s = r.snap().assignments[0];
      assert.equal(s.waitingOn, "owner", c.name);
      assert.match(s.nextStep, /Next:/, c.name);
    } finally {
      await r.cleanup();
    }
  }
});

test("a start Codex refuses is reported, not reconciled and not retried", async () => {
  const r = room();
  try {
    allow(r);
    const res = await dispatchAssignment(base(r, { message: r.assign(), connector: r.connector({ mode: "reject" }) }));
    assert.equal(res.outcome, "intervention");
    assert.equal(res.reason, "start_failed");
    assert.match(r.snap().assignments[0].nextStep, /refused to start the turn \(turn\/start: turn refused\)/);
  } finally {
    await r.cleanup();
  }
});

test("an unknown conversation is refused before any start request leaves", async () => {
  const r = room();
  try {
    grantConsent({ repoRoot: r.root, agent: "codex", connector: "codex-app-server", threadId: "thread-404", now: LONG_AGO });
    const res = await dispatchAssignment(base(r, { message: r.assign(), connector: r.connector() }));
    assert.equal(res.outcome, "intervention");
    assert.equal(res.reason, "start_failed");
    assert.equal(r.fake().turnStarts, 0);
  } finally {
    await r.cleanup();
  }
});

test("the connector declines every approval Codex asks for", async () => {
  const r = room();
  try {
    allow(r);
    const c = r.connector({ mode: "approval" });
    const asked = [];
    c.on("approval_requested", (ev) => asked.push(ev.method));
    const res = await dispatchAssignment(base(r, { message: r.assign(), connector: c }));
    assert.equal(res.outcome, "started");
    await eventually(() => r.fake().answers.length === 1);
    assert.deepEqual(r.fake().answers[0], { decision: "decline" });
    assert.deepEqual(asked, ["item/commandExecution/requestApproval"]);
  } finally {
    await r.cleanup();
  }
});

test("the connect loop: one turn at a time, usage per turn, then delivery and review close on the exact SHA", async () => {
  const r = room();
  let loop;
  try {
    allow(r);
    const g1 = r.assign("G1");
    const g2 = r.assign("G2", {});
    loop = startConnectLoop({ repoRoot: r.root, storageDir: r.storageDir, agent: "codex", connector: r.connector({ turnMs: 1500 }), pollMs: 100 });

    // Long enough to catch G2 waiting, even when the whole suite runs at once.
    // G1 starts; G2 waits for the conversation to be free.
    await eventually(() => r.snap().assignments.find((s) => s.assignmentId === g1.id).state === "working", 8000);
    const queued = await eventually(() => {
      const s = r.snap().assignments.find((x) => x.assignmentId === g2.id);
      return s.queuedBehind ? s : null;
    }, 8000);
    assert.equal(queued.state, "received");
    assert.equal(queued.waitingOn, "agent");
    assert.match(queued.nextStep, /Queued behind G1/);

    // G1's turn ends without a delivery; then G2 starts in the same conversation.
    await eventually(() => r.snap().assignments.find((s) => s.assignmentId === g2.id).state === "working", 8000);
    assert.equal(r.fake().turnStarts, 2);
    const g1State = r.snap().assignments.find((s) => s.assignmentId === g1.id);
    assert.equal(g1State.turn.status, "completed");
    assert.equal(g1State.waitingOn, "owner", "a finished turn with nothing to review needs a look");

    // Usage: each turn gets only its own increments — 1100 in / 240 out — not the thread's history.
    await eventually(() => r.fake().threads["thread-1"].turns.every((t) => t.status === "completed"), 8000);
    const samples = readUsageSamples({ repoRoot: r.root, agent: "codex" });
    const used = attributeUsage(samples, { turnId: g1State.turn.turnId });
    assert.deepEqual([used.totals.inputTokens, used.totals.outputTokens, used.coverage], [1100, 240, "complete"]);

    // Codex delivers G2 on a tested SHA; Claude accepts that exact delivery.
    const delivery = r.bus.publish({
      sender: "codex",
      receiver: "claude",
      type: "review_request",
      content: "G2 verified in Chromium",
      metadata: { taskId: "G2", assignmentId: g2.id, commit: "37caee4", branch: "codex/garden", tests: { command: "npx playwright test garden --project=chromium", result: "passed", untested: "Firefox" }, receipts: true },
    });
    let g2State = r.snap().assignments.find((s) => s.assignmentId === g2.id);
    assert.equal(g2State.state, "delivered");
    assert.equal(g2State.waitingOn, "lead");

    r.bus.publish({ sender: "claude", receiver: "codex", type: "review_decision", content: "G2 accepted", metadata: { taskId: "G2", assignmentId: g2.id, deliveryId: delivery.id, verdict: "accepted", sha: "37caee4" } });
    g2State = r.snap().assignments.find((s) => s.assignmentId === g2.id);
    assert.deepEqual(g2State.checks, { tests: "passed", review: "accepted", integrated: false });
  } finally {
    await loop?.stop();
    await r.cleanup();
  }
});

test("stopping the connector falls back to the manual inbox without losing anything", async () => {
  const r = room();
  try {
    allow(r);
    const loop = startConnectLoop({ repoRoot: r.root, storageDir: r.storageDir, agent: "codex", connector: r.connector(), pollMs: 100 });
    await loop.stop();
    const later = r.assign("G3");
    const s = r.snap({ now: Date.parse(later.timestamp) + 120_000 });
    const g3 = s.assignments.find((x) => x.assignmentId === later.id);
    assert.equal(g3.state, "assigned");
    assert.equal(g3.waitingOn, "owner");
    assert.ok(new MessageBus({ storageDir: r.storageDir, persist: true }).messages.some((m) => m.id === later.id), "the assignment is still on the bus");
    assert.equal(r.fake().turnStarts, 0);
  } finally {
    await r.cleanup();
  }
});
