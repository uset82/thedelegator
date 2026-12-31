// The chat is found also when it isn't on the screen (SW20-32). Pretend controls, no windows.
// The names and places are the ones seen in the real windows on Windows on 31 December 2026.
import test from "node:test";
import assert from "node:assert/strict";
import { findChatBox, headProject, isElsewhere, newestChat, pausedQueue, projectHead, questionIn, showControl, TARGETS, targetFor } from "../lib/skywake/targets.mjs";
import { showChat } from "../lib/skywake/show.mjs";

const PROJECT = "thedelegator";
const field = (name, place = [338, 827, 937, 41], value = "") => ({ id: "1.2.3.1", role: "field", name, hint: "", key: "", place, value, on: true, focused: false, secret: false, can: ["press", "fill"] });
const button = (name, place) => ({ id: "1.2.3.2", role: "button", name, hint: "", key: "", place, on: true, can: ["press"] });
const item = (name, place) => ({ id: "1.2.3.3", role: "item", name, hint: "", key: "", place, on: true, can: ["press", "scroll"] });
const tab = (name, place) => ({ id: "1.2.3.4", role: "tab", name, hint: "", key: "", place, on: true, can: ["press"] });

/** What the core makes of a look: the same three functions it uses. */
function seenByTheCore(controls, target, project = PROJECT, more = 0) {
  const seen = { ok: true, reason: null, detail: "", controls, more };
  const found = { seen, ...findChatBox(controls, target.box), queue: pausedQueue(controls, target.box.queue), question: questionIn(controls, target.box.asks) };
  if (!more && isElsewhere(controls, target, project)) found.elsewhere = "It doesn't show that the project is open in it.";
  return found;
}

/** A world of looks in order, and a memory of what was pressed. */
function world(states, target) {
  const founds = states.map((controls) => (controls?.seen ? controls : seenByTheCore(controls, target)));
  let looks = 0;
  const pressed = [];
  const pauses = [];
  // The first look after the start shows the second state, and so on; the last one stays.
  const look = async () => founds[Math.min(++looks, founds.length - 1)];
  const press = async (c) => { pressed.push(`${c.role}:${c.name}`); return { ok: true, reason: null, detail: "" }; };
  const pause = async (ms) => { pauses.push(ms); };
  return {
    get looks() { return looks; },
    pressed,
    pauses,
    target,
    look,
    press,
    pause,
    run: (extra = {}) => showChat({ found: founds[0], look, press, target, project: PROJECT, pause, ...extra }),
  };
}

// ── the table: only what was seen ──────────────────────────────────────────────
test("table: Codex runs in the window of ChatGPT here, and counts only where the project is named", () => {
  const codex = targetFor({ agent: "codex" });
  assert.ok(codex.programs.includes("ChatGPT"), "ChatGPT is a program of Codex");
  assert.ok(codex.programs.includes("Codex"), "Codex stays a program of Codex");
  assert.equal(codex.named, true, "Codex only counts where a control names the project");
  assert.ok(codex.box.words.includes("Work with Codex"), "the box is called Work with Codex");
  assert.match(codex.box.seen, /31 Dec 2026/);
  assert.equal(codex.box.send.length, 0, "no Send button was seen while the box was empty, so none is claimed");
  assert.equal(codex.show, undefined, "nothing is known that shows a Codex chat, so nothing may be pressed there");
});

test("table: VS Code keeps its box and claims nothing yet that shows it", () => {
  const vscode = targetFor({ ide: "vsc" });
  assert.equal(vscode.id, "vscode");
  assert.deepEqual(vscode.box.words, ["Ask Grok"]);
  assert.equal(vscode.show, undefined, "the name of the tab was read in the extension's manifest only, not seen in the window");
});

// ── p2: Codex ──────────────────────────────────────────────────────────────────
const CODEX = TARGETS.codex;
const codexBox = () => field("Work with Codex", [323, 758, 713, 40]);
/** A mark of this project in the column of the chat itself. Pretend: what such a mark looks like was not seen yet. */
const atTheChat = () => button(PROJECT, [323, 96, 110, 24]);
/** The project in the list at the side of the window of ChatGPT. It names chats and projects alike. */
const inTheSideList = () => button(PROJECT, [10, 300, 200, 28]);

test("Codex: a chat of this project is found, and nothing is pressed", async () => {
  const w = world([[codexBox(), button("New chat", [8, 45, 28, 28]), atTheChat()]], CODEX);
  const out = await w.run();
  assert.ok(out?.box, "the chat box is there");
  assert.equal(out.box.name, "Work with Codex");
  assert.equal(w.pressed.length, 0, "nothing is pressed");
  assert.equal(w.looks, 0, "nobody looks again");
});

