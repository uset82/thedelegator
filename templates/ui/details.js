/**
 * Details: the board, every message, the numbers, the plan, and each IDE's folder.
 *
 * It shows how things are. Writing, deciding and choosing the team are in the
 * other sections, so everything here leads there.
 */

import { $, face, fill, fillPart, h, icon, keep } from "./chat-dom.js";
import { clock, daySay, fileList, lookButton, menuButton, pick, quiet, sidePanel, state, strip } from "./chat-screens.js";
import { draw, read } from "./chat-text.js";
import { copy, hub, listen, look, menu, toast } from "./common.js";

const VIEWS = [["board", "Board", "layout-kanban"], ["messages", "Messages", "messages"], ["numbers", "Numbers", "chart-bar"], ["plan", "Plan", "notes"]];
const STEP = 100;

const ui = {
  section: "details",
  view: "board",
  /** The IDE whose folder you look at. */
  who: null,
  /** What you look for in the messages. */
  words: "",
  by: "",
  kind: "",
  most: STEP,
  open: new Set(),
  side: null,
  sure: null,
  get look() {
    return look.chosen;
  },
  get dark() {
    return look.dark;
  },
};

/** What the hub said last: the team as the chat has it, the whole of Details, and what this view needs. */
let v = null;
let all = null;
let here = null;

const person = (name) => v.people[name] ?? v.team.members.find((m) => m.name === name) ?? { show: name === "human" ? "You" : name || "Nobody", ide: null };
const many = (n, word) => `${n.toLocaleString("en")} ${n === 1 ? word : `${word}s`}`;
const nothing = (title, say, ...more) => h("div", { class: "nothing" }, h("h2", null, title), say && h("p", null, say), more);

// ── the list ─────────────────────────────────────────────────────────────────

function folderSay(f) {
  if (f.missing) return "Its folder isn't there";
  if (!f.branch) return "Not in git";
  return [f.changed > 0 && `${f.changed} changed`, f.ahead > 0 && many(f.ahead, "commit"), f.branch].filter(Boolean).join(", ");
}

function list() {
  const count = { board: all.tasks.filter((t) => t.column !== "done").length, messages: all.messages };
  return [
    VIEWS.map(([id, say, pic]) => h("a", { class: "row", key: id, href: `#${id}`, "aria-current": ui.view === id ? "page" : null }, h("span", { class: "pic" }, icon(pic)), h("span", { class: "row-name" }, say), count[id] > 0 && h("small", null, count[id].toLocaleString("en")))),
    h("a", { class: "row", key: "tokens", href: "/tokens.html" }, h("span", { class: "pic" }, icon("external-link")), h("span", { class: "row-name" }, "Tokens")),
    all.folders.length > 0 && h("p", { class: "group", key: "folders" }, "What each IDE changed"),
    all.folders.map((f) => h("a", { class: "row", key: `folder-${f.name}`, href: `#folder/${f.name}`, "aria-current": ui.view === "folder" && ui.who === f.name ? "page" : null }, h("span", { class: "who" }, face(person(f.name))), h("span", { class: "row-name" }, person(f.name).show, h("small", null, folderSay(f))))),
  ];
}

const top = (title, sub, pic = null) => h("header", { class: "head", key: "head" }, menuButton(), pic, h("h1", null, title), h("span", { class: "sub", title: sub }, sub), lookButton(ui));

// ── the board ────────────────────────────────────────────────────────────────

const COLUMNS = [["todo", "To do"], ["working", "Working"], ["review", "To review"], ["done", "Done"]];
const STATUS = { assigned: ["waiting", "Not started"], working: ["working", "Working"], rework: ["working", "Making changes"], needs_review: ["waiting", "Waits for a review"] };
const MOST_DONE = 12;

