/**
 * The page: where you are, what you do, and when to look again.
 *
 * What it shows comes from the hub (`v`), so this file decides nothing about
 * duties, reviews or the team. It asks again after every change it hears of.
 */

import { $, doneBurst, face, fill, fillPart, h, icon } from "./chat-dom.js";
import { askCard, chatList, chips, head, planTalk, settingsPage, sidePanel, strip, talk, taskList, teamPage, toLine } from "./chat-screens.js";
import { homePage } from "./home.js";
import { copy, hub, kept, listen, look, menu, toast } from "./common.js";
import { YOU, mentionsIn, partName, whoGets } from "./mentions.mjs";
import { read, shorten, wakeSaid } from "./chat-text.js";

const ui = {
  section: "chats",
  chat: "everyone",
  task: null,
  /** Message to go to once it is loaded. */
  goTo: null,
  /** What you opened: long texts, checks, notices. */
  open: new Set(),
  /** Folders on Tasks that you closed. */
  shut: new Set(),
  /** From when on you see the conversation, once you went further back. */
  from: null,
  /** Where "New" starts, and whether to work that out again. */
  newFrom: null,
  fresh: true,
  /** The card above the box, a review you took over, and what the box does. */
  ask: 0,
  review: null,
  mode: null,
  replyTo: null,
  askFirst: false,
  attachments: [],
  drafts: new Map(),
  editing: null,
  sure: null,
  wrong: null,
  side: null,
  found: null,
  activity: kept.get("activity", "all"),
  notify: kept.get("notify") === "yes" && globalThis.Notification?.permission === "granted",
  notifyBlocked: !globalThis.Notification || Notification.permission === "denied",
  get look() {
    return look.chosen;
  },
  get dark() {
    return look.dark;
  },
  find: () => [],
};

/** What the hub said last, and what the Team screen needs besides. */
let v = null;
let extra = null;

const text = $("text");
/** With a finger, the keyboard on the screen only opens when you ask for it. */
const finePointer = matchMedia("(pointer: fine)");
const scroll = $("scroll");

// ── talking to the hub ───────────────────────────────────────────────────────

let turn = 0;
async function load() {
  const mine = ++turn;
  const q = new URLSearchParams({ chat: ui.chat });
  const { goTo, older } = ui;
  if (ui.section === "tasks" && ui.task && !ui.task.startsWith("plan:")) q.set("task", ui.task);
  if (goTo) q.set("around", goTo);
  if (older || ui.from) q.set("from", ui.from ?? v?.from ?? "");
  if (older) q.set("earlier", "1");
  try {
    const [view, more] = await Promise.all([hub(`/api/chat?${q}`), ui.section === "team" ? hub("/api/team") : null]);
    if (mine !== turn) return;
    tellYou(view);
    v = view;
    if (goTo || older) ui.from = v.from;
    if (more) extra = more;
    const people = v.team.members.map(({ name, show }) => ({ name, show }));
    ui.find = (words) => mentionsIn(words, people, v.human).spots;
    $("offline").hidden = true;
    $("start").textContent = `${v.command} open`;
    render();
    if (ui.goTo) {
      ui.goTo = null;
      toast("That message isn't in this chat any more.");
    }
  } catch (err) {
    if (mine !== turn) return;
    // No answer at all: it was stopped. Anything else is said as it is.
    if (err instanceof TypeError) $("offline").hidden = false;
    else toast(err.message);
  }
}

let waiting = null;
const soon = () => {
  clearTimeout(waiting);
  waiting = setTimeout(load, 150);
};

/** Do one thing on the hub, then look again. Errors are said where you are looking. */
let busy = false;
/** What opened the panel on the right. */
let opener = null;
async function act(path, body, { done = null, at = null } = {}) {
  if (busy) return null;
  busy = true;
  document.body.setAttribute("aria-busy", "true");
  ui.wrong = null;
  try {
    const said = await hub(path, body);
    if (done) toast(typeof done === "function" ? done(said) : done);
    return said;
  } catch (err) {
    const say = err instanceof TypeError ? "TheDelegator isn't running, so nothing was sent." : err.message;
    if (at) ui.wrong = { at, say };
    else toast(say);
    return null;
  } finally {
    busy = false;
    document.body.removeAttribute("aria-busy");
    await load();
    // The button you pressed is gone: go on writing.
    if (document.activeElement === document.body && finePointer.matches && !$("chat").hidden) text.focus({ preventScroll: true });
  }
}

// ── drawing ──────────────────────────────────────────────────────────────────

const REVIEW = [{ label: "Approve", act: "approve" }, { label: "Ask for changes", act: "changes" }];
const TIER1_REVIEW = [
  { label: "Ship as-is", act: "approve" },
  { label: "Ask for a code review", act: "code-review" },
  { label: "Ask for changes", act: "changes" },
];

/** The cards for where you are. A review you take over comes first. */
function asksHere() {
  const mine = ui.section === "tasks" ? v.asks.filter((a) => ui.task && a.taskId === ui.task) : v.asks.filter((a) => a.chat === ui.chat);
  const item = ui.review && !mine.some((a) => a.id === ui.review) ? v.items.find((i) => i.id === ui.review && i.delivery?.state === "waiting") : null;
  if (!item) return mine;
  const who = v.people[item.by];
  const tier1 = Boolean(item.delivery?.tier1);
  return [{ id: item.id, kind: "review", from: item.by, show: who.show, ide: who.ide, taskId: item.taskId, commit: item.delivery?.commit ?? null, tier: tier1 ? "tier1" : "tier2", title: tier1 ? `${who.show} is tested and working` : `You review ${item.taskId}, by ${who.show}`, text: tier1 ? "Tier 0 passed on the delivered SHA. Ship as-is, ask for a code review, or ask for changes." : "Is it good, or should something change?", options: tier1 ? TIER1_REVIEW : REVIEW, hint: null }, ...mine];
}

