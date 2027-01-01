/**
 * FS-02B: gesture flights, Stop, cancellation, timeout and the release of held inputs.
 *
 * The fake helper keeps real state: it presses a button, moves, releases it, and its
 * answer is only the last of those. A runner kill is simulated the way run.mjs does
 * it: the helper dies without releasing, and no answer ever came from it.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeOff, skywakeFlights, stopFlight } from "../lib/skywake/engine.mjs";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const CTRL = { id: "c1", role: "view", name: "Scene", hint: "", place: [10, 10, 400, 300] };

async function until(what, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (what()) return;
    await sleep(2);
  }
  assert.fail("timed out waiting for the fake helper");
}

/** A pretend helper and the files the core keeps under skywake/. */
function makeDesk(t, options = {}) {
  const repoRoot = options.repoRoot ?? mkdtempSync(join(tmpdir(), "skywake-fs02b-"));
  if (!options.repoRoot) t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const ctx = { repoRoot };
  const jobs = [];
  const calls = [];
  const events = [];
  const state = { held: [], downs: 0, ups: 0, moves: 0, effects: 0, kills: 0, stops: [], releases: [], downsByWindow: {}, refusals: 0 };
  const sky = () => join(repoRoot, ".delegator", "supervision", "skywake");
  const list = (folder) => {
    const dir = join(sky(), folder);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .sort()
      .map((file) => ({ ...JSON.parse(readFileSync(join(dir, file), "utf8")), file, name: file.replace(/\.json$/, "") }));
  };
  const locks = () => ({
    flights: list("flights").map((f) => ({ key: f.key, flight: f.flight, window: f.window })),
    windows: list("windows").map((w) => ({ name: w.name, flight: w.flight })),
    stops: list("stop").map((s) => ({ name: s.name, by: s.by })),
    agents: list("agents").map((a) => ({ agent: a.agent, key: a.key, flight: a.flight })),
  });
  const record = (agent) => list("record").find((r) => r.agent === agent)?.flights?.at(-1) ?? null;
  const stopOf = (job) => {
    try {
      return existsSync(job.stop) ? JSON.parse(readFileSync(job.stop, "utf8")) : null;
    } catch {
      return null;
    }
  };
  let holdSeq = 0;
  let gestureSeq = 0;

  async function gesture(job, askOpts, config) {
    const g = job.gesture ?? {};
    const [x, y, w, h] = job.control?.place ?? [0, 0, 1000, 1000];
    const px = ([fx, fy]) => [x + fx * w, y + fy * h];
    const duration = Math.min(5000, Math.max(1, Number(g.durationMs) || 1));
    const startedAt = Date.now();
    let pos = Array.isArray(g.from) ? px(g.from) : job.from ?? null;

    if (config.hidden) {
      state.refusals += 1;
      events.push({ type: "refused", window: job.window });
      return { ok: false, reason: "failed", detail: "Pointer not visible. No gesture sent.", flew: false, dispatched: false, did: false, released: true, at: job.from ?? null };
    }
    const stopFirst = stopOf(job);
    if (stopFirst && !config.ignoreStop) {
      state.stops.push(stopFirst.by);
      events.push({ type: "refused", window: job.window, stopBy: stopFirst.by });
      return { ok: false, reason: "stopped", detail: "Stopped by stop file", flew: false, dispatched: false, did: false, released: true, at: job.from ?? null };
    }

    const hold = { id: ++holdSeq, button: g.button, window: job.window, target: job.window };
    state.held.push(hold);
    state.downs += 1;
    state.downsByWindow[job.window] = (state.downsByWindow[job.window] ?? 0) + 1;
    events.push({ type: "down", button: g.button, window: job.window, contact: pos, pointerStart: job.from });

    let reason = null;
    let killed = false;
    const limit = config.deadlineMs != null ? Math.min(duration, config.deadlineMs) : duration;
    for (;;) {
      const elapsed = Date.now() - startedAt;
      if (askOpts.signal?.aborted) {
        killed = true;
        state.kills += 1;
        events.push({ type: "killed", window: job.window, why: "signal" });
        break;
      }
      const stop = stopOf(job);
      if (stop && !config.ignoreStop) {
        state.stops.push(stop.by);
        reason = "stopped";
        break;
      }
      if (config.killAfterMs != null && elapsed >= config.killAfterMs) {
        killed = true;
        state.kills += 1;
        events.push({ type: "killed", window: job.window, why: "runner" });
        break;
      }
      if (config.userAt != null && elapsed >= config.userAt) {
        reason = "user_active";
        break;
      }
      if (config.lostAt != null && elapsed >= config.lostAt) {
        reason = "lost";
        break;
      }
      if (config.ignoreDeadline !== true && elapsed >= limit) {
        reason = limit < duration ? "deadline" : null;
        break;
      }
      if (Array.isArray(g.to) && Array.isArray(g.from)) {
        const f = Math.min(1, elapsed / duration);
        pos = px([g.from[0] + (g.to[0] - g.from[0]) * f, g.from[1] + (g.to[1] - g.from[1]) * f]);
        state.moves += 1;
      }
      await sleep(2);
    }

    if (killed) {
      // run.mjs kills the helper: nothing is released and no answer is written by it.
      return { ok: false, reason: "failed", detail: askOpts.signal?.aborted ? "Stopped." : "The helper didn't answer in time." };
    }

    // Release only this flight's button on its original target. The lock files are
    // still there: the caller lands only after this answer.
    const releasedOk = config.releaseOk !== false;
    if (releasedOk) state.held = state.held.filter((h) => h !== hold);
    state.ups += 1;
    const release = {
      type: "release",
      button: g.button,
      window: job.window,
      stopBy: state.stops.at(-1) ?? stopOf(job)?.by ?? null,
      releasedOk,
      heldLeft: state.held.length,
      locks: locks(),
    };
    state.releases.push(release);
    events.push(release);

    const common = {
      flew: true,
      at: Array.isArray(g.to) && reason == null ? px(g.to) : pos,
      ...(config.omitReleased ? {} : { released: releasedOk }),
      ...(releasedOk ? {} : { unsure: true }),
    };
    if (!releasedOk) return { ok: false, reason: "failed", detail: "The buttons could not be released on the original target.", dispatched: true, did: false, ...common };
    if (reason === "stopped") return { ok: false, reason: "stopped", detail: "Stopped by stop file", dispatched: true, did: false, ...common };
    if (reason === "deadline") return { ok: false, reason: "failed", detail: "The gesture timed out; buttons released.", dispatched: true, did: false, ...common };
    if (reason === "user_active") return { ok: false, reason: "user_active", detail: "The user is in that window right now.", dispatched: true, did: false, ...common };
    if (reason === "lost") return { ok: false, reason: "failed", detail: "The view was covered during the gesture. Buttons released.", dispatched: true, did: false, ...common };

    const effect = config.effect !== false;
    if (effect) {
      state.effects += 1;
      events.push({ type: "effect", window: job.window, button: g.button });
    }
    return { ok: true, reason: null, detail: "", flew: true, dispatched: true, did: effect, ...common };
  }

  const hands = {
    async ask(job, askOpts = {}) {
      jobs.push(job);
      calls.push({ job, timeoutMs: askOpts.timeoutMs, signal: askOpts.signal ?? null });
      events.push({ type: "ask", mode: job.mode, do: job.do });
      // run.mjs answers an already aborted signal itself; nothing reaches the helper.
      if (askOpts.signal?.aborted) return { ok: false, reason: "stopped", detail: "Stopped before it began." };
      if (job.mode !== "step") return { ok: true, flew: true, did: true, at: [100, 100] };
      if (job.do === "fly") return { ok: true, flew: true, did: true, at: options.flyTo ?? [100, 200] };
      if (job.do !== "drag" && job.do !== "hold") return { ok: true, flew: true, did: true, at: job.from ?? [100, 100] };
      const config = Array.isArray(options.gesture) ? options.gesture[gestureSeq++] ?? {} : options.gesture ?? {};
      return gesture(job, askOpts, config);
    },
  };
  const stopPath = (flight) => join(sky(), "stop", flight);
  const uncleanFile = (window) => join(sky(), "unclean", `${window}.json`);
  return { ctx, hands, jobs, calls, events, state, locks, list, record, stopPath, uncleanFile };
}

