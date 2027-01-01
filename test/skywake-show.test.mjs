// The chat is found also when it isn't on the screen (SW20-32). Pretend controls, no windows.
// The names and places are the ones seen in the real windows on Windows on 31 December 2026.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatsOf, chatControl, evenName, openChatIs, openChatName } from "../lib/skywake/chats.mjs";
import { draftIn, findChatBox, headProject, isElsewhere, newestChat, pausedQueue, projectHead, questionIn, showControl, TARGETS, targetFor, windowOf } from "../lib/skywake/targets.mjs";
import { showChat } from "../lib/skywake/show.mjs";

const PROJECT = "thedelegator";
const field = (name, place = [338, 827, 937, 41], value = "") => ({ id: "1.2.3.1", role: "field", name, hint: "", key: "", place, value, on: true, focused: false, secret: false, can: ["press", "fill"] });
const button = (name, place) => ({ id: "1.2.3.2", role: "button", name, hint: "", key: "", place, on: true, can: ["press"] });
const item = (name, place) => ({ id: "1.2.3.3", role: "item", name, hint: "", key: "", place, on: true, can: ["press", "scroll"] });
const tab = (name, place) => ({ id: "1.2.3.4", role: "tab", name, hint: "", key: "", place, on: true, can: ["press"] });
const document = (name) => ({ id: "1.1.1.1", role: "document", name, hint: "", key: "", place: [0, 0, 1359, 858], on: true, can: [] });

/** What the core makes of a look: the same three functions it uses. */
function seenByTheCore(controls, target, project = PROJECT, more = 0, chats = []) {
  const seen = { ok: true, reason: null, detail: "", controls, more };
  const found = { seen, ...findChatBox(controls, target.box), queue: pausedQueue(controls, target.box.queue), question: questionIn(controls, target.box.asks) };
  if (!more && isElsewhere(controls, target, project, chats)) found.elsewhere = "It doesn't show that the project is open in it.";
  return found;
}

/** A world of looks in order, and a memory of what was pressed. */
function world(states, target, chats = []) {
  const founds = states.map((controls) => (controls?.seen ? controls : seenByTheCore(controls, target, PROJECT, 0, chats)));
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
    run: (extra = {}) => showChat({ found: founds[0], look, press, target, project: PROJECT, chats, pause, ...extra }),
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
  assert.equal(codex.records, "codex", "whose chat is open comes from Codex's own records");
});

test("table: VS Code keeps its box and shows its chat by the tab Grok Chat, behind Additional Views", () => {
  const vscode = targetFor({ ide: "vsc" });
  assert.equal(vscode.id, "vscode");
  assert.deepEqual(vscode.box.words, ["Ask Grok"]);
  assert.deepEqual(vscode.show, { tab: ["Grok Chat"], more: "Additional Views" }, "the tab's name comes from the extension's own package.nls.json; the list is seen in the bar");
});

// ── p2: Codex ──────────────────────────────────────────────────────────────────
const CODEX = TARGETS.codex;
const codexBox = (value = "") => field("Work with Codex", [323, 758, 713, 40], value);
/** A control at the chat that names the project. It may be a word in one of the user's own chats: no proof. */
const atTheChat = () => button(PROJECT, [323, 96, 110, 24]);
/** The project in the list at the side of the window of ChatGPT. It names chats and projects alike. */
const inTheSideList = () => button(PROJECT, [10, 300, 200, 28]);
const OURS = "Fix the wake of Skywake";
const PRIVATE = "A private chat about holidays";

test("Codex: a chat of this project is found by the records, and nothing is pressed", async () => {
  const w = world([[codexBox(), button("New chat", [8, 45, 28, 28]), document(OURS)]], CODEX, CHATS);
  const out = await w.run();
  assert.ok(out?.box, "the chat box is there");
  assert.equal(out.box.name, "Work with Codex");
  assert.equal(w.pressed.length, 0, "nothing is pressed");
  assert.equal(w.looks, 0, "nobody looks again");
});