/** The card you are looking at. The box answers this one, unless you are writing something else. */
function askNow() {
  const asks = ui.mode || ui.replyTo ? [] : asksHere();
  if (asks.length && ui.ask >= asks.length) ui.ask = asks.length - 1;
  return { asks, ask: asks[ui.ask] ?? null };
}

const isPrivateChat = () => ui.section === "chats" && ui.chat !== "everyone" && ui.chat !== "human";

/** What Send does right now, and who gets it. */
function planFor(words) {
  const people = v.team.members.map(({ name, show }) => ({ name, show }));
  if (!people.length) return { how: "say", names: [], problem: "Nobody is in the team yet" };
  const said = mentionsIn(words, people, v.human);
  const named = said.names.filter((n) => n !== YOU);
  // Not while you are still typing the name.
  const unknown = over.kind === "names" ? null : (said.unknown[0] ?? null);
  const { ask } = askNow();
  const privateChat = isPrivateChat();
  if (ui.mode?.how === "changes") return { how: "changes", names: [ui.mode.who] };
  if (ui.mode?.how === "case") return { how: "case", names: ui.mode.names ?? [], ask: ui.mode.ask };
  if (ui.mode?.how === "task") {
    const who = ui.mode.who ?? (named.length === 1 ? named[0] : ui.chat !== "everyone" && ui.chat !== "human" && ui.section === "chats" ? ui.chat : null);
    return { how: "task", names: who ? [who] : [], problem: who ? null : "Pick who gets the task" };
  }
  if (ui.replyTo && !named.length && !said.all) return { how: "say", names: [ui.replyTo.by], unknown };
  if (ask?.kind === "case" && ask.about.length && !named.length && !said.all && privateChat) return { how: "case", names: ask.about, ask };
  const task = ui.section === "tasks" ? v.tasks.find((t) => t.id === ui.task) : null;
  const asker = ["question", "permission", "files"].includes(ask?.kind) && privateChat ? ask.from : null;
  const who = whoGets({ text: words, people, lead: task && !asker ? task.who : v.team.leads, chat: ui.section === "chats" ? ui.chat : "everyone", asker, human: v.human });
  return { ...who, how: who.answers ? "answer" : "say", ask, unknown, task };
}

function drawBox() {
  if (!v) return;
  const privateChat = isPrivateChat();
  const { ask } = askNow();
  const plan = planFor(text.value);
  const lead = v.people[v.team.leads]?.show;
  text.placeholder =
    ui.mode?.how === "changes" ? "Write what should change"
    : ui.mode?.how === "task" ? "Describe the task: what should be true when it's done"
    : ui.mode?.how === "case" ? "Write your call"
    : ui.replyTo ? "Write your reply"
    : privateChat ? ask?.hint ?? `Write to ${v.chat.show}`
    : ui.section === "tasks" && plan.task ? `Write to ${plan.task.show} about ${plan.task.id}`
    : lead ? "Write to the team, or @ to pick one" : "Write to the team, or @ to pick one of them";
  fill($("to"), [toLine(v, plan)].flat());
  fill($("chips"), chips(ui, v));
  $("send").disabled = !text.value.trim() || Boolean(plan.problem);
  $("box").toggleAttribute("data-typing", Boolean(text.value));
  $("wrong").hidden = ui.wrong?.at !== "box";
  $("wrong").textContent = ui.wrong?.at === "box" ? ui.wrong.say : "";
  text.style.height = "auto";
  text.style.height = `${Math.min(text.scrollHeight, 220)}px`;
}

const atEnd = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 48;
/** You are at the newest message, so that is where you stay, until you scroll up. */
let following = true;
const follow = () => following && (scroll.scrollTop = scroll.scrollHeight);
const sizeNow = () => `${scroll.scrollHeight} ${scroll.clientHeight}`;
let size = "";
let shownLast = null;

/** The finished personal plans this open page already knows about, so reload never replays. */
let seenDone = null;
function checkDoneBursts(view) {
  const perIde = Array.isArray(view?.plans?.forecast?.perIde) ? view.plans.forecast.perIde : [];
  const done = new Set();
  for (const ide of perIde) {
    const complete = typeof ide?.complete === "boolean"
      ? ide.complete
      : Number(ide?.total ?? 0) > 0 && Number(ide?.done ?? 0) === Number(ide?.total ?? 0);
    if (!complete) continue;
    const who = String(ide?.who ?? ide?.id ?? "").trim().toLowerCase();
    if (who) done.add(who);
  }
  if (seenDone === null) {
    seenDone = done;
    return;
  }
  for (const who of done) {
    if (seenDone.has(who)) continue;
    const anchor = document.querySelector(`[data-done-for="${who}"]`);
    if (anchor) doneBurst(anchor);
  }
  seenDone = done;
}

