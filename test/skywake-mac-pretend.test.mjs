// SW20-17 — the agreement (docs/skywake.md) tried against the real macOS helper in the pretend Mac.
// No Mac is needed: test/skywake-mac-pretend.mjs runs lib/skywake/mac/skywake.js unchanged in Node.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMac, el, runHelper, runScript, readHelper } from "./skywake-mac-pretend.mjs";

// SW20-18: with the repaired hands in .delegator/skywake-test/mac-ready (or SW20_MAC_HELPER set to a
// helper) every rule must pass; without them the rules that wait for SW20-03 are todo, so an archive
// of the commit stays green while the hands are not landed yet.
const macReadyHere = Boolean(process.env.SW20_MAC_HELPER
  ? existsSync(process.env.SW20_MAC_HELPER)
  : existsSync(new URL("../.delegator/skywake-test/mac-ready/skywake.js", import.meta.url)));
const waitFor = macReadyHere ? false : "SW20-03: waits for the Mac hands in .delegator/skywake-test/mac-ready";

const CODE = 4412;
const COVER = 4413;
const HUNG_TEXT = "This program doesn't respond. Close it and open it again.";
const SLOW_TEXT = "Reading this window took too long.";
const POINTER = {
  arrow: { points: [[0, 0], [23.4, 8], [11.8, 11.8], [8, 23.4]], tip: [0, 0] },
  fill: "#15803D", edge: "#FFFFFF", edgeWidth: 1.5, label: "Code → Edge",
  path: [[0, 0, 0], [1, 0, 0]], msMin: 400, msMax: 400, msPerPx: 0,
  tail: { dots: 4, spacingMs: 50, width: 12 },
  press: { ms: 110, scale: 0.86 }, ripple: { ms: 420, radius: 40 },
  rest: { ms: 400 }, fade: { ms: 300 },
};

function desk(options = {}) {
  const world = createMac(options.world ?? {});
  world.addApp({ name: "Cover", pid: COVER });
  const code = world.addApp({ name: "Code", pid: CODE, ...(options.code ?? {}) });
  const fieldSpec = { name: "Note", hint: "Type here", place: [40, 80, 320, 32], key: "note", ...(options.field ?? {}) };
  const kids = options.kids ?? [
    el("field", fieldSpec),
    el("button", { name: "Save", place: [380, 80, 90, 32], key: "save" }),
    el("check", { name: "Send copy", place: [40, 130, 220, 24], key: "copy" }),
    el("password", { name: "Password", place: [40, 170, 320, 32], text: "s3cret pw", key: "pw" }),
    el("static", { name: "Hello world", place: [40, 220, 300, 24] }),
  ];
  const win = world.window({ app: code, title: "Notes", at: [100, 80], size: [1200, 800], children: kids });
  const cover = world.window({ app: "Cover", title: "Cover", at: [200, 150], size: [800, 600], children: options.coverKids ?? [] });
  world.setFront(cover.pid);
  const w = `${win.number}.${win.pid}`;
  const controls = {
    field: { id: `${w}.0.field`, role: "field", name: "Note", place: [40, 80, 320, 32] },
    save: { id: `${w}.1.button`, role: "button", name: "Save", place: [380, 80, 90, 32] },
    check: { id: `${w}.2.check`, role: "check", name: "Send copy", place: [40, 130, 220, 24] },
    password: { id: `${w}.3.field`, role: "field", name: "Password", place: [40, 170, 320, 32] },
  };
  return { world, win, cover, code, id: `w:${win.number}:${win.pid}`, controls, kids };
}
function list(...items) {
  return items.map((item, index) => ({ v: 2, id: index + 1, ...item }));
}
function run(world, jobs, options) {
  const prepared = jobs.map((job, index) => (typeof job === "string" ? job : { v: 2, id: index + 1, ...job }));
  const res = runHelper(world, prepared, options);
  assert.equal(res.raw.length, jobs.length, `expected one answer per job; stderr: ${res.stderr}`);
  for (const answer of res.answers) {
    assert.ok(answer && answer.v === 2, "answer is not v2 JSON");
    assert.equal(typeof answer.ok, "boolean");
    assert.ok("reason" in answer && "detail" in answer);
  }
  assert.equal(res.ascii, true, "stdout must be plain ASCII");
  assert.equal(res.ended, true, "the helper must end when stdin closes");
  return res;
}
function layers(world) {
  const panel = [...world.state.panels].reverse().find((p) => !p.closed) ?? world.state.panels.at(-1);
  if (!panel) return { panel: null, arrow: null, tails: [], ripple: null };
  const arrow = panel.layers.find((l) => l.contents && l.contents.t === "NSImage") ?? null;
  const tails = panel.layers.filter((l) => l.backgroundColor && !l.contents && l.borderWidth === 0);
  const ripple = panel.layers.find((l) => l.borderWidth > 0) ?? null;
  return { panel, arrow, tails, ripple };
}
function arrowWidth(layer) {
  if (!layer) return 0;
  const base = layer.bounds?.size?.width ?? layer.frame?.size?.width ?? 0;
  return base * (layer.affineTransform?.a ?? 1);
}

// ---------------------------------------------------------------------------
// 1. The frame: the helper runs whole, one ASCII line per job, ends on EOF.
// ---------------------------------------------------------------------------
test("the whole helper runs in Node: one line per job, in order, ASCII, ends on EOF", { todo: waitFor }, () => {
  const { world, win, cover, id } = desk();
  const res = run(world, [
    { mode: "windows" },
    { mode: "look", window: id, most: 50, hidden: true },
    { mode: "step", window: id, do: "fly", control: { id: `${win.number}.${win.pid}.0.field`, role: "field", name: "Note", place: [40, 80, 320, 32] }, pointer: POINTER, ways: ["direct"], seeMs: 2500 },
  ]);
  assert.equal(res.answers[0].windows.length, 2);
  assert.equal(res.answers[0].windows[0].window, `w:${cover.number}:${cover.pid}`);
  assert.equal(res.answers[0].windows[0].inFront, true);
  assert.equal(res.answers[1].window.window, id);
  assert.equal(res.answers[1].controls[0].role, "field");
  assert.equal(res.answers[2].ok, true);
  assert.ok(res.stderr.startsWith("SkyWake macOS helper started."), res.stderr);
  assert.equal(res.raw.some((line) => line.startsWith("SkyWake")), false);
});

test("an accent and an emoji in a name come back as \\uXXXX on the wire and parse equal", { todo: waitFor }, () => {
  const { world, id } = desk({ kids: [el("static", { name: "café 😀", place: [40, 40, 300, 24] })] });
  const res = run(world, [{ mode: "look", window: id, most: 10 }]);
  assert.equal(res.ascii, true);
  assert.ok(res.raw[0].includes("\\u00e9") && res.raw[0].includes("\\ud83d\\ude00"), res.raw[0]);
  assert.equal(res.answers[0].controls[0].name, "café 😀");
});