test("Codex: a private chat gives null and nothing is pressed", async () => {
  const w = world([[codexBox(), document(PRIVATE), button("New chat", [8, 45, 28, 28]), button("Show sidebar", [6, 4, 28, 28]), button("Dictate", [975, 806, 29, 28])]], CODEX, CHATS);
  assert.equal(await w.run(), null);
  assert.equal(w.pressed.length, 0, "the sidebar is not opened to go looking: the window holds the user's own chats");
  assert.equal(w.looks, 0);
});

test("Codex: no name at the chat is proof, in the list at the side or in the chat's own column; only the document with the records", () => {
  assert.equal(isElsewhere([codexBox(), document(OURS)], CODEX, PROJECT, CHATS), false, "the document names a chat of this folder");
  assert.equal(isElsewhere([codexBox(), document(PRIVATE)], CODEX, PROJECT, CHATS), true, "the document names another chat");
  assert.equal(isElsewhere([codexBox(), document(OURS)], CODEX, PROJECT, []), true, "no records: nothing is proven");
  assert.equal(isElsewhere([codexBox(), document(OURS)], CODEX, PROJECT), true, "no records handed over at all");
  assert.equal(isElsewhere([codexBox(), inTheSideList()], CODEX, PROJECT, []), true, "the project's name in the list at the side");
  assert.equal(isElsewhere([codexBox(), atTheChat()], CODEX, PROJECT, []), true, "the project's name in the chat's own column is no proof either");
  // Claude's case: a private chat is open, a text "thedelegator" stands in it, chats is [].
  assert.equal(isElsewhere([codexBox(), document(PRIVATE), { role: "text", name: PROJECT, place: [400, 300, 120, 20], on: true }], CODEX, PROJECT, []), true);
  assert.equal(isElsewhere([codexBox(), atTheChat(), document(PRIVATE)], CODEX, PROJECT, CHATS), true, "a name at the chat doesn't outrank the document");
  assert.equal(isElsewhere([codexBox()], CODEX, PROJECT, CHATS), true, "no document: nowhere to read whose chat it is");
});

test("Codex: a chat of another project gives null and nothing is pressed", async () => {
  const w = world([[codexBox(), document("A chat of the shop folder"), button("Folder: shop", [323, 96, 110, 24])]], CODEX, CHATS);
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
    [codexBox(), button("New chat", [8, 45, 28, 28]), document(OURS)],
  ], CODEX, CHATS);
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

// ── Codex by its own records (chats.mjs). Pretend records in a temp home, made-up names. ──────
const RECORDS = { records: "codex" };
/** A home like Codex's: an index of chats and a record per chat whose first line names its folder. */
function recordsHome() {
  const home = mkdtempSync(join(tmpdir(), "zcode-chats-"));
  const dir = join(home, ".codex");
  const day = join(dir, "sessions", "2026", "12", "31");
  mkdirSync(day, { recursive: true });
  const here = join(home, "repo");
  const other = join(home, "other");
  const index = [];
  const chat = (id, name, at, cwd, source = "cli") => {
    index.push({ id, thread_name: name, updated_at: at });
    if (cwd) writeFileSync(join(day, `rollout-2026-12-31T10-00-00-${id}.jsonl`), `${JSON.stringify({ type: "session_meta", payload: { id, session_id: id, cwd, source } })}\n{"type":"message"}\n`);
  };
  chat("11111111-1111-4111-8111-111111111111", "Fix the wake of Skywake", "2026-12-31T20:00:00.000Z", here);
  chat("22222222-2222-4222-8222-222222222222", "An older chat of this repo", "2026-12-30T20:00:00.000Z", here);
  chat("33333333-3333-4333-8333-333333333333", "A private chat about holidays", "2026-12-31T21:00:00.000Z", other);
  chat("44444444-4444-4444-8444-444444444444", "Subagent that ran here", "2026-12-31T21:30:00.000Z", here, { subagent: { thread_spawn: {} } });
  chat("55555555-5555-4555-8555-555555555555", "A chat whose folder is unknown", "2026-12-31T21:40:00.000Z", null);
  chat("66666666-6666-4666-8666-666666666666", "Twin name of two folders", "2026-12-31T19:00:00.000Z", here);
  chat("77777777-7777-4777-8777-777777777777", "Twin name of two folders", "2026-12-29T19:00:00.000Z", other);
  chat("88888888-8888-4888-8888-888888888888", "Short", "2026-12-31T22:00:00.000Z", here);
  chat("99999999-9999-4999-8999-999999999999", "Shared with an unknown twin", "2026-12-31T18:00:00.000Z", here);
  chat("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Shared with an unknown twin", "2026-12-28T18:00:00.000Z", null);
  // A record of an older kind, without session_meta first: it proves nothing and breaks nothing.
  writeFileSync(join(day, "rollout-2026-12-31T09-00-00-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jsonl"), '{"timestamp":"2026-12-31T09:00:00Z"}\n{"type":"message"}\n');
  writeFileSync(join(dir, "session_index.jsonl"), [...index.map((e) => JSON.stringify(e)), "{broken line"].join("\n"));
  return { home, here, other, dir };
}

