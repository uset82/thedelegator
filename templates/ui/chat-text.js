/**
 * What an IDE wrote, taken apart: paragraphs, lists, code, tables, links.
 *
 * `read` gives plain data and touches no page, so it can be tested alone.
 * `draw` turns that data into elements. Neither ever reads HTML: tags in a
 * message show up as the characters they are.
 */

import { h, icon } from "./chat-dom.js";

// ── inside a line ────────────────────────────────────────────────────────────

// Stars and lines of a file pattern, like src/** or *.mjs, are part of its name.
const PIECES = [
  /(?<ticks>`{1,3})(?<code>[^`](?:.{0,1000}?[^`])?)\k<ticks>(?!`)/,
  /(?<![\w*/])\*\*(?<bold>[^\s*/.,;:)](?:.{0,1000}?[^\s*])?)\*\*(?!\*)/,
  /(?<![\w*/])\*(?<slant>[^\s*/.,;:)](?:[^*]{0,500}?[^\s*])?)\*(?![\w*])/,
  /(?<![\w/])_(?<slant2>[^\s_](?:[^_]{0,500}?[^\s_])?)_(?![\w/])/,
  /\[(?<words>[^\]]{1,300})\]\((?<to>https?:\/\/[^\s)]{1,2000})\)/,
  /(?<bare>https?:\/\/[^\s<>"'`]{1,2000})/,
];
const PIECE = new RegExp(PIECES.map((p) => p.source).join("|"), "gs");

/** A full stop or a closing bracket after an address belongs to the sentence. */
function endOf(url) {
  let end = url.replace(/[.,;:!?*_]+$/, "");
  while (/[)\]]$/.test(end) && (end.match(/[)\]]/g)?.length ?? 0) > (end.match(/[([]/g)?.length ?? 0)) end = end.slice(0, -1).replace(/[.,;:!?]+$/, "");
  return end;
}

/** @returns {({ text: string } | { code: string } | { bold: object[] } | { slant: object[] } | { link: string, words: string })[]} */
export function readLine(text) {
  const out = [];
  let from = 0;
  const plain = (s) => s && out.push({ text: s });
  for (const m of text.matchAll(PIECE)) {
    const g = m.groups;
    if (m.index < from) continue;
    plain(text.slice(from, m.index));
    from = m.index + m[0].length;
    if (g.code !== undefined) out.push({ code: g.code.replace(/^ (.*\S.*) $/s, "$1") });
    else if (g.bold !== undefined) out.push({ bold: readLine(g.bold) });
    else if (g.slant !== undefined || g.slant2 !== undefined) out.push({ slant: readLine(g.slant ?? g.slant2) });
    else if (g.to) out.push({ link: g.to, words: g.words });
    else {
      const url = endOf(g.bare);
      out.push({ link: url, words: url });
      from = m.index + url.length;
    }
  }
  plain(text.slice(from));
  return out;
}

// ── lines together ───────────────────────────────────────────────────────────

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/;
const HEAD = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const ITEM = /^(\s*)(?:[-*•+]|(\d{1,4})[.)])\s+(\S.*)$/;
/** A box to tick, as plans have them. */
const TICK = /^\[([ xX])\]\s+(?=\S)/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const RULE = /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const COLUMNS = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const cells = (line) => line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim().replaceAll("\\|", "|"));
const starts = (line) => !line.trim() || FENCE.test(line) || HEAD.test(line) || ITEM.test(line) || QUOTE.test(line) || RULE.test(line);

