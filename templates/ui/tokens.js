/**
 * Tokens: how many each IDE used, and for which task.
 *
 * It is a page of Details with a refresh of its own. The numbers come from
 * /api/usage, and what they mean in words is in tokens-words.js. Whatever is
 * drawn again keeps its elements, so the keyboard and the scroll stay.
 */

import { $, face, fill, fillPart, h, icon } from "./chat-dom.js";
import { clock, detailsList, lookButton, menuButton, pick, segments, state, strip } from "./chat-screens.js";
import { hub, listen, look, menu, toast } from "./common.js";
import { METRICS, capital, csv, doubts, find, notices, num, period, remark, seen, since, sorted, sourceSay, sum, taskName, whenSay } from "./tokens-words.js";

const EVERY_MS = 15_000;
const LATE_MS = 30_000;

const ui = {
  section: "details",
  view: "tokens",
  /** So many days, with today as the last one. 0 is all of them. */
  days: 0,
  /** The PC you look at, "" for all of them. */
  pc: "",
  /** What you look for in the tasks. */
  words: "",
  sort: { by: "total", ide: null, down: true },
  /** The tasks that show what their number is made of. */
  open: new Set(),
  get dark() {
    return look.dark;
  },
};

/** What the hub said last: the team as the chat has it, the whole of Details, and the numbers with the days they are for. */
let v = null;
let all = null;
let data = null;
/** Why the last look at the numbers failed, and if the ones from before it are for other days. */
let trouble = "";
let other = false;

const teammate = (name) => v?.people[name] ?? { show: name, ide: null };
/** An IDE in the numbers. One that left the team isn't in the chat any more, so its name comes with them. */
const person = (name) => data.people?.[name] ?? teammate(name);
const titleOf = (id) => {
  const title = all?.tasks.find((t) => t.id === id)?.title;
  return title && title !== id ? title : null;
};

// ── one number ───────────────────────────────────────────────────────────────

const unseen = (say) => h("b", { class: "unseen" }, say);
const none = () => h("td", { class: "num" }, h("span", { class: "sub", "aria-hidden": "true" }, "–"), unseen("not known"));

/** A number that isn't sure has a mark, and says why to who points at it or can't see it. The marks are outside the column, so the digits line up. */
function cell(stats, metric = "totalTokens") {
  const n = stats?.[metric] ?? null;
  if (n === null) return none();
  const about = metric === "totalTokens" ? doubts(stats) : "";
  return h("td", { class: "num", title: about ? capital(about) : null }, about && stats.estimatedTokens > 0 && "≈", num(n), about && stats.coverage === "partial" && h("span", { class: "part", "aria-hidden": "true" }, "*"), about && unseen(`, ${about}`));
}

// ── the total, and what to know about it ─────────────────────────────────────

const SPAN = { 0: "All tokens", 1: "Tokens today" };

function total(view) {
  const { totals } = view;
  const of = (n, what) => (n === null ? `How many ${what} isn't known` : `${n ? num(n) : "None"} of them ${what}`);
  const part = (say, n, ...more) => h("div", null, h("dt", null, say), h("dd", { class: "big" }, n === null ? "–" : num(n)), h("dd", { class: "sub" }, more));
  return h(
    "dl",
    { class: "card total", key: "total" },
    part(`${SPAN[data.days] ?? `Tokens in ${data.days} days`}${view.pc ? ` on ${view.pc}` : ""}`, totals.totalTokens, capital(doubts(totals) || "measured")),
    part("Tokens in", totals.inputTokens, of(totals.cachedInputTokens, "from the cache")),
    part("Tokens out", totals.outputTokens, of(totals.reasoningOutputTokens, "for thinking")),
  );
}

const notes = (list) => list.length > 0 && h("ul", { class: "notes", key: "notes" }, list.map(({ how, words }) => h("li", { class: "fact", key: words }, how === "info" ? icon("info-circle", "is-waiting") : state(how), h("span", null, words))));

function nothing(view) {
  const where = view.pc ? ` on ${view.pc}` : "";
  // When it doesn't read the logs, the note below says so.
  const why = data.days ? `Nothing was measured ${data.days === 1 ? "so far" : "on these days"}.` : view.collector !== null && "TheDelegator counts them from the logs of your IDEs. They show up here by themselves.";
  return h(
    "div",
    { class: "nothing", key: "nothing" },
    h("h2", null, `No tokens ${data.days ? "" : "counted "}${since(data.days)}${where}`),
    why && h("p", null, why),
    data.days > 0 && h("button", { type: "button", class: "button", act: "everything" }, "Show the whole project"),
  );
}