test("Codex: a private chat gives null and nothing is pressed", async () => {
  const w = world([[codexBox(), button("New chat", [8, 45, 28, 28]), button("Show sidebar", [6, 4, 28, 28]), button("Dictate", [975, 806, 29, 28])]], CODEX);
  assert.equal(await w.run(), null);
  assert.equal(w.pressed.length, 0, "the sidebar is not opened to go looking: the window holds the user's own chats");
  assert.equal(w.looks, 0);
});

test("Codex: the project in the list at the side is no proof: null, and nothing is pressed", () => {
  // The list at the side names the project while a private chat may be open.
  assert.equal(isElsewhere([codexBox(), inTheSideList()], CODEX, PROJECT), true, "left of the chat's column counts for nothing");
  assert.equal(isElsewhere([codexBox(), button(PROJECT, [50, 120, 120, 24])], CODEX, PROJECT), true, "also higher up, as long as it is left of the chat");
  assert.equal(isElsewhere([codexBox(), atTheChat()], CODEX, PROJECT), false, "in the column of the chat itself it counts");
  assert.equal(isElsewhere([codexBox(), { role: "text", name: PROJECT }], CODEX, PROJECT), true, "a control without a place counts for nothing");
  assert.equal(isElsewhere([codexBox(), atTheChat()], CODEX, "shop"), true, "another project looks elsewhere");
});

test("Codex: a chat of another project gives null and nothing is pressed", async () => {
  const w = world([[codexBox(), button("Folder: shop", [323, 96, 110, 24])]], CODEX);
  assert.equal(await w.run(), null);
  assert.equal(w.pressed.length, 0);
});

test("Codex: a window that was just opened gets its chat after 8 seconds", async () => {
  const w = world([
    [button("New chat", [8, 45, 28, 28])],
    [button("New chat", [8, 45, 28, 28])],
    [button("New chat", [8, 45, 28, 28])],
    [button("New chat", [8, 45, 28, 28])],
    [button("New chat", [8, 45, 28, 28])],
    [button("New chat", [8, 45, 28, 28])],
    [button("New chat", [8, 45, 28, 28])],
    [button("New chat", [8, 45, 28, 28])],
    [codexBox(), button("New chat", [8, 45, 28, 28]), atTheChat()],
  ], CODEX);
  const out = await w.run({ fresh: true });
  assert.ok(out?.box, "the chat box is there after 8 seconds");
  assert.equal(w.looks, 8);
  assert.deepEqual([...new Set(w.pauses)], [1000], "it looks once a second");
  assert.equal(w.pressed.length, 0);
});

test("Codex: a window that was just opened and shows no chat gives null after 20 looks", async () => {
  const w = world([[button("New chat", [8, 45, 28, 28])]], CODEX);
  assert.equal(await w.run({ fresh: true }), null);
  assert.equal(w.looks, 20);
  assert.equal(w.pressed.length, 0, "a window without the box is not pressed into showing it");
});

test("the signal ends the waiting at once", async () => {
  const control = new AbortController();
  const w = world([[button("New chat", [8, 45, 28, 28])]], CODEX);
  await w.run({ fresh: true, signal: control.signal, pause: async () => { control.abort(); } });
  assert.equal(w.looks, 0, "nobody looks once the signal came");
});

test("the signal that comes during a look ends it too", async () => {
  const control = new AbortController();
  const w = world([[button("New chat", [8, 45, 28, 28])], [codexBox(), button(PROJECT, [10, 300, 200, 28])]], CODEX);
  const out = await showChat({ found: seenByTheCore([button("New chat", [8, 45, 28, 28])], CODEX), look: async () => { control.abort(); return w.look(); }, press: w.press, target: CODEX, project: PROJECT, fresh: true, pause: async () => {}, signal: control.signal });
  assert.equal(out, null);
});

// ── p3: VS Code ────────────────────────────────────────────────────────────────
// The name of the tab was read in the extension's manifest today and not yet seen in the
// window. The mechanism is tested with it here; the row of the table gets `show` once it is seen.
const VSCODE_WITH_TAB = { ...TARGETS.vscode, show: { tab: ["Grok Chat"], more: "Additional Views" } };
const grokChat = () => [field("Ask Grok", [907, 1036, 905, 20]), button("Send", [1794, 1105, 24, 22])];