test("malformed JSON and an unknown mode are failed answers; the next job is still answered", () => {
  const { world } = desk();
  const res = run(world, ["this is not json", { v: 2, id: 9, mode: "nope" }, { mode: "windows" }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(res.answers[0].reason, "failed");
  assert.equal(res.answers[0].id, null);
  assert.equal(res.answers[1].ok, false);
  assert.equal(res.answers[1].reason, "failed");
  assert.equal(res.answers[1].id, 9);
  assert.equal(res.answers[2].ok, true);
});

test("the pretend Mac is strict: unknown names throw, raw void* is not an object, malloc is raw bytes", () => {
  const world = createMac();
  assert.throws(() => runScript(world, "$.NoSuchThing()", []), /Unknown pretend macOS symbol: \$\.NoSuchThing/);
  assert.throws(() => runScript(world, "ObjC.bindFunction('NoSuchNative', ['void *', []])()", []), /Unknown pretend macOS function: NoSuchNative/);
  const probe = runScript(world, `
    const raw = ObjC.bindFunction("CGWindowListCopyWindowInfo", ["void *", ["unsigned int", "unsigned int"]])(0, 0);
    let rawError = null;
    try { ObjC.deepUnwrap(raw); } catch (e) { rawError = e.message; }
    const asId = ObjC.bindFunction("CGWindowListCopyWindowInfo", ["id", ["unsigned int", "unsigned int"]])(0, 0);
    const idList = ObjC.deepUnwrap(asId);
    const cast = ObjC.castRefToObject(raw);
    const castList = ObjC.deepUnwrap(cast);
    const mem = $.malloc(4);
    mem[0] = 258; const byte = mem[0];
    let memError = null;
    try { ObjC.unwrap(mem); } catch (e) { memError = e.message; }
    $.free(mem);
    module.exports = { rawError, idCount: idList.length, castCount: castList.length, byte, memError };
  `, []);
  const p = probe.exports;
  assert.match(p.rawError, /void \* pointer is not an ObjC object/);
  assert.equal(p.idCount, 0);
  assert.equal(p.castCount, 0);
  assert.equal(p.byte, 2);
  assert.match(p.memError, /void \* pointer is not an ObjC object/);
});

test("a runaway loop ends at the virtual clock limit and names the job it was on", () => {
  const world = createMac();
  const source = `ObjC.unwrap($.NSString.alloc.initWithDataEncoding($.NSFileHandle.fileHandleWithStandardInput.availableData, $.NSUTF8StringEncoding)); while (true) { delay(0.05); }`;
  assert.throws(() => runScript(world, source, [{ v: 2, id: 77, mode: "windows" }]), (error) => /job 77/.test(error.message) && /virtual clock passed/.test(error.message));
});

// ---------------------------------------------------------------------------
// 2. The world: windows and programs.
// ---------------------------------------------------------------------------
test("windows: Dock programs only, front to back, minimised and other-desktop flagged, second screen scale 2, negative place", () => {
  const world = createMac({ screens: [{ x: 0, y: 0, width: 1440, height: 900, scale: 1 }, { x: 1440, y: 0, width: 2560, height: 1440, scale: 2 }] });
  const code = world.addApp({ name: "Code", pid: CODE });
  const mail = world.addApp({ name: "Mail", pid: 4414 });
  const slack = world.addApp({ name: "Slack", pid: 4415 });
  const agent = world.addApp({ name: "Agent", pid: 4416, dockIcon: false });
  const cover = world.addApp({ name: "Cover", pid: COVER });
  const wCode = world.window({ app: code, title: "Far", at: [1540, 100], size: [600, 400], front: false });
  const wMail = world.window({ app: mail, title: "Mail", at: [100, 100], size: [500, 400], minimised: true, front: false });
  const wSlack = world.window({ app: slack, title: "Slack", at: [120, 120], size: [500, 400], desktop: 1, front: false });
  const wCover = world.window({ app: cover, title: "Cover", at: [-200, 50], size: [800, 600], front: false });
  world.window({ app: agent, title: "Agent", at: [300, 300], size: [400, 300], front: false });
  world.setFront(CODE, wCode);
  const res = run(world, [{ mode: "windows" }]);
  const list = res.answers[0].windows;
  const by = (win) => list.find((item) => item.window === `w:${win.number}:${win.pid}`);
  assert.ok(by(wCode), "a window on the second screen must be listed");
  assert.deepEqual(by(wCode).place, [3080, 200, 1200, 800]);
  assert.equal(by(wCode).inFront, true);
  assert.deepEqual(by(wCover).place, [-200, 50, 800, 600]);
  assert.equal(by(wMail).minimised, true);
  assert.ok(by(wSlack), "a window on another desktop is still named");
  assert.equal(by(wSlack).inFront, false);
  assert.equal(list.some((item) => item.program === "Agent"), false, "a program without a Dock icon is not listed");
  assert.ok(list.findIndex((i) => i.window === `w:${wCode.number}:${wCode.pid}`) < list.findIndex((i) => i.window === `w:${wCover.number}:${wCover.pid}`));
});

test("without Screen Recording a window still has its title (from Accessibility)", () => {
  const { world, id } = desk({ world: { screenRecording: false } });
  const res = run(world, [{ mode: "windows" }, { mode: "look", window: id, most: 5 }]);
  const window = res.answers[0].windows.find((item) => item.window === id);
  assert.equal(window.title, "Notes");
});

test("look names the exact window, never one with the same title", { todo: waitFor }, () => {
  const world = createMac();
  const a = world.addApp({ name: "Chat", pid: CODE });
  const b = world.addApp({ name: "Other", pid: COVER });
  const wa = world.window({ app: a, title: "Chat", at: [100, 80], size: [800, 600], children: [el("field", { name: "A box", place: [40, 60, 320, 32] })] });
  const wb = world.window({ app: b, title: "Chat", at: [200, 100], size: [800, 600], children: [el("field", { name: "B box", place: [40, 60, 320, 32] })] });
  world.setFront(COVER, wb);
  const res = run(world, [
    { mode: "look", window: `w:${wb.number}:${wb.pid}`, most: 20 },
    { mode: "look", window: `w:${wb.number}:${wa.pid}`, most: 20 },
  ]);
  assert.equal(res.answers[0].window.window, `w:${wb.number}:${wb.pid}`);
  assert.equal(res.answers[0].controls[0].name, "B box");
  assert.equal(res.answers[1].ok, false);
  assert.equal(res.answers[1].reason, "window_closed");
});

// ---------------------------------------------------------------------------
// 3. Look.
// ---------------------------------------------------------------------------
test("look: fields and buttons before text, most/more, hint-as-value is empty, disabled is on:false, key, secret has value null", { todo: waitFor }, () => {
  const world = createMac();
  const code = world.addApp({ name: "Code", pid: CODE });
  const win = world.window({ app: code, title: "Form", at: [100, 80], size: [1000, 700], children: [
    el("static", { name: "Hello world", place: [40, 220, 300, 24] }),
    el("field", { name: "Name", hint: "Your name", place: [40, 40, 320, 32], text: "Your name", key: "name" }),
    el("field", { name: "Off", place: [40, 90, 320, 32], enabled: false, value: "fixed" }),
    el("password", { name: "Password", place: [40, 140, 320, 32], text: "hunter2 pw" }),
    el("button", { name: "Send", place: [380, 40, 90, 32], key: "send" }),
    el("check", { name: "Send copy", place: [380, 90, 220, 24], value: 2 }),
  ] });
  const id = `w:${win.number}:${win.pid}`;
  const res = run(world, [
    { mode: "look", window: id, most: 50 },
    { mode: "look", window: id, most: 2 },
  ]);
  const controls = res.answers[0].controls;
  const byName = (name) => controls.find((c) => c.name === name);
  assert.equal(controls[0].role, "field");
  assert.equal(controls[0].name, "Name");
  assert.equal(byName("Name").value, "", "a field showing its grey hint is empty");
  assert.equal(byName("Name").hint, "Your name");
  assert.equal(byName("Name").key, "name");
  assert.equal(byName("Off").on, false);
  assert.equal(byName("Password").secret, true);
  assert.equal(byName("Password").value, null);
  assert.equal(byName("Send copy").value, "mixed");
  assert.equal(byName("Hello world").role, "text");
  assert.ok(controls.findIndex((c) => c.name === "Name") < controls.findIndex((c) => c.name === "Send"));
  assert.ok(controls.findIndex((c) => c.name === "Send") < controls.findIndex((c) => c.name === "Hello world"));
  assert.equal(res.answers[1].controls.length, 2);
  assert.equal(res.answers[1].more, controls.length - 2);
  assert.equal(res.raw.join("\n").includes("hunter2"), false, "a password value must never leave the helper");
});

test("look: a long name is cut at 200 and kept; a heading and its words are listed once", { todo: waitFor }, () => {
  const long = "L".repeat(240);
  const { world, id } = desk({ kids: [
    el("static", { name: long, place: [40, 160, 600, 24] }),
    el("heading", { name: "Big title", place: [40, 60, 400, 24] }),
    el("field", { name: "Note", place: [40, 100, 320, 32] }),
  ] });
  const res = run(world, [{ mode: "look", window: id, most: 20 }]);
  const texts = res.answers[0].controls.filter((c) => c.role === "text").map((c) => c.name);
  assert.equal(texts.includes(long.slice(0, 200)), true, `long text cut at 200 must be kept; got ${texts.map((t) => t.length)}`);
  assert.equal(texts.filter((t) => t === "Big title").length, 1, "a heading's words are listed once");
});

test("look: a window picture is a real PNG of the window even when covered", { todo: waitFor }, () => {
  const dir = mkdtempSync(join(tmpdir(), "sw20pic-"));
  try {
    const { world, id } = desk();
    const path = join(dir, "window.png");
    const res = run(world, [{ mode: "look", window: id, most: 5, picture: path }]);
    const picture = res.answers[0].picture;
    assert.ok(picture, `expected a picture; detail: ${res.answers[0].detail}`);
    assert.equal(picture.path, path);
    assert.equal(picture.width, 1200);
    assert.equal(picture.height, 800);
    assert.equal(existsSync(path), true);
    const bytes = readFileSync(path);
    assert.equal(bytes[0], 137);
    assert.equal(bytes.readUInt32BE(16), 1200);
    assert.equal(bytes.readUInt32BE(20), 800);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("look: a missing Screen Recording permission gives picture:null with a reason, not a crash", () => {
  const dir = mkdtempSync(join(tmpdir(), "sw20pic-"));
  try {
    const { world, id } = desk({ world: { screenRecording: false } });
    const res = run(world, [{ mode: "look", window: id, most: 5, picture: join(dir, "none.png") }]);
    assert.equal(res.answers[0].ok, true);
    assert.equal(res.answers[0].picture, null);
    assert.ok(res.answers[0].detail.length > 0);
    assert.equal(existsSync(join(dir, "none.png")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("look: a minimised window is opened behind the front and minimised again; one that would take the front is not_allowed", { todo: waitFor }, () => {
  const { world, win, cover, id } = desk();
  win.minimised = true;
  world.setFront(cover.pid);
  const res = run(world, [{ mode: "look", window: id, most: 20 }]);
  assert.equal(res.answers[0].ok, true);
  assert.equal(res.answers[0].window.minimised, true);
  assert.equal(res.answers[0].controls.some((c) => c.name === "Note"), true);
  assert.equal(world.frontPid(), cover.pid, "the user's front must not be taken");
  assert.equal(win.minimised, true, "it must be minimised again when the helper ends");

  const second = desk({ code: { minimiseNeedsFront: true } });
  second.win.minimised = true;
  second.world.setFront(second.cover.pid);
  const res2 = run(second.world, [{ mode: "look", window: second.id, most: 20 }]);
  assert.equal(res2.answers[0].ok, false);
  assert.equal(res2.answers[0].reason, "not_allowed");
  assert.ok(res2.answers[0].detail.length > 0);
  assert.equal(second.win.minimised, true);
});

test("look: a window on another desktop is not_allowed; windows still lists it", () => {
  const { world, win, id } = desk();
  win.desktop = 1;
  const res = run(world, [{ mode: "windows" }, { mode: "look", window: id, most: 5 }]);
  assert.equal(res.answers[0].ok, true);
  assert.equal(res.answers[1].ok, false);
  assert.equal(res.answers[1].reason, "not_allowed");
});

test("windows answers while the screen is locked; look answers screen_locked", () => {
  const { world, id } = desk({ world: { locked: true } });
  const res = run(world, [{ mode: "windows" }, { mode: "look", window: id, most: 5 }]);
  assert.equal(res.answers[0].ok, true);
  assert.equal(res.answers[0].windows.length, 2);
  assert.equal(res.answers[1].ok, false);
  assert.equal(res.answers[1].reason, "screen_locked");
});

test("an Electron page appears only after AXManualAccessibility is switched on", { todo: waitFor }, () => {
  const world = createMac();
  const code = world.addApp({ name: "Code", pid: CODE, electron: true, needsManualAccessibility: true });
  const win = world.window({ app: code, title: "Workbench", at: [100, 80], size: [1200, 800], children: [
    el("webarea", { children: [el("field", { name: "Editor box", place: [40, 80, 320, 32] })] }),
  ] });
  const id = `w:${win.number}:${win.pid}`;
  const res = run(world, [{ mode: "look", window: id, most: 20, hidden: true }]);
  assert.equal(res.answers[0].ok, true);
  assert.equal(code.manualAccessibility, true);
  assert.equal(res.answers[0].hidden, true);
  assert.ok(res.answers[0].controls.some((c) => c.role === "document"));
  assert.ok(res.answers[0].controls.some((c) => c.name === "Editor box"));
});

// ---------------------------------------------------------------------------
// 4. Step: order, identity, user activity.
// ---------------------------------------------------------------------------
test("a user in the window stops the step before the pointer flies or anything is touched", { todo: waitFor }, () => {
  const { world, win, controls } = desk();
  world.setFront(CODE, win);
  world.userActs(CODE);
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "click", control: controls.save, pointer: POINTER, ways: ["direct", "own"], seeMs: 2500 }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(res.answers[0].reason, "user_active");
  assert.equal(win.children[1].presses, 0, "nothing may be touched");
  assert.equal(world.state.panels.length, 0, "the pointer must not fly before the user check");
});

test("the helper waits for the user's pause (waitQuietMs) and then does the step", { todo: waitFor }, () => {
  const { world, win, controls } = desk();
  world.setFront(CODE, win);
  world.userActs(CODE);
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "hi", clear: true, enter: false, ways: ["own"], seeMs: 2500, quietMs: 500, waitQuietMs: 1500 }]);
  assert.equal(res.answers[0].ok, true);
  assert.equal(win.children[0].text, "hi");
  assert.ok(res.answers[0].ms >= 450, `waited ${res.answers[0].ms} ms for the pause`);
});

test("changed: a control that moved 9 px is not the same; nothing is touched", () => {
  const { world, win, controls } = desk();
  const res0 = run(world, [{ mode: "look", window: `w:${win.number}:${win.pid}`, most: 20 }]);
  assert.equal(res0.answers[0].controls[0].place[0], 40);
  world.moveControl(win.children[0], 9, 0);
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "x", clear: true, ways: ["own"], seeMs: 1000 }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(res.answers[0].reason, "changed");
  assert.equal(win.children[0].text, "");
  assert.equal(world.state.keys.length, 0);
});

test("window_closed: a closed window gives window_closed and touches nothing", () => {
  const { world, win, controls } = desk();
  world.closeWindow(win);
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "click", control: controls.save, ways: ["direct"], seeMs: 1000 }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(res.answers[0].reason, "window_closed");
});

test("click behind a cover: direct presses once, front stays; a program that jumps forward is put back and frontStayed is false", { todo: waitFor }, () => {
  const { world, win, cover, controls } = desk();
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "click", control: controls.save, ways: ["direct"], seeMs: 2500 }]);
  assert.equal(res.answers[0].ok, true);
  assert.equal(res.answers[0].way, "direct");
  assert.equal(res.answers[0].did, true);
  assert.equal(res.answers[0].frontStayed, true);
  assert.equal(win.children[1].presses, 1);
  assert.equal(world.frontPid(), cover.pid);

  const jump = desk({ code: { jumpOnTouch: true } });
  const res2 = run(jump.world, [{ mode: "step", window: `w:${jump.win.number}:${jump.win.pid}`, do: "click", control: jump.controls.save, ways: ["direct"], seeMs: 2500 }]);
  assert.equal(res2.answers[0].ok, true);
  assert.equal(res2.answers[0].frontStayed, false);
  assert.equal(jump.win.children[1].presses, 1);
  assert.equal(jump.world.frontPid(), jump.cover.pid, "the user's front is restored");
});

// ---------------------------------------------------------------------------
// 5. Tick boxes and radio buttons.
// ---------------------------------------------------------------------------
test("tick box: the new state shows after 400 ms; pressed once; reads on then off in two steps", { todo: waitFor }, () => {
  const { world, win, controls } = desk();
  const id = `w:${win.number}:${win.pid}`;
  const res = run(world, [{ mode: "step", window: id, do: "click", control: controls.check, ways: ["direct", "own", "front"], seeMs: 2500 }]);
  assert.equal(res.answers[0].ok, true);
  assert.equal(res.answers[0].did, true);
  assert.equal(res.answers[0].value, "on");
  assert.equal(win.children[2].presses, 1, "a tick box is pressed once, never twice");
  assert.equal(win.children[2].checked, 1);
  const res2 = run(world, [{ mode: "step", window: id, do: "click", control: controls.check, ways: ["direct", "own", "front"], seeMs: 2500 }]);
  assert.equal(res2.answers[0].ok, true);
  assert.equal(res2.answers[0].value, "off");
  assert.equal(win.children[2].presses, 2);
  assert.equal(win.children[2].checked, 0);
});

test("tick box: unchanged at the seeMs deadline is failed, pressed once, no second way", { todo: waitFor }, () => {
  const { world, win, controls } = desk({ kids: [
    el("check", { name: "Send copy", place: [40, 130, 220, 24], changeDelayMs: 60000 }),
    el("field", { name: "Note", place: [40, 80, 320, 32] }),
  ] });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "click", control: { id: `${win.number}.${win.pid}.0.check`, role: "check", name: "Send copy", place: [40, 130, 220, 24] }, ways: ["direct", "own", "front"], seeMs: 400 }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(res.answers[0].reason, "failed");
  assert.equal(win.children[0].presses, 1, "never pressed a second time");
  assert.equal(win.children[0].checked, 0);
});