function start(desk, { key, agent = key, window = "w1", ide = null, label = agent, waking = false }) {
  return takeOff(desk.ctx, desk.hands, {
    key,
    agent,
    ide,
    label,
    waking,
    win: { window, program: "fixture", title: `Test ${window}` },
    why: "FS-02B test",
  });
}

const dragJob = (durationMs = 150, more = {}) => ({
  do: "drag",
  control: CTRL,
  gesture: { button: "left", from: [0.25, 0.5], to: [0.7, 0.55], durationMs },
  ways: ["own"],
  seeMs: 6000,
  waitQuietMs: 5000,
  ...more,
});

const flyJob = { do: "fly", control: CTRL, ways: ["own"], seeMs: 6000, waitQuietMs: 5000 };

test("FS-02B: a gesture goes to the hands nested, with the engine's pointer start and its own timeout", async (t) => {
  const desk = makeDesk(t);
  const air = start(desk, { key: "opencode", agent: "opencode", ide: "opencode", window: "w1" });
  assert.ok(air.flight);
  await air.step(flyJob);
  const fly = desk.calls.at(-1);
  assert.deepEqual([fly.job.timeoutMs, fly.timeoutMs], [18_500, 18_500], "a plain flight keeps its old timeout");

  const gesture = { button: "left", from: [0.25, 0.5], to: [0.7, 0.55], durationMs: 600 };
  const surface = { id: "view-1", document: "http://127.0.0.1:4173/scene", place: [10, 10, 400, 300], dpi: 1.5 };
  const controller = new AbortController();
  const r = await air.step(
    {
      ...dragJob(600),
      gesture,
      surface,
      // Nothing at the top level may move the pointer's start or shorten the job.
      from: [999, 999],
      timeoutMs: 5,
      window: "w:9:9",
      stop: "/tmp/not-the-stop-file",
      mode: "open",
    },
    { signal: controller.signal },
  );
  assert.equal(r.ok, true);
  const call = desk.calls.at(-1);
  const job = call.job;
  assert.deepEqual(job.gesture, gesture, "the validated gesture reaches the helper unchanged, nested");
  assert.deepEqual(job.surface, surface, "the approved view is passed on untouched");
  assert.deepEqual(job.from, [100, 200], "the engine's pointer start stays separate from the gesture start");
  assert.deepEqual([job.mode, job.window, job.control.id, job.control.name], ["step", "w1", "c1", "Scene"]);
  assert.equal(job.stop, desk.stopPath(air.flight.flight));
  assert.equal(job.pointer.label, "opencode");
  assert.equal(job.timeoutMs, 18_500 + 600, "the gesture's whole duration is added to the job timeout");
  assert.ok(call.timeoutMs >= job.timeoutMs + 2000, "the runner keeps cleanup time after the helper's deadline");
  assert.equal(call.signal, null, "an AbortSignal is not passed for a gesture: run.mjs would kill the helper with the button down");

  // What happened, independent of the engine's answer: one press, real motion, one release.
  assert.deepEqual([desk.state.downs, desk.state.ups, desk.state.held.length], [1, 1, 0]);
  assert.ok(desk.state.moves > 0);
  assert.deepEqual(r.at, [290, 175], "the gesture ended at its to point");
  assert.equal(desk.locks().flights.length, 1, "the flight is still reserved until land");

  // The next step starts the pointer where the gesture left it, not where the finger touched down.
  const click = await air.step({ do: "click", control: CTRL, ways: ["own"], seeMs: 6000, waitQuietMs: 5000 }, { signal: controller.signal });
  assert.equal(click.ok, true);
  const next = desk.calls.at(-1);
  assert.deepEqual(next.job.from, r.at);
  assert.equal(next.job.gesture, undefined);
  assert.equal(next.job.timeoutMs, 18_500, "duration is not added to other steps");
  assert.equal(next.signal, controller.signal, "other steps keep their AbortSignal as before");
  await air.land({ ok: true, reason: null, detail: "" });
  assert.deepEqual([desk.locks().flights, desk.locks().windows, desk.locks().stops], [[], [], []]);
});