function taskCard(t) {
  const known = v.tasks.find((x) => x.id === t.id);
  // Accepted is a decision, on the main branch is what git says.
  const [how, say] = t.column === "done" ? ["done", t.status === "merged" ? `Accepted, on ${all.main}` : `Accepted, not on ${all.main} yet`] : known ? [known.state, known.text] : STATUS[t.status];
  const who = t.who ? person(t.who) : null;
  return h(
    "li",
    { class: "card task", key: t.id },
    // One that came without receipts is only in the messages.
    h("a", { href: known ? `/#tasks/${t.id}` : `#messages/${t.id}` }, t.title),
    h("p", { class: "fact" }, state(how), h("span", null, say)),
    t.merges && h("p", { class: "fact" }, state(t.merges.clean ? "done" : "stopped"), h("span", null, t.merges.clean ? `Fits into ${all.main} as it is` : `Conflicts with ${all.main}${t.merges.files.length ? ` in ${t.merges.files.join(", ")}` : ""}`)),
    h("p", { class: "task-foot" }, who && face(who, "small"), h("span", { class: "sub" }, who?.show ?? "Nobody yet", t.title !== t.id && `, ${t.id}`), t.commit && quiet("commit", t.commit.slice(0, 7), { sha: t.commit, of: t.who ?? "" }, { class: "quiet sha", "aria-label": `What changed in commit ${t.commit.slice(0, 7)}` })),
    !known && t.column !== "done" && quiet("off-board", ui.sure === t.id ? "Yes, take it off" : "Take it off the board", { id: t.id }, { class: ui.sure === t.id ? "quiet is-stopped" : "quiet sub" }),
  );
}

function boardView() {
  if (!all.tasks.length) return [top("Board", ""), nothing("No tasks yet", "Write in Chats and choose “Make it a task” behind the +. It shows up here with who does it and how far it is.", h("a", { class: "button", href: "/#chat/everyone" }, "Open the chat"))];
  return [
    top("Board", `Every task, from who gets it to the ${all.main} branch`),
    h(
      "div",
      { class: "scroll", key: "board" },
      h(
        "div",
        { class: "board" },
        COLUMNS.map(([id, say]) => {
          const mine = all.tasks.filter((t) => t.column === id);
          const shown = id === "done" && !ui.open.has("done") ? mine.slice(0, MOST_DONE) : mine;
          return h("section", { class: "column", key: id, "aria-label": say }, h("h2", null, say, h("small", null, mine.length)), h("ul", null, shown.map(taskCard)), !mine.length && h("p", { class: "hint" }, "Nothing"), shown.length < mine.length && quiet("toggle", `Show all ${mine.length}`, { what: "done" }));
        }),
      ),
    ),
  ];
}

// ── every message ────────────────────────────────────────────────────────────