test("seeMs is respected for a tick box: 150 ms gives up before the 400 ms tick", { todo: waitFor }, () => {
  const { world, win } = desk({ kids: [el("check", { name: "Send copy", place: [40, 130, 220, 24] })] });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "click", control: { id: `${win.number}.${win.pid}.0.check`, role: "check", name: "Send copy", place: [40, 130, 220, 24] }, ways: ["direct"], seeMs: 150 }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(win.children[0].presses, 1);
  assert.equal(win.children[0].checked, 0);
});

test("a radio button already on needs no press", { todo: waitFor }, () => {
  const { world, win } = desk({ kids: [el("radio", { name: "Choice", place: [40, 130, 220, 24], value: 1 })] });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "click", control: { id: `${win.number}.${win.pid}.0.radio`, role: "radio", name: "Choice", place: [40, 130, 220, 24] }, ways: ["direct", "own"], seeMs: 400 }]);
  assert.equal(res.answers[0].value, "on");
  assert.equal(win.children[0].presses, 0);
  assert.equal(win.children[0].checked, 1);
});

// ---------------------------------------------------------------------------
// 6. Typing.
// ---------------------------------------------------------------------------
test("type direct: clear replaces, no clear appends, behind a cover, frontStayed true", { todo: waitFor }, () => {
  const { world, win, cover, controls } = desk({ field: { text: "old" } });
  const id = `w:${win.number}:${win.pid}`;
  const res = run(world, [
    { mode: "step", window: id, do: "type", control: controls.field, text: "abc 123", clear: true, enter: false, ways: ["direct"], seeMs: 2500 },
    { mode: "step", window: id, do: "type", control: controls.field, text: "!", clear: false, enter: false, ways: ["direct"], seeMs: 2500 },
  ]);
  assert.equal(res.answers[0].ok, true);
  assert.equal(res.answers[0].did, true);
  assert.equal(res.answers[0].value, "abc 123");
  assert.equal(res.answers[0].frontStayed, true);
  assert.equal(res.answers[1].value, "abc 123!");
  assert.equal(win.children[0].text, "abc 123!");
  assert.equal(world.frontPid(), cover.pid);
});