test("VS Code: a closed chat is opened with one press, then found", async () => {
  const w = world([
    [tab("Explorer (Ctrl+Shift+E)", [16, 47, 36, 36]), tab("Grok Chat", [16, 1015, 36, 36]), button("Toggle Chat", [1242, 14, 33, 23])],
    [tab("Explorer (Ctrl+Shift+E)", [16, 47, 36, 36]), tab("Grok Chat", [16, 1015, 36, 36])],
    [tab("Grok Chat", [16, 1015, 36, 36]), ...grokChat()],
  ], VSCODE_WITH_TAB);
  const out = await w.run();
  assert.ok(out?.box, "the chat box is there");
  assert.equal(out.box.name, "Ask Grok");
  assert.deepEqual(w.pressed, ["tab:Grok Chat"], "the tab is pressed once");
  assert.equal(w.looks, 2);
});

test("VS Code: a chat that is there already gets no press", async () => {
  const w = world([[tab("Grok Chat", [16, 1015, 36, 36]), ...grokChat()]], VSCODE_WITH_TAB);
  const out = await w.run();
  assert.ok(out?.box);
  assert.equal(w.pressed.length, 0, "a second press would close it");
  assert.equal(w.looks, 0);
});

test("VS Code: no such tab and no list gives null, with nothing pressed", async () => {
  const w = world([[tab("Explorer (Ctrl+Shift+E)", [16, 47, 36, 36]), button("Toggle Chat", [1242, 14, 33, 23])]], VSCODE_WITH_TAB);
  assert.equal(await w.run(), null);
  assert.equal(w.pressed.length, 0, "Toggle Chat is never pressed: it closes the chat that is open");
});

// ── p4: ZCode ──────────────────────────────────────────────────────────────────
const ZCODE = TARGETS.zcode;
const zcodeBox = (value = "") => field("Keep typing to queue follow-up changes", [338, 827, 937, 41], value);
/** The sidebar of ZCode as seen: three projects, each a button, the chats are rows under it. */
const zcodeSide = (rows = 4) => [
  button("Projects", [16, 221, 190, 28]),
  button(PROJECT, [16, 249, 150, 32]),
  ...Array.from({ length: rows }, (_, i) => item(`chat of this project ${i + 1}`, [16, 286 + 34 * i, 238, 32])),
  button("OMAI_Engine", [16, 421, 150, 32]),
  item("a chat of that project", [16, 458, 238, 32]),
  button("StrudelAI", [16, 627, 150, 32]),
  item("a chat of a third project", [16, 664, 238, 32]),
];
const zcodeChat = (project, value = "") => [zcodeBox(value), button(`${project} · main`, [285, 17, 28, 28]), ...zcodeSide()];

test("ZCode: the helpers find the project's button, the open project and the newest chat", () => {
  const rows = zcodeChat(PROJECT);
  assert.equal(projectHead(rows, PROJECT)?.name, PROJECT);
  assert.equal(projectHead([{ role: "text", name: PROJECT }], PROJECT), null, "a text that names the project is no button");
  assert.equal(projectHead([{ role: "button", name: `Fix ${PROJECT} today`, place: [300, 80, 200, 30] }], PROJECT), null, "a chat title that holds the folder's name is not the project's button");
  assert.equal(headProject(rows), PROJECT);
  assert.equal(headProject(zcodeChat("OMAI_Engine")), "omai_engine");
  assert.equal(headProject([button("StrudelAI · main", [285, 17, 28, 28]), ...zcodeSide()]), "strudelai");
  assert.equal(headProject([button("Fix wake · part 2", [285, 17, 28, 28]), ...zcodeSide()]), null, "a chat title with a dot at the top names no project of the list");
  assert.equal(headProject([button("Go Back (Alt+LeftArrow)", [642, 14, 22, 23])]), null);
  assert.equal(headProject([button("StrudelAI · main", [700, 90, 28, 28]), ...zcodeSide()]), null, "a line lower down is no head line");
  const head = projectHead(rows, PROJECT);
  assert.equal(newestChat(rows, head)?.place[1], 286, "the newest chat is the first row under the project");
  assert.equal(newestChat(rows, projectHead(rows, "StrudelAI"))?.place[1], 664);
  assert.equal(newestChat([button(PROJECT, [16, 249, 150, 32]), button("OMAI_Engine", [16, 285, 150, 32])], head), null, "a closed list has no chat");
});

test("ZCode: this project's chat is there already: nothing is pressed", async () => {
  const w = world([zcodeChat(PROJECT)], ZCODE);
  const out = await w.run();
  assert.ok(out?.box);
  assert.equal(w.pressed.length, 0);
});