function render() {
  if (!v) return;
  queueMicrotask(() => checkDoneBursts(v));
  const { section } = ui;
  const screen = section === "home" || section === "team" || section === "settings";
  document.body.dataset.section = section;
  $("chat").hidden = screen;
  $("page").hidden = !screen;
  $("side-left").hidden = screen;
  fill($("strip"), strip(ui, v));
  const count = v.asks.length;
  document.title = `${count ? `(${count}) ` : ""}TheDelegator${v.project ? `, ${v.project}` : ""}`;
  if (screen) {
    const view = section === "home" ? homePage(ui, v) : section === "team" ? teamPage(ui, v, extra) : settingsPage(ui, v);
    return fillPart($("page"), view);
  }

  const tasks = section === "tasks";
  $("list-title").textContent = tasks ? "Tasks" : "Chats";
  $("side-left").setAttribute("aria-label", tasks ? "Tasks" : "Chats");
  $("find").setAttribute("aria-label", tasks ? "Search the tasks" : "Search the messages");
  fill($("rows"), [tasks ? taskList(ui, v) : chatList(ui, v)].flat(Infinity));

  if (ui.fresh && !v.stale) {
    ui.newFrom = tasks ? null : (v.chats.find((c) => c.id === ui.chat)?.readUpTo ?? null);
    ui.fresh = false;
  }
  fill($("head"), head(ui, v));
  const last = v.items.at(-1)?.id ?? null;
  const fromEnd = scroll.scrollHeight - scroll.scrollTop;
  const older = ui.older;
  ui.older = false;
  const planOpen = tasks && ui.task?.startsWith("plan:");
  fill($("talk"), v.stale ? null : planOpen ? planTalk(ui, v) : tasks && !ui.task ? planTalk(ui, v, { overview: true }) : talk(ui, v));

  // Jumped to a long, collapsed answer: open it so the match is there to read.
  if (ui.goTo) {
    const target = v.items.find((i) => i.id === ui.goTo);
    if (target && target.text && shorten(read(target.text))) ui.open.add(`text:${target.id}`);
  }

  const { asks } = askNow();
  // With nobody in the team there is nobody to write to.
  $("foot").hidden = (tasks && (!ui.task || planOpen)) || !v.team.members.length;
  fill($("ask"), [askCard(ui, v, asks, ui.ask)].filter(Boolean));
  drawBox();
  if (older) scroll.scrollTop = scroll.scrollHeight - fromEnd;
  else if (ui.goTo && $(ui.goTo)) goToMessage();
  else follow();
  $("down").hidden = atEnd() || last === shownLast || !shownLast;
  if (atEnd()) shownLast = last;

  fill($("side"), [sidePanel(ui)].flat(Infinity).filter(Boolean));
  $("side").hidden = !ui.side;
  markRead();
}

function goToMessage() {
  const el = $(ui.goTo);
  ui.goTo = null;
  following = false;
  el.scrollIntoView({ block: "center" });
  el.classList.add("found");
  setTimeout(() => el.classList.remove("found"), 1600);
}

/** Read means: this chat is open, you are looking at the page, and you see its end. */
let marking = null;
function markRead() {
  if (ui.section !== "chats" || document.visibilityState !== "visible" || !document.hasFocus() || !atEnd()) return;
  const chat = v.chats.find((c) => c.id === ui.chat);
  if (!chat?.last || (chat.readUpTo && chat.readUpTo >= chat.last) || marking === `${chat.id} ${chat.last}`) return;
  marking = `${chat.id} ${chat.last}`;
  hub("/api/chat/read", { chat: chat.id, upTo: chat.last }).catch(() => (marking = null));
}

// ── telling you ──────────────────────────────────────────────────────────────

/** One notification per new question, only while you look elsewhere. */
function tellYou(next) {
  if (!v || !ui.notify || document.visibilityState === "visible") return;
  const known = new Set(v.asks.map((a) => a.id));
  for (const a of next.asks.filter((x) => !known.has(x.id)).slice(0, 3)) {
    const note = new Notification(a.title, { body: a.text, tag: a.id, icon: "/ui/mark.svg" });
    note.onclick = () => {
      focus();
      location.hash = `#chat/${a.chat}`;
      note.close();
    };
  }
}

// ── where you are ────────────────────────────────────────────────────────────

const draftKey = () => (ui.section === "tasks" ? `task:${ui.task}` : ui.chat);

function goWhere() {
  const [section = "", what = "", ...rest] = decodeURIComponent(location.hash.slice(1)).split("/");
  const message = rest[0] ?? "";
  const before = `${ui.section}/${ui.section === "tasks" ? ui.task : ui.chat}`;
  ui.drafts.set(draftKey(), text.value);
  ui.section = ["home", "tasks", "team", "settings"].includes(section) ? section : "chats";
  ui.task = section === "tasks" ? (what === "plan" && rest.length ? `plan:${rest.join("/")}` : what || null) : null;
  if (ui.section === "chats") ui.chat = what === "human" ? "everyone" : what || "everyone";
  ui.goTo = section === "chat" && message ? message : null;
  // In a narrow window the tasks are in the menu, so it stays until you pick one.
  if (ui.section !== "tasks" || ui.task) document.body.classList.remove("menu");
  if (before !== `${ui.section}/${ui.section === "tasks" ? ui.task : ui.chat}`) {
    Object.assign(ui, { from: null, older: false, fresh: true, ask: 0, review: null, mode: null, replyTo: null, askFirst: false, attachments: [], side: null, wrong: null, editing: null, sure: null });
    following = true;
    shownLast = null;
    text.value = ui.drafts.get(draftKey()) ?? "";
    closeOver();
    // What was said there isn't said here: nothing, until the hub answers.
    if (v) v = { ...v, items: [], more: false, stale: true, chat: { id: ui.chat, show: v.chats.find((c) => c.id === ui.chat)?.show ?? "", sub: "" } };
  }
  render();
  load().then(() => {
    if (["home", "team", "settings"].includes(ui.section)) $("page").focus({ preventScroll: true });
    else if (finePointer.matches && !document.activeElement?.closest?.("#side-left, #strip")) text.focus({ preventScroll: true });
  });
}

