/**
 * The IDEs SkyWake can wake: how their programs are called on each system, and
 * how to tell their chat box from every other field.
 *
 * Without a chat box that is recognised, nothing is typed. So a name is only in
 * here when somebody saw it. `seen` says when and where; without it the name is
 * a guess that still has to be tried.
 */
import { openChatIs } from "./chats.mjs";

/** Never the chat box, whatever else fits. */
const NOT = Object.freeze(["search", "find", "filter", "terminal", "editor group", "rename", "commit message", "address", "url", "password", "speech"]);

const WINDOWS = "Windows, 30 Dec 2026";

/**
 * - `programs`: the program file without its ending. Upper and lower case, spaces and dashes don't matter.
 * - `titled`: its window title names the open folder.
 * - `named`: it always names the open folder, as a text or button of its own.
 * - `records`: the program keeps records of its chats, by which chats.mjs tells whose chat is
 *   open. Codex: the document of its window carries the name of the open chat, compared in
 *   memory with the chats that ran in this folder.
 * - `box.words`: what the field is called or hints at, from its beginning.
 * - `box.keys`: the program's own id of the field. `box.send`: its Send button, by name or id.
 * - `box.stop`: what the button beside the box says while the program works, when it doesn't say
 *   Stop: by its whole name, and only beside its own box (Antigravity: "Cancel (Ctrl+D)"). A Cancel
 *   in a dialog or in another program is no sign of work.
 * - `box.grey`: the grey text of the empty box, for a program that hands it out as if somebody had typed it.
 * - `box.typed`: only keys go in. Its editor keeps the text itself, and one that is set from outside could tear its page.
 * - `box.hidden`: shows its controls only when it is asked like a screen reader would.
 * - `box.queue`: the button that goes on with its paused queue, and the one that each waiting line has.
 * - `box.asks`: what it asks instead of sending, and the two buttons that throw nothing away. `over`
 *   is what the question says once it is answered.
 * - `show`: how a chat that isn't on the screen just now is shown (show.mjs). Only what somebody
 *   saw in a real window stands here. `show.tab`: the tab or button that shows the chat; pressed
 *   only when no box is there, because a second press would close it. `show.more`: the button that
 *   lists what didn't fit, with that tab among its items. `show.project`: true when a button named
 *   like the project heads the project's chats and the first row under it is the newest chat. That
 *   button opens the list when it is closed and closes it when it is open; it never opens a chat,
 *   so it is pressed only when the list is closed (show.mjs).
 */
