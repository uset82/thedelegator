/**
 * SkyWake's engine: the hands of this system, flights, and waking an IDE.
 * docs/skywake.md is the agreement between this file and the three systems.
 *
 * A wake is one safe line in the IDE's own chat box. It counts as sent only when
 * the line was seen in the box and has left it again. Without a chat box that
 * was recognised, or with half-written text of the user in it, nothing is typed.
 */

import { createHash } from "node:crypto";
import { basename } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { containsSecret } from "../board.mjs";
import { presenceOf } from "../presence.mjs";
import { readJson, writeJson } from "../store.mjs";
import { displayName } from "../team.mjs";
import { chatsOf } from "./chats.mjs";
import { PC, REASONS, beginFlight, endFlight, isStopped, leaveWindow, lineFile, markUnclean, noteFlight, openFlights, stopFile, stopFlight, takeWindow, uncleanAt } from "./flights.mjs";
import { openIde } from "./open.mjs";
import { pointerFor } from "./pointer.mjs";
import { START_MS, openHelper } from "./run.mjs";
import { askingIn, outOf } from "./says.mjs";
import { showChat } from "./show.mjs";
import { draftIn, findChatBox, headProject, isElsewhere, isInside, isUnread, pausedQueue, questionIn, targetFor, windowOf } from "./targets.mjs";

export { REASONS, skywakeFlights, stopFlight } from "./flights.mjs";

export const SYSTEM = { win32: "windows", darwin: "mac" }[process.platform] ?? "linux";
const SYSTEM_LABEL = { windows: "Windows", mac: "Mac", linux: "Linux" }[SYSTEM];
const WAYS = Object.freeze(["direct", "own", "front"]);
const HOW = Object.freeze({ direct: "directly", own: "with keys for that window only", front: "with its window in front for a moment" });
/** The front belongs to everybody, so only one wake at a time may take it. */
const THE_FRONT = "the-front";

// ── the hands of this system ─────────────────────────────────────────────────

let folder = null;
const loadHands = () => (folder ??= import(`./${SYSTEM}/index.mjs`).catch((err) => ({ broken: err })));

/**
 * A test never reaches a real window, whatever it calls. The test runner marks
 * the programs it starts; one that can't see that mark gets SKYWAKE_LIVE=0.
 * Only SKYWAKE_LIVE=1 lets a test fly.
 */
const onTheGround = ({ SKYWAKE_LIVE: live, NODE_TEST_CONTEXT: test } = process.env) => live === "0" || (Boolean(test) && live !== "1");

const cantFly = (id, say, fix) => ({ ready: false, missing: [{ id, say, fix }] });
const notBuilt = (err) =>
  err?.code === "ERR_MODULE_NOT_FOUND"
    ? cantFly("not_built", `SkyWake has no hands for ${SYSTEM_LABEL} in this copy yet.`, "Update TheDelegator.")
    : cantFly("broken", `SkyWake's part for ${SYSTEM_LABEL} can't be read: ${err?.message ?? err}`, "Update TheDelegator.");
const statusOf = (s) => ({ version: "2.0", system: SYSTEM, systemLabel: SYSTEM_LABEL, pc: PC, display: s.display ?? "unknown", ready: s.ready === true, ways: s.ways ?? [], missing: s.missing ?? [] });
const LOOKING = statusOf(cantFly("looking", "SkyWake is looking at this PC.", "Wait a moment."));

async function readStatus() {
  if (onTheGround()) return statusOf(cantFly("test", "This is a test, so SkyWake stays on the ground.", "SKYWAKE_LIVE=1 lets it fly."));
  const hands = await loadHands();
  try {
    // As patient as a flight: on a full PC the helper needs that long to start.
    return statusOf(hands.broken ? notBuilt(hands.broken) : await hands.status({ timeoutMs: START_MS }));
  } catch (err) {
    return statusOf(notBuilt(err));
  }
}

let known = null;
let asking = null;
/**
 * Can this PC fly now? Asking costs a second or two, so the answer is kept for
 * a while. With `wait: false` you get what is known at once, and it is asked
 * again behind your back. A page must never stand still for this.
 */
export async function skywakeStatus({ fresh = false, wait: patient = true } = {}) {
  if (!fresh && known && Date.now() - known.at < (known.status.ready ? 5 * 60_000 : 30_000)) return known.status;
  asking ??= readStatus().then(
    (status) => ((known = { at: Date.now(), status }), (asking = null), status),
  );
  return patient ? asking : (known?.status ?? LOOKING);
}

/** What a flight may use now. A pretend helper of a test can do everything, unless its `status` says otherwise. */
export const ableNow = async (ctx) => (ctx.helper ? { ready: true, display: "pretend", ways: [...WAYS], missing: [], ...ctx.helper.status } : skywakeStatus());
/** The ways in the order that this system measured: what disturbs the user least comes first. */
export const waysOf = (able, { front = false } = {}) => able.ways.filter((w) => WAYS.includes(w) && (front || w !== "front"));

/** Starts the helper. Null when this system has none, and in a test. */
export async function openHands(ctx) {
  if (ctx.helper) return ctx.helper;
  if (onTheGround()) return null;
  const hands = await loadHands();
  return hands.broken ? null : openHelper(hands.helper());
}

/** A long chat has thousands of rows, and on a full PC reading them takes its time. */
const READ_MS = 20_000;

/** One job. A reason that isn't in the agreement is no reason. */
export async function ask(hands, job, { timeoutMs = job.mode === "look" ? READ_MS : 12_000, signal = null } = {}) {
  const r = await hands.ask(job, { timeoutMs, signal });
  return r?.ok === true ? r : { ...r, ok: false, reason: Object.hasOwn(REASONS, r?.reason ?? "") ? r.reason : "failed", detail: r?.detail || "The hands gave no answer." };
}

// ── a flight ─────────────────────────────────────────────────────────────────

