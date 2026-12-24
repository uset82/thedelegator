/**
 * Who is there, and who has seen what.
 *
 * The hooks and the tools write this down; the chat and the supervisor read
 * it. A waiting time only starts once an IDE had the message in front of it,
 * so a closed IDE is never treated as one that doesn't obey.
 *
 * Kept: ids, times, file names, the model. Never what somebody typed.
 */

import { rmSync } from "node:fs";
import { join } from "node:path";
import { createOnce, fileKey, listJson, readJson, stateDir, writeJson } from "./store.mjs";

const MINUTE = 60_000;
/** A window that said nothing for this long was closed without telling us. */
const GONE_MS = 12 * 60 * MINUTE;
/** A turn with no sign for this long isn't running any more. */
const STUCK_MS = 30 * MINUTE;
/** Whoever listens says so all the time. After this long it was shut from outside. */
const DEAF_MS = 3 * MINUTE;
/** Another window of the same IDE keeps what it was shown for this long. */
const CLAIM_MS = 15 * MINUTE;

const clean = (v) => String(v ?? "").trim().toLowerCase();
const time = (iso) => {
  const t = Date.parse(iso ?? "");
  return Number.isFinite(t) ? t : 0;
};
const folder = (ctx, name) => join(stateDir(ctx), "supervision", name);

// ── windows ──────────────────────────────────────────────────────────────────

/** One file per window, so two windows of one IDE never overwrite each other. */
const windowFile = (ctx, agent, session) => join(folder(ctx, "sessions"), `${fileKey(clean(agent))}~${fileKey(session || "tools")}.json`);

export const readWindow = (ctx, agent, session) => readJson(windowFile(ctx, agent, session));

/**
 * What a window just did. `turn` is "working", "listening", "idle" or
 * "closed"; `doing` a short line such as "Editing src/login.tsx".
 */
export function noteWindow(ctx, { agent, session = null, now = Date.now(), ...news }) {
  const was = readWindow(ctx, agent, session) ?? {};
  const at = new Date(now).toISOString();
  const next = { agent: clean(agent), session: session || null, startedAt: at, ...was };
  for (const [key, value] of Object.entries(news)) if (value !== undefined) next[key] = value;
  if (news.turn && news.turn !== was.turn) next.turnAt = at;
  // Hooks run many times a minute. Only the time changed: not worth a write.
  const same = (o) => JSON.stringify({ ...o, at: null });
  if (was.at && same(next) === same(was) && now - time(was.at) < 5000) return was;
  next.at = at;
  writeJson(windowFile(ctx, agent, session), next);
  return next;
}

/** Every window of every member, newest sign first. */
export function readWindows(ctx, agent = null) {
  const all = listJson(folder(ctx, "sessions")).filter((w) => w.agent && w.at);
  return (agent ? all.filter((w) => w.agent === clean(agent)) : all).sort((a, b) => time(b.at) - time(a.at));
}

/** What one window is doing by now: a state that is too old doesn't count. */
export function windowState(w, now = Date.now()) {
  const age = now - time(w?.at);
  if (!w || w.turn === "closed" || age > GONE_MS) return "closed";
  if ((w.turn === "working" && age > STUCK_MS) || (w.turn === "listening" && age > DEAF_MS)) return "idle";
  return w.turn ?? "idle";
}

const RANK = { working: 3, listening: 2, idle: 1, closed: 0 };

/**
 * A member across all its windows: { state, at, model, doing, open }.
 * `unknown` means its IDE never reported anything: no hooks, no tools.
 */