test("FS-02B: a hold keeps the pointer at its contact point, with no to", async (t) => {
  const desk = makeDesk(t);
  const air = start(desk, { key: "zcode", agent: "zcode", ide: "zcode", window: "w2" });
  await air.step(flyJob);
  const gesture = { button: "right", from: [0.3, 0.4], durationMs: 300 };
  const r = await air.step({ do: "hold", control: CTRL, gesture, ways: ["own"], seeMs: 6000, waitQuietMs: 5000 });
  const job = desk.calls.at(-1).job;
  assert.deepEqual(job.gesture, gesture);
  assert.equal("to" in job.gesture, false, "a hold has no to, and none is invented");
  assert.equal(job.timeoutMs, 18_800);
  assert.deepEqual(r.at, [130, 130], "0.3 and 0.4 of the control's area");
  assert.deepEqual([desk.state.downs, desk.state.ups, desk.state.moves, desk.state.held.length], [1, 1, 0, 0]);
  assert.deepEqual([desk.state.releases[0].button, desk.state.releases[0].window], ["right", "w2"]);
  await air.land({ ok: true });
});

test("FS-02B: one reservation per agent across wake and own flights, one per window, busy both ways until the wake lands", async (t) => {
  const desk = makeDesk(t);
  const own = start(desk, { key: "opencode", agent: "opencode", ide: "opencode", window: "w1" });
  assert.ok(own.flight);
  // While the IDE flies its own flight, a wake for it is busy, never a second reservation.
  const wakeWhileOwn = start(desk, { key: "wake-opencode", agent: "opencode", ide: "opencode", label: "Delegator → OpenCode", waking: true, window: "w2" });
  assert.equal(wakeWhileOwn.busy, "It is flying already.");
  let snap = desk.locks();
  assert.deepEqual(snap.flights.map((f) => f.key), ["opencode"]);
  assert.deepEqual(snap.windows.map((w) => w.name), ["w1"]);
  assert.deepEqual(snap.agents.map((a) => a.agent), ["opencode"]);
  assert.equal(desk.list("record").length, 0);

  // Same key in another window: still one flight per key and agent.
  const sameKey = start(desk, { key: "opencode", agent: "opencode", window: "w3" });
  assert.match(sameKey.busy, /flying already/);
  // Another key for the same IDE, in another window: still one reservation for the IDE.
  const otherKey = start(desk, { key: "other-opencode", agent: "opencode", window: "w3" });
  assert.equal(otherKey.busy, "You are flying already, from another program of yours.");
  // Another IDE in the taken window: one flight per window.
  const sameWindow = start(desk, { key: "zcode", agent: "zcode", ide: "zcode", window: "w1" });
  assert.equal(sameWindow.busy, "Another flight is in that window.");

  snap = desk.locks();
  assert.deepEqual(snap.flights.map((f) => f.key), ["opencode"], "a refusal writes no flight");
  assert.deepEqual(snap.windows.map((w) => w.name), ["w1"], "a refusal leaves the window locks alone");
  assert.deepEqual(snap.agents.map((a) => a.agent), ["opencode"], "a refusal writes no agent reservation");
  assert.deepEqual(snap.stops, []);
  assert.equal(desk.list("record").length, 0, "a refused take-off records nothing");
  assert.equal(skywakeFlights(desk.ctx).now.length, 1);

  // Free the IDE. Another agent in its own free window flies.
  assert.deepEqual(stopFlight(desk.ctx, { flight: own.flight.flight, by: "human" }), { stopped: 1 });
  await own.land({ ok: false, reason: "stopped", detail: "It was stopped." });
  assert.deepEqual([desk.locks().flights, desk.locks().windows, desk.locks().agents, desk.locks().stops], [[], [], [], []]);
  const other = start(desk, { key: "zcode", agent: "zcode", ide: "zcode", window: "w3" });
  assert.ok(other.flight);

  // The Delegator wakes the IDE: one wake flight for it.
  const wake = start(desk, { key: "wake-opencode", agent: "opencode", ide: "opencode", label: "Delegator → OpenCode", waking: true, window: "w1" });
  assert.ok(wake.flight);
  assert.deepEqual(desk.locks().flights.map((f) => f.key).sort(), ["wake-opencode", "zcode"]);
  assert.deepEqual(desk.locks().windows.map((w) => w.name).sort(), ["w1", "w3"]);
  assert.deepEqual(desk.locks().agents.map((a) => a.agent).sort(), ["opencode", "zcode"]);
  // Another agent in the wake's window is refused.
  assert.equal(start(desk, { key: "vsc", agent: "vsc", ide: "vscode", window: "w1" }).busy, "Another flight is in that window.");
  // The IDE's own step while its wake is still in the air is busy, in the same window too, and
  // it is not told "You are flying already": its wake has not landed yet.
  for (const window of ["w1", "w5"]) {
    const early = start(desk, { key: "opencode", agent: "opencode", window });
    assert.equal(early.busy, "You are being woken up right now. Try again in a moment.");
  }
  snap = desk.locks();
  assert.deepEqual(snap.flights.map((f) => f.key).sort(), ["wake-opencode", "zcode"], "no second reservation for the IDE");
  assert.deepEqual(snap.windows.map((w) => w.name).sort(), ["w1", "w3"]);
  assert.deepEqual(snap.agents.map((a) => a.agent).sort(), ["opencode", "zcode"]);

  // The wake lands on its own: no wake receipt in the IDE's record, and the IDE is free again.
  await wake.land({ record: false });
  assert.deepEqual([desk.locks().flights.map((f) => f.key), desk.locks().windows.map((w) => w.name), desk.locks().agents.map((a) => a.agent)], [["zcode"], ["w3"], ["zcode"]]);
  assert.equal(desk.list("record").length, 1, "only the stopped own flight was recorded; the wake was not");
  assert.equal(desk.record("opencode").flight, own.flight.flight, "a wake has its own receipt and is never recorded as the IDE's flight");

  // Now the IDE takes off afresh, with its own pointer and target binding on the same window.
  const joined = start(desk, { key: "opencode", agent: "opencode", ide: "opencode", window: "w1" });
  assert.ok(joined.flight);
  assert.notEqual(joined.flight.flight, wake.flight.flight, "a new flight, not the wake's");
  assert.notEqual(joined.flight.adopted, true);
  const step = await joined.step({ do: "click", control: CTRL, ways: ["own"], seeMs: 6000, waitQuietMs: 5000 });
  assert.equal(step.ok, true);
  assert.equal(desk.calls.at(-1).job.pointer.label, "opencode");
  assert.equal(desk.calls.at(-1).job.window, "w1");
  // A late landing of the wake must not touch the IDE's new flight or its locks.
  await wake.land({ record: false });
  assert.deepEqual([desk.locks().flights.map((f) => f.key).sort(), desk.locks().windows.map((w) => w.name).sort(), desk.locks().agents.map((a) => a.agent).sort()], [["opencode", "zcode"], ["w1", "w3"], ["opencode", "zcode"]]);
  await joined.land({ ok: true, reason: null, detail: "" });
  snap = desk.locks();
  assert.deepEqual([snap.flights.map((f) => f.key), snap.windows.map((w) => w.name), snap.agents.map((a) => a.agent)], [["zcode"], ["w3"], ["zcode"]]);
  const rec = desk.record("opencode");
  assert.deepEqual([rec.agent, rec.steps, rec.ok, rec.attempted, rec.did, rec.cleanup], ["opencode", 1, true, true, true, "not_needed"]);

  // Stop all ends the rest; landing frees every reservation.
  assert.deepEqual(stopFlight(desk.ctx, { all: true, by: "human" }), { stopped: 1 });
  await other.land({ ok: false, reason: "stopped", detail: "It was stopped." });
  snap = desk.locks();
  assert.deepEqual([snap.flights, snap.windows, snap.agents, snap.stops], [[], [], [], []]);
  assert.deepEqual(skywakeFlights(desk.ctx).now, []);
});