// ── the list over the box: names, files, what the + does ─────────────────────

const over = { kind: null, from: 0, hits: [], at: 0, loading: false, error: null };

function closeOver() {
  Object.assign(over, { kind: null, loading: false, error: null });
  $("over").hidden = true;
  $("plus").setAttribute("aria-expanded", "false");
  text.removeAttribute("aria-activedescendant");
}

const canAttach = () => Boolean(v?.can?.includes("attachments"));
const canAskFirst = () => Boolean(v?.can?.includes("askFirst"));

function drawOver() {
  const el = $("over");
  el.hidden = !over.kind;
  if (!over.kind) return;
  const option = (n, act, data, ...inside) => h("button", { type: "button", class: "row", id: `over-${n}`, role: over.kind === "plus" ? "menuitem" : "option", "aria-selected": over.kind === "plus" ? null : String(n === over.at), tabindex: over.kind === "plus" ? null : "-1", act, data, key: `${over.kind}-${data?.name ?? data?.file ?? n}` }, inside);
  el.setAttribute("role", over.kind === "plus" ? "menu" : over.kind === "plugins" ? "list" : "listbox");
  if (over.kind === "plugins") el.setAttribute("tabindex", "-1");
  else el.removeAttribute("tabindex");
  el.setAttribute("aria-label", { plus: "Add to the message", names: "Who", files: "Files", images: "Project images", plugins: "Plugins and tools" }[over.kind]);
  if (over.kind === "names") fill(el, over.hits.map((p, n) => option(n, "take-name", { name: p.show }, faceOf(p.name), h("span", { class: "row-name" }, p.name === "all" ? "Everyone" : p.show), h("small", null, p.name === "all" ? "each one answers" : p.name === "human" ? (v.human?.role || "You") : (v.team.members.find((m) => m.name === p.name)?.role ?? "")))));
  if (over.kind === "plus") {
    const task = option(0, "make-task", null, icon("list-check"), h("span", { class: "row-name" }, "Make it a task", h("small", null, "One IDE gets it, with a review at the end")));
    if (!canAttach() || !canAskFirst()) {
      fill(el, [task, option(1, "name-file", null, icon("file"), h("span", { class: "row-name" }, "Name a file", h("small", null, "The IDE sees which one you mean")))]);
      return;
    }
    fill(el, [
      task,
      option(1, "toggle-ask-first", null, icon("player-pause"), h("span", { class: "row-name" }, "Ask me first", h("small", null, ui.askFirst ? "On: the IDE plans, then waits for your yes" : "The IDE plans first and waits for your yes"))),
      option(2, "pick-files", null, icon("folder"), h("span", { class: "row-name" }, "Files & folders", h("small", null, "Pick files or folders from this project"))),
      option(3, "pick-images", null, icon("photo"), h("span", { class: "row-name" }, "Project images", h("small", null, "Attach a picture from this project"))),
      option(4, "show-plugins", null, icon("tool"), h("span", { class: "row-name" }, "Plugins & tools", h("small", null, "What is connected on this project"))),
    ]);
  }
  if (over.kind === "files" || over.kind === "images") {
    const pictures = over.kind === "images";
    fill(el, [
      h("label", { class: "search", key: "file-search" }, icon("search"), h("input", { type: "search", id: "file-words", placeholder: pictures ? "Search a project image" : "Search a project file or folder", "aria-label": pictures ? "Search a project image" : "Search a project file or folder", autocomplete: "off", spellcheck: "false" })),
      ...over.hits.map((hit, n) => {
        const path = hit.path ?? hit;
        const folder = hit.kind === "folder";
        const count = Number(hit.fileCount);
        const label = folder ? `${path}/ (${count > 0 ? `${count} ${count === 1 ? "file" : "files"}` : "folder"})` : path;
        const pic = typeof hit.previewUrl === "string" && hit.previewUrl.startsWith("/api/chat/preview?") && /\.(?:png|jpe?g|webp|gif)$/i.test(path) && Number(hit.size) <= 5 * 1024 * 1024
          ? h("img", { class: "thumb", src: hit.previewUrl, alt: "" })
          : icon(folder ? "folder" : "file");
        return option(n, "take-attachment", { file: path, at: n }, pic, h("span", { class: "row-name" }, label));
      }),
      over.loading && h("p", { class: "hint", key: "file-loading" }, pictures ? "Looking for project images…" : "Looking for project files…"),
      over.error && h("p", { class: "hint is-stopped", key: "file-error" }, over.error),
      over.asked && !over.loading && !over.error && !over.hits.length && h("p", { class: "hint", key: "no-file" }, pictures ? "No image is called that." : "No file or folder is called that."),
    ]);
  }
  if (over.kind === "plugins") {
    const list = Array.isArray(v?.plugins) ? v.plugins : Object.entries(v?.plugins ?? {}).map(([name, caps]) => ({ name, caps }));
    fill(el, [
      h("p", { class: "hint", key: "plugins-note" }, "What your IDEs can use here. You can only look at this list."),
      ...list.map((p) => h("div", { class: "row plugin-row", role: "listitem", tabindex: "0", key: `plugin-${p.name}` }, faceOf(p.name), h("span", { class: "row-name" }, p.show ?? v.people[p.name]?.show ?? p.name), h("small", null, (p.caps ?? []).join(", ")))),
    ]);
  }
  if (over.kind === "names") text.setAttribute("aria-activedescendant", `over-${over.at}`);
}

