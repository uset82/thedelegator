/**
 * "May I?": before a tool starts, installs or controls a program, you decide.
 *
 * The question is a normal message to you with three answers to pick from.
 * This file keeps what you answered. An IDE can't answer for you: only a
 * message signed by you settles a card, see chat.mjs.
 */

import { join } from "node:path";
import { firstTime } from "./cases.mjs";
import { createOnce, fileKey, listJson, readJson, stateDir, writeJson } from "./store.mjs";
import { snippet } from "./words.mjs";

const HOUR = 60 * 60_000;
/** An answer to a question stays good for a day: the IDE may have been closed. */
const ONCE_MS = 24 * HOUR;

export const ANSWERS = Object.freeze({ once: "Allow once", task: "Allow for this task", hour: "Allow for an hour", no: "Deny" });

const clean = (v) => String(v ?? "").trim().toLowerCase();
const file = (ctx, id) => join(stateDir(ctx), "supervision", "permissions", `${fileKey(id)}.json`);
const iso = (now) => new Date(now).toISOString();

export const readPermission = (ctx, id) => readJson(file(ctx, id));
export const listPermissions = (ctx, agent = null) => listJson(join(stateDir(ctx), "supervision", "permissions")).filter((p) => p.tool && (agent === null || p.agent === clean(agent))).sort((a, b) => a.at.localeCompare(b.at));

/** What an answer means. Only a plain yes opens anything; "yes, but…" is for the IDE to read. */
export function answerMeans(text) {
  const said = clean(text).replace(/[.!,]+$/, "").trim();
  if (said === clean(ANSWERS.task) || said === clean(ANSWERS.hour)) return "task";
  if (/^(?:allow(?: once)?|yes|ok|okay|sure|go ahead|s[ií]|dale|vale)$/.test(said)) return "once";
  if (/^(?:deny|no|nope|never|don'?t|do not)(?![\p{L}])/u.test(said)) return "denied";
  return "unclear";
}

/** What the IDE does with your answer. */
export function afterAnswer(p) {
  if (p?.state === "once") return `The user allowed “${p.title}” once. Make exactly the same call again now.`;
  if (p?.state === "task") return `The user allowed “${p.title}” ${p.taskId ? `for ${p.taskId}` : "for an hour"}. Make the call again.`;
  if (p?.state === "denied") return `The user said no to “${p.title}”. Don't do it another way.`;
  if (p?.state === "unclear") return `That isn't a plain yes, so “${p.title}” stays closed. Do what the user says.`;
  return "";
}

/** One card per question. The second of two equal calls finds the first one's. */
export function openPermission(ctx, { agent, key, now = Date.now(), ...what }) {
  const n = listPermissions(ctx, agent).filter((p) => p.key === key).length + 1;
  const id = `${fileKey(clean(agent))}-${key}-${n}`;
  const record = { id, agent: clean(agent), key, at: iso(now), state: "open", ...what };
  const created = createOnce(file(ctx, id), record);
  return { created, permission: created ? record : readPermission(ctx, id) };
}

export function settlePermission(ctx, { id, text, answerId = null, cancelled = false, now = Date.now() }) {
  const p = readPermission(ctx, id);
  if (!p || p.state !== "open") return p;
  const state = cancelled ? "cancelled" : answerMeans(text);
  const next = { ...p, state, said: snippet(text, 300), settledAt: iso(now), answerId, ...(state === "task" && !p.taskId ? { until: iso(now + HOUR) } : {}) };
  writeJson(file(ctx, id), next);
  return next;
}

/**
 * May `agent` do this now? `granted` uses up an "Allow once".
 * @param {(p: object) => boolean} spokenSince  did you write to this IDE after a no
 */
export function permissionFor(ctx, { agent, family, key, taskId = null, now = Date.now(), spokenSince = () => false }) {
  const mine = listPermissions(ctx, agent).reverse();
  if (mine.some((p) => p.state === "task" && p.family === family && (p.taskId ? p.taskId === taskId : Date.parse(p.until) > now))) return { state: "granted" };
  const same = mine.filter((p) => p.key === key);
  if (same.some((p) => p.state === "once" && now - Date.parse(p.settledAt) < ONCE_MS && firstTime(ctx, `used:${p.id}`, now))) return { state: "granted" };
  const open = same.find((p) => p.state === "open");
  if (open) return { state: "open", permission: open };
  const last = same[0];
  if (last && ["denied", "unclear"].includes(last.state) && now - Date.parse(last.settledAt) < HOUR && !spokenSince(last)) return { state: last.state, permission: last };
  return { state: "none" };
}