test("type by own keys: unicode, focus first, readback waits up to seeMs", { todo: waitFor }, () => {
  const { world, win, controls } = desk({ field: { showDelayMs: 600 } });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "café 😀", clear: true, enter: false, ways: ["own"], seeMs: 2500 }]);
  assert.equal(res.answers[0].ok, true, JSON.stringify(res.answers[0]));
  assert.equal(res.answers[0].way, "own");
  assert.equal(res.answers[0].did, true);
  assert.equal(res.answers[0].value, "café 😀");
  assert.equal(win.children[0].text, "café 😀");
  assert.ok(world.state.keys.length >= 1);
  assert.equal(win.children[0].shown, "café 😀");
});

test("type: a field that refuses focus gets no key at all (did false, nothing typed)", { todo: waitFor }, () => {
  const { world, win, controls } = desk({ field: { focusRefused: true } });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "abc", clear: true, enter: false, ways: ["own", "front"], seeMs: 800 }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(res.answers[0].did, false);
  assert.equal(world.state.keys.length, 0);
  assert.equal(win.children[0].text, "");
});

test("never twice: a slow field is waited for, not typed a second time", { todo: waitFor }, () => {
  const { world, win, controls } = desk({ field: { showDelayMs: 1200 } });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "hello", clear: false, enter: false, ways: ["own", "front"], seeMs: 2500 }]);
  assert.equal(res.answers[0].ok, true, JSON.stringify(res.answers[0]));
  assert.equal(res.answers[0].did, true);
  assert.equal(win.children[0].text, "hello");
});

test("clear true in a field that cannot be selected writes nothing (no second text)", { todo: waitFor }, () => {
  const { world, win, controls } = desk({ field: { text: "keep", ignoreSelectAll: true } });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "new", clear: true, enter: false, ways: ["own"], seeMs: 500 }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(res.answers[0].did, false);
  assert.equal(win.children[0].text, "keep");
  assert.equal(world.state.events.filter((e) => e.kind === "type").length, 0, "no letter may be typed");
});

test("enter: left is true when the same field loses the text within 1.5 s; entered is true", { todo: waitFor }, () => {
  const { world, win, controls } = desk();
  const entered = [];
  win.children[0].props.onEnter = (node, text) => entered.push(text);
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "hello", clear: true, enter: true, ways: ["own"], seeMs: 2500 }]);
  assert.equal(res.answers[0].ok, true, JSON.stringify(res.answers[0]));
  assert.equal(res.answers[0].did, true);
  assert.equal(res.answers[0].entered, true);
  assert.equal(res.answers[0].left, true);
  assert.equal(res.answers[0].value, "");
  assert.deepEqual(entered, ["hello"]);
  assert.equal(win.children[0].text, "");
});

test("enter: text that stays in the box gives left:false; a late leave (>1.5 s) is not proof either", { todo: waitFor }, () => {
  const stays = desk({ field: { enterLeaves: false } });
  const r1 = run(stays.world, [{ mode: "step", window: `w:${stays.win.number}:${stays.win.pid}`, do: "type", control: stays.controls.field, text: "hello", clear: true, enter: true, ways: ["own"], seeMs: 2500 }]);
  assert.equal(r1.answers[0].ok, true);
  assert.equal(r1.answers[0].did, true);
  assert.equal(r1.answers[0].entered, true);
  assert.equal(r1.answers[0].left, false);
  assert.equal(r1.answers[0].value, "hello");
  assert.equal(stays.win.children[0].text, "hello");

  const late = desk({ field: { leaveDelayMs: 2000 } });
  const r2 = run(late.world, [{ mode: "step", window: `w:${late.win.number}:${late.win.pid}`, do: "type", control: late.controls.field, text: "hello", clear: true, enter: true, ways: ["own"], seeMs: 2500 }]);
  assert.equal(r2.answers[0].left, false);
});

test("entered is false when the text is in the field but Enter was never pressed for lack of focus", { todo: waitFor }, () => {
  const { world, win, controls } = desk({ field: { focusRefused: true } });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "hi", clear: true, enter: true, ways: ["direct"], seeMs: 2500 }]);
  assert.equal(res.answers[0].did, true, JSON.stringify(res.answers[0]));
  assert.equal(res.answers[0].entered, false);
  assert.equal(res.answers[0].left, false);
  assert.equal(win.children[0].text, "hi");
  assert.equal(world.state.enters.length, 0, "no Enter may be sent");
});

test("web editor: AXValue shows the text but the page does not see it; Enter sends nothing; keys work", { todo: waitFor }, () => {
  const direct = desk({ field: { webEditor: true } });
  const r1 = run(direct.world, [{ mode: "step", window: `w:${direct.win.number}:${direct.win.pid}`, do: "type", control: direct.controls.field, text: "wrong", clear: true, enter: true, ways: ["direct"], seeMs: 400 }]);
  assert.equal(direct.world.state.enters.length, 1);
  assert.equal(direct.world.state.enters[0].sent, false, "Enter must send nothing: the page has no text");
  assert.equal(direct.win.children[0].text, "", "the page's buffer is still empty");
  assert.equal(direct.win.children[0].shown, "wrong");
  assert.notEqual(r1.answers[0].left, true);

  const keys = desk({ field: { webEditor: true } });
  const entered = [];
  keys.win.children[0].props.onEnter = (node, text) => entered.push(text);
  const r2 = run(keys.world, [{ mode: "step", window: `w:${keys.win.number}:${keys.win.pid}`, do: "type", control: keys.controls.field, text: "hello", clear: true, enter: true, ways: ["own"], seeMs: 2500 }]);
  assert.equal(r2.answers[0].ok, true, JSON.stringify(r2.answers[0]));
  assert.equal(r2.answers[0].left, true);
  assert.deepEqual(entered, ["hello"]);
  assert.equal(keys.win.children[0].text, "");
});

