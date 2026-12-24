/**
 * How something was checked: the tool, what it looked at, and what it showed.
 * Answers, deliveries and decisions carry it, so nobody has to guess whether
 * a claim was looked up or made up. Kept here so nobody checks it twice.
 *
 *   .delegator/evidence/              what an answer said about how it was checked
 *   .delegator/supervision/uses/      which real tool ran on what, never its output
 */

import { createHash, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { containsSecret } from "./board.mjs";
import { fileKey, listJson, readJson, stateDir, writeJson } from "./store.mjs";

const oneLine = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const clean = (v) => String(v ?? "").trim().toLowerCase();
const iso = (now) => new Date(now).toISOString();
const NOTHING = /^(?:|not checked|unchecked|not verified|no|none|nothing|n\/a|-|…|\.\.\.)\.?$/i;
/** What an IDE looked at this long before its answer belongs to that answer. */
const SAME_WORK_MS = 60 * 60_000;
const FRESH_MS = 24 * 60 * 60_000;

/** { tool, source, result }, or null when it wasn't checked. A plain text counts as the result. */
export function cleanChecked(value) {
  if (!value || Array.isArray(value)) return null;
  const from = typeof value === "object" ? value : { result: value };
  if (containsSecret([from.tool, from.source, from.result].join("\n"))) throw new Error("Refused: `checked` appears to contain a secret.");
  const out = { tool: oneLine(from.tool, 60), source: oneLine(from.source, 300), result: oneLine(from.result, 600) };
  return Object.values(out).every((v) => NOTHING.test(v)) ? null : out;
}

// ── which tool ran on what ───────────────────────────────────────────────────

const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);

/** The same tool with the same input has the same key, whoever runs it. */
export const useKey = (tool, args = {}) => createHash("sha1").update(`${tool}\n${JSON.stringify(sorted(args))}`).digest("hex").slice(0, 16);

const TARGETS = ["url", "path", "file", "executable", "program", "package", "package_name", "target", "source", "query", "cdp_endpoint", "name"];

/** What a call looks at, in one short piece: a page without its query, a file, a program. */
export function targetOf(args = {}) {
  const words = [...TARGETS.map((k) => args?.[k]), ...Object.values(args ?? {})];
  const first = words.find((v) => typeof v === "string" && v.trim());
  if (!first) return "";
  let text = first.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      const { protocol, host, pathname } = new URL(text);
      text = `${protocol}//${host}${pathname}`;
    } catch {
      text = text.split(/[?#]/)[0];
    }
  }
  return containsSecret(text) ? "" : oneLine(text, 200);
}

const usesDir = (ctx) => join(stateDir(ctx), "supervision", "uses");
const useFile = (ctx, key) => join(usesDir(ctx), `${key}.json`);

/** `by` ran a real tool. Its output stays out of here: it can hold anything. */
export const noteUse = (ctx, { by, tool, source = "", key, taskId = null, now = Date.now() }) => writeJson(useFile(ctx, key), { key, by: clean(by), at: iso(now), tool, source, taskId, check: null });

// ── what it showed ───────────────────────────────────────────────────────────

const checksDir = (ctx) => join(stateDir(ctx), "evidence");
const readCheck = (ctx, id) => readJson(join(checksDir(ctx), `${id}.json`));

/** Keep what an answer said about how it was checked, with the tools that ran for it. */
export function saveCheck(ctx, { by, checked, messageId, taskId = null, now = Date.now() }) {
  if (!checked) return null;
  const mine = listJson(usesDir(ctx)).filter((u) => u.by === clean(by) && !u.check && now - Date.parse(u.at) < SAME_WORK_MS).sort((a, b) => a.at.localeCompare(b.at));
  const id = `${iso(now).replace(/[:.]/g, "-")}_${fileKey(clean(by))}_${randomUUID().slice(0, 6)}`;
  const record = { id, at: iso(now), by: clean(by), ...checked, taskId, messageId, uses: mine.slice(-20).map(({ tool, source }) => ({ tool, source })) };
  writeJson(join(checksDir(ctx), `${id}.json`), record);
  for (const u of mine) writeJson(useFile(ctx, u.key), { ...u, check: id });
  return record;
}

/** The last checks, newest first: all, or those of one task. */
export function recentChecks(ctx, { taskId = null, limit = 20 } = {}) {
  let names;
  try {
    names = readdirSync(checksDir(ctx)).filter((n) => n.endsWith(".json")).sort().reverse();
  } catch {
    return [];
  }
  const out = [];
  for (const name of names.slice(0, taskId ? 300 : limit)) {
    const check = readCheck(ctx, name.slice(0, -5));
    if (check && (!taskId || check.taskId === taskId)) out.push(check);
    if (out.length >= limit) break;
  }
  return out;
}

/** The checks by the message that carried them, for the chat. */
export const checksByMessage = (ctx, limit = 300) => new Map(recentChecks(ctx, { limit }).map((c) => [c.messageId, c]));

/** Somebody ran exactly this in the last day, and said what it showed: { by, at, check }. */
export function earlierUse(ctx, key, now = Date.now()) {
  const use = readJson(useFile(ctx, key));
  if (!use?.check || now - Date.parse(use.at) > FRESH_MS) return null;
  const check = readCheck(ctx, use.check);
  return check ? { by: use.by, at: use.at, check } : null;
}