const faceOf = (name) => {
  const p = name === "all" ? { ide: "all" } : v.people[name];
  return h("span", { class: "who" }, face(p.ide === "all" ? { ide: "all" } : p));
};

function lookForName() {
  const part = v ? partName(text.value.slice(0, text.selectionStart), v.team.members, v.human) : null;
  if (!part) {
    if (over.kind === "names") closeOver();
    return;
  }
  Object.assign(over, { kind: "names", from: part.from, hits: part.hits, at: 0 });
  drawOver();
}

let fileTimer = null;
function lookForFiles(words, kind = "all") {
  clearTimeout(fileTimer);
  Object.assign(over, { loading: true, error: null });
  drawOver();
  fileTimer = setTimeout(async () => {
    const got = await hub(`/api/chat/files?kind=${kind}&q=${encodeURIComponent(words)}`).catch(() => null);
    if (over.kind !== "files" && over.kind !== "images") return;
    if (!got) {
      Object.assign(over, { loading: false, error: "Project files could not be read. Try again.", hits: [], asked: false, at: 0 });
      drawOver();
      return;
    }
    const hits = Array.isArray(got.items) ? got.items : (got.files ?? []).map((path) => ({ path, name: String(path).split("/").at(-1) ?? path, kind: "file", previewUrl: null }));
    const taken = new Set(ui.attachments.map((a) => a.path));
    Object.assign(over, { hits: hits.filter((f) => !taken.has(f.path ?? f)), asked: true, loading: false, error: null, at: 0 });
    drawOver();
  }, 120);
}

function takeName(show) {
  const end = text.selectionStart;
  text.setRangeText(`@${show} `, over.from, end, "end");
  closeOver();
  drawBox();
  text.focus();
}

// ── sending ──────────────────────────────────────────────────────────────────

async function send() {
  const words = text.value.trim();
  if (!v || !words || busy) return;
  const plan = planFor(words);
  if (plan.problem) return;
  const files = ui.attachments.map((a) => a.path);
  const askFirst = Boolean(ui.askFirst);
  const chat = ui.section === "chats" ? ui.chat : "everyone";
  const ways = {
    say: () => ["/api/chat", { text: words, chat, files, askFirst, ...(ui.replyTo ? { replyTo: ui.replyTo.id } : {}), ...(plan.task ? { taskId: plan.task.id, to: plan.names } : {}) }],
    answer: () => ["/api/chat", { text: words, chat, files, ...(askFirst ? { askFirst: true } : {}), replyTo: plan.ask.id }],
    task: () => ["/api/chat/task", { text: words, to: plan.names[0], files, askFirst }],
    changes: () => ["/api/chat/decide", { id: ui.mode.id, accept: false, text: words }],
    case: () => ["/api/chat/case", { case: plan.ask.case, text: words }],
  };
  const [path, body] = ways[plan.how]();
  const before = { mode: ui.mode, replyTo: ui.replyTo, askFirst, attachments: ui.attachments, review: ui.review };
  // The box is empty at once, and full again if it didn't work.
  text.value = "";
  Object.assign(ui, { mode: null, replyTo: null, askFirst: false, attachments: [], review: null, newFrom: null });
  following = true;
  const done = await act(path, body, { at: "box", done: plan.how === "task" ? (said) => `${said.taskId} is with ${v.people[plan.names[0]]?.show ?? plan.names[0]}` : null });
  if (!done) {
    text.value = words;
    Object.assign(ui, before);
  } else if (plan.how === "task" && ui.section === "chats" && ui.chat !== "everyone") location.hash = `#tasks/${done.taskId}`;
  render();
  text.focus();
}

// ── what the buttons do ──────────────────────────────────────────────────────

const again = () => (render(), undefined);