// ---------------------------------------------------------------------------
// 7. Press and scroll.
// ---------------------------------------------------------------------------
test("press: a text-changing key must change the text; other keys say sent, not seen", { todo: waitFor }, () => {
  const { world, win, controls } = desk({ field: { text: "ab" } });
  const id = `w:${win.number}:${win.pid}`;
  const res = run(world, [
    { mode: "step", window: id, do: "press", control: controls.field, key: "backspace", ways: ["own"], seeMs: 2500 },
    { mode: "step", window: id, do: "press", control: controls.field, key: "escape", ways: ["own"], seeMs: 2500 },
  ]);
  assert.equal(res.answers[0].ok, true);
  assert.equal(res.answers[0].did, true);
  assert.equal(res.answers[0].value, "a");
  assert.equal(win.children[0].text, "a");
  assert.equal(res.answers[1].ok, true);
  assert.equal(res.answers[1].detail, "sent, not seen");
});

test("scroll: moves the biggest scrollable thing; nothing at the end is ok with did:false and a reason", { todo: waitFor }, () => {
  const world = createMac();
  const code = world.addApp({ name: "Code", pid: CODE });
  const win = world.window({ app: code, title: "Long page", at: [100, 80], size: [1000, 700], children: [
    el("scrollarea", { place: [30, 30, 500, 300], contentHeight: 1200, scrollbar: true, children: [
      el("field", { name: "Top box", place: [40, 40, 320, 32] }),
      el("field", { name: "Below box", place: [40, 420, 320, 32] }),
    ] }),
    el("static", { name: "Footer", place: [40, 600, 200, 24] }),
  ] });
  const id = `w:${win.number}:${win.pid}`;
  const area = win.children[0];
  const res = run(world, [
    { mode: "look", window: id, most: 20, hidden: true },
    { mode: "step", window: id, do: "scroll", amount: 20, ways: ["direct", "own"], seeMs: 2500 },
    { mode: "look", window: id, most: 20, hidden: true },
  ]);
  const names = (i) => res.answers[i].controls.map((c) => c.name);
  assert.equal(names(0).includes("Below box"), false, "a control below the fold is not visible");
  assert.equal(res.answers[1].ok, true, JSON.stringify(res.answers[1]));
  assert.equal(res.answers[1].did, true);
  assert.ok(area.scroll > 0, "the scroll area moved");
  assert.equal(names(2).includes("Below box"), true, "the below-fold box is visible after scrolling");

  area.scroll = 900;
  const res2 = run(world, [{ mode: "step", window: id, do: "scroll", amount: 20, ways: ["direct", "own", "front"], seeMs: 2500 }]);
  assert.equal(res2.answers[0].ok, true, JSON.stringify(res2.answers[0]));
  assert.equal(res2.answers[0].did, false);
  assert.ok(res2.answers[0].detail.length > 0, "detail says it is at its end");
});

// ---------------------------------------------------------------------------
// 8. Open.
// ---------------------------------------------------------------------------
function openWorld(appOptions = {}) {
  const world = createMac();
  world.addApp({ name: "Cover", pid: COVER });
  const cover = world.window({ app: "Cover", title: "Cover", at: [0, 0], size: [1440, 900], front: true });
  const app = world.addApp({ name: "Notes", pid: 4420, running: false, ...appOptions });
  return { world, app, cover };
}
test("open: a fresh program with args and target; window is w:number:pid; started true; front stays", { todo: waitFor }, () => {
  const { world, app, cover } = openWorld();
  const res = run(world, [{ mode: "open", program: "Notes", args: ["--new-window"], target: "note.txt", waitMs: 2000 }]);
  const answer = res.answers[0];
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.match(String(answer.window), /^w:\d+:\d+$/);
  assert.equal(answer.started, true);
  assert.equal(answer.frontStayed, true);
  const opened = world.state.windows.find((w) => w.app === app);
  assert.ok(opened, "a window of the program was opened");
  assert.equal(answer.window, `w:${opened.number}:${opened.pid}`);
  assert.equal(opened.openTarget, "note.txt");
  assert.ok((opened.openArgs ?? []).includes("--new-window"), `args before target; got ${JSON.stringify(opened.openArgs)}`);
  assert.equal(world.frontPid(), cover.pid);
});

test("open: an already-running browser hands off to the old process 800 ms later; its switches and target reach the new window; started false", { todo: waitFor }, () => {
  const { world } = openWorld({ running: true, name: "Chrome", pid: 4500, window: { size: [900, 700], title: "Old tab" } });
  const chrome = world.app("Chrome");
  world.window({ app: chrome, title: "Old tab", at: [160, 120], size: [900, 700], front: false });
  world.state.windows.find((w) => w.app === chrome).openArgs = [];
  const old = world.state.windows.find((w) => w.app === chrome);
  const res = run(world, [{ mode: "open", program: "Chrome", args: ["--new-window"], target: "https://example.com/", waitMs: 3000 }]);
  const answer = res.answers[0];
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.started, false);
  const wins = world.state.windows.filter((w) => w.app === chrome);
  assert.equal(wins.length, 2, "a second window appeared");
  const fresh = wins.find((w) => w !== old);
  assert.ok(fresh, "the new window is named, not the old one");
  assert.equal(answer.window, `w:${fresh.number}:${fresh.pid}`);
  assert.equal(fresh.pid, 4500, "the new window belongs to the old process");
  assert.equal(fresh.openTarget, "https://example.com/", "the target reaches the running browser");
  assert.ok((fresh.openArgs ?? []).includes("--new-window"), "the browser receives its switches before the target");
});

test("open: a program that is not installed is failed with a detail; a program that takes the front is put back", { todo: waitFor }, () => {
  const missing = openWorld();
  const r1 = run(missing.world, [{ mode: "open", program: "NoSuchApp", waitMs: 500 }]);
  assert.equal(r1.answers[0].ok, false);
  assert.equal(r1.answers[0].reason, "failed");
  assert.ok(r1.answers[0].detail.length > 0);

  const takes = openWorld({ takesFrontOnOpen: true });
  const r2 = run(takes.world, [{ mode: "open", program: "Notes", target: "note.txt", waitMs: 2000 }]);
  assert.equal(r2.answers[0].ok, true, JSON.stringify(r2.answers[0]));
  assert.equal(r2.answers[0].frontStayed, false);
  assert.equal(takes.world.frontPid(), COVER, "the user's front is given back");
});

test("open: program names compare without case, spaces or dashes", { todo: waitFor }, () => {
  const { world } = openWorld({ name: "Visual Studio Code", pid: 4421 });
  const res = run(world, [{ mode: "open", program: "visualstudiocode", waitMs: 2000 }]);
  assert.equal(res.answers[0].ok, true, JSON.stringify(res.answers[0]));
});

// ---------------------------------------------------------------------------
// 9. Front way, hung program, safety.
// ---------------------------------------------------------------------------
test("front way: borrows the front for one step, gives it back, frontStayed false and gaveBack true", { todo: waitFor }, () => {
  const { world, win, cover, controls } = desk();
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "hey", clear: true, enter: false, ways: ["front"], seeMs: 2500 }]);
  assert.equal(res.answers[0].ok, true, JSON.stringify(res.answers[0]));
  assert.equal(res.answers[0].way, "front");
  assert.equal(res.answers[0].did, true);
  assert.equal(res.answers[0].frontStayed, false);
  assert.equal(res.answers[0].gaveBack, true);
  assert.equal(win.children[0].text, "hey");
  assert.equal(world.frontPid(), cover.pid);
});

test("front way: a program the system keeps in the background gives not_in_front and sends no key", { todo: waitFor }, () => {
  const { world, win, cover, controls } = desk({ code: { refusesFront: true } });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "hey", clear: true, enter: false, ways: ["front"], seeMs: 2500 }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(res.answers[0].reason, "not_in_front");
  assert.equal(world.state.keys.length, 0);
  assert.equal(win.children[0].text, "");
  assert.equal(world.frontPid(), cover.pid);
});

