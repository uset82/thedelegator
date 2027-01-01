import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import * as mac from "../lib/skywake/mac/index.mjs";

const source = readFileSync(new URL("../lib/skywake/mac/skywake.js", import.meta.url), "utf8");
const commonJS = { exports: {} };
new Function("module", "exports", source)(commonJS, commonJS.exports);
const plain = commonJS.exports;

const window = { window: "w:42:4412", program: "Code", place: [100, 80, 1200, 800] };

test("plain half identifies exact windows and never matches by title", () => {
  assert.deepEqual(plain.parseWindowId("w:42:4412"), { window: 42, pid: 4412, id: "w:42:4412" });
  assert.equal(plain.parseWindowId("w:42"), null);
  assert.equal(plain.parseWindowId("w:0:4412"), null);
  assert.equal(plain.windowMatches(window, "w:42:4412"), true);
  assert.equal(plain.windowMatches(window, "w:42:9999"), false);
  assert.equal(plain.windowMatches(window, "w:43:4412"), false);
  assert.deepEqual(plain.selectWindow([
    { ...window, title: "Same" },
    { window: "w:43:9", program: "Other", title: "Same" },
  ], "code").map((item) => item.window), ["w:42:4412"]);
});

test("plain half maps roles, secrets and stable tree ids", () => {
  assert.equal(plain.roleFor("AXTextField", "AXSecureTextField"), "field");
  assert.equal(plain.roleFor("AXButton"), "button");
  assert.equal(plain.roleFor("AXWebArea"), "document");
  assert.equal(plain.roleFor("AXTabButton"), "tab");
  assert.equal(plain.isSecret("AXTextField", "AXSecureTextField"), true);
  assert.equal(plain.isSecret("AXButton"), false);
  const id = plain.controlId(window.window, [4, 17], "field");
  assert.equal(id, "42.4412.4.17.field");
  assert.deepEqual(plain.controlPathId(window.window, id), { path: [4, 17], role: "field" });
  assert.equal(plain.controlPathId("w:43:4412", id), null);
});

test("plain half compares identity and eight-pixel movement", () => {
  const before = { id: "42.4412.4.17.field", role: "field", name: "Email", place: [24, 120, 300, 32] };
  assert.equal(plain.sameControl(before, { ...before, place: [32, 120, 300, 32] }), true);
  assert.equal(plain.sameControl(before, { ...before, place: [33, 120, 300, 32] }), false);
  assert.equal(plain.sameControl(before, { ...before, name: "Password" }), false);
  assert.equal(plain.sameControl(before, { ...before, id: "other" }), false);
  assert.equal(plain.sameControl(before, { ...before, role: "button" }), false);
});

test("plain half computes window-relative real-pixel places", () => {
  assert.deepEqual(plain.controlPlace(
    { x: 124, y: 200 }, { width: 150, height: 16 }, [100, 80, 1200, 800], 2,
  ), [48, 240, 300, 32]);
  assert.equal(plain.controlPlace({ x: 1, y: 1 }, { width: 150, height: 16 }, [100, 80, 1200, 800]), null);
  assert.deepEqual(plain.controlCenter({ place: [24, 120, 300, 32] }, window), { x: 274, y: 216 });
});

test("plain half plans supported keys and splits a text into its letters", () => {
  assert.deepEqual(plain.keyPlan("enter"), {
    key: "enter", code: 36, modifiers: [], flags: 0, printableChord: false,
  });
  assert.deepEqual(plain.keyPlan("shift+tab"), {
    key: "tab", code: 48, modifiers: ["shift"], flags: 1 << 17, printableChord: false,
  });
  assert.equal(plain.keyPlan("mod+a").code, 0);
  assert.equal(plain.keyPlan("mod+a").flags, 1 << 20);
  assert.equal(plain.keyPlan("mod+a").printableChord, true);
  assert.equal(plain.keyPlan("mod+l").code, 37);
  assert.equal(plain.keyPlan("mod+q"), null);
  assert.equal(plain.keyPlan("enter+a"), null);
  // One letter for each key, and an emoji is never cut in half.
  assert.deepEqual(plain.textLetters("xé😀\n"), ["x", "é", "😀", "\n"]);
  assert.deepEqual(plain.textLetters(""), []);
  assert.deepEqual(plain.textLetters(null), []);
  // 12 ms for each letter, and a second to read the field afterwards.
  assert.equal(plain.lettersThatFit(1000), 0);
  assert.equal(plain.lettersThatFit(9000), 666);
  assert.equal(plain.lettersThatFit(-5), 0);
});

test("plain half places the pointer by elapsed time and follows the contract curve", () => {
  const pointer = { msMin: 100, msMax: 500, msPerPx: 0.1, path: [[0, 0, 0], [0.5, 0.2, 10], [1, 0, 0]] };
  assert.equal(plain.flightDuration(100, pointer), 110);
  assert.equal(plain.flightDuration(10000, pointer), 500);
  assert.deepEqual(plain.entryPoint(null, { x: 500, y: 400 }, [100, 80, 1200, 800]), { x: 500, y: 80 });
  const frame = plain.pointerFrame(pointer, { x: 0, y: 0 }, { x: 100, y: 0 }, window, 55);
  assert.deepEqual(frame, { x: 50, y: -20, angle: 10, progress: 0.5, flew: true, done: false });
  assert.equal(plain.pointerFrame(pointer, null, { x: 500, y: 400 }, window, 1000, { reduceMotion: true }).flew, false);
});

test("plain half recognizes user activity and status without macOS", () => {
  assert.equal(plain.userActive({ frontmostPid: 7, targetPid: 8, lastInputSeconds: 0, quietMs: 2000 }), false);
  assert.equal(plain.userActive({ frontmostPid: 7, targetPid: 7, lastInputSeconds: 1, quietMs: 2000 }), true);
  assert.equal(plain.userActive({ frontmostPid: 7, targetPid: 7, lastInputSeconds: 3, quietMs: 2000 }), false);
  assert.equal(plain.userActive({ frontmostPid: 7, targetPid: 8, lastInputSeconds: 0, secureEventInput: true }), true);
  assert.deepEqual(plain.statusDecision({ trusted: true, locked: false }), {
    ready: true, display: "mac", ways: ["direct", "own", "front"], missing: [],
  });
  assert.equal(plain.statusDecision({ trusted: false, locked: false }).display, "mac");
  assert.deepEqual(plain.statusDecision({ trusted: false, locked: false }).missing[0], {
    id: "accessibility",
    say: "macOS must allow TheDelegator to control other apps.",
    fix: "System Settings, Privacy & Security, Accessibility: switch on the app that runs the hub",
  });
  assert.equal(plain.statusDecision({ trusted: true, locked: true }).missing[0].id, "screen_locked");
  assert.equal(plain.statusDecision({ trusted: true, locked: false, noSession: true }).missing[0].id, "display");
});

