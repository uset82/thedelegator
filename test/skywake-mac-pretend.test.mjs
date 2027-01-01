// SW20-17 — the agreement (docs/skywake.md) tried against the real macOS helper in the pretend Mac.
// No Mac is needed: test/skywake-mac-pretend.mjs runs lib/skywake/mac/skywake.js unchanged in Node.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMac, el, runHelper, runScript, readHelper } from "./skywake-mac-pretend.mjs";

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
  const win = world.window({ app: code, title: options.title ?? "Notes", at: [100, 80], size: [1200, 800], children: kids });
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
  // SW20-64: the dots and the ring are NSImages too (no CGColor): the arrow has a
  // frame, dots are 32x32 and the ring is 64x64.
  const arrow = panel.layers.find((l) => l.contents && l.contents.t === "NSImage" && l.frame) ?? null;
  const images = panel.layers.filter((l) => l.contents && l.contents.t === "NSImage" && l !== arrow);
  const tails = images.filter((l) => (l.contents.width ?? 0) <= 32);
  const ripple = images.find((l) => (l.contents.width ?? 0) > 32) ?? null;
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
test("the whole helper runs in Node: one line per job, in order, ASCII, ends on EOF", () => {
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

test("an accent and an emoji in a name come back as \\uXXXX on the wire and parse equal", () => {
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
  assert.throws(() => runScript(world, "ObjC.bindFunction('NoSuchNative', ['void *', []]); $.NoSuchNative()", []), /Unknown pretend macOS function: NoSuchNative/);
  const probe = runScript(world, `
    ObjC.import("stdlib");
    const boundReturn = ObjC.bindFunction("CGWindowListCopyWindowInfo", ["void *", ["unsigned int", "unsigned int"]]);
    const raw = $.CGWindowListCopyWindowInfo(0, 0);
    let rawError = null;
    try { ObjC.deepUnwrap(raw); } catch (e) { rawError = e.message; }
    ObjC.bindFunction("CGWindowListCopyWindowInfo", ["id", ["unsigned int", "unsigned int"]]);
    const asId = $.CGWindowListCopyWindowInfo(0, 0);
    const idList = ObjC.deepUnwrap(asId);
    const cast = ObjC.castRefToObject(raw);
    const castList = ObjC.deepUnwrap(cast);
    const mem = $.malloc(4);
    mem[0] = 258; const byte = mem[0];
    let memError = null;
    try { ObjC.unwrap(mem); } catch (e) { memError = e.message; }
    $.free(mem);
    module.exports = { boundReturn: boundReturn === undefined, rawError, idCount: idList.length, castCount: castList.length, byte, memError };
  `, []);
  const p = probe.exports;
  assert.equal(p.boundReturn, true, "ObjC.bindFunction returns undefined, as on a real Mac");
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

test("look names the exact window, never one with the same title", () => {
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
test("look: fields and buttons before text, most/more, hint-as-value is empty, disabled is on:false, key, secret has value null", () => {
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

test("look: a long name is cut at 200 and kept; a heading and its words are listed once", () => {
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

test("look: a window picture is a real PNG of the window even when covered", () => {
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

test("look: a minimised window is opened behind the front and minimised again; one that would take the front is not_allowed", () => {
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

test("an Electron page appears only after AXManualAccessibility is switched on", () => {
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
test("a user in the window stops the step before the pointer flies or anything is touched", () => {
  const { world, win, controls } = desk();
  world.setFront(CODE, win);
  world.userActs(CODE);
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "click", control: controls.save, pointer: POINTER, ways: ["direct", "own"], seeMs: 2500 }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(res.answers[0].reason, "user_active");
  assert.equal(win.children[1].presses, 0, "nothing may be touched");
  assert.equal(world.state.panels.length, 0, "the pointer must not fly before the user check");
});

test("the helper waits for the user's pause (waitQuietMs) and then does the step", () => {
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

test("click behind a cover: direct presses once, front stays; a program that jumps forward is put back and frontStayed is false", () => {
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
test("tick box: the new state shows after 400 ms; pressed once; reads on then off in two steps", () => {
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

test("tick box: unchanged at the seeMs deadline is failed, pressed once, no second way", () => {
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

test("seeMs is respected for a tick box: 150 ms gives up before the 400 ms tick", () => {
  const { world, win } = desk({ kids: [el("check", { name: "Send copy", place: [40, 130, 220, 24] })] });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "click", control: { id: `${win.number}.${win.pid}.0.check`, role: "check", name: "Send copy", place: [40, 130, 220, 24] }, ways: ["direct"], seeMs: 150 }]);
  assert.equal(res.answers[0].ok, false);
  // Its tick came by itself after the hands had given up, while they still watched for a program that
  // comes forward late. Pressed a second time it would be gone again.
  assert.equal(win.children[0].presses, 1);
  assert.equal(win.children[0].checked, 1);
});

test("a radio button already on needs no press", () => {
  const { world, win } = desk({ kids: [el("radio", { name: "Choice", place: [40, 130, 220, 24], value: 1 })] });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "click", control: { id: `${win.number}.${win.pid}.0.radio`, role: "radio", name: "Choice", place: [40, 130, 220, 24] }, ways: ["direct", "own"], seeMs: 400 }]);
  assert.equal(res.answers[0].value, "on");
  assert.equal(win.children[0].presses, 0);
  assert.equal(win.children[0].checked, 1);
});

// ---------------------------------------------------------------------------
// 6. Typing.
// ---------------------------------------------------------------------------
test("type direct: clear replaces, no clear appends, behind a cover, frontStayed true", () => {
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
  assert.deepEqual(res.answers.map((answer) => answer.letters), [7, 1]);
  assert.equal(win.children[0].text, "abc 123!");
  assert.equal(world.frontPid(), cover.pid);
});

test("type by own keys: unicode, focus first, readback waits up to seeMs", () => {
  const { world, win, controls } = desk({ field: { showDelayMs: 600 } });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "café 😀", clear: true, enter: false, ways: ["own"], seeMs: 2500 }]);
  assert.equal(res.answers[0].ok, true, JSON.stringify(res.answers[0]));
  assert.equal(res.answers[0].way, "own");
  assert.equal(res.answers[0].did, true);
  assert.equal(res.answers[0].value, "café 😀");
  assert.equal(res.answers[0].letters, 6);
  assert.equal(win.children[0].text, "café 😀");
  assert.ok(world.state.keys.length >= 1);
  assert.equal(win.children[0].shown, "café 😀");
});

test("type: a field that refuses focus gets no key at all (did false, nothing typed)", () => {
  const { world, win, controls } = desk({ field: { focusRefused: true } });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "abc", clear: true, enter: false, ways: ["own", "front"], seeMs: 800 }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(res.answers[0].did, false);
  assert.equal(res.answers[0].letters, 0);
  assert.equal(world.state.keys.length, 0);
  assert.equal(win.children[0].text, "");
});

test("never twice: a slow field is waited for, not typed a second time", () => {
  const { world, win, controls } = desk({ field: { showDelayMs: 1200 } });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "hello", clear: false, enter: false, ways: ["own", "front"], seeMs: 2500 }]);
  assert.equal(res.answers[0].ok, true, JSON.stringify(res.answers[0]));
  assert.equal(res.answers[0].did, true);
  assert.equal(win.children[0].text, "hello");
});

test("clear true in a field that cannot be selected writes nothing (no second text)", () => {
  const { world, win, controls } = desk({ field: { text: "keep", ignoreSelectAll: true } });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "new", clear: true, enter: false, ways: ["own"], seeMs: 500 }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(res.answers[0].did, false);
  assert.equal(win.children[0].text, "keep");
  assert.equal(world.state.events.filter((e) => e.kind === "type").length, 0, "no letter may be typed");
});

test("take back: only our own letters, and only when the field shows them gone does the next way type", () => {
  const type = (d, ways, more = {}) => run(d.world, [{ mode: "step", window: d.id, do: "type", control: d.controls.field,
    text: "hello", clear: true, enter: false, ways, seeMs: 400, ...more }]).answers[0];
  const typed = (d) => d.world.state.events.filter((e) => e.kind === "type").map((e) => e.text).join("");

  // The program completes the text, so the field holds something else than it should: ours comes out
  // again, and the answer says what stands there now.
  for (const way of ["direct", "own", "front"]) {
    const d = desk({ field: { addsAfter: " world" } });
    const a = type(d, [way]);
    assert.equal(a.did, false, `${way}: ${JSON.stringify(a)}`);
    assert.equal(a.reason, "failed", way); // `no_way` would say that nothing was touched
    assert.match(a.detail, /taken back/, way);
    assert.equal(a.letters, 5, way);
    assert.doesNotMatch(a.detail, /could not/, way);
    assert.equal(d.win.children[0].text, " world", way);
    assert.equal(a.value, " world", way);
  }

  // The program says yes to the order and keeps the text: no second way, or it would stand there twice.
  for (const ways of [["direct", "own"], ["own", "front"], ["front", "own"]]) {
    const d = desk({ field: { addsAfter: " world", keepsText: true } });
    const a = type(d, ways);
    assert.equal(a.ok, false, `${ways}: ${JSON.stringify(a)}`);
    assert.equal(a.reason, "failed", String(ways));
    assert.equal(a.way, ways[0], String(ways));
    assert.match(a.detail, /could not be taken back/, String(ways));
    assert.equal(d.win.children[0].text, "hello world", String(ways));
    assert.equal(a.value, "hello world", String(ways));
    assert.equal(typed(d), ways[0] === "direct" ? "" : "hello", String(ways));
  }

  // The same words stood there before, and the program took nothing: they are the user's.
  for (const clear of [false, true]) {
    const d = desk({ field: { text: "say hello", ignoresSet: true } });
    const a = type(d, ["direct"], { clear });
    assert.equal(a.ok, false, JSON.stringify(a));
    assert.equal(a.did, false, JSON.stringify(a));
    assert.equal(d.win.children[0].text, "say hello", `clear ${clear}`);
  }
});

test("take back: a text that shows late comes out where it was typed, never the user's own words", () => {
  // Every reading takes 6 ms here, so for some of these delays the text shows up just after the hands
  // have stopped waiting for it.
  for (const [text, at] of [["hello, ", 7], ["hello there", 0], ["", 0]]) {
    const once = text.slice(0, at) + "hello" + text.slice(at);
    let back = 0;
    for (let showDelayMs = 300; showDelayMs <= 700; showDelayMs += 4) {
      const d = desk({ code: { slowReadMs: 6 }, field: { text, showDelayMs } });
      const field = d.win.children[0];
      field.selection = { location: at, length: 0 };
      const a = run(d.world, [{ mode: "step", window: d.id, do: "type", control: d.controls.field, text: "hello",
        clear: false, enter: false, ways: ["own"], seeMs: 400 }]).answers[0];
      const said = JSON.stringify([showDelayMs, field.text, a]);
      const gone = a.reason === "no_way"; // so nothing may be left of it
      if (gone) back += 1;
      else if (!a.did) assert.match(a.detail, /could not be taken back/, said);
      assert.equal(field.text, gone ? text : once, said);
    }
    assert.ok(back > 0, `"${text}": at least one of them has to come late`);
  }
});

test("enter: left is true when the same field loses the text within 1.5 s; entered is true", () => {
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

test("enter: text that stays in the box gives left:false; a late leave (>1.5 s) is not proof either", () => {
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

test("entered is false when the text is in the field but Enter was never pressed for lack of focus", () => {
  const { world, win, controls } = desk({ field: { focusRefused: true } });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "hi", clear: true, enter: true, ways: ["direct"], seeMs: 2500 }]);
  assert.equal(res.answers[0].did, true, JSON.stringify(res.answers[0]));
  assert.equal(res.answers[0].entered, false);
  assert.equal(res.answers[0].left, false);
  assert.equal(win.children[0].text, "hi");
  assert.equal(world.state.enters.length, 0, "no Enter may be sent");
});

test("web editor: AXValue shows the text but the page does not see it; Enter sends nothing; keys work", () => {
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
test("press: a text-changing key must change the text; other keys say sent, not seen", () => {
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

test("scroll: moves the biggest scrollable thing; nothing at the end is ok with did:false and a reason", () => {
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
test("open: a fresh program with args and target; window is w:number:pid; started true; front stays", () => {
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

test("open: an already-running browser hands off to the old process 800 ms later; its switches and target reach the new window; started false", () => {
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

test("open: a program that is not installed is failed with a detail; a program that takes the front is put back", () => {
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

test("open: program names compare without case, spaces or dashes", () => {
  const { world } = openWorld({ name: "Visual Studio Code", pid: 4421 });
  const res = run(world, [{ mode: "open", program: "visualstudiocode", waitMs: 2000 }]);
  assert.equal(res.answers[0].ok, true, JSON.stringify(res.answers[0]));
});

test("open: an already-running program ignores --args; the folder opens as a document in a new window", () => {
  const { world, app, cover } = openWorld({ running: true });
  const old = world.window({ app, title: "Old note", at: [160, 120], size: [900, 640], front: false });
  const res = run(world, [{ mode: "open", program: "Notes", args: ["--new-window"], target: "/tmp/project", waitMs: 2000 }]);
  const answer = res.answers[0];
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.started, false, "an already-running program is not started again");
  const wins = world.state.windows.filter((w) => w.app === app);
  assert.equal(wins.length, 2, "a new window of the running program appeared");
  const fresh = wins.find((w) => w !== old);
  assert.ok(fresh, "the new window is named, not the user's old one");
  assert.equal(answer.window, `w:${fresh.number}:${fresh.pid}`);
  assert.equal(fresh.pid, app.pid, "the new window belongs to the running process");
  assert.equal(fresh.openTarget, "/tmp/project", "the folder was handed over as a document");
  assert.deepEqual(Array.from(fresh.openArgs ?? []), [], "a running program ignores the switches after --args");
  const task = world.state.tasks.find((t) => t.path === "/usr/bin/open");
  assert.ok(task, "the helper used /usr/bin/open");
  const doc = task.args.indexOf("/tmp/project");
  const at = task.args.indexOf("--args");
  assert.ok(doc > 0, "the folder is a positional argument of open: " + JSON.stringify(task.args));
  assert.ok(at === -1 || doc < at, "the folder stands before --args, as a document: " + JSON.stringify(task.args));
  assert.equal(world.frontPid(), cover.pid, "the user's front stayed");
});

test("open: a fresh program gets the folder as a document and its switches only behind --args", () => {
  const { world, app } = openWorld();
  const res = run(world, [{ mode: "open", program: "Notes", args: ["--new-window", "-NSFoo", "bar"], target: "/tmp/project", waitMs: 2000 }]);
  const answer = res.answers[0];
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.started, true);
  const opened = world.state.windows.find((w) => w.app === app);
  assert.ok(opened, "a window of the program was opened");
  assert.equal(opened.openTarget, "/tmp/project", "the folder comes as a document, not after --args");
  assert.deepEqual(Array.from(opened.openArgs ?? []), ["--new-window", "-NSFoo"], "the program's own switches stay behind --args");
  const task = world.state.tasks.find((t) => t.path === "/usr/bin/open");
  assert.ok(task, "the helper used /usr/bin/open");
  const at = task.args.indexOf("--args");
  const doc = task.args.indexOf("/tmp/project");
  assert.ok(at > 0, "the switches come after --args: " + JSON.stringify(task.args));
  assert.ok(doc > 0 && doc < at, "the folder is a positional document before --args: " + JSON.stringify(task.args));
  assert.deepEqual(Array.from(task.args.slice(at + 1)), ["--new-window", "-NSFoo", "bar"], "only the program's switches follow --args");
});

test("open: a program that opens no window is window_closed, not ok with window null", () => {
  const { world } = openWorld({ onOpen: () => null });
  const res = run(world, [{ mode: "open", program: "Notes", target: "/tmp/project", waitMs: 600 }]);
  const answer = res.answers[0];
  assert.equal(answer.ok, false, "no window at all is not a success: " + JSON.stringify(answer));
  assert.equal(answer.reason, "window_closed", "the reason is window_closed, as on Linux: " + JSON.stringify(answer));
  assert.match(answer.detail, /no window/i);
});

test("open: a running program with no document opens no new window (the pretend Mac follows macOS here)", () => {
  const { world, app } = openWorld({ running: true });
  const old = world.window({ app, title: "Old note", at: [160, 120], size: [900, 640], front: false });
  const res = run(world, [{ mode: "open", program: "Notes", args: ["--new-window"], waitMs: 500 }]);
  const answer = res.answers[0];
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.started, false);
  assert.equal(answer.window, `w:${old.number}:${old.pid}`, "the program's existing window is named");
  assert.equal(world.state.windows.filter((w) => w.app === app).length, 1, "no new window appeared: a running program ignores --args");
});

// ---------------------------------------------------------------------------
// 9. Front way, hung program, safety.
// ---------------------------------------------------------------------------
test("front way: borrows the front for one step, gives it back, frontStayed false and gaveBack true", () => {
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

test("front way: a program the system keeps in the background gives not_in_front and sends no key", () => {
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

test("slow program: a look that runs over its own timeoutMs is too slow, not hung; a longer timeoutMs reads it all", () => {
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

test("slow program: a look whose program stops answering for its name is named hung, before timeoutMs", () => {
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

test("slow program: a step is given up at its own timeoutMs, named too slow, and types nothing", () => {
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

test("slow program: a step whose program stops answering for its name is named hung and sends no key", () => {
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

test("unreadable text: look gives null for a field whose AXValue can't be read; a real '' and a hint-only field stay ''", () => {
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

test("unreadable text: Enter sent and the box unreadable afterwards gives left:false and value:null (no proof it left)", () => {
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

test("unreadable text: backspace sent, the box unreadable afterwards: did true with 'sent, not seen' (no change claimed)", () => {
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

test("unreadable text: a direct Enter re-reads after Enter: empty when it left and can be read, null when it can't", () => {
  // ways ["direct"] is the Mac's first try: after AXConfirm the answer is what stands in the field
  // now (docs/skywake.md: value is what stands in the field afterwards; a field whose text can't be
  // read has the value null), never the text from before Enter.
  const left = desk();
  const r1 = run(left.world, [{
    mode: "step", window: `w:${left.win.number}:${left.win.pid}`, do: "type", control: left.controls.field, text: "hello",
    clear: true, enter: true, ways: ["direct"], seeMs: 2500, quietMs: 100, waitQuietMs: 0, timeoutMs: 15000,
  }]);
  const a = r1.answers[0];
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.did, true);
  assert.equal(a.entered, true, "Enter was accepted by the field");
  assert.equal(a.left, true, "the line left the readable box");
  assert.equal(a.value, "", "the box is empty now: value is '', not the old text");
  assert.equal(left.win.children[0].text, "", "the text left the box in the model");

  const unread = desk();
  unread.win.children[0].props.onEnter = (node) => { node.valueError = true; };
  const r2 = run(unread.world, [{
    mode: "step", window: `w:${unread.win.number}:${unread.win.pid}`, do: "type", control: unread.controls.field, text: "hello",
    clear: true, enter: true, ways: ["direct"], seeMs: 2500, quietMs: 100, waitQuietMs: 0, timeoutMs: 15000,
  }]);
  const b = r2.answers[0];
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.did, true);
  assert.equal(b.entered, true, "Enter was accepted");
  assert.equal(b.left, false, "an unreadable box is no proof that the text left");
  assert.equal(b.value, null, "the text can't be read afterwards: null, not the old text");
  assert.equal(unread.win.children[0].text, "", "the text did leave the box in the model");
});

test("a stop file in the middle of typing gives stopped, before the whole text", () => {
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

test("a window that closes mid-text gives window_closed and no more letters", () => {
  for (const way of ["own", "front"]) {
    const { world, win, box, step } = frontDesk();
    let closed = null;
    midText(world, box, () => { closed = world.now(); world.closeWindow(win); });
    const answer = step({ ways: [way], text: "b".repeat(120) });
    assert.equal(answer.ok, false, way);
    assert.equal(answer.reason, "window_closed", `${way}: ${JSON.stringify(answer)}`);
    const after = world.state.keys.filter((key) => key.at > closed).length;
    assert.ok(closed !== null && after <= 1, `${way}: ${after} keys although the window was closed`);
    const sent = world.state.events.filter((event) => event.kind === "type").length;
    assert.ok(sent > 0 && sent < 120, way);
    assert.equal(answer.letters, sent, way);
  }
});

test("the user comes into the window mid-text: user_active and not the whole text", () => {
  const { world, win, controls } = desk();
  world.after(8, () => world.userActs(CODE));
  const text = "c".repeat(120);
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text, clear: true, enter: false, ways: ["own"], seeMs: 2500, quietMs: 500 }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(res.answers[0].reason, "user_active");
  assert.ok(world.state.keys.length < 120);
  assert.ok(win.children[0].text.length < 120);
});

test("keys land in the control that has focus there: another window's draft stays untouched", () => {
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

test("never the password: look and step expose nothing of it and type/click refuse it; no key is sent", () => {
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

test("no_way: a field that rejects filling and allows no other way gives no_way", () => {
  const { world, win, controls } = desk({ field: { rejectSet: true } });
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "abc", clear: true, enter: false, ways: ["direct"], seeMs: 800 }]);
  assert.equal(res.answers[0].ok, false);
  assert.equal(res.answers[0].reason, "no_way");
  assert.equal(win.children[0].text, "");
});

// ---------------------------------------------------------------------------
// 10. The pointer's path.
// ---------------------------------------------------------------------------
test("fly: the pointer lands at the control centre; it belongs to the target window; reduced motion does not fly", () => {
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

test("pointer path: from [x,y] is the starting point, tail.width is used, press shrinks, ripple reaches radius, rest hides the tail, fade hides all", () => {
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

test("hint rule: control.hint of the step is the field's hint when the field names none; ends don't count; a hint is never written", () => {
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

// ---------------------------------------------------------------------------
// The front window belongs to the user (docs/skywake.md: "Give back only what the step itself
// took" and "Your hands win").
// ---------------------------------------------------------------------------

const MAIL = 4414;
/** The user is in Cover. Mail is where they may go, Code is the program of the step. */
function frontDesk(more = {}) {
  const made = desk({ ...more, kids: [
    el("field", { name: "Note", hint: "Type here", place: [40, 80, 320, 32], key: "note" }),
    el("button", { name: "Save", place: [380, 80, 90, 32], key: "save" }),
  ] });
  const { world, win, controls, id } = made;
  world.addApp({ name: "Mail", pid: MAIL });
  world.window({ app: "Mail", title: "Mail", at: [150, 120], size: [700, 500] });
  world.setFront(COVER);
  const seen = world.state.fronts;
  seen.length = 0; // from here on
  /** How often a program came to the front, and how long it stood there altogether. */
  const came = (pid) => seen.filter(([, who]) => who === pid).length;
  const stood = (pid) => seen.reduce((sum, [at, who], i) => sum + (who === pid ? (seen[i + 1]?.[0] ?? world.now()) - at : 0), 0);
  const step = (more) => run(world, [{ mode: "step", window: id, do: "type", control: controls.field, text: "hello", clear: true, enter: false, ways: ["own"], seeMs: 2500, quietMs: 100, waitQuietMs: 500, timeoutMs: 15000, ...more }]).answers[0];
  const open = (program) => run(world, [{ mode: "open", program, args: [], target: "note.txt", waitMs: 2000 }]).answers[0];
  return { ...made, box: win.children[0], seen, came, stood, step, open };
}
/** Says "now" once, as soon as more than 20 letters stand in the box. */
const midText = (world, box, then) => {
  let done = false;
  for (let t = 0; t < 12000; t += 5) world.after(t, () => { if (!done && box.text.length > 20) { done = true; then(); } });
};

test("front: the user goes to another program during a step or an open; it stays in front and frontStayed is true", () => {
  const own = frontDesk();
  own.world.after(60, () => own.world.userActs(MAIL));
  const typed = own.step({ text: "a".repeat(400) });
  assert.equal(own.world.frontPid(), MAIL);
  assert.equal(typed.frontStayed, true);
  assert.equal(own.box.text.length, 400);
  assert.equal(own.came(CODE), 0);

  const direct = frontDesk();
  direct.box.props.onEnter = () => direct.world.userActs(MAIL);
  const entered = direct.step({ ways: ["direct"], enter: true });
  assert.equal(entered.ok, true, JSON.stringify(entered));
  assert.equal(direct.world.frontPid(), MAIL);
  assert.equal(entered.frontStayed, true);

  const opening = frontDesk();
  opening.world.addApp({ name: "Notes", pid: 4420, running: false });
  opening.world.after(30, () => opening.world.userActs(MAIL));
  const opened = opening.open("Notes");
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opening.world.frontPid(), MAIL);
  assert.equal(opened.frontStayed, true);
});

test("front way: the user goes to another program: user_active, no more keys, and the front isn't taken a second time", () => {
  const { world, box, step, stood } = frontDesk();
  let letters = null;
  midText(world, box, () => { letters = box.text.length; world.userActs(MAIL); });
  const answer = step({ ways: ["front"], text: "b".repeat(400) });
  assert.equal(answer.reason, "user_active", JSON.stringify(answer));
  assert.equal(world.frontPid(), MAIL);
  assert.equal(answer.frontStayed, false, "the step did take the front");
  assert.equal(answer.gaveBack, true, "a window of the user is in front");
  assert.ok(letters !== null && box.text.length <= letters + 1, `no more keys: ${letters} letters, then ${box.text.length}`);

  // The user leaves before the window is there: it isn't brought forward for a second try.
  const early = frontDesk();
  early.code.refusesFront = true;
  early.world.after(100, () => { early.code.refusesFront = false; early.world.userActs(MAIL); });
  const never = early.step({ ways: ["front"] });
  assert.equal(never.reason, "user_active", JSON.stringify(never));
  assert.equal(early.came(CODE), 0);
  assert.equal(early.box.text, "");
  assert.ok(stood(CODE) > 0);
});

test("front: a program that comes forward by itself goes back within 0.3 seconds and frontStayed is false: on Enter, 0.7 seconds later, while the user types letters, and one just opened", () => {
  const jumps = {
    "on Enter": (world) => world.setFront(CODE),
    "0.7 seconds later": (world) => world.after(700, () => world.setFront(CODE)),
    // Letters are no click: the user types on in their own window.
    "while the user types letters": (world) => {
      for (let t = 0; t <= 400; t += 50) world.after(t, () => world.userActs(null, { input: "key" }));
      world.after(120, () => world.setFront(CODE));
    },
    // A click that led somewhere else has nothing to do with this window.
    "after the user went to Mail": (world) => { world.userActs(MAIL, { input: "click" }); world.after(400, () => world.setFront(CODE)); },
    "half a second after a click in their own window": (world) => { world.userActs(COVER, { input: "click" }); world.after(500, () => world.setFront(CODE)); },
    // The program is slow to answer, so the look comes late: 1 second after that click.
    "while the program doesn't answer": (world) => {
      const code = world.app("Code");
      code.slowReadMs = 1100;
      world.after(30, () => world.userActs(COVER, { input: "click" }));
      world.after(1000, () => { code.slowReadMs = 0; world.setFront(CODE); });
    },
  };
  for (const [name, jump] of Object.entries(jumps)) {
    const { world, box, step, came, stood } = frontDesk();
    box.props.onEnter = () => jump(world);
    const answer = step({ enter: true });
    world.advance(1500);
    assert.equal(answer.left, true, `${name}: ${JSON.stringify(answer)}`);
    assert.equal(world.frontPid(), name.includes("Mail") ? MAIL : COVER, name);
    assert.equal(answer.frontStayed, false, name);
    assert.ok(came(CODE) > 0 && stood(CODE) <= 300, `${name}: it came ${came(CODE)} times and stood in front for ${stood(CODE)} ms`);
  }
  const { world, open, came, stood } = frontDesk();
  world.addApp({ name: "Notes", pid: 4420, running: false, takesFrontOnOpen: true });
  world.after(1, () => world.userActs(MAIL));
  const opened = open("Notes");
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(world.frontPid(), MAIL, "the window from right before is back, not the one from the start");
  assert.equal(opened.frontStayed, false);
  assert.ok(came(4420) > 0 && stood(4420) <= 300);

  const later = frontDesk();
  later.world.addApp({ name: "Notes", pid: 4420, running: false, onOpen: (w, app) => {
    const page = w.window({ app, title: "Notes", front: false });
    w.after(900, () => w.setFront(app.pid));
    return page;
  } });
  assert.equal(later.open("Notes").frontStayed, false);
  assert.equal(later.world.frontPid(), COVER, "also 0.9 seconds after its window was there");
});

test("your hands win: the user brings the step's own window forward, with a click or with Cmd+Tab; it stays, user_active, frontStayed true", () => {
  for (const input of ["click", "switch"]) {
    const { world, box, step, seen } = frontDesk();
    let at = null;
    midText(world, box, () => { at = world.now(); world.userActs(CODE, { input }); });
    const answer = step({ text: "c".repeat(400), quietMs: 0 });
    world.advance(1500);
    assert.ok(at !== null, input);
    assert.equal(world.frontPid(), CODE, input);
    assert.equal(seen.some(([when, pid]) => when > at + 130 && pid === COVER), false, `${input}: nobody throws the user out`);
    assert.equal(answer.reason, "user_active", `${input}: ${JSON.stringify(answer)}`);
    assert.equal(answer.frontStayed, true, input);
    assert.ok(box.text.length < 400, `${input}: no more letters once the user is there`);
  }
  // During the way front, where it stands in front already.
  const { world, box, step } = frontDesk();
  midText(world, box, () => world.userActs(CODE, { input: "click" }));
  const answer = step({ ways: ["front"], text: "d".repeat(400) });
  assert.equal(answer.reason, "user_active", JSON.stringify(answer));
  assert.equal(answer.detail, "The user came to this window.");
  assert.equal(answer.gaveBack, false, "the user is in this window, so nothing was given back");
  assert.equal(world.frontPid(), CODE);
  assert.ok(box.text.length < 400);
});

test("your hands win: the user clicks into the step's window and goes on to another one: no letter and no Enter lands there", () => {
  // With real keys not even after 1 ms. The way own writes only into its own window, so there a visit counts that a hand can make.
  for (const [way, gap] of [["front", 1], ["front", 40], ["front", 120], ["front", 400], ["own", 80], ["own", 120], ["own", 400]]) {
    const { world, box, step } = frontDesk();
    const mail = world.window({ app: "Mail", title: "Letter", at: [150, 120], size: [700, 500], children: [el("field", { name: "Letter", place: [60, 60, 320, 32], text: "draft" })] });
    world.focus(mail.children[0]);
    world.setFront(COVER);
    let letters = null;
    midText(world, box, () => {
      letters = box.text.length;
      world.userActs(CODE, { input: "click" });
      world.after(gap, () => world.userActs(MAIL, { input: "click" }));
    });
    const answer = step({ ways: [way], text: "e".repeat(400), enter: true, quietMs: 0 });
    world.advance(1500);
    const name = `${way}, gone again after ${gap} ms: ${letters} letters, then ${box.text.length}, ${JSON.stringify(answer)}`;
    assert.equal(answer.reason, "user_active", name);
    assert.equal(world.frontPid(), MAIL, name);
    assert.equal(mail.children[0].text, "draft", name);
    assert.equal(world.state.enters.length, 0, name);
    assert.ok(letters !== null && box.text.length <= letters + 1, name);
  }
});

test("open in the program the user works in: their own window goes above the new one again", () => {
  const { world, open } = frontDesk();
  const chrome = world.addApp({ name: "Google Chrome", pid: 4430, bundleId: "com.google.Chrome", binary: "Google Chrome",
    onOpen: (w, app) => { const page = w.window({ app, title: "Form", at: [80, 60], size: [900, 600] }); w.setFront(app.pid, page); return page; } });
  world.window({ app: chrome, title: "Tickets", at: [60, 50], size: [900, 600] });
  const theirs = world.window({ app: chrome, title: "Mine", at: [70, 55], size: [900, 600] });
  world.setFront(chrome.pid, theirs);
  const opened = open("Google Chrome");
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(world.byId(opened.window).title, "Form");
  assert.equal(world.frontWindow().title, "Mine", "the user's next letters go where they were");
  assert.equal(opened.frontStayed, false);
});

test("type without a field and without text, only front: the window stands in front for seeMs, no key", () => {
  const { world, box, step, stood } = frontDesk();
  const answer = step({ control: null, text: "", clear: false, ways: ["front"], seeMs: 1200 });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.gaveBack, true);
  assert.equal(world.frontPid(), COVER);
  assert.ok(stood(CODE) >= 1200 && stood(CODE) < 1700, `it stood in front for ${stood(CODE)} ms`);
  assert.equal(box.text, "");
  assert.equal(world.state.events.filter((e) => /^(key|type)/.test(e.kind)).length, 0, "no key anywhere");
});

test("a minimised window opens although the user changes programs just then, and one the user came to isn't minimised again", () => {
  const { world, win, step } = frontDesk();
  world.setMinimised(win, true);
  world.after(20, () => world.userActs(MAIL));
  const answer = step({});
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(world.frontPid(), MAIL);
  assert.equal(win.minimised, true, "as it was before");

  const looked = frontDesk();
  looked.world.setMinimised(looked.win, true);
  midText(looked.world, looked.box, () => looked.world.userActs(CODE, { input: "click" }));
  const stopped = looked.step({ text: "e".repeat(400) });
  assert.equal(stopped.reason, "user_active", JSON.stringify(stopped));
  assert.equal(looked.win.minimised, false, "the user is looking at it");

  // Also when they have gone on to Mail before the helper ends.
  const went = frontDesk();
  went.world.setMinimised(went.win, true);
  midText(went.world, went.box, () => {
    went.world.userActs(CODE, { input: "click" });
    went.world.after(60, () => went.world.userActs(MAIL));
  });
  const job = { mode: "step", window: went.id, do: "type", control: went.controls.field, text: "g".repeat(400), clear: true, enter: false, ways: ["own"], seeMs: 2500, quietMs: 100, waitQuietMs: 500, timeoutMs: 15000 };
  const [first] = run(went.world, [job, { ...job, text: "ok" }]).answers;
  assert.equal(first.reason, "user_active", JSON.stringify(first));
  assert.equal(went.world.frontPid(), MAIL);
  assert.equal(went.win.minimised, false, "the user had it open");
});

test("give the front back: also where macOS refuses the first way, and not when the user has quit their program", () => {
  const newer = frontDesk();
  newer.world.app("Cover").refusesActivate = true;
  newer.box.props.onEnter = () => newer.world.setFront(CODE);
  const answer = newer.step({ enter: true });
  assert.equal(newer.world.frontPid(), COVER, JSON.stringify(answer));
  assert.equal(answer.frontStayed, false);
  assert.ok(newer.stood(CODE) <= 300, `it stood in front for ${newer.stood(CODE)} ms`);

  // macOS itself puts the next program in front then. That is no jump of ours, and nobody to go back to.
  const gone = frontDesk();
  midText(gone.world, gone.box, () => {
    gone.world.app("Cover").running = false;
    gone.world.closeWindow(gone.cover);
    gone.world.setFront(CODE);
  });
  const typed = gone.step({ text: "f".repeat(400) });
  assert.equal(typed.ok, true, JSON.stringify(typed));
  assert.equal(typed.frontStayed, true);
  assert.equal(gone.world.frontPid(), CODE);
  assert.equal(gone.box.text.length, 400);
});

// ---------------------------------------------------------------------------
// A look right before every single key (docs/skywake.md, "Keys only go where the text belongs").
// ---------------------------------------------------------------------------

/** About what these calls take on a Mac, so that the user can also come between a look and its key. */
const COSTS = { AXUIElementCopyAttributeValue: 1, CGEventPostToPid: 1, CGWindowListCopyWindowInfo: 2 };

/** Code has a second window with words of the user in it. */
function twoWindows(more = {}) {
  const made = frontDesk(more);
  const { world, code, win } = made;
  const other = world.window({ app: code, title: "Other", at: [140, 120], size: [900, 600], children: [el("field", { name: "Draft", place: [40, 80, 320, 32], text: "my words" })] });
  other.focusedNode = other.children[0];
  world.setFront(CODE, win); // this one stays the main window
  world.setFront(COVER);
  world.state.fronts.length = 0;
  return { ...made, other };
}
/** How many keys and letters arrived there. */
const keysIn = (world, where) => world.state.events.filter((e) => /^(key|type)/.test(e.kind) && where(e)).length;

test("keys: every letter is a key of its own, addressed to the program; accents, emoji and line breaks arrive whole", () => {
  const text = "Olá, ça va? 你好 😀\nline two -";
  for (const way of ["own", "front"]) {
    const { world, box, step } = frontDesk();
    const answer = step({ ways: [way], text });
    assert.equal(answer.did, true, `${way}: ${JSON.stringify(answer)}`);
    assert.equal(box.text, text, way);
    assert.equal(answer.letters, [...text].length, way);
    assert.deepEqual(world.state.events.filter((e) => e.kind === "type").map((e) => e.text), [...text], way);
    assert.equal(world.state.events.some((e) => e.kind === "to-whoever-is-in-front"), false, way);
  }
});

test("keys: the user goes to the program's other window at any moment: at most the one key on its way lands there, and they stay", () => {
  const go = (way, act) => {
    const made = twoWindows({ world: { costs: COSTS } });
    const { world, box, other, step } = made;
    const began = world.now();
    box.text = box.shown = "old";
    act?.(world, other);
    const answer = step({ ways: [way], text: "hey", enter: true, quietMs: 0 });
    return { world, other, answer, keys: world.state.events.filter((e) => /^(key|type)/.test(e.kind)).map((e) => e.at - began) };
  };
  for (const way of ["front", "own"]) {
    const { keys } = go(way); // when nobody does anything
    for (const [input, early] of [["click", 0], ["switch", 120]]) { // Cmd+` and Cmd+Tab take 0.12 seconds here
      let onItsWay = 0;
      for (let at = Math.max(0, keys[0] - 15 - early); at <= keys.at(-1) + 15 - early; at += 1) {
        const { world, other, answer } = go(way, (w, window) => w.after(at, () => w.userActs(CODE, { input, window })));
        world.advance(1500);
        const theirs = keysIn(world, (e) => e.node === other.children[0]);
        const name = `${way}, ${input} after ${at} ms: ${theirs} keys in their window, ${JSON.stringify(answer)}`;
        assert.ok(theirs <= 1, name);
        assert.equal(keysIn(world, (e) => e.pid !== CODE), 0, name);
        assert.ok(answer.ok || answer.reason === "user_active", name);
        assert.equal(world.frontWindow().title, "Other", name);
        onItsWay += theirs;
      }
      assert.ok(onItsWay > 0, `${way}, ${input}: some of them come between a look and its key`);
    }
  }
});

test("front way: the user stays where they last went, at any moment and also between two windows of one program", () => {
  /** They start in one window and go to another one. Null when they are there in the end. */
  const thrownOut = (start, goal, input, at) => {
    const { world, box, other, step } = twoWindows({ world: { costs: COSTS } });
    const windows = { Cover: [COVER, world.app("Cover").windows[0]], Other: [CODE, other], Mail: [MAIL, world.app("Mail").windows[0]] };
    box.text = box.shown = "old";
    world.setFront(...windows[start]);
    world.after(at, () => world.userActs(windows[goal][0], { input, window: windows[goal][1] }));
    const answer = step({ ways: ["front"], text: "hey", enter: true, quietMs: 0 });
    world.advance(1500);
    const title = world.frontWindow().title;
    const strays = keysIn(world, (e) => e.node !== box);
    return title === goal && strays <= 1 && (answer.ok || answer.reason === "user_active") ? null
      : `from ${start} to ${goal} with a ${input} after ${at} ms: ${title} is in front, ${strays} keys elsewhere, ${JSON.stringify(answer)}`;
  };
  for (const start of ["Cover", "Other"]) for (const goal of ["Cover", "Other", "Mail"]) for (const input of ["click", "switch"]) {
    // A click in the same millisecond as our own order comes too late. A little later it doesn't.
    for (let at = 0; at <= 330; at += 15) assert.equal(thrownOut(start, goal, input, at) && thrownOut(start, goal, input, at + 4), null);
  }
});

test("front way: the user goes somewhere right when our window comes forward or goes back: their hand wins", () => {
  const go = (start, act) => {
    const made = twoWindows({ world: { costs: COSTS, calls: true } });
    const { world, box, other, step } = made;
    const mail = world.app("Mail").windows[0], cover = world.app("Cover").windows[0];
    box.text = box.shown = "old";
    world.setFront(...(start === "Cover" ? [COVER, cover] : [CODE, other]));
    const began = world.now();
    act?.(world, { Mail: [MAIL, mail], Other: [CODE, other] });
    const answer = step({ ways: ["front"], text: "hey", enter: true, quietMs: 0 });
    const orders = world.state.calls.filter((call) => /^(AXFrontmost|AXRaise)$/.test(call.what)).map((call) => call.at - began);
    const fronts = world.state.fronts.map(([at]) => at - began);
    world.advance(1500);
    return { world, answer, orders, fronts };
  };
  for (const start of ["Cover", "Other"]) for (const goal of ["Mail", "Other"]) {
    if (start === goal) continue;
    const calm = go(start);
    assert.ok(calm.orders.length >= 2, "our own orders were written down");
    const [first, last] = [Math.min(...calm.orders), Math.max(...calm.orders, ...calm.fronts)];
    // Our window is asked to come up to three times, 0.15 seconds apart. At the end theirs comes back.
    for (const [what, from, to, most] of [["coming", first - 6, first + 6, 0], ["the second time", first + 146, first + 160, 0], ["going back", last - 8, last + 40, 1]]) {
      for (const input of ["click", "switch"]) {
        const thrownOut = [];
        for (let at = Math.max(from, input === "switch" ? 120 : 0); at <= to; at += 1) {
          const { world, answer } = go(start, (w, goals) => w.after(at - (input === "switch" ? 120 : 0), () => w.userActs(goals[goal][0], { input, window: goals[goal][1] })));
          if (world.frontWindow().title !== goal || !(answer.ok || answer.reason === "user_active")) thrownOut.push(at);
        }
        // Only a hand in the very same millisecond as our own order to go back can be missed.
        assert.ok(thrownOut.length <= most, `${what}, from ${start} to ${goal} with a ${input}: thrown out after ${thrownOut.join(", ")} ms (our orders: ${calm.orders.join(", ")}; back ${last})`);
      }
    }
  }
});

test("the user goes on to a third window of the step's program: that one comes back, not the one from before", () => {
  const { world, code, win, other, controls, step } = twoWindows();
  const third = world.window({ app: code, title: "Third", at: [180, 160], size: [700, 500], children: [el("field", { name: "Reply", place: [40, 80, 320, 32], text: "more words" })] });
  world.setFront(CODE, other);
  win.children[1].props.onPress = () => {
    world.after(200, () => world.userActs(CODE, { input: "click", window: third }));
    world.after(700, () => world.setFront(CODE, win));
  };
  const pressed = step({ do: "click", control: { ...controls.save, id: `${win.number}.${win.pid}.1.button` }, ways: ["direct"] });
  assert.equal(pressed.ok, true, JSON.stringify(pressed));
  assert.equal(pressed.frontStayed, false);
  assert.equal(world.frontWindow().title, "Third");
});

// Whether the keyboard follows a window that is only raised differs from program to program.
for (const raiseOnlyOrders of [false, true]) test(`the user works in another window of the step's own program: it comes back, and ours never stays above it${raiseOnlyOrders ? " (the keyboard doesn't follow a raised window)" : ""}`, () => {
  const beside = () => {
    const made = twoWindows();
    made.code.raiseOnlyOrders = raiseOnlyOrders;
    made.world.setFront(CODE, made.other);
    return made;
  };
  const front = beside();
  const typed = front.step({ ways: ["front"], enter: true });
  assert.equal(typed.left, true, JSON.stringify(typed));
  assert.equal(typed.gaveBack, true);
  assert.equal(typed.frontStayed, false);
  assert.equal(front.world.frontWindow().title, "Other");
  assert.equal(front.code.focusedWindowNumber, front.other.number, "their window has the keyboard again");
  assert.equal(front.other.children[0].text, "my words");

  // Their window keeps the keyboard, so nothing can be typed behind it.
  const own = beside();
  assert.equal(own.step({ ways: ["own"] }).reason, "no_way");
  assert.equal(own.box.text, "");

  // Ours jumps above it: on the press, or 0.7 seconds later.
  for (const late of [0, 700]) {
    const { world, win, controls, step } = beside();
    win.children[1].props.onPress = () => world.after(late, () => world.setFront(CODE, win));
    const pressed = step({ do: "click", control: { ...controls.save, id: `${win.number}.${win.pid}.1.button` }, ways: ["direct"] });
    assert.equal(pressed.ok, true, `${late}: ${JSON.stringify(pressed)}`);
    assert.equal(world.frontWindow().title, "Other", `${late}`);
    assert.equal(pressed.frontStayed, false, `${late}`);
  }

  // A minimised one that can only open by coming to the front goes down again.
  const { world, win, code, step } = beside();
  code.minimiseNeedsFront = true;
  world.setMinimised(win, true);
  const closed = step({ ways: ["direct"] });
  assert.equal(closed.reason, "not_allowed", JSON.stringify(closed));
  assert.equal(world.frontWindow().title, "Other");
  assert.equal(win.minimised, true);
});

test("keys: right before every key stands the question which window has the keyboard, and between two letters nothing slow", () => {
  for (const [way, question] of [["own", "AXMainWindow"], ["front", "AXFocusedWindow"]]) {
    const { world, box, step } = frontDesk({ world: { calls: true } });
    box.text = box.shown = "old";
    const answer = step({ ways: [way], text: "hello", enter: true });
    assert.equal(answer.left, true, `${way}: ${JSON.stringify(answer)}`);
    const { calls } = world.state;
    const keys = calls.flatMap((call, i) => (call.name === "CGEventPostToPid" && call.what === "down" ? [i] : []));
    assert.equal(keys.length, 9, `${way}: Cmd, A, Backspace, five letters and Enter`);
    for (const [n, key] of keys.entries()) {
      const look = calls.slice(n ? keys[n - 1] + 1 : 0, key).filter(({ name }) => !["CFEqual", "CFRelease"].includes(name));
      assert.deepEqual([look.at(-1).name, look.at(-1).what], ["AXUIElementCopyAttributeValue", question], `${way}, key ${n + 1}`);
      assert.ok(look.some(({ name }) => name === "NSWorkspace.frontmostApplication"), `${way}, key ${n + 1}: who is in front`);
      if (n > 3 && n < 8) assert.ok(!look.some(({ name }) => name === "CGWindowListCopyWindowInfo"), `${way}, key ${n + 1}: no list of all windows`);
    }
  }
});

test("keys: a dialog that the program opens in the middle of the text gets none of its letters", () => {
  for (const way of ["own", "front"]) {
    const { world, code, box, step } = frontDesk({ world: { costs: COSTS } });
    let dialog = null;
    let letters = 0;
    midText(world, box, () => {
      letters = box.text.length;
      dialog = world.window({ app: code, title: "Save as", front: way === "front", children: [el("field", { name: "Name", text: "a.txt" })] });
      code.mainWindowNumber = dialog.number;
      world.focus(dialog.children[0]);
    });
    const answer = step({ ways: [way], text: "m".repeat(200) });
    assert.equal(answer.reason, "user_active", `${way}: ${JSON.stringify(answer)}`);
    assert.equal(answer.detail, way === "own" ? "Another window of that program has the keyboard now." : "The target window lost the front.");
    assert.ok(box.text.length <= letters + 1, `${way}: ${letters} letters, then ${box.text.length}`);
    assert.ok(keysIn(world, (e) => e.node === dialog.children[0]) <= 1, way);
  }
});

test("keys: the user is in the step's own window from the start and begins to type: our letters end there", () => {
  const { world, box, step } = frontDesk({ world: { costs: COSTS } });
  world.setFront(CODE);
  let letters = null;
  midText(world, box, () => {
    letters = box.text.length;
    for (let t = 0; t < 400; t += 40) world.after(t, () => world.userActs(null, { input: "key" }));
  });
  const answer = step({ ways: ["own"], text: "t".repeat(400) });
  assert.equal(answer.reason, "user_active", JSON.stringify(answer));
  assert.ok(letters !== null && box.text.length <= letters + 1, `${letters} letters, then ${box.text.length}`);
});

test("keys: a password field somewhere takes the keyboard in the middle of the text: no more letters", () => {
  for (const way of ["own", "front"]) {
    const { world, box, step } = frontDesk();
    let letters = null;
    midText(world, box, () => { letters = box.text.length; world.state.secureInput = true; });
    const answer = step({ ways: [way], text: "u".repeat(200) });
    assert.equal(answer.reason, "user_active", `${way}: ${JSON.stringify(answer)}`);
    assert.equal(answer.detail, "A secure password field has the keyboard.", way);
    assert.ok(letters !== null && box.text.length <= letters + 1, `${way}: ${letters} letters, then ${box.text.length}`);
  }
});

test("keys: the user leaves, and the program pulls itself to the front again at once: it is over all the same", () => {
  const count = { seen: 0, unseen: 0 };
  // Making the events takes time too: so they can be gone at one look and back at the next.
  const costs = { ...COSTS, CGEventCreateKeyboardEvent: 1 };
  for (const click of [true, false]) for (let later = 0; later < 5; later += 1) for (let gap = 1; gap <= 14; gap += 1) {
    const { world, box, step } = frontDesk({ world: { costs, calls: true } });
    let letters = null;
    midText(world, box, () => world.after(later, () => {
      letters = box.text.length;
      if (click) world.userActs(MAIL, { input: "click" });
      else world.setFront(MAIL);
      world.after(gap, () => world.setFront(CODE));
    }));
    const answer = step({ ways: ["front"], text: "v".repeat(60), enter: true });
    const when = `${click ? "a click, " : ""}away for ${gap} ms, ${later} ms later`;
    assert.notEqual(letters, null, when);
    // One look that finds somebody else in front is enough, however soon ours is back. A click
    // is known afterwards, too. Without one, and without a look in that time, nobody can know.
    const seen = world.state.calls.some((call) => call.name === "NSWorkspace.frontmostApplication" && call.what === MAIL);
    count[seen ? "seen" : "unseen"] += 1;
    if (seen || click) {
      assert.equal(answer.reason, "user_active", `${when}: ${JSON.stringify(answer)}`);
      assert.ok(box.text.length <= letters + 1, `${when}: ${letters} letters, then ${box.text.length}`);
    } else assert.equal(answer.left, true, `${when}: ${JSON.stringify(answer)}`);
  }
  assert.ok(count.seen >= 40 && count.unseen >= 10, JSON.stringify(count));
});

test("the user comes while a field takes its time to get the keyboard: nobody waits on, and the reason is the user", () => {
  const { world, box, step } = frontDesk({ world: { costs: COSTS } });
  box.focusRefused = true;
  world.after(400, () => world.userActs(MAIL, { input: "click" }));
  const answer = step({ ways: ["front"], text: "hello" });
  assert.equal(answer.reason, "user_active", JSON.stringify(answer));
  assert.ok(answer.ms < 900, `it took ${answer.ms} ms`);
  assert.equal(world.state.keys.length, 0);
});

test("keys: a program that stops answering in the middle of the text gets no more letters", () => {
  for (const way of ["own", "front"]) {
    const { world, code, box, step } = frontDesk();
    let letters = 0;
    midText(world, box, () => { letters = box.text.length; code.hung = true; });
    const answer = step({ ways: [way], text: "p".repeat(200) });
    assert.equal(answer.reason, "failed", `${way}: ${JSON.stringify(answer)}`);
    assert.equal(answer.detail, HUNG_TEXT, way);
    assert.equal(world.state.events.filter((e) => e.kind === "event-to-hung").length <= 2, true, way);
    assert.equal(box.text.length, letters, way);
  }
});

test("keys: a Mac without GetFrontProcess asks NSWorkspace, and the same rules hold", () => {
  const world = { missing: ["GetFrontProcess"], costs: COSTS };
  for (const way of ["own", "front"]) {
    const typed = frontDesk({ world }).step({ ways: [way], enter: true });
    assert.equal(typed.left, true, `${way}: ${JSON.stringify(typed)}`);
  }
  const gone = frontDesk({ world });
  let letters = 0;
  midText(gone.world, gone.box, () => { letters = gone.box.text.length; gone.world.userActs(MAIL); });
  const answer = gone.step({ ways: ["front"], text: "r".repeat(200) });
  assert.equal(answer.reason, "user_active", JSON.stringify(answer));
  assert.equal(gone.world.frontPid(), MAIL);
  assert.ok(gone.box.text.length <= letters + 1, `${letters} letters, then ${gone.box.text.length}`);
});

test("keys: a text too long for the step isn't begun, and the old words stay", () => {
  for (const way of ["own", "front"]) {
    const { world, box, step } = frontDesk();
    box.text = box.shown = "my old words";
    const answer = step({ ways: [way], text: "s".repeat(4000) });
    assert.equal(answer.reason, "failed", `${way}: ${JSON.stringify(answer)}`);
    assert.match(answer.detail, /^This text has 4000 letters, and only \d+ can be typed in the time of this step\. Nothing was typed\.$/, way);
    assert.equal(answer.value, "my old words", way);
    assert.equal(box.text, "my old words", way);
    assert.equal(world.state.keys.length, 0, way);
  }
});

test("keys: a line that wakes an IDE stands in front for about two seconds", () => {
  const { world, step, stood } = frontDesk({ world: { costs: COSTS } });
  const answer = step({ ways: ["front"], text: "w".repeat(150), enter: true });
  assert.equal(answer.left, true, JSON.stringify(answer));
  assert.equal(world.frontPid(), COVER);
  assert.ok(stood(CODE) <= 2500, `it stood in front for ${stood(CODE)} ms`);
});

// ---------------------------------------------------------------------------
// SW20-37 — a real Mac ended before its first answer: these hold the helper to
// answering status and its first windows job, and to reading jobs without poll(2).
// ---------------------------------------------------------------------------
test("status: the helper alone answers status (ready, or what is missing) and then its first windows job", () => {
  const okWorld = createMac();
  okWorld.addApp({ name: "Notes", pid: 4420, running: true });
  okWorld.window({ app: "Notes", title: "A note", at: [40, 50], size: [400, 300], front: true });
  const res = run(okWorld, [{ mode: "status" }, { mode: "windows" }]);
  assert.equal(res.answers[0].ok, true, JSON.stringify(res.answers[0]));
  assert.equal(res.answers[0].display, "mac");
  assert.equal(res.answers[0].ready, true);
  assert.deepEqual(res.answers[0].ways, ["direct", "own", "front"]);
  assert.deepEqual(res.answers[0].missing, []);
  assert.equal(res.answers[1].ok, true, JSON.stringify(res.answers[1]));
  assert.equal(res.answers[1].windows.length, 1);
  assert.equal(res.answers[1].windows[0].title, "A note");

  const blind = createMac({ trusted: false });
  blind.addApp({ name: "Notes", pid: 4420, running: true });
  const res2 = run(blind, [{ mode: "status" }, { mode: "windows" }]);
  assert.equal(res2.answers[0].ok, true, JSON.stringify(res2.answers[0]));
  assert.equal(res2.answers[0].ready, false);
  assert.equal(res2.answers[0].missing[0].id, "accessibility");
  assert.equal(res2.answers[1].ok, true, "windows still answers without trust: " + JSON.stringify(res2.answers[1]));

  const locked = createMac({ locked: true });
  locked.addApp({ name: "Notes", pid: 4423, running: true });
  const res3 = run(locked, [{ mode: "status" }, { mode: "windows" }]);
  assert.equal(res3.answers[0].ready, false);
  assert.equal(res3.answers[0].missing[0].id, "screen_locked");
  assert.equal(res3.answers[1].ok, true, "windows still answers while locked: " + JSON.stringify(res3.answers[1]));
});

test("stdin: with poll(2) missing the helper still reads every job (blocking read) and answers it", () => {
  const world = createMac({ missing: ["poll"] });
  world.addApp({ name: "Notes", pid: 4420, running: true });
  world.window({ app: "Notes", title: "A note", at: [40, 50], size: [400, 300], front: true });
  const res = run(world, [{ mode: "status" }, { mode: "windows" }, { mode: "windows" }], { gaps: [0, 0, 700] });
  for (const answer of res.answers) assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(res.answers[0].display, "mac");
  assert.equal(res.answers[1].windows.length, 1);
  assert.equal(res.answers[2].windows.length, 1, "the job that came 700 ms later was read too");
  assert.equal(res.stderr.includes("SkyWake macOS helper started."), true, res.stderr);
});

test("imports: frameworks the Mac refuses do not end the helper; status and the first windows job still answer", () => {
  const world = createMac({ failImports: ["Foundation", "AppKit", "ApplicationServices", "CoreGraphics", "QuartzCore", "ImageIO", "stdlib", "Carbon"] });
  world.addApp({ name: "Notes", pid: 4420, running: true });
  world.window({ app: "Notes", title: "A note", at: [40, 50], size: [400, 300], front: true });
  const res = run(world, [{ mode: "status" }, { mode: "windows" }]);
  assert.equal(res.answers[0].ok, true, JSON.stringify(res.answers[0]));
  assert.equal(res.answers[0].display, "mac");
  assert.equal(res.answers[1].ok, true, JSON.stringify(res.answers[1]));
  assert.equal(res.answers[1].windows[0].title, "A note");
});

test("stdlib: key events need no malloc (letters are NSData bytes); stdlib is only for the stdin poll, and a Mac that refuses it still types", () => {
  const { world, win, id, controls } = desk();
  const typed = run(world, [{ mode: "step", window: id, do: "type", control: controls.field, text: "hey", clear: true, enter: false, ways: ["own"], seeMs: 2500 }]).answers[0];
  assert.equal(typed.ok, true, JSON.stringify(typed) + " " + world.stderr);
  assert.equal(typed.did, true, JSON.stringify(typed));
  assert.equal(win.children[0].text, "hey");
  assert.equal(world.state.imported.has("stdlib"), true, "stdlib is imported for the poll buffer, and its malloc/free are bound like any C function");
  assert.equal(world.state.boundSpecs.get("malloc")?.[0], "void *", "malloc is bound with our own signature");
  assert.equal(world.state.boundSpecs.get("free")?.[0], "void", "free is bound with our own signature");

  const noStd = desk({ world: { failImports: ["stdlib"] } });
  const res = run(noStd.world, [{ mode: "step", window: noStd.id, do: "type", control: noStd.controls.field, text: "hey", clear: false, enter: false, ways: ["own"], seeMs: 2500 }]);
  const typedNoStd = res.answers[0];
  assert.equal(typedNoStd.ok, true, "a Mac that refuses stdlib still types: letters go as NSData bytes, not a malloc buffer: " + JSON.stringify(typedNoStd));
  assert.equal(typedNoStd.did, true, JSON.stringify(typedNoStd));
  assert.equal(noStd.win.children[0].text, "hey");
  assert.equal(noStd.world.state.imported.has("stdlib"), false, "the import was refused");
});

// SW20-60: a status job with calls: true names every system call the helper relies on,
// one line each, and goes on after an error. "compare: " lines are alternatives that
// were measured (the bridge's own typing, the attribute-name forms, typed Refs against
// AXValue, CFRelease on an id object, the keyboard layout); every other line is
// something the helper needs. On a real Mac the bridge's own typing gives raw pointers
// and handing one on ends the helper; the pretend Mac models that (see the crash test).
const PROBE_TITLE = "SkyWake Mac test target";
const PROBE_KIDS = () => [
  // Like the live fixture: the text fields have no AXTitle (AXTitle comes back as
  // an AXValueAXErrorType placeholder); the name is their AXDescription.
  el("field", { title: null, name: "Ask anything", description: "Ask anything", hint: "Ask anything", place: [40, 80, 320, 32] }),
  el("password", { title: null, name: "Password", description: "Password", hint: "Password", place: [40, 140, 320, 32], text: "s3cret pw" }),
  el("button", { name: "Send", description: "Send", place: [380, 80, 90, 32] }),
];
function probeDesk(worldOptions = {}) {
  const made = desk({ world: worldOptions, title: PROBE_TITLE, kids: PROBE_KIDS() });
  // The probe's window is the live fixture's: field "Ask anything", a secret field, button "Send".
  made.controls.field = { id: `${made.win.number}.${made.win.pid}.0.field`, role: "field", name: "Ask anything", place: [40, 80, 320, 32] };
  made.controls.button = { id: `${made.win.number}.${made.win.pid}.2.button`, role: "button", name: "Send", place: [380, 80, 90, 32] };
  return made;
}
const REQUIRED_LINES = [
  "IsSecureEventInputEnabled",
  "CGEventSourceSecondsSinceLastEventType",
  "CGEventSourceFlagsState",
  "CGWindowListCopyWindowInfo (helper readWindowList)",
  "CGSessionCopyCurrentDictionary (helper sessionLocked)",
  "AXUIElementCreateApplication",
  "AXUIElementSetMessagingTimeout",
  "AXUIElementCopyAttributeValue (helper axGet)",
  "AXUIElementCopyMultipleAttributeValues (helper axGetMany)",
  "AXWindows (helper axGetArray)",
  "isEqual (helper axEqual)",
  "test window: found by AXTitle",
  "test window: AXTitle",
  "test window: AXRole",
  "test window: AXChildren",
  "test window: AXPosition + AXSize (helper axPoint, axSize)",
  "test window: selected range (helper axSelectedRange)",
  "test window: field value (AXValue)",
  "test window: setting a value (AXValue)",
  "test window: button actions (helper axActions, axPerform)",
  "test window: a look through scanControls (field Ask anything, secret field, button Send, no [object ...])",
  "pointer: panel, arrow, dots, ring, one move above the test window, close",
  "CGEventCreateKeyboardEvent",
  "CGEventSetFlags",
  "CGEventKeyboardSetUnicodeString (NSData UTF-16)",
  "CGEventPostToPid (unused pid)",
  "keyboard layout: key code 0 and 12 (helper layoutCharacter)",
  "AXValueCreate with a range (NSData bytes, 2,3 comes back)",
  "picture size: a PNG the helper writes into the temporary folder and removes again",
  "CGPreflightScreenCaptureAccess says yes or no",
  "frontmostPid (helper)",
  "$.malloc bytes + poll",
  "rawWindows + readSession 200 times in a row",
];
const COMPARE_LINES = [
  "compare: functions the bridge exposed before binding",
  "compare: CGWindowListCopyWindowInfo through the bridge's own typing",
  "compare: CGSessionCopyCurrentDictionary through the bridge's own typing",
  "compare: AXUIElementCreateApplication through the bridge's own typing",
  "compare: AX attribute name as CFString",
  "compare: AX attribute name as NSString",
  "compare: AX attribute name as a plain string",
  'compare: AXValueGetValue with Ref("CGPoint")',
  'compare: AXValueGetValue with Ref("CGSize")',
  'compare: AXValueGetValue with Ref("CFRange")',
  "compare: AXValue description",
  "compare: AXValueCreate + AXValueGetValue (CFRange)",
  "compare: CFRelease on an id object",
];

test("status with calls: true tries every system call on its own; the helper's own calls are all right in the pretend Mac", () => {
  const { world } = probeDesk({ calls: true });
  const res = run(world, [{ mode: "status", calls: true }, { mode: "status" }]);
  const status = res.answers[0];
  assert.equal(status.ok, true, JSON.stringify(status) + " " + res.stderr);
  assert.equal(status.display, "mac");
  assert.equal(status.ready, true);
  assert.ok(Array.isArray(status.calls), "calls is a list: " + JSON.stringify(status.calls)?.slice(0, 120));
  assert.equal(status.of, status.calls.length, "of says how many lines there are");
  assert.equal(status.calls.length, REQUIRED_LINES.length + COMPARE_LINES.length, "one line for every call and every compare");
  for (const line of status.calls) {
    assert.equal(typeof line.name, "string", JSON.stringify(line));
    assert.equal(typeof line.ok, "boolean", JSON.stringify(line));
    assert.equal(typeof line.say, "string", JSON.stringify(line));
    assert.ok(line.name.length > 0 && line.name.length < 120, JSON.stringify(line));
    assert.ok(line.say.length > 0 && line.say.length < 600, JSON.stringify(line));
  }
  const names = status.calls.map((line) => line.name);
  for (const name of [...REQUIRED_LINES, ...COMPARE_LINES]) {
    assert.ok(names.includes(name), "the probe has a line for " + name);
  }
  assert.deepEqual([...names].sort(), [...REQUIRED_LINES, ...COMPARE_LINES].sort(), "no line is missing or new without a test");
  const wrongNeeded = status.calls.filter((line) => !line.ok && !line.name.startsWith("compare: "));
  assert.deepEqual(wrongNeeded.map((line) => `${line.name}: ${line.say}`), [], "every call the helper needs is right");
  for (const line of status.calls.filter((one) => one.name.startsWith("compare: "))) {
    if (line.name === "compare: AXValueCreate + AXValueGetValue (CFRange)") {
      // The old Ref way measures what GitHub's Mac showed: a filled Ref arrives as
      // 0,0. The needed line above is the new NSData-bytes way (2,3 comes back).
      assert.equal(line.ok, false, `${line.name}: ${line.say}`);
      assert.match(line.say, /location:0 length:0/, line.say);
      continue;
    }
    assert.equal(line.ok, true, `${line.name} works in the pretend Mac: ${line.say}`);
  }
  const says = status.calls.map((line) => line.say).join(" ");
  assert.match(says, /SkyWake Mac test target/, "the probe read the test program's own window");
  assert.equal(world.state.crash, null, "the helper did not hand a raw pointer on");
  assert.deepEqual(world.state.cfRetains, [], "the helper never calls CFRetain");
  assert.deepEqual(world.state.cfReleases, ["AXUIElement"], "only the compare line calls CFRelease, on an id object");
  assert.deepEqual(world.state.doubleReleases, [], "nothing was released twice in the 200-times line or anywhere else");
  const axOrder = (world.state.calls ?? []).filter((one) => /^AX/.test(one.name)).map((one) => one.name);
  assert.deepEqual(axOrder.slice(0, 3), ["AXUIElementCreateApplication", "AXUIElementSetMessagingTimeout", "AXUIElementCopyAttributeValue"],
    "testApp() only makes the app: the first AX call is the create, then the timeout line, then the read");
  assert.equal(res.answers[1].calls, undefined, "a plain status job has no calls list");
  assert.equal(res.answers[1].of, undefined, "a plain status job has no of");
  assert.equal(res.answers[1].ok, true);
  assert.equal(res.answers[1].display, "mac");
});

test("bind: the helper registers its own id/id* signatures for every call, also for names the bridge already offers", () => {
  const { world } = probeDesk();
  const res = run(world, [{ mode: "status", calls: true }]);
  assert.equal(res.answers[0].ok, true, JSON.stringify(res.answers[0]) + " " + res.stderr);
  const expected = {
    CGSessionCopyCurrentDictionary: ["id", []],
    CGWindowListCopyWindowInfo: ["id", ["unsigned int", "unsigned int"]],
    IsSecureEventInputEnabled: ["bool", []],
    CGEventSourceSecondsSinceLastEventType: ["double", ["int", "unsigned int"]],
    CGEventSourceFlagsState: ["unsigned long", ["int"]],
    CGEventCreateKeyboardEvent: ["id", ["id", "unsigned short", "bool"]],
    CGEventSetFlags: ["void", ["id", "unsigned long"]],
    CGEventKeyboardSetUnicodeString: ["void", ["id", "unsigned long", "void *"]],
    CGEventPostToPid: ["void", ["int", "id"]],
    CFRelease: ["void", ["id"]],
    AXUIElementCreateApplication: ["id", ["unsigned int"]],
    AXUIElementCopyAttributeValue: ["int", ["id", "id", "id*"]],
    AXUIElementCopyMultipleAttributeValues: ["int", ["id", "id", "unsigned int", "id*"]],
    AXUIElementSetAttributeValue: ["int", ["id", "id", "id"]],
    AXUIElementPerformAction: ["int", ["id", "id"]],
    AXUIElementCopyActionNames: ["int", ["id", "id*"]],
    AXUIElementSetMessagingTimeout: ["int", ["id", "float"]],
    AXValueGetValue: ["bool", ["id", "unsigned int", "void *"]],
    AXValueCreate: ["id", ["unsigned int", "void *"]],
  };
  for (const [name, spec] of Object.entries(expected)) {
    assert.deepEqual(world.state.boundSpecs.get(name), spec, name + " is bound with the helper's own signature");
  }
  const listed = res.answers[0].calls.find((line) => line.name === "compare: functions the bridge exposed before binding");
  for (const name of Object.keys(expected)) {
    assert.ok(listed.say.includes(name), "the bridge had " + name + " before binding");
  }
  // SW20-66: the preflight call is bound too (["bool", []]), but the bridge did
  // not offer it before binding.
  assert.deepEqual(world.state.boundSpecs.get("CGPreflightScreenCaptureAccess"), ["bool", []], "the preflight call is bound as a bool call");
  assert.equal(listed.say.includes("CGPreflightScreenCaptureAccess"), false, "the bridge did not have CGPreflightScreenCaptureAccess before binding");
});

test("the bridge's own typing gives raw pointers; handing one on ends the helper, as on a real Mac", () => {
  const world = createMac();
  const source = [
    "const raw = $.CGWindowListCopyWindowInfo(1, 0);",
    "ObjC.bindFunction('AXUIElementCopyAttributeValue', ['int', ['id', 'id', 'id*']]);",
    "const app = $.AXUIElementCreateApplication(1);",
    "const out = Ref();",
    "$.AXUIElementCopyAttributeValue(raw, 'AXRole', out);",
  ].join("\n");
  assert.throws(() => runScript(world, source, []), /SIGSEGV|raw pointer|handing/);
  assert.equal(world.state.crash, "handing a raw pointer to AXUIElementCopyAttributeValue");
  // Plain memory is fine to hand on: a malloc buffer goes to poll unchanged.
  const memory = createMac();
  assert.doesNotThrow(() => runScript(memory, [
    "ObjC.import('stdlib');",
    "ObjC.bindFunction('malloc', ['void *', ['unsigned long']]);",
    "ObjC.bindFunction('poll', ['int', ['void *', 'unsigned int', 'int']]);",
    "const fds = $.malloc(8);",
    "fds[4] = 1;",
    "$.poll(fds, 1, 0);",
    "$.free(fds);",
  ].join("\n"), []));
  assert.equal(memory.state.crash, null);
});

test("null is no id: a bound function given null/undefined in an id slot ends the helper, and $() is the nil the helper hands over", () => {
  for (const [label, literal] of [["null", "null"], ["undefined", "undefined"]]) {
    const world = createMac();
    const source = [
      "ObjC.bindFunction('CGEventCreateKeyboardEvent', ['id', ['id', 'unsigned short', 'bool']]);",
      "const event = $.CGEventCreateKeyboardEvent(" + literal + ", 0, true);",
    ].join("\n");
    assert.throws(() => runScript(world, source, []), /SIGSEGV|id slot/, label);
    assert.equal(world.state.crash, "CGEventCreateKeyboardEvent with " + label + " in its id slot");
  }
  const nilWorld = createMac();
  assert.doesNotThrow(() => runScript(nilWorld, [
    "const nil = $();",
    "if (!nil.isNil()) throw new Error('$() is not nil');",
    "ObjC.bindFunction('CGEventCreateKeyboardEvent', ['id', ['id', 'unsigned short', 'bool']]);",
    "const event = $.CGEventCreateKeyboardEvent(nil, 0, true);",
    "if (event.isNil()) throw new Error('no event was made');",
  ].join("\n"), []));
  assert.equal(nilWorld.state.crash, null);
  // The helper's own letters: every key event is made with $() as its source.
  const { world, id, controls } = desk();
  const typed = run(world, [{ mode: "step", window: id, do: "type", control: controls.field, text: "hi", clear: true, enter: false, ways: ["own"], seeMs: 2500 }]).answers[0];
  assert.equal(typed.ok, true, JSON.stringify(typed) + " " + world.stderr);
  assert.ok(world.state.keyEventSources.length >= 4, "key events were made: " + world.state.keyEventSources.join(", "));
  assert.deepEqual([...new Set(world.state.keyEventSources)], ["Nil"], "every key event source is $(), never a plain null: " + world.state.keyEventSources.join(", "));
});

test('SW20-62: AXValueGetValue answers true and leaves Ref("CGPoint") empty; the description holds the numbers', () => {
  const world = createMac();
  world.addApp({ name: "Code", pid: CODE });
  world.window({ app: "Code", title: "Notes", at: [100, 80], size: [1200, 800], children: [] });
  assert.doesNotThrow(() => runScript(world, [
    "ObjC.bindFunction('AXUIElementCreateApplication', ['id', ['unsigned int']]);",
    "ObjC.bindFunction('AXUIElementCopyAttributeValue', ['int', ['id', 'id', 'id*']]);",
    "ObjC.bindFunction('AXValueGetValue', ['bool', ['id', 'unsigned int', 'void*']]);",
    "const app = $.AXUIElementCreateApplication(4412);",
    "const wins = Ref(); $.AXUIElementCopyAttributeValue(app, 'AXWindows', wins);",
    "const win = wins[0].js[0];",
    "const pos = Ref(); $.AXUIElementCopyAttributeValue(win, 'AXPosition', pos);",
    "const point = Ref('CGPoint');",
    "const read = $.AXValueGetValue(pos[0], 1, point);",
    "if (read !== true) throw new Error('AXValueGetValue said ' + read);",
    "if (point[0] !== null) throw new Error('ref[0] was filled: ' + JSON.stringify(point[0]));",
    "const text = ObjC.unwrap(pos[0].description);",
    "if (!/x:100\\.000000 y:80\\.000000/.test(text)) throw new Error('description: ' + text);",
  ].join("\n"), []));
  assert.equal(world.state.crash, null);
});

test("SW20-62: longs of bridged objects are strings, and the end of input ends the helper", () => {
  const world = createMac();
  assert.doesNotThrow(() => runScript(world, [
    "ObjC.import('Foundation');",
    "const s = $.NSString.stringWithString('abc');",
    "if (typeof s.length !== 'string' || s.length !== '3') throw new Error('NSString.length: ' + typeof s.length + ' ' + s.length);",
    "const d = s.dataUsingEncoding($.NSUTF8StringEncoding);",
    "if (typeof d.length !== 'string' || d.length !== '3') throw new Error('NSData.length: ' + typeof d.length + ' ' + d.length);",
    "const a = $.NSMutableArray.array;",
    "a.addObject(s);",
    "if (typeof a.count !== 'string' || a.count !== '1') throw new Error('NSArray.count: ' + typeof a.count + ' ' + a.count);",
  ].join("\n"), []));
  assert.equal(world.state.crash, null);
  // At the end of input poll says ready and availableData is empty: the helper ends.
  const { world: deskWorld } = desk();
  const res = run(deskWorld, [{ mode: "status" }]);
  assert.equal(res.answers[0].ok, true, res.stderr);
  assert.equal(res.ended, true, "the helper read the end of input and ended");
});

test("SW20-62: kCGWindowIsOnscreen is missing for a window not ordered on screen, each program has an invisible layer-0 window before its real one, and windows still names the real front window", () => {
  const { world, win, cover } = desk();
  assert.doesNotThrow(() => runScript(world, [
    "ObjC.bindFunction('CGWindowListCopyWindowInfo', ['id', ['unsigned int', 'unsigned int']]);",
    "const all = ObjC.deepUnwrap($.CGWindowListCopyWindowInfo(0, 0));",
    "const shown = ObjC.deepUnwrap($.CGWindowListCopyWindowInfo(1, 0));",
    "const hidden = all.filter((w) => w.kCGWindowIsOnscreen === undefined);",
    "if (hidden.length < 2) throw new Error('expected an invisible window per program, got ' + hidden.length);",
    "if (hidden.some((w) => w.kCGWindowLayer !== 0)) throw new Error('invisible window not on layer 0');",
    "if (shown.some((w) => w.kCGWindowIsOnscreen !== true)) throw new Error('on-screen list misses kCGWindowIsOnscreen');",
    "if (all.some((w) => w.kCGWindowIsOnscreen === false)) throw new Error('kCGWindowIsOnscreen false must not be there');",
    "const realNumber = " + win.number + ";",
    "const real = all.find((w) => w.kCGWindowNumber === realNumber);",
    "if (!real || real.kCGWindowIsOnscreen !== true) throw new Error('real window flag: ' + JSON.stringify(real));",
    "const realIndex = all.findIndex((w) => w.kCGWindowNumber === realNumber);",
    "const hiddenBefore = all.slice(0, realIndex).some((w) => w.kCGWindowIsOnscreen === undefined && w.kCGWindowOwnerPID === real.kCGWindowOwnerPID);",
    "if (!hiddenBefore) throw new Error('no invisible window before the real one: ' + JSON.stringify(all.map((w) => [w.kCGWindowNumber, w.kCGWindowIsOnscreen])));",
  ].join("\n"), []));
  assert.equal(world.state.crash, null);
  const listed = run(world, [{ mode: "windows" }]).answers[0];
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.equal(listed.windows.length, 2, "the invisible windows are not listed: " + JSON.stringify(listed.windows));
  const coverRow = listed.windows.find((item) => item.window === "w:" + cover.number + ":" + cover.pid);
  const codeRow = listed.windows.find((item) => item.window === "w:" + win.number + ":" + win.pid);
  assert.equal(coverRow.inFront, true, "the cover is in front: " + JSON.stringify(coverRow));
  assert.equal(coverRow.onscreen, true, JSON.stringify(coverRow));
  assert.equal(codeRow.inFront, false, JSON.stringify(codeRow));
  assert.equal(codeRow.onscreen, true, JSON.stringify(codeRow));
});

test("calls: 0 answers only of; calls: n tries only line n and writes 'trying <name>' to stderr", () => {
  const { world } = probeDesk();
  const all = run(world, [{ mode: "status", calls: true }]).answers[0];
  const zero = run(world, [{ mode: "status", calls: 0 }]);
  assert.equal(zero.answers[0].ok, true, JSON.stringify(zero.answers[0]));
  assert.deepEqual(zero.answers[0].calls, [], "calls: 0 runs no line");
  assert.equal(zero.answers[0].of, all.calls.length, "calls: 0 still says how many lines there are");
  assert.ok(!zero.stderr.includes("trying "), "calls: 0 writes no trying line: " + zero.stderr.slice(0, 200));
  const pick = [1, 13, REQUIRED_LINES.length + 1, all.calls.length];
  const res = run(world, pick.map((n) => ({ mode: "status", calls: n })));
  for (let i = 0; i < pick.length; i += 1) {
    const answer = res.answers[i];
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.equal(answer.of, all.calls.length);
    assert.equal(answer.calls.length, 1, "only line " + pick[i]);
    const expected = all.calls[pick[i] - 1];
    assert.deepEqual(answer.calls[0], expected, "the same line as in calls: true");
    assert.ok(res.stderr.includes("trying " + expected.name), "stderr names the call before trying it: " + res.stderr.slice(-240));
  }
});

test("calls: true touches only the test program: a foreign window is not written, read or pressed, and not one AX call is made", () => {
  const { world, win, id } = desk({
    world: { calls: true },
    title: "My private notes",
    kids: [
      el("field", { name: "Draft", hint: "Type here", place: [40, 80, 320, 32], key: "note", text: "my private draft" }),
      el("button", { name: "Delete everything", place: [380, 80, 140, 32], key: "delete" }),
    ],
  });
  const res = run(world, [{ mode: "status", calls: true, window: id }]);
  const answer = res.answers[0];
  assert.equal(answer.ok, true, JSON.stringify(answer) + " " + res.stderr);
  assert.equal(win.children[0].text, "my private draft", "the foreign window's draft is untouched");
  assert.equal(win.children[1].presses, 0, "the foreign button was never pressed");
  assert.equal(world.state.pressed.filter((one) => one.pid === win.pid).length, 0, "no press in the foreign program");
  const axCalls = (world.state.calls ?? []).filter((one) => /^AX/.test(one.name));
  assert.deepEqual(axCalls.map((one) => one.name), [], "not one AX call was made");
  const text = JSON.stringify(answer.calls);
  for (const secret of ["My private notes", "my private draft", "Delete everything", "Draft"]) {
    assert.ok(!text.includes(secret), "the answer does not mention " + secret);
  }
  for (const line of answer.calls) {
    if (line.name.startsWith("test window:") || /AX/.test(line.name)) {
      assert.match(line.say, /no test (window|program)/, line.name + ": " + line.say);
    }
  }
  assert.deepEqual(world.state.cfReleases, [], "not even the compare line called CFRelease, since there was no test program");
  for (const name of [
    "IsSecureEventInputEnabled",
    "CGWindowListCopyWindowInfo (helper readWindowList)",
    "CGSessionCopyCurrentDictionary (helper sessionLocked)",
    "frontmostPid (helper)",
    "$.malloc bytes + poll",
    "rawWindows + readSession 200 times in a row",
  ]) {
    const line = answer.calls.find((one) => one.name === name);
    assert.ok(line && line.ok === true, name + ": " + JSON.stringify(line));
  }
  // With pid the program is known, but only a window whose AXTitle begins with
  // "SkyWake Mac test " counts: a foreign window of that same program is still
  // not written, read or pressed.
  const withPid = run(world, [{ mode: "status", calls: true, pid: CODE }]).answers[0];
  assert.equal(withPid.ok, true, JSON.stringify(withPid) + " " + res.stderr);
  assert.equal(win.children[0].text, "my private draft", "with pid too, the foreign draft is untouched");
  assert.equal(win.children[1].presses, 0, "with pid too, the foreign button was never pressed");
  const pidActions = (world.state.calls ?? []).filter((one) => /^AXUIElement(SetAttributeValue|PerformAction)$/.test(one.name));
  assert.deepEqual(pidActions.map((one) => one.name), [], "with pid too, nothing is written and no action is performed");
  for (const line of withPid.calls) {
    if (line.name.startsWith("test window:") || line.name.includes("field value") || line.name.includes("setting a value") || line.name.includes("button actions")) {
      assert.match(line.say, /no test window/, line.name + ": " + line.say);
    }
  }
  const pidText = JSON.stringify(withPid.calls);
  for (const secret of ["my private draft", "Delete everything"]) {
    assert.ok(!pidText.includes(secret), "with pid too, the answer does not mention " + secret);
  }
});

test("pid: the AX lines work from the test program's pid even when the window list gives nothing, and the window is chosen by AXTitle", () => {
  const { world, win } = probeDesk({ idNothing: ["CGWindowListCopyWindowInfo"] });
  const res = run(world, [{ mode: "status", calls: true, pid: CODE }]);
  const answer = res.answers[0];
  assert.equal(answer.ok, true, JSON.stringify(answer) + " " + res.stderr);
  assert.equal(answer.display, "mac");
  const get = (name) => answer.calls.find((one) => one.name === name);
  assert.equal(get("CGWindowListCopyWindowInfo (helper readWindowList)").ok, false, "the window list gave nothing");
  for (const name of [
    "AXUIElementCreateApplication",
    "AXUIElementSetMessagingTimeout",
    "AXUIElementCopyAttributeValue (helper axGet)",
    "AXUIElementCopyMultipleAttributeValues (helper axGetMany)",
    "AXWindows (helper axGetArray)",
    "isEqual (helper axEqual)",
    "test window: found by AXTitle",
    "test window: AXTitle",
    "test window: AXRole",
    "test window: AXChildren",
    "test window: AXPosition + AXSize (helper axPoint, axSize)",
    "test window: selected range (helper axSelectedRange)",
    "test window: field value (AXValue)",
    "test window: setting a value (AXValue)",
    "test window: button actions (helper axActions, axPerform)",
    "AXValueCreate with a range (NSData bytes, 2,3 comes back)",
  ]) {
    assert.equal(get(name).ok, true, name + ": " + JSON.stringify(get(name)));
  }
  // The look through scanControls and the pointer need the window list for the
  // window's bounds and number; with the list giving nothing they say so.
  assert.equal(get("test window: a look through scanControls (field Ask anything, secret field, button Send, no [object ...])").ok, false);
  assert.match(get("test window: a look through scanControls (field Ask anything, secret field, button Send, no [object ...])").say, /not in the window list/);
  assert.equal(get("compare: AXValueCreate + AXValueGetValue (CFRange)").ok, false, JSON.stringify(get("compare: AXValueCreate + AXValueGetValue (CFRange)")));
  assert.match(get("test window: AXTitle").say, /SkyWake Mac test target/);
  assert.match(get("test window: found by AXTitle").say, /test program pid 4412/);
  assert.equal(win.children[0].text, "", "the probe wrote only the test program's own field, and put it back");
  assert.equal(world.state.crash, null);
});

test("Refs refused: AXValue descriptions give position, size and range; look and direct typing still work", () => {
  const { world, win, id, controls } = probeDesk({ refFails: ["CGPoint", "CGSize", "CFRange"] });
  win.children[0].text = "old";
  win.children[0].shown = "old";
  const res = run(world, [
    { mode: "look", window: id, most: 50, hidden: true },
    { mode: "step", window: id, do: "type", control: controls.field, text: "hey", clear: false, enter: false, ways: ["direct"], seeMs: 2500 },
    { mode: "status", calls: true },
  ]);
  const look = res.answers[0];
  assert.equal(look.ok, true, JSON.stringify(look) + " " + res.stderr);
  const field = look.controls.find((c) => c.role === "field");
  assert.ok(field, "the field is read");
  assert.deepEqual(field.place, [40, 80, 320, 32], "position and size came from the AXValue descriptions");
  assert.equal(field.value, "old");
  const step = res.answers[1];
  assert.equal(step.ok, true, JSON.stringify(step) + " " + res.stderr);
  assert.equal(win.children[0].text, "heyold", "the selected range came from the description: inserted at the start");
  const probe = res.answers[2];
  const get = (name) => probe.calls.find((one) => one.name === name);
  assert.equal(get("test window: AXPosition + AXSize (helper axPoint, axSize)").ok, true, JSON.stringify(get("test window: AXPosition + AXSize (helper axPoint, axSize)")));
  assert.equal(get("test window: selected range (helper axSelectedRange)").ok, true, JSON.stringify(get("test window: selected range (helper axSelectedRange)")));
  assert.equal(get("compare: AXValue description").ok, true, JSON.stringify(get("compare: AXValue description")));
  for (const name of ['compare: AXValueGetValue with Ref("CGPoint")', 'compare: AXValueGetValue with Ref("CGSize")', 'compare: AXValueGetValue with Ref("CFRange")']) {
    const line = get(name);
    assert.equal(line.ok, false, name + ": " + JSON.stringify(line));
    assert.match(line.say, /Ref has incompatible type/, name + ": " + line.say);
  }
  const create = get("compare: AXValueCreate + AXValueGetValue (CFRange)");
  assert.equal(create.ok, false, "a typed Ref is needed to make a CFRange value: " + JSON.stringify(create));
  assert.match(create.say, /Ref\("CFRange"\) could not be made/, create.say);
  assert.equal(world.state.crash, null);
});

test("no CFRelease/CFRetain on objects: normal jobs never call them; the probe only measures CFRelease in its compare line", () => {
  const { world, id, controls } = probeDesk({ calls: true });
  const res = run(world, [
    { mode: "look", window: id, most: 50, hidden: true },
    { mode: "step", window: id, do: "type", control: controls.field, text: "héllo", clear: true, enter: false, ways: ["direct"], seeMs: 2500 },
    { mode: "step", window: id, do: "type", control: controls.field, text: "wörld", clear: true, enter: false, ways: ["own"], seeMs: 2500 },
  ]);
  for (const answer of res.answers) assert.equal(answer.ok, true, JSON.stringify(answer) + " " + res.stderr);
  assert.deepEqual(world.state.cfReleases, [], "no CFRelease in look or typing");
  assert.deepEqual(world.state.cfRetains, [], "no CFRetain in look or typing");
  assert.equal(world.state.crash, null);
  const probe = run(world, [{ mode: "status", calls: true }]).answers[0];
  assert.equal(probe.ok, true, JSON.stringify(probe) + " " + world.stderr);
  assert.deepEqual(world.state.cfRetains, [], "never CFRetain");
  assert.deepEqual(world.state.cfReleases, ["AXUIElement"], "one CFRelease, from the compare line only");
});

test("the list goes on after a call that throws: every later line is still there and the end is reached", () => {
  const { world } = probeDesk({ throws: ["IsSecureEventInputEnabled"] });
  const res = run(world, [{ mode: "status", calls: true }]);
  const answer = res.answers[0];
  assert.equal(answer.ok, true, JSON.stringify(answer) + " " + res.stderr);
  assert.equal(answer.calls.length, REQUIRED_LINES.length + COMPARE_LINES.length, "no line is missing");
  const thrown = answer.calls.find((line) => line.name === "IsSecureEventInputEnabled");
  assert.equal(thrown.ok, false, JSON.stringify(thrown));
  assert.match(thrown.say, /threw/, JSON.stringify(thrown));
  for (const later of [
    "CGSessionCopyCurrentDictionary (helper sessionLocked)",
    "AXUIElementCopyAttributeValue (helper axGet)",
    "test window: AXTitle",
    "$.malloc bytes + poll",
    "rawWindows + readSession 200 times in a row",
  ]) {
    const line = answer.calls.find((one) => one.name === later);
    assert.ok(line, "after the throwing call the line " + later + " is still there");
    assert.equal(line.ok, true, later + ": " + JSON.stringify(line));
  }
});

// SW20-64: a missing attribute comes as an AXValueAXErrorType placeholder in the
// list (String() is "[object NSObject]"), never as kCFNull; a look takes the name
// from AXDescription and value null for a placeholder.
test("SW20-64: a missing attribute is an AXError placeholder, not kCFNull; a look reads AXDescription as the name", () => {
  const world = createMac();
  const code = world.addApp({ name: "Code", pid: CODE });
  const win = world.window({ app: code, title: "Notes", at: [100, 80], size: [900, 600], children: [
    el("field", { title: null, name: "Ask anything", description: "Ask anything", hint: "Ask anything", place: [40, 80, 320, 32] }),
    el("button", { name: "Send", place: [380, 80, 90, 32] }),
    el("check", { title: null, name: "Send copy", description: "Send copy", place: [40, 140, 220, 24] }),
  ] });
  const id = `w:${win.number}:${win.pid}`;
  assert.doesNotThrow(() => runScript(world, [
    "ObjC.bindFunction('AXUIElementCreateApplication', ['id', ['unsigned int']]);",
    "ObjC.bindFunction('AXUIElementCopyAttributeValue', ['int', ['id', 'id', 'id*']]);",
    "ObjC.bindFunction('AXUIElementCopyMultipleAttributeValues', ['int', ['id', 'id', 'unsigned int', 'id*']]);",
    "const app = $.AXUIElementCreateApplication(4412);",
    "const wins = Ref(); $.AXUIElementCopyAttributeValue(app, 'AXWindows', wins);",
    "const win = wins[0].js[0];",
    "const kids = Ref(); $.AXUIElementCopyAttributeValue(win, 'AXChildren', kids);",
    "const field = kids[0].js[0];",
    "const out = Ref(); const keys = $.NSMutableArray.array;",
    "['AXRole','AXTitle','AXDescription'].forEach(function (name) { keys.addObject($.NSString.stringWithString(name)); });",
    "$.AXUIElementCopyMultipleAttributeValues(field, keys, 0, out);",
    "const values = out[0].js;",
    "if (values[1] === undefined || values[1] === null) throw new Error('missing AXTitle came as nothing: ' + values[1]);",
    "if (values[1] === $.kCFNull) throw new Error('missing AXTitle came as kCFNull');",
    "const text = String(ObjC.unwrap(values[1]));",
    "if (text !== '[object NSObject]') throw new Error('placeholder String(): ' + text);",
    "if (ObjC.unwrap(values[2]) !== 'Ask anything') throw new Error('AXDescription: ' + ObjC.unwrap(values[2]));",
  ].join("\n"), []));
  assert.equal(world.state.crash, null);
  const looked = run(world, [{ mode: "look", window: id, most: 20 }]).answers[0];
  assert.equal(looked.ok, true, JSON.stringify(looked) + " " + world.stderr);
  const field = looked.controls.find((c) => c.role === "field");
  assert.equal(field.name, "Ask anything", "the name is AXDescription, not [object NSObject]: " + JSON.stringify(field));
  assert.equal(field.hint, "Ask anything");
  assert.equal(/\[object/.test(JSON.stringify(looked.controls)), false, "no [object anywhere: " + JSON.stringify(looked.controls));
  const check = looked.controls.find((c) => c.name === "Send copy");
  assert.ok(check, "the check box has its name from AXDescription: " + JSON.stringify(looked.controls));
});

// SW20-64: CGColor and CGImageSource are raw pointers; handing one on ends the
// helper; the pointer draws dots and ring as NSImages (no CGColor reaches a layer).
test("SW20-64: CGColor and CGImageSource are raw pointers and end the helper; pointer dots and ring are NSImages", () => {
  const colorWorld = createMac();
  assert.throws(() => runScript(colorWorld, [
    "const layer = $.CALayer.layer;",
    "layer.setBackgroundColor($.NSColor.whiteColor.CGColor);",
  ].join("\n"), []), /SIGSEGV|raw pointer|CGColor|setBackgroundColor/);
  assert.match(colorWorld.state.crash, /setBackgroundColor/);

  const png = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAEElEQVR4nGMQbbCFIwacHAC+OwnZnoSWhAAAAABJRU5ErkJggg==";
  const sourceWorld = createMac();
  assert.throws(() => runScript(sourceWorld, [
    "const data = $.NSData.alloc.initWithBase64EncodedStringOptions('" + png + "', 0);",
    "data.writeToFileAtomically('/tmp/sw64-source.png', true);",
    "const url = $.NSURL.fileURLWithPath('/tmp/sw64-source.png');",
    "const source = $.CGImageSourceCreateWithURL(url, null);",
    "if (!source) throw new Error('no image source');",
    "$.CGImageSourceCopyPropertiesAtIndex(source, 0, null);",
  ].join("\n"), []), /SIGSEGV|raw pointer|CGImageSource/);
  assert.match(sourceWorld.state.crash, /CGImageSourceCopyPropertiesAtIndex/);

  const { world, id, controls } = desk();
  const res = run(world, [{ mode: "step", window: id, do: "fly", control: controls.field, pointer: POINTER, ways: ["direct"], seeMs: 2500 }]);
  assert.equal(res.answers[0].ok, true, JSON.stringify(res.answers[0]) + " " + res.stderr);
  assert.equal(world.state.crash, null);
  const paint = layers(world);
  assert.ok(paint.panel && paint.arrow, "the arrow is drawn");
  assert.ok(paint.tails.length >= 1, "the dots are drawn");
  assert.ok(paint.ripple, "the ring is drawn");
  assert.ok(paint.tails.every((layer) => layer.contents?.t === "NSImage" && layer.contents.width === 32), "dots are 32x32 NSImages: " + JSON.stringify(paint.tails.map((l) => l.contents)));
  assert.equal(paint.ripple.contents?.t, "NSImage", "the ring is an NSImage");
  assert.equal(paint.ripple.contents.width, 64, "the ring is a 64x64 NSImage");
  assert.equal(paint.panel.layers.some((layer) => layer.borderColor || layer.backgroundColor), false, "no CGColor (or colour) reaches a layer");
});

// SW20-64: a Ref("CFRange") filled from JavaScript arrives as 0,0; the 16 bytes of
// an NSData (two 64-bit little-endian numbers) carry 2,3.
test('SW20-64: a Ref("CFRange") filled from JavaScript arrives as 0,0; the bytes of an NSData carry 2,3', () => {
  const base64 = Buffer.from([2, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0]).toString("base64");
  const world = createMac();
  assert.doesNotThrow(() => runScript(world, [
    "ObjC.bindFunction('AXValueCreate', ['id', ['unsigned int', 'void*']]);",
    "const old = Ref('CFRange'); old[0] = { location: 2, length: 3 };",
    "const a = $.AXValueCreate(4, old);",
    "const at = ObjC.unwrap(a.description);",
    "if (!/location:0 length:0/.test(at)) throw new Error('a filled Ref gave: ' + at);",
    "const data = $.NSData.alloc.initWithBase64EncodedStringOptions('" + base64 + "', 0);",
    "const b = $.AXValueCreate(4, data.bytes);",
    "const bt = ObjC.unwrap(b.description);",
    "if (!/location:2 length:3/.test(bt)) throw new Error('NSData bytes gave: ' + bt);",
  ].join("\n"), []));
  assert.equal(world.state.crash, null);
});

// SW20-64: the jobs of live test 61 in the same order in the pretend Mac. The move
// is the one that caught point 8: the Stop step has to use the field from the new look.
test("SW20-64: the jobs of live test 61 in order: look, type, click, windows, move, changed, look, Stop, fly", () => {
  const { world, win, cover, id, controls } = probeDesk();
  const stop = "/tmp/sw20-64-stop";
  const text = "SkyWake live ✅";

  const look1 = run(world, [{ mode: "look", window: id, most: 50, hidden: true }]).answers[0];
  assert.equal(look1.ok, true, JSON.stringify(look1) + " " + world.stderr);
  const field = look1.controls.find((c) => c.role === "field" && c.name === "Ask anything");
  const password = look1.controls.find((c) => c.secret === true);
  const button = look1.controls.find((c) => c.role === "button" && c.name === "Send");
  assert.ok(field && password && button, "controls: " + JSON.stringify(look1.controls));
  assert.equal(password.value, null, "a secret carries no value");

  const typed = run(world, [{ mode: "step", window: id, do: "type", control: field, text, clear: true, enter: false, ways: ["direct", "own"], quietMs: 2000, waitQuietMs: 0, pointer: POINTER, stop, timeoutMs: 10000 }]).answers[0];
  assert.equal(typed.ok, true, "type " + JSON.stringify(typed) + " " + world.stderr);
  assert.equal(typed.value, text, "type " + JSON.stringify(typed));
  assert.equal(typed.flew, true, "the pointer flew to the field: " + JSON.stringify(typed));
  assert.equal(win.children[0].text, text);

  const clicked = run(world, [{ mode: "step", window: id, do: "click", control: button, times: 1, ways: ["direct", "own"], quietMs: 2000, waitQuietMs: 0, stop, timeoutMs: 10000 }]).answers[0];
  assert.equal(clicked.ok, true, "click " + JSON.stringify(clicked) + " " + world.stderr);
  assert.equal(win.children[2].presses, 1, "the Send button was pressed once");

  const listed = run(world, [{ mode: "windows" }]).answers[0];
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.equal(listed.windows.find((item) => item.window === `w:${cover.number}:${cover.pid}`).inFront, true, "the cover is still in front");

  world.moveControl(win.children[0], 240, 0); // the field stands 240 points further right now
  const changed = run(world, [{ mode: "step", window: id, do: "type", control: field, text: "must not land", clear: true, ways: ["direct"], quietMs: 2000, waitQuietMs: 0, stop }]).answers[0];
  assert.equal(changed.reason, "changed", "the old place is rightly refused: " + JSON.stringify(changed));
  assert.equal(win.children[0].text, text, "nothing was written by the changed step");

  const look2 = run(world, [{ mode: "look", window: id, most: 50, hidden: true }]).answers[0];
  assert.equal(look2.ok, true, JSON.stringify(look2) + " " + world.stderr);
  const movedField = look2.controls.find((c) => c.role === "field" && c.name === "Ask anything");
  assert.ok(movedField, "the field is listed at its new place: " + JSON.stringify(look2.controls));
  assert.equal(movedField.place[0], 280, "the field moved 240 points right: " + JSON.stringify(movedField.place));

  world.after(50, () => world.touch(stop)); // the user presses Stop 50 ms into the step
  const stopped = run(world, [{ mode: "step", window: id, do: "type", control: movedField, text: "x".repeat(500), clear: false, ways: ["own"], quietMs: 2000, waitQuietMs: 0, stop }]).answers[0];
  assert.equal(stopped.reason, "stopped", "Stop with the field from the new look: " + JSON.stringify(stopped) + " " + world.stderr);
  assert.ok(stopped.ms < 500, `Stop took ${stopped.ms} ms`);
  assert.ok(win.children[0].text.length < text.length + 500, "the typing ended at Stop");
  world.state.files.delete(stop); // the stop file is put away before the next step

  const flying = run(world, [{ mode: "step", window: id, do: "fly", control: button, ways: ["direct"], quietMs: 2000, waitQuietMs: 0, pointer: POINTER }]).answers[0];
  assert.equal(flying.ok, true, "fly " + JSON.stringify(flying) + " " + world.stderr);
  assert.equal(flying.flew, true, JSON.stringify(flying));
  assert.equal(flying.detail, "Pointer flown", JSON.stringify(flying));
});

// SW20-64: Stop must end a focus wait within half a second, and Enter's direct
// way must notice a stop that comes while it waits for focus.
test("SW20-64: Stop answers within half a second while a field is taking its time to take focus", () => {
  const { world, win, controls } = desk({ field: { focusRefused: true } });
  const stop = "/tmp/sw20-64-focus-stop";
  world.after(50, () => world.touch(stop));
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "abc", clear: true, enter: false, ways: ["own"], seeMs: 2500, stop }]);
  const answer = res.answers[0];
  assert.equal(answer.reason, "stopped", JSON.stringify(answer) + " " + world.stderr);
  assert.ok(answer.ms < 500, `Stop took ${answer.ms} ms`);
  assert.equal(world.state.keys.length, 0, "no key may be sent");
});

test("SW20-64: Stop answers within half a second while Enter's direct way waits for focus; no Enter is sent", () => {
  const { world, win, controls } = desk({ field: { focusRefused: true } });
  const stop = "/tmp/sw20-64-enter-stop";
  world.after(50, () => world.touch(stop));
  const res = run(world, [{ mode: "step", window: `w:${win.number}:${win.pid}`, do: "type", control: controls.field, text: "hi", clear: true, enter: true, ways: ["direct"], seeMs: 2500, stop }]);
  const answer = res.answers[0];
  assert.equal(answer.reason, "stopped", JSON.stringify(answer) + " " + world.stderr);
  assert.ok(answer.ms < 500, `Stop took ${answer.ms} ms`);
  assert.equal(world.state.enters.length, 0, "no Enter may be sent");
});

// SW20-66: a bridged NSArray has no [0] on a real Mac (screens[0] is undefined);
// the helper reads screens.objectAtIndex(0), so the pointer probe and a fly step work.
test("SW20-66: a bridged NSArray has no [0]; screens use objectAtIndex and the pointer probe and a fly step work", () => {
  const world = createMac();
  runScript(world, `
    ObjC.import("AppKit");
    const screens = $.NSScreen.screens;
    if (screens[0] !== undefined) throw new Error("NSArray[0] gave " + String(screens[0]));
    if (Number(screens.count) < 1) throw new Error("no screens");
    if (Number(screens.objectAtIndex(0).frame.size.height) !== 900) throw new Error("height " + String(screens.objectAtIndex(0).frame.size.height));
  `, []);
  assert.equal(world.state.crash, null);

  const probed = probeDesk({ calls: true });
  const status = run(probed.world, [{ mode: "status", calls: true }]).answers[0];
  assert.equal(status.ok, true, JSON.stringify(status));
  const pointerLine = status.calls.find((line) => line.name === "pointer: panel, arrow, dots, ring, one move above the test window, close");
  assert.equal(pointerLine.ok, true, JSON.stringify(pointerLine));
  assert.match(pointerLine.say, /panel true, arrow true, dots 4, ring true/, JSON.stringify(pointerLine));

  const { world: flyWorld, id, controls } = probeDesk();
  const fly = run(flyWorld, [{ mode: "step", window: id, do: "fly", control: controls.button, pointer: POINTER, ways: ["direct"], seeMs: 2500 }]).answers[0];
  assert.equal(fly.ok, true, JSON.stringify(fly) + " " + flyWorld.stderr);
  assert.equal(fly.flew, true, JSON.stringify(fly));
  assert.equal(fly.detail, "Pointer flown", JSON.stringify(fly));
  assert.deepEqual(fly.at, [525, 176], JSON.stringify(fly));
});

// SW20-66: the preflight call is undefined on $ until the helper binds it; then
// takePicture asks the helper's own call and a missing permission is noticed without
// running screencapture.
test("SW20-66: CGPreflightScreenCaptureAccess is undefined until bound; the helper binds it and notices a missing permission", () => {
  const world = createMac();
  runScript(world, "if ($.CGPreflightScreenCaptureAccess !== undefined) throw new Error('unbound CGPreflightScreenCaptureAccess is ' + typeof $.CGPreflightScreenCaptureAccess);", []);
  assert.equal(world.state.crash, null);

  const dir = mkdtempSync(join(tmpdir(), "sw66-preflight-"));
  try {
    const { world: helperWorld, id } = desk({ world: { screenRecording: false } });
    const res = run(helperWorld, [{ mode: "look", window: id, most: 5, picture: join(dir, "none.png") }]);
    const answer = res.answers[0];
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.equal(answer.picture, null, JSON.stringify(answer));
    assert.equal(answer.detail, "Screen Recording permission is missing; no dialog was opened.", JSON.stringify(answer));
    assert.equal((helperWorld.state.tasks ?? []).some((task) => task.path === "/usr/sbin/screencapture"), false, "screencapture must not run when the permission is missing");

    const { world: allowedWorld, id: allowedId } = desk({ world: { screenRecording: true } });
    const allowed = run(allowedWorld, [{ mode: "look", window: allowedId, most: 5, picture: join(dir, "window.png") }]).answers[0];
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.ok(allowed.picture, JSON.stringify(allowed) + " " + allowedWorld.stderr);
    assert.ok(allowed.picture.width > 0 && allowed.picture.height > 0, JSON.stringify(allowed.picture));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// SW20-66: "Pointer flown" only when it flew; otherwise one plain sentence with the
// reason. Four cases: it flew, animations are switched off, it stood there already,
// and this Mac couldn't draw it (the error still goes to stderr).
test("SW20-66: a fly step says Pointer flown only when it flew; otherwise it says why", () => {
  const { world, id, controls } = desk();
  const flown = run(world, [{ mode: "step", window: id, do: "fly", control: controls.field, pointer: POINTER, ways: ["direct"], seeMs: 2500 }]).answers[0];
  assert.equal(flown.ok, true, JSON.stringify(flown));
  assert.equal(flown.flew, true, JSON.stringify(flown));
  assert.equal(flown.detail, "Pointer flown", JSON.stringify(flown));
  assert.deepEqual(flown.at, [300, 176], JSON.stringify(flown));

  const calm = desk({ world: { reduceMotion: true } });
  const calmId = `w:${calm.win.number}:${calm.win.pid}`;
  const still = run(calm.world, [{ mode: "step", window: calmId, do: "fly", control: calm.controls.field, pointer: POINTER, ways: ["direct"], seeMs: 2500 }]).answers[0];
  assert.equal(still.ok, true, JSON.stringify(still));
  assert.equal(still.flew, false, JSON.stringify(still));
  assert.equal(still.detail, "The pointer didn't fly: animations are switched off on this Mac.", JSON.stringify(still));
  assert.deepEqual(still.at, [300, 176], JSON.stringify(still));

  const again = run(world, [{ mode: "step", window: id, do: "fly", control: controls.field, pointer: POINTER, from: flown.at, ways: ["direct"], seeMs: 2500 }]).answers[0];
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.flew, false, JSON.stringify(again));
  assert.equal(again.detail, "The pointer didn't fly: it stood there already.", JSON.stringify(again));
  assert.deepEqual(again.at, [300, 176], JSON.stringify(again));

  const broken = desk({ world: { pointerRefused: true } });
  const brokenId = `w:${broken.win.number}:${broken.win.pid}`;
  const refused = run(broken.world, [{ mode: "step", window: brokenId, do: "fly", control: broken.controls.field, pointer: POINTER, ways: ["direct"], seeMs: 2500 }]);
  const answer = refused.answers[0];
  assert.equal(answer.ok, true, JSON.stringify(answer) + " " + refused.stderr);
  assert.equal(answer.flew, false, JSON.stringify(answer));
  assert.equal(answer.at, null, JSON.stringify(answer));
  assert.equal(answer.detail, "The pointer didn't fly: this Mac couldn't draw it.", JSON.stringify(answer));
  assert.match(refused.stderr, /pointer: /, refused.stderr);
});
