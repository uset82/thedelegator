/**
 * Who flies where: small files that the page, the tools and the command line
 * read and write at the same time.
 *
 * Under `.delegator/supervision/skywake/`:
 *   flights/<who>.json   a flight that is in the air now, one for each IDE
 *   windows/<key>.json   whose window it is, so two never work in the same one
 *   stop/<flight>        somebody pressed Stop
 *   record/<who>.json    the last flights: who, where, why, result. Never a typed text
 *   line/<who>.json      a wake line of ours that is still in that chat box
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
const flightFile = (ctx, key) => at(ctx, "flights", `${fileKey(key)}.json`);
const windowFile = (ctx, window) => at(ctx, "windows", `${fileKey(window)}.json`);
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
 * Take off. `key` is the IDE's name, or "wake-<name>" when the Delegator wakes it.
 * @returns the flight, or null when this one is in the air already
 */
export function beginFlight(ctx, { key, agent, ...what }) {
  const now = new Date().toISOString();
  const flight = { flight: randomBytes(5).toString("hex"), key, agent: clean(agent), ...what, steps: 0, startedAt: now, seenAt: now, pid: process.pid, pc: PC };
  for (let round = 0; round < 2; round++) {
    if (createOnce(flightFile(ctx, key), flight)) return flight;
    const other = readJson(flightFile(ctx, key));
    if (other && isOpen(other, Date.now())) return null;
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

/** The Stop button. The flight ends itself as soon as it sees the file. */
export function stopFlight(ctx, { flight = null, all = false, by = "human" } = {}) {
  const wanted = openFlights(ctx).filter((f) => all || (flight && f.flight === flight));
  for (const f of wanted) createOnce(stopFile(ctx, f.flight), { by: clean(by), at: new Date().toISOString() });
  return { stopped: wanted.length };
}

/** Landed. The IDE's own flights go into the record, a wake has its own receipt. */
export function endFlight(ctx, flight, { ok, reason = null, detail = "", record = true }) {
  const by = stoppedBy(ctx, flight);
  if (readJson(flightFile(ctx, flight.key))?.flight === flight.flight) rmSync(flightFile(ctx, flight.key), { force: true });
  leaveWindow(ctx, flight, flight.window);
  rmSync(stopFile(ctx, flight.flight), { force: true });
  if (!record) return;
  const before = readJson(recordFile(ctx, flight.agent))?.flights ?? [];
  const { program, title, why, steps, startedAt, system } = flight;
  const entry = { flight: flight.flight, program, title: snippet(title, 120), why: snippet(why, 200), steps, ok, reason, detail: snippet(detail, 200), ...(by ? { stoppedBy: by } : {}), startedAt, at: new Date().toISOString(), pc: PC, system };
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