const KINDS = { message: "Message", question: "Question", task: "Task", taken: "Taken", delivery: "Delivery", decision: "Decision", plan: "Plan", note: "Note" };
const PLURAL = { "": "Every kind", message: "Messages", question: "Questions", task: "Tasks", taken: "Tasks taken", delivery: "Deliveries", decision: "Decisions", plan: "Plans", note: "Notes by TheDelegator" };
/** One line without the marks of written text. */
const oneLine = (text) => text.replace(/```[\s\S]*?```/g, " ").replace(/^\s{0,3}(?:#{1,6}|>|[-*•])\s+/gm, "").replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim();

function messageRow(m) {
  const open = ui.open.has(m.id);
  const by = person(m.by);
  const to = m.to === "all" ? "everyone" : m.to === "human" ? "you" : person(m.to).show;
  return h(
    "li",
    { key: m.id, id: m.id },
    h("button", { type: "button", class: "log-row", act: "toggle", data: { what: m.id }, "aria-expanded": String(open) }, clock(m.at), h("span", { class: "log-who" }, m.by === "delegator" ? h("span", { class: "face small mark" }, icon("arrows-split-2")) : face(by, "small"), h("span", null, h("b", null, by.show), h("span", { class: "sub" }, ` to ${to}`))), h("span", { class: "log-text" }, oneLine(m.text)), h("small", { class: "log-kind" }, KINDS[m.kind], m.taskId && ` ${m.taskId}`)),
    open &&
      h(
        "div",
        { class: "log-all" },
        h("div", { class: "text" }, draw(read(m.text))),
        h("p", { class: "acts" }, h("a", { class: "quiet", href: `/#chat/${m.chat}/${m.id}` }, "Open it in the chat"), m.commit && quiet("changes", `See what changed in ${m.commit}`, { id: m.id }), quiet("copy", "Copy the text", { id: m.id })),
      ),
  );
}

function messagesView() {
  if (!all.messages) return [top("Messages", ""), nothing("Nobody has written anything yet", "What you and your IDEs write to each other is kept here.", h("a", { class: "button", href: "/#chat/everyone" }, "Open the chat"))];
  const names = [["", "Everybody"], ["human", "You"], ...v.team.members.map((m) => [m.name, m.show]), ["delegator", "TheDelegator"]];
  const { count, items } = here ?? { count: 0, items: null };
  const rows = [];
  let day = null;
  for (const m of items ?? []) {
    const say = daySay(m.at);
    if (say !== day) rows.push(h("li", { class: "log-day", key: `day-${say}` }, say));
    day = say;
    rows.push(keep(m.id, [m, ui.open.has(m.id), person(m.by).show, person(m.to).show], () => messageRow(m)));
  }
  const looking = ui.words || ui.by || ui.kind;
  return [
    top("Messages", items ? (looking ? `${many(count, "message")} of ${all.messages.toLocaleString("en")}` : "As they were sent, the newest first") : ""),
    h("div", { class: "tools", key: "tools" }, h("label", { class: "search" }, icon("search"), h("input", { id: "words", type: "search", value: ui.words, placeholder: "Words, a task or a commit", "aria-label": "Search every message", autocomplete: "off", spellcheck: "false" })), pick("by", ui.by, names, "by", "Who wrote it or got it"), pick("kind", ui.kind, Object.entries(PLURAL), "kind", "Which kind")),
    items && !items.length
      ? nothing("No message fits that", "Try fewer words, or look at everybody's messages.", h("button", { type: "button", class: "button", act: "all" }, "Show every message"))
      : h(
          "div",
          { class: "scroll", key: "log" },
          items && h("div", { class: "wide" }, h("ul", { class: "card log" }, rows), h("p", { class: "acts log-foot" }, count > items.length && quiet("earlier", `Show ${Math.min(STEP, count - items.length)} earlier ones`), h("span", { class: "gap" }), !looking && quiet("clear", ui.sure === "clear" ? `Yes, delete ${many(all.messages, "message")} for everybody` : "Delete all messages", {}, { class: ui.sure === "clear" ? "quiet is-stopped" : "quiet sub" }))),
        ),
  ];
}

// ── the numbers ──────────────────────────────────────────────────────────────

const short = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const minutesSay = (ms) => (ms < 60_000 ? "under a minute" : ms < 3600_000 ? many(Math.round(ms / 60_000), "minute") : `${short.format(ms / 3600_000)} h`);
const none = () => h("span", { class: "sub", title: "Not known" }, "–");

/** The last 30 minutes, one point a minute. Every IDE has the same height for the same number. */
function spark(points, most) {
  const at = (n, i) => `${((i / (points.length - 1)) * 118 + 1).toFixed(1)},${(26 - (n / most) * 23).toFixed(1)}`;
  const line = points.map(at).join(" ");
  return h("svg", { class: "spark", viewBox: "0 0 120 28", role: "img", "aria-label": `At most ${short.format(Math.max(...points))} tokens in a minute` }, svg("polygon", { points: `1,26 ${line} 119,26` }), svg("polyline", { points: line }));
}
const svg = (tag, attributes) => {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value);
  return el;
};

function numbersTable() {
  const tokens = all.numbers.some((n) => n.tokens);
  const most = Math.max(1, ...all.numbers.flatMap((n) => n.tokens?.last30 ?? []));
  const num = (content, title = null) => h("td", { class: "num", title }, content);
  return h(
    "div",
    { class: "card numbers", tabindex: "0", role: "region", "aria-label": "Numbers per IDE" },
    h(
      "table",
      null,
      h("thead", null, h("tr", null, h("th", { scope: "col" }, "IDE"), tokens && [["Tokens in"], ["Tokens out"], ["Per minute"], ["Last 30 minutes", "chart"]].map(([say, cls]) => h("th", { scope: "col", class: cls ?? "num" }, say)), ["Tasks done", "Right the first time", "Time per task"].map((say) => h("th", { scope: "col", class: "num" }, say)))),
      h(
        "tbody",
        null,
        all.numbers.map(({ name, tokens: t, tasks }) =>
          h(
            "tr",
            { key: name },
            h("th", { scope: "row" }, h("span", { class: "log-who" }, face(person(name), "small"), h("span", null, person(name).show))),
            tokens && [num(t ? short.format(t.in) : none(), t && `${many(t.in, "token")}, ${t.cached.toLocaleString("en")} of them from the cache`), num(t ? short.format(t.out) : none(), t && many(t.out, "token")), num(t ? short.format(t.minute) : none()), h("td", { class: "chart" }, t ? spark(t.last30, most) : none())],
            num(tasks.all ? `${tasks.done} of ${tasks.all}` : none()),
            num(tasks.firstTry === null ? none() : `${tasks.firstTry}%`),
            num(tasks.tookMs === null ? none() : minutesSay(tasks.tookMs)),
          ),
        ),
      ),
    ),
  );
}

const DAY = 24 * 3600_000;
const hour = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit" });
const dayHour = new Intl.DateTimeFormat("en", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** One line per IDE, one mark per message. What a mark is stands in its tip, and all of it in Messages. */
function whenChart() {
  const mine = all.events.filter((e) => all.numbers.some((n) => n.name === e.by));
  if (!mine.length) return null;
  const from = Date.parse(mine[0].at);
  const long = Math.max(10 * 60_000, Date.parse(mine.at(-1).at) - from);
  const say = (at) => (long > DAY ? dayHour : hour).format(new Date(at));
  return [
    h("h2", null, "Who wrote when"),
    h(
      "div",
      { class: "card when", id: "when" },
      all.numbers.map(({ name }) => {
        const events = mine.filter((e) => e.by === name);
        const marks = events.map((e) => {
          const x = ((Date.parse(e.at) - from) / long) * 100;
          const mark = svg("rect", { class: "mark", x: `${x.toFixed(2)}%`, y: 7, width: 3, height: 14, rx: 1.5 });
          Object.assign(mark.dataset, { at: x.toFixed(3), id: e.id });
          return mark;
        });
        return h("div", { class: "when-row", key: name }, h("span", { class: "log-who" }, face(person(name), "small"), h("span", null, person(name).show)), h("svg", { class: "track", "aria-hidden": "true", "data-who": name }, svg("line", { x1: 0, x2: "100%", y1: 14, y2: 14 }), marks), h("small", null, events.length ? `${many(events.length, "message")}, last at ${say(events.at(-1).at)}` : "Nothing yet"));
      }),
      h("div", { class: "when-row axis", "aria-hidden": "true" }, h("span"), h("p", null, [0, 0.5, 1].map((n) => h("small", null, say(from + long * n)))), h("span")),
      h("p", { class: "tip card", id: "tip", hidden: true }),
    ),
  ];
}

function numbersView() {
  if (!all.numbers.length) return [top("Numbers", ""), nothing("Nobody is in the team yet", "Add your IDEs, and their work is counted here.", h("a", { class: "button", href: "/#team" }, "Open the team"))];
  const tokens = all.numbers.some((n) => n.tokens);
  return [
    top("Numbers", "Counted from the messages, the tasks and what the IDEs report"),
    h(
      "div",
      { class: "scroll", key: "numbers" },
      h(
        "div",
        { class: "wide" },
        numbersTable(),
        h("p", { class: "help" }, tokens ? "A dash means that nothing is known. An IDE that doesn't report its tokens still uses them." : "No IDE has reported its tokens yet, so they aren't here."),
        whenChart(),
      ),
    ),
  ];
}

// ── the plan ─────────────────────────────────────────────────────────────────

function planView() {
  if (here && !here.content) return [top("Plan", ""), nothing("There is no plan file", "Write taskplan.md in the project folder and it shows up here, for you and for the IDEs.")];
  return [top("Plan", here?.source ? `From ${here.source}` : ""), h("div", { class: "scroll", key: "plan" }, h("article", { class: "sheet text plan" }, here && draw(read(here.content), undefined, "h2")))];
}

// ── the folder of one IDE ────────────────────────────────────────────────────

const fact = (label, value, more) => h("div", { class: "setting" }, h("span", { class: "setting-name" }, label), h("span", { class: "fact-value" }, value, more && h("small", null, more)));

function againstMain(f) {
  if (f.shared || f.branch === f.main) return null;
  if (!f.ahead && !f.behind) return `The same as ${f.main}`;
  return [f.ahead && `${many(f.ahead, "commit")} that ${f.main} doesn't have`, f.behind && `${many(f.behind, "commit")} behind it`].filter(Boolean).join(", ");
}

function folderView() {
  const member = v.team.members.find((m) => m.name === ui.who);
  if (!member) return [top("Not in the team", ""), nothing("Nobody here has that name", "", h("a", { class: "button", href: "/#team" }, "Open the team"))];
  const f = here;
  const against = f && againstMain(f);
  const foreign = f?.files.filter((x) => x.owner).length ?? 0;
  return [
    top(member.show, member.say, face(member)),
    h(
      "div",
      { class: "scroll", key: `folder-${ui.who}` },
      f &&
        h(
          "div",
          { class: "sheet" },
          h("div", { class: "card" }, fact("Folder", h("code", null, f.folder), f.shared ? "It shares this one, so only the files it was seen editing are listed." : "Nobody else works here."), f.isGit && fact("Branch", h("code", null, f.branch), f.commit && `Last commit: ${f.commit}`), against && fact(`Against ${f.main}`, against)),
          f.owes.length > 0 && [h("h2", null, "It still has to"), h("ul", { class: "card owes" }, f.owes.map((o) => h("li", { class: "fact" }, state(o.late ? "needs-you" : "waiting"), h("span", null, `${o.say[0].toUpperCase()}${o.say.slice(1)}`, o.late && h("span", { class: "is-needs-you" }, ", late")))))],
          h("h2", null, "Changed files", f.files.length > 0 && h("small", null, f.files.length + f.more)),
          foreign > 0 && h("p", { class: "fact foreign" }, state("stopped"), h("span", null, `${many(foreign, "file")} ${foreign === 1 ? "belongs" : "belong"} to somebody else.`)),
          f.files.length ? h("div", { class: "card changes" }, fileList(ui, { id: f.name, files: f.files, cut: f.cut }, (x) => (x.owner || x.nobodys) && h("p", { class: `whose ${x.owner ? "is-stopped" : "sub"}` }, x.owner ? `Belongs to ${x.owner}` : "Belongs to nobody yet")), f.more > 0 && h("p", { class: "hint" }, `And ${many(f.more, "file")} more.`)) : h("p", { class: "sub" }, f.isGit ? "Nothing that isn't in a commit." : "This folder isn't in git, so there is nothing to compare with."),
          f.commits.length > 0 && [h("h2", null, `Commits ${f.main} doesn't have yet`), h("ul", { class: "card log commits" }, f.commits.map((c) => h("li", { key: c.sha }, h("button", { type: "button", class: "log-row", act: "commit", data: { sha: c.sha, of: f.name } }, h("code", null, c.sha), h("span", { class: "log-text" }, c.title), clock(c.at)))))],
        ),
    ),
  ];
}

// ── when to look, and where you are ──────────────────────────────────────────

const DRAW = { board: boardView, messages: messagesView, numbers: numbersView, plan: planView, folder: folderView };
const NEEDS = {
  messages: () => hub(`/api/details/messages?${new URLSearchParams({ who: ui.by, kind: ui.kind, q: ui.words, most: ui.most })}`),
  plan: () => hub("/api/taskplan"),
  folder: () => (v?.team.members.some((m) => m.name === ui.who) ?? true ? hub(`/api/details/folder?of=${encodeURIComponent(ui.who)}`).catch(() => null) : null),
};

function render() {
  if (!v || !all) return;
  document.title = `TheDelegator, ${ui.view === "folder" ? person(ui.who).show : VIEWS.find(([id]) => id === ui.view)[1]}`;
  fill($("strip"), strip(ui, v));
  fill($("rows"), list().flat(Infinity));
  fillPart($("view"), DRAW[ui.view]().flat(Infinity));
  fill($("side"), [sidePanel(ui)].flat(Infinity).filter(Boolean));
  $("side").hidden = !ui.side;
}

let turn = 0;
async function load() {
  const mine = ++turn;
  try {
    const [team, details, more] = await Promise.all([hub("/api/chat?chat=everyone&limit=1"), hub("/api/details"), NEEDS[ui.view]?.()]);
    if (mine !== turn) return;
    [v, all, here] = [team, details, more ?? null];
    $("offline").hidden = true;
    $("start").textContent = `${v.command} open`;
    render();
  } catch (err) {
    if (mine !== turn) return;
    if (err instanceof TypeError) $("offline").hidden = false;
    else toast(err.message);
  }
}

let waiting = null;
const soon = (ms = 400) => {
  clearTimeout(waiting);
  waiting = setTimeout(load, ms);
};

function goWhere() {
  const [view = "", ...rest] = decodeURIComponent(location.hash.slice(1)).split("/");
  const what = rest.join("/");
  const before = `${ui.view}/${ui.who}`;
  ui.view = Object.hasOwn(DRAW, view) ? view : "board";
  ui.who = ui.view === "folder" ? what.toLowerCase() : null;
  if (ui.view === "messages" && what) Object.assign(ui, { words: what, by: "", kind: "", most: STEP });
  document.body.classList.remove("menu");
  if (before !== `${ui.view}/${ui.who}`) {
    Object.assign(ui, { side: null, sure: null });
    here = null;
  }
  // Moving through the list, the keyboard stays in it. The first time the page starts at its top.
  const first = !v;
  render();
  load().then(() => first || document.activeElement?.closest?.("#side-left") || $("view").focus({ preventScroll: true }));
}

// ── what the buttons do ──────────────────────────────────────────────────────

/** The panel on the right: a delivery by its message, or one commit. Closing it brings you back to what opened it. */
let opener = null;
async function showSide(id, path) {
  opener = document.activeElement;
  ui.side = { id };
  render();
  const side = await hub(path).catch((err) => ({ id, problem: err.message }));
  if (ui.side?.id !== id) return;
  ui.side = side;
  render();
  $("side").querySelector('[data-act="close-side"]')?.focus();
}

const ACTS = {
  menu,
  toggle({ what }) {
    if (!ui.open.delete(what)) ui.open.add(what);
    render();
  },
  look() {
    look.choose(ui.dark ? "light" : "dark");
    render();
  },
  copy: ({ id }) => copy(here.items.find((m) => m.id === id).text),
  commit: ({ sha, of }) => showSide(sha, `/api/details/commit?${new URLSearchParams({ sha, of })}`),
  changes: ({ id }) => showSide(id, `/api/chat/changes?id=${encodeURIComponent(id)}`),
  "close-side"() {
    ui.side = null;
    render();
    (opener?.isConnected ? opener : $("view")).focus({ preventScroll: true });
  },
  earlier() {
    ui.most += STEP;
    load();
  },
  all() {
    Object.assign(ui, { words: "", by: "", kind: "", most: STEP });
    history.replaceState(null, "", "#messages");
    load();
  },
  /** Both can't be undone, so the first click only asks. */
  clear: () => surely("clear", "/api/clear", {}, "Every message is deleted"),
  "off-board": ({ id }) => surely(id, "/api/tasks", { id, status: "cancelled" }, `${id} is off the board`),
};

async function surely(what, path, body, done) {
  if (ui.sure !== what) {
    ui.sure = what;
    return render();
  }
  ui.sure = null;
  await hub(path, body).then(() => toast(done), (err) => toast(err.message));
  load();
}

document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-act]");
  if (el && (v || el.dataset.act === "menu")) ACTS[el.dataset.act]?.({ ...el.dataset });
});
document.addEventListener("change", (e) => {
  const { change } = e.target.dataset ?? {};
  if (change !== "by" && change !== "kind") return;
  Object.assign(ui, { [change]: e.target.value, most: STEP });
  load();
});
document.addEventListener("input", (e) => {
  if (e.target.id !== "words") return;
  Object.assign(ui, { words: e.target.value.trim(), most: STEP });
  soon(160);
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (document.body.classList.contains("menu")) menu();
  else if (ui.side) ACTS["close-side"]();
});