// ── who used them ────────────────────────────────────────────────────────────

/** Its part of the total, as a line and as a number. */
function share(stats, totals) {
  const n = stats.totalTokens ?? null;
  if (n === null || !totals.totalTokens) return none();
  const percent = (100 * n) / totals.totalTokens;
  return h("td", { class: "num share" }, h("svg", { "aria-hidden": "true" }, h("rect", { width: `${percent.toFixed(1)}%`, height: "100%", rx: 3 })), h("span", null, percent > 0 && percent < 0.1 ? "<0.1%" : `${percent.toFixed(1)}%`));
}

/** One line per IDE or per PC: its tokens, its part of the total, and where they come from. */
function shares(label, first, last, rows, totals) {
  return h(
    "div",
    { class: "card numbers shares", tabindex: "0", role: "region", "aria-label": label },
    h(
      "table",
      null,
      h("thead", null, h("tr", null, h("th", { scope: "col" }, first), ["Total", "Share", "Tokens in", "Tokens out"].map((say) => h("th", { scope: "col", class: "num" }, say)), h("th", { scope: "col" }, last))),
      h("tbody", null, rows.map(({ key, pic, name, more, stats, from }) => h("tr", { key }, h("th", { scope: "row" }, h("span", { class: "log-who" }, pic, h("span", null, name, more && h("small", null, more)))), cell(stats), share(stats, totals), cell(stats, "inputTokens"), cell(stats, "outputTokens"), h("td", { class: "sub" }, from)))),
    ),
  );
}

function perIde(view) {
  const rows = view.agents.map((a) => ({ key: a.agent, pic: face(person(a.agent), "small"), name: person(a.agent).show, more: remark(a, data.days), stats: a, from: h("span", { title: (a.sources ?? []).join(", ") || null }, sourceSay(a)) }));
  return h("section", { key: "ides", "aria-labelledby": "ides" }, h("h2", { id: "ides" }, "Per IDE", h("small", null, `${view.counted} of ${view.team} in the team have numbers`)), shares("Tokens per IDE", "IDE", "Source", rows, view.totals));
}

/** Only when two PCs work on the project, and you look at both. */
function perPc(view) {
  const synced = (d) => (d.local ? "This PC" : !d.lastSync ? "Hasn't sent any yet" : `${d.stale ? "Old, sent" : d.pending ? "Not all sent, last" : "Sent"} ${whenSay(d.lastSync)}`);
  const rows = data.devices.map((d) => ({ key: d.deviceId, pic: h("span", { class: "face small plain" }, icon("device-desktop")), name: d.deviceId, more: capital(doubts(d.totals)), stats: d.totals, from: synced(d) }));
  return h("section", { key: "pcs", "aria-labelledby": "pcs" }, h("h2", { id: "pcs" }, "Per PC"), shares("Tokens per PC", "PC", "Numbers", rows, view.totals));
}

// ── for which task ───────────────────────────────────────────────────────────

const shown = (view) => sorted(find(view.tasks, ui.words, titleOf), ui.sort);

function column(by, say, ide = null) {
  const here = ui.sort.by === by && ui.sort.ide === ide;
  return h("th", { scope: "col", class: by === "task" ? null : "num", key: `${by}-${ide ?? ""}`, "aria-sort": here ? (ui.sort.down ? "descending" : "ascending") : null }, h("button", { type: "button", class: "sort", act: "sort", data: { by, ide } }, ide && face(person(ide), "small"), h("span", null, say), here && icon("chevron-down")));
}

/** What the number of a task is made of, under the columns of the IDEs. */
function madeOf(task, view) {
  const row = (say, one, cls = null) => h("tr", { class: `made ${cls ?? ""}`.trim(), key: say }, h("th", { scope: "row" }, say), one(task), view.agents.map((a) => one(task.agents?.[a.agent])));
  const empty = () => h("td", { class: "num" });
  const title = titleOf(task.taskId);
  const said = [
    task.taskId === null && "The IDE didn't say what these tokens were for, and it had no task open, or more than one.",
    task.inferredTokens > 0 && `The IDE didn't name this task${task.inferredTokens === task.totalTokens ? "" : ` for ${num(task.inferredTokens)} of the tokens`}. TheDelegator worked it out from the time.`,
    task.lastAt && `Last counted ${whenSay(task.lastAt)}.`,
  ].filter(Boolean);
  return [
    METRICS.map(([metric, say]) => row(say, (stats) => ((stats?.totalTokens ?? null) === null ? empty() : cell(stats, metric)))),
    row("Source", (stats) => (stats === task || !stats?.sources?.length ? empty() : h("td", { class: "num", title: stats.sources.join(", ") }, sourceSay(stats))), "words"),
    (title || said.length > 0) && h("tr", { class: "made about", key: "about" }, h("td", { colspan: view.agents.length + 2 }, title && h("p", null, h("b", null, title)), said.length > 0 && h("p", null, said.join(" ")))),
  ];
}

