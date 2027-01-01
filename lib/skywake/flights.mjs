/**
 * Who flies where: small files that the page, the tools and the command line
 * read and write at the same time.
 *
 * Under `.delegator/supervision/skywake/`:
 *   agents/<who>.json     one reservation for each IDE, across wake-<name> and <name>
 *   flights/<who>.json    a flight that is in the air now, one for each key
 *   windows/<key>.json    whose window it is, so two never work in the same one
 *   stop/<flight>         somebody pressed Stop
 *   unclean/<window>.json a gesture on that target may still hold its buttons: no input
 *                         goes there (any IDE, any flight, also wake) until a person
 *                         confirms the release by pressing Stop, or a new target is bound
 *   record/<who>.json     the last flights: who, where, why, result. Never a typed text
 *   line/<who>.json       a wake line of ours that is still in that chat box
 */

import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { createOnce, fileKey, listJson, readJson, stateDir, writeJson } from "../store.mjs";
import { snippet } from "../words.mjs";

/** A flight without a sign for this long belongs to a program that hangs or is gone. */
const SILENT_MS = 90_000;
const KEEP = 50;

/**
 * Everything that can come back, in plain words. `help` is what the user can do,
 * `counts` whether a wake that ends like this was a failed try.
 */
export const REASONS = Object.freeze({
  window_closed: { say: "Its window isn't open", help: "Open its window.", counts: true },
  screen_locked: { say: "The screen is locked", help: "Unlock the screen. It goes on by itself then.", counts: false },
  not_allowed: { say: "This computer doesn't let SkyWake do that", help: "Run “delegator skywake status”: it names the switch or the program that is missing.", counts: true },
  user_active: { say: "You are working in that window", help: "Nothing. It waits until you pause there.", counts: false },
  changed: { say: "The window changed in the middle of it", help: "Nothing. It looks again and tries again.", counts: true },
  no_way: { say: "This program takes no presses from outside", help: "Write one word in its chat yourself.", counts: true },
  not_in_front: { say: "The system kept its window in the background", help: "Click its window once.", counts: true },
  no_chat_box: { say: "Its chat box wasn't found", help: "Open its chat, so the box to write in can be seen.", counts: true },
  draft_waiting: { say: "Your half-written text is in its chat box", help: "Send that text or clear the box.", counts: false },
  not_sent: { say: "The line stayed in its chat box", help: "Look at its chat: it may be busy or ask you something.", counts: true },
  busy: { say: "It is busy right now", help: "Nothing. It tries again soon.", counts: false },
  asks: { say: "It waits for your click", help: "Answer its question: in its window, or on its card in the chat.", counts: false },
  out: { say: "It has reached its limit", help: "Nothing. It is left in peace until then.", counts: false },
  denied: { say: "You said no", help: "Write to the IDE if you changed your mind.", counts: false },
  forbidden: { say: "SkyWake never does that", help: "Do that step yourself.", counts: false },
  stopped: { say: "It was stopped", help: "Nothing.", counts: false },
  failed: { say: "Something went wrong", help: "Run “delegator skywake status”.", counts: true },
});

export const PC = hostname();
const clean = (v) => String(v ?? "").trim().toLowerCase();
const at = (ctx, ...rest) => join(stateDir(ctx), "supervision", "skywake", ...rest);
const agentFile = (ctx, agent) => at(ctx, "agents", `${fileKey(clean(agent))}.json`);
const flightFile = (ctx, key) => at(ctx, "flights", `${fileKey(key)}.json`);
const windowFile = (ctx, window) => at(ctx, "windows", `${fileKey(window)}.json`);
const uncleanFile = (ctx, window) => at(ctx, "unclean", `${fileKey(window)}.json`);
export const stopFile = (ctx, flight) => at(ctx, "stop", fileKey(flight));
export const lookFile = (ctx, agent) => at(ctx, "looks", `${fileKey(clean(agent))}.json`);
export const lineFile = (ctx, agent) => at(ctx, "line", `${fileKey(clean(agent))}.json`);
const recordFile = (ctx, agent) => at(ctx, "record", `${fileKey(clean(agent))}.json`);

function runs(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}
const isOpen = (f, now) => now - Date.parse(f?.seenAt) < SILENT_MS && (f.pc !== PC || runs(f.pid));

