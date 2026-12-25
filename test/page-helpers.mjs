/**
 * A browser as small as possible, for the scripts in templates/ui: elements,
 * the place of the keyboard, clicks, and what the hub answers. It draws
 * nothing, so how a page looks still needs somebody who looks at it. Not a test
 * file itself: npm test runs test/*.test.mjs only.
 */

import { readFileSync } from "node:fs";

const UI = new URL("../templates/ui/", import.meta.url);
const NEVER_CLOSED = new Set(["img", "input", "link", "meta"]);

/** The page that is open. There is one at a time, like the `document` of its scripts. */
let doc = null;
let opened = 0;

class Part {
  parentNode = null;

  get nextSibling() {
    const all = this.parentNode?.childNodes ?? [];
    return all[all.indexOf(this) + 1] ?? null;
  }
  get isConnected() {
    return doc.documentElement.contains(this);
  }
  contains(other) {
    for (let at = other; at; at = at.parentNode) if (at === this) return true;
    return false;
  }
  /** What is taken out loses the keyboard, also when it is put in somewhere else right after. */
  remove() {
    if (!this.parentNode) return;
    if (this.contains(doc.activeElement)) doc.activeElement = doc.body;
    this.parentNode.childNodes.splice(this.parentNode.childNodes.indexOf(this), 1);
    this.parentNode = null;
  }
  replaceWith(next) {
    this.parentNode.insertBefore(next, this);
    this.remove();
  }
}

class Words extends Part {
  nodeType = 3;
  nodeName = "#text";

  constructor(data) {
    super();
    this.data = String(data);
  }
  get textContent() {
    return this.data;
  }
}