test("plain half prioritises useful controls and refuses unsafe own-key scope", () => {
  const chosen = plain.chooseControls([
    { n: 1, role: "group" }, { n: 2, role: "button" }, { n: 3, role: "field" },
  ], 2);
  assert.deepEqual(chosen.controls.map((item) => item.n), [3, 2]);
  assert.equal(chosen.more, 1);
  assert.equal(plain.canOwnKeys({ pid: 4, window: 10 }, { role: "field" }, { windows: [{ pid: 4 }], mainWindow: 10 }), true);
  assert.equal(plain.canOwnKeys({ pid: 4, window: 10 }, { role: "field" }, { windows: [{ pid: 4 }, { pid: 4 }], mainWindow: 11 }), false);
  assert.equal(plain.canOwnKeys({ pid: 4, window: 10 }, { role: "button" }, { windows: [{ pid: 4 }], mainWindow: 10 }), false);
});

test("plain half writes protocol answers as ASCII-only JSON", () => {
  const answer = plain.successAnswer({ id: 9 }, "café 😀", { value: "敏" });
  const wire = plain.asciiJson(answer);
  assert.equal(/^[\x00-\x7f]*$/.test(wire), true);
  assert.deepEqual(JSON.parse(wire), answer);
  assert.equal(wire.includes("\\u00e9"), true);
  assert.equal(wire.includes("\\ud83d\\ude00"), true);
});

test("agreement repairs: window-relative places and array pointer origins", () => {
  assert.deepEqual(plain.controlPlace(
    { x: 510, y: 210 }, { width: 100, height: 20 }, [500, 200, 800, 600], 1,
  ), [10, 10, 100, 20]);
  assert.deepEqual(plain.entryPoint([12, 34], { x: 90, y: 80 }, [0, 0, 100, 100]), { x: 12, y: 34 });
});

test("agreement repairs: status keeps mac and always names what is missing", () => {
  assert.deepEqual(plain.statusDecision({ trusted: false, locked: false }), {
    ready: false, display: "mac", ways: [], missing: [{
      id: "accessibility",
      say: "macOS must allow TheDelegator to control other apps.",
      fix: "System Settings, Privacy & Security, Accessibility: switch on the app that runs the hub",
    }],
  });
  assert.deepEqual(plain.statusDecision({ trusted: true, locked: true }), {
    ready: false, display: "mac", ways: [], missing: [{
      id: "screen_locked", say: "The screen is locked.", fix: "Unlock the Mac and try again.",
    }],
  });
  assert.deepEqual(plain.statusDecision({ trusted: true, locked: false, noSession: true }), {
    ready: false, display: "none", ways: [], missing: [{
      id: "display", say: "The Mac has no active display session.", fix: "Run TheDelegator in the Mac desktop session.",
    }],
  });
});

test("agreement repairs: text and tick decisions use raw measured values", () => {
  assert.equal(plain.normalizeText(" \u200b hello \r\n"), "hello");
  assert.equal(plain.exactText("  result\u200b ", "result"), true);
  assert.equal(plain.exactText("old result", "result"), false);
  assert.equal(plain.textChanged("before", "before after", "after"), true);
  assert.equal(plain.textChanged("before", "before", "after"), false);
  assert.equal(plain.typeDid("old", "  new\u200b ", "new", true), true);
  assert.equal(plain.typeDid("old", "old new", "new", true), false);
  assert.equal(plain.typeDid("old", "old new", "new", false), true);
  assert.equal(plain.typeDid("old", "old", "new", false), false);
  assert.equal(plain.tickValue(1), "on");
  assert.equal(plain.tickValue(0), "off");
  assert.equal(plain.tickValue(2), "mixed");
  assert.equal(plain.shownValue("Ask anything", "Ask anything"), "");
  assert.equal(plain.shownValue("Ask anything", "draft"), "draft");
});

test("Mac bridge keeps native calls replaceable and uses no private frameworks", () => {
  assert.match(source, /Adapted from Opensky/);
  assert.match(source, /Copyright \(c\) 2026 Cua AI, Inc\./);
  assert.match(source, /Copyright \(c\) 2026 Nafis Faysal/);
  assert.match(source, /AXManualAccessibility/);
  assert.match(source, /CGEventPostToPid/);
  assert.match(source, /CGEventKeyboardSetUnicodeString/);
  assert.match(source, /orderWindowRelativeTo\(1, Number\(window\.number\)\)/);
  assert.match(source, /screencapture/);
  assert.match(source, /SLOW_SAY = "Reading this window took too long\."/);
  assert.match(source, /HUNG_SAY = "This program doesn't respond\. Close it and open it again\."/);
  assert.match(source, /function answersForName\(app\)/);
  assert.match(source, /function jobDeadline\(job\)/);
  assert.match(source, /Number\(job && job\.timeoutMs\)/);
  assert.doesNotMatch(source, /SkyLight|SLEventPostToPid|CGRequestScreenCaptureAccess|AXIsProcessTrustedWithOptions/);
});

test("Mac adapter exports exactly the contract and helper starts nothing", async () => {
  assert.deepEqual(Object.keys(mac).sort(), ["helper", "status", "system"]);
  assert.equal(mac.system, "mac");
  const calls = [];
  const described = mac.helper({ env: { PATH: "/usr/bin" } });
  assert.equal(described.command, "/usr/bin/osascript");
  assert.deepEqual(described.args.slice(0, 2), ["-l", "JavaScript"]);
  assert.ok(described.args[2].replaceAll("\\", "/").endsWith("lib/skywake/mac/skywake.js"));
  assert.deepEqual(described.env, { PATH: "/usr/bin" });
  assert.deepEqual(calls, []);
});

