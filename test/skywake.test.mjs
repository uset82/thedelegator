/**
 * The core of SkyWake 2.0: lib/skywake/*.mjs (docs/skywake.md).
 *
 * No test here moves a real window. Helpers are either a small Node program
 * that speaks the same lines of JSON, or a pretend system in memory.
 */

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { after, describe, test } from "node:test";
import { evenName } from "../lib/skywake/chats.mjs";
import { REASONS, buildSafeWakeText, openHands, skywakeFlights, skywakeFly, stopFlight } from "../lib/skywake/engine.mjs";
import { lineFile } from "../lib/skywake/flights.mjs";
import { COLOURS, colourOf, flightMs, pointAt, pointerFor } from "../lib/skywake/pointer.mjs";
import { asciiJson, openHelper, runProgram } from "../lib/skywake/run.mjs";
import { TARGETS, draftIn, findChatBox, isElsewhere, isIde, pausedQueue, programIs, questionIn, targetFor, windowOf } from "../lib/skywake/targets.mjs";
import { noteWindow } from "../lib/presence.mjs";
import { fileKey } from "../lib/store.mjs";
import { IDES } from "../lib/team.mjs";
import { childEnv } from "./helpers.mjs";
import { chat, cleanUp, control, desktop, folder, team, windowWith } from "./skywake-desktop.mjs";

after(cleanUp);
const node = process.execPath;

const LINE = buildSafeWakeText("opencode");
/** Up to which letter a beginning of our last line counts as ours in the box of that IDE. */
const stillOurs = (ctx, agent) => (existsSync(lineFile(ctx, agent)) ? (JSON.parse(readFileSync(lineFile(ctx, agent), "utf8")).cut?.letters ?? 0) : 0);
/** WorkBuddy's box has no name, no hint and no id, and hands out this grey text as if somebody had typed it (measured on 31 December). */
const GREY = "Ask anything. Use @ to add context and / for skills and commands.";

describe("programs and helpers", { concurrency: true }, () => {
  test("a program gets its input, and gives code, output and errors back", async () => {
    const r = await runProgram(node, ["-e", "process.stdin.on('data', (d) => { console.log('got ' + d); console.error('note'); process.exitCode = 3; })"], { input: "ñandú" });
    assert.deepEqual([r.code, r.stdout.trim(), r.stderr.trim(), r.timedOut], [3, "got ñandú", "note", false]);
  });

  test("a missing program and one that hangs are answers, not errors", async () => {
    const missing = await runProgram(join(folder, "no-such-program"));
    assert.equal(missing.code, null);
    assert.notEqual(missing.stderr, "");
    const slow = await runProgram(node, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 300 });
    assert.deepEqual([slow.code, slow.timedOut], [null, true]);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    const stopped = await runProgram(node, ["-e", "setInterval(() => {}, 1000)"], { signal: stop.signal });
    assert.deepEqual([stopped.code, stopped.timedOut], [null, false]);
  });

  test("the lines are plain ASCII, whatever is in them", () => {
    const text = asciiJson({ text: "¿Qué tal? 日本 🪽" });
    assert.match(text, /^[\x20-\x7e]+$/);
    assert.deepEqual(JSON.parse(text), { text: "¿Qué tal? 日本 🪽" });
  });

  const speaker = join(folder, "speaker.mjs");
  writeFileSync(
    speaker,
    `import { createInterface } from "node:readline";
const say = (x) => process.stdout.write(JSON.stringify(x) + "\\n");
say({ hello: "I am noise" });
process.stdout.write("not even JSON\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const job = JSON.parse(line);
  if (job.mode === "die") process.exit(1);
  if (job.mode === "hang") return;
  if (job.mode === "half") { const t = JSON.stringify({ v: 2, id: job.id, ok: true, detail: "in two pieces" }) + "\\n"; process.stdout.write(t.slice(0, 9)); return setTimeout(() => process.stdout.write(t.slice(9)), 60); }
  if (job.mode === "bad") return say({ v: 2, id: job.id, ok: "yes" });
  setTimeout(() => say({ v: 2, id: job.id, ok: true, reason: null, detail: "", echo: job.text, plain: !/[^\\x20-\\x7e]/.test(line), wing: process.env.WING }), job.wait ?? 0);
}).on("close", () => process.exit(0));
`,
  );
  const open = (opts) => openHelper({ command: node, args: [speaker], env: { WING: "left" } }, opts);

  test("jobs are answered one after the other, and noise is no answer", async () => {
    const h = open();
    const [a, b, c] = await Promise.all([h.ask({ mode: "x", text: "uno ñ", wait: 80 }), h.ask({ mode: "x", text: "dos" }), h.ask({ mode: "half" })]);
    assert.deepEqual([a.echo, a.plain, a.wing, a.id, b.echo, b.id, c.detail], ["uno ñ", true, "left", 1, "dos", 2, "in two pieces"]);
    assert.match(h.said(), /not even JSON/);
    assert.equal(h.alive(), true);
    await h.close();
    assert.equal(h.alive(), false);
    assert.equal((await h.ask({ mode: "x" })).reason, "failed");
  });

  test("only a clear yes is a yes", async () => {
    const h = open();
    const r = await h.ask({ mode: "bad" });
    assert.deepEqual([r.ok, r.reason], [false, "failed"]);
    await h.close();
  });

  test("a helper that dies, hangs, is stopped or doesn't exist comes back as a reason", async () => {
    const dies = open();
    const dead = await dies.ask({ mode: "die" });
    assert.equal(dead.reason, "failed");
    assert.match(dead.detail, /^The helper ended \(code 1\)/, "how it ended helps to find out why");
    assert.equal(dies.alive(), false);

    const hangs = open({ startMs: 200 });
    const late = await hangs.ask({ mode: "hang" }, { timeoutMs: 200 });
    assert.deepEqual([late.ok, late.reason], [false, "failed"]);
    assert.match(late.detail, /in time/);
    assert.equal(hangs.alive(), false, "nobody knows what it is doing, so it is ended");

    const stopped = open();
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 150);
    assert.equal((await stopped.ask({ mode: "hang" }, { signal: stop.signal })).reason, "stopped");
    assert.equal(stopped.alive(), false);

    const none = openHelper({ command: join(folder, "nothing-here") });
    const r = await none.ask({ mode: "x" });
    assert.deepEqual([r.ok, r.reason], [false, "failed"]);
    await none.close();
  });
});