const ACTS = {
  toggle: ({ what }) => (ui.open.has(what) ? ui.open.delete(what) : ui.open.add(what), again()),
  "toggle-folder": ({ folder }) => (ui.shut.has(folder) ? ui.shut.delete(folder) : ui.shut.add(folder), again()),
  "toggle-phase": ({ plan, phase, done, track }) => act("/api/chat/phase", { plan, phase, done: done === "true", ...(track ? { track } : {}) }),
  "refresh-logo": ({ name }) => act("/api/team/logo", { name }, { at: `member:${name}`, done: "Looked up the logo" }),
  look: () => setLook(ui.dark ? "light" : "dark"),
  menu,
  down() {
    following = true;
    follow();
    $("down").hidden = true;
  },
  earlier() {
    ui.older = true;
    load();
  },
  show({ id }) {
    ui.goTo = id;
    const target = v && v.items.find((i) => i.id === id);
    if (target && target.text && shorten(read(target.text))) ui.open.add(`text:${id}`);
    if ($(id)) goToMessage();
    else load(); // it is further back
  },
  "next-ask"({ step }) {
    const { asks } = askNow();
    ui.ask = (ui.ask + Number(step) + asks.length) % asks.length;
    ui.mode = null;
    again();
  },
  choose({ ask: id, option }) {
    const a = asksHere().find((x) => x.id === id);
    const o = a?.options[option];
    if (!o) return;
    const words = text.value.trim();
    if (o.act === "answer") act("/api/chat", { text: o.label, chat: a.chat, replyTo: a.id }, { at: "box" });
    if (o.act === "open") act("/api/chat/allow", { id: a.id }, { at: "box" });
    if (o.act === "approve-ask-first") ACTS["approve-ask-first"](a);
    if (o.act === "withdraw-ask-first") ACTS["withdraw-ask-first"](a);
    if (o.act === "cancel-ask-first") ACTS["cancel-ask-first"](a);
    if (o.act === "accept" || o.act === "decline") act("/api/team", { proposal: a.proposal, accept: o.act === "accept" }, { at: "box" });
    if (o.act === "keep") act("/api/chat/cancel", { id: a.id }, { at: "box" });
    if (o.act === "go-on") act("/api/chat/release", { case: a.case, text: words }, { at: "box" }).then((ok) => ok && words && ((text.value = ""), again()));
    if (o.act === "approve") act("/api/chat/decide", { id: a.id, accept: true }, { at: "box" }).then((ok) => ok && (ui.review = null));
    if (o.act === "code-review") {
      const who = v.team.reviewer ?? v.team.leads ?? v.team.backup ?? null;
      const what = `${a.taskId ?? "this delivery"}${a.commit ? ` on ${a.commit}` : ""}`;
      act("/api/chat", { text: `Please review ${what} before shipping.`, chat: a.chat ?? "everyone", ...(who ? { to: [who] } : {}), ...(a.id ? { replyTo: a.id } : {}) }, { at: "box", done: who ? `Asked ${v.people[who]?.show ?? who} to review the code` : "Asked for a code review" });
    }
    if (o.act === "changes") {
      ui.mode = { how: "changes", id: a.id, who: a.from, taskId: a.taskId };
      again();
      text.focus();
    }
  },
  cancel: ({ id }) => act("/api/chat/cancel", { id }),
  withdraw: ({ task, agent }) => act("/api/chat/withdraw", { task, agent }, { done: `${v.people[agent]?.show ?? "It"} no longer has ${task}` }),
  "approve-ask-first": (a) => act("/api/chat/allow", { id: a.id, askFirstId: a.askFirstId }, { at: "box" }),
  "withdraw-ask-first": (a) => act("/api/chat/withdraw", { task: a.taskId, agent: a.from }, { done: `${v.people[a.from]?.show ?? "It"} no longer has ${a.taskId}` }),
  "cancel-ask-first": (a) => act("/api/chat/cancel", { id: a.askFirstId }, { at: "box" }),
  wake: ({ agent }) => flyWake(agent, { agent }),
  demo: ({ agent }) => flyWake(agent, { agent, demo: true }),
  "stop-flight": ({ flight }) => act("/api/chat/skywake", { stop: flight }, { done: "Flight stopped" }),
  "stop-all-flights": () => act("/api/chat/skywake", { stop: "all" }, { done: "All flights stopped" }),
  "go-on": ({ agent }) => act("/api/chat/release", { agent }),
  reply({ id }) {
    const item = v.items.find((i) => i.id === id);
    if (!item) return;
    const line = item.text.replace(/\s+/g, " ").trim();
    ui.replyTo = { id, by: item.by, text: line.length > 60 ? `${line.slice(0, 60)}…` : line };
    ui.mode = null;
    again();
    text.focus();
  },
  "reply-ask": ({ ask: id }) => {
    const a = asksHere().find((x) => x.id === id);
    if (!a) return;
    if (a.kind === "case") {
      ui.mode = { how: "case", ask: a, names: a.about ?? [] };
      ui.replyTo = null;
    } else {
      const line = String(a.text ?? "").replace(/\s+/g, " ").trim();
      ui.replyTo = { id: a.id, by: a.from, text: line.length > 60 ? `${line.slice(0, 60)}…` : line };
      ui.mode = null;
    }
    ui.ask = 0;
    again();
    text.focus();
  },
  review({ id }) {
    ui.review = id;
    ui.ask = 0;
    again();
    // On the card and not on "Approve": a second Enter must not decide anything.
    $("ask").querySelector(".ask")?.focus();
  },
  async changes({ id }) {
    opener = document.activeElement;
    ui.side = { id };
    again();
    const side = await hub(`/api/chat/changes?id=${encodeURIComponent(id)}`).catch((err) => ({ id, problem: err.message }));
    if (ui.side?.id !== id) return;
    ui.side = side;
    again();
    $("side").querySelector("button")?.focus();
  },
  "close-side"() {
    ui.side = null;
    again();
    (opener?.isConnected ? opener : text).focus({ preventScroll: true });
  },
  copy: ({ text: words }) => copy(words),
  plus() {
    if (over.kind === "plus") return closeOver();
    over.kind = "plus";
    $("plus").setAttribute("aria-expanded", "true");
    drawOver();
    $("over").querySelector("button").focus();
  },
  "make-task"() {
    ui.mode = { how: "task", who: null };
    ui.replyTo = null;
    closeOver();
    again();
    text.focus();
  },
  "name-file"() {
    Object.assign(over, { kind: "files", hits: [], asked: false, loading: true, error: null, at: 0 });
    drawOver();
    $("file-words").focus();
    lookForFiles("", "all");
  },
  "toggle-ask-first"() {
    ui.askFirst = !ui.askFirst;
    closeOver();
    drawBox();
    text.focus();
  },
  "pick-files"() {
    Object.assign(over, { kind: "files", hits: [], asked: false, loading: true, error: null, at: 0 });
    drawOver();
    $("file-words").focus();
    lookForFiles("", "all");
  },
  "pick-images"() {
    Object.assign(over, { kind: "images", hits: [], asked: false, loading: true, error: null, at: 0 });
    drawOver();
    $("file-words").focus();
    lookForFiles("", "image");
  },
  "show-plugins"() {
    over.kind = "plugins";
    drawOver();
    $("over").querySelector(".plugin-row")?.focus();
  },
  "take-name": ({ name }) => takeName(name),
  "take-file"({ file }) {
    ui.attachments = [...ui.attachments, { path: file, name: file.split("/").at(-1) ?? file, kind: "file", previewUrl: null }].slice(0, 20);
    closeOver();
    drawBox();
    text.focus();
  },
  "take-attachment"({ at }) {
    const hit = over.hits[Number(at)];
    const path = hit?.path ?? hit;
    if (!path) return;
    const name = hit.name ?? String(path).split("/").at(-1) ?? String(path);
    ui.attachments = [...ui.attachments.filter((a) => a.path !== path), {
      path,
      name,
      kind: hit.kind ?? "file",
      size: hit.size ?? null,
      fileCount: hit.fileCount ?? null,
      previewUrl: typeof hit.previewUrl === "string" && hit.previewUrl.startsWith("/api/chat/preview?") && /\.(?:png|jpe?g|webp|gif)$/i.test(path) && Number(hit.size) <= 5 * 1024 * 1024 ? hit.previewUrl : null,
    }].slice(0, 20);
    closeOver();
    drawBox();
    text.focus();
  },
  "drop-file": ({ file }) => ((ui.attachments = ui.attachments.filter((a) => a.path !== file)), drawBox()),
  "drop-ask-first": () => ((ui.askFirst = false), drawBox()),
  "drop-mode": () => ((ui.mode = null), again(), text.focus()),
  "drop-reply": () => ((ui.replyTo = null), again(), text.focus()),

  "edit-member": ({ name }) => ((ui.editing = ui.editing === name ? null : name), (ui.sure = null), (ui.wrong = null), again()),
  async "remove-member"({ name }) {
    if (ui.sure !== name) {
      ui.sure = name;
      return again();
    }
    if (await act("/api/team", { change: { members: { [name]: { remove: true } } } }, { at: `member:${name}`, done: "Taken out. You can undo it at the end of this page." })) ui.editing = null;
    ui.sure = null;
    again();
  },
  pause: ({ agent = null, paused }) => act("/api/chat/pause", { agent, paused: paused === "true" }),
  "keep-lead": ({ lead }) => teamChange({ lead }),
  "team-file": ({ file }) => act("/api/team", { file }, { at: "team" }),
  proposal: ({ id, accept }) => act("/api/team", { proposal: id, accept: accept === "true" }, { at: "team" }),
  undo: () => act("/api/team", { undo: true }, { at: "team", done: "Undone" }),
};