// The nearest mark tells what it is; you don't have to hit three pixels.
const NEAR = 14;
function nearest(e) {
  const track = e.target.closest?.(".track");
  if (!track) return null;
  const { left, width } = track.getBoundingClientRect();
  const x = e.clientX - left;
  let best = null;
  for (const mark of track.querySelectorAll(".mark")) {
    const away = Math.abs((Number(mark.dataset.at) / 100) * width + 1.5 - x);
    if (away <= NEAR && away < (best?.away ?? Infinity)) best = { mark, away };
  }
  return best?.mark ?? null;
}
document.addEventListener("pointermove", (e) => {
  const tip = $("tip");
  if (!tip) return;
  const mark = nearest(e);
  for (const old of document.querySelectorAll(".mark.over")) if (old !== mark) old.classList.remove("over");
  tip.hidden = !mark;
  if (!mark) return;
  mark.classList.add("over");
  const event = all.events.find((x) => x.id === mark.dataset.id);
  tip.replaceChildren(h("b", null, hour.format(new Date(event.at))), " ", h("span", { class: "sub" }, `${KINDS[event.kind]}${event.taskId ? ` ${event.taskId}` : ""}`), h("br"), oneLine(event.text));
  const box = $("when").getBoundingClientRect();
  const at = mark.getBoundingClientRect();
  tip.style.left = `${Math.min(Math.max(at.left - box.left - tip.offsetWidth / 2, 8), box.width - tip.offsetWidth - 8)}px`;
  tip.style.top = `${at.bottom - box.top + 6}px`;
});
document.addEventListener("click", (e) => {
  const mark = nearest(e);
  const event = mark && all.events.find((x) => x.id === mark.dataset.id);
  if (event) location.href = `/#chat/${event.chat}/${event.id}`;
});

addEventListener("hashchange", goWhere);
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && load());
look.follow(render);
listen(() => document.visibilityState === "visible" && soon());
setInterval(() => document.visibilityState === "visible" && load(), 30_000);

goWhere();