test("FS-02B: a drag is dispatched, visible and confirmed separately, and releases before the lock drops", async (t) => {
  const desk = makeDesk(t, { gesture: { effect: true } });
  const air = start(desk, { key: "opencode", agent: "opencode", ide: "opencode", window: "w1" });
  await air.step(flyJob);
  const r = await air.step(dragJob(150));
  assert.deepEqual([r.ok, r.reason, r.did, r.flew, r.dispatched, r.released], [true, null, true, true, true, true]);
  assert.deepEqual([r.attempted, r.stopped, r.cleanup, r.unsure], [true, false, "released", false]);

  // Independent of the answer: one press, real motion, one effect, one release, nothing held.
  assert.deepEqual([desk.state.downs, desk.state.ups, desk.state.held.length, desk.state.effects], [1, 1, 0, 1]);
  assert.ok(desk.state.moves > 0);
  assert.equal(desk.state.kills, 0);
  const release = desk.state.releases[0];
  assert.deepEqual([release.button, release.window, release.stopBy, release.heldLeft], ["left", "w1", null, 0]);
  assert.ok(release.locks.flights.some((f) => f.key === "opencode"), "the flight was still reserved when the button was released");
  assert.ok(release.locks.windows.some((w) => w.name === "w1"), "the window was still locked when the button was released");

  // The lock drops only when the caller lands, after the release.
  assert.equal(desk.locks().flights.length, 1);
  await air.land({ ok: r.ok, reason: r.reason, detail: r.detail });
  assert.deepEqual([desk.locks().flights, desk.locks().windows, desk.locks().stops], [[], [], []]);

  const rec = desk.record("opencode");
  assert.deepEqual([rec.agent, rec.label, rec.colour, rec.window], ["opencode", "opencode", air.flight.colour, "w1"]);
  assert.deepEqual(
    {
      ok: rec.ok,
      reason: rec.reason,
      steps: rec.steps,
      attempted: rec.attempted,
      flew: rec.flew,
      dispatched: rec.dispatched,
      did: rec.did,
      cleanup: rec.cleanup,
      stopped: rec.stopped,
      unsure: rec.unsure,
      stoppedBy: rec.stoppedBy,
    },
    {
      ok: true,
      reason: null,
      steps: 1,
      attempted: true,
      flew: true,
      dispatched: true,
      did: true,
      cleanup: "released",
      stopped: false,
      unsure: undefined,
      stoppedBy: undefined,
    },
  );
  assert.equal(skywakeFlights(desk.ctx).now.length, 0);
});

test("FS-02B: a visible drag with no observed change is dispatched but not confirmed", async (t) => {
  const desk = makeDesk(t, { gesture: { effect: false } });
  const air = start(desk, { key: "opencode", agent: "opencode", window: "w1" });
  await air.step(flyJob);
  const r = await air.step(dragJob(120));
  assert.deepEqual([r.ok, r.reason, r.did, r.flew, r.dispatched, r.released], [true, null, false, true, true, true]);
  assert.deepEqual([r.attempted, r.stopped, r.cleanup, r.unsure], [true, false, "released", false], "a performed gesture with no measured change is an answer, not a fault");
  assert.deepEqual([desk.state.downs, desk.state.ups, desk.state.effects, desk.state.held.length], [1, 1, 0, 0]);
  await air.land({ ok: r.ok, reason: r.reason, detail: r.detail });
  const rec = desk.record("opencode");
  assert.deepEqual(
    [rec.ok, rec.attempted, rec.flew, rec.dispatched, rec.did, rec.cleanup, rec.stopped, rec.steps],
    [true, true, true, true, false, "released", false, 1],
  );
});

test("FS-02B: a hidden pointer sends zero presses and is recorded as neither visible nor dispatched", async (t) => {
  const desk = makeDesk(t, { gesture: { hidden: true } });
  const air = start(desk, { key: "opencode", agent: "opencode", window: "w1" });
  const r = await air.step(dragJob(300));
  assert.equal(r.ok, false);
  assert.match(r.detail, /not visible|No gesture/i);
  assert.deepEqual([desk.state.downs, desk.state.ups, desk.state.held.length, desk.state.releases.length, desk.state.refusals], [0, 0, 0, 0, 1]);
  assert.deepEqual([r.attempted, r.flew, r.dispatched, r.did, r.stopped, r.cleanup, r.released, r.unsure], [true, false, false, false, false, "not_needed", true, false]);
  await air.land({ ok: false, reason: r.reason, detail: r.detail });
  const rec = desk.record("opencode");
  assert.deepEqual(
    [rec.ok, rec.attempted, rec.flew, rec.dispatched, rec.did, rec.cleanup, rec.stopped, rec.steps],
    [false, true, false, false, false, "not_needed", false, 0],
  );
  assert.deepEqual([desk.locks().flights, desk.locks().windows, desk.locks().stops], [[], [], []]);
});

