/**
 * What was said and done about each problem, and what you allowed.
 *
 * One small file per step, created exclusively. Of all the hooks, tools and
 * timers that notice the same problem at the same time, one records the step
 * and speaks; the others see that it was done.
 *
 *   cases/<agent>~<problem>.<n>.<step>.json     n = 1 the first time, 2 when it comes back
 *   cases/<agent>~<problem>.<n>.now.json        what changed since, such as the files left to fix
 */

import { readdirSync, rmSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { matches } from "./lanes.mjs";
import { createOnce, fileKey, listJson, readJson, stamp, stateDir, writeJson } from "./store.mjs";

const clean = (v) => String(v ?? "").trim().toLowerCase();
const folder = (ctx, name) => join(stateDir(ctx), "supervision", name);
const iso = (now) => new Date(now).toISOString();

// ── cases ────────────────────────────────────────────────────────────────────

/** In this order: told what to do, sent back twice, held, then somebody decides. */
export const STEPS = Object.freeze(["open", "back1", "back2", "hold", "lead", "you", "closed"]);
const NAME = /^(.+)~(.+)\.(\d+)\.([a-z0-9]+)\.json$/;

/** Every case by its file names alone, cheap enough for a hook that runs before each edit. */
function indexCases(ctx, agent = null) {
  let names;
  try {
    names = readdirSync(folder(ctx, "cases"));
  } catch {
    return [];
  }
  const wanted = agent === null ? null : fileKey(clean(agent));
  const byId = new Map();
  for (const name of names) {
    const [, who, key, n, step] = NAME.exec(name) ?? [];
    if (!step || (wanted !== null && who !== wanted)) continue;
    const id = `${who}~${key}.${n}`;
    const entry = byId.get(id) ?? { id, who, key, n: Number(n), steps: new Set() };
    entry.steps.add(step);
    byId.set(id, entry);
  }
  return [...byId.values()];
}

const stepFile = (ctx, id, step) => join(folder(ctx, "cases"), `${id}.${step}.json`);

function readCase(ctx, entry) {
  const opened = readJson(stepFile(ctx, entry.id, "open"));
  if (!opened) return null;
  const steps = {};
  for (const step of STEPS) if (entry.steps.has(step)) steps[step] = step === "open" ? opened.at : (readJson(stepFile(ctx, entry.id, step))?.at ?? opened.at);
  const changed = entry.steps.has("now") ? readJson(stepFile(ctx, entry.id, "now")) : null;
  return { ...opened, ...changed, id: entry.id, n: entry.n, steps, held: Boolean(steps.hold) && !steps.closed };
}

/** The same problem, but the details moved: fewer files left to fix, or more. */
export const updateCase = (ctx, id, changed) => writeJson(stepFile(ctx, id, "now"), changed);

/** Cases that still count, oldest first. `all` adds the closed ones. */
export function listCases(ctx, { agent = null, all = false } = {}) {
  return indexCases(ctx, agent)
    .filter((e) => e.steps.has("open") && (all || !e.steps.has("closed")))
    .map((e) => readCase(ctx, e))
    .filter(Boolean)
    .sort((a, b) => a.at.localeCompare(b.at));
}

export function getCase(ctx, id) {
  const entry = indexCases(ctx).find((e) => e.id === id);
  return entry ? readCase(ctx, entry) : null;
}

/**
 * Open a case, or find the open one about the same thing.
 * @returns {{ created: boolean, case: object }}
 */
export function openCase(ctx, { agent, key, now = Date.now(), ...what }) {
  const base = `${fileKey(clean(agent))}~${fileKey(key)}`;
  const same = indexCases(ctx, agent).filter((e) => e.id.startsWith(`${base}.`));
  const open = same.find((e) => e.steps.has("open") && !e.steps.has("closed"));
  if (open) return { created: false, case: readCase(ctx, open) };
  const n = same.reduce((top, e) => Math.max(top, e.n), 0) + 1;
  const id = `${base}.${n}`;
  const record = { agent: clean(agent), key, at: iso(now), ...what };
  const created = createOnce(stepFile(ctx, id, "open"), record);
  return { created, case: { ...(created ? record : readJson(stepFile(ctx, id, "open"), record)), id, n, steps: { open: record.at }, held: false } };
}

/** How often the member was told by now. A case is shown to it again at each stage. */
export const stageOf = (c) => (c.steps.back2 ? "back2" : c.steps.back1 ? "back1" : "open");
/** What to mark as seen when a case is shown, so the waiting time of this stage starts. */
export const stageId = (c) => `${c.id}.${stageOf(c)}`;

/** Take a step in a case. True for the one that took it. */
export function takeStep(ctx, id, step, data = {}, now = Date.now()) {
  if (!STEPS.includes(step)) throw new Error(`Unknown step "${step}".`);
  return createOnce(stepFile(ctx, id, step), { at: iso(now), ...data });
}

export const closeCase = (ctx, id, { how = "solved", by = null, now = Date.now() } = {}) => takeStep(ctx, id, "closed", { how, by }, now);

/** How a case about this ended last time, or null when it never came up or is still open. */
export function lastEnding(ctx, agent, key) {
  const base = `${fileKey(clean(agent))}~${fileKey(key)}`;
  const last = indexCases(ctx, agent)
    .filter((e) => e.id.startsWith(`${base}.`))
    .sort((a, b) => b.n - a.n)[0];
  return last?.steps.has("closed") ? readJson(stepFile(ctx, last.id, "closed")) : null;
}

/** The cases that hold `agent` right now. Reads almost nothing when there are none. */
export function holdsOn(ctx, agent) {
  return indexCases(ctx, agent)
    .filter((e) => e.steps.has("hold") && !e.steps.has("closed"))
    .map((e) => readCase(ctx, e))
    .filter(Boolean);
}

/** Two members whose discussion was stopped until somebody decides, or null. */
export function stoppedTalk(ctx, a, b, taskId = null) {
  const pair = [clean(a), clean(b)].sort().join("+");
  return holdsOn(ctx, pair).find((c) => !taskId || !c.taskId || c.taskId === taskId) ?? null;
}

// ── things to say once ───────────────────────────────────────────────────────

/** True for the first one that asks, false for everybody after. */
export const firstTime = (ctx, key, now = Date.now()) => createOnce(join(folder(ctx, "once"), `${fileKey(key)}.json`), { key, at: iso(now) });

// ── what you allowed ─────────────────────────────────────────────────────────

/** Open files of somebody else's to a member, until a time (and optionally tied to a taskId). */
export function allowFiles(ctx, { agent, files, minutes, taskId = null, owner = null, by, reason = "", now = stamp() }) {
  const ttlMinutes = minutes ?? (taskId ? 720 : 60);
  const id = `a${Number(now).toString(36)}${randomUUID().slice(0, 4)}`;
  const record = {
    id,
    agent: clean(agent),
    files,
    by: clean(by),
    reason,
    ...(taskId ? { taskId: String(taskId).trim().toUpperCase() } : {}),
    ...(owner ? { owner: clean(owner) } : {}),
    at: iso(now),
    until: iso(now + ttlMinutes * 60_000),
  };
  writeJson(join(folder(ctx, "allowed"), `${id}.json`), record);
  return record;
}

export const allowedNow = (ctx, agent = null, now = Date.now()) =>
  listJson(folder(ctx, "allowed")).filter((a) => !a.endedAt && Date.parse(a.until) > now && (agent === null || a.agent === clean(agent)));

export const isAllowed = (allowed, path) => allowed.some((a) => matches(path, a.files));

/** Did somebody open this file to `agent` since then? That answers a question for it. */
export const openedSince = (ctx, agent, path, since) => isAllowed(listJson(folder(ctx, "allowed")).filter((a) => a.agent === clean(agent) && a.at >= since), path);

/** Was `agent` ever allowed to change this file? What it changed then may stay. */
export const wasAllowed = (ctx, agent, path) => isAllowed(listJson(folder(ctx, "allowed")).filter((a) => a.agent === clean(agent)), path);

export function endAllowance(ctx, id, now = Date.now()) {
  const file = join(folder(ctx, "allowed"), `${fileKey(id)}.json`);
  const record = readJson(file);
  if (!record || record.endedAt) return null;
  writeJson(file, { ...record, endedAt: iso(now) });
  return record;
}

// ── the off switch ───────────────────────────────────────────────────────────

const pauseFile = (ctx) => join(folder(ctx, "control"), "paused.json");

/** { all, agents: { name: since } }. Paused means: say nothing, block nothing. */
export const readPauses = (ctx) => ({ all: null, agents: {}, ...(readJson(pauseFile(ctx)) ?? {}) });

export function isPaused(ctx, agent = null) {
  const { all, agents } = readPauses(ctx);
  return Boolean(all || (agent && agents[clean(agent)]));
}

export function setPaused(ctx, { agent = null, paused = true, now = Date.now() } = {}) {
  const was = readPauses(ctx);
  const next = { all: was.all, agents: { ...was.agents } };
  if (agent === null) {
    next.all = paused ? iso(now) : null;
    if (!paused) next.agents = {};
  } else if (paused) next.agents[clean(agent)] = iso(now);
  else delete next.agents[clean(agent)];
  writeJson(pauseFile(ctx), next);
  return next;
}

// ── tidying up ───────────────────────────────────────────────────────────────

const KEEP_MS = 30 * 24 * 60 * 60_000;

/** TheDelegator's own notes from more than a month ago, once a day. Open cases stay. */
export function tidy(ctx, now = Date.now()) {
  if (!firstTime(ctx, `tidy:${iso(now).slice(0, 10)}`, now)) return 0;
  const old = (file) => {
    try {
      return now - statSync(file).mtimeMs > KEEP_MS;
    } catch {
      return false;
    }
  };
  const names = (dir) => {
    try {
      return readdirSync(dir).filter((n) => n.endsWith(".json"));
    } catch {
      return [];
    }
  };
  let gone = 0;
  const drop = (file) => {
    rmSync(file, { force: true });
    gone++;
  };
  for (const name of ["once", "seen", "touched", "sessions", "uses", "permissions", "notes"]) {
    const dir = folder(ctx, name);
    for (const file of names(dir).map((n) => join(dir, n))) if (old(file)) drop(file);
  }
  const cases = folder(ctx, "cases");
  for (const entry of indexCases(ctx)) {
    if (!entry.steps.has("closed") || !old(stepFile(ctx, entry.id, "closed"))) continue;
    for (const step of entry.steps) drop(join(cases, `${entry.id}.${step}.json`));
  }
  return gone;
}