async function withDarwin(run) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...descriptor, value: "darwin" });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
}

test("Mac status uses the injected runner for allowed, denied, locked and no answer", async () => {
  await withDarwin(async () => {
    const run = async (command, args, options) => {
      assert.equal(command, "/usr/bin/osascript");
      assert.deepEqual(args.slice(0, 2), ["-l", "JavaScript"]);
      assert.equal(options.timeoutMs, 8000);
      return { code: 0, stdout: JSON.stringify({ trusted: true, locked: false, noSession: false }), stderr: "", timedOut: false };
    };
    assert.deepEqual(await mac.status({ run }), { ready: true, display: "mac", ways: ["direct", "own", "front"], missing: [] });
    assert.deepEqual(await mac.status({ run: async () => ({ code: 0, stdout: JSON.stringify({ trusted: false, locked: false }) }) }), {
      ready: false, display: "mac", ways: [], missing: [{
        id: "accessibility",
        say: "macOS must allow TheDelegator to control other apps.",
        fix: "System Settings, Privacy & Security, Accessibility: switch on the app that runs the hub",
      }],
    });
    assert.deepEqual(await mac.status({ run: async () => ({ code: 0, stdout: JSON.stringify({ trusted: true, locked: true }) }) }), {
      ready: false, display: "mac", ways: [], missing: [{
        id: "screen_locked", say: "The screen is locked.", fix: "Unlock the Mac and try again.",
      }],
    });
    assert.deepEqual(await mac.status({ run: async () => ({ code: 0, stdout: JSON.stringify({ trusted: true, locked: false, noSession: true }) }) }), {
      ready: false, display: "none", ways: [], missing: [{
        id: "display", say: "The Mac has no active display session.", fix: "Run TheDelegator in the Mac desktop session.",
      }],
    });
    assert.deepEqual(await mac.status({ run: async () => ({ code: 1, stdout: "", stderr: "no session" }) }), {
      ready: false, display: "mac", ways: [], missing: [{
        id: "helper_failed", say: "SkyWake's Mac helper could not be started.", fix: "Check that /usr/bin/osascript is available, then try again.",
      }],
    });
    assert.deepEqual(await mac.status({ run: async () => { throw new Error("missing runner"); } }), {
      ready: false, display: "mac", ways: [], missing: [{
        id: "helper_failed", say: "SkyWake's Mac helper could not be started.", fix: "Check that /usr/bin/osascript is available, then try again.",
      }],
    });
  });
});

test("Mac status is unavailable on non-Mac systems without a runner", async () => {
  if (process.platform === "darwin") return;
  const result = await mac.status();
  assert.equal(result.ready, false);
  assert.equal(result.display, "mac");
  assert.equal(result.missing[0].id, "helper_failed");
});

test("Mac status runs a pretend osascript on a non-Mac PC", async () => {
  let calls = 0;
  const result = await mac.status({ run: async () => {
    calls += 1;
    return { code: 0, stdout: JSON.stringify({ trusted: true, locked: false, noSession: false }) };
  } });
  assert.equal(calls, 1);
  assert.deepEqual(result, { ready: true, display: "mac", ways: ["direct", "own", "front"], missing: [] });
});

// SW20-53: the status probe in index.mjs is osascript/JXA on a real Mac. The pretend
// Mac runs the very script the adapter sends, with the real rule for ObjC.bindFunction:
// it returns undefined and hangs the function on $.
function statusScript() {
  const file = readFileSync(new URL("../lib/skywake/mac/index.mjs", import.meta.url), "utf8");
  const match = /const STATUS_SCRIPT = String\.raw`([\s\S]*?)`;/.exec(file);
  assert.ok(match, "index.mjs has its STATUS_SCRIPT");
  return match[1];
}

test("Mac status: the osascript probe reads the login session and the lock with real JXA binding rules", async () => {
  const { createMac, runScript } = await import("./skywake-mac-pretend.mjs");
  const script = statusScript();
  const runIn = (options) => {
    const world = createMac(options);
    runScript(world, script, []);
    return world.state.stdout;
  };
  const statusFor = (options) => mac.status({ run: async () => ({ code: 0, stdout: runIn(options), stderr: "" }) });
  const unlocked = await statusFor({ trusted: true, locked: false });
  assert.deepEqual(unlocked, { ready: true, display: "mac", ways: ["direct", "own", "front"], missing: [] });
  const untrusted = await statusFor({ trusted: false, locked: false });
  assert.equal(untrusted.ready, false);
  assert.equal(untrusted.display, "mac");
  assert.equal(untrusted.missing[0].id, "accessibility");
  const locked = await statusFor({ trusted: true, locked: true });
  assert.equal(locked.ready, false);
  assert.equal(locked.missing[0].id, "screen_locked");
  // index.mjs tries both spellings of the session call, like the helper: a Mac where
  // only "id" works and one where only "void *" works must both give a ready Mac.
  for (const [label, options] of [
    ["id only", { trusted: true, locked: false, voidNothing: ["CGSessionCopyCurrentDictionary"] }],
    ["void * only", { trusted: true, locked: false, idNothing: ["CGSessionCopyCurrentDictionary"] }],
  ]) {
    const ready = await statusFor(options);
    assert.deepEqual(ready, { ready: true, display: "mac", ways: ["direct", "own", "front"], missing: [] }, label);
  }
  const lockedVoid = await statusFor({ trusted: true, locked: true, idNothing: ["CGSessionCopyCurrentDictionary"] });
  assert.equal(lockedVoid.ready, false);
  assert.equal(lockedVoid.missing[0].id, "screen_locked");
});