/** @returns {object[]}  blocks: { kind: "text" | "head" | "list" | "code" | "quote" | "table" | "rule", … } */
export function read(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").replace(/\t/g, "  ").split("\n");
  const out = [];
  let n = 0;
  while (n < lines.length) {
    const line = lines[n];
    const fence = FENCE.exec(line);
    const item = ITEM.exec(line);
    if (!line.trim()) n++;
    else if (fence) {
      const body = [];
      for (n++; n < lines.length && !lines[n].trim().startsWith(fence[1]); n++) body.push(lines[n]);
      n++;
      out.push({ kind: "code", text: body.join("\n") });
    } else if (HEAD.test(line)) {
      const [, marks, words] = HEAD.exec(line);
      out.push({ kind: "head", level: marks.length, line: words.replace(/^\*\*(.*)\*\*$/, "$1") });
      n++;
    } else if (RULE.test(line)) {
      out.push({ kind: "rule" });
      n++;
    } else if (item) {
      const list = { kind: "list", items: [] };
      const sameList = (m) => m && (m[1].length >= 2 || Boolean(m[2]) === Boolean(item[2]));
      for (let m = item; sameList(m); m = n < lines.length ? ITEM.exec(lines[n]) : null) {
        let words = m[3];
        for (n++; n < lines.length && !starts(lines[n]) && /^\s+/.test(lines[n]); n++) words += `\n${lines[n].trim()}`;
        const tick = TICK.exec(words);
        list.items.push({ deep: Math.min(3, Math.floor(m[1].length / 2)), number: m[2] ? Number(m[2]) : null, line: tick ? words.slice(tick[0].length) : words, ...(tick && { done: tick[1] !== " " }) });
        // One empty line between two items doesn't end the list.
        if (n + 1 < lines.length && !lines[n].trim() && ITEM.test(lines[n + 1])) n++;
      }
      out.push(list);
    } else if (QUOTE.test(line)) {
      const body = [];
      for (; n < lines.length && QUOTE.test(lines[n]); n++) body.push(QUOTE.exec(lines[n])[1]);
      out.push({ kind: "quote", line: body.join("\n").trim() });
    } else if (line.includes("|") && n + 1 < lines.length && COLUMNS.test(lines[n + 1]) && cells(line).length === cells(lines[n + 1]).length) {
      const table = { kind: "table", head: cells(line), rows: [] };
      for (n += 2; n < lines.length && lines[n].includes("|"); n++) table.rows.push(table.head.map((_, i) => cells(lines[n])[i] ?? ""));
      out.push(table);
    } else {
      const body = [line.trim()];
      for (n++; n < lines.length && !starts(lines[n]) && !(lines[n].includes("|") && COLUMNS.test(lines[n + 1] ?? "")); n++) body.push(lines[n].trim());
      out.push({ kind: "text", line: body.join("\n") });
    }
  }
  return out;
}

// ── long messages ────────────────────────────────────────────────────────────

const LONG = 1300;
const SHORT = 800;
const LINE = 45;

const lengthOf = (b) => {
  if (b.kind === "list") return b.items.reduce((sum, i) => sum + Math.max(i.line.length, LINE), 0);
  if (b.kind === "table") return b.rows.reduce((sum, r) => sum + Math.max(r.join(" ").length, LINE), LINE);
  const text = b.text ?? b.line ?? "";
  return Math.max(text.length, text.split("\n").length * LINE);
};

/** The beginning of a long message, cut where it hurts least, or null when it isn't long. */
export function shorten(blocks) {
  if (blocks.reduce((sum, b) => sum + lengthOf(b), 0) <= LONG) return null;
  const out = [];
  let left = SHORT;
  for (const b of blocks) {
    const size = lengthOf(b);
    if (size <= left) {
      out.push(b);
      left -= size;
      continue;
    }
    const lines = Math.max(1, Math.floor(left / LINE));
    if (b.kind === "code") out.push({ ...b, text: b.text.split("\n").slice(0, lines).join("\n") });
    else if (b.kind === "list") out.push({ ...b, items: b.items.slice(0, Math.max(1, Math.floor(left / Math.max(LINE, size / b.items.length)))) });
    else if (b.kind === "table") out.push({ ...b, rows: b.rows.slice(0, lines) });
    else if (left > LINE * 3) out.push({ ...b, line: `${b.line.slice(0, left).replace(/\s+\S*$/, "")}…` });
    break;
  }
  return out;
}

// ── what the page says about a wake ──────────────────────────────────────────

/** How the hub names the way a wake went, for the toast. Old receipts show as SkyWake. */
function wakeVia(tier) {
  const t = String(tier ?? "").trim().toLowerCase();
  if (!t) return "";
  if (t.includes("opensky") || ["skywake", "sky-wake", "skywake-win32", "tier-3", "tier3", "win32", "uia"].includes(t)) return " via SkyWake";
  if (["pure-code", "purecode", "tier-2", "tier2", "ide-wake"].includes(t)) return " via code";
  if (["codex-app-server", "codex"].includes(t)) return " via Codex app-server";
  return ` via ${t}`;
}

/**
 * What a "Wake now" or "Show me" answer honestly means.
 *
 * Show me only claims a flight when the hub says the pointer flew (`flew` or
 * `pointerFlown` is true). Without a pointer it says what really happened: the
 * hub's `detail` when there is one, otherwise plain words. "Wake now" reports
 * the wake itself and never calls it a flight.
 *
 * @param {string} show  the member's name as the page shows it
 * @param {object} said  the answer of POST /api/chat/wake
 * @param {{ dryRun?: boolean, demo?: boolean, helpFor?: (reason: string) => string }} [options]
 */