const teamChange = (change) => act("/api/team", { change }, { at: "team", done: ({ changed }) => changed.join(" ") });

/** How the hub shows a member's name, for the wake toasts. */
function wakeShow(agent) {
  return v?.team.members.find((m) => m.name === agent)?.show ?? v?.people?.[agent]?.show ?? agent;
}

/** Wake an IDE or show its pointer flying; the pressed button says Flying... until the hub answers. */
async function flyWake(agent, body) {
  const which = body.demo ? "demo" : "wake";
  ui.flying = { agent, act: which };
  again();
  try {
    await act("/api/chat/wake", body, {
      at: `member:${agent}`,
      done: (said) => {
        ui.flying = null;
        return wakeSaid(wakeShow(agent), said, { dryRun: Boolean(body.dryRun), demo: Boolean(body.demo) });
      },
    });
  } finally {
    if (ui.flying?.agent === agent) ui.flying = null;
    again();
  }
}

function setLook(which) {
  look.choose(which);
  again();
}

const CHANGES = {
  lead: (el) => teamChange({ lead: el.value || null }),
  secondLead: (el) => teamChange({ secondLead: el.value || null }),
  backup: (el) => teamChange({ backup: el.value || null }),
  reviewer: (el) => teamChange({ reviewer: el.value || null }),
  sharedOwner: (el) => teamChange({ sharedOwner: el.value || null }),
  mode: (el) => teamChange({ supervision: { mode: el.value } }),
  "wake-mode": (el) => act("/api/team/wake-mode", { agent: el.dataset.agent, mode: el.value }, { at: `member:${el.dataset.agent}`, done: "Wake-up saved" }),
  "skywake-own": (el) => act("/api/chat/skywake", { agent: el.dataset.agent, on: el.checked }, { at: `member:${el.dataset.agent}`, done: el.checked ? "Own SkyWake is on" : "Own SkyWake is off" }),
  look: (el) => setLook(el.value),
  activity(el) {
    ui.activity = el.value;
    kept.set("activity", el.value);
    again();
  },
  async notify(el) {
    const wanted = el.checked;
    const may = wanted ? await Notification.requestPermission() : null;
    ui.notify = wanted && may === "granted";
    ui.notifyBlocked = Notification.permission === "denied";
    kept.set("notify", ui.notify ? "yes" : "no");
    again();
  },
  "task-who"(el) {
    ui.mode = { how: "task", who: el.value || null };
    drawBox();
    text.focus();
  },
};

