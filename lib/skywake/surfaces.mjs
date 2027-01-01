/**
 * Approved views: the only places where an IDE may hold and drag, and the only way
 * into a page that is part of an IDE's window. docs/skywake-flying.md is the
 * contract, docs/skywake.md says what the hands get and give.
 *
 * The list is the user's: no IDE puts anything on it. An entry is either one page of
 * this computer in one program, or the whole window of a program. A list that can't
 * be read approves nothing, and what the hands can't prove doesn't count.
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { sameProject } from "../consent.mjs";
import { isLoopback } from "../security.mjs";
import { readJson, stateDir, writeJson } from "../store.mjs";
import { browserOf, isEditor, neverPage, neverWindow } from "./rules.mjs";

const NAME = /^[a-z0-9][a-z0-9-]{0,29}$/;
export const viewsFile = (ctx) => join(stateDir(ctx), "skywake-views.json");

/** What an IDE calls a view: `view:balloons` stands where else the number of a window does. */
export const handleOf = (view) => `view:${view.name}`;
export const isHandle = (text) => /^view:/.test(String(text ?? ""));

/** The address of a page of this computer, without what may change behind it. Null for everything else. */
export function pageOf(address) {
  try {
    const url = new URL(String(address));
    const local = ["http:", "https:"].includes(url.protocol) && isLoopback(url.hostname) && !url.username && !url.password;
    return local ? url.origin + url.pathname : null;
  } catch {
    return null;
  }
}

/** Exactly this program. "blender" doesn't mean "blender-tools". */
const plain = (program) => String(program ?? "").trim().toLowerCase().replace(/\.(?:exe|app)$/, "");
export const showsView = (view, { program }) => plain(program) === plain(view.program);
/** What the yes is for. Another page or program under the same name is another view, and no yes goes over to it. */
export const bindingOf = (view) => [view.name, plain(view.program), view.page ?? "the whole window"].join(" | ");

/** Why this is no view, or null. What somebody wrote into the file by hand has to pass here, too. */
function whyNot({ name, program, page }, home) {
  if (!NAME.test(name ?? "")) return "Give it a short name of small letters, digits and “-”, like “balloons”.";
  if (typeof program !== "string" || !plain(program) || /[\\/:*?"<>|]/.test(program)) return "Say which program shows it, like “msedge” or “blender”. Not a path.";
  const closed = neverWindow({ program, title: "" });
  if (page === null) return closed ?? (browserOf(program) ? "A browser shows any page. Approve the one that is meant, with its address." : null);
  if (!page || pageOf(page) !== page) return "Only one page of this computer can be a view, like http://127.0.0.1:4181/.";
  return neverPage(page, [], home) ?? (isEditor(program) ? null : closed);
}

/** What the user has approved in this project. */
export function readViews(ctx) {
  const list = readJson(viewsFile(ctx))?.views;
  return Array.isArray(list) ? list.filter((v) => v && !whyNot(v) && sameProject(v.project, ctx.repoRoot)) : [];
}
export const viewNamed = (ctx, handle) => readViews(ctx).find((v) => handleOf(v) === handle) ?? null;
/** Is this whole window approved? An approved page in it says nothing about the rest. */
export const viewOfWindow = (ctx, win) => readViews(ctx).find((v) => v.page === null && showsView(v, win)) ?? null;

/**
 * Only for the user's own click or command: the caller makes sure of that.
 * @param {{ name: string, program: string, page?: string|null, home?: object, by?: string }} view
 */
export function allowView(ctx, { name, program, page = null, home = undefined, by = "human", now = Date.now() }) {
  // An address that can't be one is "", not null: that would mean the whole window.
  const given = { name, program: typeof program === "string" ? program.trim() : program, page: page === null ? null : (pageOf(page) ?? "") };
  const wrong = whyNot(given, home);
  if (wrong) throw new Error(wrong);
  if (existsSync(viewsFile(ctx)) && !readJson(viewsFile(ctx))) throw new Error(`The list of views can't be read, so nothing was changed: ${viewsFile(ctx)}`);
  const view = { ...given, project: resolve(ctx.repoRoot), at: new Date(now).toISOString(), by: String(by).slice(0, 40) };
  writeJson(viewsFile(ctx), { version: 1, views: [...readViews(ctx).filter((v) => v.name !== name), view] });
  return view;
}

/** Takes it off the list again. False when it wasn't on it. */
export function forbidView(ctx, name) {
  const views = readViews(ctx);
  const rest = views.filter((v) => v.name !== name);
  if (rest.length < views.length) writeJson(viewsFile(ctx), { version: 1, views: rest });
  return rest.length < views.length;
}

// ── what the hands have to prove ─────────────────────────────────────────────

const isPlace = (place) => Array.isArray(place) && place.length === 4 && place.every(Number.isFinite) && place[2] > 0 && place[3] > 0;
const liesIn = (a, b) => a[0] >= b[0] && a[1] >= b[1] && a[0] + a[2] <= b[0] + b[2] && a[1] + a[3] <= b[1] + b[3];

/**
 * Is this answer to a look really about that view? It has to name the page by its own
 * address, say where it ends and how big the system draws it, and hold nothing that
 * sticks out of it, not by a pixel: a button beside the page can reach into it.
 * Anything else is null, and then nobody reads the answer: hands that don't know
 * views give the whole window.
 */
export function provenView(view, { surface, controls = [] }) {
  const { document = null, place, dpi } = surface ?? {};
  if (!surface || !isPlace(place) || !(Number.isFinite(dpi) && dpi > 0)) return null;
  if (view.page === null ? document !== null : pageOf(document) !== view.page) return null;
  if (view.page !== null && !controls.every((c) => isPlace(c.place) && liesIn(c.place, place))) return null;
  return { name: view.name, program: view.program, page: view.page, document, place: [...place], dpi };
}

/** Do fractions of it still mean the same? It may have moved, but not changed. */
export const sameView = (a, b) => Boolean(a && b) && bindingOf(a) === bindingOf(b) && a.document === b.document && a.dpi === b.dpi && a.place[2] === b.place[2] && a.place[3] === b.place[3];

/** The view as a control of its own, so a gesture can begin anywhere in it. The hands know it by this id. */
export const areaOf = ({ name, place }) => ({ id: "view", role: "view", name, hint: "", key: "", value: "", place, on: true, focused: false, secret: false, can: ["press", "scroll"] });