/** The flights in the air. */
export const openFlights = (ctx, now = Date.now()) => listJson(at(ctx, "flights")).filter((f) => isOpen(f, now));

/**
 * A target where a gesture may still hold its buttons. Nothing here is cleared by
 * time: the record stays across landings, agents and restarts until a person
 * confirms the release (Stop) or the target is replaced by a fresh binding.
 */
export const uncleanAt = (ctx, window) => {
  const marker = readJson(uncleanFile(ctx, window));
  return marker && marker.window === window ? marker : null;
};

/** Remember, for that exact target, that a gesture may not have let go of its inputs. */
export function markUnclean(ctx, { window, flight, agent, program = null, title = null, why = null }) {
  if (!window) return false;
  return createOnce(uncleanFile(ctx, window), {
    window,
    flight,
    agent: clean(agent),
    program,
    title: snippet(title ?? "", 120),
    why: snippet(why ?? "", 200),
    at: new Date().toISOString(),
  });
}

/**
 * Take off. `key` is the IDE's name, or "wake-<name>" when the Delegator wakes it.
 *
 * One atomic reservation for each IDE (agents/<who>.json), across wake and its own
 * flights and across processes, and one for each window (takeWindow). Wake and own
 * control are never shared: while one is in the air the other gets null (busy), also
 * in the same window, and after it lands the next take-off binds the target and the
 * pointer afresh. A wake is never adopted by the IDE's own flight.
 * @returns the flight, or null when this one is in the air already
 */
export function beginFlight(ctx, { key, agent, ...what }) {
  const now = new Date().toISOString();
  const who = clean(agent);
  const flight = { flight: randomBytes(5).toString("hex"), key, agent: who, attempted: true, ...what, steps: 0, startedAt: now, seenAt: now, pid: process.pid, pc: PC };
  for (let round = 0; round < 2; round++) {
    if (!createOnce(flightFile(ctx, key), flight)) {
      const other = readJson(flightFile(ctx, key));
      if (other && isOpen(other, Date.now())) return null;
      rmSync(flightFile(ctx, key), { force: true });
      continue;
    }
    // The IDE's reservation is one atomic file, so wake-<name> and <name> cannot both win.
    if (createOnce(agentFile(ctx, who), { flight: flight.flight, key, agent: who, at: now })) return flight;
    const holder = readJson(agentFile(ctx, who));
    if (holder?.flight && openFlights(ctx).some((f) => f.flight === holder.flight)) {
      rmSync(flightFile(ctx, key), { force: true });
      return null;
    }
    // A dead program or a finished flight left its reservation: it holds nobody up.
    rmSync(agentFile(ctx, who), { force: true });
    rmSync(flightFile(ctx, key), { force: true });
  }
  return null;
}

/** A sign of life, and what changed. */
export function noteFlight(ctx, flight, what = {}) {
  Object.assign(flight, what, { seenAt: new Date().toISOString() });
  writeJson(flightFile(ctx, flight.key), flight);
}

/** One flight for each window. `true` when it is this flight's now. */
export function takeWindow(ctx, flight, window) {
  const file = windowFile(ctx, window);
  for (let round = 0; round < 2; round++) {
    if (createOnce(file, { flight: flight.flight })) return true;
    const held = readJson(file)?.flight;
    if (held === flight.flight) return true;
    if (held && openFlights(ctx).some((f) => f.flight === held)) return false;
    rmSync(file, { force: true });
  }
  return false;
}
export function leaveWindow(ctx, flight, window) {
  if (window && readJson(windowFile(ctx, window))?.flight === flight.flight) rmSync(windowFile(ctx, window), { force: true });
}

export const isStopped = (ctx, flight) => existsSync(stopFile(ctx, flight.flight));
const stoppedBy = (ctx, flight) => readJson(stopFile(ctx, flight.flight))?.by ?? null;