export function wakeSaid(show, said, { dryRun = false, demo = false, helpFor = () => "" } = {}) {
  const result = said?.result ?? said ?? {};
  const state = String(result.state ?? result.status ?? "").toLowerCase();
  const tier = result.tier ?? said?.tier;
  const reasonSay = typeof result.reasonSay === "string" ? result.reasonSay : "";
  const help = result.reason ? String(helpFor(result.reason) ?? "") : "";
  const why = reasonSay ? `: ${reasonSay[0].toLowerCase()}${reasonSay.slice(1)}` : "";
  if (dryRun || said?.dryRun) return `Test only: ${show} would be woken${wakeVia(tier)}`;
  if (demo || result.demo || state === "demo") {
    if (result.ok === false || ["failed", "deferred"].includes(state)) return `Show me didn't finish for ${show}${why}${help ? `. ${help}` : ""}`;
    if (result.flew === true || result.pointerFlown === true) return `${show} is flying its pointer`;
    const detail = [result.detail, result !== said ? said?.detail : null].find((d) => typeof d === "string" && d.trim());
    return detail ? detail.trim() : `${show} got there, but no pointer was drawn`;
  }
  if (state === "verified_awake" || state === "verified") return `${show} is awake`;
  if (state === "sent" || state === "sending") return `Wake sent to ${show}${wakeVia(tier)} (awaiting reply)`;
  if (state === "failed") return `Couldn't wake ${show}${why}${help ? `. ${help}` : ""}`;
  if (state === "deferred") return `Wake for ${show} is waiting${why}${help ? `. ${help}` : ""}`;
  return `${show} is reading its messages`;
}

// ── on the page ──────────────────────────────────────────────────────────────

/** A link says where it goes, so nobody is sent to a place they can't see. */
function link({ link: to, words }) {
  const same = words === to || words.replace(/\/$/, "") === to.replace(/^https?:\/\//, "").replace(/\/$/, "");
  const a = h("a", { href: to, target: "_blank", rel: "noopener noreferrer" }, words);
  return same ? a : [a, h("span", { class: "address" }, ` (${to})`)];
}

/** @param {(text: string) => { start: number, end: number }[]} find  who is named with @ */
function pieces(list, find) {
  return list.map((p) => {
    if (p.code !== undefined) return h("code", null, p.code);
    if (p.bold) return h("strong", null, pieces(p.bold, find));
    if (p.slant) return h("em", null, pieces(p.slant, find));
    if (p.link) return link(p);
    const out = [];
    let from = 0;
    for (const { start, end } of find(p.text)) {
      out.push(p.text.slice(from, start), h("span", { class: "named" }, p.text.slice(start, end)));
      from = end;
    }
    return [...out, p.text.slice(from)];
  });
}

const broken = (text, find) => pieces(readLine(text), find);

const ticked = (done) => [icon(done ? "circle-check" : "circle-dashed", done ? "is-done" : "is-waiting"), h("b", { class: "unseen" }, done ? "Done: " : "Open: ")];

/** @param {string} head  what a heading is on the page: a bold line in a message, a real heading in a document */
export function draw(blocks, find = () => [], head = "p") {
  return blocks.map((b) => {
    if (b.kind === "head") return h(head, { class: `text-head level-${b.level}` }, broken(b.line, find));
    if (b.kind === "code") return h("pre", { tabindex: "0" }, h("code", null, b.text));
    if (b.kind === "rule") return h("hr");
    if (b.kind === "quote") return h("blockquote", null, broken(b.line, find));
    if (b.kind === "table")
      return h("div", { class: "table", tabindex: "0" }, h("table", null, h("thead", null, h("tr", null, b.head.map((c) => h("th", { scope: "col" }, broken(c, find))))), h("tbody", null, b.rows.map((r) => h("tr", null, r.map((c) => h("td", null, broken(c, find))))))));
    if (b.kind === "list") {
      const ordered = b.items[0].number !== null;
      return h(ordered ? "ol" : "ul", null, b.items.map((i) => h("li", { class: [i.done !== undefined && "tick", i.deep && `deep-${i.deep}`].filter(Boolean).join(" ") || null, value: ordered && i.number !== null ? i.number : null }, i.done !== undefined && ticked(i.done), broken(i.line, find))));
    }
    return h("p", null, broken(b.line, find));
  });
}