test("records: chatsOf gives the names of this folder's chats, newest first, and only the proven ones", () => {
  const { home, here } = recordsHome();
  try {
    const chats = chatsOf({ target: RECORDS, repoRoot: here, home, platform: "win32" });
    assert.deepEqual(chats, ["fix the wake of skywake", "an older chat of this repo"], "spaces and case evened out, the newest first");
    assert.equal(chatsOf({ target: RECORDS, repoRoot: join(here, "sub"), home, platform: "win32" }).length, 0, "a subfolder of this project is another folder");
    assert.deepEqual(chatsOf({ target: RECORDS, repoRoot: here.toUpperCase(), home, platform: "win32" }), chats, "on Windows the folder compares without case");
    assert.deepEqual(chatsOf({ target: RECORDS, repoRoot: here.toUpperCase(), home, platform: "darwin" }), chats, "on Mac too");
    assert.deepEqual(chatsOf({ target: RECORDS, repoRoot: here.toUpperCase(), home, platform: "linux" }), [], "on Linux another case is another folder");
    assert.deepEqual(chatsOf({ target: RECORDS, repoRoot: here, home: join(home, "nowhere"), env: { CODEX_HOME: join(home, ".codex") }, platform: "win32" }), chats, "CODEX_HOME names the folder");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("records: nothing proven, broken or missing gives []", () => {
  const { home, here } = recordsHome();
  try {
    assert.deepEqual(chatsOf({ target: TARGETS.zcode, repoRoot: here, home, platform: "win32" }), [], "a row without records");
    assert.deepEqual(chatsOf({ target: RECORDS, home, platform: "win32" }), [], "no folder");
    assert.deepEqual(chatsOf({ target: RECORDS, repoRoot: here, home: join(home, "nowhere"), platform: "win32" }), [], "no records at all");
    assert.deepEqual(chatsOf({ target: RECORDS, repoRoot: here, home, env: { CODEX_HOME: join(home, ".codex", "nope") }, platform: "win32" }), []);
    rmSync(join(home, ".codex", "sessions"), { recursive: true, force: true });
    assert.deepEqual(chatsOf({ target: RECORDS, repoRoot: join(home, "x"), home, platform: "win32" }), [], "an index without records proves nothing");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("records: the document of the window names the open chat, and only this folder's chats count", () => {
  const { home, here } = recordsHome();
  try {
    const chats = chatsOf({ target: RECORDS, repoRoot: here, home, platform: "win32" });
    assert.equal(openChatName([document("Fix the Wake of  Skywake")]), "fix the wake of skywake");
    assert.equal(openChatIs([document("Fix the Wake of  Skywake")], chats), true, "spaces and case evened out");
    assert.equal(openChatIs([document("A private chat about holidays")], chats), false, "a chat of another folder");
    assert.equal(openChatIs([document("")], chats), false, "no name");
    assert.equal(openChatIs([], chats), false, "no document");
    assert.equal(openChatIs([document("Fix the wake of Skywake")], []), false, "nothing proven");
    assert.equal(isElsewhere([codexBox(), document("Fix the wake of Skywake")], CODEX, PROJECT, chats), false, "this project's chat is open");
    assert.equal(isElsewhere([codexBox(), document("A private chat about holidays")], CODEX, PROJECT, chats), true, "a private chat is open: elsewhere");
    assert.equal(isElsewhere([codexBox(), document("Fix the wake of Skywake")], CODEX, PROJECT, []), true, "without the records the name is no proof");
    assert.equal(isElsewhere([document("Fix the wake of Skywake"), codexBox()], { ...TARGETS.zcode, show: undefined }, PROJECT, chats), true, "a row without records isn't judged by a document: a name alone is no mark there");
    const control = chatControl([document("A private chat about holidays"), item("A private chat about holidays", [10, 300, 200, 28]), button("Fix the wake of Skywake", [10, 340, 200, 28])], "fix the wake of skywake");
    assert.equal(control?.role, "button", "the control in the list, not the document");
    assert.equal(chatControl([document("Fix the wake of Skywake")], "fix the wake of skywake"), null, "the document alone leads nowhere");
    assert.equal(chatControl([{ role: "button", name: "Fix the wake of Skywake", on: false, place: [10, 340, 200, 28] }], "fix the wake of skywake"), null, "a control that takes no press");
    assert.equal(chatControl([{ role: "button", name: "Fix the wake of Skywake", place: [10, 340, 0, 28] }], "fix the wake of skywake"), null, "a control without a place on the screen");
    assert.equal(evenName("  A   name\n with   spaces "), "a name with spaces");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const CHATS = ["fix the wake of skywake", "an older chat of this repo"];
/** The list at the side of the window of ChatGPT, when it is shown. */
const sideList = () => [item("A private chat about holidays", [10, 300, 200, 28]), button("Fix the wake of Skywake", [10, 340, 200, 28]), item("An older chat of this repo", [10, 380, 200, 28])];

test("Codex: another chat is open and the newest chat of this folder is in the list: one press, then found", async () => {
  const w = world([[codexBox(), document("A private chat about holidays"), ...sideList()], [codexBox(), document("Fix the wake of Skywake")]], CODEX, CHATS);
  const out = await w.run();
  assert.ok(out?.box, "the chat box is there");
  assert.equal(openChatName(out.seen.controls), "fix the wake of skywake");
  assert.deepEqual(w.pressed, ["button:Fix the wake of Skywake"], "the newest chat of this folder, once");
  assert.equal(w.looks, 1);
});

test("Codex: the list at the side is hidden: null, and nothing is pressed to open it", async () => {
  const w = world([[codexBox(), document("A private chat about holidays"), button("Show sidebar", [6, 4, 28, 28]), button("New chat", [8, 45, 28, 28])], [codexBox(), document("Fix the wake of Skywake")]], CODEX, CHATS);
  assert.equal(await w.run(), null);
  assert.equal(w.pressed.length, 0, "Show sidebar is never pressed: that window holds the user's own chats");
});

test("Codex: half-written text in the chat that is open, or a chat that is working: nothing is pressed", async () => {
  const draft = world([[codexBox("half a thought of the user"), document("A private chat about holidays"), ...sideList()]], CODEX, CHATS);
  assert.equal(await draft.run(), null);
  assert.equal(draft.pressed.length, 0);
  const working = world([[codexBox(), document("A private chat about holidays"), button("Stop", [975, 806, 29, 28]), ...sideList()]], CODEX, CHATS);
  assert.equal(await working.run(), null);
  assert.equal(working.pressed.length, 0, "a chat that is working is left alone");
});

test("Codex: this project's chat is open already: nothing is pressed", async () => {
  const w = world([[codexBox(), document("Fix the wake of Skywake"), ...sideList()]], CODEX, CHATS);
  const out = await w.run();
  assert.ok(out?.box);
  assert.equal(w.pressed.length, 0);
});

test("Codex: pressed, but the window keeps showing another chat: null after ten looks", async () => {
  const open = [codexBox(), document("A private chat about holidays"), ...sideList()];
  const w = world([open, open], CODEX, CHATS);
  assert.equal(await w.run(), null);
  assert.equal(w.pressed.length, 1, "pressed once, never twice");
  assert.equal(w.looks, 10);
});

// ── p3: VS Code ────────────────────────────────────────────────────────────────
// The name of the tab comes from the extension's own package.nls.json (AnUnknownArtist.xgrok 1.4.8):
// "Grok Chat". Seen in the window on 31 December 2026: the full bar, 21 tabs from Explorer [16,47] to
// Augment [16,927], "Additional Views" [16,971] behind which the rest hides, and "AFK Pilot" [16,531],
// another Grok extension with another chat, which must never be pressed.
const VSCODE = TARGETS.vscode;
const grokChat = () => [field("Ask Grok", [907, 1036, 905, 20]), button("Send", [1794, 1105, 24, 22])];
const bar = () => [tab("Explorer (Ctrl+Shift+E)", [16, 47, 36, 36]), tab("Extensions (Ctrl+Shift+X) - Deprecated e", [16, 223, 36, 36]), tab("AFK Pilot", [16, 531, 36, 36]), tab("Augment", [16, 927, 36, 36]), tab("Additional Views", [16, 971, 36, 36])];

test("VS Code: the tab Grok Chat stands in the bar and the box isn't there: one press, then found", async () => {
  const w = world([
    [...bar(), tab("Grok Chat", [16, 969, 36, 36]), button("Toggle Chat", [1242, 14, 33, 23])],
    [tab("Grok Chat", [16, 969, 36, 36]), ...grokChat()],
  ], VSCODE);
  const out = await w.run();
  assert.ok(out?.box, "the chat box is there");
  assert.equal(out.box.name, "Ask Grok");
  assert.deepEqual(w.pressed, ["tab:Grok Chat"], "the tab is pressed once");
  assert.equal(w.looks, 1);
});

test("VS Code: a chat that is there already gets no press", async () => {
  const w = world([[...bar(), tab("Grok Chat", [16, 969, 36, 36]), ...grokChat()]], VSCODE);
  const out = await w.run();
  assert.ok(out?.box);
  assert.equal(w.pressed.length, 0, "a second press on the active tab closes the bar");
  assert.equal(w.looks, 0);
});

test("VS Code: the tab hides behind Additional Views: that one is pressed, then only an item named Grok Chat", async () => {
  const w = world([
    [...bar(), button("Toggle Chat", [1242, 14, 33, 23])],
    // the menu of Additional Views is open
    [...bar(), { id: "5.5.5.1", role: "menu", name: "Additional Views", place: [60, 700, 220, 260], on: true }, { id: "5.5.5.2", role: "menuitem", name: "Remote Explorer", place: [61, 702, 218, 22], on: true }, { id: "5.5.5.3", role: "menuitem", name: "Grok Chat", place: [61, 724, 218, 22], on: true }, { id: "5.5.5.4", role: "menuitem", name: "Grok Chat Assistant", place: [61, 746, 218, 22], on: true }],
    [tab("Grok Chat", [16, 969, 36, 36]), ...grokChat()],
  ], VSCODE);
  const out = await w.run();
  assert.ok(out?.box, "the chat box is there");
  assert.deepEqual(w.pressed, ["tab:Additional Views", "menuitem:Grok Chat"], "two presses: the list, then only the item with exactly that name");
  assert.equal(w.looks, 2);
});

test("VS Code: Additional Views shows nothing named Grok Chat: null, and AFK Pilot is never pressed", async () => {
  const w = world([
    [...bar()],
    [...bar(), { id: "5.5.5.2", role: "menuitem", name: "Remote Explorer", place: [61, 702, 218, 22], on: true }, { id: "5.5.5.3", role: "menuitem", name: "Grok Chat Assistant", place: [61, 724, 218, 22], on: true }],
  ], VSCODE);
  assert.equal(await w.run(), null);
  assert.deepEqual(w.pressed, ["tab:Additional Views"], "only the list was opened; a name that merely starts alike is not pressed");
  assert.equal(showControl([...bar(), { role: "menuitem", name: "AFK Pilot", place: [61, 724, 218, 22], on: true }], ["Grok Chat"]), null, "AFK Pilot is another Grok extension");
});

test("VS Code: the chat is Copilot's, not Grok's: null, and nothing is pressed", async () => {
  const w = world([[...bar()], [...bar(), field("Chat Input (Agent)", [907, 1036, 905, 20]), button("Allow Once", [1200, 900, 100, 28])]], VSCODE);
  assert.equal(await w.run(), null);
  assert.ok(!w.pressed.some((p) => /Allow|AFK Pilot|Toggle Chat/.test(p)), "Allow is never pressed for the user, nor AFK Pilot, nor Toggle Chat");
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

// ── SW20-40: Kavun Code ───────────────────────────────────────────────────────
// Seen in its real window on Windows on 31 December 2026. No chat's title stands here: the row under
// the project and the head line are left out on purpose.
const KAVUN = TARGETS.kavun;
const kavunWindow = (value = "") => [
  button("New chat Ctrl N", [18, 52, 232, 35]), button("Search Ctrl K", [18, 88, 232, 35]), button("Open a project", [220, 143, 28, 29]),
  button(PROJECT, [18, 175, 202, 33]), button("Settings", [18, 766, 232, 35]),
  button("Chat", [409, 798, 74, 26]), button("Plan", [484, 798, 71, 26]), button("Code", [556, 798, 77, 26]),
  { id: "7.1.1.1", role: "field", name: "Message Kavun", hint: "Use @ for context, / for commands", key: "prompt", place: [360, 728, 762, 58], value, on: true, focused: true, secret: false, can: ["press", "fill"] },
  { id: "7.1.1.2", role: "button", name: "Send (Enter)", hint: "Send (Enter)", key: "", place: [1080, 794, 34, 34], on: false, can: ["press"] },
];

test("Kavun Code: the row says what was seen, and the member is found by its name", () => {
  assert.equal(targetFor({ agent: "kavun" })?.id, "kavun", "the member kavun has no ide of its own in the manifest");
  assert.equal(targetFor({ ide: "kavun" })?.id, "kavun");
  assert.equal(KAVUN.label, "Kavun Code");
  assert.deepEqual(KAVUN.programs, ["Kavun Code"]);
  assert.equal(KAVUN.titled, true, "the window's title names the open folder");
  assert.equal(KAVUN.named, undefined, "the list at the side names the project whatever chat is open: no named");
  assert.deepEqual(KAVUN.box.words, ["Message Kavun"]);
  assert.deepEqual(KAVUN.box.keys, ["prompt"]);
  assert.deepEqual(KAVUN.box.send, ["Send (Enter)"], "the button's whole name, as Send alone finds nothing");
  assert.match(KAVUN.seen, /31 Dec 2026/);
});

test("Kavun Code: the box is found by its words, or by its key when its name is missing, and its Send by its name", () => {
  const found = findChatBox(kavunWindow(), KAVUN.box);
  assert.equal(found.by, "words");
  assert.equal(found.box.name, "Message Kavun");
  assert.equal(found.send?.name, "Send (Enter)", "off while the box is empty, and still the Send button");
  assert.equal(found.stop, null, "no Stop while nothing runs");
  const nameless = kavunWindow().map((c) => (c.key === "prompt" ? { ...c, name: "", hint: "" } : c));
  assert.equal(findChatBox(nameless, KAVUN.box).by, "keys");
  assert.equal(findChatBox(kavunWindow().filter((c) => c.key !== "prompt"), KAVUN.box).box, null, "the program's search is no chat box");
});

test("Kavun Code: only a window whose title names this project is used", () => {
  const w = (title) => ({ program: "Kavun Code", title, window: `w:${title}`, minimised: false });
  assert.equal(windowOf([w("shop — Kavun Code"), w("thedelegator — Kavun Code")], KAVUN, PROJECT)?.title, "thedelegator — Kavun Code");
  assert.equal(windowOf([w("shop — Kavun Code")], KAVUN, PROJECT), null, "another project's window is never used, titled as it is");
  assert.equal(isElsewhere(kavunWindow(), KAVUN, PROJECT), false, "not a named row: the title does the telling");
});

test("Kavun Code: half-written text in the box is the user's", () => {
  const found = findChatBox(kavunWindow("half a thought"), KAVUN.box);
  assert.equal(found.box.value, "half a thought");
  assert.equal(draftIn(found.box, KAVUN.box.words), "half a thought");
  assert.equal(draftIn(findChatBox(kavunWindow(), KAVUN.box).box, KAVUN.box.words), "", "an empty box is no draft");
});

// ── SW20-51: Antigravity at work ──────────────────────────────────────────────
// Seen on Windows on 1 January 2027 while Antigravity worked, 01:36 to 01:41, in a window 501 wide:
// its box "Message input" [223,549,257,40], and in the place where "Send message" stands when it is
// idle (seen at 01:41, off while the box is empty) the button "Cancel (Ctrl+D)" [450,591,28,28];
// its permissions button [386,591,28,28] is off while it works and on when it is idle.
const ANTIGRAVITY = TARGETS.antigravity;
const agBox = () => field("Message input", [223, 549, 257, 40]);
const agPermissions = (on = true) => ({ ...button("Agent permissions preset: Turbo, Permissions cannot be changed while it runs", [386, 591, 28, 28]), on });

test("Antigravity at work: Cancel (Ctrl+D) beside its box is its Stop button", () => {
  const found = findChatBox([agBox(), agPermissions(false), button("Cancel (Ctrl+D)", [450, 591, 28, 28])], ANTIGRAVITY.box);
  assert.equal(found.box?.name, "Message input");
  assert.equal(found.stop?.name, "Cancel (Ctrl+D)", "so the answer is busy while it works");
  assert.equal(found.send, null, "no Send while it works");
});

test("Antigravity idle: Send message back in that place, and no Stop", () => {
  const found = findChatBox([agBox(), agPermissions(), button("Send message", [450, 591, 28, 28])], ANTIGRAVITY.box);
  assert.equal(found.stop, null);
  assert.equal(found.send?.name, "Send message");
});

test("Antigravity: a Cancel far from its box is no sign of work, nor a plain Cancel, nor one that takes no press", () => {
  assert.equal(findChatBox([agBox(), button("Cancel (Ctrl+D)", [1300, 100, 90, 32])], ANTIGRAVITY.box).stop, null, "a dialog's Cancel elsewhere in the window");
  assert.equal(findChatBox([agBox(), button("Cancel", [450, 591, 28, 28])], ANTIGRAVITY.box).stop, null, "only the whole name that was seen counts");
  assert.equal(findChatBox([agBox(), { ...button("Cancel (Ctrl+D)", [450, 591, 28, 28]), on: false }], ANTIGRAVITY.box).stop, null);
});

test("OpenCode: a Cancel beside its box is no Stop, and Stop still is one everywhere", () => {
  const oc = field("Ask anything", [100, 500, 400, 40]);
  assert.equal(findChatBox([oc, button("Cancel (Ctrl+D)", [300, 542, 28, 28])], TARGETS.opencode.box).stop, null);
  assert.equal(findChatBox([oc, button("Stop", [300, 542, 28, 28])], TARGETS.opencode.box).stop?.name, "Stop", "Stop counts for every program, as before");
  assert.equal(findChatBox([agBox(), button("Stop", [450, 591, 28, 28])], ANTIGRAVITY.box).stop?.name, "Stop", "also for Antigravity");
});

test("nothing to show with: an unknown member gives null and presses nothing", async () => {
  const unknown = { label: "Nobody", programs: ["Nobody"], box: { words: ["Ask anything"], send: ["Send"] } };
  const w = world([[field("Ask anything", [0, 0, 300, 20])]], unknown);
  assert.ok(await w.run(), "a box that is there needs nobody to show it");
  const w2 = world([[field("Another box", [0, 0, 300, 20])]], unknown);
  assert.equal(await w2.run({ fresh: true }), null);
  assert.equal(w2.pressed.length, 0);
});