test("hung program: look and step name it at once; windows still answers", () => {
  const world = createMac();
  const hang = world.addApp({ name: "Hang", pid: 4412, hung: true });
  world.addApp({ name: "Cover", pid: COVER });
  const win = world.window({ app: hang, title: "Frozen", at: [100, 80], size: [800, 600], children: [el("field", { name: "Box", place: [40, 60, 320, 32] })] });
  const cover = world.window({ app: "Cover", title: "Cover", at: [200, 150], size: [600, 400], children: [] });
  world.setFront(COVER);
  const id = `w:${win.number}:${win.pid}`;
  const res = run(world, [
    { mode: "windows" },
    { mode: "look", window: id, most: 10, hidden: true },
    { mode: "step", window: id, do: "type", control: { id: `${win.number}.${win.pid}.0.field`, role: "field", name: "Box", place: [40, 60, 320, 32] }, text: "x", clear: true, ways: ["own"], seeMs: 2500 },
  ]);
  assert.equal(res.answers[0].ok, true);
  assert.ok(res.answers[0].windows.some((w) => w.window === id));
  assert.equal(res.answers[1].ok, false);
  assert.equal(res.answers[1].reason, "failed");
  assert.equal(res.answers[1].detail, HUNG_TEXT);
  assert.equal(res.answers[2].ok, false);
  assert.equal(res.answers[2].reason, "failed");
  assert.equal(res.answers[2].detail, HUNG_TEXT);
  assert.equal(world.state.keys.length, 0);
  assert.equal(world.frontPid(), cover.pid);
});

// SW20-20: the same words as Linux: the hung sentence only when the program does not answer
// for its name; a window that answers and only takes too long to read is too slow.
//
// A "slow" program answers every AX call, after `slowReadMs`; a hung one takes its messaging
// timeout (0.25 s) and returns -25204. Time is the pretend Mac's virtual clock, so these
// numbers are exact, not wall-clock guesses.

test("slow program: a look that runs over its own timeoutMs is too slow, not hung; a longer timeoutMs reads it all", { todo: waitFor }, () => {
  // 30 rows, 30 ms per AX call: reading them all takes about 4.9 s.
  const slowWorld = () => {
    const world = createMac();
    world.addApp({ name: "Cover", pid: COVER });
    const app = world.addApp({ name: "Slow", pid: 4420, slowReadMs: 30 });
    const kids = [];
    for (let i = 0; i < 30; i += 1) kids.push(el("static", { name: `Row ${i}`, place: [10, 10 + i * 20, 380, 20] }));
    const win = world.window({ app, title: "Slow", at: [100, 80], size: [1200, 800], children: kids });
    world.setFront(COVER);
    return { world, app, win, id: `w:${win.number}:${win.pid}` };
  };
  {
    // timeoutMs 3200 -> the look's own limit is one second before it (2.2 s).
    const { world, id } = slowWorld();
    const t0 = world.now();
    const res = run(world, [{ mode: "look", window: id, most: 50, hidden: false, timeoutMs: 3200 }]);
    const a = res.answers[0];
    assert.equal(a.ok, false, JSON.stringify(a));
    assert.equal(a.reason, "failed");
    assert.equal(a.detail, SLOW_TEXT, "the program answers for its name, so only its window was slow");
    const took = world.now() - t0;
    assert.ok(took >= 2200 && took < 3200, `given up at the job's own limit and answered before timeoutMs: ${took} ms`);
    assert.equal(JSON.stringify(a).includes("Close it"), false, "never the hung sentence for an answering program");
  }
  {
    // The same window with a longer timeoutMs (one second before 9000) is read to the end.
    const { world, id } = slowWorld();
    const t0 = world.now();
    const res = run(world, [{ mode: "look", window: id, most: 50, hidden: false, timeoutMs: 9000 }]);
    const a = res.answers[0];
    assert.equal(a.ok, true, `the same slow window with a longer timeoutMs is read: ${JSON.stringify(a)}`);
    assert.equal(a.controls.length, 30);
    assert.deepEqual(a.controls.map((c) => c.name), Array.from({ length: 30 }, (_, i) => `Row ${i}`));
    const took = world.now() - t0;
    assert.ok(took > 3200, `this read takes longer than the short job's limit: ${took} ms`);
    assert.ok(took < 9000, `and ends before its own timeoutMs: ${took} ms`);
  }
  {
    // No timeoutMs: the 12 s default is used, so the slow read still completes.
    const { world, id } = slowWorld();
    const res = run(world, [{ mode: "look", window: id, most: 50, hidden: false }]);
    assert.equal(res.answers[0].ok, true, JSON.stringify(res.answers[0]));
    assert.equal(res.answers[0].controls.length, 30, "a job without timeoutMs gets the default limit");
  }
});

test("slow program: a look whose program stops answering for its name is named hung, before timeoutMs", { todo: waitFor }, () => {
  const world = createMac();
  world.addApp({ name: "Cover", pid: COVER });
  const app = world.addApp({ name: "Slow", pid: 4420, slowReadMs: 30 });
  const kids = [];
  for (let i = 0; i < 30; i += 1) kids.push(el("static", { name: `Row ${i}`, place: [10, 10 + i * 20, 380, 20] }));
  const win = world.window({ app, title: "Slow", at: [100, 80], size: [1200, 800], children: kids });
  world.setFront(COVER);
  // It answers at first (slowly), then hangs 400 ms in: the scan runs out of time and
  // the question for its name now goes unanswered (-25204), so it is hung.
  world.after(400, () => { app.hung = true; });
  const t0 = world.now();
  const res = run(world, [{ mode: "look", window: `w:${win.number}:${win.pid}`, most: 50, hidden: false, timeoutMs: 3200 }]);
  const a = res.answers[0];
  assert.equal(a.ok, false, JSON.stringify(a));
  assert.equal(a.reason, "failed");
  assert.equal(a.detail, HUNG_TEXT, "it stopped answering for its name");
  const took = world.now() - t0;
  assert.ok(took < 3200, `answered before timeoutMs: ${took} ms`);
});

test("slow program: a step is given up at its own timeoutMs, named too slow, and types nothing", { todo: waitFor }, () => {
  // 40 nested groups around one field: the walk to the field reads 40 levels.
  const world = createMac();
  world.addApp({ name: "Cover", pid: COVER });
  const app = world.addApp({ name: "Slow", pid: 4420, slowReadMs: 0 });
  let node = el("field", { name: "Note", place: [40, 80, 320, 32] });
  for (let i = 0; i < 40; i += 1) node = el("group", { place: [40, 80, 320, 32] }, [node]);
  const win = world.window({ app, title: "Deep", at: [100, 80], size: [1200, 800], children: [node] });
  world.setFront(COVER);
  const id = `w:${win.number}:${win.pid}`;
  const fieldOf = () => world.nodes(win).find((n) => n.kind === "field");
  const look = run(world, [{ mode: "look", window: id, most: 20, hidden: false, timeoutMs: 9000 }]);
  const field = (look.answers[0].controls ?? []).find((c) => c.role === "field");
  assert.ok(field, `the field is listed: ${JSON.stringify(look.answers[0]).slice(0, 200)}`);
  const control = { id: field.id, role: field.role, name: field.name, place: field.place };
  // Now every AX call takes 30 ms: the walk to the field takes about 2.4 s.
  app.slowReadMs = 30;
  const t0 = world.now();
  const short = run(world, [{
    mode: "step", window: id, do: "type", control, text: "never", clear: true, enter: false,
    ways: ["direct", "own", "front"], quietMs: 100, waitQuietMs: 0, timeoutMs: 2500, seeMs: 2500,
  }]);
  const a = short.answers[0];
  assert.equal(a.ok, false, JSON.stringify(a));
  assert.equal(a.reason, "failed");
  assert.equal(a.detail, SLOW_TEXT, "the program answers for its name, so the step was only too slow");
  assert.equal(a.did, false);
  assert.equal(fieldOf()?.text ?? "", "", "nothing was typed");
  const took = world.now() - t0;
  assert.ok(took >= 1500 && took < 2500, `given up one second before timeoutMs and answered before it: ${took} ms`);
  // The same job with a longer timeoutMs reads the deep field and types the text once.
  const t1 = world.now();
  const long = run(world, [{
    mode: "step", window: id, do: "type", control, text: "hello", clear: true, enter: false,
    ways: ["direct", "own", "front"], quietMs: 100, waitQuietMs: 0, timeoutMs: 12000, seeMs: 2500,
  }]);
  const b = long.answers[0];
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.did, true);
  assert.equal(fieldOf()?.text, "hello");
  const tookLong = world.now() - t1;
  assert.ok(tookLong > 2500 && tookLong < 12000, `the long job finished in its own time: ${tookLong} ms`);
});