test("FS-02B: Stop during a drag releases only that flight's button, and the lock drops after", async (t) => {
  const desk = makeDesk(t);
  const air = start(desk, { key: "opencode", agent: "opencode", window: "w1" });
  const other = start(desk, { key: "zcode", agent: "zcode", window: "w2" });
  const pending = air.step(dragJob(1200));
  await until(() => desk.state.held.some((h) => h.window === "w1"));
  assert.deepEqual([desk.state.downsByWindow.w1, desk.state.downsByWindow.w2], [1, undefined]);

  const stopped = stopFlight(desk.ctx, { flight: air.flight.flight, by: "human" });
  const r = await pending;
  assert.deepEqual(stopped, { stopped: 1 });
  assert.equal(air.stopped(), true);
  assert.equal(other.stopped(), false, "Stop ends only the flight it names");
  assert.deepEqual([r.ok, r.reason, r.released, r.flew, r.dispatched], [false, "stopped", true, true, true]);
  assert.deepEqual([r.attempted, r.stopped, r.cleanup, r.unsure], [true, true, "released", false]);
  assert.equal(desk.state.held.length, 0, "the button was released before step() returned");
  assert.equal(desk.state.kills, 0, "the helper answered; it was not killed");
  const release = desk.state.releases.at(-1);
  assert.deepEqual([release.button, release.window, release.stopBy, release.heldLeft], ["left", "w1", "human", 0]);
  assert.ok(release.locks.flights.some((f) => f.key === "opencode") && release.locks.flights.some((f) => f.key === "zcode"));
  assert.ok(release.locks.windows.some((w) => w.name === "w1"));
  assert.ok(release.locks.stops.some((s) => s.by === "human"), "the flight and its stop sign were still there at release");

  // The other flight still works, and the stopped one keeps its lock until the caller lands.
  const second = await other.step({ do: "click", control: CTRL, ways: ["own"], seeMs: 6000, waitQuietMs: 5000 });
  assert.equal(second.ok, true);
  assert.equal(desk.state.downs, 1, "only the stopped flight pressed a button");
  await air.land({ ok: false, reason: "stopped", detail: r.detail });
  assert.deepEqual(desk.locks().flights.map((f) => f.key), ["zcode"]);
  assert.deepEqual(desk.locks().windows.map((w) => w.name), ["w2"]);
  assert.deepEqual(desk.locks().stops, []);
  const rec = desk.record("opencode");
  assert.deepEqual(
    [rec.ok, rec.reason, rec.stoppedBy, rec.stopped, rec.attempted, rec.flew, rec.dispatched, rec.did, rec.cleanup, rec.steps],
    [false, "stopped", "human", true, true, true, true, false, "released", 0],
  );

  // Stop between steps: the next gesture never presses at all.
  const late = start(desk, { key: "vsc", agent: "vsc", window: "w3" });
  await late.step({ do: "click", control: CTRL, ways: ["own"], seeMs: 6000, waitQuietMs: 5000 });
  stopFlight(desk.ctx, { all: true, by: "human" });
  const downsBefore = desk.state.downs;
  const refused = await late.step(dragJob(300));
  assert.deepEqual([refused.ok, refused.reason], [false, "stopped"]);
  assert.deepEqual([refused.attempted, refused.dispatched, refused.stopped, refused.cleanup, refused.released, refused.unsure], [false, false, true, "not_needed", true, false]);
  assert.equal(desk.state.downs, downsBefore, "no press after Stop");
  await late.land({ ok: false, reason: "stopped", detail: refused.detail });
  await other.land({ ok: true, reason: null, detail: "" });
  assert.deepEqual([desk.locks().flights, desk.locks().windows, desk.locks().stops], [[], [], []]);
});

test("FS-02B: an AbortSignal cancels through the stop file and waits for the helper's release", async (t) => {
  const desk = makeDesk(t);
  const air = start(desk, { key: "opencode", agent: "opencode", window: "w1" });
  const controller = new AbortController();
  const pending = air.step(dragJob(400), { signal: controller.signal });
  await until(() => desk.state.held.length === 1);
  controller.abort();
  const r = await pending;

  assert.equal(desk.calls.at(-1).signal, null, "the helper was not aborted: run.mjs would kill it with the button down");
  assert.deepEqual(desk.state.stops, ["cancel"], "the stop file was written with by: cancel");
  assert.deepEqual([r.ok, r.reason, r.released, r.flew, r.dispatched], [false, "stopped", true, true, true]);
  assert.deepEqual([r.attempted, r.stopped, r.cleanup, r.unsure], [true, true, "released", false]);
  assert.equal(desk.state.kills, 0);
  assert.deepEqual([desk.state.downs, desk.state.ups, desk.state.held.length], [1, 1, 0]);
  const release = desk.state.releases.at(-1);
  assert.deepEqual([release.stopBy, release.heldLeft], ["cancel", 0]);
  assert.ok(release.locks.flights.length === 1 && release.locks.windows.length === 1 && release.locks.stops.some((s) => s.by === "cancel"), "the release happened while the flight, its window and its stop sign were still there");

  assert.equal(desk.locks().flights.length, 1, "the lock stays until land, after cleanup");
  await air.land({ ok: false, reason: "stopped", detail: r.detail });
  assert.deepEqual([desk.locks().flights, desk.locks().windows, desk.locks().stops], [[], [], []]);
  const rec = desk.record("opencode");
  assert.deepEqual(
    [rec.ok, rec.reason, rec.stoppedBy, rec.stopped, rec.cleanup, rec.attempted, rec.flew, rec.dispatched, rec.did, rec.unsure, rec.steps],
    [false, "stopped", "cancel", true, "released", true, true, true, false, undefined, 0],
  );
});