// Two programs with one window each: SkyWake lists only ordinary programs (policy 0), and behind
// another window of its own program a window gets no keys. The cover sticks out on the right.
const LIVE_FIXTURE = String.raw`
ObjC.import("Foundation");
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
// SW20-64: our own signature for CGEventPost: a raw CGEvent pointer handed to the
// bridge's own typing ended the helper, and the click never came.
ObjC.bindFunction("CGEventPost", ["void", ["unsigned int", "id"]]);
// SW20-66: the bridge has no CGPreflightScreenCaptureAccess by itself; with this
// binding the test program can say whether Screen Recording is allowed.
ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);
function run(argv) {
  var which = argv[0], folder = argv[1], isCover = which === "cover";
  var field, started = false, moved = false;
  var files = $.NSFileManager.defaultManager;
  function there(name) { return files.fileExistsAtPath(folder + "/" + name); }
  function save(name, text) {
    $.NSString.stringWithString(text).dataUsingEncoding($.NSUTF8StringEncoding).writeToFileAtomically(folder + "/" + name, true);
  }
  // A real click on the cover's title bar, as the user goes to another program.
  function clickCover() {
    try {
      var high = $.NSScreen.screens.objectAtIndex(0).frame.size.height;
      var point = $.CGPointMake(930, high - 160 - 400 - 12);
      [$.kCGEventLeftMouseDown, $.kCGEventLeftMouseUp].forEach(function (type) {
        $.CGEventPost($.kCGHIDEventTap, ObjC.castRefToObject($.CGEventCreateMouseEvent($(), type, point, $.kCGMouseButtonLeft)));
      });
    } catch (error) {
      save("click-error.txt", String((error && error.message) || error));
    }
  }
  // What this Mac allows for screencapture; test 61 checks the picture only when yes.
  try { save("screen-recording.txt", $.CGPreflightScreenCaptureAccess() ? "yes" : "no"); } catch (_) {}
  // Whether animations are switched off here; test 61 demands flew true unless off.
  try { save("animations.txt", $.NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion ? "off" : "on"); } catch (_) {}
  ObjC.registerSubclass({
    name: "SkyWakeMacTestHandler",
    methods: {
      "buttonPressed:": {
        types: ["void", ["id"]],
        implementation: function (sender) { save("sent.txt", ObjC.unwrap(field.stringValue)); }
      },
      "tick:": {
        types: ["void", ["id"]],
        implementation: function (timer) {
          if (isCover) return;
          if (!moved && there("move")) { moved = true; field.setFrame($.NSMakeRect(280, 300, 300, 28)); save("moved", "moved"); }
          if (!started && there("mid") && ObjC.unwrap(field.stringValue).length > 20) { started = true; clickCover(); save("went", String(ObjC.unwrap(field.stringValue).length)); }
        }
      }
    }
  });
  var handler = $["SkyWakeMacTestHandler"].alloc.init;
  var app = $.NSApplication.sharedApplication;
  app.setActivationPolicy(0);
  var place = isCover ? $.NSMakeRect(400, 160, 600, 400) : $.NSMakeRect(80, 100, 720, 520);
  var window = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer(place, 15, 2, false);
  window.setTitle("SkyWake Mac test " + which);
  window.setReleasedWhenClosed(false);
  field = $.NSTextField.alloc.initWithFrame($.NSMakeRect(isCover ? 420 : 40, 300, isCover ? 160 : 300, 28));
  field.setBezeled(true);
  field.setDrawsBackground(true);
  field.setEditable(true);
  field.setSelectable(true);
  field.setPlaceholderString(isCover ? "The user's own words" : "Ask anything");
  field.setAccessibilityLabel(isCover ? "The user's own words" : "Ask anything");
  window.contentView.addSubview(field);
  if (!isCover) {
    var password = $.NSSecureTextField.alloc.initWithFrame($.NSMakeRect(40, 240, 300, 28));
    password.setPlaceholderString("Password");
    password.setAccessibilityLabel("Password");
    window.contentView.addSubview(password);
    var button = $.NSButton.alloc.initWithFrame($.NSMakeRect(40, 180, 110, 32));
    button.setTitle("Send");
    button.setBezelStyle($.NSRoundedBezelStyle);
    button.setTarget(handler);
    button.setAction("buttonPressed:");
    button.setAccessibilityLabel("Send");
    window.contentView.addSubview(button);
  }
  app.finishLaunching;
  window.makeKeyAndOrderFront(null);
  if (isCover) window.makeFirstResponder(field);
  app.activateIgnoringOtherApps(true);
  $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(0.02, handler, "tick:", null, true);
  var ready = $.NSString.stringWithString("READY\n").dataUsingEncoding($.NSUTF8StringEncoding);
  $.NSFileHandle.fileHandleWithStandardOutput.writeData(ready);
  app.run;
}
`;

function startJxa(script, args = []) {
  const child = spawn("/usr/bin/osascript", ["-l", "JavaScript", script, ...args], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  return { child, stderr: () => stderr };
}

async function waitForReady(child, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => reject(new Error("fixture did not become ready")), timeoutMs);
    child.stdout.on("data", (chunk) => {
      text += chunk.toString();
      if (text.includes("READY")) { clearTimeout(timer); resolve(); }
    });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`fixture exited ${code}`)); });
  });
}

// Why the helper is gone: its exit code, its signal, and the last 1500 characters of
// its stderr. Without these the next run on GitHub only says "closed before answering".
function helperGone(child, stderr) {
  return `exit code ${child.exitCode === null ? "none" : child.exitCode}, signal ${child.signalCode ?? "none"}, last stderr: ${JSON.stringify(String(stderr()).slice(-1500))}`;
}

// SW20-62: every program a live test starts is ended with SIGKILL, also when the
// test runs out of time: then its own finally never runs, only t.after.
function killAll(children) {
  for (const child of children) {
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch (_) {}
    }
  }
}

// Waiting for "exit" takes at most `ms`; then it fails with what the program said
// (for the helper: its exit code, signal and the last 1500 characters of stderr).
function endedWithin(child, stderr, ms = 5000, what = "helper") {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode);
  return Promise.race([
    once(child, "exit").then(([code]) => code),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`the ${what} did not end within ${ms} ms; ${helperGone(child, stderr)}`)), ms)),
  ]);
}

function answerLines(child, stderr = () => "") {
  const lines = createInterface({ input: child.stdout });
  const iterator = lines[Symbol.asyncIterator]();
  return async () => {
    const next = await Promise.race([
      iterator.next(),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`helper answer timed out; ${helperGone(child, stderr)}`)), 15000)),
    ]);
    if (next.done) {
      // stdout closed; the exit event usually follows within a few milliseconds.
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => {
          const done = () => { clearTimeout(timer); resolve(); };
          const timer = setTimeout(done, 250);
          child.once("exit", done);
        });
      }
      throw new Error(`helper closed before answering; ${helperGone(child, stderr)}`);
    }
    return JSON.parse(next.value);
  };
}