const dashed = (name) => `data-${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
/** One piece of a selector: a tag, #id, .class, [name] or [name="value"]. */
const PIECE = /([a-z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/gi;

class Element extends Part {
  nodeType = 1;
  childNodes = [];
  #attributes = new Map();
  #value = null;
  #checked = null;

  constructor(tag, drawn = false) {
    super();
    this.localName = tag;
    this.nodeName = drawn ? tag : tag.toUpperCase();
    const own = this.#attributes;
    this.dataset = new Proxy({}, {
      get: (_, name) => own.get(dashed(name)),
      set: (_, name, value) => Boolean(own.set(dashed(name), String(value))),
      deleteProperty: (_, name) => (own.delete(dashed(name)), true),
      ownKeys: () => [...own.keys()].filter((name) => name.startsWith("data-")).map((name) => name.slice(5).replace(/-./g, (c) => c[1].toUpperCase())),
      getOwnPropertyDescriptor: (_, name) => ({ value: own.get(dashed(name)), enumerable: true, configurable: true, writable: true }),
    });
  }

  // ── attributes ─────────────────────────────────────────────────────────────

  get attributes() {
    return [...this.#attributes].map(([name, value]) => ({ name, value }));
  }
  getAttribute(name) {
    return this.#attributes.get(name) ?? null;
  }
  setAttribute(name, value) {
    this.#attributes.set(name, String(value));
  }
  hasAttribute(name) {
    return this.#attributes.has(name);
  }
  removeAttribute(name) {
    this.#attributes.delete(name);
  }
  get id() {
    return this.getAttribute("id") ?? "";
  }
  get hidden() {
    return this.hasAttribute("hidden");
  }
  set hidden(on) {
    if (on) this.setAttribute("hidden", "");
    else this.removeAttribute("hidden");
  }
  get type() {
    return this.getAttribute("type") ?? "";
  }
  get classList() {
    const names = () => (this.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
    return {
      contains: (name) => names().includes(name),
      toggle: (name) => {
        const on = !names().includes(name);
        this.setAttribute("class", (on ? [...names(), name] : names().filter((n) => n !== name)).join(" "));
        return on;
      },
    };
  }

  // ── what is in it ──────────────────────────────────────────────────────────

  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get textContent() {
    return this.childNodes.map((node) => node.textContent).join("");
  }
  set textContent(say) {
    while (this.firstChild) this.firstChild.remove();
    this.append(say);
  }
  append(...nodes) {
    for (const node of nodes) this.insertBefore(node instanceof Part ? node : new Words(node), null);
  }
  insertBefore(node, at) {
    node.remove();
    this.childNodes.splice(at ? this.childNodes.indexOf(at) : this.childNodes.length, 0, node);
    node.parentNode = this;
  }

  // ── finding ────────────────────────────────────────────────────────────────

  matches(selector) {
    const [last, ...around] = selector.match(/(?:[^\s[]|\[[^\]]*\])+/g).reverse();
    const fits = (el, one) => [...one.matchAll(PIECE)].every(([, tag, id, cls, name, value]) => (tag ? el.localName === tag : id ? el.getAttribute("id") === id : cls ? el.classList.contains(cls) : value === undefined ? el.hasAttribute(name) : el.getAttribute(name) === value));
    if (!fits(this, last)) return false;
    let at = this.parentNode;
    return around.every((one) => {
      while (at && !fits(at, one)) at = at.parentNode;
      const found = at;
      at = at?.parentNode;
      return found;
    });
  }
  closest(selector) {
    for (let at = this; at; at = at.parentNode) if (at.matches(selector)) return at;
    return null;
  }
  querySelectorAll(selector) {
    return this.children.flatMap((el) => [...(el.matches(selector) ? [el] : []), ...el.querySelectorAll(selector)]);
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  // ── fields, and what you do with it ────────────────────────────────────────

  get value() {
    if (this.localName !== "select") return this.#value ?? this.getAttribute("value") ?? "";
    const options = this.querySelectorAll("option");
    return (options.find((o) => o.getAttribute("value") === this.#value) ?? options.find((o) => o.hasAttribute("selected")) ?? options[0])?.getAttribute("value") ?? "";
  }
  set value(value) {
    this.#value = String(value);
  }
  get checked() {
    return this.#checked ?? this.hasAttribute("checked");
  }
  set checked(on) {
    this.#checked = on;
  }
  get offsetParent() {
    return this.isConnected && !this.closest("[hidden]") ? this.parentNode : null;
  }
  focus() {
    if (this.offsetParent && !this.hasAttribute("disabled")) doc.activeElement = this;
  }
  click() {
    if (this.hasAttribute("disabled")) return;
    if (this.hasAttribute("download")) doc.files.push({ name: this.getAttribute("download"), file: doc.blobs.get(this.getAttribute("href")) });
    if (!this.isConnected) return;
    doc.send("click", this);
    if (this.type !== "radio" || this.checked) return;
    for (const other of doc.querySelectorAll(`[type="radio"][name="${this.getAttribute("name")}"]`)) other.checked = other === this;
    doc.send("change", this);
  }
}

/** Enough for our own pages: tags with their attributes, and text. */
function parse(html) {
  const top = new Element("html");
  let at = top;
  const read = html.replace(/<!--[\s\S]*?-->|<!doctype[^>]*>|<noscript>[\s\S]*?<\/noscript>/gi, "");
  for (const [, end, tag, attributes, say] of read.matchAll(/<(\/?)([a-z][\w-]*)([^>]*)>|([^<]+)/gi)) {
    if (say) at.append(say);
    else if (end) at = at.parentNode ?? top;
    else {
      const el = tag === "html" ? top : new Element(tag);
      for (const [, name, value = ""] of attributes.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) el.setAttribute(name, value);
      if (el === top) continue;
      at.append(el);
      if (!NEVER_CLOSED.has(tag)) at = el;
    }
  }
  return top;
}

function makeDocument(html) {
  const top = parse(html);
  const heard = [];
  const body = top.querySelector("body");
  return {
    documentElement: top,
    body,
    activeElement: body,
    visibilityState: "visible",
    createElement: (tag) => new Element(tag),
    createElementNS: (_, tag) => new Element(tag, true),
    createTextNode: (say) => new Words(say),
    getElementById: (id) => top.querySelector(`#${id}`),
    querySelectorAll: (selector) => top.querySelectorAll(selector),
    addEventListener: (type, fn) => heard.push([type, fn]),
    send: (type, target, more = {}) => heard.filter(([wanted]) => wanted === type).forEach(([, fn]) => fn({ type, target, ...more })),
    /** What was downloaded, and what the browser keeps under a blob: address. */
    files: [],
    blobs: new Map(),
  };
}