describe("which IDE, which chat box", () => {
  test("every IDE of the team has its programs, by its id and by its name", () => {
    for (const [id, { names }] of Object.entries(IDES)) {
      assert.equal(targetFor({ ide: id })?.id, id);
      for (const name of names) assert.equal(targetFor({ agent: name })?.id, id, name);
    }
    assert.equal(targetFor({ agent: "vsc" }).id, "vscode");
    assert.equal(targetFor({ agent: "grok" }).id, "cursor");
    assert.equal(targetFor({ agent: "claude-code-fast" }).id, "claude_code");
    assert.equal(targetFor({ ide: "vscode", agent: "claude" }).id, "vscode", "the IDE counts more than the name");
    assert.equal(targetFor({ agent: "constructor" }), null);
    assert.equal(targetFor({}), null);
  });

  test("only a program that always names its open folder can be somewhere else", () => {
    const seen = [control("button", ".zcode"), control("text", "[TheDelegator] Wake up zcode: resume SW20-02")];
    for (const id of ["zcode", "stepcode"]) {
      assert.equal(isElsewhere(seen, TARGETS[id], "thedelegator"), true, id);
      for (const name of ["thedelegator", "TheDelegator", "~\\PROYECTOS\\thedelegator", "/home/ana/thedelegator"]) assert.equal(isElsewhere([...seen, control("text", name)], TARGETS[id], "thedelegator"), false, name);
    }
    // Claude names it in a button below its box, and its branch and its environment beside it.
    const claude = (...names) => isElsewhere(names.map((name) => control("button", name)), TARGETS.claude_code, "thedelegator");
    assert.deepEqual([claude("Folder: thedelegator", "Branch: main"), claude("Folder: shop", "Branch: thedelegator"), claude("New chat")], [false, true, true]);
    for (const id of ["opencode", "dsh", "vscode"]) assert.equal(isElsewhere(seen, TARGETS[id], "thedelegator"), false, id);
    assert.equal(isElsewhere(undefined, null, "x"), false);
  });

  test("a program is known by its whole name", () => {
    const seen = ["Antigravity IDE", "claude", "Code", "Cursor", "DeepSeek Harness", "OpenCode", "StepCode", "WorkBuddyAI-app", "ZCode"];
    assert.deepEqual(seen.map((p) => Object.keys(TARGETS).filter((id) => programIs(p, TARGETS[id].programs))), [["antigravity"], ["claude_code"], ["vscode"], ["cursor"], ["dsh"], ["opencode"], ["stepcode"], ["workbuddy"], ["zcode"]]);
    assert.ok(programIs("opencode-bin", ["OpenCode"]));
    assert.ok(programIs("Visual Studio Code.app", TARGETS.vscode.programs));
    for (const other of ["codec", "msedge", "chrome", "notepad", "", "cursorfx"]) assert.equal(isIde(other), false, other);
  });

  test("the chat boxes measured on this PC on 30 December are found by their words", () => {
    const seen = {
      opencode: ["Ask anything...", "", "Send"],
      zcode: ["Ask for follow-up changes", "", "Send"],
      stepcode: ["Type a message.", "prompt", "Send"],
      vscode: ["Ask Grok.", "input", "Send"],
      cursor: ["Prompt", "", null],
      dsh: ["Message or run a task, / commands, @ files or sessions", "", "Send message"],
    };
    const others = [control("field", "Terminal input", { place: [40, 700, 700, 40] }), control("field", "index.html, Editor Group 1", { place: [40, 710, 700, 40] }), control("field", "Search sessions", { place: [0, 20, 200, 30] })];
    for (const [id, [name, key, send]] of Object.entries(seen)) {
      const box = control("field", name, { key });
      const button = send && control("button", send, { place: [745, 605, 30, 30] });
      const r = findChatBox([...others, box, ...(button ? [button] : [])], TARGETS[id].box);
      assert.deepEqual([r.box?.id, r.by, r.send?.id], [box.id, "words", button?.id], id);
    }
    // A new chat of ZCode calls it something else.
    const fresh = control("field", "Ask ZCode anything, @ to add context, / for commands or capabilities");
    assert.equal(findChatBox([...others, fresh], TARGETS.zcode.box).by, "words");
    // While they work, their Send button is a Stop button, and three boxes are called something else. DeepSeek Harness does that only while lines wait in its queue.
    for (const [id, name, stop] of [["zcode", "Keep typing to queue follow-up changes", "Stop"], ["stepcode", "Enter queues, Cmd/Ctrl+Enter sends now", "Stop"], ["dsh", "Message or run a task", "Stop generating"], ["dsh", "Cmd/Ctrl+Enter steers all queued messages", "Stop generating"], ["opencode", "Ask anything...", "Stop"]]) {
      const box = control("field", name);
      const button = control("button", stop, { place: [745, 645, 30, 30] });
      const r = findChatBox([...others, box, button], TARGETS[id].box);
      assert.deepEqual([r.box?.id, r.send, r.stop?.id], [box.id, null, button.id], id);
    }
    // Claude, measured on 31 December in the middle of its work.
    const claude = [control("field", "Prompt", { hint: "Ctrl+Enter to queue", value: "\n", place: [64, 1001, 524, 22] }), control("button", "Talk to Claude", { place: [488, 998, 28, 28] }), control("button", "Stop", { place: [560, 998, 28, 28] })];
    assert.deepEqual([findChatBox([...others, ...claude], TARGETS.claude_code.box)].map((r) => [r.box?.id, r.by, r.stop?.id]), [[claude[0].id, "words", claude[2].id]]);
    const combo = control("combo", "Message input", { can: ["fill"] });
    assert.equal(findChatBox([...others, combo], TARGETS.antigravity.box).box.id, combo.id);
  });

  test("WorkBuddy's box without a name is found, empty or not, while it rests and while it works", () => {
    const { box: about } = TARGETS.workbuddy;
    const others = [control("button", "Search in Conversation", { place: [700, 40, 30, 30] }), control("field", "", { place: [40, 100, 700, 40], value: "a title" }), control("text", GREY)];
    for (const value of [GREY, `\u200b${GREY}\n`, "", "half a thought"]) {
      for (const name of ["Send", "Stop"]) {
        const box = control("field", "", { value, place: [40, 600, 708, 64] });
        const button = control("button", name, { place: [750, 645, 30, 30] });
        const r = findChatBox([...others, box, button], about);
        assert.deepEqual([r.box?.id, r.send?.id ?? null, r.stop?.id ?? null], [box.id, name === "Send" ? button.id : null, name === "Stop" ? button.id : null], `${JSON.stringify(value)} ${name}`);
        // Only its grey text makes it empty. The hands always get that text as the hint, also when the box has to be emptied first.
        assert.deepEqual([r.box.value, r.box.hint], [value.includes(GREY) ? "" : value, GREY], JSON.stringify(value));
      }
    }
    const alone = control("field", "", { value: GREY, place: [40, 600, 708, 64] });
    assert.deepEqual([findChatBox([...others, alone], about).box?.id, findChatBox([...others, { ...alone, value: "" }], about).box], [alone.id, null], "without a button beside it only its grey text shows what it is");
    const nameless = control("field", "", { place: [40, 600, 708, 64] });
    const stop = control("button", "Stop", { place: [750, 645, 30, 30] });
    assert.equal(findChatBox([nameless, stop], TARGETS.stepcode.box).box, null, "for a program whose box has a name, a Stop button proves nothing");
  });

  test("never a password, a switched-off field, a search or a terminal", () => {
    const { box } = TARGETS.stepcode;
    const send = control("button", "Send", { place: [745, 605, 30, 30] });
    assert.equal(findChatBox([control("field", "Type a message.", { secret: true })], box).box, null);
    assert.equal(findChatBox([control("field", "Type a message.", { on: false })], box).box, null);
    assert.equal(findChatBox([control("button", "Type a message.")], box).box, null);
    for (const name of ["Terminal input", "Search files", "a.js, Editor Group 1"]) assert.equal(findChatBox([control("field", name), send], box).box, null, name);
    assert.equal(findChatBox([], box).box, null);
    assert.equal(findChatBox([control("field", "Notes")], box).box, null, "no words, no id, no Send button: nothing is typed");
  });

  test("a box with a new name is found by its id or beside its Send button", () => {
    const { box } = TARGETS.stepcode;
    const renamed = control("field", "Schreib etwas", { key: "prompt" });
    assert.equal(findChatBox([renamed], box).by, "keys");
    const send = control("button", "Send", { place: [745, 605, 30, 30] });
    const beside = control("field", "", { place: [40, 600, 700, 40] });
    const far = control("field", "", { place: [40, 100, 700, 40] });
    const r = findChatBox([far, beside, send], box);
    assert.deepEqual([r.box.id, r.by, r.send.id], [beside.id, "send", send.id]);
    assert.equal(findChatBox([far, send], box).box, null);
    assert.equal(findChatBox([{ ...beside, place: [700, 600, 40, 40] }, send], box).box, null, "too small for a chat box");
  });

  test("an editor's window counts only with this project's folder in its title", () => {
    const code = (title, more) => windowWith("Code", title, [], more);
    const here = code("thedelegator - Visual Studio Code");
    const other = code("shop - Visual Studio Code");
    assert.equal(windowOf([other, here], TARGETS.vscode, "thedelegator"), here);
    assert.equal(windowOf([other], TARGETS.vscode, "thedelegator"), null, "never a word to another project's IDE");
    const small = code("a.js - thedelegator - Visual Studio Code", { minimised: true });
    assert.equal(windowOf([small, here], TARGETS.vscode, "TheDelegator"), here);
    assert.equal(windowOf([small], TARGETS.vscode, "thedelegator"), small);
    const plain = windowWith("StepCode", "Step Code", []);
    assert.equal(windowOf([here, plain], TARGETS.stepcode, "thedelegator"), plain, "this one never names its folder");
    assert.equal(windowOf(undefined, TARGETS.stepcode, "x"), null);
  });

  test("of two boxes the lower one counts", () => {
    const upper = control("field", "Ask anything...", { place: [40, 100, 700, 40] });
    const lower = control("field", "Ask anything...", { place: [40, 640, 700, 40] });
    assert.equal(findChatBox([lower, upper], TARGETS.opencode.box).box.id, lower.id);
  });

  test("ZCode's question counts only whole, with both buttons in it", () => {
    // Measured on 31 December: it asks this before it sends, while lines wait in its paused queue.
    const { asks } = TARGETS.zcode.box;
    const own = control("button", "Close", { place: [1160, 4, 30, 30] });
    const close = control("button", "Close", { place: [558, 317, 27, 28] });
    const clear = control("button", "Clear queue", { place: [77, 449, 501, 31] });
    const yes = control("button", "Send message", { place: [77, 407, 501, 32] });
    const frame = control("group", "Send message?", { place: [53, 301, 549, 203] });
    const text = control("text", "Send message?", { place: [77, 325, 470, 27] });
    const r = questionIn([own, text, clear, close, yes, frame], asks);
    assert.deepEqual([r.title, r.send.id, r.close.id, r.over], ["Send message?", yes.id, close.id, false], "the window's own Close would end the program");
    const says = (n) => questionIn([frame, close, yes, control("text", `You're about to send a message. Clear the ${n} previously queued messages?`)], asks).over;
    assert.deepEqual([says(5), says(10), says(0)], [false, false, true], "without a line to ask about it is answered, and only its window doesn't draw");
    assert.equal(questionIn([own, text, close, yes], asks), null, "a text alone is no question");
    assert.equal(questionIn([own, frame, yes], asks), null, "nobody could take it back");
    assert.equal(questionIn([frame, close, clear], asks), null);
    assert.equal(questionIn([frame, close, { ...yes, on: false }], asks), null, "it is being sent already");
    assert.equal(questionIn([frame, close, yes], TARGETS.opencode.box.asks), null, "only a program that is known for it");
  });

  test("the lines of a paused queue are only known when each of them can be seen", () => {
    const { queue } = TARGETS.zcode.box;
    const go = control("button", "Continue sending queued items in order", { place: [531, 450, 75, 24] });
    const row = (name, top) => [control("item", name, { place: [36, top, 583, 36] }), control("button", "Edit", { place: [551, top + 4, 28, 28] }), control("button", "Remove queued message", { place: [587, top + 4, 28, 28] })];
    const other = control("item", "Changed 1 file", { place: [36, 283, 583, 40] });
    assert.deepEqual(pausedQueue([other, ...row("one", 487), go, ...row("two", 525)], queue), { go, lines: ["one", "two"] });
    assert.deepEqual(pausedQueue([other, go, ...row("one", 487), row("two", 525)[2]], queue).lines, [], "one row is missing");
    assert.equal(pausedQueue([other, ...row("one", 487)], queue), null, "it isn't paused");
    assert.equal(pausedQueue([go, ...row("one", 487)], TARGETS.opencode.box.queue), null);
  });

  test("the user's half-written text is a draft, the grey hint isn't", () => {
    const words = TARGETS.opencode.box.words;
    const box = (value, more) => control("field", "Ask anything...", { value, ...more });
    for (const empty of ["", null, "  \n", "\u200b\ufeff", "Ask anything...", 'Ask anything… "Fix a TODO in the codebase"']) assert.equal(draftIn(box(empty), words), "", JSON.stringify(empty));
    assert.equal(draftIn(box("Type here", { hint: "Type here" }), words), "");
    for (const mine of ["fix the login", "Ask anything about the login", "x"]) assert.equal(draftIn(box(mine), words), mine);
    assert.equal(draftIn(control("field", "Prompt", { value: "Prompt engineering is" }), ["Prompt"]), "Prompt engineering is");
    assert.equal(draftIn(control("field", "Reply", { value: "Reply to him tomorrow" }), ["Reply"]), "Reply to him tomorrow");
    assert.equal(draftIn(control("field", "my text", { value: "my text" }), ["Reply"]), "my text", "in doubt it is the user's");
    // A program that hands out its grey text as if somebody had typed it: only the whole text counts.
    const about = TARGETS.workbuddy.box;
    const send = control("button", "Send", { place: [745, 605, 30, 30] });
    const draft = (value, table = about) => draftIn(findChatBox([control("field", "", { value }), send], table).box, table.words);
    for (const value of [GREY, `\u200b${GREY}\n`]) assert.equal(draft(value), "", JSON.stringify(value));
    for (const mine of ["Ask anything", `${GREY} And fix the login.`, `Please: ${GREY}`, "x"]) assert.equal(draft(mine), mine);
    assert.equal(draft(GREY, TARGETS.stepcode.box), GREY, "in any other program it is the user's text");
  });
});