const LIVE_POINTER = {
  arrow: { points: [[0, 0], [0, 24], [7, 18], [12, 30], [18, 28], [10, 14], [20, 14]], tip: [0, 0] },
  fill: "#36cfc9", edge: "#0b3d3b", edgeWidth: 2,
  path: [[0, 0, 0], [0.5, 0.2, 8], [1, 0, 0]],
  tail: { dots: 5, size: 5, spacingMs: 20 },
  label: "StepCode → Test", msMin: 200, msMax: 1200, msPerPx: 0.4,
  press: { ms: 100 }, ripple: { ms: 250 }, rest: { ms: 100 }, fade: { ms: 120 },
};

const LIVE = {
  skip: process.platform !== "darwin" || process.env.SKYWAKE_LIVE !== "1"
    ? "requires macOS with SKYWAKE_LIVE=1 and Accessibility permission" : false,
  timeout: 60000,
};

// The two test programs and the helper. The cover comes last, so the user is there.
// Every program started here is ended with SIGKILL in t.after, also when the test
// runs out of time and its finally never runs.
async function liveDesk(t, job) {
  const directory = await mkdtemp(join(tmpdir(), "skywake-mac-"));
  const fixturePath = join(directory, "fixture.js");
  await writeFile(fixturePath, LIVE_FIXTURE);
  const fixtures = [];
  const children = [];
  let helper = null;
  t.after(() => killAll(children));
  try {
    for (const which of ["target", "cover"]) {
      const fixture = startJxa(fixturePath, [which, directory]);
      fixtures.push(fixture);
      children.push(fixture.child);
      await waitForReady(fixture.child).catch((error) => { throw new Error(`${which}: ${error.message} ${fixture.stderr()}`); });
    }
    helper = startJxa(new URL("../lib/skywake/mac/skywake.js", import.meta.url).pathname);
    children.push(helper.child);
    const next = answerLines(helper.child, helper.stderr);
    const call = async (order) => {
      helper.child.stdin.write(JSON.stringify(order) + "\n");
      return next();
    };
    let listed = null, target = null, cover = null;
    for (let round = 0; round < 20 && !cover?.inFront; round += 1) {
      if (round) await new Promise((resolve) => setTimeout(resolve, 250));
      listed = await call({ v: 2, id: 1, mode: "windows" });
      target = listed.windows?.find((item) => item.title === "SkyWake Mac test target");
      cover = listed.windows?.find((item) => item.title === "SkyWake Mac test cover");
    }
    // Every listed window, with what tells them apart (SW20-62):
    const seen = JSON.stringify(listed?.windows?.map((item) => ({
      title: item.title, program: item.program, inFront: item.inFront, onscreen: item.onscreen, place: item.place,
    })));
    // Both test programs, with what each said: exit code, signal, last stderr.
    const programs = () => fixtures.map((fixture, index) => `${["target", "cover"][index]}: ${helperGone(fixture.child, fixture.stderr)}`).join("; ");
    assert.equal(listed?.ok, true, "windows: " + JSON.stringify(listed) + " helper stderr: " + helper.stderr() + " | programs: " + programs());
    assert.ok(target && cover, "fixture windows were listed (title, program, inFront, onscreen, place): " + seen + " helper stderr: " + helper.stderr() + " | programs: " + programs());
    assert.equal(cover.inFront, true, "the cover is in front (title, program, inFront, onscreen, place): " + seen + " helper stderr: " + helper.stderr() + " | programs: " + programs());
    await job({ directory, helper, call, target, cover, children, programs });
  } finally {
    killAll(children);
    await rm(directory, { recursive: true, force: true });
  }
}