/** Gives back what puts everything as it was. */
function setGlobals(values) {
  const before = Object.keys(values).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  for (const [name, value] of Object.entries(values)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  return () => before.forEach(([name, was]) => (was ? Object.defineProperty(globalThis, name, was) : delete globalThis[name]));
}

const turn = () => new Promise((go) => setImmediate(go));

/** A hub with these token numbers, in a project where nothing else goes on. `usage` can be a function of the address, `more` is for Details. */
export const hubSays = (usage, more = {}) => (path) => {
  if (path.startsWith("/api/usage")) return typeof usage === "function" ? usage(path) : usage;
  if (path.startsWith("/api/chat")) return { command: "npx thedelegator", project: "demo", asks: [], team: { notice: null, members: [] }, people: {} };
  return { tasks: [], messages: 0, folders: [], ...more };
};

/**
 * Opens a page, and comes back when it has its first answers. `answer(path)` is
 * what the hub says: data, a Response, or an error that it throws. A TypeError
 * is what a browser gives when nobody is there.
 */
export async function openPage(t, name, answer) {
  const html = readFileSync(new URL(name, UI), "utf8");
  const [, script] = /<script type="module" src="\/ui\/([\w-]+\.js)">/.exec(html);
  const { setTimeout: later, fetch: outside } = globalThis;
  const timers = [];
  const page = { asked: [], every: null };
  let open = 0;

  async function hub(path, { signal } = {}) {
    if (!String(path).startsWith("/")) return outside(...arguments);
    page.asked.push(path);
    open++;
    try {
      const ended = new Promise((_, no) => signal?.addEventListener("abort", () => no(Object.assign(new Error("The wait was ended."), { name: "AbortError" }))));
      const said = await Promise.race([answer(path), ended]);
      const real = said instanceof Response;
      // The whole text, so that nothing is on its way any more when the page is called settled.
      const text = real ? await said.text() : JSON.stringify(said);
      return { ok: real ? said.ok : true, json: async () => JSON.parse(text) };
    } catch (err) {
      if (err instanceof TypeError || err.name === "AbortError") throw err;
      return { ok: false, json: async () => ({ error: err.message }) };
    } finally {
      open--;
    }
  }

  doc = makeDocument(html);
  const kept = new Map();
  const restore = setGlobals({
    document: doc,
    Node: { ELEMENT_NODE: 1 },
    localStorage: { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => void kept.set(key, value) },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    EventSource: class {},
    fetch: hub,
    setTimeout: (...args) => {
      timers.push(later(...args));
      return timers.at(-1);
    },
  });
  const { createObjectURL, revokeObjectURL } = URL;
  URL.createObjectURL = (blob) => {
    const at = `blob:${doc.blobs.size + 1}`;
    doc.blobs.set(at, blob);
    return at;
  };
  URL.revokeObjectURL = (at) => void doc.blobs.delete(at);
  t.after(async () => {
    await turn();
    timers.forEach((timer) => clearTimeout(timer));
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    restore();
  });

  /** Until nothing is asked any more. */
  page.settled = async () => {
    do await turn();
    while (open);
  };
  // The address makes the script a new one, so every test has a page from the start.
  const intervals = setGlobals({ setInterval: (fn) => void (page.every = fn) });
  await import(new URL(`${script}?page=${++opened}`, UI).href);
  intervals();
  await page.settled();

  const { getElementById: $, querySelectorAll, files } = doc;
  return Object.assign(page, {
    $,
    files,
    turn,
    all: querySelectorAll,
    /** The button, link or field with these words, or with this name for a screen reader. */
    named: (say) => ["button", "a", "input", "select"].flatMap((tag) => querySelectorAll(tag)).find((el) => (el.getAttribute("aria-label") ?? el.textContent) === say),
    /** The words of a table, line by line. */
    lines: (table) => querySelectorAll(`${table} tr`).map((tr) => tr.children.map((cell) => cell.textContent)),
    texts: (selector) => querySelectorAll(selector).map((el) => el.textContent),
    keyboard: () => doc.activeElement,
    press(el) {
      el.focus();
      el.click();
      return page.settled();
    },
    choose(field, value) {
      field.value = value;
      doc.send("change", field);
      return page.settled();
    },
    type(field, words) {
      field.focus();
      field.value = words;
      doc.send("input", field);
    },
    /** You go to another tab of the browser, or come back. */
    see(visible) {
      doc.visibilityState = visible ? "visible" : "hidden";
      doc.send("visibilitychange", doc);
      return page.settled();
    },
    /** What the page does again and again by itself, now. */
    again() {
      page.every();
      return page.settled();
    },
  });
}