test("FS-02B: cancel waits for a helper that ignores Stop until it lets go by itself", async (t) => {
  const desk = makeDesk(t, { gesture: { ignoreStop: true } });
  const air = start(desk, { key: "opencode", agent: "opencode", window: "w1" });
  const controller = new AbortController();
  const pending = air.step(dragJob(220), { signal: controller.signal });
  await until(() => desk.state.held.length === 1);
  const at = Date.now();
  controller.abort();
  const r = await pending;
  const waited = Date.now() - at;

  assert.equal(desk.calls.at(-1).signal, null);
  assert.equal(desk.state.kills, 0, "the engine did not kill the helper with the button down");
  assert.deepEqual(desk.state.stops, [], "the helper ignored the stop file");
  assert.ok(waited >= 100, `step() waited for the release (${waited} ms) instead of returning at abort`);
  assert.deepEqual([r.ok, r.reason, r.released, r.flew, r.dispatched, r.did], [false, "stopped", true, true, true, true]);
  assert.deepEqual([r.attempted, r.stopped, r.cleanup, r.unsure], [true, true, "released", false], "the helper finished and released before the cancel was reported");
  assert.equal(desk.state.held.length, 0);
  assert.ok(desk.locks().stops.some((s) => s.by === "cancel"), "the stop file the engine wrote is still there before land");
  assert.equal(desk.locks().flights.length, 1, "the lock is still held until land");
  await air.land({ ok: false, reason: "stopped", detail: r.detail });
  assert.deepEqual([desk.locks().flights, desk.locks().windows, desk.locks().stops], [[], [], []]);
  const rec = desk.record("opencode");
  assert.deepEqual(
    [rec.stoppedBy, rec.stopped, rec.cleanup, rec.did, rec.attempted, rec.flew, rec.dispatched],
    ["cancel", true, "released", true, true, true, true],
  );
});

test("FS-02B: a signal that is already aborted sends no gesture at all", async (t) => {
  const desk = makeDesk(t);
  const air = start(desk, { key: "opencode", agent: "opencode", window: "w1" });
  const controller = new AbortController();
  controller.abort();
  const r = await air.step(dragJob(300), { signal: controller.signal });
  assert.deepEqual([r.ok, r.reason], [false, "stopped"]);
  assert.deepEqual([r.attempted, r.dispatched, r.flew, r.did, r.stopped, r.cleanup, r.released, r.unsure], [false, false, false, false, true, "not_needed", true, false]);
  assert.equal(desk.calls.length, 0, "no job reaches the helper");
  assert.deepEqual([desk.state.downs, desk.state.ups, desk.state.held.length, desk.state.kills], [0, 0, 0, 0]);
  assert.equal(desk.list("record").length, 0);
  await air.land({ ok: false, reason: "stopped", detail: r.detail });
  const rec = desk.record("opencode");
  assert.deepEqual(
    [rec.ok, rec.reason, rec.stopped, rec.attempted, rec.flew, rec.dispatched, rec.did, rec.cleanup, rec.steps],
    [false, "stopped", true, true, null, false, false, "not_needed", 0],
  );
  assert.deepEqual([desk.locks().flights, desk.locks().windows, desk.locks().stops], [[], [], []]);
});

test("FS-02B: a timed-out gesture releases its button and lands as failed, not as a user Stop", async (t) => {
  const desk = makeDesk(t, { gesture: { deadlineMs: 80 } });
  const air = start(desk, { key: "opencode", agent: "opencode", window: "w1" });
  const started = Date.now();
  const r = await air.step(dragJob(5000));
  const elapsed = Date.now() - started;

  const call = desk.calls.at(-1);
  assert.equal(call.job.timeoutMs, 18_500 + 5000, "the whole 5 s gesture fits in the job timeout");
  assert.ok(call.timeoutMs >= call.job.timeoutMs + 2000, "the runner leaves cleanup time after the timeout");
  assert.ok(elapsed >= 70 && elapsed < 2000, `the helper answered at its deadline (${elapsed} ms)`);
  assert.deepEqual([r.ok, r.reason, r.released, r.flew, r.dispatched, r.did], [false, "failed", true, true, true, false]);
  assert.deepEqual([r.attempted, r.stopped, r.cleanup, r.unsure], [true, false, "released", false]);
  assert.match(r.detail, /timed out/i);
  assert.deepEqual([desk.state.downs, desk.state.ups, desk.state.held.length, desk.state.kills], [1, 1, 0, 0]);
  const release = desk.state.releases.at(-1);
  assert.deepEqual([release.stopBy, release.heldLeft], [null, 0]);
  assert.ok(release.locks.flights.length === 1 && release.locks.windows.length === 1, "the release happened before the lock dropped");
  assert.equal(desk.locks().flights.length, 1, "the lock is kept until land");
  assert.equal(desk.list("stop").length, 0, "a timeout is not recorded as somebody pressing Stop");

  await air.land({ ok: false, reason: r.reason, detail: r.detail });
  assert.deepEqual([desk.locks().flights, desk.locks().windows, desk.locks().stops], [[], [], []]);
  const rec = desk.record("opencode");
  assert.deepEqual(
    [rec.ok, rec.reason, rec.stoppedBy, rec.stopped, rec.attempted, rec.flew, rec.dispatched, rec.did, rec.cleanup, rec.unsure, rec.steps],
    [false, "failed", undefined, false, true, true, true, false, "released", undefined, 0],
  );
  assert.match(rec.detail, /timed out/i);
});