test("slow program: a step whose program stops answering for its name is named hung and sends no key", { todo: waitFor }, () => {
  const { world, win, code, id } = desk({ code: { slowReadMs: 30 } });
  const look = run(world, [{ mode: "look", window: id, most: 20, hidden: false, timeoutMs: 9000 }]);
  assert.equal(look.answers[0].ok, true, JSON.stringify(look.answers[0]));
  const field = look.answers[0].controls.find((c) => c.role === "field");
  assert.ok(field, "the field is listed");
  // The program answers at first, then hangs 600 ms into the step.
  world.after(600, () => { code.hung = true; });
  const t0 = world.now();
  const res = run(world, [{
    mode: "step", window: id, do: "type",
    control: { id: field.id, role: field.role, name: field.name, place: field.place },
    text: "never", clear: true, enter: false, ways: ["direct", "own", "front"],
    quietMs: 100, waitQuietMs: 0, timeoutMs: 6000, seeMs: 2500,
  }]);
  const a = res.answers[0];
  assert.equal(a.ok, false, JSON.stringify(a));
  assert.equal(a.reason, "failed");
  assert.equal(a.detail, HUNG_TEXT, "it stopped answering for its name");
  assert.equal(a.did, false);
  assert.equal(world.state.keys.length, 0, "no key was sent after the program stopped answering");
  assert.equal(win.children[0].text, "", "nothing was typed");
  const took = world.now() - t0;
  assert.ok(took < 6000, `answered before timeoutMs: ${took} ms`);
});

// SW20-25: a field whose text can't be read has the value null, never "": an unread box is not an
// empty one, so nothing is typed into it, no key is said to have changed it, and an unread box
// after Enter is no proof that the line left.

test("unreadable text: look gives null for a field whose AXValue can't be read; a real '' and a hint-only field stay ''", { todo: waitFor }, () => {
  const lookField = (options, before) => {
    const { world, win } = desk(options);
    if (before) before(world, win);
    const res = run(world, [{ mode: "look", window: `w:${win.number}:${win.pid}`, most: 20, hidden: false, timeoutMs: 9000 }]);
    assert.equal(res.answers[0].ok, true, JSON.stringify(res.answers[0]));
    return (res.answers[0].controls ?? []).find((c) => c.role === "field" && c.name === "Note");
  };
  // A field that holds text reads that text.
  const draft = lookField({ field: { text: "half written" } });
  assert.ok(draft, "the field is listed");
  assert.equal(draft.value, "half written", "a readable field gives its text");
  // A field that is really empty stays "".
  assert.equal(lookField({}).value, "", "a real empty string is empty");
  // Only the hint showing counts as empty.
  assert.equal(lookField({ field: { text: "Type here" } }).value, "", "a value equal to the hint is ''");
  // AXValue answers with an error: no value, null (not "").
  const errored = lookField({ field: { text: "half written" } }, (world, win) => { win.children[0].valueError = true; });
  assert.ok(errored, "the field is still listed when its text can't be read");
  assert.equal(errored.value, null, "an AXValue error gives null, never ''");
  assert.equal(errored.can.includes("fill"), true, "it is still a field that can be filled");
  // AXValue answers kCFNull: null.
  assert.equal(lookField({ field: { text: "half written" } }, (world, win) => { win.children[0].valueNull = true; }).value, null, "kCFNull gives null");
  // No AXValue at all: null.
  assert.equal(lookField({ field: { text: "half written" } }, (world, win) => { win.children[0].valueNone = true; }).value, null, "no AXValue gives null");
});

test("unreadable text: Enter sent and the box unreadable afterwards gives left:false and value:null (no proof it left)", { todo: waitFor }, () => {
  const { world, win, controls } = desk();
  // The Enter reaches the box (the text does leave 300 ms later), but AXValue stops answering
  // from that moment: nobody can see whether the line is gone.
  win.children[0].props.onEnter = (node) => { node.valueError = true; };
  const res = run(world, [{
    mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "hello",
    clear: true, enter: true, ways: ["own"], seeMs: 2500, quietMs: 100, waitQuietMs: 0, timeoutMs: 15000,
  }]);
  const a = res.answers[0];
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.did, true);
  assert.equal(a.entered, true, "Enter was sent");
  assert.equal(a.left, false, "an unreadable box is no proof that the text left");
  assert.equal(a.value, null, "what stands there after Enter can't be read: null");
  assert.equal(win.children[0].text, "", "the text did leave the box in the model");
});

test("unreadable text: backspace sent, the box unreadable afterwards: did true with 'sent, not seen' (no change claimed)", { todo: waitFor }, () => {
  // Readable before, unreadable after the key went in.
  const late = desk({ field: { text: "ab" } });
  late.world.after(5, () => { late.win.children[0].valueError = true; });
  const r1 = run(late.world, [{
    mode: "step", window: `w:${late.win.number}:${late.win.pid}`, do: "press", control: late.controls.field, key: "backspace",
    ways: ["own"], seeMs: 1000, quietMs: 100, waitQuietMs: 0, timeoutMs: 15000,
  }]);
  const a = r1.answers[0];
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.did, true, "the key was sent");
  assert.equal(a.detail, "sent, not seen", "no change is claimed from a text that can't be read");
  assert.equal(a.value, null, "the value is unread: null");
  assert.equal(late.win.children[0].text, "a", "the key did reach the field");
  // Unreadable from the start: nothing was read before either; still sent, not seen.
  const never = desk({ field: { text: "ab" } });
  never.win.children[0].valueError = true;
  const r2 = run(never.world, [{
    mode: "step", window: `w:${never.win.number}:${never.win.pid}`, do: "press", control: never.controls.field, key: "backspace",
    ways: ["own"], seeMs: 1000, quietMs: 100, waitQuietMs: 0, timeoutMs: 15000,
  }]);
  const b = r2.answers[0];
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.did, true);
  assert.equal(b.detail, "sent, not seen");
  assert.equal(b.value, null);
  assert.equal(never.win.children[0].text, "a", "the key did reach the field");
});

test("a stop file in the middle of typing gives stopped, before the whole text", { todo: waitFor }, () => {
  const { world, win, controls } = desk();
  const stop = "/tmp/sw20-mac-stop";
  world.after(12, () => world.touch(stop));
  const text = "a".repeat(120);
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text, clear: true, enter: false, ways: ["own"], seeMs: 2500, stop }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(res.answers[0].reason, "stopped");
  assert.ok(world.state.keys.length < 120);
  assert.ok(win.children[0].text.length < 120);
});

test("a window that closes mid-text gives window_closed and no more letters", { todo: waitFor }, () => {
  const { world, win, controls } = desk();
  world.after(8, () => world.closeWindow(win));
  const text = "b".repeat(120);
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text, clear: true, enter: false, ways: ["own"], seeMs: 2500 }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(res.answers[0].reason, "window_closed");
  assert.ok(win.children[0].text.length < 120);
});

test("the user comes into the window mid-text: user_active and not the whole text", { todo: waitFor }, () => {
  const { world, win, controls } = desk();
  world.after(8, () => world.userActs(CODE));
  const text = "c".repeat(120);
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text, clear: true, enter: false, ways: ["own"], seeMs: 2500, quietMs: 500 }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(res.answers[0].reason, "user_active");
  assert.ok(world.state.keys.length < 120);
  assert.ok(win.children[0].text.length < 120);
});

test("keys land in the control that has focus there: another window's draft stays untouched", { todo: waitFor }, () => {
  const { world, win, cover, controls } = desk({ coverKids: [el("field", { name: "Chat", place: [60, 60, 320, 32], text: "draft" })] });
  world.focus(cover.children[0]);
  world.setFront(COVER);
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "hello", clear: true, enter: false, ways: ["own"], seeMs: 2500 }]);
  assert.equal(res.answers[0].ok, true, JSON.stringify(res.answers[0]));
  assert.equal(win.children[0].text, "hello");
  assert.equal(cover.children[0].text, "draft", "a letter never lands in the user's window");
});

test("never a letter or an Enter where the field refused focus: no keys anywhere", () => {
  const { world, win, cover, controls } = desk({ field: { focusRefused: true }, coverKids: [el("field", { name: "Chat", place: [60, 60, 320, 32], text: "draft" })] });
  world.focus(cover.children[0]);
  world.setFront(COVER);
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "hello", clear: true, enter: true, ways: ["own"], seeMs: 1000 }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(world.state.keys.length, 0);
  assert.equal(cover.children[0].text, "draft");
  assert.equal(win.children[0].text, "");
});