export function presenceOf(ctx, agent, { now = Date.now(), windows = null } = {}) {
  const all = windows ? windows.filter((w) => w.agent === clean(agent)) : readWindows(ctx, agent);
  // A tool or a command alone doesn't know when a turn is over. The hooks do.
  const hooks = all.find((w) => w.session);
  const mine = all.filter((w) => w.session || !hooks || time(w.at) > time(hooks.at));
  if (!mine.length) return { state: "unknown", at: null, model: null, doing: null, open: false };
  const best = [...mine].sort((a, b) => RANK[windowState(b, now)] - RANK[windowState(a, now)] || time(b.at) - time(a.at))[0];
  const state = windowState(best, now);
  return {
    state,
    at: mine[0].at,
    model: mine.find((w) => w.model)?.model ?? null,
    doing: state === "working" && best.doing && now - time(best.doing.at) < STUCK_MS ? best.doing : null,
    open: state !== "closed",
  };
}

/** The model a member last ran with, as its IDE reported it. */
export const lastModel = (ctx, agent) => readWindows(ctx, agent).find((w) => w.model)?.model ?? null;

// ── who has seen what ────────────────────────────────────────────────────────

const seenFile = (ctx, id, agent) => join(folder(ctx, "seen"), `${fileKey(String(id))}~${fileKey(clean(agent))}.json`);

/** `ids` were put in front of `agent`. The first time counts. */
export function markSeen(ctx, { agent, ids = [], session = null, now = Date.now() }) {
  const at = new Date(now).toISOString();
  let fresh = 0;
  for (const id of ids) if (createOnce(seenFile(ctx, id, agent), { id, agent: clean(agent), at, session })) fresh++;
  return fresh;
}

/** When `agent` first had this in front of it, or null. */
export const seenAt = (ctx, id, agent) => readJson(seenFile(ctx, id, agent))?.at ?? null;

/**
 * Two windows of one IDE must not both do the same thing. Whoever was shown it
 * first keeps it while that window is alive; then the next one may take it.
 */
export function mineToDo(ctx, { id, agent, session, now = Date.now() }) {
  const file = seenFile(ctx, id, agent);
  const claim = readJson(file);
  if (!claim || !session || !claim.session || claim.session === session) return true;
  const other = readWindow(ctx, agent, claim.session);
  if (other && windowState(other, now) !== "closed" && now - time(other.at) < CLAIM_MS) return false;
  writeJson(file, { ...claim, session });
  return true;
}

/**
 * Take something for one window right before it is shown there. Two windows of
 * an IDE can look at the same moment: one gets it, the other gets null.
 * Returns what wasn't seen before. If showing it fails, give that back.
 */
export function takeToShow(ctx, { agent, ids, session = null, now = Date.now() }) {
  const mine = () => mineToDo(ctx, { id: ids[0], agent, session, now });
  if (!mine()) return null;
  const at = new Date(now).toISOString();
  const fresh = ids.filter((id) => createOnce(seenFile(ctx, id, agent), { id, agent: clean(agent), at, session }));
  return fresh.includes(ids[0]) || mine() ? fresh : null;
}

export function giveBack(ctx, { agent, ids = [] }) {
  for (const id of ids) rmSync(seenFile(ctx, id, agent), { force: true });
}

// ── which files an IDE edited ────────────────────────────────────────────────

const touchedFile = (ctx, agent, path) => join(folder(ctx, "touched"), `${fileKey(clean(agent))}~${fileKey(path)}.json`);

/**
 * In a shared folder git mixes everybody's changes. This is who made which.
 * `before` is what the file held when this IDE started on it, so a change it
 * took back is known even while somebody else's change is still in there.
 *
 * @param {{ path: string, before: string }[]} files
 */
export function noteTouched(ctx, { agent, files = [], now = Date.now() }) {
  const at = new Date(now).toISOString();
  for (const { path, before } of files) {
    const file = touchedFile(ctx, agent, path);
    const was = readJson(file);
    writeJson(file, { agent: clean(agent), path, before: was ? was.before : before, since: was?.since ?? at, at });
  }
}

/** Everything noted, or only what one member edited. */
export const touched = (ctx, agent = null) => listJson(folder(ctx, "touched")).filter((t) => t.path && (agent === null || t.agent === clean(agent)));

/** The change is committed or taken back: the next one in that file starts anew. */
export const dropTouched = (ctx, agent, path) => rmSync(touchedFile(ctx, agent, path), { force: true });