test("ZCode: when another project is open and the list shows this project's chats, its newest chat is pressed, not the project's button", async () => {
  // Seen for real on 31 December 2026: the project's button closes the list when it is open, so it is never pressed then.
  const w = world([zcodeChat("OMAI_Engine"), zcodeChat(PROJECT)], ZCODE);
  const out = await w.run();
  assert.ok(out?.box, "the chat box of this project is there");
  assert.equal(headProject(out.seen.controls), PROJECT);
  assert.deepEqual(w.pressed, ["item:chat of this project 1"], "the first row under this project, once");
  assert.equal(w.looks, 1, "once a second until the chat is there");
});

test("ZCode: when another project is open and this project's list is closed, thedelegator's button is pressed first, then its newest chat", async () => {
  const closed = (project, value = "") => [zcodeBox(value), button(`${project} · main`, [285, 17, 28, 28]), button("Projects", [16, 221, 190, 28]), button(PROJECT, [16, 249, 150, 32]), button("OMAI_Engine", [16, 281, 150, 32]), item("a chat of that project", [16, 318, 238, 32])];
  const w = world([closed("OMAI_Engine"), zcodeChat("OMAI_Engine"), zcodeChat(PROJECT)], ZCODE);
  const out = await w.run();
  assert.ok(out?.box, "the chat box of this project is there");
  assert.deepEqual(w.pressed, [`button:${PROJECT}`, "item:chat of this project 1"], "the button opens the list, then the first row under it");
  assert.equal(w.looks, 2);
});

test("ZCode: the list opens a beat after its button: looked once more after a second, then the newest chat", async () => {
  // Seen for real: the first look after OMAI_Engine's button showed no rows, the next one did.
  const closed = (project) => [zcodeBox(), button(`${project} · main`, [285, 17, 28, 28]), button("Projects", [16, 221, 190, 28]), button(PROJECT, [16, 249, 150, 32]), button("OMAI_Engine", [16, 281, 150, 32]), item("a chat of that project", [16, 318, 238, 32])];
  const w = world([closed("OMAI_Engine"), closed("OMAI_Engine"), zcodeChat("OMAI_Engine"), zcodeChat(PROJECT)], ZCODE);
  const out = await w.run();
  assert.ok(out?.box);
  assert.deepEqual(w.pressed, [`button:${PROJECT}`, "item:chat of this project 1"]);
  assert.equal(w.looks, 3);
  assert.ok(w.pauses.includes(1000), "it waits a second before the second look");
});

test("ZCode: the button of a project with unread tasks is still the project's button", async () => {
  // Seen for real: "OMAI_Engine Project has unread tasks".
  const unread = (project) => [zcodeBox(), button("OMAI_Engine · main", [285, 17, 28, 28]), button("Projects", [16, 221, 190, 28]), button(`${project} Project has unread tasks`, [16, 249, 150, 32]), ...Array.from({ length: 2 }, (_, i) => item(`chat of this project ${i + 1}`, [16, 286 + 34 * i, 238, 32])), button("OMAI_Engine", [16, 354, 150, 32]), item("a chat of that project", [16, 391, 238, 32])];
  assert.equal(projectHead(unread(PROJECT), PROJECT)?.name, `${PROJECT} Project has unread tasks`);
  assert.equal(projectHead(unread("shop"), PROJECT), null, "another project's unread tasks are not this project");
  const w = world([unread(PROJECT), zcodeChat(PROJECT)], ZCODE);
  assert.ok(await w.run());
  assert.deepEqual(w.pressed, ["item:chat of this project 1"]);
});

test("ZCode: the core's found says nothing about another project, the head line does: that box is not handed back", async () => {
  // The sidebar names every project, so the core alone would have typed into OMAI_Engine's chat.
  const first = seenByTheCore(zcodeChat("OMAI_Engine"), ZCODE);
  assert.ok(first.box, "the core sees a box");
  assert.equal(first.elsewhere, "It doesn't show that the project is open in it.", "and the head line tells it whose chat this is");
  const w = world([zcodeChat("OMAI_Engine"), zcodeChat(PROJECT)], ZCODE);
  const out = await w.run();
  assert.equal(headProject(out.seen.controls), PROJECT, "what comes back is this project's chat, not the other one's");
  assert.deepEqual(w.pressed, ["item:chat of this project 1"]);
});

test("ZCode: the core's found has no word of another project, the head line names one: that box is not handed back either", async () => {
  // show.mjs reads the head line itself, so that it never depends on how the core judged.
  const first = seenByTheCore(zcodeChat("OMAI_Engine"), ZCODE);
  delete first.elsewhere;
  const w = world([first, zcodeChat(PROJECT)], ZCODE);
  const out = await w.run();
  assert.equal(headProject(out.seen.controls), PROJECT, "what comes back is this project's chat, not the other one's");
  assert.deepEqual(w.pressed, ["item:chat of this project 1"]);
});