/**
 * Takes off with these hands, in one window.
 * @returns {{ busy: string } | { flight, step(job, opts), move(win, label), stopped(), land(result) }}
 */
export function takeOff(ctx, hands, { key, agent, ide = null, label, waking = false, win, why }) {
  let pointer = pointerFor({ ide, agent, label, waking });
  let at = null;
  const place = (w) => ({ window: w.window, program: w.program, title: w.title });
  const flight = beginFlight(ctx, { key, agent, label, colour: pointer.fill, ...place(win), why, system: SYSTEM });
  if (!flight) {
    // One reservation per IDE across wake-<agent> and <agent>: wake and own control are
    // never shared, also in the same window. An IDE whose wake is still in the air is
    // told it is being woken, not that it is flying already; after the wake lands it
    // takes off afresh (new authorization, target binding and visible pointer).
    const mine = openFlights(ctx).filter((f) => f.agent === cleanAgent(agent));
    const own = mine.some((f) => !isWakeKey(f.key));
    if (waking) return { busy: own ? "It is flying already." : "It is being woken already." };
    return { busy: own || !mine.length ? "You are flying already, from another program of yours." : "You are being woken up right now. Try again in a moment." };
  }
  if (!takeWindow(ctx, flight, win.window)) {
    endFlight(ctx, flight, { record: false });
    return { busy: "Another flight is in that window." };
  }
  const stopped = () => isStopped(ctx, flight);
  return {
    flight,
    stopped,
    /**
     * One step. Stop counts at once, and only what was measured counts as done.
     *
     * A gesture is different: while its buttons are held the helper must not be
     * killed, so a cancel is sent through the flight's stop file and its answer is
     * awaited (the runner keeps GESTURE_CLEANUP_MS of grace) before returning.
     * The caller lands only after that, so the window stays locked until cleanup.
     * A gesture's answer says, separately, attempted, dispatched, flew, did (the
     * observed effect), stopped and cleanup (not_needed, released or uncertain).
     */
    async step(job, { signal = null } = {}) {
      const gesture = GESTURES.has(job.do);
      if (stopped()) {
        return {
          ok: false,
          reason: "stopped",
          detail: "It was stopped.",
          ...(gesture ? { attempted: false, dispatched: false, flew: false, did: false, stopped: true, cleanup: "not_needed", released: true, unsure: false } : {}),
        };
      }
      // An uncertain release blocks all input on that exact target: across flights, agents,
      // wake and restarts (unclean/<window>.json). Other windows are not affected. Only a
      // person confirming release (Stop) or binding a fresh target lifts it; never a timer.
      if (job.do !== "fly" && (uncleanAt(ctx, flight.window) || flight.cleanup === "uncertain")) {
        return {
          ok: false,
          reason: "failed",
          detail: "SkyWake is not sending input to this window: an earlier gesture may still hold its buttons. Look at that window. If nothing is held down there, type `delegator skywake stop` in a terminal of your own, or close the window.",
          ...(gesture
            ? { attempted: false, dispatched: false, flew: false, did: false, stopped: false, cleanup: "uncertain", released: false, unsure: true }
            : { cleanup: "uncertain", released: false, unsure: true }),
        };
      }
      if (gesture) {
        flight.gesture = true;
        if (signal?.aborted) {
          // Never sent: nothing was pressed, so there is nothing to let go.
          if (flight.dispatched !== true) flight.dispatched = false;
          noteFlight(ctx, flight);
          return {
            ok: false,
            reason: "stopped",
            detail: "It was stopped.",
            attempted: false,
            dispatched: false,
            flew: false,
            did: false,
            stopped: true,
            cleanup: "not_needed",
            released: true,
            unsure: false,
          };
        }
      }
      noteFlight(ctx, flight);
      const timeoutMs = 10_000 + (job.waitQuietMs ?? 0) + Math.max(0, (job.seeMs ?? 0) - SEE_MS) + lettersMs(job) + gestureMs(job);
      const control = job.control ? { id: job.control.id, role: job.control.role, name: job.control.name, hint: job.control.hint ?? "", place: job.control.place } : null;
      const full = { quietMs: 2000, waitQuietMs: 0, seeMs: SEE_MS, ...job, mode: "step", window: flight.window, control, from: at, pointer, stop: stopFile(ctx, flight.flight), timeoutMs };
      let r;
      if (gesture) {
        // run.mjs kills a helper whose AbortSignal fires; with a button held that would
        // lose the release. Cancel through the stop file and wait for the helper to answer.
        const cancel = () => stopFlight(ctx, { flight: flight.flight, by: "cancel" });
        signal?.addEventListener?.("abort", cancel, { once: true });
        try {
          r = await ask(hands, full, { timeoutMs: timeoutMs + GESTURE_CLEANUP_MS, signal: null });
        } finally {
          signal?.removeEventListener?.("abort", cancel);
        }
      } else {
        r = await ask(hands, full, { timeoutMs, signal });
      }
      if (Array.isArray(r.at)) at = r.at;
      if (r.flew === true) flight.flew = true;
      else if (r.flew === false && flight.flew !== true) flight.flew = false;
      // What the helper saw change is kept apart from ok: a gesture can run and change nothing.
      // A flight's own `did` only says the pointer was drawn, never that the program changed.
      const measured = r.did === true && job.do !== "fly";
      if (measured) flight.did = true;
      let sent = null;
      if (typeof r.dispatched === "boolean") sent = r.dispatched;
      else if (typeof r.pressed === "boolean") sent = r.pressed;
      else if (gesture && typeof r.sent === "boolean") sent = r.sent;
      else if (gesture && r.ok === true) sent = true;
      // A step that sent nothing does not erase an earlier dispatch of the same flight.
      if (sent === true) flight.dispatched = true;
      else if (sent === false && flight.dispatched !== true) flight.dispatched = false;
      if (measured && flight.dispatched === undefined) flight.dispatched = true;
      const zeroSent = r.dispatched === false || r.pressed === false || r.sent === false;
      let cleanup;
      if (gesture) {
        // Reported zero presses means nothing was ever held; otherwise only released:true
        // proves cleanup. Across a flight: any failed or unconfirmed release is uncertain;
        // released is kept only when every gesture that pressed confirmed its release.
        const clean = r.released === true || (r.released === undefined && zeroSent);
        const sure = clean && r.unsure !== true;
        cleanup = sure ? (sent === false ? "not_needed" : "released") : "uncertain";
        if (!sure) {
          if (r.released === false) flight.releaseBad = true;
          flight.releaseUnknown = true;
          // Persist the uncertainty for this exact target at once, so it survives the flight
          // landing, another agent, a move/rebind and a restart.
          markUnclean(ctx, { window: flight.window, flight: flight.flight, agent: flight.agent, program: flight.program, title: flight.title, why: flight.why });
        } else if (sent !== false) {
          flight.releasedSomething = true;
        }
        flight.cleanup = flight.releaseBad || flight.releaseUnknown ? "uncertain" : flight.releasedSomething ? "released" : "not_needed";
        if (!sure || r.unsure === true) flight.unsure = true;
      } else if (r.unsure === true) {
        flight.unsure = true;
      }
      // Nobody asked for that: the program came forward by itself.
      if (r.frontStayed === false && r.way !== "front") flight.jumped = true;
      if (gesture) {
        const wasStopped = stopped() || r.reason === "stopped";
        r = {
          ...r,
          attempted: true,
          dispatched: sent,
          flew: typeof r.flew === "boolean" ? r.flew : null,
          did: typeof r.did === "boolean" ? r.did : null,
          stopped: wasStopped,
          cleanup,
          released: cleanup !== "uncertain",
          unsure: cleanup === "uncertain" || r.unsure === true,
        };
      }
      if (stopped()) return { ...r, ok: false, reason: "stopped", detail: "It was stopped." };
      if (!r.ok || job.do === "fly") return r;
      // Where nothing moves any more the end is reached. That is an answer, not a fault.
      // A gesture that ran is still an answer when no change was measured; did says so.
      if (r.did !== true && job.do !== "scroll" && !gesture) {
        flight.unsure = true;
        return { ...r, ok: false, reason: "failed", detail: "The hands didn't see whether it worked.", unsure: true };
      }
      noteFlight(ctx, flight, { steps: flight.steps + 1 });
      return r;
    },
    /** On to another window, or to the next job. False when somebody else is flying there. */
    move(next, nextLabel, nextWhy = why) {
      if (next.window !== flight.window) {
        if (!takeWindow(ctx, flight, next.window)) return false;
        leaveWindow(ctx, flight, flight.window);
      }
      pointer = pointerFor({ ide, agent, label: nextLabel, waking });
      noteFlight(ctx, flight, { ...place(next), label: nextLabel, why: nextWhy });
      return true;
    },
    land: (result) => endFlight(ctx, flight, result),
  };
}