/**
 * The Stop button. The flight ends itself as soon as it sees the file.
 *
 * Recovery from uncertain cleanup: when a person presses Stop (by "human"), the
 * uncertainty on those targets ends. Stop all clears every blocked target; Stop on
 * one flight clears the targets that flight left uncertain, also after it landed.
 * No automatic retry, timer or TTL ever clears an uncertain target by itself.
 * `delegator skywake stop` in the user's own terminal reaches this with all: true
 * and by: "human", even when nobody is flying.
 *
 * @returns {{ stopped: number, freed?: number }} how many flights were stopped and,
 *   when it is more than 0, how many blocked windows a person opened again
 */
export function stopFlight(ctx, { flight = null, all = false, by = "human" } = {}) {
  const wanted = openFlights(ctx).filter((f) => all || (flight && f.flight === flight));
  for (const f of wanted) createOnce(stopFile(ctx, f.flight), { by: clean(by), at: new Date().toISOString() });
  let freed = 0;
  if (clean(by) === "human") {
    for (const marker of listJson(at(ctx, "unclean"))) {
      if (marker?.window && (all || (flight && marker.flight === flight) || wanted.some((f) => f.flight === marker.flight))) {
        rmSync(uncleanFile(ctx, marker.window), { force: true });
        freed += 1;
      }
    }
  }
  return { stopped: wanted.length, ...(freed ? { freed } : {}) };
}

/**
 * Landed. The IDE's own flights go into the record, a wake has its own receipt.
 *
 * The record keeps apart what was tried, what was seen and what was measured:
 * `attempted`, `dispatched` (a press went out), `flew` (the pointer was drawn),
 * `did` (a change was actually observed), `stopped`, and `cleanup`:
 *   not_needed  no gesture held anything (or nothing was pressed)
 *   released    every gesture that pressed confirmed its release
 *   uncertain   a press may have happened and its release is not proven; the target
 *               stays blocked (unclean/<window>.json) across landings and restarts
 * Each may be null when it was never observed. Landing frees the IDE's reservation,
 * its window and its stop sign; it never clears an uncertain target.
 */
export function endFlight(ctx, flight, { ok, reason = null, detail = "", record = true }) {
  const by = stoppedBy(ctx, flight);
  if (readJson(flightFile(ctx, flight.key))?.flight === flight.flight) rmSync(flightFile(ctx, flight.key), { force: true });
  leaveWindow(ctx, flight, flight.window);
  rmSync(stopFile(ctx, flight.flight), { force: true });
  if (readJson(agentFile(ctx, flight.agent))?.flight === flight.flight) rmSync(agentFile(ctx, flight.agent), { force: true });
  if (!record) return;
  const before = readJson(recordFile(ctx, flight.agent))?.flights ?? [];
  const { agent, label = null, colour = null, window: target = null, program, title, why, steps, startedAt, system } = flight;
  const tri = (v) => (v === true ? true : v === false ? false : null);
  const stopped = Boolean(by) || reason === "stopped";
  const cleanup = flight.cleanup === "released" || flight.cleanup === "uncertain" ? flight.cleanup : "not_needed";
  const entry = {
    flight: flight.flight,
    agent,
    label,
    colour,
    window: target,
    program,
    title: snippet(title, 120),
    why: snippet(why, 200),
    steps,
    ok,
    reason,
    detail: snippet(detail, 200),
    attempted: flight.attempted === true,
    dispatched: tri(flight.dispatched),
    flew: tri(flight.flew),
    did: flight.did === true,
    stopped,
    cleanup,
    ...(flight.unsure === true || cleanup === "uncertain" ? { unsure: true } : {}),
    ...(by ? { stoppedBy: by } : {}),
    startedAt,
    at: new Date().toISOString(),
    pc: PC,
    system,
  };
  writeJson(recordFile(ctx, flight.agent), { agent: flight.agent, flights: [...before, entry].slice(-KEEP) });
}

/** What the page shows: who is in the air, and the last flight of each IDE. */
export function skywakeFlights(ctx) {
  const now = openFlights(ctx).map(({ flight, agent, label, colour, program, title, why, steps, startedAt, pc, system }) => ({ flight, agent, label, colour, program, title, why, steps, startedAt, pc, system }));
  const last = {};
  for (const { agent, flights } of listJson(at(ctx, "record"))) {
    const f = flights?.at(-1);
    if (agent && f) last[agent] = { ...f, reasonSay: f.reason ? (REASONS[f.reason]?.say ?? null) : null };
  }
  return { now, last };
}