test("ZCode: half-written text in the chat that is open: nothing is pressed", async () => {
  const w = world([zcodeChat("OMAI_Engine", "half a thought of the user"), zcodeChat(PROJECT)], ZCODE);
  assert.equal(await w.run(), null);
  assert.equal(w.pressed.length, 0, "that text is the user's");
});

test("ZCode: the core's found says another project and no head line can be read: nothing is pressed, null", async () => {
  // A button in the list proves nothing about the chat that is open: not on a guess.
  const first = seenByTheCore([zcodeBox(), ...zcodeSide()], ZCODE);
  assert.equal(first.elsewhere, "It doesn't show that the project is open in it.", "the list alone is no proof, so the core says elsewhere");
  const w = world([first, zcodeChat(PROJECT)], ZCODE);
  assert.equal(await w.run(), null);
  assert.equal(w.pressed.length, 0);
});

test("ZCode: the head line says shop · main and the list holds this project's button: the open chat is somebody else's", () => {
  const head = button("shop · main", [285, 17, 28, 28]);
  const list = [button("shop", [16, 221, 150, 32]), button(PROJECT, [16, 285, 150, 32])];
  assert.equal(isElsewhere([head, zcodeBox(), ...list], ZCODE, PROJECT), true, "the head line decides");
  assert.equal(isElsewhere([head, zcodeBox(), button(PROJECT, [16, 249, 150, 32])], ZCODE, PROJECT), true, "also when the list doesn't show shop");
  assert.equal(isElsewhere([button(`${PROJECT} · main`, [285, 17, 28, 28]), zcodeBox(), button("shop", [16, 249, 150, 32])], ZCODE, PROJECT), false, "this project's head line counts, whoever else is in the list");
  assert.equal(isElsewhere([button(`${PROJECT} · main`, [285, 17, 28, 28]), zcodeBox()], ZCODE, PROJECT), false, "also with the list closed");
  assert.equal(isElsewhere([zcodeBox(), ...zcodeSide()], ZCODE, PROJECT), true, "no head line to read: the list's button is no proof");
  assert.equal(isElsewhere([zcodeBox(), ...zcodeSide()], { ...ZCODE, named: false }, PROJECT), false, "a row that never names the project isn't judged");
});

test("ZCode: this project is open but its chat isn't on the screen: the newest chat is pressed, not the project", async () => {
  const w = world([
    [button(`${PROJECT} · main`, [285, 17, 28, 28]), ...zcodeSide(), button("Automations", [16, 96, 248, 32])],
    [button(`${PROJECT} · main`, [285, 17, 28, 28]), ...zcodeSide(), button("Automations", [16, 96, 248, 32])],
    zcodeChat(PROJECT),
  ], ZCODE);
  assert.ok(await w.run());
  assert.deepEqual(w.pressed, ["item:chat of this project 1"]);
});

test("ZCode: a question of the program in front of the chat gives null, and nothing is pressed", async () => {
  const asked = seenByTheCore([
    zcodeBox(""),
    { id: "9.9.9.1", role: "group", name: "Send message?", place: [500, 300, 400, 200], on: true },
    button("Send message", [520, 460, 120, 28]),
    button("Close", [660, 460, 100, 28]),
    ...zcodeSide(),
  ], ZCODE);
  const w = world([asked, zcodeChat(PROJECT)], ZCODE);
  assert.equal(await w.run(), null);
  assert.equal(w.pressed.length, 0);
});

test("ZCode: a press that fails ends it", async () => {
  const w = world([zcodeChat("OMAI_Engine"), zcodeChat(PROJECT)], ZCODE);
  const out = await showChat({ found: seenByTheCore(zcodeChat("OMAI_Engine"), ZCODE), look: w.look, press: async () => ({ ok: false, reason: "no_way", detail: "It takes no press." }), target: ZCODE, project: PROJECT, pause: async () => {} });
  assert.equal(out, null);
});

test("nothing to show with: an unknown member gives null and presses nothing", async () => {
  const unknown = { label: "Nobody", programs: ["Nobody"], box: { words: ["Ask anything"], send: ["Send"] } };
  const w = world([[field("Ask anything", [0, 0, 300, 20])]], unknown);
  assert.ok(await w.run(), "a box that is there needs nobody to show it");
  const w2 = world([[field("Another box", [0, 0, 300, 20])]], unknown);
  assert.equal(await w2.run({ fresh: true }), null);
  assert.equal(w2.pressed.length, 0);
});