describe("the pointer", () => {
  const from = [100, 500];

  test("it leaves from where it was, lifts, and lands exactly on the target without a tilt", () => {
    const p = pointerFor({ ide: "opencode", label: "OpenCode → Edge" });
    for (const to of [[900, 300], [20, 900], [100, 100], [100, 500]]) {
      assert.deepEqual(pointAt(p, from, to, 0), { x: from[0], y: from[1], tilt: 0 });
      const end = pointAt(p, from, to, 1);
      assert.deepEqual([end.x, end.y, Math.round(end.tilt * 100) + 0], [...to, 0]);
    }
    for (const to of [[900, 500], [-700, 500]]) assert.ok(pointAt(p, from, to, 0.5).y < 500, "the curve always lifts upwards");
  });

  test("it never jumps and never turns back", () => {
    const { path } = pointerFor({ label: "x" });
    for (let i = 1; i < path.length; i++) {
      assert.ok(path[i][0] >= path[i - 1][0], `row ${i}`);
      assert.ok(path[i][0] - path[i - 1][0] < 0.1, `row ${i}`);
      assert.ok(Math.abs(path[i][2] - path[i - 1][2]) < 5, `row ${i}`);
    }
  });

  test("a long way takes longer, but never long", () => {
    const p = pointerFor({ label: "x" });
    assert.ok(flightMs(p, [0, 0], [100, 0]) < flightMs(p, [0, 0], [500, 0]));
    assert.equal(flightMs(p, [0, 0], [9000, 0]), p.msMax);
    assert.ok(p.msMax <= 900);
  });

  test("every IDE has a colour of its own, and a waking pointer has the Delegator's", () => {
    assert.deepEqual(Object.keys(COLOURS).sort(), Object.keys(TARGETS).sort());
    const all = Object.values(COLOURS);
    assert.equal(new Set(all).size, all.length);
    for (const c of all) assert.match(c, /^#[0-9A-F]{6}$/);
    const waking = pointerFor({ ide: "opencode", label: "Delegator → OpenCode", waking: true });
    assert.equal(all.includes(waking.fill), false);
    assert.equal(waking.label, "Delegator → OpenCode");
    assert.equal(colourOf(null, "ada"), colourOf(null, "ada"));
    assert.match(colourOf(null, "ada"), /^#[0-9A-F]{6}$/);
  });

  test("the table survives the way to the helper, and nobody can change the original", () => {
    const p = pointerFor({ ide: "zcode", label: "ZCode → Edge" });
    assert.deepEqual(JSON.parse(asciiJson(p)), p);
    p.path[0][0] = 9;
    p.arrow.points[0][0] = 9;
    const again = pointerFor({ ide: "zcode", label: "ZCode → Edge" });
    assert.deepEqual([again.path[0][0], again.arrow.points[0][0]], [0, 0]);
  });
});

describe("waking an IDE", { concurrency: true }, () => {
  const wake = (ctx, more = {}) => skywakeFly(ctx, { agent: "opencode", ide: "opencode", ...more });

  test("the line goes into its chat box and out again, and only then it is sent", async () => {
    const world = desktop([windowWith("msedge", "Mail", [control("field", "To")]), chat()]);
    const ctx = team(world);
    const r = await wake(ctx);
    assert.deepEqual([r.ok, r.reason, r.sent, r.way, r.flew, r.windowOpen], [true, null, true, "direct", true, true]);
    assert.deepEqual([r.agent, r.ide, r.label, r.tier, r.pc], ["opencode", "opencode", "Delegator → OpenCode", "skywake", hostname()]);
    assert.ok(r.system && r.systemLabel && r.at && r.ms >= 0);
    assert.deepEqual(world.sent, [LINE]);
    const [job] = world.steps("type");
    assert.equal(job.window, world.windows[1].window, "only the IDE's own window");
    assert.deepEqual(Object.keys(job.control).sort(), ["hint", "id", "name", "place", "role"]);
    assert.equal(job.pointer.label, "Delegator → OpenCode");
    assert.equal(job.pointer.fill, "#F7B844");
    assert.ok(job.stop && job.timeoutMs >= 10_000);
    assert.equal(world.limits.look, 20_000, "a long chat takes its time to read");
    assert.deepEqual([skywakeFlights(ctx).now, world.helper.closed], [[], 1], "nothing stays in the air");
  });

  test("ZCode shows another project or none: nothing is typed into that chat, and it says what to open", async () => {
    const zcode = (...names) => windowWith("ZCode", "ZCode", [control("field", "Ask ZCode anything, @ to add context"), control("button", "Send", { place: [745, 605, 30, 30] }), ...names.map((name) => control("button", name))]);
    const fly = (ctx, more) => skywakeFly(ctx, { agent: "zcode", ide: "zcode", ...more });
    // Our own line of an earlier try names the program, not the project.
    const world = desktop([zcode(".zcode", "[TheDelegator] Wake up zcode", "shop · main")]);
    const ctx = team(world);
    const project = basename(ctx.repoRoot);
    world.windows[0].controls.push(control("button", `shop · ${project}`), control("button", `${project} notes · main`));
    for (const more of [{}, { mode: "look" }]) {
      const r = await fly(ctx, more);
      assert.deepEqual([r.ok, r.reason, r.windowOpen, r.sent], [false, "no_chat_box", true, false]);
      assert.match(r.detail, new RegExp(`doesn't show that ${project} is open .* Open a chat of ${project} there`));
    }
    assert.deepEqual([world.steps("type").length, world.sent], [0, []]);

    world.windows[0].controls.push(control("text", `~\\PROYECTOS\\${project}`));
    assert.deepEqual([(await fly(ctx)).sent, world.sent.length], [true, 1]);
    // A narrow window has only a button for it, with the branch behind the name.
    const narrow = desktop([zcode()]);
    const there = team(narrow);
    narrow.windows[0].controls.push(control("button", `${basename(there.repoRoot)} · feature/login`));
    assert.deepEqual([(await fly(there)).sent, narrow.sent.length], [true, 1]);

    // What was left out of the look may have named it. Then it isn't known, and the line goes in.
    const cut = desktop([zcode(".zcode")], { answer: (job) => (job.mode === "look" && !cut.asked ? ((cut.asked = true), cut.helper.ask(job).then((r) => ({ ...r, more: 7 }))) : ((cut.asked = false), null)) });
    assert.equal((await fly(team(cut))).sent, true);
  });

  test("no window, no chat box or half-written text: nothing is typed, and it says which", async () => {
    const closed = desktop([windowWith("msedge", "OpenCode docs", [])]);
    let r = await wake(team(closed));
    assert.deepEqual([r.ok, r.reason, r.windowOpen, closed.jobs.slice(0, 3).map((j) => j.mode)], [false, "window_closed", false, ["windows", "open", "windows"]]);

    const settings = desktop([windowWith("OpenCode", "OpenCode", [control("field", "Search settings"), control("button", "Save")])]);
    r = await wake(team(settings));
    assert.deepEqual([r.reason, r.windowOpen, r.sent], ["no_chat_box", true, false]);

    const draft = desktop([chat({}, "please fix the log")]);
    r = await wake(team(draft));
    assert.deepEqual([r.reason, draft.windows[0].controls[0].value], ["draft_waiting", "please fix the log"]);
    for (const world of [closed, settings, draft]) assert.equal(world.steps().length, 0);
  });

  test("an IDE that is working already is left in peace", async () => {
    const world = desktop([chat()]);
    const button = world.windows[0].controls[1];
    button.name = "Stop";
    let r = await wake(team(world));
    assert.deepEqual([r.ok, r.reason, r.windowOpen, world.steps().length], [false, "busy", true, 0]);
    assert.match(r.detail, /in the middle of its work: its button says “Stop”/);
    // No sign of life for a long time: the window may only look busy.
    r = await wake(team(world), { evenBusy: true });
    assert.deepEqual([r.ok, r.sent, world.sent], [true, true, [LINE]]);
    world.windows[0].controls[0].value = "half a thought";
    r = await wake(team(world), { evenBusy: true });
    assert.equal(r.reason, "draft_waiting", "the user's own text is safe all the same");
    world.windows[0].controls[0].value = "";
    button.place = [900, 10, 30, 30];
    r = await wake(team(world));
    assert.equal(r.ok, true, "a Stop button somewhere else means something else");
  });

  /** As if the last line had left the box so many minutes ago, or the last look (`looked`) had been then. */
  const sentAgo = (ctx, minutes, what = "at") => {
    const file = lineFile(ctx, "opencode");
    const { sent } = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ sent: { ...sent, [what]: new Date(Date.now() - minutes * 60_000).toISOString() } }));
  };
  const OTHER = "[TheDelegator] Wake up opencode: another task waits.";

  test("one line in the queue of a busy IDE is enough", async () => {
    const world = desktop([chat()]);
    const [, button] = world.windows[0].controls;
    button.name = "Stop";
    const ctx = team(world);
    const again = (text = null) => wake(ctx, { evenBusy: true, text });
    let r = await again();
    assert.deepEqual([r.ok, r.sent, world.sent.length], [true, true, 1]);
    assert.match(r.detail, /so the line waits in its queue/);
    for (let i = 0; i < 3; i++) r = await again();
    assert.deepEqual([r.ok, r.reason, world.sent.length, REASONS.busy.counts], [false, "busy", 1, false], "working for some minutes without a word is no failure");
    assert.match(r.detail, /^It is still at work: its button says “Stop”\. The line of \d\d:\d\d waits in its queue\.$/);
    r = await again(OTHER);
    assert.deepEqual([r.reason, world.sent.length], ["busy", 1], "it hasn't read the first one yet, so another one has to wait");
    sentAgo(ctx, 16);
    for (let i = 0; i < 3; i++) r = await again();
    assert.deepEqual([r.ok, r.sent, r.reason, r.windowOpen, world.sent.length], [false, false, "not_sent", true, 1], "a whole night doesn't fill its queue");
    assert.match(r.detail, /^The line of \d\d:\d\d waits in its queue\. Its button still says “Stop”, and nothing was heard from it since\. No question was recognised in its window\. Look what it is doing\.$/);
    assert.equal(REASONS.not_sent.counts, true, "so the user hears of it after three tries");
    // Its turn is over, whatever became of the line.
    button.name = "Send";
    r = await wake(ctx);
    assert.deepEqual([r.ok, world.sent.length], [true, 2]);
    assert.doesNotMatch(r.detail, /queue/);
    button.name = "Stop";
    r = await again();
    assert.deepEqual([r.reason, world.sent.length], ["busy", 2], "it works since that line");
  });

  test("after a sign of life another line may follow, the same one only when it was seen idle", async () => {
    const world = desktop([chat()]);
    const [box, button] = world.windows[0].controls;
    button.name = "Stop";
    const ctx = team(world);
    const again = (text = null) => wake(ctx, { evenBusy: true, text });
    const heardAgo = (minutes) => noteWindow(ctx, { agent: "opencode", session: "s1", turn: "working", now: Date.now() - minutes * 60_000 });
    await again();
    sentAgo(ctx, 40);
    // On 31 December four of the same lines stood in ZCode's queue in the morning.
    heardAgo(20);
    let r = await again();
    assert.deepEqual([r.reason, world.sent], ["not_sent", [LINE]]);
    assert.match(r.detail, /^The line of \d\d:\d\d went into its queue\. Its button still says “Stop”, and nothing was heard from it since \d\d:\d\d\. No question was recognised in its window\. Look what it is doing\.$/);
    heardAgo(5);
    r = await again();
    assert.deepEqual([r.reason, world.sent], ["busy", [LINE]]);
    assert.match(r.detail, /^It is still at work: its button says “Stop”\. The line of \d\d:\d\d went into its queue\.$/);
    // Another line may go in. That it couldn't be sent this time changes nothing for the first one.
    world.windows[0].ways = { direct: "deaf", own: "deaf", front: "deaf" };
    r = await again(OTHER);
    assert.deepEqual([r.reason, box.value], ["not_sent", ""]);
    delete world.windows[0].ways;
    r = await again();
    assert.deepEqual([r.reason, world.sent], ["busy", [LINE]]);
    r = await again(OTHER);
    assert.deepEqual([r.ok, world.sent], [true, [LINE, OTHER]]);
    // A look finds it idle, and the user's own text stands there. So nothing is typed, but that line is history.
    button.name = "Send";
    box.value = "half a thought";
    r = await again(OTHER);
    assert.deepEqual([r.reason, box.value], ["draft_waiting", "half a thought"]);
    box.value = "";
    button.name = "Stop";
    r = await again(OTHER);
    assert.deepEqual([r.ok, world.sent], [true, [LINE, OTHER, OTHER]]);
    // The hub looks every 15 minutes at the latest. When nobody looked for longer, the IDE may have been idle meanwhile.
    sentAgo(ctx, 29, "looked");
    r = await again(OTHER);
    assert.deepEqual([r.reason, world.sent.length], ["busy", 3]);
    assert.ok(Date.now() - Date.parse(JSON.parse(readFileSync(lineFile(ctx, "opencode"), "utf8")).sent.looked) < 60_000, "every look counts anew");
    sentAgo(ctx, 31, "looked");
    r = await wake(ctx, { text: OTHER });
    assert.equal(r.reason, "busy", "it isn't silent for long, so nothing is typed");
    r = await again(OTHER);
    assert.deepEqual([r.ok, world.sent.length], [true, 4]);
  });

  test("a window that goes on changing is at work, so nobody calls the user, for an hour at most", async () => {
    const world = desktop([chat()]);
    const [, button] = world.windows[0].controls;
    button.name = "Stop";
    const row = control("text", "Ran 3 commands, 41 s");
    world.windows[0].controls.push(row);
    const ctx = team(world);
    const again = () => wake(ctx, { evenBusy: true });
    const reasons = [];
    const look = async (name, minutes) => {
      row.name = name;
      sentAgo(ctx, minutes);
      const r = await again();
      reasons.push(r.reason);
      return r;
    };
    await again();
    // On 31 December ZCode worked for an hour without a word, and the user was called twice.
    await look("Ran 3 commands, 41 s", 20); // nobody knows yet whether it moves
    await look("Ran 7 commands, 58 s... \u2026", 21); // a clock runs and dots come and go, also in front of a question
    await look("Changed 1 file, 60 s", 22);
    await look("Changed 1 file, 90 s", 30);
    assert.deepEqual(reasons, ["not_sent", "not_sent", "busy", "busy"]);
    const r = await look("Changed 1 file, 95 s", 61);
    assert.equal(r.reason, "not_sent");
    assert.match(r.detail, /^The line of \d\d:\d\d waits in its queue\. Its window goes on changing, but nothing was heard from it since\. Look what it is doing\.$/);
    sentAgo(ctx, 16, "moved");
    await look("Changed 1 file, 99 s", 40);
    assert.equal(reasons.at(-1), "not_sent", "it stands still for a quarter of an hour");
    assert.deepEqual(world.sent, [LINE]);
    assert.doesNotMatch(readFileSync(lineFile(ctx, "opencode"), "utf8"), /Changed/, "only a checksum of its window is kept");
  });

  test("a line that an idle IDE took isn't written again while it works on it", async () => {
    const world = desktop([chat()]);
    const [box, button] = world.windows[0].controls;
    const ctx = team(world);
    const again = (text = null) => wake(ctx, { evenBusy: true, text });
    let r = await wake(ctx);
    button.name = "Stop";
    r = await again();
    assert.deepEqual([r.ok, r.reason, world.sent], [false, "busy", [LINE]], "three minutes later the same line went into ZCode's queue");
    assert.match(r.detail, /^It is still at work: its button says “Stop”\. It began with the line of \d\d:\d\d\.$/);
    sentAgo(ctx, 16);
    r = await again();
    assert.deepEqual([r.reason, world.sent], ["not_sent", [LINE]]);
    assert.match(r.detail, /^It began with the line of \d\d:\d\d\. Its button still says “Stop”, and nothing was heard from it since\. No question was recognised in its window\. Look what it is doing\.$/);
    // An older line of ours still stands in its box and goes out in place of the new one. So the new one wasn't sent yet.
    button.name = "Send";
    box.value = LINE;
    r = await again(OTHER);
    assert.deepEqual([r.ok, world.sent], [true, [LINE, LINE]]);
    button.name = "Stop";
    noteWindow(ctx, { agent: "opencode", session: "s1", turn: "working", now: Date.now() + 1000 });
    r = await again(OTHER);
    assert.deepEqual([r.ok, world.sent], [true, [LINE, LINE, OTHER]]);
  });

  test("a helper that failed is no PC without a screen, so nobody starts a hidden copy", async () => {
    const cant = (id) => ({ ready: false, display: "none", ways: [], missing: [{ id, say: "It says so.", fix: "Do this." }] });
    const world = desktop([chat()]);
    world.helper.status = cant("helper_failed");
    let r = await wake(team(world));
    assert.deepEqual([r.reason, r.windowOpen, world.steps().length], ["failed", true, 0]);
    assert.equal(r.detail, "It says so. Do this.");
    const before = world.jobs.length;
    world.helper.status = cant("display");
    r = await wake(team(world));
    assert.deepEqual([r.reason, r.windowOpen, world.jobs.length - before], ["screen_locked", false, 0], "over SSH there really is none");
  });

  test("an IDE that shows its controls only at the second look is woken too", async () => {
    let looks = 0;
    const world = desktop([chat()], { answer: (job) => (job.mode === "look" && looks++ === 0 ? { ok: true, controls: [], more: 0 } : null) });
    const r = await wake(team(world));
    assert.equal(r.ok, true);
    assert.deepEqual(world.jobs.filter((j) => j.mode === "look").map((j) => j.hidden), [false, true]);
  });

  test("a line that stays in the box is sent with its Send button", async () => {
    const world = desktop([chat({ ways: { direct: "stays" } })]);
    const r = await wake(team(world));
    assert.deepEqual([r.ok, r.sent, r.way, world.sent, world.steps("click").length], [true, true, "direct", [LINE], 1]);
  });

  /** ZCode with two lines in its paused queue. Its window has a button "Close" of its own, which ends the program. */
  const paused = (more = {}, options = {}) => {
    const own = control("button", "Close", { place: [1160, 4, 30, 30], clicked: () => (world.ended = true) });
    const world = desktop([windowWith("ZCode", "ZCode", [control("field", "Ask for follow-up changes"), control("button", "Send", { place: [745, 605, 30, 30] }), own], { queue: ["one", "two"], frame: [own], ...more })], options);
    const ctx = team(world);
    const [win] = world.windows;
    win.controls.push(control("button", `${basename(ctx.repoRoot)} · main`));
    const line = buildSafeWakeText("zcode");
    return { world, win, line, box: win.controls[0], pressed: () => world.steps("click").map((j) => j.control.name), fly: (what = {}) => skywakeFly(ctx, { agent: "zcode", ide: "zcode", ...what }) };
  };

  test("ZCode asks before it sends while lines wait in its queue: only the button that sends is pressed", async () => {
    // With Enter, and with its Send button. An empty box beside the question is no proof that the line went out.
    for (const [ways, frame] of [[], [{ direct: "stays" }], [undefined, [control("field", "Ask for follow-up changes")]]]) {
      const { world, win, line, box, pressed, fly } = paused(frame ? { ways, frame } : { ways });
      const r = await fly();
      assert.deepEqual([r.ok, r.sent, world.sent, box.value], [true, true, [line], ""]);
      assert.deepEqual([win.queue, world.ended], [["one", "two"], undefined], "what waits in its queue is nobody's to throw away");
      assert.deepEqual(pressed(), ways ? ["Send", "Send message"] : ["Send message"]);
      assert.match(r.detail, / It asked “Send message\?” first, and SkyWake pressed “Send message”\.$/);
    }
  });

  test("a paused queue with only our own lines goes on, and no other line is written", async () => {
    const end = `Call delegator_next with agent "zcode" and handle your next step.`;
    const line = (task) => `[TheDelegator] Wake up zcode: resume ${task}. ${end}`;
    const long = line(`SW20-24 (${"finish the changes ".repeat(6)}now)`);
    assert.ok(long.length > 200 && long.length <= 260, "the hands give 200 letters of a row");
    const GO = "Continue sending queued items in order";
    /** ZCode shows each waiting line twice in its row. */
    const world = (queue, { value = "", hidden = 0, times = 2, atWork = false, answer } = {}) => {
      const w = paused({ queue: [...queue] }, { answer });
      const rows = queue.map((text, i) => [control("item", text.repeat(times).slice(0, 200), { place: [36, 200 + i * 38, 583, 36] }), control("button", "Remove queued message", { place: [587, 204 + i * 38, 28, 28] })]);
      const go = control("button", GO, { place: [531, 160, 75, 24], clicked: () => {
        w.world.sent.push(w.win.queue.shift());
        w.win.controls = w.win.controls.filter((c) => c !== go && !rows.flat().includes(c));
        w.win.controls.find((c) => c.name === "Send").name = "Stop";
      } });
      w.win.controls.push(go, ...rows.flat().slice(hidden));
      if (atWork) w.win.controls.find((c) => c.name === "Send").name = "Stop";
      w.box.value = value;
      return w;
    };
    // The box is empty, or a line of ours stands there too, or the line is longer than a row shows.
    for (const [queue, value, text] of [[[line("SW20-24"), line("SW20-26")], "", null], [[line("SW20-24")], line("SW20-24"), null], [[long], "", long]]) {
      const { world: w, box, win, pressed, fly } = world(queue, { value });
      const r = await fly({ text });
      assert.deepEqual([r.ok, r.sent, w.sent, win.queue, box.value], [true, true, [queue[0]], queue.slice(1), ""]);
      assert.deepEqual([pressed(), w.steps("type").map((j) => j.text)], [[GO], value ? [""] : []]);
      assert.match(r.detail, /^Its queue was paused, and only lines of the Delegator's waited in it\. SkyWake let it go on\.$/);
    }
    // A line of the user's waits there too, one is only the beginning of ours, a row can't be seen, the IDE is at work,
    // or the button does nothing: then ours goes on its own, and the queue stays.
    const deaf = (job) => (job.control?.name === GO ? { ok: false, reason: "no_way", detail: "" } : null);
    for (const [queue, more, presses] of [[[line("SW20-24"), "please fix the log"], {}, []], [[buildSafeWakeText("zcode").slice(0, 40)], { times: 1 }, []], [[line("SW20-24"), line("SW20-24")], { hidden: 1 }, []], [[line("SW20-24")], { atWork: true }, []], [[line("SW20-24")], { answer: deaf }, [GO]]]) {
      const { world: w, win, line: ours, pressed, fly } = world(queue, more);
      const r = await fly({ evenBusy: true });
      assert.deepEqual([r.ok, w.sent, win.queue, pressed()], [true, [ours], queue, [...presses, "Send message"]]);
    }
    const { world: w, box, fly } = world([line("SW20-24")], { value: "half a thought" });
    assert.deepEqual([(await fly()).reason, box.value, w.steps().length], ["draft_waiting", "half a thought", 0], "the user is writing there");
  });

  test("while the monitor is off an answered question stays there: it counts as answered, and the next wake lets the window draw", async () => {
    // Measured on 31 December: without a picture on the monitor ZCode's window ends no animation.
    const { world, win, line, box, pressed, fly } = paused({ still: true });
    let r = await fly();
    assert.deepEqual([r.ok, r.sent, world.sent, pressed(), win.controls.includes(box)], [true, true, [line], ["Send message"], false]);
    world.jobs.length = 0;
    world.helper.status = { ways: ["direct", "own"] };
    r = await fly();
    assert.deepEqual([r.reason, world.steps().length], ["no_chat_box", 0], "nobody answers it twice");
    assert.match(r.detail, /^Its window doesn't draw itself, as while the monitor is off\. So “Send message\?” still stands in front of its chat box/);
    delete world.helper.status;
    r = await fly();
    assert.deepEqual([r.ok, world.sent], [true, [line, line]]);
    const [first, second] = world.steps();
    assert.deepEqual([first.control, first.text, first.enter, first.ways], [null, "", false, ["front"]], "in front for a moment, and no key");
    assert.deepEqual([second.do, second.text, second.ways], ["type", line, ["direct"]]);
    assert.equal(win.queue.length, 2);

    // Our line had opened the question, and it stayed because the user came into the window. It is closed once, and its window doesn't draw that either.
    let here = true;
    const left = paused({ still: true }, { answer: (job) => (here && job.do === "click" ? { ok: false, reason: "user_active", detail: "The user is there." } : null) });
    assert.equal((await left.fly()).reason, "not_sent");
    here = false;
    left.world.helper.status = { ways: ["direct", "own"] };
    for (const presses of [["Close"], []]) {
      left.world.jobs.length = 0;
      assert.deepEqual([(await left.fly()).reason, left.pressed(), left.box.value], ["no_chat_box", presses, left.line]);
    }
    delete left.world.helper.status;
    r = await left.fly();
    assert.deepEqual([r.ok, left.box.value, left.world.sent], [true, "", [left.line]]);
  });

  test("a question that takes no yes is taken back, and our line with it", async () => {
    const { world, win, box, pressed, fly } = paused({}, { answer: (job) => (job.control?.name === "Send message" ? { ok: false, reason: "no_way", detail: "" } : null) });
    const r = await fly();
    assert.deepEqual([r.ok, r.sent, r.reason], [false, false, "not_sent"]);
    assert.deepEqual([box.value, win.controls.includes(box), world.sent, win.queue.length, world.ended], ["", true, [], 2, undefined]);
    assert.deepEqual(pressed(), ["Send message", "Close", "Send message", "Close", "Send message", "Close"], "once for each way");
  });

  test("a question that our line left there is closed first, and the box says what it is about", async () => {
    for (const mine of [null, "please fix the log"]) {
      let here = true;
      const { world, win, line, box, pressed, fly } = paused({}, { answer: (job) => (here && job.do === "click" ? { ok: false, reason: "user_active", detail: "The user is there." } : null) });
      let r = await fly();
      assert.deepEqual([r.reason, win.controls.includes(box), box.value], ["not_sent", false, line], "the user came into the window in the middle of it");
      r = await fly();
      assert.deepEqual([r.reason, win.controls.includes(box)], ["user_active", false], "they are still there");
      here = false;
      world.jobs.length = 0;
      if (mine) box.value = mine; // They wrote something else meanwhile, and it asks about that now.
      r = await fly();
      if (mine) assert.deepEqual([r.reason, box.value, world.sent, pressed()], ["draft_waiting", mine, [], ["Close"]]);
      else assert.deepEqual([r.ok, box.value, world.sent, pressed()], [true, "", [line], ["Close", "Send", "Send message"]]);
      assert.deepEqual([win.controls.includes(box), win.queue.length, world.ended], [true, 2, undefined]);
    }
  });

  test("a question that SkyWake didn't open stays the user's", async () => {
    const { world, win, box, fly } = paused();
    box.value = "please fix the log";
    await world.helper.ask({ mode: "step", window: win.window, do: "click", control: win.controls[1], ways: ["direct"] });
    assert.equal(win.controls.includes(box), false, "the user pressed Send");
    world.jobs.length = 0;
    for (const mode of ["wake", "look"]) {
      const r = await fly({ mode });
      assert.deepEqual([r.ok, r.reason, r.windowOpen, world.steps().length], [false, "asks", true, 0]);
      assert.equal(r.detail, "It asks “Send message?” in front of its chat box, so nothing was typed. Answer it in its window.");
    }
    assert.deepEqual([box.value, world.sent], ["please fix the log", []]);
  });

  test("the hands gave up, but the line stands there: Send is pressed, unless the user wrote beside it", async () => {
    // Measured on 30 December: a covered window showed the line seconds after both ways had given up.
    const world = desktop([chat({ ways: { direct: "late" } })]);
    let r = await wake(team(world));
    assert.deepEqual([r.ok, r.sent, r.reason, r.way, world.sent, world.steps().map((j) => j.do)], [true, true, null, "direct", [LINE], ["type", "click"]]);

    const typing = desktop([chat()], {
      answer: (job) => {
        if (job.do !== "type") return null;
        typing.windows[0].controls[0].value = `${LINE} and the logo`;
        return { ok: false, reason: "no_way", detail: "not seen" };
      },
    });
    typing.helper.status = { ways: ["own"] };
    r = await wake(team(typing));
    assert.deepEqual([r.reason, typing.sent, typing.steps().length, typing.windows[0].controls[0].value], ["no_way", [], 1, `${LINE} and the logo`]);

    const noButton = desktop([windowWith("OpenCode", "OpenCode", [control("field", "Ask anything...")], { ways: { direct: "late" } })]);
    r = await wake(team(noButton));
    assert.deepEqual([r.ok, r.way, noButton.sent, noButton.steps("type").map((j) => j.text === "")], [true, "own", [LINE], [false, true, false]], "without a button it is taken back, and the next way tries");
  });

  test("when a program keeps the line, it is taken back before the next way, and it was never sent", async () => {
    const world = desktop([chat({ ways: { direct: "deaf", own: "deaf", front: "deaf" } })]);
    const r = await wake(team(world));
    assert.deepEqual([r.ok, r.sent, r.reason], [false, false, "not_sent"]);
    assert.deepEqual(world.steps("type").map((j) => [j.ways[0], j.text === "" ? "back" : "line"]), [["direct", "line"], ["direct", "back"], ["own", "line"], ["direct", "back"], ["front", "line"], ["direct", "back"]]);
    assert.equal(world.windows[0].controls[0].value, "", "nothing of ours is left behind");
  });

  test("WorkBuddy's grey text is no draft: the hands get it as the hint, and only the line is sent", async () => {
    // An empty box shows its grey text, and a text that isn't replaced stands before the new one. Hands that don't know the hint never see the box empty.
    const buddy = (ways, { blunt = false } = {}) => {
      let text = "";
      const box = Object.defineProperty(control("field", "", { place: [40, 600, 708, 64] }), "value", { enumerable: true, get: () => text || GREY, set: (v) => void (text = v) });
      const world = desktop([windowWith("WorkBuddyAI-app", "WorkBuddy AI", [box, control("button", "Send", { place: [750, 645, 30, 30] })], { ways })], {
        answer: (job) => (job.do === "type" && job.clear && (blunt || job.control.hint !== GREY) ? { ok: false, reason: "no_way", detail: "The old text could not be removed." } : null),
      });
      const ctx = team(world);
      return { world, ctx, box, fly: () => skywakeFly(ctx, { agent: "workbuddy", ide: "workbuddy" }) };
    };
    const line = buildSafeWakeText("workbuddy");
    const good = buddy();
    let r = await good.fly();
    assert.deepEqual([r.ok, r.sent, good.world.sent, good.world.steps("type").map((j) => [j.ways, j.clear, j.control.hint])], [true, true, [line], [[["own"], true, GREY]]]);
    good.box.value = "half a thought";
    r = await good.fly();
    assert.deepEqual([r.reason, good.box.value, good.world.sent.length], ["draft_waiting", "half a thought", 1]);
    // Nothing sends it: it is taken back before each next way, although the hands say that they couldn't.
    const deaf = buddy({ direct: "deaf", own: "deaf", front: "deaf" });
    r = await deaf.fly();
    assert.deepEqual([r.reason, deaf.world.sent, deaf.box.value], ["not_sent", [], GREY]);
    // Its editor keeps the text itself, so only keys go in. A button may still be pressed directly.
    assert.deepEqual(deaf.world.steps("type").map((j) => [j.text === "" ? "back" : "line", ...j.ways]), [["line", "own"], ["back", "own"], ["line", "front"], ["back", "own"]]);
    assert.deepEqual(deaf.world.steps("click").map((j) => j.ways), [["direct", "own"], ["direct", "own"]]);
    assert.equal(stillOurs(deaf.ctx, "workbuddy"), 0, "and once it is taken back, no beginning of it counts as ours");
    const blunt = buddy({}, { blunt: true });
    r = await blunt.fly();
    assert.deepEqual([r.ok, r.sent, blunt.world.sent, blunt.box.value], [false, false, [], GREY], "hands that can't replace it send nothing at all");
  });

  test("the front is the last way, and only that one waits for the user's pause", async () => {
    const world = desktop([chat({ ways: { direct: "no", own: "no" } })]);
    const r = await wake(team(world));
    assert.deepEqual([r.ok, r.way, world.sent.length], [true, "front", 1]);
    assert.deepEqual(world.steps("type").map((j) => [j.ways[0], j.waitQuietMs]), [["direct", 0], ["own", 0], ["front", 2000]]);
  });

  test("what the user writes after the look stays: the pause that the hands ask for is longer than they wait and the look is old", async () => {
    for (const way of ["own", "direct", "front"]) {
      // The look sees an empty box. Then the user begins to write there, stops to think, and only now the step comes.
      const world = desktop([chat()], {
        answer: async (job) => {
          if (job.mode === "look") return void (await new Promise((r) => setTimeout(r, 60)));
          if (job.do !== "type") return null;
          world.windows[0].controls[0].value = "please look at";
          const quiet = 300; // ms since their last key
          return quiet + job.waitQuietMs < job.quietMs ? { ok: false, reason: "user_active", detail: "The user is there." } : null;
        },
      });
      world.helper.status = { ways: [way] };
      const r = await wake(team(world));
      assert.deepEqual([r.reason, r.sent, world.sent, world.windows[0].controls[0].value], ["user_active", false, [], "please look at"], way);
      const [{ quietMs, waitQuietMs }] = world.steps("type");
      assert.ok(quietMs >= waitQuietMs + 2050, `${way}: ${quietMs} ms of quiet, for a look that alone took 60`);
    }
  });

  test("for the front it waits while the user goes on working, and looks again before each try", async () => {
    const busy = { ok: false, way: "front", reason: "user_active", detail: "No pause in time.", frontStayed: true };
    const working = async (answers, meanwhile = () => {}) => {
      const world = desktop([chat()], { answer: (job) => (job.do === "type" && job.text && answers.length ? (meanwhile(world), answers.shift()) : null) });
      world.helper.status = { ways: ["front"] };
      world.helper.patient = { pauseMs: 20_000 };
      const r = await wake(team(world));
      return { r, world, order: world.jobs.map((j) => (j.mode === "step" ? j.do : j.mode)).filter((j) => j !== "windows").join(" ") };
    };
    const done = await working([busy, busy]);
    assert.deepEqual([done.r.ok, done.r.way, done.world.sent, done.order], [true, "front", [LINE], "look type look type look type"]);
    const wrote = await working([busy, busy], (world) => (world.windows[0].controls[0].value = "please look at"));
    assert.deepEqual([wrote.r.reason, wrote.order, wrote.world.windows[0].controls[0].value], ["draft_waiting", "look type look", "please look at"], "they wrote there meanwhile");
    // It was in front already when the user came: their hands win, and it doesn't come a second time.
    for (const begun of [{ frontStayed: false }, { gaveBack: true }]) {
      const over = await working([{ ...busy, ...begun }]);
      assert.deepEqual([over.r.reason, over.world.steps("type").length, over.world.sent], ["user_active", 1, []], JSON.stringify(begun));
    }
  });

  test("a program that comes to the front by itself is named in the receipt, the borrowed front isn't", async () => {
    // Measured on 31 December: WorkBuddy stood in front for three seconds after the Enter, and no receipt said so.
    const jumps = (job) => (job.do === "type" && job.enter ? { ok: true, did: true, left: true, way: job.ways[0], frontStayed: false } : null);
    const said = async (ways, answer = jumps) => { const world = desktop([chat()], { answer }); world.helper.status = { ways }; return (await wake(team(world))).detail; };
    assert.match(await said(["own"]), /with keys for that window only\. Its window came to the front by itself for a moment\.$/);
    assert.match(await said(["front"]), /with its window in front for a moment\.$/);
    assert.match(await said(["own"], () => null), /with keys for that window only\.$/);
  });

  test("the ways are tried in the order that this system measured", async () => {
    const world = desktop([chat({ ways: { direct: "no", own: "no" } })]);
    world.helper.status = { ways: ["own", "direct", "front"] };
    await wake(team(world));
    assert.deepEqual(world.steps("type").map((j) => j.ways[0]), ["own", "direct", "front"]);
  });

  test("the user in that window, a locked screen or a closed window end it at once", async () => {
    for (const reason of ["user_active", "screen_locked", "window_closed"]) {
      const world = desktop([chat()], { answer: (job) => (job.mode === "step" ? { ok: false, reason, detail: reason } : null) });
      const r = await wake(team(world));
      assert.deepEqual([r.reason, r.windowOpen, world.steps().length], [reason, true, 1], reason);
    }
    // The line is in already when the user comes: nobody presses Send under their hands.
    const world = desktop([chat()], { answer: (job) => (job.do === "type" && job.text ? ((world.windows[0].controls[0].value = LINE), { ok: false, reason: "user_active", detail: "the user is there" }) : null) });
    const r = await wake(team(world));
    assert.deepEqual([r.reason, world.steps("click").length, world.sent, world.windows[0].controls[0].value], ["user_active", 0, [], ""]);
  });

  test("a control that changed is looked for again, once", async () => {
    let steps = 0;
    const world = desktop([chat()], { answer: (job) => (job.mode === "step" && steps++ === 0 ? { ok: false, reason: "changed", detail: "moved" } : null) });
    const r = await wake(team(world));
    assert.deepEqual([r.ok, world.steps("type").length, world.sent.length], [true, 2, 1]);
  });

  test("the hands don't see it go out, but it stands in the chat: never the same line twice", async () => {
    // Measured on 30 December: OpenCode got its first line twice this way.
    const world = desktop([chat({ ways: { direct: "blind", own: "blind", front: "blind" } })]);
    for (const times of [1, 2]) {
      const r = await wake(team(world));
      assert.deepEqual([r.ok, r.sent, r.way, world.sent.length, world.steps("type").length], [true, true, "direct", times, times]);
    }
    // An older one in the chat proves nothing about this one.
    world.windows[0].ways = { direct: "no", own: "no", front: "no" };
    const r = await wake(team(world));
    assert.deepEqual([r.ok, r.sent, r.reason, world.sent.length], [false, false, "no_way", 2]);
  });

  test("a box that shows its text twice is not the chat: what stands there was never sent", async () => {
    // Measured on 31 December: DeepSeek's box has a row inside it with the same text. The wake said "sent", and the line still stood there.
    const twice = (way) => {
      const world = desktop([chat({ ways: { direct: way, own: way, front: way } })]);
      const [box] = world.windows[0].controls;
      world.windows[0].controls.push(Object.defineProperty(control("text", "", { place: [54, 606, 600, 28] }), "name", { enumerable: true, get: () => box.value }));
      return world;
    };
    const deaf = twice("deaf");
    let r = await wake(team(deaf));
    assert.deepEqual([r.ok, r.sent, r.reason, deaf.sent, deaf.windows[0].controls[0].value], [false, false, "not_sent", [], ""], "nothing sent it, so it says so and leaves nothing behind");
    // In the chat above the box it counts, as before.
    const blind = twice("blind");
    r = await wake(team(blind));
    assert.deepEqual([r.ok, r.sent, blind.sent], [true, true, [LINE]]);
  });

  test("a box whose text can't be read is not an empty one", async () => {
    // On 31 December the hands read every field as empty. A line was written on top of itself three times, and called sent.
    const unread = desktop([chat({}, null)]);
    let r = await wake(team(unread));
    assert.deepEqual([r.ok, r.sent, r.reason, unread.steps("type").length], [false, false, "failed", 0]);
    assert.match(r.detail, /can't read what stands in its chat box, so nothing was typed/);

    // It could be read before, and not any more after the Enter. That is no proof that the line has left it, and no reason to write again.
    const world = desktop([chat({ ways: { direct: "deaf", own: "deaf", front: "deaf" } })], {
      answer: (job, jobs) => (job.mode === "look" && jobs.some((j) => j.do === "type") ? { ok: true, window: world.windows[0], more: 0, picture: null, controls: world.windows[0].controls.map((c) => (c.role === "field" ? { ...c, value: null } : c)) } : null),
    });
    r = await wake(team(world));
    assert.deepEqual([r.ok, r.sent, r.reason, world.steps("type").length], [false, false, "failed", 1]);
    assert.match(r.detail, /nobody knows whether the line was sent/);
  });

  test("a yes without a measured result is no yes, and the line never goes out twice", async () => {
    const world = desktop([chat()], { answer: (job) => (job.mode === "step" ? { ok: true, way: "direct", flew: true } : null) });
    let r = await wake(team(world));
    assert.deepEqual([r.ok, r.sent, r.reason, world.steps().length], [false, false, "failed", 1]);
    // It seems to stand there. It may be out already, so nobody presses Send, and nobody writes again.
    const [box] = world.windows[0].controls;
    const typed = desktop([chat()], { answer: (job) => (job.do === "type" ? ((typed.windows[0].controls[0].value = LINE), { ok: true, way: "direct", flew: true }) : null) });
    r = await wake(team(typed));
    assert.deepEqual([r.ok, r.reason, typed.steps().map((j) => j.do)], [false, "failed", ["type"]]);
    box.value = LINE;
    world.jobs.length = 0;
    r = await wake(team(world));
    assert.deepEqual([r.ok, r.reason, world.steps().map((j) => j.do)], [false, "failed", ["click"]]);
  });

  test("a covered window on a full PC gets its time", async () => {
    // Measured on 30 December: the letters came one after the other, and one press took 45 seconds.
    const shows = (values) => {
      const world = desktop([chat()], {
        answer: (job) => {
          if (job.do === "type" && job.text) return ((world.typed = true), { ok: false, reason: "no_way", detail: "not seen", letters: job.text.length });
          if (job.do === "click") world.pressed = true;
          if (job.mode === "look" && world.typed && values.length) world.windows[0].controls[0].value = values.shift();
          return world.pressed && job.do === "click" ? { ok: true, did: true, flew: true, way: "own" } : null;
        },
      });
      world.helper.patient = { seeMs: 15_000, sendMs: 3000 };
      return world;
    };
    const slow = shows([LINE.slice(0, 3), LINE.slice(0, 60), LINE, LINE, ""]);
    let r = await wake(team(slow));
    assert.deepEqual([r.ok, r.sent, r.way, slow.steps().map((j) => j.do)], [true, true, "direct", ["type", "click"]]);
    const [job] = slow.steps("type");
    assert.deepEqual([job.seeMs, job.timeoutMs], [15_000, 10_000 + 12_500 + 40 * LINE.length], "and the core doesn't end the hands before");

    const stuck = shows([LINE.slice(0, 9), LINE.slice(0, 9), LINE.slice(0, 9)]);
    stuck.helper.status = { ways: ["own"] };
    r = await wake(team(stuck));
    assert.deepEqual([r.ok, r.reason, stuck.steps().map((j) => [j.do, j.text])], [false, "no_way", [["type", LINE], ["type", ""]]], "no more letters come, so it is taken back");
  });

  test("no Enter was pressed: its Send button comes at once", async () => {
    const world = desktop([chat({ ways: { direct: "stays" }, says: { entered: false } })]);
    world.helper.patient = { enterMs: 20_000 };
    const r = await wake(team(world));
    // One look, then the button. Whoever waits for an Enter looks again and again.
    const after = world.jobs.slice(world.jobs.findIndex((j) => j.do === "type") + 1);
    assert.deepEqual([r.ok, world.sent, after.slice(0, 2).map((j) => j.do ?? j.mode)], [true, [LINE], ["look", "click"]]);
  });

  test("a line of an earlier try that still stands there is sent, not written again", async () => {
    let covered = true;
    const world = desktop([chat()], { answer: (job) => (covered && job.do === "type" ? { ok: false, reason: "no_way", detail: "not seen", letters: job.text.length } : null) });
    const ctx = team(world);
    const [box] = world.windows[0].controls;
    await wake(ctx, { text: "[TheDelegator] SW20-01 waits." });
    box.value = "[TheDelegator] SW20-01 waits.";
    covered = false;
    world.jobs.length = 0;
    const r = await wake(ctx, { text: "[TheDelegator] SW20-07 waits." });
    assert.deepEqual([r.ok, r.sent, world.sent, world.steps().map((j) => j.do)], [true, true, ["[TheDelegator] SW20-01 waits."], ["click"]]);
  });

  test("a reason that isn't in the agreement becomes failed", async () => {
    const world = desktop([chat()], { answer: (job) => (job.mode === "windows" ? { ok: false, reason: "toString", detail: "?" } : null) });
    const r = await wake(team(world));
    assert.deepEqual([r.reason, r.windowOpen], ["failed", null], "nobody could look, so nobody knows");
  });

  test("Stop ends it, and the next wake knows the line that was left", async () => {
    const world = desktop([chat({ ways: { direct: "deaf" } })], {
      answer: (job) => {
        if (job.mode !== "step" || job.do !== "type" || world.stopped) return null;
        world.stopped = true;
        const [now] = skywakeFlights(ctx).now;
        assert.deepEqual([now.label, now.program, now.agent], ["Delegator → OpenCode", "OpenCode", "opencode"]);
        assert.deepEqual(stopFlight(ctx, { flight: now.flight }), { stopped: 1 });
        world.windows[0].controls[0].value = LINE.slice(0, 3);
        return { ok: false, reason: "stopped", detail: "in the middle", letters: 3 };
      },
    });
    const ctx = team(world);
    let r = await wake(ctx);
    assert.deepEqual([r.reason, world.steps().length], ["stopped", 1], "after Stop nothing is touched any more");
    assert.deepEqual(stopFlight(ctx, { all: true }), { stopped: 0 });
    delete world.windows[0].ways;
    r = await wake(ctx, { text: "[TheDelegator] SW20-01 waits." });
    assert.deepEqual([r.ok, world.sent], [true, ["[TheDelegator] SW20-01 waits."]], "our own rest isn't a draft of the user");
  });

  test("on a first wake the beginning of our line is the user's own text", async () => {
    for (const mine of [5, 6, 9, 14, 20, LINE.length - 1].map((n) => LINE.slice(0, n))) {
      const world = desktop([chat()]);
      const [box] = world.windows[0].controls;
      box.value = mine;
      const r = await wake(team(world));
      assert.deepEqual([r.reason, box.value, world.steps()], ["draft_waiting", mine, []]);
    }
  });

  test("a line that a covered window shows only later is still ours, and the user's words beside it are not", async () => {
    // Measured on 30 December: the hands saw an empty box, and minutes later the line stood in it.
    let covered = true;
    const world = desktop([chat()], { answer: (job) => (covered && job.do === "type" && job.text ? { ok: false, reason: "no_way", detail: "Text not seen in field", letters: job.text.length } : null) });
    const ctx = team(world);
    const [box] = world.windows[0].controls;
    const first = "[TheDelegator] Wake up opencode: resume SW20-01. Call delegator_next with agent \"opencode\" and handle your next step.";
    const second = "[TheDelegator] Wake up opencode: resume SW20-07. Call delegator_next with agent \"opencode\" and handle your next step.";
    assert.equal((await wake(ctx, { text: first })).reason, "no_way");

    for (const mine of [`${first} and the logo`, `please ${first}`, "[TheDelegator] is asleep", "[The", "[TODO] fix it"]) {
      box.value = mine;
      const r = await wake(ctx, { text: second });
      assert.deepEqual([r.reason, box.value], ["draft_waiting", mine]);
    }
    for (const [late, ours] of [[`${first}${first}`, true], [`${first}\n${first.slice(0, 40)}`, true], [`${first}\n${first.slice(0, 9)}`, false], [first.slice(0, 9), false]]) {
      box.value = "";
      covered = true;
      await wake(ctx, { text: first });
      box.value = late;
      covered = false;
      world.sent.length = 0;
      const r = await wake(ctx, { text: second });
      // The box was seen empty after the try. A short beginning that stands there later could be anybody's.
      assert.deepEqual([r.reason, world.sent, box.value], ours ? [null, [second], ""] : ["draft_waiting", [], late], late);
    }
    // Once it is sent, nothing is left to be remembered: only a whole line is still ours.
    box.value = "";
    assert.equal((await wake(ctx, { text: first })).sent, true);
    box.value = first.slice(0, 40);
    assert.deepEqual([(await wake(ctx, { text: second })).reason, box.value], ["draft_waiting", first.slice(0, 40)]);
  });

  test("a whole line of the hub is ours whenever it was written: an IDE that can't send puts it back", async () => {
    // Measured on 31 December: Antigravity had used up its quota, and a line that was sent long ago stood in its box again. It counted as a draft, so nobody could wake it any more.
    const form = readFileSync("lib/supervisor.mjs", "utf8").match(/const dutyText = `([^`]+)`/)[1];
    const hub = (duty, who = "opencode") => buildSafeWakeText(who, form.replaceAll("${who}", who).replace("${dutyLabel}", duty));
    const next = hub("SW20-07");
    for (const line of [hub("answer Claude Code"), hub("SW20-01 (review SW20-01 by ZCode)"), hub("do what the user said: “fix [this] first. Then the logo”"), LINE]) {
      const world = desktop([chat({}, line)]);
      const r = await wake(team(world), { text: next });
      assert.deepEqual([r.ok, r.sent, world.sent, world.steps().map((j) => j.do)], [true, true, [line], ["click"]], "any of them wakes it, so it is only sent");
    }
    // Two of them at once, or no Send button: the new line takes their place.
    const old = hub("answer Claude Code");
    for (const world of [desktop([chat({}, hub("SW20-01") + old)]), desktop([windowWith("OpenCode", "OpenCode", [control("field", "Ask anything...", { value: old })])])]) {
      const r = await wake(team(world), { text: next });
      assert.deepEqual([r.sent, world.sent, world.steps("type")[0].text], [true, [next], next]);
    }
    // The user's words beside it, a piece of it, or a line for somebody else: a draft.
    for (const mine of [`${old} and the logo`, `please ${old}`, `${old} and ${old}`, `${old.slice(0, 70)} the logo first ${old}`, old.slice(0, -5), old.slice(5), hub("answer Claude Code", "vsc"), old.replace("agent \"opencode\"", "agent \"vsc\"")]) {
      const world = desktop([chat({}, mine)]);
      const r = await wake(team(world), { text: next });
      assert.deepEqual([r.reason, world.windows[0].controls[0].value, world.steps()], ["draft_waiting", mine, []]);
    }
    // However long the task in it is, as long as the hub writes such a line: a short name leaves more room.
    const whole = (duty, who) => form.replaceAll("${who}", who).replace("${dutyLabel}", duty);
    for (const who of ["vsc", "antigravity"]) {
      const room = 260 - whole("", who).length;
      assert.equal(hub("x".repeat(room), who), whole("x".repeat(room), who));
      for (const letters of [1, 150, 151, room, 400].filter((n) => n <= room || n === 400)) {
        const world = desktop([chat({}, hub("x".repeat(letters), who))]);
        const r = await wake(team(world), { agent: who, text: next.replaceAll("opencode", who) });
        assert.deepEqual([r.sent, world.steps().map((j) => j.do)], [true, ["click"]], `${who}, ${letters} letters`);
      }
      for (const mine of [whole("x".repeat(room + 1), who), whole("x".repeat(400), who).slice(0, 260)]) {
        const world = desktop([chat({}, mine)]);
        const r = await wake(team(world), { agent: who, text: next.replaceAll("opencode", who) });
        assert.deepEqual([r.reason, world.steps()], ["draft_waiting", []], "the hub never writes a longer one, and a cut one could be anything");
      }
    }
  });

  test("an older line of ours that shows up beside the new one is taken back with it", async () => {
    const world = desktop([windowWith("OpenCode", "OpenCode", [control("field", "Ask anything...")])], {
      answer: (job) => {
        if (job.do !== "type" || !job.text) return null;
        world.windows[0].controls[0].value += job.text;
        return { ok: false, reason: "no_way", detail: "not seen", letters: job.text.length };
      },
    });
    const ctx = team(world);
    world.helper.status = { ways: ["own"] };
    const [box] = world.windows[0].controls;
    await wake(ctx, { text: "[TheDelegator] SW20-01 waits." });
    box.value = "[TheDelegator] SW20-01 waits.";
    const r = await wake(ctx, { text: "[TheDelegator] SW20-07 waits." });
    assert.deepEqual([r.reason, box.value, world.sent, world.steps("type").at(-1).text], ["no_way", "", [], ""]);
  });

  test("one wake for each IDE at a time, and one flight for each window", async () => {
    let go;
    const held = new Promise((r) => (go = r));
    const world = desktop([chat()], { answer: async (job) => (job.mode === "step" ? void (await held) : null) });
    const ctx = team(world);
    const first = wake(ctx);
    while (!skywakeFlights(ctx).now.length) await new Promise((r) => setTimeout(r, 5));
    const second = await wake(ctx);
    assert.deepEqual([second.reason, second.windowOpen, REASONS.busy.counts], ["busy", true, false]);
    go();
    assert.equal((await first).ok, true);
    assert.deepEqual(world.sent, [LINE]);
  });

  test("look touches nothing, demo only flies", async () => {
    const world = desktop([chat()]);
    let r = await wake(team(world), { mode: "look" });
    assert.deepEqual([r.ok, r.sent, r.flew, r.windowOpen, world.steps().length], [true, false, false, true, 0]);
    r = await wake(team(world), { mode: "demo" });
    assert.deepEqual([r.ok, r.sent, r.flew, world.steps().map((j) => j.do), world.sent], [true, false, true, ["fly"], []]);
    assert.match(r.detail, /flew to its chat box/);
    r = await wake(team(desktop([windowWith("OpenCode", "OpenCode", [])])), { mode: "demo" });
    assert.match(r.detail, /chat box wasn't found/, "it says only what it saw");

    const small = desktop([chat({ minimised: true })]);
    r = await wake(team(small), { mode: "look" });
    assert.deepEqual([r.ok, r.windowOpen, small.jobs.map((j) => j.mode)], [true, true, ["windows"]], "a look would open it");
  });

  test("another project's editor is never written to", async () => {
    const world = desktop([windowWith("Code", "shop - Visual Studio Code", [control("field", "Ask Grok.")])]);
    const r = await skywakeFly(team(world), { agent: "vsc", ide: "vscode" });
    assert.deepEqual([r.reason, r.windowOpen, world.jobs.filter((j) => !["windows", "open"].includes(j.mode))], ["window_closed", false, []]);
  });

  test("an IDE nobody knows is an answer, not an error", async () => {
    const world = desktop([chat()]);
    const r = await skywakeFly(team(world), { agent: "ada" });
    assert.deepEqual([r.ok, r.reason, r.windowOpen, world.jobs.length], [false, "failed", null, 0]);
  });

  test("the flight of a program that is gone holds nobody up", async () => {
    const world = desktop([chat()]);
    const ctx = team(world);
    const dir = join(ctx.repoRoot, ".delegator", "supervision", "skywake");
    mkdirSync(join(dir, "flights"), { recursive: true });
    mkdirSync(join(dir, "windows"), { recursive: true });
    const old = { flight: "dead", key: "wake-opencode", agent: "opencode", window: world.windows[0].window, pid: 2 ** 22 - 3, pc: hostname(), seenAt: new Date().toISOString() };
    writeFileSync(join(dir, "flights", "wake-opencode.json"), JSON.stringify(old));
    writeFileSync(join(dir, "windows", `${fileKey(world.windows[0].window)}.json`), JSON.stringify({ flight: "dead" }));
    assert.deepEqual(skywakeFlights(ctx).now, []);
    assert.equal((await wake(ctx)).ok, true);
    for (const sub of ["flights", "windows"]) assert.deepEqual(readdirSync(join(dir, sub)), [], sub);
    assert.equal(existsSync(join(dir, "record")), false, "a wake has its own receipt");
  });
});

describe("an IDE that isn't at hand", { concurrency: true }, () => {
  const wake = (ctx, more = {}) => skywakeFly(ctx, { agent: "opencode", ide: "opencode", ...more });
  /** A desktop where a program opens its window when it is started. `windows` stays the list that the hands see. */
  const opening = (win, windows = []) => {
    const world = desktop(windows, { answer: (job) => (job.mode === "open" ? (win && windows.push(win), { ok: Boolean(win), reason: win ? null : "window_closed", detail: "", started: true, frontStayed: true }) : null) });
    return world;
  };
  const opens = (world) => world.jobs.filter((j) => j.mode === "open");

  test("a closed IDE is opened once, and then it gets its line", async () => {
    const world = opening(chat());
    const ctx = team(world);
    for (const mode of ["look", "demo"]) {
      const r = await wake(ctx, { mode });
      assert.deepEqual([r.reason, r.windowOpen, opens(world).length], ["window_closed", false, 0], `${mode} opens nothing`);
    }
    let r = await wake(ctx);
    assert.deepEqual([r.ok, r.sent, r.windowOpen, world.sent], [true, true, true, [LINE]]);
    const [{ program, args, target, waitMs }] = opens(world);
    assert.deepEqual([typeof program, args, target, waitMs, world.limits.open], ["string", [], null, 40_000, 45_000]);
    // The user closed it again. Nobody starts it a second time within 15 minutes.
    world.windows.length = 0;
    r = await wake(ctx);
    assert.deepEqual([r.reason, r.windowOpen, opens(world).length], ["window_closed", null, 1], "null: its window may still come, so nobody starts a hidden copy beside it");
    assert.match(r.detail, /^It was started at \d\d:\d\d/);
  });

  test("only a window that was given its time and didn't come counts as closed", async () => {
    // 40 seconds without a window: now its own connection may be used, if the user allowed that.
    let world = opening(null);
    let r = await wake(team(world));
    assert.deepEqual([r.reason, r.windowOpen, opens(world).length], ["window_closed", false, 1]);
    // Stop, before it opens or while it does: nothing else is started either.
    for (const when of ["before", "during"]) {
      const stop = new AbortController();
      world = desktop([], { answer: (job) => (job.mode === "open" ? (stop.abort(), { ok: true, reason: null, detail: "", started: true, frontStayed: true }) : null) });
      if (when === "before") stop.abort();
      r = await wake(team(world), { signal: stop.signal });
      assert.deepEqual([r.ok, r.reason, r.windowOpen, opens(world).length], [false, "stopped", null, when === "before" ? 0 : 1], when);
    }
  });

  test("an editor is opened with this project's folder", async () => {
    const windows = [windowWith("Code", "notes - shop - Visual Studio Code", [control("field", "Ask Grok...")])];
    const world = desktop(windows, { answer: (job) => (job.mode === "open" ? (windows.push(windowWith("Code", `${basename(ctx.repoRoot)} - Visual Studio Code`, [control("field", "Ask Grok..."), control("button", "Send", { place: [745, 605, 30, 30] })])), { ok: true, started: true, frontStayed: true }) : null) });
    const ctx = team(world);
    const r = await skywakeFly(ctx, { agent: "vsc", ide: "vscode" });
    assert.deepEqual([r.ok, opens(world)[0].target, world.steps("type").map((j) => j.window)], [true, ctx.repoRoot, [windows[1].window]]);
    assert.equal(windows[0].controls[0].value, "", "the other project's window stays as it is");
  });

  test("a window that was just opened may show its chat late", async () => {
    let looks = 0;
    const late = chat();
    const [box, button] = late.controls.splice(0);
    const world = opening(late);
    const ask = world.helper.ask;
    world.helper.ask = (job, more) => {
      if (job.mode === "look" && ++looks === 7) late.controls.push(box, button);
      return ask(job, more);
    };
    assert.deepEqual([(await wake(team(world))).ok, world.sent], [true, [LINE]]);
    // One that was open before gets no such time.
    looks = 0;
    const [there] = [chat()].map((w) => ((w.controls = []), w));
    const r = await wake(team(desktop([there])));
    assert.deepEqual([r.reason, r.sent], ["no_chat_box", false]);
  });

  /** ZCode with another project's chat, and this project with its newest chat in the list at the side. */
  const zcodeWith = (ctx, { value = "", button = "Send" } = {}) => {
    const project = basename(ctx.repoRoot);
    const head = control("button", "shop · main", { place: [285, 17, 28, 28] });
    const box = control("field", "Ask for follow-up changes", { value });
    const [mine, chatOf] = [control("button", project, { place: [16, 249, 150, 32] }), control("item", "Newest chat", { place: [16, 285, 248, 30] })];
    const open = () => ((head.name = `${project} · main`), (box.value = ""));
    chatOf.clicked = open;
    return windowWith("ZCode", "ZCode", [control("button", "shop", { place: [16, 421, 150, 32] }), mine, chatOf, head, box, control("button", button, { place: [745, 605, 30, 30] })]);
  };
  const flyZcode = (ctx, more = {}) => skywakeFly(ctx, { agent: "zcode", ide: "zcode", ...more });
  const LINE_Z = buildSafeWakeText("zcode");

  test("another project's chat is open: this project's is opened first, and only then the line goes in", async () => {
    const world = desktop([]);
    const ctx = team(world);
    world.windows.push(zcodeWith(ctx));
    const r = await flyZcode(ctx);
    assert.deepEqual([r.ok, r.sent, world.sent], [true, true, [LINE_Z]]);
    const did = world.jobs.filter((j) => j.mode === "step").map((j) => `${j.do} ${j.control.name}`);
    assert.equal(did.at(-1), "type Ask for follow-up changes");
    assert.ok(did.includes("click Newest chat"), did.join(", "));
    assert.ok(world.steps("click").every((j) => !j.ways.includes("front")), "no press takes the front");
  });

  test("half-written text in the other chat, or work that goes on there: nothing is pressed", async () => {
    for (const [more, reason, words] of [
      [{ value: "please fix the log" }, "draft_waiting", /half-written text in the chat that is open, and that one isn't/],
      [{ button: "Stop" }, "busy", /^It works in another chat right now: its button says “Stop”\.$/],
    ]) {
      const world = desktop([]);
      const ctx = team(world);
      world.windows.push(zcodeWith(ctx, more));
      const r = await flyZcode(ctx);
      assert.deepEqual([r.ok, r.reason, world.steps().length], [false, reason, 0]);
      assert.match(r.detail, words);
    }
    // A box that can't be read may hold such a text too.
    const world = desktop([]);
    const ctx = team(world);
    world.windows.push(zcodeWith(ctx, { value: null }));
    const r = await flyZcode(ctx);
    assert.deepEqual([r.reason, world.steps().length], ["failed", 0]);
  });

  test("the user comes into that window while its chat is looked for: it ends there, with that reason", async () => {
    const world = desktop([], { answer: (job) => (job.do === "click" ? { ok: false, reason: "user_active", detail: "The user is in this window." } : null) });
    const ctx = team(world);
    world.windows.push(zcodeWith(ctx));
    const r = await flyZcode(ctx);
    assert.deepEqual([r.reason, world.steps("click").length, world.steps("type").length], ["user_active", 1, 0]);
  });

  /** The window that Codex shares with the user's own chats. Its document is named like the chat that is open. */
  const codexWith = (open, { value = "" } = {}) => {
    const doc = control("document", open, { place: [0, 0, 1359, 858] });
    const rows = ["My holiday in May", "Repair the shop log"].map((name, i) => control("button", name, { place: [16, 200 + 30 * i, 260, 28], clicked: () => (doc.name = name) }));
    return windowWith("ChatGPT", "ChatGPT", [doc, ...rows, control("field", "Work with Codex", { value, place: [323, 758, 713, 40] })]);
  };
  const flyCodex = (world, chats) => {
    world.helper.chats = chats.map(evenName);
    return skywakeFly((world.ctx = team(world)), { agent: "codex", ide: "codex" });
  };

  test("Codex: its line goes only into a chat that Codex's own records give to this project", async () => {
    const line = buildSafeWakeText("codex");
    let world = desktop([codexWith("Repair the shop log")]);
    assert.deepEqual([(await flyCodex(world, ["Repair the shop log"])).ok, world.sent, world.steps("click").length], [true, [line], 0]);
    // One of the user's own chats is open: this project's is opened first, by one press.
    world = desktop([codexWith("My holiday in May")]);
    assert.deepEqual([(await flyCodex(world, ["Repair the shop log"])).ok, world.sent, world.steps("click").map((j) => j.control.name)], [true, [line], ["Repair the shop log"]]);
    // Nothing is known about this project, or its chat isn't in the list: nothing is pressed, nothing is typed.
    for (const chats of [[], ["Another log of the shop"]]) {
      world = desktop([codexWith("My holiday in May")]);
      const r = await flyCodex(world, chats);
      assert.deepEqual([r.ok, r.reason, world.steps().length, world.sent], [false, "no_chat_box", 0, []]);
      assert.doesNotMatch(r.detail, /holiday|log/, "no title of a chat leaves the window");
    }
    // Half-written text in the user's own chat.
    world = desktop([codexWith("My holiday in May", { value: "pack the" })]);
    const r = await flyCodex(world, ["Repair the shop log"]);
    assert.deepEqual([r.reason, world.steps().length], ["draft_waiting", 0]);
  });

  test("before every write it looks again whose chat is open, and whose words stand in the box", async () => {
    const mine = "Repair the shop log", private_ = "My holiday in May", words = "pack the tent";
    /** `meanwhile` is what the user does while the first try goes wrong with `reason`. */
    const during = async (reason, meanwhile, ways = ["own", "direct", "front"]) => {
      const win = codexWith(mine);
      let tries = 0;
      const world = desktop([win], { answer: (job) => (job.do === "type" && job.text && tries++ === 0 ? (meanwhile(win.controls[0], win.controls.at(-1)), { ok: false, did: false, frontStayed: true, reason, detail: reason }) : null) });
      world.helper.status = { ways };
      const r = await flyCodex(world, [mine]);
      return { r, world, box: win.controls.at(-1), typed: world.steps("type").filter((j) => j.text).length };
    };
    for (const reason of ["changed", "no_way", "not_in_front"]) {
      // They went to one of their own chats. It has a box with the same name.
      let { r, world, typed } = await during(reason, (doc) => (doc.name = private_));
      assert.deepEqual([r.ok, r.reason, r.sent, r.windowOpen, typed, world.sent], [false, "no_chat_box", false, true, 1, []], `${reason}: nothing goes into the user's own chat`);
      assert.doesNotMatch(r.detail, /holiday|log/, "no title of a chat leaves the window");
      // They began to write in this one. What they wrote is never cleared.
      let box;
      ({ r, world, typed, box } = await during(reason, (doc, field) => (field.value = words)));
      assert.deepEqual([r.ok, r.reason, typed, box.value, world.sent], [false, "draft_waiting", 1, words, []], `${reason}: the user's words stay`);
      // Their words stand behind the beginning of our line.
      ({ r, world, typed, box } = await during(reason, (doc, field) => (field.value = `${buildSafeWakeText("codex").slice(0, 40)} ${words}`)));
      assert.deepEqual([r.reason, typed, box.value.endsWith(words), world.sent], ["draft_waiting", 1, true, []], `${reason}: also behind our own`);
      // Nothing of that kind happened: the next try goes in, as before.
      ({ r, world, typed } = await during(reason, () => {}));
      assert.deepEqual([r.ok, r.sent, typed, world.sent.length], [true, true, 2, 1], reason);
    }
    // In another chat nothing is ours, also not a letter that our line begins with. So nothing is taken back there either.
    for (const [reason, says] of [["changed", "no_chat_box"], ["no_way", "no_chat_box"], ["not_in_front", "no_chat_box"], ["user_active", "user_active"], ["window_closed", "window_closed"]]) {
      for (const begun of ["[", buildSafeWakeText("codex").slice(0, 40), buildSafeWakeText("codex")]) {
        const { r, world, typed, box } = await during(reason, (doc, field) => ((doc.name = private_), (field.value = begun)));
        assert.deepEqual([r.reason, typed, box.value, world.steps("type").length, world.steps("click").length], [says, 1, begun, 1, 0], `${reason}: “${begun}” stays`);
        assert.equal(stillOurs(world.ctx, "codex"), 0, `${reason}: and nobody remembers it as ours`);
      }
    }
  });

  /** The first try ends with what the hands say, and `stands` is in the box then. While `here`, the user is there and the hands take nothing back either. */
  const tried = async (stands, says, ways = [says.way ?? "own"]) => {
    const win = codexWith("Repair the shop log");
    const [doc] = win.controls, box = win.controls.at(-1);
    let here = true, tries = 0;
    const world = desktop([win], { answer: (job) => (here && job.do === "type" ? (tries++ === 0 && (box.value = stands), { ok: false, did: false, frontStayed: true, detail: "It didn't work.", ...says }) : null) });
    world.helper.status = { ways };
    const first = await flyCodex(world, ["Repair the shop log"]);
    return { world, doc, box, first, lines: world.steps("type").filter((j) => j.text).length, next: () => ((here = false), skywakeFly(world.ctx, { agent: "codex", ide: "codex" })) };
  };

  test("a beginning of our line is ours only as far as the hands say that it went out, now and at the next wake", async () => {
    const line = buildSafeWakeText("codex");
    // They were refused before the first letter, whatever way they name and whether the front came or not. Hands that say no number prove nothing either.
    const before = [
      { reason: "no_way", way: null },
      { reason: "changed", way: null },
      { reason: "not_in_front", way: "front" },
      { reason: "user_active" },
      { reason: "user_active", way: "own" },
      { reason: "user_active", way: "direct" },
      { reason: "user_active", way: "front" },
      { reason: "user_active", way: "front", gaveBack: true, entered: false }, // they took over the front
      { reason: "stopped", way: "own" },
      { reason: "failed", way: "own" },
    ];
    for (const says of before.flatMap((b) => [b, { ...b, letters: 0 }])) {
      for (const theirs of ["[", "[TheD", line.slice(0, 40), line.slice(0, -1)]) {
        const about = `${JSON.stringify(says)}: “${theirs}”`;
        for (const ways of [undefined, ["own", "direct", "front"]]) {
          const { world, box, lines, next } = await tried(theirs, says, ways);
          assert.deepEqual([box.value, lines, world.steps("type").length, stillOurs(world.ctx, "codex")], [theirs, 1, 1, 0], `${about}: it stays, and nobody types a second time`);
          const r = await next();
          assert.deepEqual([r.reason, box.value, world.sent], ["draft_waiting", theirs, []], `${about}: at the next wake too`);
        }
      }
    }
    // They were cut off in the middle. On Windows fewer letters can stand there than went out.
    for (const says of [{ reason: "user_active", way: "own" }, { reason: "user_active", way: "front", gaveBack: true }, { reason: "stopped", way: "own" }]) {
      for (const [stands, letters, ours] of [["[", 1, true], ["[Th", 3, true], ["[TheD", 5, true], [line.slice(0, 40), 40, true], [line.slice(0, 38), 40, true], [line.slice(0, 41), 40, true], ["[TheDel", 6, false], ["[Th", 40, false], ["[TheD", 4, false], [`${line.slice(0, 40)} and the logo`, 40, false]]) {
        const about = `${JSON.stringify(says)}: “${stands}” after ${letters} letters`;
        const { world, box, first, lines, next } = await tried(stands, { ...says, letters });
        assert.deepEqual([first.reason, box.value, lines], [says.reason, stands, 1], about);
        const r = await next();
        assert.deepEqual([r.reason ?? "sent", box.value, world.sent], ours ? ["sent", "", [line]] : ["draft_waiting", stands, []], `${about}: at the next wake`);
      }
    }
  });

  test("once its box was seen without our letters, what begins like our line is the user's", async () => {
    const line = buildSafeWakeText("codex");
    for (const [rest, theirs] of [["[", "["], [line.slice(0, 40), "[TheD"]]) {
      const cut = { reason: "user_active", way: "own", letters: rest.length };
      const stays = async ({ world, box, next }, about) => {
        box.value = theirs;
        const r = await next();
        assert.deepEqual([r.reason, box.value, world.sent, stillOurs(world.ctx, "codex")], ["draft_waiting", theirs, [], 0], `${about}: “${theirs}” stays`);
      };
      // Right after the try its box was empty already.
      await stays(await tried("", cut), "seen empty right away");
      // Our rest stood there, and at a later wake it was gone.
      const gone = await tried(rest, cut);
      assert.equal(stillOurs(gone.world.ctx, "codex"), rest.length);
      gone.box.value = "";
      gone.world.windows[0].controls.push(control("button", "Stop", { place: [1000, 763, 30, 30] }));
      assert.equal((await gone.next()).reason, "busy", "it was at work then, so nothing was typed");
      gone.world.windows[0].controls.pop();
      await stays(gone, "seen empty at a later wake");
      // They wrote something of their own in its place, or behind it.
      for (const own of ["my own words", `${rest} and my own words`]) {
        const other = await tried(rest, cut);
        other.box.value = own;
        assert.deepEqual([(await other.next()).reason, other.box.value], ["draft_waiting", own]);
        await stays(other, own);
      }
      // As long as it stands there alone, it is ours, however often somebody looks. A look that can't read the box proves nothing.
      const kept = await tried(rest, cut);
      kept.world.windows[0].controls.push(control("button", "Stop", { place: [1000, 763, 30, 30] }));
      for (const _ of [1, 2]) assert.equal((await kept.next()).reason, "busy");
      kept.world.windows[0].controls.pop();
      kept.box.value = null;
      assert.deepEqual([(await kept.next()).reason, kept.world.sent], ["failed", []]);
      kept.box.value = rest;
      assert.deepEqual([(await kept.next()).sent, kept.world.sent], [true, [line]]);
    }
    // Letters only become more by themselves. Less than before: the user may have begun like we do, but nobody writes that much of our line.
    // On 1 January a helper that emptied Codex's box took only six letters away, and the rest kept it asleep for an hour.
    for (const [less, ours] of [["[TheD", false], [line.slice(0, 15), false], [line.slice(0, 16), true], [line.slice(0, 35), true], [`${line.slice(0, 35)} x`, false]]) {
      const shorter = await tried(line.slice(0, 40), { reason: "user_active", way: "own", letters: 60 });
      shorter.box.value = less;
      assert.deepEqual([(await shorter.next()).reason ?? "sent", shorter.box.value, shorter.world.sent], ours ? ["sent", "", [line]] : ["draft_waiting", less, []], less);
    }
    const more = await tried(line.slice(0, 40), { reason: "user_active", way: "own", letters: 60 });
    more.box.value = line.slice(0, 60);
    assert.deepEqual([(await more.next()).sent, more.world.sent], [true, [line]], "the last letters came late");
    // A whole line is ours all the same: a covered window may show it only now.
    const late = await tried("", { reason: "stopped", way: "own", letters: line.length });
    late.box.value = line;
    assert.deepEqual([(await late.next()).sent, late.world.sent], [true, [line]]);
  });

  test("letters that went into this project's chat prove nothing in another one", async () => {
    const line = buildSafeWakeText("codex");
    // What the user wrote there may look like our rest here, or be the very same.
    for (const [rest, theirs] of [[line.slice(0, 40), "[TheD"], ["[", "["], [line.slice(0, 40), line.slice(0, 40)]]) {
      const { world, doc, box, next } = await tried(rest, { reason: "user_active", way: "own", letters: rest.length });
      doc.name = "My holiday in May";
      box.value = theirs;
      const r = await next();
      assert.deepEqual([r.reason, box.value, world.steps("click").length, stillOurs(world.ctx, "codex")], ["draft_waiting", theirs, 0, rest.length], "nothing is pressed there either, and nothing was learned about our own box");
      doc.name = "Repair the shop log";
      box.value = rest;
      assert.deepEqual([(await next()).sent, box.value, world.sent], [true, "", [line]], "back in our chat our rest is still ours");
    }
  });

  test("its line went in, and then the user opened another chat: nobody says that it was sent", async () => {
    const win = codexWith("Repair the shop log");
    const [doc] = win.controls;
    const world = desktop([win], { answer: (job) => (job.do === "type" && job.enter ? ((doc.name = "My holiday in May"), { ok: true, did: true, entered: true, left: false, way: job.ways[0], frontStayed: true }) : null) });
    const r = await flyCodex(world, ["Repair the shop log"]);
    assert.deepEqual([r.ok, r.sent, r.reason, world.steps("type").filter((j) => j.text).length, world.steps("click").length], [false, false, "no_chat_box", 1, 0], "the empty box of another chat proves nothing");
  });

  test("a chat that names no project any more once its line went out: the line in it is the proof", async () => {
    // Claude names the folder at the box of a new chat. When the first line is out, another page comes.
    const line = buildSafeWakeText("claude");
    const win = windowWith("claude", "Claude", [control("field", "Prompt"), control("button", "Folder: thedelegator"), control("button", "Send", { place: [745, 605, 30, 30] })]);
    const world = desktop([win], {
      answer: (job) => {
        if (job.do !== "type" || !job.enter) return null;
        win.controls = [control("field", "Reply to Claude"), control("text", line, { place: [40, 300, 700, 40] })];
        return { ok: true, did: true, entered: true, left: false, way: job.ways[0], frontStayed: true };
      },
    });
    const ctx = team(world);
    ctx.repoRoot = join(ctx.repoRoot, "thedelegator");
    mkdirSync(ctx.repoRoot, { recursive: true });
    const r = await skywakeFly(ctx, { agent: "claude", ide: "claude_code" });
    assert.deepEqual([r.ok, r.sent, r.reason, world.steps("type").length], [true, true, null, 1], r.detail);
  });

  test("a window with more controls than one look holds: whose chat is open counts all the same", async () => {
    const many = (win) => desktop([win], { answer: (job) => (job.mode === "look" ? { ok: true, window: win, more: 7, picture: null, controls: win.controls.map((c) => ({ ...c })) } : null) });
    let world = many(codexWith("My holiday in May"));
    assert.deepEqual([(await flyCodex(world, [])).reason, world.steps().length], ["no_chat_box", 0]);
    world = many(windowWith("ZCode", "ZCode", [control("button", "shop", { place: [16, 421, 150, 32] }), control("button", "shop · main", { place: [285, 17, 28, 28] }), control("field", "Ask for follow-up changes"), control("button", "Send", { place: [745, 605, 30, 30] })]));
    assert.deepEqual([(await flyZcode(team(world))).reason, world.steps().length], ["no_chat_box", 0]);
  });

  test("what its window asks comes first, also while a Stop button stands there", async () => {
    const world = desktop([chat()]);
    const [, button] = world.windows[0].controls;
    world.windows[0].controls.push(
      control("group", "Allow this command?", { place: [60, 380, 600, 160] }),
      control("button", "Allow once", { place: [80, 480, 120, 30] }),
      control("button", "Deny", { place: [220, 480, 120, 30] }),
    );
    const ctx = team(world);
    for (const name of ["Send", "Stop"]) {
      button.name = name;
      for (const more of [{}, { evenBusy: true }, { mode: "look" }]) {
        const r = await wake(ctx, more);
        assert.deepEqual([r.ok, r.reason, r.sent], [false, "asks", false], `${name} ${JSON.stringify(more)}`);
        assert.equal(r.detail, "It asks “Allow this command?” with “Allow once”, “Deny”, so nothing was typed. Answer it in its window.");
      }
    }
    assert.deepEqual([world.steps().length, REASONS.asks.counts], [0, false], "nobody presses anything");
    // It stands there instead of the chat box.
    world.windows[0].controls.splice(0, 2);
    assert.equal((await wake(ctx)).reason, "asks");
  });

  test("an IDE that has reached its limit gets no line until it can go on", async () => {
    const world = desktop([chat()]);
    const notice = control("text", "resets in 3 days and 22 hours", { place: [60, 570, 300, 20] });
    world.windows[0].controls.push(notice);
    const ctx = team(world);
    let r = await wake(ctx);
    assert.deepEqual([r.ok, r.reason, r.sent, world.steps().length, REASONS.out.counts], [false, "out", false, 0, false]);
    assert.equal(r.detail, "OpenCode has reached its limit: “resets in 3 days and 22 hours”.");
    assert.ok(Math.abs(Date.parse(r.until) - Date.now() - 94 * 3_600_000) < 60_000, r.until);
    notice.name = "No balance available";
    for (const more of [{}, { mode: "look" }]) {
      r = await wake(ctx, more);
      assert.deepEqual([r.reason, r.until, world.steps().length], ["out", null, 0], "its window names no day");
    }
    // The team writes about limits all day. In the chat these words mean nothing.
    notice.place = [60, 200, 300, 20];
    r = await wake(ctx);
    assert.deepEqual([r.ok, "until" in r, world.sent], [true, false, [LINE]]);
  });

  test("an old notice of its limit doesn't leave an IDE asleep for good: after its day one line goes out", async () => {
    const hours = (n) => new Date(Date.now() + n * 3_600_000).toISOString();
    for (const [say, soon, late] of [
      ["No balance available", { at: hours(-5), until: null }, { at: hours(-5.9), until: null }],
      // A window that nobody draws goes on naming the same five days.
      ["resets in 5 days", { at: hours(-119), until: hours(1) }, { at: hours(-121), until: hours(-1) }],
    ]) {
      const world = desktop([chat()]);
      world.windows[0].controls.push(control("text", say, { place: [60, 570, 300, 20] }));
      const ctx = team(world);
      const file = lineFile(ctx, "opencode");
      const first = (await wake(ctx), JSON.parse(readFileSync(file, "utf8")).out);
      assert.ok(Date.now() - Date.parse(first.at) < 60_000 && first.detail.includes(say), JSON.stringify(first));
      const since = (out) => writeFileSync(file, JSON.stringify({ out: { ...first, ...out } }));
      since(soon);
      let r = await wake(ctx);
      assert.deepEqual([r.reason, r.until, world.steps().length], ["out", soon.until, 0], "the day of the first look counts");
      since(late);
      r = await wake(ctx);
      assert.deepEqual([r.ok, r.sent, world.sent], [true, true, [LINE]], r.detail);
      r = await wake(ctx);
      assert.deepEqual([r.reason, world.sent.length], ["out", 1], "it is still out, so it is left in peace again");
      // The notice was gone for a while: the next one counts from its own first look.
      since(late);
      const notice = world.windows[0].controls.pop();
      world.windows[0].controls[0].value = null;
      assert.equal((await wake(ctx)).reason, "failed");
      world.windows[0].controls[0].value = "";
      world.windows[0].controls.push(notice);
      assert.deepEqual([(await wake(ctx)).reason, world.sent.length], ["out", 1]);
    }
  });
});