// ── waking ───────────────────────────────────────────────────────────────────

const plainName = (agent) => String(agent ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
/** How long a wake line may be, and how the hub's lines begin and end. The task stands in the middle. */
const LONGEST = 260;
const startOf = (who) => `[TheDelegator] Wake up ${who}: resume `;
const endOf = (who) => `. Call delegator_next with agent "${who}" and handle your next step.`;
const newWork = (who) => `[TheDelegator] New team work is waiting for ${who}${endOf(who)}`;

/** One line, plain ASCII, at most 260 characters, never with a secret in it. */
export function buildSafeWakeText(agent, duty = null) {
  const who = plainName(agent);
  if (!who) throw new Error("A wake line needs the name of an IDE.");
  const end = endOf(who);
  let own = String(duty ?? "").replace(/[^\x20-\x7e]+/g, " ").replace(/ +/g, " ").trim();
  // Too long: the task is cut, never the end. It says what to do, and only a whole line is known as ours again.
  if (own.length > LONGEST && own.endsWith(end)) own = `${own.slice(0, LONGEST - end.length - 2)}..${end}`;
  own = own.slice(0, LONGEST);
  return !own || containsSecret(duty) || containsSecret(own) ? newWork(who) : own;
}

const clock = (at) => new Date(at).toTimeString().slice(0, 5);
const squeeze = (v) => String(v ?? "").replace(/[\u200b-\u200d\u2060\ufeff]/g, "").replace(/\s+/g, " ").trim();
const holds = (box, text) => squeeze(box.value).includes(squeeze(text));
const isOnly = (box, text) => squeeze(box?.value) === squeeze(text);
/**
 * How often the line stands in the chat itself, where an IDE shows what was sent.
 * A box may show its own text once more as a row inside it, as DeepSeek's does.
 * What stands there was never sent.
 */
const timesInChat = ({ seen, box }, text) => (seen.controls ?? []).filter((c) => c.id !== box?.id && c.role !== "field" && !isInside(c, box) && squeeze(c.name).includes(squeeze(text))).length;
/** The Delegator's lines begin like this, and hardly anything that a person writes does. */
const MARK = "[TheD";
/**
 * The hub's lines for this IDE, whole and in exactly this form. They are ours
 * whenever they were written: an IDE that has used up its limit puts a line back
 * into its box long after it counted as sent and was forgotten here.
 */
const hubLines = (agent) => {
  const who = plainName(agent), exactly = (v) => v.replace(/[.[\]]/g, "\\$&");
  const room = Math.max(1, LONGEST - startOf(who).length - endOf(who).length);
  return new RegExp(`${exactly(startOf(who))}(?:(?!\\[TheDelegator\\]).){1,${room}}?${exactly(endOf(who))}|${exactly(newWork(who))}`, "g");
};
/** The hands cut a long name. */
const LONG = 190;
/** A row of its queue with nothing but one line of ours. It may show it twice, and the end may be cut off. */
function isOurRow(row, agent, typed) {
  const stands = squeeze(row);
  return [...(stands.match(hubLines(agent)) ?? []), ...typed].map(squeeze).some((line) => line && stands.length >= Math.min(line.length, LONG) && `${line}${line}`.startsWith(stands));
}
/** That line, when it stands in the box alone. */
const hubLineIn = (box, agent) => {
  const stands = squeeze(box?.value);
  return stands.match(hubLines(agent))?.[0] === stands ? stands : null;
};
/** Nobody else writes a piece of our line that is this long. */
const PIECE = 16;
/**
 * Nothing but long pieces of lines that we typed. A box that came too late put the second line into the middle of the
 * first, or a helper that emptied it only took a few letters away. A shorter piece may be the user's word.
 */
function isInPieces(text, typed) {
  if (!text.startsWith(MARK)) return false;
  for (let at = 0; at < text.length; ) {
    if (text[at] === " ") at++;
    let long = 0;
    for (const line of typed) while (at + long < text.length && line.includes(text.slice(at, at + long + 1))) long++;
    if (long < PIECE) return false;
    at += long;
  }
  return true;
}
/**
 * What stands in the box besides lines that we wrote ourselves. A whole line of
 * ours is known as such, also when a covered window shows it only later, and so
 * are long pieces of the lines that we `typed` and never saw leave. Of one that was
 * `cut` off, only the hands know how many letters went out: up to there a short
 * beginning of it is ours too. One like "[" may be the user's all the same, so it
 * has to be exactly what went out. In doubt it is the user's text.
 */
function notOurs(box, agent, lines, typed, cut) {
  const stands = squeeze(box.value);
  const whole = lines.map(squeeze).filter(Boolean).sort((a, b) => b.length - a.length);
  const rest = squeeze(whole.reduce((v, line) => v.replaceAll(line, " "), stands).replace(hubLines(agent), " "));
  const out = cut ? squeeze(cut.line.slice(0, cut.letters)) : "";
  return rest === out || (rest.startsWith(MARK) && out.startsWith(rest)) || isInPieces(stands, typed.map(squeeze)) ? "" : rest;
}

/** These end a wake at once. Any other way would run into the same wall. */
const FINAL = new Set(["user_active", "stopped", "screen_locked", "window_closed", "busy"]);
/**
 * A covered window gets hardly any time from the system while the PC is full. On
 * 30 December one press took 45 seconds. So a wake waits: `seeMs` until the text
 * shows, `growMs` for more of its letters, `enterMs` after an Enter and `sendMs`
 * after the Send button until it has left. And `pauseMs` for the user's pause,
 * before a window comes to the front. Pretend hands need none of that.
 */
const PATIENT = Object.freeze({ seeMs: 15_000, growMs: 3000, enterMs: 8000, sendMs: 15_000, pauseMs: 20_000 });
const HASTY = Object.freeze({ seeMs: 0, growMs: 0, enterMs: 0, sendMs: 0, pauseMs: 0 });
/** The user pauses when no key and no mouse was touched for this long. */
const PAUSE_MS = 2000;
/**
 * An IDE may work this long without a word after it got our line. Only then it
 * counts as a failed try, or the user hears of an IDE that is hard at work.
 */
const QUEUE_MS = 15 * 60_000;
/** While its window goes on changing it may take longer. After this long without a word the user hears of it all the same. */
const WORDLESS_MS = 60 * 60_000;
/** A notice that names no day counts this long. A little less than the six hours after which the watchdog looks again. */
const OUT_MS = 5.5 * 60 * 60_000;
/** A checksum of what its window shows, so that the next look can tell whether it went on. A clock that runs or dots that come and go are no work, so numbers and dots don't count. */
const showing = ({ seen, box }) => createHash("sha1").update((seen.controls ?? []).filter((c) => c.id !== box?.id).map((c) => squeeze(String(c.name ?? "").replace(/[\d.\u2026]+/g, " "))).join("\n")).digest("hex").slice(0, 12);
/** The hands wait this long for a text to show, unless the job says otherwise. */
const SEE_MS = 2500;
/**
 * Real keys go out one by one, each after a look at who is in front. Measured per letter: 36 ms on Linux in a window
 * behind others, 19 ms there in front, 12 ms on a Mac. More than half a minute isn't given; then the hands say how many fit.
 */
const lettersMs = (job) => (job.do === "type" ? Math.min(30_000, 40 * (job.text ?? "").length) : 0);
/**
 * A gesture is one bounded step: press, move (or stay), let go. Its duration is
 * added to the job timeout, so the helper's own deadline covers the whole move.
 * The runner waits this much longer after that timeout, so a Stop or a timeout can
 * still release the held inputs and answer before anything is killed.
 */
const GESTURES = new Set(["drag", "hold"]);
const GESTURE_CLEANUP_MS = 2500;
const isWakeKey = (key) => String(key ?? "").startsWith("wake-");
const cleanAgent = (agent) => String(agent ?? "").trim().toLowerCase();
const gestureMs = (job) => {
  if (!GESTURES.has(job.do)) return 0;
  const ms = Number(job.gesture?.durationMs);
  return Number.isFinite(ms) ? Math.min(5000, Math.max(0, ms)) : 0;
};

/** What its window asks the user, with the names of the buttons. Nobody presses one of them here. */
const asks = ({ title, buttons = [] }) => ({ ok: false, reason: "asks", detail: `It asks “${title}”${buttons.length ? ` with ${buttons.map((b) => `“${b}”`).join(", ")}` : " in front of its chat box"}, so nothing was typed. Answer it in its window.` });
/** A pretend desktop shows its windows at once, so its clock runs ahead: a test never waits for a program that won't come. */
const clockOf = (ctx, at = Date.now()) => (ctx.helper ? () => (at += 1000) : Date.now);

/** Without its chat box nothing is typed. A question that stands before it is named, so the user knows where to click. */
function noBox({ question, seen }, target) {
  if (question?.over) return { ok: false, reason: "no_chat_box", detail: `Its window doesn't draw itself, as while the monitor is off. So “${question.title}” still stands in front of its chat box, and nothing was typed.` };
  const asking = question ? { title: question.title } : askingIn(seen?.controls ?? [], target);
  return asking ? asks(asking) : { ok: false, reason: "no_chat_box", detail: "Nothing in its window looks like its chat box, so nothing was typed. It may be asking you something." };
}
/** An IDE that has reached its limit takes no line now. It is left in peace until the day that its window names. */
function outNow({ seen }, target) {
  const out = outOf(seen?.controls ?? [], target, Date.now());
  return out && { ok: false, reason: "out", detail: `${target.label} has reached its limit: “${out.say}”.`, until: out.until ?? null };
}

/** Writes the line into the chat box and sends it, by the first way that works. */
async function sendLine(ctx, { air, findBox, target, project, chats, fresh, text, ways, evenBusy, signal }) {
  const patient = ctx.helper ? { ...HASTY, ...ctx.helper.patient } : PATIENT;
  const { agent } = air.flight;
  const kept = lineFile(ctx, agent);
  // `lines`: ours that went into the box and weren't seen to leave. `cut`: how many letters of the last one the hands sent, and what of it `stood` there at the last look. `sent`: the last one that left.
  // `out`: the notice of its limit, and when it was first seen.
  const { lines = [], cut = null, sent: known = null, out: notice = null } = readJson(kept) ?? {};
  const mine = { lines, cut, sent: known, out: notice };
  const remember = (more) => writeJson(kept, Object.assign(mine, more));
  let found = null;
  const holdsText = () => draftIn(found.box, target.box.words) !== "";
  /**
   * Is everything that stands in the box ours? The letters that the hands sent went into the chat of this project, so in
   * another chat they prove nothing. They only become more by themselves. When less stands there than before, a few
   * letters prove nothing either: the user may have begun like we do.
   */
  const ours = () => {
    const here = !found.elsewhere;
    const proves = here && squeeze(found.box.value).startsWith(mine.cut?.stood ?? "");
    return !holdsText() || !notOurs(found.box, agent, [text, ...mine.lines], here ? mine.lines : [], proves ? mine.cut : null);
  };
  /** Every look. Once the box was seen without those letters, or with words beside them, what begins like a line of ours is the user's. */
  const look = async () => {
    found = await findBox();
    if (mine.cut && found.box && !found.elsewhere && !isUnread(found.box)) remember({ cut: holdsText() && ours() ? { ...mine.cut, stood: squeeze(found.box.value) } : null });
    return found;
  };
  /**
   * One step. The hands compare the place and the name of a control, not what the user wrote into it, and they know
   * nothing of chats. So the pause that they ask for is 2 seconds longer than they wait and than the last look is old:
   * whatever the user wrote or opened since that look, nobody types over it.
   */
  const step = (job) => air.step({ quietMs: PAUSE_MS + (job.waitQuietMs ?? 0) + Date.now() - found.at, ...job }, { signal });
  const quietly = ways.filter((w) => w !== "front");
  const press = (button) => step({ do: "click", control: button, times: 1, ways: quietly });
  const writing = ways.filter((w) => w !== "direct" || !target.box.typed);
  /** Empties the box, only when nothing but our own text stands in it, and sees what is there then. */
  const empty = async () => {
    const r = await step({ do: "type", control: found.box, text: "", clear: true, enter: false, ways: quietly.filter((w) => writing.includes(w)) });
    if (!r.ok) return;
    remember({ cut: null });
    await look();
  };
  /** Takes the question of the program back. Then the box can be seen again, with the text that it was about. */
  const unask = async () => {
    const r = await press(found.question.close);
    await look();
    return r;
  };

  await look();
  if (!found.seen.ok) return found.seen;
  // A line of ours never left, so it may have opened this question. It may also be about the user's own text by now, so nobody says yes here.
  if (found.question && !found.question.over && mine.cut) {
    const r = await unask();
    if (FINAL.has(r.reason)) return r;
    if (!found.seen.ok) return found.seen;
  }
  // It is answered, but its window doesn't draw. In front it does, and nothing is typed there.
  if (found.question?.over && ways.includes("front") && takeWindow(ctx, air.flight, THE_FRONT)) {
    try {
      // Nothing is written here, so the usual pause is enough.
      await step({ do: "type", control: null, text: "", clear: false, enter: false, ways: ["front"], seeMs: 1200, quietMs: PAUSE_MS, waitQuietMs: patient.pauseMs });
      await look();
    } finally {
      leaveWindow(ctx, air.flight, THE_FRONT);
    }
    if (!found.seen.ok) return found.seen;
  }
  /**
   * It has reached its limit. Nothing takes that notice away while nobody writes there, so an old one would leave the
   * IDE asleep for good: after the day that it named at the first look, one line goes out to try.
   */
  const spent = () => {
    const no = outNow(found, target);
    const first = no && mine.out?.detail === no.detail ? mine.out : no && { detail: no.detail, at: new Date().toISOString(), until: no.until };
    if (first !== mine.out) remember({ out: first });
    const ends = Date.parse(first?.until ?? "") || Date.parse(first?.at ?? "") + OUT_MS;
    return Date.now() < ends ? { ...no, until: first.until } : null;
  };
  const unread = { ok: false, reason: "failed", detail: "SkyWake can't read what stands in its chat box, so nothing was typed. There may be half-written text in it." };
  const draft = { ok: false, reason: "draft_waiting", detail: "There is half-written text in its chat box. Nothing was typed." };
  /** Why nothing may go into what the last look found, or null. The user may be in another chat by now, so it is asked again before every write. */
  const wall = () => {
    if (!found.seen.ok) return found.seen;
    if (found.question || !found.box) return noBox(found, target);
    if (found.elsewhere) return { ok: false, reason: "no_chat_box", detail: found.elsewhere };
    // A question of the program comes before everything else: behind it a Stop button may stand for hours.
    const asking = askingIn(found.seen.controls, target);
    return asking ? asks(asking) : (spent() ?? (isUnread(found.box) ? unread : null));
  };
  // Its chat is closed, or another project's is open: the one of this project is looked for, once.
  if (!found.question && (!found.box || found.elsewhere)) {
    const asking = askingIn(found.seen.controls, target);
    if (asking) return asks(asking);
    if (found.stop && !evenBusy) return { ok: false, reason: "busy", detail: `It works in another chat right now: its button says “${found.stop.name}”.` };
    if (found.box && isUnread(found.box)) return unread;
    if (found.box && !ours()) return { ok: false, reason: "draft_waiting", detail: `There is half-written text in the chat that is open, and that one isn't ${project}'s. Nothing was pressed or typed.` };
    let ended = null;
    const shown = await showChat({
      found,
      look,
      press: async (c) => {
        const r = ended ?? (await press(c));
        if (FINAL.has(r.reason)) ended = r;
        return r;
      },
      target,
      project,
      chats,
      fresh,
      pause: (ms) => wait(ctx.helper ? 0 : ms, undefined, { signal: signal ?? undefined }).catch(() => {}),
      signal,
    });
    if (air.stopped() || signal?.aborted) return { ok: false, reason: "stopped", detail: "It was stopped." };
    if (ended) return ended;
    // Whatever it says: only what the core sees itself counts.
    if (shown?.seen?.ok) found = shown;
    else await look();
    if (!found.seen.ok) return found.seen;
  }
  const closed = wall();
  if (closed) return closed;
  const working = found.stop?.name ?? null;
  // It counts while every look finds the IDE at work. After half an hour without a look it may have been idle meanwhile.
  const now = new Date().toISOString();
  const shows = showing(found);
  const gone = working && known && Date.now() - Date.parse(known.looked) < 2 * QUEUE_MS ? { ...known, looked: now, shows, moved: known.shows && known.shows !== shows ? now : known.moved } : null;
  if (known) remember({ sent: gone });
  if (working && !evenBusy) return { ok: false, reason: "busy", detail: `It is in the middle of its work: its button says “${working}”. A line now could get in the way.` };
  if (!ours()) return draft;

  // The same line again would only pile up in its queue. Another one may follow after a sign of life, because then that line was read.
  const put = Date.parse(gone?.at ?? "") || 0;
  const heard = Date.parse(presenceOf(ctx, agent).at ?? "") || 0;
  if (put && (gone.line === text || heard <= put)) {
    const got = gone.queued ? `The line of ${clock(put)} ${heard > put ? "went into" : "waits in"} its queue.` : `It began with the line of ${clock(put)}.`;
    const wordless = Date.now() - Math.max(put, heard);
    const moves = Date.now() - (Date.parse(gone.moved ?? "") || 0) < QUEUE_MS;
    if (wordless < QUEUE_MS || (moves && wordless < WORDLESS_MS)) return { ok: false, reason: "busy", detail: `It is still at work: its button says “${working}”. ${got}` };
    const since = `nothing was heard from it since${heard > put ? ` ${clock(heard)}` : ""}`;
    return { ok: false, reason: "not_sent", detail: `${got} ${moves ? `Its window goes on changing, but ${since}. Look what it is doing.` : `Its button still says “${working}”, and ${since}. No question was recognised in its window. Look what it is doing.`}` };
  }

  // Its queue was paused, and only lines of ours wait in it. One is enough, so the queue goes on, and no other line is written.
  if (!working && found.queue?.lines.length && found.queue.lines.every((row) => isOurRow(row, agent, [text, known?.line, ...lines]))) {
    const line = squeeze(found.queue.lines[0]).match(hubLines(agent))?.[0] ?? text;
    if (holdsText()) await empty();
    const r = found.queue ? await press(found.queue.go) : { ok: false };
    if (FINAL.has(r.reason)) return r;
    for (const until = Date.now() + (r.ok ? patient.sendMs : 0); ; await wait(700)) {
      await look();
      if (found.box && (found.stop || !found.queue)) return { ok: true, reason: null, detail: "", way: r.way, sent: true, line, working: null, resumed: true };
      if (Date.now() >= until || air.stopped()) break;
    }
    if (air.stopped()) return { ok: false, reason: "stopped", detail: "It was stopped." };
    if (found.question || !found.box) return noBox(found, target);
  }

  /**
   * Waits until the line isn't in the box any more. The box has to be seen without it, so one that can't be read is no proof, and neither is the box of another chat.
   * When the program asks instead of sending, our own Enter opened that question. So the button in it that only sends is pressed, once.
   */
  const hasLeft = async (line, ms) => {
    let until = Date.now() + ms;
    for (let answered = false; ; ) {
      await look();
      if (!found.question && found.box && !found.elsewhere && !isUnread(found.box) && !holds(found.box, line)) return true;
      // It took the yes. The question only stands there still because its window doesn't draw.
      if (answered && found.question?.over) return true;
      if (air.stopped()) return false;
      if (found.question && !answered) {
        answered = true;
        air.flight.asked = { title: found.question.title, pressed: found.question.send.name };
        await press(found.question.send);
        until = Date.now() + patient.sendMs;
        continue;
      }
      if (Date.now() >= until) return false;
      await wait(700);
    }
  };
  /**
   * Its Send button, when exactly this line stands in the box. With the user's
   * words beside it, nobody presses. The answer, or null when it is still there.
   */
  const send = async (line, way = null) => {
    if (!found.send || found.elsewhere || !isOnly(found.box, line)) return null;
    const r = await press(found.send);
    if (await hasLeft(line, r.ok ? patient.sendMs : 0)) return { ok: true, reason: null, detail: "", way: way ?? r.way, sent: true, line, working };
    return r.unsure ? r : null;
  };
  /** A slow window may still be taking the letters in. As long as more of them come, nobody disturbs that. */
  const arrive = async () => {
    for (let size = 0; ; ) {
      const now = squeeze(found.box?.value);
      if (now.length <= size || now === squeeze(text) || !squeeze(text).startsWith(now) || air.stopped()) return;
      size = now.length;
      await wait(patient.growMs);
      await look();
    }
  };

  // A line of an earlier try still stands there. Any of them wakes it, so that one is enough.
  const old = [text, ...lines].find((line) => isOnly(found.box, line)) ?? hubLineIn(found.box, agent);
  const out = old ? await send(old) : null;
  if (out) return out;
  if (air.stopped()) return { ok: false, reason: "stopped", detail: "It was stopped." };
  if (found.question) await unask();
  if (found.question || !found.box) return noBox(found, target);

  const before = timesInChat(found, text);
  /** Typing clears the box, so the user's words must not stand in it, and it must still be the box of this project's chat. */
  const barred = () => wall() ?? (ours() ? null : draft);
  let last = { ok: false, reason: "no_way", detail: "No way led into its chat box." };
  for (const way of writing) {
    const no = barred();
    if (no) return no;
    if (way === "front" && !takeWindow(ctx, air.flight, THE_FRONT)) return { ok: false, reason: "busy", detail: "Another IDE is being woken in front right now." };
    try {
      const until = Date.now() + patient.pauseMs;
      /** Only the front needs a pause anywhere, so the hands wait a little there. In its own window nobody waits for the user: the next try comes in a minute. */
      const write = async () => {
        const r = await step({ do: "type", control: found.box, text, clear: true, enter: true, ways: [way], seeMs: patient.seeMs, waitQuietMs: way === "front" ? PAUSE_MS : 0 });
        // Only what the hands say went out can be ours later. When they say nothing, nothing is.
        const letters = r.did ? text.length : Number(r.letters) || 0;
        if (letters) remember({ lines: [...new Set([text, ...mine.lines])].slice(0, 5), cut: { line: text, letters, stood: "" } });
        return r;
      };
      /** The user went on working anywhere, so its window didn't come to the front yet. Once it was there and they took over, nobody brings it a second time. */
      const goesOn = (r) => way === "front" && r.reason === "user_active" && !r.letters && r.frontStayed !== false && !r.gaveBack && Date.now() < until;
      let r = await write();
      for (let once = r.reason === "changed"; once || goesOn(r); once = false) {
        await look();
        const now = barred();
        if (now) return now;
        r = await write();
      }
      const sent = { ...r, ok: true, reason: null, way, sent: true, line: text, working };
      if (r.ok && r.left === true) return sent;
      // Without an Enter there is nothing to wait for: its Send button comes at once.
      if (r.ok && (await hasLeft(text, r.entered === false ? 0 : patient.enterMs))) return sent;
      // The core looks itself, whatever the hands saw: a covered window shows a line late.
      if (!r.ok) await look();
      const isOver = r.unsure || FINAL.has(r.reason);
      if (!r.ok && !isOver) await arrive();
      last = r.ok || isOnly(found.box, text) ? { ok: false, reason: "not_sent", detail: "The line was in its chat box, but it wasn't sent." } : r;
      if (isOver) last = r;
      const pressed = isOver ? null : await send(text, way);
      if (pressed) return pressed;
      if (air.stopped()) last = { ok: false, reason: "stopped", detail: "It was stopped." };
      // The hands saw nothing, but there it stands in the chat. Never the same line twice.
      if (timesInChat(found, text) > before) return sent;
      // Nobody knows whether it is out already.
      if (r.unsure) return r;
      if (isUnread(found.box)) return { ok: false, reason: "failed", detail: "Its chat box can't be read any more, so nobody knows whether the line was sent." };
      if (found.question) await unask();
      // Never leave our line behind, and never take away more than that. In another chat nothing is ours, whatever it looks like. After Stop nobody touches it: the next wake does.
      if (found.box && !found.elsewhere && !air.stopped() && holdsText() && ours()) await empty();
      if (FINAL.has(last.reason) || !found.box) return last;
    } finally {
      if (way === "front") leaveWindow(ctx, air.flight, THE_FRONT);
    }
  }
  return last;
}

/**
 * The Delegator flies to an IDE.
 *
 * mode "look" touches nothing, "demo" only flies there, "wake" writes the line
 * and sends it. Only "wake" opens an IDE that is closed, behind the user's window
 * and at most once in 15 minutes. `windowOpen` says whether that IDE has a window
 * for this project now: only `false` allows waking it by code.
 *
 * An IDE that is working is left in peace. `evenBusy` is for one that has given
 * no sign of life for a long time: its window may only look busy. If it does
 * work, the line waits in its queue.
 */
export async function skywakeFly(ctx, { agent, ide = null, mode = "wake", text = null, evenBusy = false, signal = null } = {}) {
  const started = Date.now();
  const target = targetFor({ ide, agent });
  const name = displayName(agent, ctx.manifest);
  const label = `Delegator → ${name}`;
  let windowOpen = null;
  let flew = false;
  const answer = (reason, detail, more = {}) => ({ ok: !reason, reason: reason ?? null, detail, way: null, flew, sent: false, windowOpen, ...more, agent, ide: target?.id ?? ide, label, tier: "skywake", system: SYSTEM, systemLabel: SYSTEM_LABEL, pc: PC, at: new Date().toISOString(), ms: Date.now() - started });
  if (!target) return answer("failed", `SkyWake doesn't know which program ${name} is.`);

  const able = await ableNow(ctx);
  const locked = able.missing.some((m) => m.id === "screen_locked");
  const why = able.missing.map((m) => `${m.say} ${m.fix}`).join(" ");
  // A helper that failed says nothing about the screen. Only a clear no counts,
  // because "no window" lets the caller start a hidden copy of that IDE.
  if (able.display === "none" && able.missing.some((m) => m.id === "display")) {
    windowOpen = false;
    return answer("screen_locked", "This PC has no screen.");
  }
  const hands = await openHands(ctx);
  if (!hands) return answer("not_allowed", why);
  let air = null;
  try {
    const list = await ask(hands, { mode: "windows" }, { signal });
    const project = basename(ctx.repoRoot);
    let win = list.ok ? windowOf(list.windows, target, project) : null;
    let fresh = false;
    if (list.ok) windowOpen = Boolean(win);
    if (!able.ready) return answer(locked ? "screen_locked" : able.missing.some((m) => m.id === "helper_failed") ? "failed" : "not_allowed", why);
    if (!list.ok) return answer(list.reason, list.detail);
    if (!win && mode === "wake") {
      const opened = await openIde({ ctx, agent, target, project, windows: list.windows, ask: (job, opts = {}) => ask(hands, job, { ...opts, signal }), now: clockOf(ctx), signal: signal ?? undefined });
      if (!opened?.win) {
        // Its window may still come, or somebody pressed Stop. Then nobody starts a hidden copy of it either.
        const stopped = opened?.reason === "stopped";
        if (stopped || opened?.pending) windowOpen = null;
        return answer(stopped ? "stopped" : "window_closed", opened?.detail || `${target.label} couldn't be opened.`);
      }
      win = opened.win;
      windowOpen = fresh = true;
    }
    if (!win) return answer("window_closed", `${target.label} has no open window for this project.`);

    // The window of Codex holds the user's own chats too. Codex's records say which ones belong to this project.
    const chats = ctx.helper ? ctx.helper.chats ?? [] : chatsOf({ target, repoRoot: ctx.repoRoot });
    /** An IDE that nobody asked before shows its controls only at the second look. */
    const findBox = async () => {
      for (let round = 0; ; round++) {
        const at = Date.now();
        const seen = await ask(hands, { mode: "look", window: win.window, most: 400, hidden: Boolean(target.box.hidden) || round > 0, picture: null }, { signal });
        const controls = seen.ok ? seen.controls : [];
        const found = { at, seen, ...findChatBox(controls, target.box), queue: pausedQueue(controls, target.box.queue), question: questionIn(controls, target.box.asks) };
        // A question hides everything behind it.
        if (!seen.ok || found.question) return found;
        // Controls that were left out may have named this project, but not where the window says for certain whose chat is open.
        const certain = Boolean(target.records || (target.show?.project && headProject(seen.controls)));
        const elsewhere = (certain || !seen.more) && isElsewhere(seen.controls, target, project, chats);
        if (elsewhere) found.elsewhere = `${target.label} doesn't show that ${project} is open in it, so nothing was typed into that chat. Open a chat of ${project} there.`;
        if ((found.box && !elsewhere) || round === 1) return found;
        await wait(600);
      }
    };

    if (mode === "look") {
      // Looking into a minimised window would open it, and a look touches nothing.
      if (win.minimised) return answer(null, "Its window is there, minimised. A wake opens it behind the others and minimises it again.");
      const found = await findBox();
      if (!found.seen.ok) return answer(found.seen.reason, found.seen.detail);
      if (found.elsewhere) return answer("no_chat_box", found.elsewhere);
      const asking = askingIn(found.seen.controls, target);
      const no = found.question ? noBox(found, target) : asking ? asks(asking) : outNow(found, target);
      if (no) return answer(no.reason, no.detail, no.reason === "out" ? { until: no.until } : {});
      return found.box ? answer(null, "Its window and its chat box are there. Nothing was touched.") : answer("no_chat_box", "Its window is there, but nothing in it looks like its chat box.");
    }

    air = takeOff(ctx, hands, { key: `wake-${agent}`, agent, ide: target.id, label, waking: true, win, why: mode === "demo" ? "shows how it flies" : "wakes it up, work is waiting" });
    if (air.busy) return answer("busy", air.busy);
    let r;
    let box = null;
    if (mode === "demo") {
      ({ box } = await findBox());
      r = await air.step({ do: "fly", control: box }, { signal });
    } else r = await sendLine(ctx, { air, findBox, target, project, chats, fresh, text: buildSafeWakeText(agent, text), ways: waysOf(able, { front: true }), evenBusy, signal });
    flew = air.flight.flew === true;
    if (flew) await wait(500); // long enough to see where it landed
    if (!r.ok) return answer(r.reason, r.detail, r.reason === "out" ? { until: r.until } : {});
    if (mode === "demo") return answer(null, `${flew ? "The pointer flew" : "It got there without a pointer, because animations are switched off on this PC:"} ${box ? "to its chat box" : "to its window. Its chat box wasn't found"}. Nothing was touched.`);
    const now = new Date().toISOString();
    writeJson(lineFile(ctx, agent), { sent: { at: now, looked: now, line: r.line, queued: Boolean(r.working) } });
    const waits = r.working ? ` Its button says “${r.working}”, so the line waits in its queue.` : "";
    const jumped = air.flight.jumped ? " Its window came to the front by itself for a moment." : "";
    const { asked: q } = air.flight;
    const asked = q ? ` It asked “${q.title}” first, and SkyWake pressed “${q.pressed}”.` : "";
    const how = r.resumed ? "Its queue was paused, and only lines of the Delegator's waited in it. SkyWake let it go on" : `The line left its chat box, ${HOW[r.way] ?? "it stood there from an earlier try"}`;
    return answer(null, `${how}.${asked}${waits}${jumped}`, { way: r.way, sent: true });
  } catch (err) {
    return answer("failed", `SkyWake stumbled: ${err.message}`);
  } finally {
    air?.land?.({ record: false });
    await hands.close();
  }
}