export const TARGETS = Object.freeze({
  opencode: { label: "OpenCode", programs: ["OpenCode"], box: { words: ["Ask anything"], send: ["Send"], seen: WINDOWS } },
  zcode: {
    label: "ZCode", programs: ["ZCode"], named: true,
    box: { words: ["Ask for follow-up changes", "Ask ZCode anything", "Keep typing to queue"], send: ["Send"], queue: { go: "Continue sending queued items in order", each: "Remove queued message" }, asks: { title: "Send message?", send: "Send message", close: "Close", over: "Clear the 0 previously queued messages?" }, seen: WINDOWS },
    // Seen on Windows on 31 December 2026: a button named like the folder heads its chats, the first
    // row under it is the newest, and the open project stands in a button at the top: "thedelegator · main".
    // Pressing OMAI_Engine's button that day opened no chat, only closed its list.
    show: { project: true },
  },
  stepcode: { label: "StepCode", programs: ["StepCode", "Step Code"], named: true, box: { words: ["Type a message", "Enter queues"], keys: ["prompt"], send: ["Send", "sendButton"], seen: WINDOWS } },
  // The team's VS Code works in "Ask Grok" of the extension AnUnknownArtist.xgrok 1.4.8. Its package.nls.json
  // calls the view and its tab in the activity bar "Grok Chat" (read on 31 December 2026, not yet seen in
  // the window): the bar is full, 21 tabs from Explorer to Augment, and the rest hides behind "Additional
  // Views" [16,971,36,36]. The tab "AFK Pilot" [16,531,36,36] is another Grok extension: never that one.
  vscode: { label: "VS Code", programs: ["Code", "Visual Studio Code", "Code - Insiders"], titled: true, box: { words: ["Ask Grok"], send: ["Send", "send-btn"], seen: WINDOWS }, show: { tab: ["Grok Chat"], more: "Additional Views" } },
  cursor: { label: "Cursor", programs: ["Cursor"], titled: true, box: { words: ["Prompt"], send: ["Send"], seen: WINDOWS } },
  dsh: { label: "DeepSeek Harness", programs: ["DeepSeek Harness", "dsh"], box: { words: ["Message or run a task", "Cmd/Ctrl+Enter steers"], send: ["Send message"], seen: WINDOWS } },
  // While Antigravity works, the button beside its box is "Cancel (Ctrl+D)", where "Send message" stands
  // when it is idle, and its permissions button is off. Seen on Windows on 1 January 2027, at work from
  // 01:36 to 01:41 and idle at 01:41, in a window 501 wide: box [223,549,257,40], the button [450,591,28,28]
  // (Send message off there while the box is empty), the permissions button [386,591,28,28].
  antigravity: { label: "Antigravity", programs: ["Antigravity IDE", "Antigravity"], titled: true, box: { words: ["Message input"], send: ["Send message"], stop: ["Cancel (Ctrl+D)"], seen: "Windows, 1 Jan 2027 (Cancel (Ctrl+D) while it works, Send message when it is idle; Message input 30 Dec 2026)" }, seen: "Windows, 30 Dec 2026" },
  workbuddy: { label: "WorkBuddy", programs: ["WorkBuddyAI-app", "WorkBuddyAI", "WorkBuddy", "CodeBuddy"], box: { words: [], grey: ["Ask anything. Use @ to add context and / for skills and commands."], send: ["Send"], typed: true, hidden: true, seen: "Windows, 31 Dec 2026" } },
  claude_code: { label: "Claude", programs: ["Claude"], named: true, box: { words: ["Prompt", "Reply to Claude", "Write your prompt to Claude", "Reply"], send: ["Send", "Send message"], seen: "Windows, 31 Dec 2026" } },
  // Codex runs inside the window of the ChatGPT program on this PC. That window holds the user's
  // own chats too, and its list at the side names projects and chats alike. Whose chat is open is
  // judged by the program's own records (`records`): the document of the window carries the name
  // of the open chat, and chats.mjs tells which names ran in this folder. The box was seen on
  // 31 December 2026, empty, with no Send button; the other two words are older guesses.
  codex: { label: "Codex", programs: ["Codex", "ChatGPT"], named: true, records: "codex", box: { words: ["Work with Codex", "Ask for follow-up changes", "Ask Codex"], send: [], seen: "Windows, 31 Dec 2026 (Work with Codex; the other two words are guesses)" }, seen: "Windows, 31 Dec 2026" },
  // Kavun Code, seen on Windows on 31 December 2026: its box is "Message Kavun" (key prompt), empty
  // and focused, with "Send (Enter)" beside it, off while the box is empty. No Stop was shown, as
  // nothing ran. The window's title names the open folder, as "thedelegator — Kavun Code": `titled`.
  // The list at the side names the project whatever chat is open (its button "thedelegator"), so it
  // is no `named`. Whether the title follows when another project is opened in the same window was
  // not seen.
  kavun: { label: "Kavun Code", programs: ["Kavun Code"], titled: true, box: { words: ["Message Kavun"], keys: ["prompt"], send: ["Send (Enter)"], seen: "Windows, 31 Dec 2026" }, seen: "Windows, 31 Dec 2026" },
});

/** Members whose name says something else than their program. */
const ALIAS = Object.freeze({ vsc: "vscode", vscode: "vscode", code: "vscode", grok: "cursor", deepseek: "dsh", claude: "claude_code", claudecode: "claude_code", agy: "antigravity", codebuddy: "workbuddy" });

