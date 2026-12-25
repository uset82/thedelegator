/**
 * What the chat, Details and Tokens have in common: asking the hub, what this
 * browser keeps, the look, the menu of a narrow window, and the short line that
 * says what happened.
 */

import { $ } from "./chat-dom.js";

export const kept = {
  get(name, or = "") {
    try {
      return localStorage.getItem(`delegator.${name}`) ?? or;
    } catch {
      return or;
    }
  },
  set(name, value) {
    try {
      localStorage.setItem(`delegator.${name}`, value);
    } catch {} // storage is off: it lasts until you close the page
  },
};

/** Reads when there is no `body`. A `signal` can end the wait. */
export async function hub(path, body, signal = null) {
  const res = await fetch(path, body === undefined ? { cache: "no-store", signal } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
  const said = await res.json().catch(() => ({ error: "The answer isn't readable." }));
  if (!res.ok) throw new Error(said.error ?? "That didn't work.");
  return said;
}

/** `soon` after everything the hub says, and the line on top when it stops answering. */
export function listen(soon) {
  const live = new EventSource("/api/events");
  live.onmessage = soon;
  live.onopen = soon;
  live.onerror = () => ($("offline").hidden = false);
}

const dark = matchMedia("(prefers-color-scheme: dark)");
/** Light, dark, or "" for like this PC. */
export const look = {
  chosen: kept.get("look"),
  get dark() {
    return this.chosen ? this.chosen === "dark" : dark.matches;
  },
  choose(which) {
    this.chosen = which;
    kept.set("look", which);
    if (which) document.documentElement.dataset.theme = which;
    else delete document.documentElement.dataset.theme;
  },
  follow: (again) => dark.addEventListener("change", again),
};

/** In a narrow window the strip and the list are a menu. */
export function menu() {
  const open = document.body.classList.toggle("menu");
  const back = [...document.querySelectorAll('.only-narrow[data-act="menu"]')].find((b) => b.offsetParent);
  back?.setAttribute("aria-expanded", String(open));
  (open ? $("strip").querySelector("a") : back)?.focus();
}

let timer = null;
export function toast(say) {
  if (!say) return;
  $("toast").textContent = say;
  $("toast").hidden = false;
  clearTimeout(timer);
  timer = setTimeout(() => ($("toast").hidden = true), 6000);
}

export const copy = (words) => navigator.clipboard.writeText(words).then(() => toast("Copied"), () => toast("The browser didn't allow it. Select the text and copy it."));