const SUBMITS = {
  async "save-human"(form) {
    const said = Object.fromEntries(new FormData(form));
    const change = { human: { name: said.name.trim(), role: said.role.trim(), logoSource: said.logoSource.trim() } };
    if (await act("/api/team", { change }, { at: "human", done: ({ changed }) => (changed.length ? changed.join(" ") : "Nothing changed") })) ui.editing = null;
    again();
  },
  async "save-member"(form) {
    const { name } = form.dataset;
    const said = Object.fromEntries(new FormData(form));
    const change = { members: { [name]: { label: said.label.trim(), ide: said.ide, logoSource: said.logoSource.trim(), job: said.job, owns: said.owns.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), model: said.model.trim(), worktree: said.worktree.trim() } } };
    if (await act("/api/team", { change }, { at: `member:${name}`, done: ({ changed }) => (changed.length ? changed.join(" ") : "Nothing changed") })) ui.editing = null;
    again();
  },
  async "add-member"(form) {
    const { ide, name } = Object.fromEntries(new FormData(form));
    const label = name.trim();
    const wanted = label.toLowerCase().replace(/[^a-z0-9 ._-]+/g, "-").replace(/^-+|-+$/g, "");
    if (!wanted) {
      ui.wrong = { at: "add", say: "Give it a name." };
      return again();
    }
    if (await act("/api/team", { change: { members: { [wanted]: { label, ...(ide ? { ide } : {}), owns: [] } } } }, { at: "add" })) {
      form.reset();
      ui.editing = wanted;
    }
    again();
  },
  minutes: (form) => teamChange({ supervision: Object.fromEntries([...new FormData(form)].map(([k, n]) => [k, Number(n)])) }),
};

// ── listening ────────────────────────────────────────────────────────────────

document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-act]");
  if (over.kind && !e.target.closest("#write")) closeOver();
  if (!el) return;
  if (el.tagName === "A") e.preventDefault();
  if (!v && el.dataset.act !== "look") return;
  ACTS[el.dataset.act]?.({ ...el.dataset });
});
document.addEventListener("change", (e) => CHANGES[e.target.dataset?.change]?.(e.target));
document.addEventListener("submit", (e) => {
  e.preventDefault();
  if (e.target.id === "box") send();
  else SUBMITS[e.target.dataset.submit]?.(e.target);
});

let findTimer = null;
document.addEventListener("input", (e) => {
  if (e.target === text) {
    lookForName();
    drawBox();
  } else if (e.target.id === "file-words") lookForFiles(e.target.value, over.kind === "images" ? "image" : "all");
  else if (e.target.id === "find") {
    const words = e.target.value.trim();
    clearTimeout(findTimer);
    ui.found = words ? { words, items: ui.found?.items ?? null } : null;
    render();
    if (!words) return;
    findTimer = setTimeout(async () => {
      const got = await hub(`/api/chat/find?q=${encodeURIComponent(words)}`).catch(() => ({ items: [] }));
      if (ui.found?.words === words) ui.found.items = got.items;
      render();
    }, 160);
  }
});

const step = (n) => {
  over.at = (over.at + n + over.hits.length) % over.hits.length;
  drawOver();
  $(`over-${over.at}`)?.scrollIntoView({ block: "nearest" });
};

document.addEventListener("keydown", (e) => {
  if (e.isComposing) return;
  const { key } = e;
  if (key === "Escape") {
    if (over.kind) closeOver(), text.focus();
    else if (document.body.classList.contains("menu")) menu();
    else if (ui.side) ACTS["close-side"]();
    else if (ui.mode || ui.replyTo) (ui.mode = null), (ui.replyTo = null), again();
    else return;
    return e.preventDefault();
  }
  const picking = (over.kind === "names" && e.target === text) || ((over.kind === "files" || over.kind === "images") && e.target.id === "file-words");
  if (picking && over.hits.length) {
    if (key === "ArrowDown") return step(1), e.preventDefault();
    if (key === "ArrowUp") return step(-1), e.preventDefault();
    if ((key === "Enter" && !e.shiftKey) || (key === "Tab" && !e.shiftKey)) {
      e.preventDefault();
      return over.kind === "names" ? takeName(over.hits[over.at].show) : ACTS["take-attachment"]({ at: over.at });
    }
  }
  if (over.kind === "plus" && ["ArrowDown", "ArrowUp"].includes(key)) {
    const all = [...$("over").querySelectorAll("button")];
    all[(all.indexOf(document.activeElement) + (key === "ArrowDown" ? 1 : -1) + all.length) % all.length].focus();
    return e.preventDefault();
  }
  if (e.target === text && key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    send();
  }
  if (e.target.id === "file-words" && key === "Enter") e.preventDefault();
});

scroll.addEventListener("scroll", () => {
  // With a new size it wasn't you who moved: the end did.
  if (sizeNow() === size) following = atEnd();
  if (!atEnd()) return;
  $("down").hidden = true;
  shownLast = v?.items.at(-1)?.id ?? null;
  if (v) markRead();
}, { passive: true });
// The font arrives, an answer opens, the box grows: the end moves, and you with it.
const sizes = new ResizeObserver(() => {
  follow();
  size = sizeNow();
});
sizes.observe(scroll);
sizes.observe($("talk"));
addEventListener("hashchange", goWhere);
addEventListener("focus", () => v && markRead());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  // What came while you were away is new again.
  ui.fresh = true;
  load();
});
look.follow(again);
listen(soon);
// Who is listening and how long something waits change without any message.
setInterval(() => document.visibilityState === "visible" && load(), 30_000);

goWhere();