function taskRow(task, view) {
  const id = task.taskId ?? "";
  const open = ui.open.has(id);
  return h(
    "tbody",
    { key: `task-${id}`, class: open ? "open" : null },
    h(
      "tr",
      null,
      h("th", { scope: "row" }, h("button", { type: "button", class: "task-name", act: "toggle", data: { task: id }, "aria-expanded": String(open) }, icon("chevron-down", "turns"), h("span", null, taskName(task), titleOf(task.taskId) && h("small", null, titleOf(task.taskId))))),
      cell(task),
      view.agents.map((a) => cell(task.agents?.[a.agent])),
    ),
    open && madeOf(task, view),
  );
}

function perTask(view) {
  const tasks = shown(view);
  const some = Boolean(ui.words);
  return h(
    "section",
    { key: "tasks", "aria-labelledby": "tasks" },
    h(
      "div",
      { class: "over-table" },
      h("h2", { id: "tasks" }, "Per task", h("small", null, some ? `${num(tasks.length)} of ${num(view.tasks.length)}` : num(view.tasks.length))),
      h("label", { class: "search" }, icon("search"), h("input", { id: "search", type: "search", value: ui.words, placeholder: "Find a task", "aria-label": "Find a task", autocomplete: "off", spellcheck: "false" })),
      h("button", { type: "button", class: "button", act: "csv", disabled: !tasks.length }, icon("download"), "Export CSV"),
    ),
    !tasks.length
      ? h("p", { class: "card hint", key: "none" }, some ? `No task says “${ui.words}”.` : `No tasks ${since(data.days)}.`)
      : h(
          "div",
          { class: "card numbers matrix", tabindex: "0", role: "region", "aria-label": "Tokens per task and IDE", key: "matrix" },
          h(
            "table",
            null,
            h("thead", null, h("tr", null, column("task", "Task"), column("total", "Total"), view.agents.map((a) => column("ide", person(a.agent).show, a.agent)))),
            tasks.map((task) => taskRow(task, view)),
            h("tfoot", null, h("tr", null, h("th", { scope: "row" }, some ? "These tasks" : "All tasks"), cell(some ? sum(tasks) : view.totals), view.agents.map((a) => cell(some ? sum(tasks, a.agent) : a)))),
          ),
        ),
    tasks.length > 0 && h("p", { class: "help" }, "Open a task to see what its number is made of. * was measured in part, ≈ has an estimate in it, and – means that nobody knows. The total is tokens in and tokens out. The cache and the thinking are already in them."),
    tasks.length > 0 && h("p", { class: "help" }, "The IDE says which task it works on. When it doesn't, the tokens go to the only task it had open then.", view.totals.inferredTokens > 0 && ` That is so for ${num(view.totals.inferredTokens)} of them.`),
  );
}

// ── the page ─────────────────────────────────────────────────────────────────

const DAYS = [["1", "Today"], ["7", "7 days"], ["30", "30 days"], ["0", "All"]];

function report() {
  const view = seen(data, ui.pc);
  ui.pc = view.pc;
  // An IDE can leave the team while you look at its column.
  if (ui.sort.by === "ide" && !view.agents.some((a) => a.agent === ui.sort.ide)) ui.sort = { by: "total", ide: null, down: true };
  const empty = view.totals.totalTokens === null;
  const list = notes(notices(view, { days: data.days, show: (name) => person(name).show }));
  return empty ? [nothing(view), list] : [total(view), list, perIde(view), !view.pc && data.devices?.length > 1 && perPc(view), perTask(view)];
}

function render() {
  const { say } = period(ui.days);
  const here = data && !other;
  const pcs = data?.devices ?? [];
  fill($("strip"), strip(ui, v));
  fill($("rows"), detailsList(ui, all, teammate));
  fill($("head"), [
    menuButton(),
    h("h1", null, "Tokens"),
    h("span", { class: "sub", title: say }, say),
    h("small", { class: "fresh" }, here && [h("span", null, "Updated "), clock(data.generatedAt)]),
    h("button", { type: "button", class: "icon-button", act: "refresh", "aria-label": "Look for new numbers", title: "Look for new numbers" }, icon("refresh")),
    lookButton(ui),
  ]);
  fill($("tools"), [segments("days", String(ui.days), DAYS, "days", "Which days"), pcs.length > 1 && pick("pc", ui.pc, [["", "All PCs"], ...pcs.map((d) => [d.deviceId, d.local ? `${d.deviceId}, this PC` : d.deviceId])], "pc", "Which PC"), $("reports")]);
  fill($("reports"), (data?.reports ?? []).map(({ href, name }) => h("a", { class: "button", key: href, href }, name)));
  $("reports").hidden = !data?.reports?.length;
  $("counting").hidden = Boolean(data || trouble);
  // Drawn from the start: when the hub is gone, a new icon can't come any more.
  fill($("trouble"), [state("needs-you"), h("span", null, trouble)]);
  $("trouble").hidden = !trouble;
  $("report").hidden = !here;
  if (here) fillPart($("report"), report());
}