test("never the password: look and step expose nothing of it and type/click refuse it; no key is sent", { todo: waitFor }, () => {
  const { world, win, controls } = desk();
  const id = `w:${win.number}:${win.pid}`;
  const res = run(world, [
    { mode: "look", window: id, most: 20 },
    { mode: "step", window: id, do: "type", control: controls.password, text: "abc", clear: true, enter: false, ways: ["direct", "own", "front"], seeMs: 800 },
    { mode: "step", window: id, do: "click", control: controls.password, ways: ["direct", "own"], seeMs: 400 },
  ]);
  const pw = res.answers[0].controls.find((c) => c.name === "Password");
  assert.equal(pw.secret, true);
  assert.equal(pw.value, null);
  const raw = res.raw.join("\n");
  assert.equal(raw.includes("s3cret"), false);
  assert.equal(res.answers[1].ok, false);
  assert.equal(res.answers[2].ok, false);
  assert.equal(win.children[3].text, "s3cret pw");
  assert.equal(world.state.keys.length, 0);
});

test("no_way: a field that rejects filling and allows no other way gives no_way", { todo: waitFor }, () => {
  const { world, win, controls } = desk({ field: { rejectSet: true } });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "abc", clear: true, enter: false, ways: ["direct"], seeMs: 800 }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(res.answers[0].reason, "no_way");
  assert.equal(win.children[0].text, "");
});

// ---------------------------------------------------------------------------
// 10. The pointer's path.
// ---------------------------------------------------------------------------
test("fly: the pointer lands at the control centre; it belongs to the target window; reduced motion does not fly", { todo: waitFor }, () => {
  const { world, win, controls } = desk();
  const id = `w:${win.number}:${win.pid}`;
  const res = run(world, [{ mode: "step", window: id, do: "fly", control: controls.field, pointer: POINTER, ways: ["direct"], seeMs: 2500 }]);
  assert.equal(res.answers[0].ok, true, JSON.stringify(res.answers[0]));
  assert.equal(res.answers[0].flew, true);
  assert.deepEqual(res.answers[0].at, [300, 176]);
  const paint = layers(world);
  assert.ok(paint.panel && paint.arrow, "the arrow is drawn");
  assert.equal(paint.panel.relativeTo, win.number, "ordered above the target window only");
  assert.ok(paint.tails.length >= 1);

  const calm = desk({ world: { reduceMotion: true } });
  const res2 = run(calm.world, [{ mode: "step", window: `w:${calm.win.number}:${calm.win.pid}`, do: "fly", control: calm.controls.field, pointer: POINTER, ways: ["direct"], seeMs: 2500 }]);
  assert.equal(res2.answers[0].ok, true);
  assert.equal(res2.answers[0].flew, false);
  assert.deepEqual(res2.answers[0].at, [300, 176]);
});

test("pointer path: from [x,y] is the starting point, tail.width is used, press shrinks, ripple reaches radius, rest hides the tail, fade hides all", { todo: waitFor }, () => {
  const snaps = [];
  const { world, win, controls } = desk();
  const snap = (name) => {
    const l = layers(world);
    snaps.push({ name, at: world.now(), panelAlpha: l.panel?.alpha ?? null, panelVisible: l.panel?.visible ?? null,
      arrowWidth: arrowWidth(l.arrow), arrowOpacity: l.arrow?.opacity ?? null,
      tails: l.tails.map((t) => ({ w: t.bounds?.size?.width ?? 0, opacity: t.opacity, x: t.position?.x ?? 0, y: t.position?.y ?? 0 })),
      ripple: l.ripple ? { opacity: l.ripple.opacity, width: l.ripple.bounds?.size?.width ?? 0 } : null });
  };
  world.after(205, () => snap("flight"));
  world.after(560, () => snap("pressing"));
  world.after(700, () => snap("after-press"));
  world.after(1350, () => snap("rest"));
  world.after(1550, () => snap("fading"));
  const id = `w:${win.number}:${win.pid}`;
  const res = run(world, [
    { mode: "step", window: id, do: "click", control: controls.save, pointer: POINTER, from: [0, 0], ways: ["direct"], seeMs: 2500 },
    { mode: "windows" },
  ], { gaps: [0, 1400] });
  assert.equal(res.answers[0].ok, true, JSON.stringify(res.answers[0]));
  const at = (name) => snaps.find((s) => s.name === name);
  const flight = at("flight");
  assert.ok(flight, "flight snapshot happened");
  assert.ok(flight.tails.length >= 2, "tail dots are drawn during the flight");
  // from [0,0] to (735, 96+? ) — the oldest dot is at [0,0], so consecutive dots move towards the target: x and y increase.
  const t0 = flight.tails[0];
  const t1 = flight.tails[1];
  assert.ok(t1.x > t0.x + 10, `from [0,0] must pull the tail left; got x ${t0.x} -> ${t1.x}`);
  assert.ok(flight.tails[0].w >= 8, `tail.width (12) must size the tail; got ${flight.tails[0].w}`);
  const landed = at("flight");
  const afterPress = at("after-press");
  assert.ok(Math.abs(afterPress.arrowWidth - landed.arrowWidth) < 0.5, `arrow must be back after the press: ${landed.arrowWidth} -> ${afterPress.arrowWidth}`);
  const pressing = at("pressing");
  assert.ok(pressing.arrowWidth < landed.arrowWidth * 0.95, `press must shrink the arrow to scale 0.86: ${landed.arrowWidth} -> ${pressing.arrowWidth}`);
  const rest = at("rest");
  assert.equal(rest.tails.every((t) => t.opacity === 0), true, `rest hides the tail; opacities ${rest.tails.map((t) => t.opacity)}`);
  assert.ok(rest.arrowOpacity > 0.5, "the arrow stays after rest");
  const fading = at("fading");
  assert.ok(fading.panelAlpha > 0.1 && fading.panelAlpha < 0.95, `fade uses fade.ms; alpha ${fading.panelAlpha}`);
  const last = layers(world);
  assert.equal(last.panel?.alpha, 0, "after stdin closes the pointer fades out");
  assert.equal(last.panel?.closed, true);
  const ripple = snaps.map((s) => s.ripple).filter(Boolean);
  const widest = Math.max(0, ...ripple.map((r) => r.width));
  assert.ok(widest >= 60, `ripple grows towards radius 40 (diameter 80); widest ${widest}`);
});

test("hint rule: control.hint of the step is the field's hint when the field names none; ends don't count; a hint is never written", { todo: waitFor }, () => {
  function hintDesk() {
    const world = createMac();
    const code = world.addApp({ name: "Code", pid: CODE });
    const win = world.window({ app: code, title: "Editor", at: [100, 80], size: [900, 600], children: [
      el("field", { name: "Box", hint: "", text: "\uFEFF\nGrey words\n", place: [40, 80, 320, 32] }),
    ] });
    const id = `w:${win.number}:${win.pid}`;
    const control = { id: `${win.number}.${win.pid}.0.field`, role: "field", name: "Box", hint: " \uFEFFGrey words\u200b ", place: [40, 80, 320, 32] };
    return { world, win, id, control };
  }
  const direct = hintDesk();
  const r1 = run(direct.world, [{ mode: "step", window: direct.id, do: "type", control: direct.control, text: "hello", clear: false, enter: false, ways: ["direct"], seeMs: 2500 }]);
  assert.equal(r1.answers[0].ok, true, JSON.stringify(r1.answers[0]));
  assert.equal(r1.answers[0].value, "hello", "the grey text is empty; only the typed words come back");
  assert.equal(direct.win.children[0].text, "hello", "the hint is never kept as text");
  assert.equal(direct.world.state.enters.length, 0);
  const keys = hintDesk();
  const r2 = run(keys.world, [{ mode: "step", window: keys.id, do: "type", control: keys.control, text: "hi", clear: false, enter: false, ways: ["own"], seeMs: 2500 }]);
  assert.equal(r2.answers[0].ok, true, JSON.stringify(r2.answers[0]));
  assert.equal(r2.answers[0].value, "hi");
  assert.equal(keys.win.children[0].text, "hi", "keys never go in after the grey hint");
  const empty = hintDesk();
  const r3 = run(empty.world, [{ mode: "step", window: empty.id, do: "type", control: empty.control, text: "", clear: true, enter: false, ways: ["direct"], seeMs: 2500 }]);
  assert.equal(r3.answers[0].ok, true, JSON.stringify(r3.answers[0]));
  assert.equal(r3.answers[0].value, "");
  assert.equal(empty.win.children[0].text, "", "clearing a hint-only field empties it; the hint is not put back");
});