test("FS-02B: a helper killed mid-gesture leaves cleanup uncertain and is never retried", async (t) => {
  const desk = makeDesk(t, { gesture: { killAfterMs: 70, ignoreDeadline: true } });
  const air = start(desk, { key: "opencode", agent: "opencode", window: "w1" });
  const r = await air.step(dragJob(400));
  assert.deepEqual([r.ok, r.reason], [false, "failed"]);
  assert.match(r.detail, /didn't answer|killed|ended/i);
  assert.equal(r.unsure, true, "without an answer or a release, cleanup is uncertain");
  assert.deepEqual([r.attempted, r.dispatched, r.flew, r.did, r.stopped, r.cleanup, r.released], [true, null, null, null, false, "uncertain", false]);

  // What really happened: the button is still down, no release came, and the runner killed the helper.
  assert.deepEqual([desk.state.downs, desk.state.ups, desk.state.kills, desk.state.held.length, desk.state.releases.length], [1, 0, 1, 1, 0]);
  assert.equal(desk.calls.length, 1, "release is not tried again");
  assert.equal(desk.locks().flights.length, 1, "the lock is still held until land");
  await air.land({ ok: false, reason: r.reason, detail: r.detail });
  assert.deepEqual([desk.locks().flights, desk.locks().windows, desk.locks().stops], [[], [], []]);
  const rec = desk.record("opencode");
  assert.deepEqual(
    [rec.ok, rec.reason, rec.attempted, rec.flew, rec.dispatched, rec.did, rec.cleanup, rec.unsure, rec.stopped],
    [false, "failed", true, null, null, false, "uncertain", true, false],
  );
  assert.equal(desk.list("record").length, 1);
  assert.equal(desk.list("unclean").length, 1, "landing leaves the uncertain target remembered");
  assert.deepEqual(stopFlight(desk.ctx, { flight: air.flight.flight, by: "human" }), { stopped: 0, freed: 1 }, "a person Stop on that flight opens the window again");
  assert.equal(desk.list("unclean").length, 0);
});

test("FS-02B: an unconfirmed release is reported as not released and never retried", async (t) => {
  const desk = makeDesk(t, { gesture: { releaseOk: false } });
  const air = start(desk, { key: "opencode", agent: "opencode", window: "w1" });
  const r = await air.step(dragJob(120));
  assert.deepEqual([r.ok, r.reason, r.released, r.unsure, r.flew, r.dispatched, r.did], [false, "failed", false, true, true, true, false]);
  assert.deepEqual([r.attempted, r.stopped, r.cleanup], [true, false, "uncertain"]);
  assert.match(r.detail, /could not be released/i);
  assert.deepEqual([desk.state.downs, desk.state.ups, desk.state.held.length, desk.state.releases.length], [1, 1, 1, 1], "the fake leaves the button down, as the uncertain release says");
  assert.equal(desk.calls.length, 1, "release is never retried");
  await air.land({ ok: false, reason: r.reason, detail: r.detail });
  assert.deepEqual([desk.locks().flights, desk.locks().windows, desk.locks().stops], [[], [], []]);
  const rec = desk.record("opencode");
  assert.deepEqual(
    [rec.ok, rec.reason, rec.cleanup, rec.unsure, rec.attempted, rec.flew, rec.dispatched, rec.did, rec.stopped, rec.stoppedBy],
    [false, "failed", "uncertain", true, true, true, true, false, false, undefined],
  );
});

test("FS-02B: a gesture answer without released is not taken as proof that the inputs were let go", async (t) => {
  const desk = makeDesk(t, { gesture: { omitReleased: true } });
  const air = start(desk, { key: "opencode", agent: "opencode", window: "w1" });
  const r = await air.step(dragJob(120));
  assert.deepEqual([r.ok, r.reason, r.did, r.flew, r.dispatched, r.released, r.unsure], [true, null, true, true, true, false, true]);
  assert.deepEqual([r.attempted, r.stopped, r.cleanup], [true, false, "uncertain"], "no released means cleanup is not proven");
  assert.deepEqual([desk.state.downs, desk.state.ups, desk.state.held.length], [1, 1, 0]);
  await air.land({ ok: true, reason: r.reason, detail: r.detail });
  const rec = desk.record("opencode");
  assert.deepEqual(
    [rec.ok, rec.attempted, rec.flew, rec.dispatched, rec.did, rec.cleanup, rec.unsure, rec.stopped],
    [true, true, true, true, true, "uncertain", true, false],
  );
});

test("FS-02B: after an unconfirmed release the flight keeps earlier proof and refuses further gestures", async (t) => {
  const desk = makeDesk(t, { gesture: [{}, { omitReleased: true }, { hidden: true }] });
  const air = start(desk, { key: "opencode", agent: "opencode", window: "w1" });
  const hold = await air.step({ do: "hold", control: CTRL, gesture: { button: "left", from: [0.3, 0.4], durationMs: 80 }, ways: ["own"], seeMs: 6000, waitQuietMs: 5000 });
  assert.deepEqual([hold.ok, hold.attempted, hold.dispatched, hold.flew, hold.did, hold.stopped, hold.cleanup, hold.released], [true, true, true, true, true, false, "released", true]);
  const drag = await air.step(dragJob(80));
  assert.deepEqual([drag.ok, drag.did, drag.flew, drag.dispatched, drag.released, drag.cleanup, drag.unsure], [true, true, true, true, false, "uncertain", true]);
  // Missing proof after a possible press: the next gesture is refused without reaching the helper.
  const blocked = await air.step(dragJob(80));
  assert.deepEqual([blocked.ok, blocked.reason], [false, "failed"]);
  assert.match(blocked.detail, /not sending input|may still hold/i);
  assert.deepEqual([blocked.attempted, blocked.dispatched, blocked.flew, blocked.did, blocked.stopped, blocked.cleanup, blocked.released, blocked.unsure], [false, false, false, false, false, "uncertain", false, true]);
  assert.equal(desk.list("unclean").length, 1, "the uncertain target is remembered before the flight lands");
  // The flight sent two presses and released both. No third press and no third helper job happened.
  assert.deepEqual([desk.state.downs, desk.state.ups, desk.state.held.length, desk.state.effects, desk.state.refusals], [2, 2, 0, 2, 0]);
  assert.equal(desk.calls.length, 2, "the blocked gesture never reached the helper");
  assert.equal(desk.locks().flights.length, 1, "one take-off and one reservation for the flight");
  await air.land({ ok: false, reason: blocked.reason, detail: blocked.detail });
  assert.deepEqual([desk.locks().flights, desk.locks().windows, desk.locks().stops], [[], [], []]);
  const rec = desk.record("opencode");
  // Visible, dispatched and did come from the earlier steps; the second gesture never
  // confirmed its release, so the flight's cleanup is uncertain and nothing is retried.
  assert.deepEqual(
    [rec.ok, rec.reason, rec.attempted, rec.flew, rec.dispatched, rec.did, rec.stopped, rec.cleanup, rec.unsure, rec.steps],
    [false, "failed", true, true, true, true, false, "uncertain", true, 2],
  );
});

test("FS-02B: an uncertain release stays with its target across land, restart and other agents; other windows stay free; Stop recovers", async (t) => {
  const first = makeDesk(t, { gesture: { releaseOk: false } });
  const air = start(first, { key: "opencode", agent: "opencode", window: "w1" });
  const r = await air.step(dragJob(80));
  assert.deepEqual([r.cleanup, r.released, r.unsure], ["uncertain", false, true]);
  assert.equal(first.list("unclean").length, 1, "uncertainty is written for the target at once, before landing");
  assert.deepEqual([first.list("unclean")[0].window, first.list("unclean")[0].flight, first.list("unclean")[0].agent], ["w1", air.flight.flight, "opencode"]);
  await air.land({ ok: false, reason: r.reason, detail: r.detail });
  // Landing frees the flight, its window and its agent reservation, but never the target's uncertainty.
  assert.deepEqual([first.locks().flights, first.locks().windows, first.locks().agents, first.locks().stops], [[], [], [], []]);
  assert.equal(first.list("unclean").length, 1, "uncertainty survives landing");
  // No TTL: an old timestamp does not clear it either.
  const markerFile = first.uncleanFile("w1");
  const marker = JSON.parse(readFileSync(markerFile, "utf8"));
  writeFileSync(markerFile, JSON.stringify({ ...marker, at: "2020-01-01T00:00:00.000Z" }));

  // A new process (fresh helper and state) sees the same files on disk.
  const second = makeDesk(t, { repoRoot: first.ctx.repoRoot, gesture: { effect: true } });
  const other = start(second, { key: "zcode", agent: "zcode", window: "w1" });
  assert.ok(other.flight, "after land the window is not locked; input is what is blocked");
  const fly = await other.step(flyJob);
  assert.equal(fly.ok, true, "moving the pointer is not input");
  const click = await other.step({ do: "click", control: CTRL, ways: ["own"], seeMs: 6000, waitQuietMs: 5000 });
  assert.equal(click.ok, false);
  assert.match(click.detail, /not sending input|may still hold/i);
  assert.match(click.detail, /delegator skywake stop/, "the refusal names a way out the user really has");
  assert.deepEqual([click.cleanup, click.released, click.unsure], ["uncertain", false, true]);
  assert.equal(second.calls.length, 1, "only the fly reached the helper; no input was sent");
  assert.equal(second.state.downs, 0);
  await other.land({ ok: false, reason: click.reason, detail: click.detail });

  // A separate target is unaffected, and rebinding onto the stuck target is blocked too.
  const clean = start(second, { key: "vsc", agent: "vsc", window: "w2" });
  const cleanClick = await clean.step({ do: "click", control: CTRL, ways: ["own"], seeMs: 6000, waitQuietMs: 5000 });
  assert.equal(cleanClick.ok, true, "a separate target is unaffected");
  assert.equal(clean.move({ window: "w1", program: "fixture", title: "Test w1" }, "vsc → fixture", "rebind"), true);
  const callsBefore = second.calls.length;
  const rebound = await clean.step({ do: "click", control: CTRL, ways: ["own"], seeMs: 6000, waitQuietMs: 5000 });
  assert.equal(rebound.ok, false, "a flight moved onto the stuck target cannot send input there");
  assert.equal(second.calls.length, callsBefore, "no input reached the helper on the rebound target");
  await clean.land({ ok: false, reason: rebound.reason, detail: rebound.detail });
  assert.equal(second.list("unclean").length, 1, "moving and landing elsewhere never clear the stuck target");

  // Wake is blocked on that target as well: no typing or pressing there while uncertain.
  const wake = start(second, { key: "wake-opencode", agent: "opencode", waking: true, window: "w1" });
  assert.ok(wake.flight);
  const callsReady = second.calls.length;
  const typed = await wake.step({ do: "type", text: "hello", control: CTRL, ways: ["own"], seeMs: 6000, waitQuietMs: 5000 });
  assert.equal(typed.ok, false);
  assert.match(typed.detail, /not sending input|may still hold/i);
  assert.equal(second.calls.length, callsReady, "the wake sent nothing into the blocked target");
  await wake.land({ record: false });
  assert.equal(second.list("unclean").length, 1);

  // Only a person confirms the release: a non-human stop leaves the marker; Stop all clears it.
  assert.deepEqual(stopFlight(second.ctx, { all: true, by: "cancel" }), { stopped: 0 });
  assert.equal(second.list("unclean").length, 1, "a cancel or timeout never clears uncertainty");
  assert.deepEqual(stopFlight(second.ctx, { all: true, by: "human" }), { stopped: 0, freed: 1 });
  assert.equal(second.list("unclean").length, 0, "human Stop all confirms the release and opens the window again");

  // A fresh flight on the target works again after recovery.
  const after = start(second, { key: "zcode", agent: "zcode", window: "w1" });
  assert.ok(after.flight);
  const ok = await after.step({ do: "click", control: CTRL, ways: ["own"], seeMs: 6000, waitQuietMs: 5000 });
  assert.equal(ok.ok, true, "input works again after a human Stop");
  await after.land({ ok: true, reason: null, detail: "" });
  assert.deepEqual([first.list("unclean").length, first.locks().flights.length, first.locks().agents.length], [0, 0, 0]);
});

test("FS-02B: simultaneous take-offs leave one reservation for the IDE and one for the window", async (t) => {
  const desk = makeDesk(t);
  const [a, b] = await Promise.all([
    Promise.resolve().then(() => start(desk, { key: "opencode", agent: "opencode", window: "w1" })),
    Promise.resolve().then(() => start(desk, { key: "wake-opencode", agent: "opencode", waking: true, window: "w2" })),
  ]);
  const flying = [a, b].filter((x) => x.flight);
  const busy = [a, b].filter((x) => x.busy);
  assert.equal(flying.length, 1, "one atomic reservation for the IDE");
  assert.equal(busy.length, 1);
  assert.equal(busy[0].busy, flying[0] === a ? "It is flying already." : "You are being woken up right now. Try again in a moment.");
  let snap = desk.locks();
  assert.deepEqual([snap.flights.length, snap.windows.length, snap.agents.length], [1, 1, 1], "no orphan reservation file");
  assert.equal(desk.list("record").length, 0);
  await flying[0].land({ ok: false, reason: "failed", detail: "test" });
  snap = desk.locks();
  assert.deepEqual([snap.flights, snap.windows, snap.agents, snap.stops], [[], [], [], []]);

  // Two IDEs racing for one window: one takes it, the other leaves no reservation behind.
  const [c, d] = await Promise.all([
    Promise.resolve().then(() => start(desk, { key: "zcode", agent: "zcode", window: "w3" })),
    Promise.resolve().then(() => start(desk, { key: "vsc", agent: "vsc", window: "w3" })),
  ]);
  const took = [c, d].filter((x) => x.flight);
  const refused = [c, d].filter((x) => x.busy);
  assert.equal(took.length, 1);
  assert.equal(refused.length, 1);
  assert.equal(refused[0].busy, "Another flight is in that window.");
  snap = desk.locks();
  assert.deepEqual([snap.flights.length, snap.windows.length, snap.agents.length], [1, 1, 1], "the refused take-off left no agent or window lock");
  await took[0].land({ ok: true });
  assert.deepEqual([desk.locks().flights, desk.locks().windows, desk.locks().agents], [[], [], []]);
});
