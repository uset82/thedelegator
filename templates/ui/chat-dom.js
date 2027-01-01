/**
 * Building the page, and changing only what changed.
 *
 * Text always goes in as text: nothing an IDE writes can become part of the
 * page. Buttons say what they do in `data-act`, so a redraw never loses them.
 */

const SVG = "http://www.w3.org/2000/svg";
const DRAWN = new Set(["svg", "use", "rect", "line", "polyline", "polygon"]);
const HUMAN = "human";

/**
 * h("button", { class: "row", act: "open", id: "x" }, "Open")
 * `act` is what a click does, `key` tells two neighbours apart in a redraw,
 * and `data` goes with the action.
 */
export function h(tag, props, ...children) {
  const el = DRAWN.has(tag) ? document.createElementNS(SVG, tag) : document.createElement(tag);
  for (const [name, value] of Object.entries(props ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (name === "key" || name === "act") el.dataset[name] = value;
    else if (name === "data") for (const [k, v] of Object.entries(value)) (v ?? null) !== null && (el.dataset[k] = v);
    else el.setAttribute(name, value === true ? "" : String(value));
  }
  for (const child of children.flat(Infinity)) if (child || child === 0) el.append(child);
  return el;
}

export const icon = (name, cls = "") => h("svg", { class: `icon ${cls}`.trim(), "aria-hidden": "true", viewBox: "0 0 24 24" }, h("use", { href: `/ui/icons.svg#${name}` }));

/** The logo of an IDE in a white round frame; a letter for one we have no logo of. */
export function face({ ide = null, show = "", logo = null, logoSource = null, isHuman = false } = {}, cls = "") {
  if (ide === "all") return h("span", { class: `face plain ${cls}`.trim(), "aria-hidden": "true" }, icon("users"));
  if (ide === HUMAN || isHuman) {
    const avatar = [logo, logoSource].find((src) => typeof src === "string" && src.startsWith("/"));
    if (avatar) return h("span", { class: `face ${cls}`.trim(), "aria-hidden": "true" }, h("img", { src: avatar, alt: "" }));
    return h("span", { class: `face plain ${cls}`.trim(), "aria-hidden": "true" }, icon("user"));
  }
  const local = [logo, logoSource].find((src) => typeof src === "string" && src.startsWith("/"));
  const src = local || (ide ? `/ui/logos/${ide}.svg` : null);
  if (!src) return h("span", { class: `face plain ${cls}`.trim(), "aria-hidden": "true" }, show.trim()[0]?.toUpperCase() ?? "?");
  return h("span", { class: `face ${cls}`.trim(), "aria-hidden": "true" }, h("img", { src, alt: "" }));
}

const alike = (a, b) => a.nodeType === b.nodeType && a.nodeName === b.nodeName && a.dataset?.key === b.dataset?.key;

function sameAttributes(live, next) {
  for (const { name } of [...live.attributes]) if (!next.hasAttribute(name)) live.removeAttribute(name);
  for (const { name, value } of next.attributes) {
    if (live.getAttribute(name) === value) continue;
    live.setAttribute(name, value);
    // A field you are typing in keeps what you typed.
    if (name === "value" && live !== document.activeElement) live.value = value;
  }
}

/**
 * What is on the page under this id when it was made of the same, and a new
 * one if not. A long conversation is mostly the same at every look.
 */
export function keep(id, parts, make) {
  const madeOf = JSON.stringify(parts);
  const live = $(id);
  if (live?.madeOf === madeOf) return live;
  const el = make();
  el.madeOf = madeOf;
  return el;
}

/** Make `live` look like `next`, leaving alone what is the same already. */
export function morph(live, next) {
  if (!alike(live, next)) {
    live.replaceWith(next);
    return next;
  }
  live.madeOf = next.madeOf;
  if (live.nodeType !== Node.ELEMENT_NODE) {
    if (live.data !== next.data) live.data = next.data;
    return live;
  }
  sameAttributes(live, next);
  if (live.nodeName === "TEXTAREA") {
    if (live.defaultValue !== next.defaultValue) {
      live.defaultValue = next.defaultValue;
      if (live !== document.activeElement) live.value = next.defaultValue;
    }
    return live;
  }
  fill(live, [...next.childNodes]);
  if (live.nodeName === "SELECT" && live !== document.activeElement && live.value !== next.value) live.value = next.value;
  if (live.nodeName === "INPUT" && /^(?:checkbox|radio)$/.test(live.type)) live.checked = next.checked;
  return live;
}

/** The children of `live` become `nodes`. */
export function fill(live, nodes) {
  const byKey = new Map([...live.children].filter((c) => c.dataset.key).map((c) => [c.dataset.key, c]));
  let at = live.firstChild;
  for (const node of [nodes].flat(Infinity).filter(Boolean)) {
    const next = typeof node === "object" ? node : document.createTextNode(node);
    const key = next.dataset?.key;
    const twin = key ? byKey.get(key) : at && !at.dataset?.key && alike(at, next) ? at : null;
    if (!twin) {
      live.insertBefore(next, at);
      continue;
    }
    byKey.delete(key);
    if (twin === at) at = at.nextSibling;
    else live.insertBefore(twin, at);
    if (twin !== next) morph(twin, next);
  }
  while (at) {
    const after = at.nextSibling;
    at.remove();
    at = after;
  }
}

/**
 * The same for a part of the page that can hold the keyboard. A row that moved
 * keeps it. When the button you pressed is gone, you go on from there, not from
 * the top.
 */
export function fillPart(live, nodes) {
  const held = live.contains(document.activeElement) ? document.activeElement : null;
  fill(live, nodes);
  if (held && document.activeElement !== held) (held.isConnected ? held : live).focus({ preventScroll: true });
}

export const $ = (id) => document.getElementById(id);

/** A short CSS confetti burst from a Done card or chip, once per transition. */
export function doneBurst(el) {
  if (!el || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const burst = h("span", { class: "done-burst", "aria-hidden": "true" },
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => h("i", { class: `done-burst-piece done-burst-piece--${n}` })));
  el.append(burst);
  setTimeout(() => burst.remove(), 900);
}