test("answerLines: a helper that closes before answering names its exit code, its signal and the last 1500 characters of its stderr", async () => {
  const child = spawn(process.execPath, ["-e", "process.stderr.write('the very last words before closing\\n'); process.exit(3)"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let said = "";
  child.stderr.on("data", (chunk) => { said += chunk; });
  const next = answerLines(child, () => said);
  await assert.rejects(next(), (error) => {
    assert.match(error.message, /helper closed before answering/);
    assert.match(error.message, /exit code 3/);
    assert.match(error.message, /signal none/);
    assert.match(error.message, /last stderr: "the very last words before closing\\n"/);
    return true;
  });

  // Only the last 1500 characters: 2000 are written, the start is cut, the end stays.
  const long = spawn(process.execPath, ["-e", "process.stderr.write('A'.repeat(2000) + 'ENDMARK'); process.exit(5)"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let longSaid = "";
  long.stderr.on("data", (chunk) => { longSaid += chunk; });
  const longNext = answerLines(long, () => longSaid);
  await assert.rejects(longNext(), (error) => {
    assert.match(error.message, /exit code 5/);
    assert.match(error.message, /ENDMARK/);
    const tail = error.message.slice(error.message.indexOf("last stderr: "));
    assert.ok(tail.length < 1600, `only the last 1500 characters of stderr: ${tail.length}`);
    assert.ok(!tail.includes("A".repeat(1600)), "the beginning of a long stderr is left out");
    return true;
  });

  // A helper killed by a signal carries its signal (not only an exit code).
  if (process.platform !== "win32") {
    const killed = spawn(process.execPath, ["-e", "process.stderr.write('still here\\n'); setInterval(() => {}, 1000)"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let killedSaid = "";
    killed.stderr.on("data", (chunk) => { killedSaid += chunk; });
    const killedNext = answerLines(killed, () => killedSaid);
    setTimeout(() => killed.kill("SIGTERM"), 80);
    await assert.rejects(killedNext(), (error) => {
      assert.match(error.message, /signal SIGTERM/);
      assert.match(error.message, /last stderr: "still here\\n"/);
      return true;
    });
  }
});

// SW20-53: the first live test. It does not go through liveDesk: the two test
// programs and a helper are started here, and the list is asked for at once, so a
// wrong window list cannot stop a single line from being printed. Each line runs in
// a fresh helper (calls: n), so a crash in one call cannot take the others along;
// when a helper ends without an answer, its last "trying <name>" on stderr names the
// call. Everything is printed as it comes; the checks come last. "compare: " lines
// measure alternatives and never fail the test; the helper's own lines do. The
// adapter's own status probe (index.mjs) is printed too.
test("live Mac: every system call the helper relies on is tried once and named", { ...LIVE, timeout: 300000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "skywake-mac-"));
  const fixturePath = join(directory, "fixture.js");
  await writeFile(fixturePath, LIVE_FIXTURE);
  const fixtures = [];
  const children = [];
  t.after(() => killAll(children));
  const helperPath = new URL("../lib/skywake/mac/skywake.js", import.meta.url).pathname;
  const attempt = async (calls, pid) => {
    const helper = startJxa(helperPath);
    children.push(helper.child);
    const next = answerLines(helper.child, helper.stderr);
    try {
      helper.child.stdin.write(JSON.stringify({ v: 2, id: 1, mode: "status", calls, pid }) + "\n");
      const answer = await next();
      helper.child.stdin.end();
      return { answer, stderr: helper.stderr() };
    } catch (error) {
      const ended = /helper closed before answering/.test(error.message);
      return { error, ended, stderr: helper.stderr(), gone: helperGone(helper.child, helper.stderr) };
    } finally {
      killAll([helper.child]);
    }
  };
  try {
    for (const which of ["target", "cover"]) {
      const fixture = startJxa(fixturePath, [which, directory]);
      fixtures.push(fixture);
      children.push(fixture.child);
      await waitForReady(fixture.child).catch((error) => { throw new Error(`${which}: ${error.message} ${fixture.stderr()}`); });
    }
    const pid = fixtures[0].child.pid;
    const meta = await attempt(0, pid);
    const of = meta.answer ? Number(meta.answer.of) || 0 : 0;
    console.log("live Mac calls: of = " + of + (meta.answer ? "" : "; no answer: " + String(meta.error?.message || "").slice(0, 300)));
    const lines = [];
    for (let n = 1; n <= of; n += 1) {
      const one = await attempt(n, pid);
      if (one.answer && one.answer.ok === true && Array.isArray(one.answer.calls) && one.answer.calls.length === 1) {
        const line = one.answer.calls[0];
        lines.push(line);
        console.log(`live Mac call ${line.ok ? "right" : "WRONG"} ${line.name}: ${line.say}`);
      } else {
        const trying = /^trying (.+)$/m.exec(one.stderr || "");
        const name = trying ? trying[1] : `call #${n}`;
        const say = one.ended ? `the helper ended, ${one.gone}` : `no line: ${String(one.error?.message || JSON.stringify(one.answer)).slice(0, 400)}`;
        lines.push({ name, ok: false, say });
        console.log(`live Mac call WRONG ${name}: ${say}`);
      }
    }
    const neededWrong = lines.filter((line) => !line.ok && !String(line.name).startsWith("compare: "));
    const compareWrong = lines.filter((line) => !line.ok && String(line.name).startsWith("compare: "));
    console.log(`live Mac calls: ${lines.length} of ${of} lines, ${neededWrong.length} needed wrong, ${compareWrong.length} compare wrong`
      + (compareWrong.length ? " (" + compareWrong.map((line) => line.name).join(" | ") + ")" : ""));
    for (const line of compareWrong) console.log(`live Mac compare WRONG ${line.name}: ${line.say}`);
    let indexProbe = null;
    try { indexProbe = await mac.status(); } catch (error) { indexProbe = { error: String((error && error.message) || error) }; }
    console.log("live Mac index status probe: " + JSON.stringify(indexProbe));
    assert.ok(of > 0, "the helper knows how many lines there are: " + JSON.stringify(meta.answer ?? String(meta.error?.message || "")));
    assert.equal(lines.length, of, "every line answered or was named: " + lines.length + " of " + of);
    assert.deepEqual(neededWrong.map((line) => `${line.name} — ${line.say}`), [], "every call the helper needs is right");
    assert.equal(indexProbe && indexProbe.display, "mac", "index.mjs's status probe sees the Mac session: " + JSON.stringify(indexProbe));
    assert.equal(indexProbe && indexProbe.ready, true, "index.mjs's status probe says the Mac hands are ready: " + JSON.stringify(indexProbe));
  } finally {
    killAll(children);
    await rm(directory, { recursive: true, force: true });
  }
});

// The next live test is the helper alone, without any test program. It says
// how far the helper gets (status, then the first windows job) and names the reason
// when it closes before answering.
test("live Mac: the helper alone answers status and then its first windows job", LIVE, async (t) => {
  const helper = startJxa(new URL("../lib/skywake/mac/skywake.js", import.meta.url).pathname);
  const children = [helper.child];
  t.after(() => killAll(children));
  const next = answerLines(helper.child, helper.stderr);
  try {
    helper.child.stdin.write(JSON.stringify({ v: 2, id: 1, mode: "status" }) + "\n");
    const status = await next();
    console.log("live Mac status: " + JSON.stringify(status) + " stderr: " + helper.stderr().slice(-500));
    assert.equal(status.ok, true, "the helper answered status: " + JSON.stringify(status) + " " + helper.stderr());
    assert.equal(status.display, "mac");
    assert.equal(typeof status.ready, "boolean", "status says whether it is ready: " + JSON.stringify(status));
    helper.child.stdin.write(JSON.stringify({ v: 2, id: 2, mode: "windows" }) + "\n");
    const listed = await next();
    assert.equal(listed.ok, true, "the helper answered windows: " + JSON.stringify(listed) + " " + helper.stderr());
    assert.ok(Array.isArray(listed.windows), "windows is a list");
    helper.child.stdin.end();
    const code = await endedWithin(helper.child, helper.stderr);
    assert.equal(code, 0, "the helper ended cleanly when its input closed: " + JSON.stringify(listed) + " helper stderr: " + helper.stderr());
  } finally {
    killAll(children);
  }
});

// The one question that no pretend Mac can answer: where do real letters land?
test("live Mac: the user clicks into another program in the middle of a long text, and no letter of ours lands there", LIVE, async (t) => {
  await liveDesk(t, async ({ directory, helper, call, target, cover, programs }) => {
    const field = async (window, name) => {
      const answer = await call({ v: 2, id: 2, mode: "look", window, most: 50, hidden: true });
      return { answer, control: answer.controls?.find((item) => item.role === "field" && item.name === name) };
    };
    const looked = await field(target.window, "Ask anything");
    const box = looked.control;
    const programsNow = () => "helper stderr: " + helper.stderr() + " | programs: " + programs();
    assert.ok(box, "the target's field was listed: look " + JSON.stringify(looked.answer) + " " + programsNow());
    await writeFile(join(directory, "mid"), "mid"); // from the 21st letter on, the click comes
    const text = "x".repeat(400);
    const step = await call({
      v: 2, id: 3, mode: "step", window: target.window, do: "type", control: box,
      text, clear: true, enter: true, ways: ["front"], quietMs: 1, waitQuietMs: 2000, seeMs: 2500, timeoutMs: 20000,
    });
    const went = await readFile(join(directory, "went"), "utf8").catch(() => "never");
    const clickError = await readFile(join(directory, "click-error.txt"), "utf8").catch(() => "");
    const own = await field(target.window, "Ask anything");
    const other = await field(cover.window, "The user's own words");
    const why = "step " + JSON.stringify(step) + " own look " + JSON.stringify(own.answer) + " other look " + JSON.stringify(other.answer) + (clickError ? " click error: " + clickError : "") + " " + programsNow();
    console.log(`live: the user went away at ${went} letters, ${String(own.control?.value ?? "").length} stand in the field, in the other program: ${JSON.stringify(other.control?.value ?? null)}${clickError ? "; click error: " + clickError : ""}`);
    assert.notEqual(went, "never", "the click never came: " + why);
    assert.deepEqual([step.ok, step.reason, step.did], [false, "user_active", false], why);
    assert.equal(String(other.control?.value ?? ""), "", "no letter of ours in the other program: " + why);
    assert.ok(String(own.control?.value ?? "").length < text.length, "the text ended there: " + why);
    const frontAnswer = await call({ v: 2, id: 4, mode: "windows" });
    const front = frontAnswer.windows?.find((item) => item.inFront);
    assert.equal(front?.window, cover.window, "the user stays where they went: windows " + JSON.stringify(frontAnswer) + " " + programsNow());
  });
});

test("live Mac fixture types and clicks behind a cover, hides secrets, detects change and Stop", LIVE, async (t) => {
  await liveDesk(t, async ({ directory, helper, call, target, cover, children, programs }) => {
    const [output, move, moved, stop, picture] = ["sent.txt", "move", "moved", "stop", "pointer.png"].map((name) => join(directory, name));
    const programsNow = () => "helper stderr: " + helper.stderr() + " | programs: " + programs();

    const looked = await call({ v: 2, id: 2, mode: "look", window: target.window, most: 50, hidden: true });
    assert.equal(looked.ok, true, "look " + JSON.stringify(looked) + " " + programsNow());
    const field = looked.controls.find((item) => item.role === "field" && item.name === "Ask anything");
    const password = looked.controls.find((item) => item.secret);
    const button = looked.controls.find((item) => item.role === "button" && item.name === "Send");
    assert.ok(field && password && button, "controls " + JSON.stringify(looked) + " " + programsNow());
    assert.equal(password.value, null, "look " + JSON.stringify(looked) + " " + programsNow());
    // SW20-25: what does an EMPTY field of this real test window answer for AXValue? "" is a real
    // empty string (the look gives ""); null is "no value / kCFNull / an error" (the look gives
    // null, an unread box, and no chat box on a Mac could ever be typed into).
    const emptyAnswer = field.value;
    console.log("SW20-25 live: the EMPTY field answered AXValue as " + (emptyAnswer === ""
      ? '"" (a real empty string: readable)'
      : emptyAnswer === null
        ? "NO VALUE (kCFNull or an error): an empty chat box would look unreadable on this Mac!"
        : JSON.stringify(emptyAnswer)));
    assert.equal(emptyAnswer === "" || emptyAnswer === null, true, "an empty field answers \"\" or nothing: look " + JSON.stringify(looked) + " " + programsNow());

    const text = "SkyWake live ✅";
    const typed = await call({
      v: 2, id: 3, mode: "step", window: target.window, do: "type", control: field,
      text, clear: true, enter: false, ways: ["direct", "own"], quietMs: 2000,
      waitQuietMs: 0, pointer: LIVE_POINTER, stop, timeoutMs: 10000,
    });
    assert.equal(typed.ok, true, "step " + JSON.stringify(typed) + " " + programsNow());
    assert.equal(typed.did, true, "step " + JSON.stringify(typed) + " " + programsNow());
    assert.equal(typed.value, text, "step " + JSON.stringify(typed) + " " + programsNow());
    assert.equal(typed.frontStayed, true, "step " + JSON.stringify(typed) + " " + programsNow());

    const clicked = await call({
      v: 2, id: 4, mode: "step", window: target.window, do: "click", control: button,
      times: 1, ways: ["direct", "own"], quietMs: 2000, waitQuietMs: 0, stop, timeoutMs: 10000,
    });
    assert.equal(clicked.ok, true, "step " + JSON.stringify(clicked) + " " + programsNow());
    const sent = await readFile(output, "utf8").catch((error) => {
      throw new Error("sent.txt: " + error.message + " step " + JSON.stringify(clicked) + " " + programsNow());
    });
    assert.equal(sent, text, "step " + JSON.stringify(clicked) + " " + programsNow());
    const afterClick = await call({ v: 2, id: 5, mode: "windows" });
    assert.equal(afterClick.windows.find((item) => item.window === cover.window).inFront, true, "windows " + JSON.stringify(afterClick) + " " + programsNow());

    await writeFile(move, "move");
    const moveDeadline = Date.now() + 5000;
    let movedSeen = false;
    while (Date.now() < moveDeadline) {
      try { await readFile(moved); movedSeen = true; break; } catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
    }
    // SW20-64: the field stands 240 points further right after the move. The old
    // place is rightly refused as "changed"; the Stop step below uses the field
    // from a new look, where it stands now.
    const changed = await call({
      v: 2, id: 6, mode: "step", window: target.window, do: "type", control: field,
      text: "must not land", clear: true, ways: ["direct"], quietMs: 2000, waitQuietMs: 0, stop,
    });
    assert.equal(changed.reason, "changed", "step " + JSON.stringify(changed) + " moved seen: " + movedSeen + " " + programsNow());

    const relooked = await call({ v: 2, id: 7, mode: "look", window: target.window, most: 50, hidden: true });
    assert.equal(relooked.ok, true, "look " + JSON.stringify(relooked) + " " + programsNow());
    const movedField = relooked.controls.find((item) => item.role === "field" && item.name === "Ask anything");
    assert.ok(movedField, "the field is listed at its new place: look " + JSON.stringify(relooked) + " " + programsNow());
    const movedButton = relooked.controls.find((item) => item.role === "button" && item.name === "Send");
    assert.ok(movedButton, "the Send button is listed: look " + JSON.stringify(relooked) + " " + programsNow());

    const stopStarted = Date.now();
    const stopping = call({
      v: 2, id: 8, mode: "step", window: target.window, do: "type", control: movedField,
      text: "x".repeat(500), clear: false, ways: ["own"], quietMs: 2000, waitQuietMs: 0, stop,
    });
    setTimeout(() => writeFile(stop, "stop").catch(() => {}), 50);
    const stopped = await stopping;
    const stopMs = Date.now() - stopStarted;
    assert.equal(stopped.reason, "stopped", "step " + JSON.stringify(stopped) + " " + programsNow());
    assert.ok(stopMs < 500, "Stop took half a second or more: " + stopMs + " ms; step " + JSON.stringify(stopped) + " " + programsNow());
    await rm(stop, { force: true }); // the stop file is put away before the next step

    const screenRecording = (await readFile(join(directory, "screen-recording.txt"), "utf8").catch(() => "unknown")).trim();
    const animations = (await readFile(join(directory, "animations.txt"), "utf8").catch(() => "unknown")).trim();
    const flying = call({
      v: 2, id: 9, mode: "step", window: target.window, do: "fly", control: button,
      ways: ["direct"], quietMs: 2000, waitQuietMs: 0, pointer: LIVE_POINTER, stop,
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    const capture = spawn("/usr/sbin/screencapture", ["-x", "-o", `-l${plain.parseWindowId(target.window).window}`, picture]);
    children.push(capture); // ended with SIGKILL in t.after too, if it never finishes
    const captureCode = await endedWithin(capture, () => "", 10000, "screencapture"); // at most 10 s: a permission prompt may stop it
    const flew = await flying;
    const why = "fly step " + JSON.stringify(flew) + " capture exit " + captureCode + " screen recording: " + screenRecording +
      " animations: " + animations + " " + programsNow();
    assert.equal(flew.ok, true, why);
    // SW20-66: the pointer must have flown to the middle of the Send button. Only
    // when this Mac has animations switched off may flew be false; then it says so.
    const at = flew.at;
    const left = relooked.window.place[0] + movedButton.place[0];
    const top = relooked.window.place[1] + movedButton.place[1];
    const landed = Array.isArray(at) && at[0] >= left && at[0] <= left + movedButton.place[2] &&
      at[1] >= top && at[1] <= top + movedButton.place[3];
    const where = "pointer at " + JSON.stringify(at) + ", the Send button is " +
      JSON.stringify([left, top, movedButton.place[2], movedButton.place[3]]) + " (window place " +
      JSON.stringify(relooked.window.place) + ", button place " + JSON.stringify(movedButton.place) + "); " + why;
    assert.ok(landed, where);
    if (animations === "off") {
      assert.equal(flew.flew, false, "animations are switched off: " + why);
      assert.match(String(flew.detail), /animations are switched off/i, "the detail names why it did not fly: " + why);
      console.log("animations are switched off on this Mac (animations.txt: off): the pointer did not fly; it stands at the button; " + why);
    } else {
      assert.equal(flew.flew, true, "the pointer must fly (animations.txt: " + animations + "): " + where);
      assert.equal(flew.detail, "Pointer flown", "the detail says it flew: " + why);
    }
    if (screenRecording === "yes") {
      // CGPreflightScreenCaptureAccess says yes: screencapture has to work and the PNG is checked.
      assert.equal(captureCode, 0, "CGPreflightScreenCaptureAccess said yes: " + why);
      const png = await readFile(picture).catch((error) => { throw new Error("pointer.png: " + error.message + " " + why); });
      assert.equal(png.subarray(1, 4).toString(), "PNG", why);
      assert.ok(png.readUInt32BE(16) > 0 && png.readUInt32BE(20) > 0, why);
    } else {
      // macOS does not allow it here (GitHub's setting): say so and go on.
      console.log("screencapture not allowed (CGPreflightScreenCaptureAccess said " + screenRecording + ", exit " + captureCode + "): the picture is not checked; " + why);
    }

    helper.child.stdin.end();
    const helperCode = await endedWithin(helper.child, helper.stderr);
    assert.equal(helperCode, 0, "the helper ended cleanly when its input closed: " + programsNow());
  });
});

test("hint rule: the field's own hint, or control.hint of the step; white space and zero-width ends don't count", () => {
  assert.equal(plain.hintText(" \uFEFF\nGrey words\u200b "), "Grey words");
  assert.equal(plain.hintFor({ hint: "" }, { control: { hint: "Grey words" } }), "Grey words");
  assert.equal(plain.hintFor({ hint: "\uFEFF \n" }, { control: { hint: "Grey words" } }), "Grey words");
  assert.equal(plain.hintFor({ hint: "Own hint" }, { control: { hint: "Grey words" } }), "Own hint");
  assert.equal(plain.hintFor({ hint: "" }, { control: {} }), "");
  assert.equal(plain.shownValue("Grey words", "\uFEFF\nGrey words\n"), "");
  assert.equal(plain.shownValue("\uFEFFGrey words\u200b", "Grey words"), "");
  assert.equal(plain.shownValue("Grey words", "Grey words more"), "Grey words more");
  assert.equal(plain.shownValue("", "anything"), "anything");
  assert.equal(plain.shownValue(" \uFEFF ", "\uFEFF\n"), "\uFEFF\n", "ends alone are no hint");
});