// ── when to look ─────────────────────────────────────────────────────────────

let asking = null;
/** Asks for the numbers. True when new ones are on the page. */
async function load() {
  asking?.abort();
  const mine = (asking = new AbortController());
  const late = setTimeout(() => mine.abort(), LATE_MS);
  const { days } = ui;
  // Until the numbers of other days are here, the old ones stay, but pale.
  $("report").setAttribute("aria-busy", String(Boolean(data) && data.days !== days));
  let failed = null;
  try {
    const said = await hub(`/api/usage${period(days).query}`, undefined, mine.signal);
    if (asking !== mine) return false;
    data = { ...said, days };
    other = false;
    $("offline").hidden = true;
  } catch (err) {
    if (asking !== mine) return false;
    failed = err;
    other = data?.days !== days;
    if (err instanceof TypeError) $("offline").hidden = false;
  } finally {
    clearTimeout(late);
    if (asking === mine) asking = null;
  }
  trouble = failed && [other ? "The numbers didn't come. This page asks again by itself." : `These numbers are from ${whenSay(data.generatedAt)}, newer ones didn't come.`, failed.name === "AbortError" ? "TheDelegator took too long." : failed instanceof TypeError ? "" : failed.message].filter(Boolean).join(" ");
  $("report").setAttribute("aria-busy", "false");
  render();
  return !failed;
}

let turn = 0;
/** The strip and the list. The numbers don't wait for them. */
async function frame() {
  const mine = ++turn;
  const said = await Promise.all([hub("/api/chat?chat=everyone&limit=1"), hub("/api/details")]).catch(() => null);
  if (!said || mine !== turn) return;
  [v, all] = said;
  $("offline").hidden = true;
  $("start").textContent = `${v.command} open`;
  render();
}

let waiting = null;
const soon = () => {
  clearTimeout(waiting);
  waiting = setTimeout(frame, 400);
};
const visible = () => document.visibilityState === "visible";

// ── what the buttons do ──────────────────────────────────────────────────────

const ACTS = {
  menu,
  look() {
    look.choose(ui.dark ? "light" : "dark");
    render();
  },
  async refresh() {
    if (await load()) toast("These are the newest numbers");
  },
  everything() {
    ui.days = 0;
    render();
    load();
  },
  toggle({ task }) {
    if (!ui.open.delete(task)) ui.open.add(task);
    render();
  },
  /** The same column again turns it around. Names start with A, numbers with the biggest. */
  sort({ by, ide = null }) {
    const same = ui.sort.by === by && ui.sort.ide === ide;
    ui.sort = { by, ide, down: same ? !ui.sort.down : by !== "task" };
    render();
  },
  csv() {
    const view = seen(data, ui.pc);
    // Excel needs the mark at the start to read the letters right.
    const file = URL.createObjectURL(new Blob(["\uFEFF", csv(view, shown(view))], { type: "text/csv;charset=utf-8" }));
    h("a", { href: file, download: `tokens-${data.days ? `${data.days}d` : "project"}.csv` }).click();
    setTimeout(() => URL.revokeObjectURL(file), LATE_MS);
  },
};

const CHANGES = {
  days(value) {
    ui.days = Number(value);
    render();
    load();
  },
  pc(value) {
    ui.pc = value;
    render();
  },
};

document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-act]");
  if (el) ACTS[el.dataset.act]?.({ ...el.dataset });
});
document.addEventListener("change", (e) => CHANGES[e.target.dataset?.change]?.(e.target.value));
document.addEventListener("input", (e) => {
  if (e.target.id !== "search") return;
  ui.words = e.target.value.trim();
  render();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && document.body.classList.contains("menu")) menu();
});
document.addEventListener("visibilitychange", () => {
  if (!visible()) return;
  frame();
  if (!asking) load();
});
look.follow(render);
listen(() => visible() && soon());
setInterval(() => visible() && !asking && load(), EVERY_MS);

render();
frame();
load();