describe("the wake line and the status", () => {
  test("one safe line, never a secret", () => {
    assert.match(LINE, /^\[TheDelegator\] .*"opencode"/);
    assert.equal(buildSafeWakeText("opencode", "Look at\n\tSW20-01 — now\u0007"), "Look at SW20-01 now");
    assert.equal(buildSafeWakeText("opencode", "x".repeat(900)).length, 260);
    // A long task gives way, never the end: it says what to do.
    const [start, end] = readFileSync("lib/supervisor.mjs", "utf8").match(/const dutyText = `([^`]+)`/)[1].replaceAll("${who}", "vsc").split("${dutyLabel}");
    const long = buildSafeWakeText("vsc", `${start}take back its change in ${"docs/a long name.md, ".repeat(30)}${end}`);
    assert.deepEqual([long.length, long.startsWith(`${start}take back its change in docs/`), long.endsWith(`..${end}`)], [260, true, true]);
    for (const none of [null, "", "  \n ", "日本", "key sk-abcdefghijklmnopqrstuvwx", `${"y".repeat(250)} sk-abcdefghijklmnopqrstuvwx`]) assert.equal(buildSafeWakeText("opencode", none), LINE);
    assert.equal(buildSafeWakeText('open"code; rm'), buildSafeWakeText("opencoderm"));
    assert.throws(() => buildSafeWakeText(" !! "));
  });

  test("every reason says what happened and what helps", () => {
    const page = ["window_closed", "screen_locked", "not_allowed", "user_active", "changed", "no_way", "not_in_front", "no_chat_box", "draft_waiting", "not_sent", "busy", "asks", "out", "denied", "forbidden", "stopped", "failed"];
    assert.deepEqual(Object.keys(REASONS).sort(), [...page].sort());
    for (const [id, r] of Object.entries(REASONS)) assert.ok(r.say && r.help && typeof r.counts === "boolean", id);
    assert.deepEqual(page.filter((id) => !REASONS[id].counts), ["screen_locked", "user_active", "draft_waiting", "busy", "asks", "out", "denied", "forbidden", "stopped"]);
  });

  /** What this system really says. It only reads, so the test may ask. */
  const asLive = (call) => {
    const before = process.env.SKYWAKE_LIVE;
    process.env.SKYWAKE_LIVE = "1";
    try {
      return call();
    } finally {
      if (before === undefined) delete process.env.SKYWAKE_LIVE;
      else process.env.SKYWAKE_LIVE = before;
    }
  };

  test("the status always has the same shape, on every system, and nobody has to wait for it", async () => {
    const engine = await import("../lib/skywake/engine.mjs?nobody-asked-before");
    const first = await asLive(() => engine.skywakeStatus({ wait: false }));
    assert.deepEqual([first.ready, first.missing[0].id], [false, "looking"]);
    const s = await engine.skywakeStatus();
    for (const status of [first, s]) assert.deepEqual(Object.keys(status).sort(), ["display", "missing", "pc", "ready", "system", "systemLabel", "version", "ways"]);
    assert.deepEqual([s.version, s.pc, typeof s.ready], ["2.0", hostname(), "boolean"]);
    assert.notEqual(s.missing[0]?.id, "test");
    if (!s.ready) assert.ok(s.missing.length > 0, "it says what is missing");
    assert.equal(await engine.skywakeStatus(), s, "asked again right away, it doesn't start a program again");
    assert.equal(await engine.skywakeStatus({ wait: false }), s);
  });

  test("a test never reaches a real window, whatever it calls", async () => {
    const ctx = { ...team(desktop([chat()])), helper: undefined };
    assert.equal(await openHands(ctx), null);
    for (const mode of ["look", "demo", "wake"]) {
      const r = await skywakeFly(ctx, { agent: "opencode", mode });
      assert.deepEqual([r.ok, r.reason, r.sent, r.windowOpen], [false, "not_allowed", false, null], "null, so nobody starts a hidden copy either");
      assert.match(r.detail, /stays on the ground/);
    }
    // The programs that a test starts don't carry the runner's mark.
    const env = childEnv();
    assert.equal(env.NODE_TEST_CONTEXT, undefined);
    const code = `const e = await import(${JSON.stringify(new URL("../lib/skywake/engine.mjs", import.meta.url).href)}); console.log((await e.skywakeStatus()).missing[0].id, await e.openHands({}));`;
    assert.equal(execFileSync(node, ["--input-type=module", "-e", code], { env, encoding: "utf8", windowsHide: true }).trim(), "test null");
  });
});