const low = (v) => String(v ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
const plain = (v) => low(v).replace(/[^\p{L}\p{N}]+/gu, "");
/** Without the signs that have no width: an empty box may hold some. */
const seen = (v) => String(v ?? "").replace(/[\u200b-\u200d\u2060\ufeff]/g, "").trim();

/** The program of a member: by its IDE, else by its name. Null for an unknown one. */
export function targetFor({ ide = null, agent = "" } = {}) {
  const name = low(agent).split(/[-_ .]/)[0];
  const id = [low(ide), ALIAS[low(ide)], ALIAS[name], name].find((k) => k && Object.hasOwn(TARGETS, k));
  return id ? { id, ...TARGETS[id] } : null;
}

/** Is this one of these programs? "opencode-bin" is OpenCode, "codec" isn't Code. */
export function programIs(program, names = []) {
  const p = low(program).replace(/\.(exe|app)$/, "");
  return p !== "" && names.some((n) => plain(p) === plain(n) || p.startsWith(`${low(n)}-`));
}

/** Any program of an IDE in the table, whoever is in the team. */
export const isIde = (program) => Object.values(TARGETS).some((t) => programIs(program, t.programs));

/**
 * The window of an IDE for this project. An editor writes the open folder into
 * its title, so a window of it without that name belongs to another project.
 */
export function windowOf(windows = [], target, project) {
  const mine = windows.filter((w) => programIs(w.program, target.programs));
  const here = mine.filter((w) => low(w.title).includes(low(project)));
  const list = here.length || target.titled ? here : mine;
  return list.find((w) => !w.minimised) ?? list[0] ?? null;
}

/**
 * Does the open chat belong to another project? Only for programs that always
 * name the open folder: a line typed there would land in somebody else's chat. In
 * a narrow window ZCode writes the branch behind it, as in "shop · main". Claude has
 * a button "Folder: shop".
 *
 * A list at the side names every project, open or not, and in the window of ChatGPT
 * the user's own chats too. It is no proof. Only what stands at the open chat counts,
 * and in doubt the chat is somebody else's.
 */
/** Does this name name the project, alone? "Folder: shop", "thedelegator · main" and "C:\\x\\shop" do. */
const namesProject = (name, project) => low(name).replace(/^folder: /, "").split(" · ")[0].split(/[\\/]/).at(-1) === low(project);
export const isElsewhere = (controls = [], target, project, chats = []) => {
  if (!target?.named) return false;
  const here = low(project);
  const names = (c) => namesProject(c?.name, here);
  if (target.records) {
    // Codex in the window of ChatGPT: the document of the window carries the name of the open chat,
    // and the program's records (chats.mjs) tell which names ran in this folder. Compared in memory.
    // No records, or nothing proven: nothing is proven, so the chat is somebody else's. No text at
    // the chat counts, it may be a word in one of the user's own chats.
    return !openChatIs(controls, chats);
  }
  if (target.show?.project) {
    // The open project stands in a head line at the top, as "thedelegator · main".
    const open = headProject(controls);
    if (open !== null) return open !== here;
    // No head line to read: the project's own button in the list proves nothing about the open chat.
    const listed = projectHead(controls, here);
    return !controls.some((c) => c !== listed && names(c));
  }
  return !controls.some(names);
};

/** Seen on ZCode's button of a project with unread tasks, 31 December 2026: "OMAI_Engine Project has unread tasks". */
const UNREAD = "project has unread tasks";
/**
 * The project's own button in a list of projects (ZCode). By its name alone, so that a
 * chat title that happens to hold the folder's name never counts.
 */
export const projectHead = (controls = [], project) => {
  const here = low(project);
  return controls.find((c) => c?.role === "button" && c.on !== false && (low(c?.name) === here || low(c?.name) === `${here} ${UNREAD}`)) ?? null;
};

/**
 * The project named in the head line at the top of the window, as "thedelegator · main". Only
 * when that project has a button of its own in the list. Null when no line up there names one.
 */
export function headProject(controls = []) {
  const line = controls.find((c) => ["button", "text", "group"].includes(c?.role) && (c.place?.[1] ?? 99) < 60 && /^[^\r\n·]{1,80} · \S.{0,60}$/.test(seen(c.name)));
  if (!line) return null;
  const open = low(line.name).split(" · ")[0].split(/[\\/]/).at(-1);
  return projectHead(controls, open) ? open : null;
}

/**
 * The newest chat of a project in its list: the first row under the project's button and
 * above the next project's. Null when the list is closed or shows nothing.
 */
export function newestChat(controls = [], head) {
  if (!head?.place) return null;
  const [x, y, , h] = head.place;
  const next = controls.filter((c) => c?.role === "button" && c.place && c.place[0] === x && c.place[1] > y && Math.abs(c.place[3] - h) <= 1).map((c) => c.place[1]);
  const end = next.length ? Math.min(...next) : Infinity;
  return controls
    .filter((c) => c?.role === "item" && c.on !== false && c.place && c.place[0] === x && c.place[1] >= y + h && c.place[1] < end)
    .sort((a, b) => a.place[1] - b.place[1])[0] ?? null;
}

/** The tab or button that shows the chat, by its name: "Grok Chat", also "Grok Chat (Ctrl+…)". */
export const showControl = (controls = [], names = []) => controls.find((c) => ["tab", "button", "menuitem", "item"].includes(c?.role) && c.on !== false && names.some((n) => { const t = low(c.name), w = low(n); return t === w || t.startsWith(`${w} (`); })) ?? null;

const starts = (control, words) => words.some((w) => [control.name, control.hint].some((v) => low(v).startsWith(low(w))));
const names = (control, words) => words.some((w) => [control.name, control.hint, control.key].some((v) => low(v).includes(w)));
/** A page is a document too, but only an editor's can be written in. */
export const canWrite = (c) => c?.role === "field" || (["combo", "document"].includes(c?.role) && Boolean(c.can?.includes("fill")));
const isBox = (c) => canWrite(c) && c.on !== false && !c.secret;
/**
 * Some programs hand out the grey text of an empty box as if somebody had typed it.
 * The table knows that text, so it becomes the hint, and the step takes it along to
 * the hands. A box that shows nothing else is empty. The whole text has to be the
 * same: in doubt it is the user's.
 */
function withHint(box, grey) {
  const shown = grey.find((text) => low(text) === low(seen(box.value)));
  return { ...box, value: shown ? "" : box.value, hint: box.hint || shown || grey[0] || "" };
}
const middle = ({ place = [0, 0, 0, 0] }) => [place[0] + place[2] / 2, place[1] + place[3] / 2];
/** Whether a control stands inside the box, as the text that is written there. */
export function isInside(control, box) {
  if (!control?.place || !box?.place) return false;
  const [left, top, width, height] = box.place;
  const [x, y] = middle(control);
  return x >= left && x <= left + width && y >= top && y <= top + height;
}
/** A chat box stands at the bottom, so of two that fit the lower one counts. */
const lowest = (list) => list.reduce((best, c) => (!best || middle(c)[1] > middle(best)[1] ? c : best), null);
/** Pixels from the middle of a button to the edge of a box. */
function farFrom({ place: [left, top, width, height] = [0, 0, 0, 0] }, button) {
  const gap = (at, start, size) => Math.max(0, start - at, at - (start + size));
  const [x, y] = middle(button);
  return gap(x, left, width) + gap(y, top, height);
}
const BESIDE = 120;
/** While an IDE works, this stands where its Send button was. */
const STOP = /^(?:stop|interrupt)(?: (?:generating|generation|response|streaming|claude|codex|agent|run|task))?$/;

/**
 * The chat box among the controls of a window, and the buttons beside it.
 * @returns {{ box: object|null, by: "words"|"keys"|"send"|null, send: object|null, stop: object|null }}
 */
export function findChatBox(controls = [], { words = [], keys = [], send = [], grey = [], stop = [] } = {}) {
  const wanted = send.map(low);
  // A program that doesn't say Stop says it in its own words (`box.stop`), by the whole name, and only beside its own box.
  const working = (name) => { const n = low(name); return STOP.test(n) || stop.some((w) => low(w) === n); };
  const sendButton = lowest(controls.filter((c) => c?.role === "button" && (wanted.includes(low(c.name)) || wanted.includes(low(c.key)))));
  const boxes = controls.filter(isBox);
  const stopButton = (box) => controls.find((c) => c?.role === "button" && c.on !== false && working(c.name) && farFrom(box, c) <= BESIDE) ?? null;
  const isGrey = (c) => grey.some((text) => low(text) === low(seen(c.value)));
  const found = (box, by) => ({ box: box && withHint(box, grey), by, send: sendButton, stop: box && stopButton(box) });
  const byWords = lowest(boxes.filter((c) => starts(c, words) || isGrey(c)));
  if (byWords) return found(byWords, "words");
  const others = boxes.filter((c) => !names(c, NOT));
  const byKeys = lowest(others.filter((c) => keys.some((k) => low(k) === low(c.key))));
  if (byKeys) return found(byKeys, "keys");
  // A box that never has a name is also the one beside the Stop button, which stands there while the IDE works.
  const button = sendButton ?? (grey.length ? lowest(controls.filter((c) => c?.role === "button" && c.on !== false && STOP.test(low(c.name)))) : null);
  if (!button) return found(null, null);
  // The name is missing or new: the wide field right beside its Send button.
  const near = others
    .filter((c) => c.place?.[2] >= 160)
    .map((c) => ({ c, far: farFrom(c, button) }))
    .filter((x) => x.far <= BESIDE)
    .sort((a, b) => a.far - b.far);
  return near.length ? found(near[0].c, "send") : found(null, null);
}

const buttonsIn = (controls, name) => controls.filter((c) => c?.role === "button" && c.on !== false && low(c.name) === low(name));
/**
 * The button that goes on with a paused queue, and the lines that wait in it. ZCode
 * pauses its queue when an answer failed. Null while it isn't paused. No lines: one of
 * them can't be seen, so nobody knows whose they are.
 * @returns {{ go: object, lines: string[] } | null}
 */
export function pausedQueue(controls = [], queue = null) {
  const [go] = queue ? buttonsIn(controls, queue.go) : [];
  const each = go ? buttonsIn(controls, queue.each) : [];
  const rows = controls.filter((c) => c?.role === "item" && each.some((b) => isInside(b, c)));
  return go ? { go, lines: rows.length === each.length ? rows.map((c) => String(c.name ?? "")) : [] } : null;
}

/**
 * What a program asks in front of its chat box instead of sending. While lines wait in
 * its paused queue, ZCode does that: "Send message" only sends, "Close" takes the
 * question back, and "Clear queue" would throw the waiting lines away.
 *
 * Only the question of the table counts, and only with both buttons in it. A window may
 * have a button "Close" of its own, and that one closes the program.
 *
 * `over`: it is answered, and only stands there because its window doesn't draw. That is
 * so for hours while the monitor is off.
 * @returns {{ title: string, send: object, close: object, over: boolean } | null}
 */
export function questionIn(controls = [], asks = null) {
  const frame = asks && controls.find((c) => c && !["text", "button"].includes(c.role) && low(c.name) === low(asks.title));
  if (!frame) return null;
  const [send] = buttonsIn(controls, asks.send).filter((c) => isInside(c, frame));
  const [close] = buttonsIn(controls, asks.close).filter((c) => isInside(c, frame));
  return send && close ? { title: asks.title, send, close, over: controls.some((c) => low(c?.name).endsWith(low(asks.over))) } : null;
}

/**
 * The program doesn't give the text of this box. An empty one has the value "". Here
 * nobody knows what stands in it: maybe half-written text, maybe a line that never left.
 */
export const isUnread = (box) => Boolean(box) && typeof box.value !== "string";

/**
 * Half-written text of the user in the box, or "". Some programs hand out
 * their grey hint as if it were text, so that one doesn't count. In doubt it is
 * the user's text, and nothing is typed.
 */
export function draftIn(control, words = []) {
  const value = seen(control?.value);
  const v = low(value);
  if (!v || v === low(control.hint)) return "";
  const isHint = (w) => (v === low(control.name) && v.startsWith(w)) || v.startsWith(`${w}...`);
  return words.map(low).some(isHint) ? "" : value;
}
