// SkyWake 2.0 macOS helper.
// Adapted from Opensky controls/mac.js, front.js, window-mac.js, forward-mac.js,
// mac-keys.js, permissions.js and native.js (MIT, Copyright (c) 2026 Saad Kamal
// and Opensky contributors), and cua-driver/mac/{ax_actions,ax_enablement,
// input_ax_actions,input_keyboard,os_text,os_value,cursor_overlay,cursor_shape,
// focus_front,os_front}.rs (MIT, Copyright (c) 2026 Cua AI, Inc.).
// The window-relative nonactivating panel also follows OpenSkydive's
// Sources/OpenSkydive/Overlay.swift (MIT, Copyright (c) 2026 Nafis Faysal).

"use strict";

// The plain half: no macOS objects, no I/O, safe to require in Node.
const AX_ROLES = Object.freeze({
  AXTextField: "field",
  AXTextArea: "field",
  AXSearchField: "field",
  AXComboBox: "combo",
  AXButton: "button",
  AXLink: "link",
  AXCheckBox: "check",
  AXRadioButton: "radio",
  AXPopUpButton: "combo",
  AXList: "list",
  AXOutline: "list",
  AXRow: "item",
  AXCell: "item",
  AXListItem: "item",
  AXTab: "tab",
  AXTabButton: "tab",
  AXMenuItem: "menu",
  AXMenu: "menu",
  AXSlider: "slider",
  AXStaticText: "text",
  AXImage: "picture",
  AXDocument: "document",
  AXWebArea: "document",
  AXGroup: "group",
  AXToolbar: "group",
  AXScrollArea: "group",
  AXSplitGroup: "group",
  AXSheet: "group",
});

const TEXT_ROLES = new Set(["field", "combo"]);
const CLICK_ROLES = new Set(["button", "link", "check", "radio", "tab", "menu", "item"]);
const CONTAINER_ROLES = new Set([
  "AXGroup", "AXToolbar", "AXWebArea", "AXScrollArea", "AXSplitGroup",
  "AXTabGroup", "AXRadioGroup", "AXSheet", "AXDrawer", "AXPopover",
  "AXList", "AXTable", "AXOutline", "AXRow", "AXCell", "AXGrid", "AXMenu",
  "AXLayoutArea", "AXLayoutItem", "AXUnknown", "AXHeading",
]);
const ROLE_PRIORITY = Object.freeze({
  field: 0, button: 1, link: 2, check: 3, combo: 4, radio: 5,
  tab: 6, item: 7, menu: 8, list: 9, slider: 10, text: 11,
  picture: 12, document: 13, group: 14,
});

const KEY_CODES = Object.freeze({
  enter: 36, escape: 53, tab: 48, shift_tab: 48,
  up: 126, down: 125, left: 123, right: 124,
  pageup: 116, pagedown: 121, home: 115, end: 119,
  backspace: 51, delete: 117, space: 49,
  a: 0, l: 37,
});
const MODIFIER_FLAGS = Object.freeze({ mod: 1 << 20, shift: 1 << 17, ctrl: 1 << 18, alt: 1 << 19 });
const MODIFIER_CODES = Object.freeze({ mod: 55, shift: 56, ctrl: 59, alt: 58 });
// What one letter takes at most: 8 ms pause, the look before it, the two events. And what the look
// at the finished text needs at the end.
const LETTER_MS = 12;
const READ_BACK_MS = 1000;

function parseWindowId(value) {
  const match = /^w:(\d+):(\d+)$/.exec(String(value ?? ""));
  if (!match) return null;
  const window = Number(match[1]);
  const pid = Number(match[2]);
  return Number.isSafeInteger(window) && window > 0 && Number.isSafeInteger(pid) && pid > 0
    ? { window, pid, id: `w:${window}:${pid}` }
    : null;
}

function makeWindowId(window, pid) {
  const parsed = parseWindowId(`w:${window}:${pid}`);
  return parsed ? parsed.id : null;
}

function windowMatches(expected, actual) {
  const left = parseWindowId(typeof expected === "string" ? expected : (expected?.id ?? expected?.window));
  const right = parseWindowId(typeof actual === "string" ? actual : (actual?.id ?? actual?.window));
  return Boolean(left && right && left.window === right.window && left.pid === right.pid);
}

function selectWindow(windows, program) {
  const wanted = String(program ?? "").toLowerCase();
  return (Array.isArray(windows) ? windows : []).filter((item) =>
    String(item.program ?? "").toLowerCase() === wanted && parseWindowId(item.window));
}

function roleFor(axRole, subrole = "") {
  if (axRole === "AXTextField" && subrole === "AXSecureTextField") return "field";
  if (axRole === "AXTabButton" || subrole === "AXTabButton") return "tab";
  if (axRole === "AXSwitch") return "check";
  return AX_ROLES[axRole] ?? "group";
}

function isSecret(axRole, subrole) {
  return axRole === "AXSecureTextField" || subrole === "AXSecureTextField";
}

function controlId(windowId, path, role) {
  const parsed = parseWindowId(windowId);
  if (!parsed || !Array.isArray(path) || path.some((n) => !Number.isSafeInteger(n) || n < 0)) return "";
  return `${parsed.window}.${parsed.pid}.${path.join(".")}.${role}`;
}

function controlPathId(windowId, value) {
  const parsed = parseWindowId(windowId);
  const match = typeof value === "string"
    ? new RegExp(`^${parsed?.window}\\.${parsed?.pid}\\.([0-9.]+)\\.([a-z]+)$`).exec(value)
    : null;
  return match ? { path: match[1].split(".").map(Number), role: match[2] } : null;
}

function nearPlace(a, b, tolerance = 8) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length < 4 || b.length < 4) return false;
  return a.slice(0, 4).every((value, index) =>
    Number.isFinite(value) && Number.isFinite(b[index]) && Math.abs(value - b[index]) <= tolerance);
}

function sameControl(expected, actual, tolerance = 8) {
  return Boolean(expected && actual && expected.id && expected.id === actual.id &&
    expected.role === actual.role && expected.name === actual.name &&
    nearPlace(expected.place, actual.place, tolerance));
}

function controlPriority(control) {
  return ROLE_PRIORITY[control?.role] ?? 99;
}

function controlPlace(axPosition, axSize, windowPlace, scale = 1) {
  if (!axPosition || !axSize || !Array.isArray(windowPlace) || windowPlace.length < 4) return null;
  const x = (Number(axPosition.x) - Number(windowPlace[0])) * scale;
  const y = (Number(axPosition.y) - Number(windowPlace[1])) * scale;
  const width = Number(axSize.width) * scale;
  const height = Number(axSize.height) * scale;
  const values = [x, y, width, height];
  if (!values.every(Number.isFinite) || width <= 0 || height <= 0) return null;
  const ww = Number(windowPlace[2]) * scale;
  const wh = Number(windowPlace[3]) * scale;
  if (x + width <= 0 || y + height <= 0 || x >= ww || y >= wh) return null;
  return [Math.round(x), Math.round(y), Math.round(width), Math.round(height)];
}

function keyPlan(name) {
  const raw = String(name ?? "").trim().toLowerCase();
  const chord = raw.split("+");
  if (!chord.length || chord.length > 5) return null;
  const last = chord.pop();
  if (!Object.hasOwn(KEY_CODES, last)) return null;
  if (chord.some((key) => !Object.hasOwn(MODIFIER_FLAGS, key))) return null;
  if (last === "shift_tab" && !chord.includes("shift")) chord.push("shift");
  const modifiers = [...new Set(chord)];
  return {
    key: last === "shift_tab" ? "tab" : last,
    code: KEY_CODES[last],
    modifiers,
    flags: modifiers.reduce((flags, key) => flags | MODIFIER_FLAGS[key], 0),
    printableChord: modifiers.length > 0 && Object.hasOwn(KEY_CODES, last) && ["a", "l"].includes(last),
  };
}

// One key event carries one letter. An event may hold 20, but then 20 land in the wrong window at
// once, and a Chromium page behind other windows drops them (cua-driver).
function textLetters(text) {
  return [...String(text ?? "")];
}

// Letter by letter takes time. A text that doesn't fit into what is left isn't begun: half of it
// would stand in the field.
function lettersThatFit(ms) {
  return Math.max(0, Math.floor((Number(ms) - READ_BACK_MS) / LETTER_MS));
}

function pointInWindow(point, place) {
  if (!point || !Array.isArray(place) || place.length < 4) return false;
  return point.x >= place[0] && point.y >= place[1] &&
    point.x <= place[0] + place[2] && point.y <= place[1] + place[3];
}

function controlCenter(control, window) {
  if (!control || !Array.isArray(control.place) || !Array.isArray(window?.place)) return null;
  const x = window.place[0] + control.place[0] + control.place[2] / 2;
  const y = window.place[1] + control.place[1] + control.place[3] / 2;
  return pointInWindow({ x, y }, window.place) ? { x, y } : null;
}

function flightDuration(distance, pointer = {}) {
  const msMax = Number.isFinite(pointer.msMax) ? pointer.msMax : 900;
  const msMin = Number.isFinite(pointer.msMin) ? pointer.msMin : 180;
  const msPerPx = Number.isFinite(pointer.msPerPx) ? pointer.msPerPx : 0.45;
  return Math.max(0, Math.min(msMax, msMin + Math.max(0, distance) * msPerPx));
}

function entryPoint(from, target, window) {
  if (Array.isArray(from) && from.length >= 2 && Number.isFinite(from[0]) && Number.isFinite(from[1])) {
    return { x: from[0], y: from[1] };
  }
  if (from && Number.isFinite(from.x) && Number.isFinite(from.y)) return { x: from.x, y: from.y };
  const place = Array.isArray(window) ? window : window?.place;
  if (!Array.isArray(place)) return { x: target.x, y: target.y };
  const [x, y, width, height] = place;
  const candidates = [
    { distance: target.y - y, point: { x: target.x, y } },
    { distance: y + height - target.y, point: { x: target.x, y: y + height } },
    { distance: target.x - x, point: { x, y: target.y } },
    { distance: x + width - target.x, point: { x: x + width, y: target.y } },
  ];
  candidates.sort((a, b) => a.distance - b.distance);
  return candidates[0].point;
}

function pointerFrame(pointer, from, target, window, elapsedMs, { reduceMotion = false } = {}) {
  const start = entryPoint(from, target, window);
  const distance = Math.hypot(target.x - start.x, target.y - start.y);
  const duration = flightDuration(distance, pointer);
  if (reduceMotion || duration === 0) {
    return { x: target.x, y: target.y, angle: 0, progress: 1, flew: false, done: true };
  }
  const progress = Math.max(0, Math.min(1, elapsedMs / duration));
  const rows = Array.isArray(pointer?.path) && pointer.path.length ? pointer.path : [[0, 0, 0], [1, 0, 0]];
  const at = progress * (rows.length - 1);
  const first = rows[Math.floor(at)];
  const second = rows[Math.min(rows.length - 1, Math.floor(at) + 1)];
  const part = at - Math.floor(at);
  const along = Number(first[0]) + (Number(second[0]) - Number(first[0])) * part;
  const side = Number(first[1]) + (Number(second[1]) - Number(first[1])) * part;
  const tilt = Number(first[2]) + (Number(second[2]) - Number(first[2])) * part;
  const dx = target.x - start.x;
  const dy = target.y - start.y;
  const turn = dx >= 0 ? 1 : -1;
  return {
    x: start.x + dx * along + dy * side * turn,
    y: start.y + dy * along - dx * side * turn,
    angle: tilt * turn,
    progress,
    flew: true,
    done: progress >= 1,
  };
}

function pointerTail(pointer, from, target, window, elapsedMs, count) {
  const dots = Math.max(0, Math.min(20, Number(count ?? pointer?.tail?.dots ?? 0)));
  const duration = flightDuration(Math.hypot(target.x - from.x, target.y - from.y), pointer);
  const tail = [];
  for (let index = dots; index > 0; index -= 1) {
    const age = Number(pointer?.tail?.spacingMs ?? 28) * index;
    tail.push(pointerFrame(pointer, from, target, window, elapsedMs - age));
  }
  return { dots: tail, duration };
}

function userActive({ frontmostPid, targetPid, lastInputSeconds, quietMs = 2000, secureEventInput = false }) {
  if (secureEventInput) return true;
  return Number(frontmostPid) === Number(targetPid) &&
    Number.isFinite(lastInputSeconds) && lastInputSeconds < Math.max(0, Number(quietMs)) / 1000;
}

function statusDecision({ trusted, locked, noSession = false, display = "mac", ways = ["direct", "own", "front"] }) {
  if (noSession) {
    return { ready: false, display: "none", ways: [], missing: [{
      id: "display",
      say: "The Mac has no active display session.",
      fix: "Run TheDelegator in the Mac desktop session.",
    }] };
  }
  if (!trusted) {
    return {
      ready: false,
      display: "mac",
      ways: [],
      missing: [{
        id: "accessibility",
        say: "macOS must allow TheDelegator to control other apps.",
        fix: "System Settings, Privacy & Security, Accessibility: switch on the app that runs the hub",
      }],
    };
  }
  if (locked) {
    return { ready: false, display: "mac", ways: [], missing: [{
      id: "screen_locked",
      say: "The screen is locked.",
      fix: "Unlock the Mac and try again.",
    }] };
  }
  return { ready: true, display, ways, missing: [] };
}

function normalizeText(value) {
  return String(value ?? "").replace(/\r\n?/g, "\n")
    .replace(/^[\s\u200b\u200c\u200d\u2060\ufeff]+|[\s\u200b\u200c\u200d\u2060\ufeff]+$/g, "");
}

function exactText(seen, wanted) {
  return seen !== null && seen !== undefined && normalizeText(seen) === normalizeText(wanted);
}

function textChanged(before, after, text) {
  if (before === null || before === undefined || after === null || after === undefined) return false;
  return after !== before && String(after).includes(String(text));
}

function typeDid(before, after, text, clear) {
  if (after === null || after === undefined) return false;
  if (clear) return exactText(after, text);
  return String(text).length > 0 && textChanged(before, after, text);
}

function tickValue(value) {
  return value === 2 || value === "mixed" ? "mixed" : value === 1 || value === "on" ? "on" : "off";
}

// White space and signs without a width at the two ends don't count (docs/skywake.md).
function hintText(value) {
  return String(value ?? "").replace(/^[\s\u200b\u200c\u200d\u2060\ufeff]+|[\s\u200b\u200c\u200d\u2060\ufeff]+$/g, "");
}

// The field's own hint, or else control.hint of the step when the field names none.
function hintFor(control, job) {
  const own = String(control?.hint ?? "");
  return hintText(own) ? own : String(job?.control?.hint ?? "");
}

function shownValue(hint, value) {
  const wanted = hintText(hint);
  if (!wanted || value === null || value === undefined) return value;
  return hintText(value) === wanted ? "" : value;
}

function failureAnswer(job, reason, detail = "", extra = {}) {
  return { v: 2, id: job?.id ?? null, ok: false, reason, detail, ...extra };
}

function successAnswer(job, detail = "", extra = {}) {
  return { v: 2, id: job?.id ?? null, ok: true, reason: null, detail, ...extra };
}

function asciiJson(value) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (character) =>
    "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
}

function allowedWays(job) {
  const wanted = Array.isArray(job?.ways) ? job.ways : ["direct", "own"];
  return wanted.filter((way) => ["direct", "own", "front"].includes(way));
}

function canOwnKeys(window, control, appState) {
  if (!TEXT_ROLES.has(control?.role)) return false;
  const windows = Array.isArray(appState?.windows) ? appState.windows.filter((item) => item.pid === window.pid) : [];
  if (windows.length > 1 && appState?.mainWindow !== window.window) return false;
  return true;
}

function chooseControls(controls, most) {
  const limit = Math.max(0, Math.min(1000, Number.isFinite(most) ? Math.floor(most) : 200));
  const sorted = (Array.isArray(controls) ? controls : []).slice().sort((a, b) =>
    controlPriority(a) - controlPriority(b) || Number(a.n) - Number(b.n));
  return { controls: sorted.slice(0, limit), more: Math.max(0, sorted.length - limit) };
}

// The native half. Every macOS call lives in a small function so a binding that
// behaves differently on GitHub's Mac can be replaced without touching policy.
if (typeof $ !== "undefined" && typeof ObjC !== "undefined") {
(function () {
  // A framework this Mac will not load must not end the helper before its first
  // answer: each import is tried on its own. Foundation and ApplicationServices
  // are the bridge itself; stdlib is where malloc and free come from (the stdin
  // poll buffer, bound like any C function); QuartzCore (the pointer's layers)
  // is loaded where it is used, inside a try.
  for (const framework of ["Foundation", "AppKit", "ApplicationServices", "CoreGraphics", "stdlib"]) {
    try { ObjC.import(framework); } catch (_) {}
  }
  function standardHandle(which) {
    try {
      if (which === "in") return $.NSFileHandle.fileHandleWithStandardInput;
      if (which === "out") return $.NSFileHandle.fileHandleWithStandardOutput;
      return $.NSFileHandle.fileHandleWithStandardError;
    } catch (_) {
      return null;
    }
  }
  const STDIN = standardHandle("in");
  const STDOUT = standardHandle("out");
  const STDERR = standardHandle("err");
  function defaultManager() {
    try { return $.NSFileManager.defaultManager; } catch (_) { return null; }
  }
  function sharedWorkspace() {
    try { return $.NSWorkspace.sharedWorkspace; } catch (_) { return null; }
  }
  const FILE_MANAGER = defaultManager();
  const WORKSPACE = sharedWorkspace();
  const STARTED = Date.now();
  let inputBuffer = "";
  let currentStop = null;
  let pointerState = null;
  const unminimised = [];
  let lastAxCode = 0;
  // An AX call of the current job returned -25204 (the program stopped answering).
  let jobCannotComplete = false;
  // The current look or step job's own limit (Date.now() value); inner waits never outlast it.
  let currentLimit = Infinity;

  // Real JXA: ObjC.bindFunction returns undefined and hangs the function on $;
  // it is called as $.name(...). On macOS 26 the bridge already offers most of
  // these names with its own typing: an object result comes back as a raw Ref
  // pointer, and handing that pointer on as an argument ends the helper with
  // SIGSEGV. So bind() ALWAYS registers our own signature, also for a name the
  // bridge already has; the bound function then replaces the bridge's on $.
  // The bridge's own functions are kept in NATIVE only for the self-check's
  // "compare: " lines, which never hand their result on to anything.
  // Every system object (AXUIElement, AXValue, CFArray, CGEvent, event source,
  // keyboard layout) is "id" as result and as argument; an object out argument
  // is "id*" with an empty Ref(), without a space. "void *" is only plain memory.
  const BOUND_NAMES = [
    "CGSessionCopyCurrentDictionary", "CGWindowListCopyWindowInfo",
    "IsSecureEventInputEnabled", "CGEventSourceSecondsSinceLastEventType",
    "CGEventSourceFlagsState", "CGEventCreateKeyboardEvent", "CGEventSetFlags",
    "CGEventKeyboardSetUnicodeString", "CGEventPostToPid",
    "CFRelease", "AXUIElementCreateApplication",
    "AXUIElementCopyAttributeValue", "AXUIElementCopyMultipleAttributeValues",
    "AXUIElementSetAttributeValue", "AXUIElementPerformAction",
    "AXUIElementCopyActionNames", "AXUIElementSetMessagingTimeout",
    "AXValueGetValue", "AXValueCreate",
    "CGPreflightScreenCaptureAccess",
  ];
  const NATIVE = new Map(); // functions the bridge already had, before anything was bound
  for (const name of BOUND_NAMES) {
    try { if (typeof $[name] === "function") NATIVE.set(name, $[name]); } catch (_) {}
  }
  const NATIVE_NAMES = BOUND_NAMES.filter((name) => NATIVE.has(name));

  function register(name, result, args) {
    try { ObjC.bindFunction(name, [result, args]); return true; } catch (_) { return false; }
  }

  function fromDollar(name) {
    let fn = null;
    try { fn = $[name]; } catch (_) { fn = null; }
    return typeof fn === "function" ? fn : null;
  }

  function bind(name, result, args) {
    register(name, result, args);
    return function (...values) {
      const fn = fromDollar(name);
      if (!fn) throw new SkyWakeError("not_allowed", `macOS does not provide ${name}.`);
      return fn(...values);
    };
  }

  const CG_WINDOW_ARGS = ["unsigned int", "unsigned int"];
  const secureInput = bind("IsSecureEventInputEnabled", "bool", []);
  const lastEvent = bind("CGEventSourceSecondsSinceLastEventType", "double", ["int", "unsigned int"]);
  const sourceFlags = bind("CGEventSourceFlagsState", "unsigned long", ["int"]);
  const createKeyboard = bind("CGEventCreateKeyboardEvent", "id", ["id", "unsigned short", "bool"]);
  const setEventFlags = bind("CGEventSetFlags", "void", ["id", "unsigned long"]);
  const setUnicode = bind("CGEventKeyboardSetUnicodeString", "void", ["id", "unsigned long", "void *"]);
  const postToPid = bind("CGEventPostToPid", "void", ["int", "id"]);
  const cfRelease = bind("CFRelease", "void", ["id"]);
  const cgSession = bind("CGSessionCopyCurrentDictionary", "id", []);
  const cgWindowList = bind("CGWindowListCopyWindowInfo", "id", CG_WINDOW_ARGS);
  const axCreateApplication = bind("AXUIElementCreateApplication", "id", ["unsigned int"]);
  const axCopyAttribute = bind("AXUIElementCopyAttributeValue", "int", ["id", "id", "id*"]);
  const axCopyMultiple = bind("AXUIElementCopyMultipleAttributeValues", "int", ["id", "id", "unsigned int", "id*"]);
  const axSetAttribute = bind("AXUIElementSetAttributeValue", "int", ["id", "id", "id"]);
  const axPerformAction = bind("AXUIElementPerformAction", "int", ["id", "id"]);
  const axCopyActionNames = bind("AXUIElementCopyActionNames", "int", ["id", "id*"]);
  const axSetMessagingTimeout = bind("AXUIElementSetMessagingTimeout", "int", ["id", "float"]);
  const axValueGetValue = bind("AXValueGetValue", "bool", ["id", "unsigned int", "void *"]);
  const axValueCreate = bind("AXValueCreate", "id", ["unsigned int", "void *"]);
  // SW20-66: the bridge does not offer CGPreflightScreenCaptureAccess by itself
  // (on a real Mac $.CGPreflightScreenCaptureAccess is undefined); it has to be
  // bound like the other C calls, or a missing Screen Recording permission is
  // never noticed.
  const preflightScreenCapture = bind("CGPreflightScreenCaptureAccess", "bool", []);

  // Apple documents one way to hand nil into an "id" slot: $() with no arguments
  // (the open JXA examples write $.CGEventCreateKeyboardEvent($(), key, down)).
  // What JXA makes of a plain null there is documented nowhere. Made lazily, after
  // the bridge is there; on a Mac where $() should fail, plain null is the old guess.
  let nilIDMade = false;
  let nilIDValue = null;
  function nilID() {
    if (!nilIDMade) {
      nilIDMade = true;
      try { nilIDValue = $(); } catch (_) { nilIDValue = null; }
    }
    return nilIDValue;
  }

  class SkyWakeError extends Error {
    constructor(reason, detail, extra = {}) {
      super(detail || reason);
      this.reason = reason;
      this.detail = detail || "";
      this.extra = extra;
    }
  }

  function note(text) {
    try {
      const data = $.NSString.stringWithString(String(text)).dataUsingEncoding($.NSUTF8StringEncoding);
      STDERR.writeData(data);
    } catch (_) {}
  }

  function writeAnswer(value, job) {
    if (!STDOUT) return;
    if (job?.mode === "step" && job.do === "type") value.letters = job.letters;
    const data = $.NSString.stringWithString(asciiJson(value) + "\n").dataUsingEncoding($.NSUTF8StringEncoding);
    STDOUT.writeData(data);
  }

  // Waits, and during a step or an open looks every 25 ms who is in front.
  function pump(seconds) {
    const end = Date.now() + Math.max(0, seconds) * 1000;
    do {
      const left = Math.max(0, end - Date.now());
      const until = $.NSDate.dateWithTimeIntervalSinceNow((watch ? Math.min(left, LOOK_MS) : left) / 1000);
      $.NSRunLoop.currentRunLoop.runUntilDate(until);
      lookAtFront();
    } while (Date.now() < end);
  }

  // Is a job waiting on standard input? poll(2) is only an optimisation that lets
  // the idle loop keep ticking the pointer. Where this Mac does not give us poll
  // or a usable malloc buffer, say "ready" and let the blocking read wait instead:
  // the helper must not end before its first answer (macOS 26 on arm64 closed at
  // the very first "windows" job).
  //
  // malloc/free come with the stdlib framework and are C functions like any other:
  // they have to be bound too ($.malloc is not there after ObjC.import("stdlib")
  // alone). They are only needed for the poll buffer.
  let pollChecked = false;
  let pollStdin = null;
  let memoryFns = null;
  function memoryFunctions() {
    if (memoryFns) return memoryFns;
    try { ObjC.import("stdlib"); } catch (_) {}
    register("malloc", "void *", ["unsigned long"]);
    register("free", "void", ["void *"]);
    const alloc = fromDollar("malloc");
    const release = fromDollar("free");
    memoryFns = alloc && release ? { malloc: alloc, free: release } : null;
    return memoryFns;
  }
  function stdinReady() {
    try {
      if (!pollChecked) {
        pollChecked = true;
        try { ObjC.import("stdlib"); } catch (_) {}
        try { pollStdin = bind("poll", "int", ["void *", "unsigned int", "int"]); } catch (_) { pollStdin = null; }
      }
      if (typeof pollStdin !== "function") return true;
      const memory = memoryFunctions();
      if (!memory) return true;
      const fds = memory.malloc(8);
      if (!fds) return true;
      try {
        for (let index = 0; index < 8; index += 1) fds[index] = 0;
        fds[4] = 1; // fd 0, POLLIN: struct pollfd is { int fd; short events; short revents; }
        // Only a buffer we really wrote to can be handed to poll; if the writes
        // did not stick, a blocking read is the safe way.
        if (Number(fds[0]) !== 0 || Number(fds[4]) !== 1 || Number(fds[7]) !== 0) return true;
        const ready = pollStdin(fds, 1, 0);
        return ready < 0 ? true : ready > 0;
      } finally {
        memory.free(fds);
      }
    } catch (_) {
      return true;
    }
  }

  function readJob() {
    if (!STDIN) return { eof: true };
    while (inputBuffer.indexOf("\n") < 0) {
      if (!stdinReady()) return null;
      const data = STDIN.availableData;
      // Apple's JXA notes: longs come to JavaScript as strings (data.length is "0",
      // not 0). Compared without Number(), the end of input never came and the
      // helper spun for good.
      if (!data || Number(data.length) === 0) {
        if (!inputBuffer) return { eof: true };
        const line = inputBuffer;
        inputBuffer = "";
        return { line };
      }
      inputBuffer += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));
    }
    const index = inputBuffer.indexOf("\n");
    const line = inputBuffer.slice(0, index).replace(/\r$/, "");
    inputBuffer = inputBuffer.slice(index + 1);
    return { line };
  }

  function sessionLocked() {
    try {
      const dictionary = readSession();
      return !dictionary || dictionary.CGSSessionScreenIsLocked === true || dictionary.CGSSessionScreenIsLocked === 1;
    } catch (_) {
      return true;
    }
  }

  function stopRequested() {
    return Boolean(currentStop && FILE_MANAGER.fileExistsAtPath(currentStop));
  }

  // Who is in front right now: NSWorkspace names the application that is in front.
  // (The old GetFrontProcess path made Ref("unsigned long")/Ref("int") values and
  // handed them on; typed Refs like those threw on a real Mac, and a raw pointer
  // from the bridge's own typing ended the helper. It is not used any more.)
  // NSWorkspace only learns who is in front when the run loop turns. A look can
  // come right after an AX read that took long (a slow program), so turn the run
  // loop once here: that is what makes this answer fresh without GetFrontProcess.
  function turnRunLoop() {
    try { $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.date); } catch (_) {}
  }
  function frontmostPid() {
    try {
      turnRunLoop();
      const app = WORKSPACE.frontmostApplication;
      return app ? Number(app.processIdentifier) : null;
    } catch (_) {
      return null;
    }
  }

  function lastInputSeconds() {
    let seconds = Infinity;
    let measured = false;
    for (const type of [1, 2, 3, 6, 10, 11, 12]) {
      try { seconds = Math.min(seconds, Number(lastEvent(1, type))); measured = true; } catch (_) {}
    }
    return measured ? seconds : 0;
  }

  function secureEventInput() {
    try { return Boolean(secureInput()); } catch (_) { return true; }
  }

  // The front window belongs to the user (docs/skywake.md, "Give back only what the step itself
  // took" and "Your hands win"). There is no second thread here, but every wait goes through
  // pump(), so the look at who is in front fits in there while a step or an open runs:
  // - somebody else: the user is there. It is remembered and left alone;
  // - ours, and the user brought it there with their own hand: it is theirs now (userIn).
  //   Nothing is given back, and the step ends with user_active;
  // - ours, and it came by itself (came): the user's program is back at once.
  // The way front keeps ours in front on purpose (hold), until the user leaves it (left).
  // The user may also work in another window of the step's own program (beside). That one is
  // theirs, just like another program.
  const LOOK_MS = 25; // the time between two looks
  const HAND_MS = 700; // this long after the user's own click or Cmd+Tab a window is their choice
  const SPENT_MS = 300; // still their old window this long after it: it had nothing to do with ours
  const LATE_MS = 1000; // a program may still come forward this long after an Enter or a click
  const USER_HERE = "The user came to this window.";
  let watch = null;

  // ours(pid) says whether the program in front is the one of this job. user is where the user
  // was, when that is known already. context is the window of a step.
  function startWatch(ours, user = null, context = null) {
    watch = { ours, user, context, window: null, beside: null, here: false, inFront: false, theirs: false, uninvited: false,
      came: false, userIn: false, hold: false, heldAt: Infinity, left: false, switchAt: -Infinity, spentAt: Date.now(), sentAt: -Infinity };
    const front = frontmostPid();
    if (front === null) return;
    if (!ours(front)) watch.user = front;
    else if (!context || keysComeHere(context, true)) watch.inFront = true;
    else {
      watch.user = front;
      watch.beside = axGet(context.app, "AXMainWindow");
    }
  }

  function stopWatch() {
    axRelease(watch?.beside);
    watch = null;
  }

  // Letters are no hand: the user may be typing in their own window while ours comes forward.
  function lastClickAt() {
    let at = -Infinity;
    for (const type of [1, 3]) try { at = Math.max(at, Date.now() - 1000 * Number(lastEvent(1, type))); } catch (_) {}
    return at;
  }

  function lookAtFront() {
    const w = watch;
    const front = w ? frontmostPid() : null;
    if (front === null) return;
    const now = Date.now();
    const program = w.ours(front);
    try { if (Number(sourceFlags(1)) & MODIFIER_FLAGS.mod) w.switchAt = now; } catch (_) {}
    const clickAt = lastClickAt();
    const byHand = (at) => at > w.spentAt && now - at < HAND_MS;
    // The user quit their program, and macOS put ours in front: it didn't come by itself.
    const quit = program && w.user !== null && !runningProgram(w.user);
    if (quit) w.user = null;
    // Which window of the program has the keyboard? The last question, because a key may follow.
    // Asked only where the user can be in another one: they were there before, or ours is in front.
    const aside = program && w.context !== null && (w.hold || w.beside !== null) && !keysComeHere(w.context, true);
    w.here = program && !aside;
    const chosen = byHand(Math.max(clickAt, w.switchAt)); // with a click, Cmd+Tab or Cmd+`
    let place = null; // where the user is, if that isn't this window: where they were, or a new place
    if (!program) place = front === w.user ? "same" : "new";
    else if (aside && w.beside !== null) place = placeBeside(w, chosen);
    if (place) {
      if (w.hold && (w.inFront || (w.user !== null && place === "new") || clickAt > w.heldAt)) w.left = true;
      w.spentAt = place === "same" ? Math.max(w.spentAt, now - SPENT_MS) : now;
      w.user = front;
      w.inFront = w.theirs = w.uninvited = false;
      if (!program) { axRelease(w.beside); w.beside = null; }
      return;
    }
    if (aside) {
      // The user went there. A dialog that the program opened by itself isn't theirs.
      if (w.beside === null && chosen) w.theirs = w.userIn = true;
      return;
    }
    // One that the last look sent back came again. Then a hand meanwhile counts, as the first time.
    const came = (!w.inFront || w.uninvited) && !quit;
    w.inFront = true;
    if (came ? chosen : byHand(clickAt)) w.theirs = w.userIn = true;
    if (came && !w.theirs) w.came = true;
    w.uninvited = !w.theirs && !w.hold && w.user !== null;
    if (w.uninvited) bringBack(w);
  }

  // The user worked in another window of the step's program from the start, and ours hasn't the
  // keyboard now. Theirs is the window from before, one they went to with their own hand, and any
  // other as long as ours wasn't in front. What the program put over ours by itself isn't.
  function placeBeside(w, chosen) {
    const main = axGet(w.context.app, "AXMainWindow");
    const same = axEqual(main, w.beside);
    const other = !same && main !== null && !axEqual(main, w.context.windowElement);
    if (other && (chosen || !w.inFront)) {
      axRelease(w.beside);
      w.beside = main;
      return "new";
    }
    axRelease(main);
    if (same) return "same";
    if (w.inFront && !w.hold) bringBack(w);
    return null;
  }

  function runningProgram(pid) {
    try { return $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(pid)) || null; } catch (_) { return null; }
  }

  function bringBack(w) {
    try {
      // The user works in the very program that opened a new window: their window goes above it again.
      if (w.beside && w.ours(w.user)) { raiseElement(w.beside); return; }
      if (w.window && w.ours(w.user)) { raiseWindow(w.window); return; }
      const app = runningProgram(w.user);
      if (!app) return;
      app.activateWithOptions(0);
      // From macOS 14 on, a program in the background may be refused that. Accessibility isn't.
      if (frontmostPid() === w.user) return;
      const ax = axApp(w.user);
      try { if (ax) axSetBoolean(ax, "AXFrontmost", true); } finally { axRelease(ax); }
    } catch (_) {}
  }

  function raiseWindow(window) {
    const app = axApp(window.pid);
    if (!app) return;
    let element = null;
    try {
      element = axFindWindow(app, window);
      if (element) raiseElement(element);
    } finally {
      axRelease(element);
      axRelease(app);
    }
  }

  function raiseElement(element) {
    axPerform(element, "AXRaise");
    axSetBoolean(element, "AXMain", true);
  }

  // An Enter or a click went out just now.
  function sent() {
    if (watch) watch.sentAt = Date.now();
  }

  // At the end: ours in front, or nobody for 0.1 seconds, then the user's program comes back.
  // Anybody else: the user went there. True when a program of the user is in front.
  function giveBack() {
    const w = watch;
    for (let round = 0; round < 8; round += 1) {
      lookAtFront();
      if (w.theirs) return false;
      const front = frontmostPid();
      if (front !== null && (!w.ours(front) || (w.beside && !w.inFront))) return true;
      if (w.user === null) return false;
      if (front === null && round >= 2) bringBack(w);
      pump(0.05);
    }
    return false;
  }

  // The end of every step and open, also after an error. Some programs come forward late, so the
  // look goes on until then. Says frontStayed.
  function endWatch(until) {
    if (!watch) return true;
    while (Date.now() < until && !watch.userIn) { pointerRestTick(); pump(0.05); }
    giveBack();
    return !watch.came;
  }

  function mainScreenHeight() {
    const screens = $.NSScreen.screens;
    // SW20-66: a bridged NSArray has no [0] (screens[0] is undefined on a real
    // Mac); objectAtIndex(0) is the way, as screenScaleAt already did.
    if (!screens || Number(screens.count) <= 0) return 0;
    return Number(screens.objectAtIndex(0).frame.size.height);
  }

  function screenScaleAt(point) {
    try {
      const screens = $.NSScreen.screens;
      const appkitY = mainScreenHeight() - point.y;
      const count = Number(screens.count);
      for (let index = 0; index < count; index += 1) {
        const frame = screens.objectAtIndex(index).frame;
        if (point.x >= Number(frame.origin.x) &&
            point.x <= Number(frame.origin.x) + Number(frame.size.width) &&
            appkitY >= Number(frame.origin.y) &&
            appkitY <= Number(frame.origin.y) + Number(frame.size.height)) {
          return Number(screens.objectAtIndex(index).backingScaleFactor) || 1;
        }
      }
    } catch (_) {}
    return 1;
  }

  function appkitPoint(point, scale = 1) {
    return { x: Number(point.x) / scale, y: mainScreenHeight() - Number(point.y) / scale };
  }

  function programForPid(pid) {
    try {
      const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(pid));
      if (!app) return String(pid);
      const url = app.bundleURL;
      const file = url ? url.lastPathComponent : "";
      const name = file ? String(ObjC.unwrap(file)).replace(/\.app$/i, "") : "";
      return name || String(ObjC.unwrap(app.localizedName) || pid);
    } catch (_) {
      return String(pid);
    }
  }

  // Objects arrive as bridged "id" objects: ObjC.deepUnwrap reads them directly.
  // A raw Ref is only a fallback (castRefToObject); such a pointer is never handed
  // on to another function.
  function plainCF(value) {
    if (!value) return null;
    try {
      const plain = ObjC.deepUnwrap(value);
      if (plain !== undefined && plain !== null) return plain;
    } catch (_) {}
    try {
      const object = typeof ObjC.castRefToObject === "function" ? ObjC.castRefToObject(value) : value;
      return ObjC.deepUnwrap(object);
    } catch (_) {
      try { return ObjC.deepUnwrap(value); } catch (_) { return null; }
    }
  }

  function isNilValue(value) {
    if (!value) return true;
    try { if (typeof value.isNil === "function" && value.isNil()) return true; } catch (_) {}
    return false;
  }

  // Let go of a bridged object. Real JXA manages its memory; .release is the only
  // way to give one back (CFRelease on a bound "void *" result ended the helper).
  function releaseBridged(value) {
    try {
      if (isNilValue(value)) return;
      const released = value.release; // a no-argument ObjC method is a property in JXA
      if (typeof released === "function") released.call(value);
    } catch (_) {}
  }

  // CGSessionCopyCurrentDictionary and CGWindowListCopyWindowInfo both give an
  // "id" object. It is read with ObjC.deepUnwrap and let go through .release.
  function readSession() {
    let value = null;
    try {
      value = cgSession();
      if (isNilValue(value)) return null;
      const plain = plainCF(value);
      return plain && typeof plain === "object" && !Array.isArray(plain) ? plain : null;
    } catch (_) {
      return null;
    } finally {
      releaseBridged(value);
    }
  }

  function readWindowList(onScreen = false) {
    let value = null;
    try {
      value = cgWindowList(onScreen ? 1 : 0, 0);
      if (isNilValue(value)) return [];
      const plain = plainCF(value);
      return Array.isArray(plain) ? plain : [];
    } catch (_) {
      return [];
    } finally {
      releaseBridged(value);
    }
  }

  function rawWindows(onScreen = false) {
    return readWindowList(onScreen);
  }

  function axWindowMetadata(pid, number, points, fallbackTitle) {
    const app = axApp(pid);
    if (!app) return { title: fallbackTitle || "", minimised: false };
    try {
      const windows = axGetArray(app, "AXWindows");
      try {
        for (const element of windows) {
          const value = axWindowNumber(element);
          const geometry = axWindowMatches(element, { number, points, title: fallbackTitle || "" });
          if (value !== number && !geometry) continue;
          const titleRef = axGet(element, "AXTitle");
          const minRef = axGet(element, "AXMinimized");
          const title = axString(titleRef) || fallbackTitle || "";
          const minimised = axBoolean(minRef) === true;
          axRelease(titleRef); axRelease(minRef);
          return { title, minimised };
        }
      } finally {
        axReleaseAll(windows);
      }
    } catch (_) {}
    finally { axRelease(app); }
    return { title: fallbackTitle || "", minimised: false };
  }

  function listWindows() {
    const frontPid = frontmostPid();
    // The front window is the first layer-0 window of the program in front on the
    // on-screen list (front to back), as topWindow asks it. The full list also has
    // windows that are not ordered on screen (an invisible one before each
    // program's real one), and those have no kCGWindowIsOnscreen at all.
    const front = rawWindows(true).find((item) => item && Number(item.kCGWindowLayer) === 0 &&
      Number(item.kCGWindowOwnerPID) === frontPid);
    const frontNumber = front ? Number(front.kCGWindowNumber) : null;
    return rawWindows().filter((item) =>
      item && Number(item.kCGWindowLayer) === 0 && Number(item.kCGWindowNumber) > 0 &&
      Number(item.kCGWindowOwnerPID) > 0).map((item) => {
      const bounds = item.kCGWindowBounds || {};
      const x = Number(bounds.X), y = Number(bounds.Y);
      const width = Number(bounds.Width), height = Number(bounds.Height);
      const scale = screenScaleAt({ x: x + width / 2, y: y + height / 2 });
      const pid = Number(item.kCGWindowOwnerPID);
      const number = Number(item.kCGWindowNumber);
      // Apple's CGWindow.h: if kCGWindowIsOnscreen is not present, the window is
      // not ordered on screen. It is there as true (or 1) for an on-screen window.
      const onscreen = item.kCGWindowIsOnscreen === true || item.kCGWindowIsOnscreen === 1;
      const metadata = axWindowMetadata(pid, number, [x, y, width, height], String(item.kCGWindowName || ""));
      const inFront = onscreen && frontNumber !== null && number === frontNumber;
      return {
        id: makeWindowId(number, pid),
        window: makeWindowId(number, pid),
        program: programForPid(pid),
        title: metadata.title,
        place: [Math.round(x * scale), Math.round(y * scale), Math.round(width * scale), Math.round(height * scale)],
        inFront,
        minimised: metadata.minimised,
        admin: false,
        pid,
        number,
        points: [x, y, width, height],
        scale,
        onscreen,
        otherDesktop: !onscreen && !metadata.minimised,
      };
    }).filter((item) => {
      if (!item.window || item.place[2] <= 1 || item.place[3] <= 1) return false;
      try {
        const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(item.pid);
        return Boolean(app && Number(app.activationPolicy) === 0);
      } catch (_) { return true; }
    });
  }

  // The number of a program's foremost window.
  function topWindow(pid) {
    const top = rawWindows(true).find((item) => item && Number(item.kCGWindowLayer) === 0 && Number(item.kCGWindowOwnerPID) === pid);
    return top ? Number(top.kCGWindowNumber) : null;
  }

  function findWindow(id) {
    const parsed = parseWindowId(id);
    if (!parsed) return null;
    return listWindows().find((item) => item.number === parsed.window && item.pid === parsed.pid) || null;
  }

  function windowStillThere(window) {
    return windowMatches(window, findWindow(window?.id));
  }

  // Every AX object is a bridged "id" object. Its value is read with ObjC.unwrap
  // (no castRefToObject, no CFMakeCollectable, no CFRetain/CFRelease: a raw
  // pointer from the bridge's own typing ended the helper on a real Mac).
  // Attribute names are plain JS strings; an object attribute comes back through
  // an empty Ref() as out[0]. Arrays are read with .js or objectAtIndex, equal
  // objects with isEqual.
  function axPlain(value) {
    if (!value || value === $.kCFNull) return value;
    try {
      const plain = ObjC.unwrap(value);
      return plain === undefined ? value : plain;
    } catch (_) {
      return value;
    }
  }

  function axString(value) {
    if (value === null || value === undefined || value === $.kCFNull) return "";
    try {
      const plain = axPlain(value);
      // Only a real string is text, and a finite number its digits. Anything else
      // is no text: for an attribute that is not there, CopyMultipleAttributeValues
      // puts an AXValueRef of type kAXValueAXErrorType into its place (Apple's
      // AXUIElement.h), and String() of that is "[object NSObject]".
      if (typeof plain === "string") return plain;
      if (typeof plain === "number" && Number.isFinite(plain)) return String(plain);
      return "";
    } catch (_) {
      return "";
    }
  }

  // A field's text as AXValue gives it: null when it can't be read (no value, kCFNull, or an
  // error), while a real "" stays "". axString stays the reader for names and hints.
  function axFieldText(element) {
    const value = axGet(element, "AXValue");
    if (value === null || value === undefined || value === $.kCFNull) return null;
    try {
      const plain = axPlain(value);
      if (typeof plain === "string") return plain;
      if (typeof plain === "number" && Number.isFinite(plain)) return String(plain);
      return null;
    } catch (_) {
      return null;
    }
  }

  function axBoolean(value) {
    if (value === null || value === undefined || value === $.kCFNull) return null;
    try {
      const plain = axPlain(value);
      if (typeof plain === "boolean") return plain;
      if (typeof plain === "number") return plain !== 0;
      return null;
    } catch (_) {
      return null;
    }
  }

  function axNumber(value) {
    if (value === null || value === undefined || value === $.kCFNull) return null;
    try {
      const plain = axPlain(value);
      if (plain === null || plain === undefined) return null;
      const number = Number(plain);
      return Number.isFinite(number) ? number : null;
    } catch (_) {
      return null;
    }
  }

  // An AXValue's description says what is inside it without a pointer:
  // "{value = x:20.000000 y:40.000000 type = kAXValueCGPointType}", "w:... h:...",
  // "location:... length:...". On a real Mac AXValueGetValue answers true but
  // leaves Ref("CGPoint") empty, so the description is read first; the Ref is
  // taken only when its parts are really numbers.
  function axValueDescription(value) {
    try {
      const text = value && value.description !== undefined ? ObjC.unwrap(value.description) : undefined;
      if (typeof text === "string" && text) return text;
    } catch (_) {}
    try {
      const plain = axPlain(value);
      return typeof plain === "string" ? plain : "";
    } catch (_) {
      return "";
    }
  }

  function axPoint(value) {
    if (!value) return null;
    const match = /x:\s*(-?[\d.]+)\s+y:\s*(-?[\d.]+)/.exec(axValueDescription(value));
    if (match) {
      const x = Number(match[1]), y = Number(match[2]);
      if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
    }
    try {
      const ref = Ref("CGPoint");
      if (axValueGetValue(value, 1, ref)) {
        const point = ref[0];
        const x = point && point.x, y = point && point.y;
        if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) return { x, y };
      }
    } catch (_) {}
    return null;
  }

  function axSize(value) {
    if (!value) return null;
    const match = /w:\s*(-?[\d.]+)\s+h:\s*(-?[\d.]+)/.exec(axValueDescription(value));
    if (match) {
      const width = Number(match[1]), height = Number(match[2]);
      if (Number.isFinite(width) && Number.isFinite(height)) return { width, height };
    }
    try {
      const ref = Ref("CGSize");
      if (axValueGetValue(value, 2, ref)) {
        const size = ref[0];
        const width = size && size.width, height = size && size.height;
        if (typeof width === "number" && typeof height === "number" && Number.isFinite(width) && Number.isFinite(height)) return { width, height };
      }
    } catch (_) {}
    return null;
  }

  function axRange(value) {
    if (!value) return null;
    const match = /location:\s*(-?[\d.]+)\s+length:\s*(-?[\d.]+)/.exec(axValueDescription(value));
    if (match) {
      const location = Number(match[1]), length = Number(match[2]);
      if (Number.isFinite(location) && Number.isFinite(length)) return { location, length };
    }
    try {
      const ref = Ref("CFRange");
      if (axValueGetValue(value, 4, ref)) {
        const range = ref[0];
        const location = range && range.location, length = range && range.length;
        if (typeof location === "number" && typeof length === "number" && Number.isFinite(location) && Number.isFinite(length)) return { location, length };
      }
    } catch (_) {}
    return null;
  }

  // JXA manages the bridged objects it hands out; CFRelease on them ended the
  // helper with SIGSEGV. Nothing is released by hand here any more.
  function axRelease(_value) {}
  function axReleaseAll(_values) {}

  // Attribute names are plain JS strings, as in the open JXA examples.
  function axName(name) {
    return String(name);
  }

  function axGet(element, name) {
    if (!element) return null;
    const out = Ref();
    const code = axCopyAttribute(element, axName(name), out);
    lastAxCode = code;
    if (code === -25204) jobCannotComplete = true;
    return code === 0 && out[0] && out[0] !== $.kCFNull ? out[0] : null;
  }

  const HUNG_SAY = "This program doesn't respond. Close it and open it again.";
  const SLOW_SAY = "Reading this window took too long.";

  // The question for its name: AXTitle, and AXRole which every program answers.
  // -25204 (kAXErrorCannotComplete) is the system saying the program did not
  // answer within its messaging timeout; anything else is an answer.
  function answersForName(app) {
    if (!app) return null;
    for (const name of ["AXTitle", "AXRole"]) {
      axGet(app, name);
      if (lastAxCode !== -25204) return true;
    }
    return false;
  }

  // The words for a read that ran over its limit (docs/skywake.md): the hung
  // sentence only when the program does not answer for its name; when it
  // answers, the window was only slow.
  function tooSlowError(app) {
    return new SkyWakeError("failed", answersForName(app) === false ? HUNG_SAY : SLOW_SAY);
  }

  // A job's own limit: one second before timeoutMs (the core gives a look 20
  // seconds, a step ten plus its quiet wait), as the steps do on Linux.
  function jobDeadline(job) {
    const timeoutMs = Number(job && job.timeoutMs);
    const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 12000;
    return Date.now() + Math.max(250, limit - 1000);
  }

  // An inner wait never outlasts the job's own limit.
  function until(ms) {
    return Math.min(Date.now() + Math.max(1, Number(ms) || 1), currentLimit);
  }

  function assertResponding(app) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      axGet(app, "AXRole");
      if (lastAxCode !== -25204) return;
    }
    throw new SkyWakeError("failed", HUNG_SAY);
  }

  // An array attribute: an NSArray bridged as "id". .js gives a plain JS array;
  // objectAtIndex is the other way. Items keep their places (a null for a value
  // that is not there), because a multiple-attribute answer lines up by index.
  function axArrayItems(value) {
    if (!value) return [];
    try {
      const plain = value.js;
      if (Array.isArray(plain)) return plain.map((item) => (item === undefined ? null : item));
    } catch (_) {}
    const result = [];
    try {
      const count = Math.max(0, Number(value.count));
      if (Number.isFinite(count)) {
        for (let index = 0; index < count; index += 1) {
          const item = value.objectAtIndex(index);
          result.push(item === undefined ? null : item);
        }
        return result;
      }
    } catch (_) {}
    try {
      const plain = ObjC.unwrap(value);
      if (Array.isArray(plain)) return plain.map((item) => (item === undefined ? null : item));
    } catch (_) {}
    return result;
  }

  function axArrayElements(value) {
    const result = [];
    for (const item of axArrayItems(value)) {
      if (item === null || item === undefined) continue;
      try { if (item === $.kCFNull) continue; } catch (_) {}
      result.push(item);
    }
    return result;
  }

  function axGetArray(element, name) {
    const value = axGet(element, name);
    if (!value) return [];
    return axArrayElements(value);
  }

  function axGetMany(element, names) {
    if (!element) return names.map(() => null);
    const keys = $.NSMutableArray.array;
    for (const name of names) keys.addObject($.NSString.stringWithString(name));
    const out = Ref();
    const code = axCopyMultiple(element, keys, 0, out);
    if (code === -25204) jobCannotComplete = true;
    if (code !== 0 || !out[0]) return names.map(() => null);
    const values = axArrayItems(out[0]);
    while (values.length < names.length) values.push(null);
    return values;
  }

  function axSet(element, name, value) {
    if (!element) return false;
    const code = axSetAttribute(element, axName(name), value);
    if (code === -25204) jobCannotComplete = true;
    return code === 0;
  }

  function axSetBoolean(element, name, value) {
    return axSet(element, name, $.NSNumber.numberWithBool(Boolean(value)));
  }

  function axSetString(element, name, value) {
    return axSet(element, name, $.NSString.stringWithString(String(value)));
  }

  function axSetNumber(element, name, value) {
    return axSet(element, name, $.NSNumber.numberWithDouble(Number(value)));
  }

  function axActions(element) {
    if (!element) return [];
    const out = Ref();
    const code = axCopyActionNames(element, out);
    if (code === -25204) jobCannotComplete = true;
    if (code !== 0 || !out[0]) return [];
    return axArrayElements(out[0]).map((item) => axString(item));
  }

  function axPerform(element, name) {
    if (!element) return false;
    const code = axPerformAction(element, axName(name));
    if (code === -25204) jobCannotComplete = true;
    return code === 0;
  }

  // Two bridged objects are the same when isEqual says so (or they are the same object).
  function axEqual(left, right) {
    if (!left || !right) return false;
    if (left === right) return true;
    try {
      if (typeof left.isEqual === "function") return Boolean(left.isEqual(right));
    } catch (_) {}
    return false;
  }

  function axApp(pid) {
    const app = axCreateApplication(Number(pid));
    if (app) axSetMessagingTimeout(app, 0.25);
    return app;
  }

  function axWindowNumber(element) {
    const value = axGet(element, "AXWindowNumber");
    return value ? axNumber(value) : null;
  }

  function axWindowMatches(element, window) {
    const number = axWindowNumber(element);
    if (number !== null) return number === window.number;
    const values = axGetMany(element, ["AXPosition", "AXSize", "AXTitle"]);
    const position = axPoint(values[0]);
    const size = axSize(values[1]);
    const title = axString(values[2]);
    if (!position || !size) return false;
    const [x, y, width, height] = window.points;
    return Math.abs(position.x - x) <= 2 && Math.abs(position.y - y) <= 2 &&
      Math.abs(size.width - width) <= 2 && Math.abs(size.height - height) <= 2 &&
      (!window.title || title === window.title);
  }

  function axFindWindow(app, window) {
    const windows = axGetArray(app, "AXWindows");
    const matches = windows.filter((element) => axWindowMatches(element, window));
    return matches.length === 1 ? matches[0] : null;
  }

  function axChildren(element) {
    let children = axGetArray(element, "AXVisibleChildren");
    if (!children.length) children = axGetArray(element, "AXChildren");
    return children;
  }

  function isElectron(pid) {
    try {
      const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(pid));
      if (!app || !app.bundleURL) return false;
      const bundle = String(ObjC.unwrap(app.bundleURL.path));
      return FILE_MANAGER.fileExistsAtPath(bundle + "/Contents/Frameworks/Electron Framework.framework") ||
        FILE_MANAGER.fileExistsAtPath(bundle + "/Contents/Frameworks/Electron Framework.framework/Versions/A");
    } catch (_) {
      return false;
    }
  }

  function axHasWebArea(app, deadline) {
    const queue = axGetArray(app, "AXWindows");
    let visits = 0;
    try {
      while (queue.length && visits < 500 && Date.now() < deadline) {
        const element = queue.shift();
        visits += 1;
        const role = axGet(element, "AXRole");
        const name = axString(role);
        axRelease(role);
        if (name === "AXWebArea") { axRelease(element); return true; }
        for (const child of axChildren(element)) queue.push(child);
        axRelease(element);
      }
      return false;
    } finally {
      for (const element of queue) axRelease(element);
    }
  }

  function enableElectronAccessibility(app, pid) {
    if (!isElectron(pid)) return false;
    if (axHasWebArea(app, Date.now() + 100)) return false;
    axSetBoolean(app, "AXManualAccessibility", true);
    const deadline = Math.min(Date.now() + 3000, currentLimit);
    while (Date.now() < deadline) {
      pump(0.1);
      if (axHasWebArea(app, deadline)) return true;
    }
    return false;
  }

  function inspectControl(element, path, window, deadline) {
    if (Date.now() >= deadline) return null;
    const names = [
      "AXRole", "AXSubrole", "AXHidden", "AXEnabled", "AXTitle", "AXDescription",
      "AXPlaceholderValue", "AXDOMIdentifier", "AXIdentifier", "AXPosition", "AXSize", "AXFocused",
    ];
    const values = axGetMany(element, names);
    try {
      if (axBoolean(values[2]) === true) return null;
      const rawRole = axString(values[0]);
      const subrole = axString(values[1]);
      const role = roleFor(rawRole, subrole);
      const position = axPoint(values[9]);
      const size = axSize(values[10]);
      const place = controlPlace(position, size, window.points, window.scale);
      if (!place) return null;
      const secret = isSecret(rawRole, subrole);
      let name = axString(values[4]) || axString(values[5]);
      const hint = axString(values[6]);
      const key = axString(values[7]) || axString(values[8]);
      if (rawRole === "AXStaticText" && !name) {
        const text = axGet(element, "AXValue");
        try { name = axString(text); } finally { axRelease(text); }
      }
      if (rawRole === "AXStaticText" && axChildren(element).length) return null;
      if (name.length > 200) name = name.slice(0, 200);
      const actions = CONTAINER_ROLES.has(rawRole) ? [] : axActions(element);
      const can = [];
      if (actions.some((action) => ["AXPress", "AXPick", "AXConfirm", "AXIncrement", "AXDecrement"].includes(action))) can.push("press");
      if (TEXT_ROLES.has(role) && !secret) can.push("fill");
      if (actions.includes("AXScrollToVisible") || rawRole === "AXScrollArea") can.push("scroll");
      let value = null;
      if (!secret && (TEXT_ROLES.has(role) || ["check", "radio", "tab", "slider", "combo"].includes(role))) {
        const state = axGetMany(element, ["AXValue", "AXSelected", "AXExpanded"]);
        try {
          const rawValue = state[0];
          if (TEXT_ROLES.has(role)) {
            const text = axFieldText(element);
            value = text === null ? null : shownValue(hint, text);
          }
          else if (rawValue) {
            // Not there is null: an AXValueAXErrorType placeholder is no value.
            const number = axNumber(rawValue);
            const bool = axBoolean(rawValue);
            const text = axString(rawValue);
            value = number ?? bool ?? (text !== "" ? text : null);
          }
          if (["check", "radio", "tab"].includes(role)) {
            const selected = axBoolean(state[1]);
            if (["check", "radio"].includes(role)) value = tickValue(rawValue ? axNumber(rawValue) : selected);
            else if (selected !== null) value = selected;
          }
        } finally {
          axReleaseAll(state);
        }
      }
      return {
        n: 0,
        id: controlId(window.id, path, role),
        role,
        name,
        hint,
        key,
        value,
        place,
        on: axBoolean(values[3]) !== false,
        focused: axBoolean(values[11]) === true,
        secret,
        can,
        rawRole,
        subrole,
        actions,
        path,
      };
    } finally {
      axReleaseAll(values);
    }
  }

  function publicControl(control, n) {
    return {
      n,
      id: control.id,
      role: control.role,
      name: control.name,
      hint: control.hint,
      key: control.key,
      value: control.secret ? null : control.value,
      place: control.place,
      on: control.on,
      focused: control.focused,
      secret: control.secret,
      can: control.can,
    };
  }

  function scanControls(windowElement, window, most, deadline) {
    const queue = [];
    for (const child of axChildren(windowElement)) queue.push({ element: child, path: [queue.length] });
    const controls = [];
    let visits = 0;
    let tooSlow = false;
    const scanLimit = 6000;
    const seenText = new Set();
    while (queue.length && visits < scanLimit) {
      if (Date.now() >= deadline) { tooSlow = true; break; }
      const item = queue.shift();
      visits += 1;
      let control = null;
      try {
        control = inspectControl(item.element, item.path, window, deadline);
        // inspectControl leaves an element alone once the deadline passed: the read ran out of time.
        if (control === null && Date.now() >= deadline) { tooSlow = true; break; }
        if (control && CONTAINER_ROLES.has(control.rawRole)) {
          if (control.role === "document") controls.push(control);
          const children = axChildren(item.element);
          const base = item.path;
          for (let index = 0; index < children.length; index += 1) {
            queue.push({ element: children[index], path: base.concat(index) });
          }
        } else if (control) {
          if (control.role === "text") {
            if (!control.name || seenText.has(control.name)) control = null;
            else seenText.add(control.name);
          }
          // A nameless or repeated text is left out; it is never a control of its own.
          if (control) controls.push(control);
        }
      } finally {
        axRelease(item.element);
      }
    }
    for (const item of queue) axRelease(item.element);
    const chosen = chooseControls(controls, most);
    return {
      controls: chosen.controls.map((control, index) => publicControl(control, index + 1)),
      more: chosen.more + queue.length,
      tooSlow,
    };
  }

  function axElementByPath(windowElement, path, deadline = Infinity) {
    let current = windowElement;
    try {
      for (const index of path) {
        if (Date.now() >= deadline) return null;
        const children = axChildren(current);
        let next = null;
        if (index >= 0 && index < children.length) next = children[index];
        current = next;
        if (!current) return null;
      }
      return current;
    } catch (_) {
      return null;
    }
  }

  function findControl(windowElement, window, wanted, deadline) {
    const parsed = controlPathId(window.id, wanted?.id);
    if (!parsed) return null;
    const element = axElementByPath(windowElement, parsed.path, deadline);
    if (!element) return null;
    try {
      const control = inspectControl(element, parsed.path, window, deadline);
      if (!control) { axRelease(element); return null; }
      return { element, control };
    } catch (_) {
      axRelease(element);
      return null;
    }
  }

  function openWindowContext(id, enable = true) {
    const window = findWindow(id);
    if (!window) throw new SkyWakeError("window_closed", "That window is no longer open.");
    const app = axApp(window.pid);
    if (!app) throw new SkyWakeError("not_allowed", "macOS Accessibility could not open that program.");
    let windowElement = null;
    try {
      assertResponding(app);
      windowElement = axFindWindow(app, window);
      if (!windowElement) throw new SkyWakeError("window_closed", "That window has no Accessibility element.");
      if (window.otherDesktop) {
        throw new SkyWakeError("not_allowed", "That window is on another desktop and cannot be shown without taking the front.");
      }
      if (window.minimised) {
        startWatch((pid) => pid === window.pid, null, { app, windowElement, window });
        try {
          axSetBoolean(windowElement, "AXMinimized", false);
          pump(0.15);
          if (watch.came) {
            giveBack();
            axSetBoolean(windowElement, "AXMinimized", true);
            throw new SkyWakeError("not_allowed", "That minimised window can only be opened by taking the front.");
          }
        } finally {
          stopWatch();
        }
        unminimised.push({ pid: window.pid, id: window.id });
      }
      const enabled = enable ? enableElectronAccessibility(app, window.pid) : false;
      const refreshed = axFindWindow(app, window);
      if (refreshed) {
        axRelease(windowElement);
        windowElement = refreshed;
      }
      return { app, windowElement, window, enabled };
    } catch (error) {
      axRelease(windowElement);
      axRelease(app);
      throw error;
    }
  }

  function closeWindowContext(context) {
    if (!context) return;
    // A switched-on AXManualAccessibility is switched off again (safety: leave the program as we found it).
    if (context.enabled) {
      try { axSetBoolean(context.app, "AXManualAccessibility", false); } catch (_) {}
    }
    axRelease(context.windowElement);
    axRelease(context.app);
  }

  function restoreUnminimised() {
    while (unminimised.length) {
      const item = unminimised.pop();
      try {
        const context = openWindowContext(item.id, false);
        // The user may be in it by now.
        if (!windowIsFront(context.window)) axSetBoolean(context.windowElement, "AXMinimized", true);
        closeWindowContext(context);
      } catch (_) {}
    }
  }

  // The character a key code makes on this Mac's keyboard layout, without any
  // pointer: an NSEvent for the key code, then charactersByApplyingModifiers
  // (macOS 10.15 and newer). "" means no answer: resolveKeyCode keeps the usual
  // US code then, as before. (The old Carbon way handed raw pointers on and
  // ended the helper with SIGSEGV on a real Mac.)
  let nsKeyDown = null;
  function layoutCharacter(code, flags) {
    try {
      if (nsKeyDown === null) {
        nsKeyDown = 10; // NSEventTypeKeyDown
        try { if (typeof $.NSEventTypeKeyDown === "number") nsKeyDown = $.NSEventTypeKeyDown; } catch (_) {}
      }
      const event = $.NSEvent.keyEventWithTypeLocationModifierFlagsTimestampWindowNumberContextCharactersCharactersIgnoringModifiersIsARepeatKeyCode(
        nsKeyDown, $.NSMakePoint(0, 0), 0, 0, 0, nilID(), "", "", false, Number(code));
      if (!event) return "";
      const character = ObjC.unwrap(event.charactersByApplyingModifiers(Number(flags) || 0));
      return typeof character === "string" ? character : "";
    } catch (_) {
      return "";
    }
  }

  function resolveKeyCode(plan) {
    if (!plan.printableChord) return plan.code;
    const flags = Number(plan.flags) || 0;
    const wanted = plan.key;
    const usual = layoutCharacter(plan.code, flags);
    if (usual.toLowerCase() === wanted) return plan.code;
    // No layout answer (the event API missing, or no character): the usual US
    // codes still work for the shortcuts the helper sends.
    if (!usual) return plan.code;
    for (let code = 0; code <= 50; code += 1) {
      if (layoutCharacter(code, flags).toLowerCase() === wanted) return code;
    }
    return null;
  }

  const KEY_PAUSE = 0.008; // seconds, as cua-driver waits on real Macs

  // The events are made before the look, so that nothing stands between it and the key. Every key
  // is addressed to the program, with the way front too, as cua-driver does it on real Macs: none
  // can land in another program, whatever the user does meanwhile.
  function postKeys(pid, events, look = null, letterJob = null) {
    try {
      if (look) look();
      for (const event of events) {
        postToPid(Number(pid), event);
        // A letter goes out on key down, even if key up or the next check fails.
        if (letterJob && event === events[0]) letterJob.letters++;
      }
    } finally {
      for (const event of events) releaseBridged(event);
    }
  }

  function keyEvent(code, down, flags) {
    const event = createKeyboard(nilID(), Number(code), Boolean(down));
    if (!event) throw new SkyWakeError("no_way", "macOS could not create a keyboard event.");
    setEventFlags(event, Number(flags) || 0);
    return event;
  }

  function letterEvent(letter, down) {
    // The Unicode string is handed over as the bytes of an NSData in UTF-16LE:
    // no malloc is needed for a key event (malloc is only the stdin poll's buffer).
    const event = keyEvent(0, down, 0);
    try {
      // NSUTF16LittleEndianStringEncoding = 0x94000100; the named constant when the
      // bridge has it, the number otherwise.
      let encoding = 0x94000100;
      try { if (typeof $.NSUTF16LittleEndianStringEncoding === "number") encoding = $.NSUTF16LittleEndianStringEncoding; } catch (_) {}
      const data = $.NSString.stringWithString(letter).dataUsingEncoding(encoding);
      if (!data) throw new SkyWakeError("not_allowed", "macOS could not put that letter into a key event.");
      setUnicode(event, letter.length, data.bytes);
      return event;
    } catch (error) {
      releaseBridged(event);
      if (error instanceof SkyWakeError) throw error;
      throw new SkyWakeError("not_allowed", "macOS could not put that letter into a key event: " + String((error && error.message) || error));
    }
  }

  function sendLetter(pid, letter, look, job) {
    postKeys(pid, [letterEvent(letter, true), letterEvent(letter, false)], look, job);
    pump(KEY_PAUSE);
  }

  function sendKeyChord(pid, plan, look) {
    const code = resolveKeyCode(plan);
    if (code === null) throw new SkyWakeError("no_way", "The active keyboard layout could not resolve that shortcut.");
    const held = [];
    let flags = 0;
    try {
      for (const modifier of plan.modifiers) {
        flags |= MODIFIER_FLAGS[modifier];
        postKeys(pid, [keyEvent(MODIFIER_CODES[modifier], true, flags)], look);
        held.push(modifier);
        pump(KEY_PAUSE);
      }
      postKeys(pid, [keyEvent(code, true, flags)], look);
      pump(KEY_PAUSE);
      postKeys(pid, [keyEvent(code, false, flags & ~MODIFIER_FLAGS.mod)]);
    } finally {
      while (held.length) {
        const modifier = held.pop();
        flags &= ~MODIFIER_FLAGS[modifier];
        try { postKeys(pid, [keyEvent(MODIFIER_CODES[modifier], false, flags)]); } catch (_) {}
      }
    }
  }

  // Where the user comes meanwhile, nobody waits on. The careful look then says so.
  function focusField(app, element, timeoutMs = 2500) {
    axSetBoolean(element, "AXFocused", true);
    const deadline = until(Number(timeoutMs) || 2500);
    while (Date.now() < deadline && !watch?.userIn && !watch?.left && !stopRequested()) {
      const focused = axGet(app, "AXFocusedUIElement");
      try {
        if (axEqual(focused, element)) return true;
      } finally {
        axRelease(focused);
      }
      pump(0.025);
    }
    return false;
  }

  // Which of the program's windows gets the keys: in front the one with the keyboard, behind the
  // main one. Where a program names none, it has to be its foremost window, or its only one.
  function keysComeHere({ app, windowElement, window }, front) {
    for (const name of front ? ["AXFocusedWindow", "AXMainWindow"] : ["AXMainWindow"]) {
      const named = axGet(app, name);
      if (!named) continue;
      try { return axEqual(named, windowElement); } finally { axRelease(named); }
    }
    if (front) return topWindow(window.pid) === window.number;
    const windows = axGetArray(app, "AXWindows");
    try { return windows.length === 1 && axEqual(windows[0], windowElement); } finally { axReleaseAll(windows); }
  }

  function userActiveNow(job, window) {
    return userActive({
      // Where a program came forward by itself, the user isn't.
      frontmostPid: watch?.uninvited ? null : frontmostPid(),
      targetPid: window.pid,
      lastInputSeconds: lastInputSeconds(),
      quietMs: job.quietMs ?? 2000,
      secureEventInput: secureEventInput(),
    });
  }

  function interruptCheck(job, window) {
    if (stopRequested()) throw new SkyWakeError("stopped", "Stopped by the user.");
    if (!windowStillThere(window)) throw new SkyWakeError("window_closed", "That window closed.");
    if (userActiveNow(job, window)) throw new SkyWakeError("user_active", "The user is working in that window.");
  }

  function quietInterrupt(job, window, limit = Infinity, app = null) {
    return () => {
      lookAtFront();
      if (watch.userIn) throw new SkyWakeError("user_active", USER_HERE);
      if (stopRequested()) throw new SkyWakeError("stopped", "Stopped by the user.");
      if (Date.now() >= limit || jobCannotComplete) throw tooSlowError(app);
      if (secureEventInput()) throw new SkyWakeError("user_active", "A secure password field has the keyboard.");
      if (!windowStillThere(window)) throw new SkyWakeError("window_closed", "That window closed.");
      if (userActiveNow(job, window)) throw new SkyWakeError("user_active", "The user is working in that window.");
      return false;
    };
  }

  // The look right before every single key: each letter, the Backspace that empties a field, Enter
  // (docs/skywake.md, "Keys only go where the text belongs"). In 0.08 seconds the user can be in
  // another window, so this one is quick, and the question that matters comes last: which window of
  // the program has the keyboard. Only where something is wrong the careful look says what. It
  // reads every window of every program, and its answer is old when it comes.
  function keyLook(job, context, front, careful) {
    return () => {
      for (let round = 0; round < 3; round += 1) {
        if (!stopRequested() && Date.now() < currentLimit && !secureEventInput()) {
          lookAtFront();
          const here = front ? watch.here : !userActiveNow(job, context.window) && keysComeHere(context, false);
          if (here && !watch.userIn && !watch.left && !jobCannotComplete) return; // no answer is no yes
        }
        careful();
      }
      throw new SkyWakeError("user_active", "Another window of that program has the keyboard now.");
    };
  }

  function awaitUserQuiet(job, window, limit = Infinity, app = null) {
    if (!userActiveNow(job, window)) return;
    const deadline = Math.min(Date.now() + Math.max(0, Number(job.waitQuietMs) || 0), limit);
    while (Date.now() < deadline) {
      pump(0.05);
      if (stopRequested()) throw new SkyWakeError("stopped", "Stopped by the user.");
      if (!userActiveNow(job, window)) return;
    }
    if (Date.now() >= limit) throw tooSlowError(app);
    throw new SkyWakeError("user_active", "The user is still working in that window.");
  }

  function controlValue(element) {
    return axFieldText(element);
  }

  function seeMs(job) {
    const value = Number(job.seeMs);
    return Number.isFinite(value) && value > 0 ? Math.min(120000, value) : 2500;
  }

  function axInWebArea(element) {
    let current = element;
    for (let depth = 0; current && depth < 30; depth += 1) {
      const name = axString(axGet(current, "AXRole"));
      if (name === "AXWebArea") return true;
      if (name === "AXWindow" || name === "AXApplication") return false;
      current = axGet(current, "AXParent");
    }
    return false;
  }

  const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  function base64Of(bytes) {
    let out = "";
    for (let index = 0; index < bytes.length; index += 3) {
      const a = bytes[index];
      const b = index + 1 < bytes.length ? bytes[index + 1] : 0;
      const c = index + 2 < bytes.length ? bytes[index + 2] : 0;
      out += BASE64[a >> 2] + BASE64[((a & 3) << 4) | (b >> 4)] +
        (index + 1 < bytes.length ? BASE64[((b & 15) << 2) | (c >> 6)] : "=") +
        (index + 2 < bytes.length ? BASE64[c & 63] : "=");
    }
    return out;
  }

  // The 16 bytes of a CFRange (two signed 64-bit numbers, little endian) as NSData:
  // a Ref("CFRange") filled from JavaScript reaches AXValueCreate as 0,0 on a real
  // Mac, while the bytes of an NSData work as "void *" (as the letters proved).
  function rangeBase64(location, length) {
    const bytes = [];
    for (const raw of [location, length]) {
      const whole = Math.max(0, Math.trunc(Number(raw) || 0));
      const high = Math.floor(whole / 4294967296);
      const low = whole - high * 4294967296;
      bytes.push(low & 255, (low >>> 8) & 255, (low >>> 16) & 255, (low >>> 24) & 255);
      bytes.push(high & 255, (high >>> 8) & 255, (high >>> 16) & 255, (high >>> 24) & 255);
    }
    return base64Of(bytes);
  }

  function axRangeValue(location, length) {
    const data = $.NSData.alloc.initWithBase64EncodedStringOptions(rangeBase64(location, length), 0);
    if (!data) return null;
    return axValueCreate(4, data.bytes);
  }

  function axSelectRange(element, location, length) {
    try {
      const value = axRangeValue(location, length);
      if (!value) return false;
      return axSet(element, "AXSelectedTextRange", value);
    } catch (_) {
      return false;
    }
  }

  // Takes our own letters out again. True only when the field, read once more, shows them gone: a
  // program may accept the order and do nothing, and the next way would type the same text twice.
  // The pid comes from the caller now (AXUIElementGetPid was not used any more: its out argument
  // is another pointer the real bridge would have handed back raw).
  function rollbackText(element, before, text, clear, interrupt, look = null, pid = null) {
    if (!text) return true;
    const after = controlValue(element);
    if (after === null || after === before) return false;
    // Ours are the letters without which the field holds what it held before. The same words may have
    // stood there already, and those are the user's.
    const without = (start) => after.slice(0, start) + after.slice(start + text.length);
    let start = after.indexOf(text);
    while (start >= 0 && !clear && !exactText(without(start), before)) start = after.indexOf(text, start + 1);
    if (start < 0) return false;
    if (!axSelectRange(element, start, text.length)) return false;
    if (look && pid) {
      const app = axApp(pid);
      try {
        if (!focusField(app, element)) return false;
      } finally { axRelease(app); }
    }
    interrupt();
    if (look && pid) sendKeyChord(pid, keyPlan("backspace"), look);
    else {
      axGet(element, "AXSelectedText");
      if (!axSetString(element, "AXSelectedText", "")) return false;
    }
    const gone = (seen) => seen !== null && exactText(seen, without(start));
    return gone(waitForControl(element, gone, 1500));
  }

  function waitForControlValue(element, expected, timeoutMs = 600) {
    const deadline = until(timeoutMs);
    do {
      const value = controlValue(element);
      if (value === expected) return value;
      pump(0.025);
    } while (Date.now() < deadline);
    return controlValue(element);
  }

  function waitForControl(element, accepts, timeoutMs = 2500) {
    const deadline = until(Number(timeoutMs) || 2500);
    let value = null;
    do {
      value = controlValue(element);
      if (accepts(value)) return value;
      pump(0.025);
    } while (Date.now() < deadline);
    return controlValue(element);
  }

  function axSelectedRange(element) {
    const value = axGet(element, "AXSelectedTextRange");
    if (!value) return null;
    try {
      return axRange(value);
    } catch (_) {
      return null;
    }
  }

  function offsetForUnits(text, units) {
    if (!Number.isSafeInteger(units) || units < 0) return text.length;
    let seen = 0;
    let offset = 0;
    for (const character of text) {
      if (seen === units) return offset;
      seen += character.length;
      offset += character.length;
    }
    return text.length;
  }

  function insertedValue(before, text, clear, range) {
    if (clear) return text;
    if (!range) return (before ?? "") + text;
    const start = offsetForUnits(before, range.location);
    const end = offsetForUnits(before, range.location + range.length);
    return before.slice(0, start) + text + before.slice(end);
  }

  function tickState(element) {
    const value = axGet(element, "AXValue");
    try {
      const number = value ? axNumber(value) : null;
      if (number !== null) return tickValue(number);
      const selected = axGet(element, "AXSelected");
      try { return tickValue(axBoolean(selected)); } finally { axRelease(selected); }
    } finally {
      axRelease(value);
    }
  }

  function waitForTick(element, before, timeoutMs) {
    const deadline = until(Number(timeoutMs) || 2500);
    let after = before;
    do {
      after = tickState(element);
      if (after !== before) return after;
      pump(0.025);
    } while (Date.now() < deadline);
    return tickState(element);
  }

  function waitForLeft(element, text) {
    const deadline = until(1500);
    do {
      const value = controlValue(element);
      if (value !== null && !String(value).includes(String(text))) return true;
      pump(0.05);
    } while (Date.now() < deadline);
    const value = controlValue(element);
    return value !== null && !String(value).includes(String(text));
  }

  function clickDirect(element, control, times, interrupt, seeMs = 2500) {
    const action = control.actions.includes("AXPress") ? "AXPress" :
      control.actions.includes("AXPick") ? "AXPick" : null;
    if (!action) throw new SkyWakeError("no_way", "That control has no Accessibility press action.");
    const tick = ["check", "radio"].includes(control.role);
    const beforeTick = tick ? tickState(element) : null;
    if (control.role === "radio" && beforeTick === "on") return { did: true, value: "on", detail: "" };
    const count = tick ? 1 : Math.max(1, Math.min(2, Number(times) || 1));
    for (let index = 0; index < count; index += 1) {
      interrupt();
      if (!axPerform(element, action)) return { did: false, value: controlValue(element) };
      sent();
      pump(0.06);
    }
    if (tick) {
      const after = waitForTick(element, beforeTick, seeMs);
      if (after === beforeTick) {
        return { did: false, hardStop: true, reason: "failed", value: after,
          detail: "The check box did not change; it was pressed only once." };
      }
      return { did: true, value: after, detail: "" };
    }
    const after = controlValue(element);
    return { did: true, value: after, detail: "" };
  }

  function typeDirect(element, control, job, interrupt, app, pid = null) {
    if (axInWebArea(element) && !["AXTextField", "AXComboBox"].includes(control.rawRole)) {
      throw new SkyWakeError("no_way", "Direct cannot fill this web editor; it needs keys.");
    }
    interrupt();
    const before = controlValue(element);
    if (before === null) return { did: false, value: null, left: null, entered: job.enter ? false : undefined };
    const hint = hintFor(control, job);
    const beforeShown = shownValue(hint, before);
    const range = job.clear || beforeShown === "" ? null : axSelectedRange(element);
    const text = String(job.text ?? "");
    const expected = insertedValue(beforeShown, text, Boolean(job.clear), range);
    axSetBoolean(element, "AXFocused", true);
    if (!axSetString(element, "AXValue", expected)) {
      return { did: false, value: controlValue(element), left: null, entered: job.enter ? false : undefined };
    }
    job.letters += textLetters(text).length;
    const timeout = seeMs(job);
    const value = waitForControl(element, (seen) => typeDid(before, seen, text, Boolean(job.clear)), timeout);
    let shown = shownValue(hint, value);
    if (!typeDid(before, value, text, Boolean(job.clear))) {
      const removed = text ? rollbackText(element, beforeShown, text, Boolean(job.clear), interrupt, null, pid) : true;
      const now = controlValue(element);
      return { did: false, hardStop: !removed, reason: removed ? null : "failed", changed: now !== before, value: shownValue(hint, now),
        left: job.enter ? false : null, entered: job.enter ? false : undefined,
        detail: removed ? "Text not seen in field; typed text taken back." : "Text not seen in field and could not be taken back." };
    }
    let left = null;
    let entered;
    let detail = "";
    if (job.enter) {
      entered = false;
      left = false;
      if (control.actions.includes("AXConfirm") && focusField(app, element, timeout)) {
        interrupt();
        entered = axPerform(element, "AXConfirm");
        sent();
        if (entered) {
          left = waitForLeft(element, text);
          // SW20-25: after Enter the answer is what stands in the field now: empty when the line
          // left and the box can be read, null when it can't (docs/skywake.md: value is what stands
          // in the field afterwards). Never the old text from before Enter.
          const after = controlValue(element);
          shown = after === null ? null : shownValue(hint, after);
        } else detail = "Enter was not accepted; press the Send button next.";
      } else {
        interrupt();
        detail = "Focus was not confirmed in the field before Enter; press the Send button next.";
      }
    }
    return { did: true, value: shown, left, entered, detail };
  }

  function axFindRole(windowElement, role, deadline) {
    const queue = axChildren(windowElement);
    let visits = 0;
    try {
      while (queue.length && visits < 500 && Date.now() < deadline) {
        const element = queue.shift();
        visits += 1;
        const value = axGet(element, "AXRole");
        const actual = axString(value);
        axRelease(value);
        if (actual === role) return element;
        for (const child of axChildren(element)) queue.push(child);
        axRelease(element);
      }
      return null;
    } finally {
      for (const element of queue) axRelease(element);
    }
  }

  function findScrollTarget(windowElement, window, deadline) {
    const queue = axChildren(windowElement).map((element) => ({ element }));
    let largest = null;
    let below = null;
    try {
      while (queue.length && Date.now() < deadline) {
        const item = queue.shift();
        const control = inspectControl(item.element, [], window, deadline);
        if (control) {
          const area = control.place[2] * control.place[3];
          if ((control.can.includes("scroll") || ["AXScrollArea", "AXScrollBar"].includes(control.rawRole)) &&
              (!largest || area > largest.control.place[2] * largest.control.place[3])) {
            if (largest) axRelease(largest.element);
            largest = { element: item.element, control };
          }
          if (control.actions.includes("AXScrollToVisible") && control.place[1] > window.place[3] &&
              (!below || control.place[1] > below.control.place[1])) {
            if (below) axRelease(below.element);
            below = { element: item.element, control };
          }
        }
        for (const child of axChildren(item.element)) queue.push({ element: child });
        axRelease(item.element);
      }
      if (below && largest && below.element !== largest.element) axRelease(largest.element);
      return below || largest;
    } finally {
      for (const item of queue) axRelease(item.element);
    }
  }

  function elementPosition(element) {
    const value = axGet(element, "AXPosition");
    try { return axPoint(value); } finally { axRelease(value); }
  }

  function waitForPosition(element, before, timeoutMs) {
    const deadline = until(Number(timeoutMs) || 2500);
    do {
      const position = elementPosition(element);
      if (before && position && (before.x !== position.x || before.y !== position.y)) return true;
      pump(0.025);
    } while (Date.now() < deadline);
    const position = elementPosition(element);
    return Boolean(before && position && (before.x !== position.x || before.y !== position.y));
  }

  function scrollDirect(windowElement, window, found, job, interrupt) {
    if (!found) found = findScrollTarget(windowElement, window, Math.min(Date.now() + 1000, currentLimit));
    const control = found?.control;
    const element = found?.element;
    if (control?.actions.includes("AXScrollToVisible")) {
      const before = elementPosition(element);
      interrupt();
      if (!axPerform(element, "AXScrollToVisible")) {
        return { did: false, detail: "Nothing moved. It is at its end already, or it can't scroll." };
      }
      const moved = waitForPosition(element, before, seeMs(job));
      return { did: moved, detail: moved ? "" : "Nothing moved. It is at its end already, or it can't scroll." };
    }
    if (control?.role === "slider") {
      const beforeRef = axGet(element, "AXValue");
      const before = beforeRef ? axNumber(beforeRef) : null;
      axRelease(beforeRef);
      if (before === null) return { did: false, detail: "The slider's value could not be read." };
      const direction = Number(job.amount) >= 0 ? "AXIncrement" : "AXDecrement";
      const steps = Math.max(1, Math.min(100, Math.abs(Number(job.amount) || 1)));
      for (let index = 0; index < steps; index += 1) {
        interrupt();
        if (!axPerform(element, direction)) break;
      }
      const afterRef = axGet(element, "AXValue");
      const after = afterRef ? axNumber(afterRef) : null;
      axRelease(afterRef);
      const moved = after !== null && after !== before;
      return { did: moved, value: after, detail: moved ? "" : "Nothing moved. It is at its end already, or it can't scroll." };
    }
    const scrollbar = axFindRole(windowElement, "AXScrollBar", Math.min(Date.now() + 1000, currentLimit));
    if (!scrollbar) return { did: false, detail: "Nothing moved. It is at its end already, or it can't scroll." };
    try {
      const beforeRef = axGet(scrollbar, "AXValue");
      const before = beforeRef ? axNumber(beforeRef) : null;
      axRelease(beforeRef);
      if (before === null) return { did: false, detail: "The scroll bar's value could not be read." };
      const minRef = axGet(scrollbar, "AXMinValue");
      const maxRef = axGet(scrollbar, "AXMaxValue");
      const min = minRef ? axNumber(minRef) : 0;
      const max = maxRef ? axNumber(maxRef) : 1;
      axRelease(minRef); axRelease(maxRef);
      const target = Math.max(min, Math.min(max, before + Number(job.amount || 0) / 100));
      interrupt();
      if (!axSetNumber(scrollbar, "AXValue", target)) return { did: false, value: before,
        detail: "Nothing moved. It is at its end already, or it can't scroll." };
      const afterRef = axGet(scrollbar, "AXValue");
      const after = afterRef ? axNumber(afterRef) : null;
      axRelease(afterRef);
      const moved = after !== null && after !== before;
      return { did: moved, value: after, detail: moved ? "" : "Nothing moved. It is at its end already, or it can't scroll." };
    } finally {
      axRelease(scrollbar);
    }
  }

  function directStep(job, context, found, interrupt) {
    const element = found?.element;
    const control = found?.control;
    if (job.do === "click") {
      if (!CLICK_ROLES.has(control?.role)) throw new SkyWakeError("no_way", "That control is not clickable.");
      return clickDirect(element, control, job.times, interrupt, seeMs(job));
    }
    if (job.do === "type") {
      if (!TEXT_ROLES.has(control?.role) || control.secret) throw new SkyWakeError("no_way", "That field cannot be filled.");
      return typeDirect(element, control, job, interrupt, context.app, context.window.pid);
    }
    if (job.do === "press") {
      const plan = keyPlan(job.key);
      if (!plan) throw new SkyWakeError("failed", "That key is not supported.");
      if (control && ["space", "enter"].includes(plan.key) && control.actions.includes("AXPress")) {
        return clickDirect(element, control, 1, interrupt, seeMs(job));
      }
      throw new SkyWakeError("no_way", "Accessibility has no action for that key.");
    }
    if (job.do === "scroll") return scrollDirect(context.windowElement, context.window, found, job, interrupt);
    if (job.do === "fly") return { did: true };
    throw new SkyWakeError("failed", "That step is not supported.");
  }

  function typeWithEvents(context, found, job, front, interrupt) {
    const { app } = context;
    const { pid } = context.window;
    const { element, control } = found;
    const look = keyLook(job, context, front, interrupt);
    const timeout = seeMs(job);
    const focused = focusField(app, element, timeout);
    interrupt();
    if (!focused) return { did: false, value: controlValue(element), left: job.enter ? false : null,
      entered: job.enter ? false : undefined, detail: "The field did not take keyboard focus." };
    const before = controlValue(element);
    if (before === null) return { did: false, value: null, left: job.enter ? false : null,
      entered: job.enter ? false : undefined, detail: "The field's text could not be read." };
    const hint = hintFor(control, job);
    const beforeShown = shownValue(hint, before);
    const text = String(job.text ?? "");
    const letters = textLetters(text);
    const most = lettersThatFit(currentLimit - Date.now());
    if (letters.length > most) return { did: false, hardStop: true, reason: "failed", value: beforeShown,
      left: job.enter ? false : null, entered: job.enter ? false : undefined,
      detail: `This text has ${letters.length} letters, and only ${most} can be typed in the time of this step. Nothing was typed.` };
    // A field that only shows its hint is empty: never type after that grey text, and never write it back.
    const hintShowing = before !== null && before !== "" && beforeShown === "";
    if ((job.clear && beforeShown !== "") || (!job.clear && hintShowing)) {
      sendKeyChord(pid, keyPlan("mod+a"), look);
      sendKeyChord(pid, keyPlan("backspace"), look);
      const cleared = waitForControl(element, (seen) => seen !== null && (normalizeText(seen) === "" || shownValue(hint, seen) === ""), timeout);
      if (cleared === null || !(normalizeText(cleared) === "" || shownValue(hint, cleared) === "")) {
        interrupt(); // where the user came, that is the reason
        return { did: false, hardStop: true, reason: "failed", value: shownValue(hint, cleared),
          left: job.enter ? false : null, entered: job.enter ? false : undefined,
          detail: "clear: the old text could not be removed; nothing typed." };
      }
    }
    for (const letter of letters) sendLetter(pid, letter, look, job);
    const value = waitForControl(element, (seen) => typeDid(before, seen, text, Boolean(job.clear)), timeout);
    let shown = shownValue(hint, value);
    if (!typeDid(before, value, text, Boolean(job.clear))) {
      interrupt();
      const partial = text && value !== null && value.length > 0 && text.startsWith(value) && value.length < text.length;
      const removed = !partial && text ? rollbackText(element, beforeShown, text, Boolean(job.clear), interrupt, front ? look : null, pid) : false;
      const now = controlValue(element);
      return { did: false, hardStop: partial || !removed, reason: partial || !removed ? "failed" : null,
        changed: now !== before, value: shownValue(hint, now), left: job.enter ? false : null, entered: job.enter ? false : undefined,
        detail: partial ? "Letters were still arriving when seeMs ended; left as is." :
          removed ? "Text not seen in field before Enter; typed text taken back." :
          "Text not seen in field before Enter; typed text could not be taken back." };
    }
    let left = null;
    let entered;
    let detail = "";
    if (job.enter) {
      entered = false;
      left = false;
      if (focusField(app, element, timeout)) {
        sendKeyChord(pid, keyPlan("enter"), look);
        sent();
        entered = true;
        left = waitForLeft(element, text);
        const after = controlValue(element);
        // An unread box after Enter is no proof it left (waitForLeft says false); what stands
        // there can't be read: null, never a stale value or "".
        shown = after === null ? null : shownValue(hint, after);
      } else {
        interrupt();
        detail = "Focus was not confirmed in the field before Enter; press the Send button next.";
      }
    }
    return { did: true, value: shown, left, entered, detail };
  }

  function ownStep(job, context, found, interrupt) {
    if (job.do === "fly") return { did: true };
    if (job.do === "click") {
      if (!CLICK_ROLES.has(found?.control?.role)) throw new SkyWakeError("no_way", "That control is not clickable.");
      return clickDirect(found.element, found.control, job.times, interrupt, seeMs(job));
    }
    if (job.do === "scroll") throw new SkyWakeError("no_way", "This program takes no background scroll events.");
    if (!keysComeHere(context, false)) throw new SkyWakeError("no_way", "That program has another window; its main window is not the target.");
    const pid = context.window.pid;
    if (job.do === "type") {
      if (!TEXT_ROLES.has(found?.control?.role) || found.control.secret) throw new SkyWakeError("no_way", "That field cannot be filled.");
      return typeWithEvents(context, found, job, false, interrupt);
    }
    if (job.do === "press") {
      const plan = keyPlan(job.key);
      if (!plan) throw new SkyWakeError("failed", "That key is not supported.");
      const field = found?.element && TEXT_ROLES.has(found.control.role);
      if (field && !focusField(context.app, found.element, seeMs(job))) {
        interrupt();
        return { did: false, value: controlValue(found.element), detail: "The field did not take keyboard focus." };
      }
      const before = field ? controlValue(found.element) : null;
      interrupt();
      sendKeyChord(pid, plan, keyLook(job, context, false, interrupt));
      sent();
      if (field && ["backspace", "delete", "space"].includes(plan.key)) {
        // Changed only when both texts could be read and differ; an unread text is no proof of a
        // change, so the key stands as sent, not seen (as for the other keys).
        const after = waitForControl(found.element, (seen) => seen !== null && seen !== before, seeMs(job));
        if (before === null || after === null) return { did: true, value: after, detail: "sent, not seen" };
        return { did: after !== before, value: after, detail: after !== before ? "" : "The key did not change the field." };
      }
      return { did: true, value: field ? controlValue(found.element) : null, detail: "sent, not seen" };
    }
    throw new SkyWakeError("failed", "That step is not supported.");
  }

  function windowIsFront(window) {
    const front = listWindows().find((item) => item.inFront);
    return Boolean(front && front.number === window.number && front.pid === window.pid);
  }

  function bringWindowFront(context) {
    // The look takes a moment itself. After a click in that moment it looks again where they are.
    for (let round = 0, asked; round < 5 && (round === 0 || lastClickAt() >= asked); round += 1) {
      asked = Date.now();
      lookAtFront();
    }
    watch.hold = true;
    // From now on ours comes forward because of us. A click after this goes against it.
    watch.heldAt = watch.spentAt = Date.now();
    for (let round = 0; round < 3; round += 1) {
      if (round) lookAtFront();
      if (watch.left || watch.userIn) {
        throw new SkyWakeError("user_active", "The user went to another window, so this one didn't come to the front.");
      }
      axSetBoolean(context.app, "AXFrontmost", true);
      axPerform(context.windowElement, "AXRaise");
      axSetBoolean(context.windowElement, "AXMain", true);
      pump(0.15);
      if (frontmostPid() === context.window.pid && windowIsFront(context.window)) return true;
    }
    return false;
  }

  function awaitFrontPause(job, limit = Infinity, app = null) {
    if (secureEventInput()) throw new SkyWakeError("user_active", "A secure password field has the keyboard.");
    const quiet = Math.max(0, Number(job.quietMs ?? 2000)) / 1000;
    const deadline = Math.min(Date.now() + Math.max(2000, Number(job.waitQuietMs) || 0), limit);
    while (Date.now() < deadline) {
      if (stopRequested()) throw new SkyWakeError("stopped", "Stopped by the user.");
      if (lastInputSeconds() >= quiet) return;
      pump(0.05);
    }
    if (Date.now() >= limit) throw tooSlowError(app);
    throw new SkyWakeError("user_active", "The user did not pause.");
  }

  function frontStep(job, context, found, limit = Infinity) {
    awaitFrontPause(job, limit, context.app);
    if (Date.now() >= limit) throw tooSlowError(context.app);
    const interrupt = () => {
      if (stopRequested()) throw new SkyWakeError("stopped", "Stopped by the user.");
      if (Date.now() >= limit || jobCannotComplete) throw tooSlowError(context.app);
      if (secureEventInput()) throw new SkyWakeError("user_active", "A secure password field has the keyboard.");
      if (!windowStillThere(context.window)) throw new SkyWakeError("window_closed", "That window closed.");
      lookAtFront();
      if (watch.userIn) throw new SkyWakeError("user_active", USER_HERE);
      if (watch.left) throw new SkyWakeError("user_active", "The target window lost the front.");
      if (!windowIsFront(context.window)) throw new SkyWakeError("user_active", "The target window lost the front.");
    };
    try {
      if (!bringWindowFront(context)) {
        if (Date.now() >= limit || jobCannotComplete) throw tooSlowError(context.app);
        throw new SkyWakeError("not_in_front", "macOS kept the window in the background.");
      }
      // No field and no text: the core only wants the window to draw itself. No key and no click.
      if (job.do === "type" && !job.control && !job.text && !job.clear && !job.enter) {
        const drawn = Math.min(Date.now() + seeMs(job), limit);
        while (Date.now() < drawn) { pump(0.05); interrupt(); }
        return { did: true };
      }
      if (job.do === "fly") return { did: true };
      if (job.do === "click") {
        if (!CLICK_ROLES.has(found?.control?.role)) throw new SkyWakeError("no_way", "That control is not clickable.");
        return clickDirect(found.element, found.control, job.times, interrupt, seeMs(job));
      }
      if (job.do === "type") {
        if (!TEXT_ROLES.has(found?.control?.role) || found.control.secret) throw new SkyWakeError("no_way", "That field cannot be filled.");
        return typeWithEvents(context, found, job, true, interrupt);
      }
      if (job.do === "press") {
        const plan = keyPlan(job.key);
        if (!plan) throw new SkyWakeError("failed", "That key is not supported.");
        const field = found?.element && TEXT_ROLES.has(found.control.role);
        if (field && !focusField(context.app, found.element, seeMs(job))) {
          interrupt();
          return { did: false, value: controlValue(found.element), detail: "The field did not take keyboard focus." };
        }
        const before = field ? controlValue(found.element) : null;
        sendKeyChord(context.window.pid, plan, keyLook(job, context, true, interrupt));
        sent();
        if (field && ["backspace", "delete", "space"].includes(plan.key)) {
          // Changed only when both texts could be read and differ; an unread text is no proof of a
          // change, so the key stands as sent, not seen (as for the other keys).
          const after = waitForControl(found.element, (seen) => seen !== null && seen !== before, seeMs(job));
          if (before === null || after === null) return { did: true, value: after, detail: "sent, not seen" };
          return { did: after !== before, value: after, detail: after !== before ? "" : "The key did not change the field." };
        }
        return { did: true, value: field ? controlValue(found.element) : null, detail: "sent, not seen" };
      }
      if (job.do === "scroll") return scrollDirect(context.windowElement, context.window, found, job, interrupt);
      throw new SkyWakeError("failed", "That step is not supported.");
    } finally {
      lookAtFront(); // the last one that also asks which window it is
      watch.hold = false;
      lastGaveBack = giveBack();
    }
  }

  function pointerColour(value, alpha = 1) {
    let rgb = [40, 40, 40];
    if (Array.isArray(value)) rgb = value.slice(0, 3);
    else if (typeof value === "string") {
      const match = /^#?([0-9a-f]{6})$/i.exec(value);
      if (match) rgb = [0, 2, 4].map((index) => parseInt(match[1].slice(index, index + 2), 16));
    }
    return $.NSColor.colorWithCalibratedRedGreenBlueAlpha(
      Number(rgb[0]) / 255, Number(rgb[1]) / 255, Number(rgb[2]) / 255, Number(alpha) || 0);
  }

  function makeArrowImage(pointer) {
    const arrow = pointer.arrow || {};
    const points = Array.isArray(arrow.points) ? arrow.points : Array.isArray(arrow) ? arrow : [];
    if (!points.length) throw new SkyWakeError("failed", "The pointer has no arrow shape.");
    const xs = points.map((point) => Number(point[0]));
    const ys = points.map((point) => Number(point[1]));
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    const label = String(pointer.label || "");
    const width = Math.max(80, maxX - minX + 40, label.length * 8 + 40);
    const height = Math.max(60, maxY - minY + 40);
    const size = $.NSMakeSize(width, height);
    const image = $.NSImage.alloc.initWithSize(size);
    image.lockFocus;
    try {
      const path = $.NSBezierPath.bezierPath;
      points.forEach((point, index) => {
        const x = Number(point[0]) - minX + 20;
        const y = height - (Number(point[1]) - minY + 20);
        if (index === 0) path.moveToPoint($.NSMakePoint(x, y));
        else path.lineToPoint($.NSMakePoint(x, y));
      });
      path.closePath;
      pointerColour(pointer.fill || arrow.fill, 1).setFill;
      path.fill;
      if (Number(pointer.edgeWidth || arrow.edgeWidth) > 0) {
        pointerColour(pointer.edge || arrow.edge, 1).setStroke;
        path.setLineWidth(Number(pointer.edgeWidth || arrow.edgeWidth));
        path.stroke;
      }
      if (label) {
        try {
          const signWidth = label.length * 8 + 20;
          pointerColour(pointer.fill || arrow.fill, 1).setFill;
          $.NSRectFillUsingOperation($.NSMakeRect(20, 4, signWidth, 20), $.NSCompositingOperationSourceOver);
          const attributes = $.NSMutableDictionary.alloc.init;
          attributes.setObjectForKey($.NSFont.systemFontOfSize(12), $.NSFontAttributeName);
          attributes.setObjectForKey(pointerColour("#FFFFFF", 1), $.NSForegroundColorAttributeName);
          const text = $.NSAttributedString.alloc.initWithStringAttributes($.NSString.stringWithString(label), attributes);
          text.drawAtPoint($.NSMakePoint(30, 8));
        } catch (_) {
          // A label is decoration; a class-cluster quirk here must never stop the step.
        }
      }
    } finally {
      image.unlockFocus;
    }
    const tip = Array.isArray(arrow.tip) ? arrow.tip : points[0];
    const hotspot = {
      x: Number(tip[0]) - minX + 20,
      y: height - (Number(tip[1]) - minY + 20),
    };
    return { image, width, height, hotspot };
  }

  // A dot and a ring as small NSImages for setContents: a raw CGColor pointer
  // handed to setBackgroundColor / setBorderColor ended a JXA program with a
  // segfault on a real Mac, so no CGColor is used anywhere. The arrow has always
  // been drawn as an NSImage the same way.
  function makeDotImage(colour, diameter = 32) {
    const image = $.NSImage.alloc.initWithSize($.NSMakeSize(diameter, diameter));
    image.lockFocus;
    try {
      colour.setFill;
      const path = $.NSBezierPath.bezierPathWithOvalInRect($.NSMakeRect(0, 0, diameter, diameter));
      path.fill;
    } finally {
      image.unlockFocus;
    }
    return image;
  }

  function makeRingImage(colour, canvas = 64, lineWidth = 4) {
    const image = $.NSImage.alloc.initWithSize($.NSMakeSize(canvas, canvas));
    image.lockFocus;
    try {
      colour.setStroke;
      const path = $.NSBezierPath.bezierPathWithOvalInRect($.NSMakeRect(lineWidth / 2, lineWidth / 2, canvas - lineWidth, canvas - lineWidth));
      path.setLineWidth(lineWidth);
      path.stroke;
    } finally {
      image.unlockFocus;
    }
    return image;
  }

  function pointerSignature(pointer) {
    return JSON.stringify([pointer.arrow, pointer.label, pointer.fill, pointer.edge, pointer.edgeWidth,
      pointer.tail, pointer.press, pointer.ripple, pointer.rest, pointer.fade]);
  }

  function createPointerPanel(pointer) {
    try { ObjC.import("QuartzCore"); } catch (_) {}
    const app = $.NSApplication.sharedApplication;
    app.setActivationPolicy(1);
    const panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(0, 0, 320, 320), 0, 2, false);
    panel.setFloatingPanel(false);
    panel.setOpaque(false);
    panel.setBackgroundColor($.NSColor.clearColor);
    panel.setHasShadow(false);
    panel.setIgnoresMouseEvents(true);
    panel.setHidesOnDeactivate(false);
    panel.setReleasedWhenClosed(false);
    panel.setSharingType(1);
    panel.setLevel(0);
    panel.setCollectionBehavior((1 << 0) | (1 << 4) | (1 << 6) | (1 << 8));
    panel.setAlphaValue(0);
    const view = panel.contentView;
    view.setWantsLayer(true);
    const root = view.layer;
    const artwork = makeArrowImage(pointer);
    const arrowLayer = $.CALayer.layer;
    arrowLayer.setContents(artwork.image);
    const arrowFrame = $.NSMakeRect(160 - artwork.width / 2, 160 - artwork.height / 2, artwork.width, artwork.height);
    arrowLayer.setFrame(arrowFrame);
    root.addSublayer(arrowLayer);
    const dots = Math.max(0, Math.min(20, Number(pointer.tail?.dots) || 0));
    const tailLayers = [];
    for (let index = 0; index < dots; index += 1) {
      const layer = $.CALayer.layer;
      layer.setContents(makeDotImage(pointerColour(pointer.fill || "#ffffff", 1)));
      layer.setOpacity(0);
      root.addSublayer(layer);
      tailLayers.push(layer);
    }
    const ripple = $.CALayer.layer;
    ripple.setContents(makeRingImage(pointerColour(pointer.fill || "#ffffff", 1)));
    ripple.setOpacity(0);
    root.addSublayer(ripple);
    return {
      panel, root, arrowLayer, tailLayers, ripple,
      hotspot: { x: 160 - artwork.width / 2 + artwork.hotspot.x, y: 160 - artwork.height / 2 + artwork.hotspot.y },
      arrowFrame,
      signature: pointerSignature(pointer), pointer,
    };
  }

  function ensurePointer(pointer, window) {
    if (pointerState && pointerState.signature === pointerSignature(pointer)) return pointerState;
    if (pointerState) closePointer(false);
    pointerState = createPointerPanel(pointer);
    pointerState.window = window.id;
    pointerState.at = null;
    pointerState.lastPlace = window.place.slice();
    pointerState.lastTick = 0;
    pointerState.rippleStart = null;
    pointerState.pressStart = null;
    pointerState.restStarted = null;
    pointerState.flightElapsed = 0;
    return pointerState;
  }

  function setArrowScale(scale) {
    if (!pointerState) return;
    const frame = pointerState.arrowFrame;
    const spot = pointerState.hotspot;
    const x = spot.x - (spot.x - frame.origin.x) * scale;
    const y = spot.y - (spot.y - frame.origin.y) * scale;
    pointerState.arrowLayer.setFrame($.NSMakeRect(x, y, frame.size.width * scale, frame.size.height * scale));
  }

  function movePointerTo(at, window) {
    if (!pointerState) return;
    const scale = window.scale || 1;
    const point = appkitPoint(at, scale);
    pointerState.panel.setFrameOrigin($.NSMakePoint(point.x - pointerState.hotspot.x, point.y - pointerState.hotspot.y));
    pointerState.panel.orderWindowRelativeTo(1, Number(window.number));
    pointerState.panel.setAlphaValue(1);
    pointerState.at = { x: at.x, y: at.y };
    pointerState.lastPlace = window.place.slice();
    pointerState.window = window.id;
    pointerState.lastTick = Date.now();
  }

  function updatePointerTail(elapsedMs, fade = 1) {
    if (!pointerState?.at) return;
    const pointer = pointerState.pointer;
    const window = findWindow(pointerState.window);
    if (!window) return;
    const from = pointerState.flightFrom || pointerState.at;
    const tail = pointerTail(pointer, from, pointerState.at, window, elapsedMs, pointerState.tailLayers.length);
    pointerState.tailLayers.forEach((layer, index) => {
      const dot = tail.dots[index];
      if (!dot) { layer.setOpacity(0); return; }
      const scale = window.scale || 1;
      const size = Math.max(1, Number(pointer.tail?.width) || 5) * (1 - index / Math.max(1, tail.dots.length));
      layer.setBounds($.NSMakeRect(0, 0, size, size));
      layer.setPosition($.NSMakePoint(
        pointerState.hotspot.x + (dot.x - pointerState.at.x) / scale,
        pointerState.hotspot.y - (dot.y - pointerState.at.y) / scale));
      layer.setOpacity(Math.max(0, 0.45 * (1 - index / Math.max(1, tail.dots.length)) * fade));
    });
  }

  function flyPointer(job, context, found) {
    const pointer = job.pointer;
    if (!pointer || !pointer.arrow) return { flew: false, at: null, why: "no_pointer" };
    const window = findWindow(context.window.id);
    if (!window) throw new SkyWakeError("window_closed", "That window closed.");
    const control = found?.control;
    const target = control ? controlCenter(control, window) : {
      x: window.place[0] + window.place[2] / 2,
      y: window.place[1] + window.place[3] / 2,
    };
    if (!target) throw new SkyWakeError("changed", "The control is outside its window.");
    const state = ensurePointer(pointer, window);
    let reduceMotion = false;
    try { reduceMotion = Boolean(WORKSPACE.accessibilityDisplayShouldReduceMotion); } catch (_) {}
    // SW20-66: no flight when animations are switched off, when the pointer is
    // already at its target (its last place, rounded like "at": within one point),
    // or when the flight time is zero. The reason goes into the fly step's detail.
    const start = entryPoint(job.from || null, target, window);
    const distance = Math.hypot(target.x - start.x, target.y - start.y);
    const duration = flightDuration(distance, pointer);
    const stayed = distance < 1 || duration === 0;
    const still = reduceMotion || stayed;
    state.flightFrom = start;
    const started = Date.now();
    let frame = pointerFrame(pointer, job.from || null, target, window, 0, { reduceMotion: still });
    movePointerTo(frame, window);
    while (!frame.done) {
      if (stopRequested()) throw new SkyWakeError("stopped", "Stopped by the user.");
      pump(0.016);
      const currentWindow = findWindow(context.window.id);
      if (!currentWindow) throw new SkyWakeError("window_closed", "That window closed.");
      frame = pointerFrame(pointer, job.from || null, target, currentWindow, Date.now() - started, { reduceMotion: still });
      movePointerTo(frame, currentWindow);
      updatePointerTail(Date.now() - started, 1);
    }
    state.flightElapsed = Date.now() - started;
    state.restStarted = Date.now();
    updatePointerTail(state.flightElapsed, 1);
    return { flew: frame.flew, at: [Math.round(target.x), Math.round(target.y)],
      why: frame.flew ? null : (reduceMotion ? "reduce_motion" : "already") };
  }

  // SW20-66: a fly step says "Pointer flown" only when it flew; otherwise one
  // plain sentence with the reason: animations are switched off, it stood there
  // already, or this Mac couldn't draw it.
  function pointerDetail(flight) {
    if (flight?.flew) return "Pointer flown";
    switch (flight?.why) {
      case "reduce_motion": return "The pointer didn't fly: animations are switched off on this Mac.";
      case "already": return "The pointer didn't fly: it stood there already.";
      case "draw": return "The pointer didn't fly: this Mac couldn't draw it.";
      default: return "The pointer didn't fly: there was no pointer to draw.";
    }
  }

  function pulsePointer() {
    if (!pointerState) return;
    pointerState.rippleStart = Date.now();
    pointerState.pressStart = Date.now();
  }

  function pointerRestTick() {
    if (!pointerState?.at || Date.now() - pointerState.lastTick < 100) return;
    const window = findWindow(pointerState.window);
    if (!window || window.minimised) {
      pointerState.panel.orderOut(null);
      pointerState.panel.setAlphaValue(0);
      pointerState.at = null;
      return;
    }
    const deltaX = window.place[0] - pointerState.lastPlace[0];
    const deltaY = window.place[1] - pointerState.lastPlace[1];
    if (deltaX || deltaY) movePointerTo({ x: pointerState.at.x + deltaX, y: pointerState.at.y + deltaY }, window);
    else pointerState.panel.orderWindowRelativeTo(1, Number(window.number));
    pointerState.lastTick = Date.now();
    if (pointerState.restStarted) {
      const restMs = Math.max(0, Number(pointerState.pointer.rest?.ms) || 0);
      const fade = restMs > 0 ? Math.max(0, 1 - (Date.now() - pointerState.restStarted) / restMs) : 0;
      updatePointerTail(pointerState.flightElapsed || 0, fade);
      if (fade <= 0) {
        for (const layer of pointerState.tailLayers) layer.setOpacity(0);
        pointerState.restStarted = null;
      }
    }
    if (pointerState.pressStart) {
      const press = pointerState.pointer.press || {};
      const duration = Math.max(1, Number(press.ms) || 110);
      const progress = Math.min(1, (Date.now() - pointerState.pressStart) / duration);
      const scale = 1 - (1 - Math.max(0.1, Math.min(1, Number(press.scale) || 0.86))) * Math.sin(Math.PI * progress);
      setArrowScale(scale);
      if (progress >= 1) { setArrowScale(1); pointerState.pressStart = null; }
    }
    if (pointerState.rippleStart) {
      const elapsed = Date.now() - pointerState.rippleStart;
      const duration = Math.max(1, Number(pointerState.pointer.ripple?.ms) || 300);
      const progress = Math.min(1, elapsed / duration);
      const size = Math.max(0, Number(pointerState.pointer.ripple?.radius) || 26) * 2 * progress;
      pointerState.ripple.setBounds($.NSMakeRect(0, 0, size, size));
      pointerState.ripple.setPosition($.NSMakePoint(pointerState.hotspot.x, pointerState.hotspot.y));
      pointerState.ripple.setOpacity((1 - progress) * 0.8);
      if (progress >= 1) pointerState.rippleStart = null;
    }
  }

  function fadePointer() {
    if (!pointerState) return;
    const fade = pointerState.pointer.fade;
    const duration = Math.max(0, Number(typeof fade === "number" ? fade : fade?.ms) || 150);
    const started = Date.now();
    while (Date.now() - started < duration) {
      pump(0.03);
      pointerState.panel.setAlphaValue(Math.max(0, 1 - (Date.now() - started) / Math.max(1, duration)));
    }
    pointerState.panel.orderOut(null);
    pointerState.panel.setAlphaValue(0);
  }

  function closePointer(fade = true) {
    if (!pointerState) return;
    if (fade) fadePointer();
    try { pointerState.panel.close; } catch (_) {}
    pointerState = null;
  }

  function normalProgram(name) {
    return String(name || "").toLowerCase().replace(/[\s_-]+/g, "");
  }

  function applicationInfo(program) {
    const name = String(program || "").trim();
    if (!name) return null;
    let path = null;
    if (name.endsWith(".app") && FILE_MANAGER.fileExistsAtPath(name)) path = name;
    if (name.includes(".")) {
      try {
        const url = WORKSPACE.URLForApplicationWithBundleIdentifier(name);
        if (url) path = String(ObjC.unwrap(url.path));
      } catch (_) {}
    }
    const home = String(ObjC.unwrap($.NSHomeDirectory()));
    const candidates = [
      `/Applications/${name}.app`, `${home}/Applications/${name}.app`, `/System/Applications/${name}.app`,
      `/Applications/Utilities/${name}.app`,
    ];
    if (!path) for (const candidate of candidates) if (FILE_MANAGER.fileExistsAtPath(candidate)) { path = candidate; break; }
    if (!path) {
      const dirs = ["/Applications", `${home}/Applications`, "/System/Applications", "/Applications/Utilities"];
      for (const dir of dirs) {
        let entries = null;
        try { entries = FILE_MANAGER.contentsOfDirectoryAtPathError(dir, null); } catch (_) {}
        if (!entries) continue;
        const count = Number(entries.count);
        for (let index = 0; index < count; index += 1) {
          const entry = String(ObjC.unwrap(entries.objectAtIndex(index)) || "");
          if (!/\.app$/i.test(entry)) continue;
          if (normalProgram(entry.replace(/\.app$/i, "")) === normalProgram(name)) {
            path = `${dir}/${entry}`;
            break;
          }
        }
        if (path) break;
      }
    }
    const apps = WORKSPACE.runningApplications;
    const appCount = Number(apps.count); // a bridged count is a string ("1")
    for (let index = 0; index < appCount; index += 1) {
      const app = apps.objectAtIndex(index);
      const localized = String(ObjC.unwrap(app.localizedName) || "");
      const file = app.bundleURL ? String(ObjC.unwrap(app.bundleURL.lastPathComponent) || "") : "";
      if (!path && (normalProgram(localized) === normalProgram(name) || normalProgram(file.replace(/\.app$/i, "")) === normalProgram(name))) {
        path = String(ObjC.unwrap(app.bundleURL.path));
      }
    }
    if (!path) return null;
    const plist = $.NSDictionary.dictionaryWithContentsOfFile(path + "/Contents/Info.plist");
    const bundle = plist ? String(ObjC.unwrap(plist.objectForKey("CFBundleIdentifier")) || "") : "";
    const executable = plist ? String(ObjC.unwrap(plist.objectForKey("CFBundleExecutable")) || "") : "";
    const chromium = /chrome|chromium|edge|brave|vivaldi|opera/i.test(bundle + " " + name);
    let running = false;
    try {
      const runningApps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(bundle);
      running = Boolean(runningApps && Number(runningApps.count) > 0);
    } catch (_) {}
    return { path, bundle, executable, chromium, running };
  }

  function runTask(path, args, timeoutMs = 10000) {
    const task = $.NSTask.alloc.init;
    task.setLaunchPath(path);
    task.setArguments(args);
    task.launch;
    const deadline = Date.now() + Math.max(1, Number(timeoutMs) || 10000);
    while (task.isRunning && Date.now() < deadline) pump(0.05);
    if (task.isRunning) {
      task.terminate;
      pump(0.1);
      return 124;
    }
    return Number(task.terminationStatus);
  }

  function publicWindow(window) {
    return {
      window: window.window,
      program: window.program,
      title: window.title,
      place: window.place,
      inFront: window.inFront,
      onscreen: window.onscreen,
      minimised: window.minimised,
      admin: window.admin,
    };
  }

  function openJob(job) {
    const info = applicationInfo(job.program);
    if (!info) throw new SkyWakeError("failed", `The program ${job.program} was not found.`);
    const before = listWindows();
    const wasRunning = before.some((item) => normalProgram(item.program) === normalProgram(job.program));
    // The user may be working in that very program already. Then only its new window is ours, and
    // their own goes above it again.
    const isIt = (pid) => normalProgram(programForPid(pid)) === normalProgram(job.program);
    const old = new Set(before.map((item) => item.number));
    startWatch((pid) => {
      if (!isIt(pid)) return false;
      if (pid !== watch.user) return true;
      const top = topWindow(pid);
      if (top === null) return false;
      if (!old.has(top)) return true;
      if (watch.window?.number !== top) watch.window = listWindows().find((item) => item.number === top) || null;
      return false;
    }, frontmostPid());
    const switches = Array.isArray(job.args) ? job.args.map(String) : [];
    const target = job.target ? String(job.target) : "";
    const ownArgs = [...switches, ...(target ? [target] : [])];
    let code;
    if (info.running && info.chromium && info.executable) {
      code = runTask(info.path + "/Contents/MacOS/" + info.executable, ownArgs, Math.max(1000, Number(job.waitMs) || 10000));
    } else {
      // A folder or a file is a document for `open`, handed over before --args.
      // macOS gives the switches after --args only to a program that is just
      // starting; a running program ignores them. `open -a <app> <folder>` hands
      // the folder to the running program and it opens a new window for it.
      const argv = ["-g", "-a", info.path];
      if (target) argv.push(target);
      if (switches.length) argv.push("--args", ...switches);
      code = runTask("/usr/bin/open", argv, Math.max(1000, Number(job.waitMs) || 10000));
    }
    if (code !== 0) throw new SkyWakeError("failed", code === 124 ? "Starting the program timed out." : `open exited with code ${code}.`);
    const deadline = Date.now() + Math.max(0, Number(job.waitMs) || 0);
    let fresh = null;
    while (Date.now() < deadline) {
      const after = listWindows();
      fresh = after.find((item) => !before.some((old) => old.window === item.window) &&
        normalProgram(item.program) === normalProgram(job.program));
      if (fresh) break;
      pump(0.1);
    }
    // A new window often comes forward a moment after it is there.
    const late = Date.now() + 2 * LATE_MS;
    const opened = fresh || listWindows().find((item) => normalProgram(item.program) === normalProgram(job.program)) || null;
    if (fresh && !fresh.minimised && (info.chromium || info.bundle.toLowerCase().includes("electron"))) {
      try {
        const context = openWindowContext(fresh.window, true);
        try { axHasWebArea(context.app, Date.now() + 3000); } finally { closeWindowContext(context); }
      } catch (_) {}
    }
    const stayed = endWatch(late);
    if (!opened) throw new SkyWakeError("window_closed", "The program started, but no window of it appeared.");
    return {
      window: opened.window,
      started: Boolean(!wasRunning),
      frontStayed: stayed,
    };
  }

  function pictureDimensions(path) {
    try {
      // NSBitmapImageRep reads the PNG without a pointer handed on: the old
      // CGImageSourceCreateWithURL -> CopyPropertiesAtIndex path handed a raw
      // pointer from the bridge's own typing on and ended the helper on a Mac.
      const rep = $.NSBitmapImageRep.imageRepWithContentsOfFile(String(path));
      if (!rep) return null;
      const width = Number(rep.pixelsWide);
      const height = Number(rep.pixelsHigh);
      return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { width, height } : null;
    } catch (_) {
      return null;
    }
  }

  function takePicture(job, window) {
    if (!job.picture) return { picture: null, detail: "" };
    try {
      // SW20-66: bound like the other C calls. The bridge had no such function
      // by itself, so "$.X && !$.X()" never noticed a missing permission.
      if (!preflightScreenCapture()) {
        return { picture: null, detail: "Screen Recording permission is missing; no dialog was opened." };
      }
    } catch (_) {}
    const path = String(job.picture);
    const left = currentLimit - Date.now();
    const code = runTask("/usr/sbin/screencapture", ["-x", "-o", `-l${window.number}`, path],
      Number.isFinite(left) ? Math.max(250, Math.min(10000, left)) : 10000);
    if (code !== 0) return { picture: null, detail: `screencapture exited with code ${code}; Screen Recording permission may be missing.` };
    const dimensions = pictureDimensions(path);
    if (!dimensions) return { picture: null, detail: "screencapture wrote no readable PNG." };
    return { picture: { path, width: dimensions.width, height: dimensions.height }, detail: "" };
  }

  function lookJob(job) {
    const deadline = jobDeadline(job);
    currentLimit = deadline;
    let context = null;
    try {
      context = openWindowContext(job.window, true);
      jobCannotComplete = false;
      const scanned = scanControls(context.windowElement, context.window, job.most, deadline);
      // A read that ran over the job's limit, or a window that stopped answering:
      // the truth comes from asking the program for its name.
      if (scanned.tooSlow || jobCannotComplete) throw tooSlowError(context.app);
      const captured = takePicture(job, context.window);
      return successAnswer(job, captured.detail, {
        window: publicWindow(context.window),
        more: scanned.more,
        picture: captured.picture,
        hidden: Boolean(job.hidden || context.enabled),
        controls: scanned.controls,
      });
    } finally {
      currentLimit = Infinity;
      closeWindowContext(context);
    }
  }

  let lastGaveBack = null;
  function stepJob(job) {
    const started = Date.now();
    const limit = jobDeadline(job);
    currentLimit = limit;
    let context = null;
    let found = null;
    let flight = { flew: false, at: null };
    let way = null;
    let result = null;
    let changed = null;
    const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
    try {
      context = openWindowContext(job.window, true);
      jobCannotComplete = false;
      if (job.control) {
        found = findControl(context.windowElement, context.window, job.control, Math.min(Date.now() + 3000, limit));
        if (!found?.control || !sameControl(job.control, found.control)) {
          if (Date.now() >= limit || jobCannotComplete) throw tooSlowError(context.app);
          throw new SkyWakeError("changed", "The control moved or changed; nothing was touched.");
        }
      }
      if (job.do === "fly" && !found) throw new SkyWakeError("changed", "The pointer target was not found.");
      if (job.do !== "fly") awaitUserQuiet(job, context.window, limit, context.app);
      startWatch((pid) => pid === context.window.pid, null, context);
      if (Date.now() >= limit || jobCannotComplete) throw tooSlowError(context.app);
      try {
        flight = job.pointer ? flyPointer(job, context, found) : { flew: false, at: null, why: "no_pointer" };
      } catch (error) {
        // The pointer's panel is a courtesy: if this Mac refuses its layers, the
        // step still goes on without it, with flew false.
        if (error instanceof SkyWakeError) throw error;
        note(`pointer: ${error?.message || error}\n`);
        flight = { flew: false, at: null, why: "draw" };
      }
      if (job.do === "fly") {
        return successAnswer(job, pointerDetail(flight), {
          way: null, did: flight.flew, flew: flight.flew, at: flight.at,
          value: null, left: null, frontStayed: endWatch(0),
          ms: Date.now() - started,
        });
      }
      const interrupt = quietInterrupt(job, context.window, limit, context.app);
      for (const candidate of allowedWays(job)) {
        try {
          if (Date.now() >= limit || jobCannotComplete) throw tooSlowError(context.app);
          if (candidate === "direct") result = directStep(job, context, found, interrupt);
          else if (candidate === "own") result = ownStep(job, context, found, interrupt);
          else if (candidate === "front") {
            way = "front";
            result = frontStep(job, context, found, limit);
          }
          way = candidate;
          if (result?.changed) changed = result.detail;
          if (result?.did || result?.hardStop || job.do === "scroll") break;
        } catch (error) {
          if (error instanceof SkyWakeError && error.reason === "no_way") continue;
          throw error;
        }
      }
      if (result?.hardStop) {
        throw new SkyWakeError(result.reason || "failed", result.detail || "The step could not be completed safely.", {
          way, did: false, flew: flight.flew, at: flight.at, value: result.value ?? null,
          left: result.left ?? null, entered: result.entered,
        });
      }
      // `no_way` says that nothing was touched. A field that holds something else than before was.
      if (!result?.did && changed) throw new SkyWakeError("failed", changed, { value: result?.value ?? null });
      if (!result?.did && job.do !== "scroll") throw new SkyWakeError("no_way", "None of the allowed ways changed the control.");
      if (["click", "type", "press"].includes(job.do)) pulsePointer();
      const frontStayed = endWatch(Math.min(watch.sentAt + LATE_MS, limit));
      const answer = successAnswer(job, result.detail || "", {
        way,
        did: Boolean(result.did),
        flew: flight.flew,
        at: flight.at,
        value: found?.control?.secret ? null : (result.value ?? null),
        left: result.left ?? null,
        frontStayed,
        ms: Date.now() - started,
      });
      if (job.enter) answer.entered = Boolean(result.entered);
      if (way === "front") answer.gaveBack = Boolean(lastGaveBack);
      return answer;
    } catch (error) {
      let failure = error instanceof SkyWakeError ? error : new SkyWakeError("failed", String(error?.message || error));
      // Past the job's own limit, or a window that stopped answering: the job was
      // given up, and the truth about why comes from the name question.
      if ((Date.now() >= limit || jobCannotComplete) && failure.reason !== "stopped" &&
          failure.detail !== HUNG_SAY && failure.detail !== SLOW_SAY) {
        failure = tooSlowError(context?.app ?? null);
      }
      const extra = { ...failure.extra };
      if (!has(extra, "way")) extra.way = way;
      if (!has(extra, "did")) extra.did = false;
      if (!has(extra, "flew")) extra.flew = flight.flew;
      if (!has(extra, "at")) extra.at = flight.at;
      if (!has(extra, "value")) extra.value = null;
      if (!has(extra, "left")) extra.left = null;
      if (job.enter && !has(extra, "entered")) extra.entered = false;
      extra.frontStayed = endWatch(watch ? Math.min(watch.sentAt + LATE_MS, limit) : 0);
      extra.ms = Date.now() - started;
      if (way === "front" || lastGaveBack !== null) extra.gaveBack = Boolean(lastGaveBack);
      return failureAnswer(job, failure.reason, failure.detail, extra);
    } finally {
      // A window the user came to is theirs: it isn't minimised again when the helper ends.
      const at = watch?.userIn ? unminimised.findIndex((item) => item.id === context?.window.id) : -1;
      if (at >= 0) unminimised.splice(at, 1);
      stopWatch();
      currentLimit = Infinity;
      if (found?.element) axRelease(found.element);
      closeWindowContext(context);
    }
  }

  // The same question the adapter's status probe asks, answered by the helper
  // itself so a caller can see at once how far the helper gets.
  // ---- SW20-60: the status self-check ----------------------------------------
  // A status job with calls: true runs every line in one helper (the pretend Mac).
  // calls: <n> runs only line n and answers that one line plus "of" (how many lines
  // there are), so a crash in one call cannot take the others along; calls: 0
  // answers only "of". Before a single line the helper writes "trying <name>" to
  // stderr, so a helper that ends without an answer still names the call.
  //
  // Lines whose name starts with "compare: " are alternatives that were measured
  // (the bridge's own typing, the attribute-name forms, typed Refs against AXValue,
  // AXValueCreate, CFRelease on an id object); the other lines are what the
  // helper needs. A compare line never fails the live test.
  //
  // Nothing is touched until a line needs it. Only the test program is touched:
  // pid is its process number (the live test hands over the fixture's child pid),
  // and a window counts only when its AXTitle begins with "SkyWake Mac test "; that
  // is checked with AXTitle on the program's own AXWindows, or, without pid, on
  // the window list's names before any AX call. Otherwise not one AX call is made.
  // Only call names and the test program's own window and texts go into the list.
  function systemCalls(job) {
    const plan = [];
    const add = (name, fn) => { plan.push({ name: String(name), run: fn }); };
    const short = (value) => {
      if (value === undefined) return "undefined";
      if (value === null) return "null";
      if (typeof value === "string") return JSON.stringify(value.length > 48 ? value.slice(0, 48) + "..." : value);
      if (typeof value === "number" || typeof value === "boolean") return String(value);
      if (Array.isArray(value)) return "array(" + value.length + ")";
      if (typeof value === "object") return "object";
      return typeof value;
    };
    // What a value looks like, without handing it on to anything and without
    // releasing it: a raw pointer from the bridge's own typing is only looked at.
    const whatIs = (value) => {
      if (value === undefined) return "undefined";
      if (value === null) return "null";
      const kind = typeof value;
      if (kind !== "object" && kind !== "function") return kind + " " + short(value);
      const bits = [];
      try { if (typeof value.isNil === "function") bits.push(value.isNil() ? "nil" : "not nil"); } catch (_) {}
      try { bits.push("unwrap " + short(ObjC.unwrap(value))); } catch (_) { bits.push("unwrap refused"); }
      if (typeof ObjC.castRefToObject === "function") {
        try {
          const cast = ObjC.castRefToObject(value);
          if (cast && cast !== value) {
            let plain;
            try { plain = ObjC.unwrap(cast); } catch (_) { plain = undefined; }
            bits.push("castRefToObject gives " + short(plain));
          } else bits.push("castRefToObject gives nothing new");
        } catch (_) { bits.push("castRefToObject refused"); }
      }
      return "object (" + bits.join(", ") + ")";
    };

    // ---- the test program, and only it, made only when a line needs it --------
    let targetKnown = false;
    let target = null;
    const testTarget = () => {
      if (targetKnown) return target;
      targetKnown = true;
      try {
        const given = Number(job.pid);
        if (Number.isInteger(given) && given > 0) {
          target = { pid: given, title: "" };
          return target;
        }
        // No pid: only a window whose name (read without AX) begins with the test prefix.
        const raw = rawWindows(false);
        const mine = raw.filter((item) => typeof item.kCGWindowName === "string" && item.kCGWindowName.indexOf("SkyWake Mac test ") === 0);
        let chosen = null;
        if (job.window) {
          const wanted = parseWindowId(job.window);
          chosen = wanted ? (mine.find((item) => Number(item.kCGWindowNumber) === wanted.window && Number(item.kCGWindowOwnerPID) === wanted.pid) || null) : null;
        } else {
          chosen = mine.find((item) => item.kCGWindowName === "SkyWake Mac test target") || mine[0] || null;
        }
        target = chosen ? { pid: Number(chosen.kCGWindowOwnerPID), title: String(chosen.kCGWindowName) } : null;
      } catch (_) { target = null; }
      return target;
    };
    let appMade = false;
    let appElement = null;
    // The probe's app is made with our own "id" signature only. It must NOT call
    // axApp(): setting the messaging timeout with a pointer from the bridge's own
    // typing ended the helper at the very first AX line on a real Mac, and then
    // not one AX line could run.
    const testApp = () => {
      if (appMade) return appElement;
      appMade = true;
      const t = testTarget();
      if (!t) return null;
      try { appElement = axCreateApplication(Number(t.pid)); } catch (_) { appElement = null; }
      return appElement;
    };
    let winMade = false;
    let windowElement = null;
    let windowSay = "no test window";
    const testWindow = () => {
      if (winMade) return windowElement;
      winMade = true;
      const app = testApp();
      if (!app) return null;
      try {
        const windows = axGetArray(app, "AXWindows");
        let match = null;
        let fallback = null;
        for (const w of windows) {
          const title = axString(axGet(w, "AXTitle"));
          if (title.indexOf("SkyWake Mac test ") !== 0) continue;
          if (!fallback) fallback = w;
          if (target && target.title && title === target.title && !match) match = w;
        }
        windowElement = match || fallback;
        windowSay = windowElement ? "found a window whose AXTitle begins with SkyWake Mac test" : "no test window";
        return windowElement;
      } catch (error) {
        windowSay = "finding the test window threw: " + String((error && error.message) || error);
        return null;
      }
    };
    const findElement = (root, wanted) => {
      const queue = [];
      for (const child of axChildren(root)) queue.push(child);
      let visits = 0;
      while (queue.length && visits < 120) {
        const element = queue.shift();
        visits += 1;
        const role = axString(axGet(element, "AXRole"));
        if (role === wanted) return element;
        for (const child of axChildren(element)) queue.push(child);
      }
      return null;
    };
    let fieldMade = false;
    let fieldEl = null;
    const testField = () => {
      if (fieldMade) return fieldEl;
      fieldMade = true;
      const w = testWindow();
      if (w) { try { fieldEl = findElement(w, "AXTextField"); } catch (_) {} }
      return fieldEl;
    };
    let buttonMade = false;
    let buttonEl = null;
    const testButton = () => {
      if (buttonMade) return buttonEl;
      buttonMade = true;
      const w = testWindow();
      if (w) { try { buttonEl = findElement(w, "AXButton"); } catch (_) {} }
      return buttonEl;
    };
    const NO_TEST = { ok: false, say: "no test window" };
    const NO_PROGRAM = { ok: false, say: "no test program (give pid, or a window named SkyWake Mac test ...)" };

    // ---- lines: the helper's own calls -----------------------------------------
    add("IsSecureEventInputEnabled", () => {
      const value = secureInput();
      return { ok: typeof value === "boolean", say: "returned " + short(value) };
    });
    add("CGEventSourceSecondsSinceLastEventType", () => {
      const value = lastEvent(1, 1);
      return { ok: typeof value === "number" && value >= 0, say: "returned " + short(value) + " (seconds)" };
    });
    add("CGEventSourceFlagsState", () => {
      const raw = sourceFlags(1);
      const value = Number(raw);
      return { ok: Number.isFinite(value), say: `returned ${short(raw)}; as a number ${Number.isFinite(value) ? value : "unreadable"}` };
    });
    add("CGWindowListCopyWindowInfo (helper readWindowList)", () => {
      const list = readWindowList(true);
      const t = testTarget();
      const hasTest = t ? list.some((item) => Number(item.kCGWindowOwnerPID) === t.pid) : list.length > 0;
      return { ok: Array.isArray(list) && hasTest, say: `${list.length} windows; the test program's window listed: ${hasTest}` };
    });
    add("CGSessionCopyCurrentDictionary (helper sessionLocked)", () => {
      const dictionary = readSession();
      const locked = sessionLocked();
      const keys = dictionary && typeof dictionary === "object" ? Object.keys(dictionary).join("/") : "";
      return { ok: Boolean(dictionary), say: `${dictionary ? "unwrapped object with " + keys : "nothing"}; sessionLocked() = ${String(locked)}` };
    });
    add("AXUIElementCreateApplication", () => {
      const app = testApp();
      if (!app) return NO_PROGRAM;
      return { ok: !isNilValue(app), say: `made an application element for pid ${testTarget().pid}` };
    });
    add("AXUIElementSetMessagingTimeout", () => {
      const app = testApp();
      if (!app) return NO_PROGRAM;
      const code = axSetMessagingTimeout(app, 0.25);
      return { ok: code === 0, say: `returned ${code}` };
    });
    add("AXUIElementCopyAttributeValue (helper axGet)", () => {
      const el = testApp();
      if (!el) return NO_PROGRAM;
      const role = axString(axGet(el, "AXRole"));
      return { ok: role === "AXApplication", say: `read AXRole ${JSON.stringify(role)} with an "id*" out and an empty Ref()` };
    });
    add("AXUIElementCopyMultipleAttributeValues (helper axGetMany)", () => {
      const el = testApp();
      if (!el) return NO_PROGRAM;
      const values = axGetMany(el, ["AXRole", "AXTitle"]);
      const role = axString(values[0]);
      const title = axString(values[1]);
      return { ok: role === "AXApplication", say: `read ${JSON.stringify([role, title])}` };
    });
    add("AXWindows (helper axGetArray)", () => {
      const el = testApp();
      if (!el) return NO_PROGRAM;
      const windows = axGetArray(el, "AXWindows");
      let listed = false;
      for (const w of windows) {
        const title = axString(axGet(w, "AXTitle"));
        if (title.indexOf("SkyWake Mac test ") === 0) listed = true;
      }
      return { ok: windows.length > 0 && listed, say: `${windows.length} windows; one named SkyWake Mac test ...: ${listed}` };
    });
    add("isEqual (helper axEqual)", () => {
      const el = testApp();
      if (!el) return NO_PROGRAM;
      const first = axGetArray(el, "AXWindows");
      const second = axGetArray(el, "AXWindows");
      if (!first.length || !second.length) return { ok: false, say: "no AXWindows to compare" };
      const same = axEqual(first[0], second[0]);
      let other = "";
      if (first.length > 1) other = "; first and second window equal: " + axEqual(first[0], first[1]);
      return { ok: same, say: `isEqual on two reads of the same window: ${same}${other}` };
    });
    add("test window: found by AXTitle", () => {
      const t = testTarget();
      if (!t) return NO_PROGRAM;
      const w = testWindow();
      if (!w) return { ok: false, say: windowSay };
      const title = axString(axGet(w, "AXTitle"));
      return { ok: title.indexOf("SkyWake Mac test ") === 0, say: `AXTitle ${JSON.stringify(title)}; test program pid ${t.pid}` };
    });
    add("test window: AXTitle", () => {
      const w = testWindow();
      if (!w) return { ok: false, say: windowSay };
      const title = axString(axGet(w, "AXTitle"));
      return { ok: title.indexOf("SkyWake Mac test ") === 0, say: `read ${JSON.stringify(title)}` };
    });
    add("test window: AXRole", () => {
      const w = testWindow();
      if (!w) return { ok: false, say: windowSay };
      const role = axString(axGet(w, "AXRole"));
      return { ok: Boolean(role), say: `read ${JSON.stringify(role)}` };
    });
    add("test window: AXChildren", () => {
      const w = testWindow();
      if (!w) return { ok: false, say: windowSay };
      const children = axChildren(w);
      const roles = children.map((child) => axString(axGet(child, "AXRole")));
      return { ok: children.length > 0, say: `${children.length} children: ${roles.join(", ")}` };
    });
    add("test window: AXPosition + AXSize (helper axPoint, axSize)", () => {
      const w = testWindow();
      if (!w) return { ok: false, say: windowSay };
      const position = axPoint(axGet(w, "AXPosition"));
      const size = axSize(axGet(w, "AXSize"));
      const ok = Boolean(position && size) && Number.isFinite(position.x) && Number.isFinite(position.y)
        && Number.isFinite(size.width) && Number.isFinite(size.height) && size.width > 0 && size.height > 0;
      return { ok, say: `position ${position ? position.x + "," + position.y : "unread"}; size ${size ? size.width + "x" + size.height : "unread"}${ok ? "" : " (AXValueGetValue and the description fallback both gave nothing)"}` };
    });
    add("test window: selected range (helper axSelectedRange)", () => {
      const field = testField();
      if (!field) return { ok: false, say: windowSay === "no test window" ? "no test window" : "no AXTextField in the test window" };
      const range = axSelectedRange(field);
      const ok = Boolean(range) && Number.isFinite(range.location) && Number.isFinite(range.length);
      return { ok, say: `selected range ${range ? range.location + "," + range.length : "unread"}` };
    });
    add("compare: AXValueCreate + AXValueGetValue (CFRange)", () => {
      if (!testApp()) return NO_PROGRAM;
      let how = "";
      let range = null;
      try {
        range = Ref("CFRange");
        try { range[0] = { location: 2, length: 3 }; how = "Ref fill: object"; }
        catch (_) {
          try { range[0].location = 2; range[0].length = 3; how = "Ref fill: fields"; } catch (_) {}
        }
      } catch (_) { range = null; }
      if (!range) {
        return { ok: false, say: 'Ref("CFRange") could not be made; axSelectRange would fail, reading range uses the description' };
      }
      let value = null;
      try { value = axValueCreate(4, range); } catch (error) { return { ok: false, say: `AXValueCreate threw: ${String((error && error.message) || error)} (${how || "Ref fill failed"})` }; }
      if (!value) return { ok: false, say: `AXValueCreate gave ${whatIs(value)} (${how || "Ref fill failed"})` };
      const description = axValueDescription(value);
      let read = false;
      let got = null;
      try {
        const back = Ref("CFRange");
        read = Boolean(axValueGetValue(value, 4, back));
        got = back[0] ? { location: Number(back[0].location), length: Number(back[0].length) } : null;
      } catch (_) {}
      releaseBridged(value);
      const byValue = read && got && got.location === 2 && got.length === 3;
      const byDescription = /location:\s*2\s+length:\s*3/.test(description);
      const ok = byValue || byDescription;
      return { ok, say: `created a value (${how || "no fill"}); AXValueGetValue read ${read}${got ? " (" + got.location + "," + got.length + ")" : ""}; description ${JSON.stringify(description)}; by value: ${byValue}, by description: ${byDescription}` };
    });
    add("test window: field value (AXValue)", () => {
      const field = testField();
      if (!field) return { ok: false, say: windowSay === "no test window" ? "no test window" : "no AXTextField in the test window" };
      const value = axFieldText(field);
      return { ok: typeof value === "string", say: `AXValue read ${JSON.stringify(String(value ?? "").slice(0, 48))}` };
    });
    add("test window: setting a value (AXValue)", () => {
      const field = testField();
      if (!field) return { ok: false, say: windowSay === "no test window" ? "no test window" : "no AXTextField in the test window" };
      const before = axFieldText(field);
      const probeText = "skywake probe";
      const set = axSetString(field, "AXValue", probeText);
      const read = axFieldText(field);
      try { axSetString(field, "AXValue", before ?? ""); } catch (_) {}
      const restored = axFieldText(field);
      return { ok: Boolean(set) && read === probeText, say: `set AXValue returned ${Boolean(set)}; read back ${JSON.stringify(String(read ?? ""))}; test text back: ${restored === (before ?? "")}` };
    });
    add("test window: button actions (helper axActions, axPerform)", () => {
      const button = testButton();
      if (!button) return { ok: false, say: windowSay === "no test window" ? "no test window" : "no AXButton in the test window" };
      const actions = axActions(button);
      const pressed = actions.includes("AXPress") ? axPerform(button, "AXPress") : false;
      return { ok: actions.length > 0 && actions.includes("AXPress") && pressed, say: `actions ${JSON.stringify(actions)}; AXPress returned ${pressed}` };
    });
    add("test window: a look through scanControls (field Ask anything, secret field, button Send, no [object ...])", () => {
      const t = testTarget();
      if (!t) return NO_PROGRAM;
      const w = testWindow();
      if (!w) return { ok: false, say: windowSay };
      try {
        const meta = listWindows().find((item) => item.pid === t.pid && item.title.indexOf("SkyWake Mac test ") === 0);
        if (!meta) return { ok: false, say: "the test window is not in the window list" };
        const scanned = scanControls(w, meta, 20, Date.now() + 3000);
        const controls = scanned.controls;
        const field = controls.find((c) => c.role === "field" && c.name === "Ask anything" && c.secret === false);
        const secret = controls.find((c) => c.secret === true);
        const button = controls.find((c) => c.role === "button" && c.name === "Send");
        const bad = controls.filter((c) => /\[object/.test(`${c.name} ${c.hint} ${c.key}`));
        const ok = Boolean(field && secret && button) && bad.length === 0;
        return { ok, say: `controls: ${controls.map((c) => `${c.role}:${JSON.stringify(c.name)}`).join(", ")}; field Ask anything: ${Boolean(field)}; secret: ${Boolean(secret)}; button Send: ${Boolean(button)}; names with [object: ${bad.length}` };
      } catch (error) {
        return { ok: false, say: "threw: " + String((error && error.message) || error) };
      }
    });
    add("pointer: panel, arrow, dots, ring, one move above the test window, close", () => {
      const t = testTarget();
      if (!t) return NO_PROGRAM;
      const w = testWindow();
      if (!w) return { ok: false, say: windowSay };
      const meta = listWindows().find((item) => item.pid === t.pid && item.title.indexOf("SkyWake Mac test ") === 0);
      if (!meta) return { ok: false, say: "the test window is not in the window list" };
      const pointer = {
        arrow: { points: [[0, 0], [23.4, 8], [11.8, 11.8], [8, 23.4]], tip: [0, 0] },
        fill: "#15803D", edge: "#FFFFFF", edgeWidth: 1.5, label: "SkyWake probe",
        path: [[0, 0, 0], [1, 0, 0]], msMin: 0, msMax: 0, msPerPx: 0,
        tail: { dots: 4, spacingMs: 50, width: 12 },
        press: { ms: 110, scale: 0.86 }, ripple: { ms: 420, radius: 40 },
        rest: { ms: 400 }, fade: { ms: 300 },
      };
      try {
        const state = ensurePointer(pointer, meta);
        const made = Boolean(state && state.panel && state.arrowLayer && state.tailLayers.length === 4 && state.ripple);
        movePointerTo({ x: meta.place[0] + meta.place[2] / 2, y: meta.place[1] + 20 }, meta);
        const moved = Boolean(pointerState && pointerState.panel.isVisible);
        closePointer(false);
        const closed = !pointerState;
        return { ok: made && moved && closed, say: `panel ${Boolean(state.panel)}, arrow ${Boolean(state.arrowLayer)}, dots ${state.tailLayers.length}, ring ${Boolean(state.ripple)}; visible after one move: ${moved}; closed: ${closed}` };
      } catch (error) {
        try { closePointer(false); } catch (_) {}
        return { ok: false, say: "threw: " + String((error && error.message) || error) };
      }
    });
    add("CGEventCreateKeyboardEvent", () => {
      const event = createKeyboard(nilID(), 0, true);
      const ok = Boolean(event) && !isNilValue(event);
      releaseBridged(event);
      return { ok, say: ok ? "made a key-down event for key code 0 with $() as its source" : "gave " + whatIs(event) };
    });
    add("CGEventSetFlags", () => {
      const event = createKeyboard(nilID(), 0, true);
      if (!event || isNilValue(event)) return { ok: false, say: "CGEventCreateKeyboardEvent gave " + whatIs(event) };
      try {
        setEventFlags(event, 1 << 20);
        return { ok: true, say: "set Cmd flags on a key event" };
      } catch (error) {
        return { ok: false, say: "threw: " + String((error && error.message) || error) };
      } finally { releaseBridged(event); }
    });
    add("CGEventKeyboardSetUnicodeString (NSData UTF-16)", () => {
      const event = createKeyboard(nilID(), 0, true);
      if (!event || isNilValue(event)) return { ok: false, say: "CGEventCreateKeyboardEvent gave " + whatIs(event) };
      try {
        const text = "A\u00e9";
        let encoding = 0x94000100; // NSUTF16LittleEndianStringEncoding
        try { if (typeof $.NSUTF16LittleEndianStringEncoding === "number") encoding = $.NSUTF16LittleEndianStringEncoding; } catch (_) {}
        const data = $.NSString.stringWithString(text).dataUsingEncoding(encoding);
        if (!data) return { ok: false, say: "NSString.dataUsingEncoding gave nothing" };
        setUnicode(event, text.length, data.bytes);
        return { ok: true, say: `wrote ${JSON.stringify(text)} as ${text.length} UTF-16 units from an NSData` };
      } catch (error) {
        return { ok: false, say: "threw: " + String((error && error.message) || error) };
      } finally { releaseBridged(event); }
    });
    add("CGEventPostToPid (unused pid)", () => {
      const event = createKeyboard(nilID(), 0, true);
      if (!event || isNilValue(event)) return { ok: false, say: "CGEventCreateKeyboardEvent gave " + whatIs(event) };
      try {
        postToPid(999999, event); // no such program: the event goes nowhere
        return { ok: true, say: "posted to pid 999999 (no such program)" };
      } catch (error) {
        return { ok: false, say: "threw: " + String((error && error.message) || error) };
      } finally { releaseBridged(event); }
    });
    add("keyboard layout: key code 0 and 12 (helper layoutCharacter)", () => {
      const zero = layoutCharacter(0, 0);
      const twelve = layoutCharacter(12, 0);
      const ok = typeof zero === "string" && zero.length > 0 && typeof twelve === "string" && twelve.length > 0;
      return { ok, say: `key code 0 -> ${JSON.stringify(zero)}; key code 12 -> ${JSON.stringify(twelve)} (NSEvent.charactersByApplyingModifiers)` };
    });
    add("AXValueCreate with a range (NSData bytes, 2,3 comes back)", () => {
      if (!testApp()) return NO_PROGRAM;
      try {
        const value = axRangeValue(2, 3);
        if (!value) return { ok: false, say: "axRangeValue gave " + whatIs(value) };
        const description = axValueDescription(value);
        const range = axRange(value);
        const ok = Boolean(range) && range.location === 2 && range.length === 3;
        return { ok, say: `range ${range ? range.location + "," + range.length : "unread"}; description ${JSON.stringify(description)}` };
      } catch (error) {
        return { ok: false, say: "threw: " + String((error && error.message) || error) };
      }
    });
    add("picture size: a PNG the helper writes into the temporary folder and removes again", () => {
      // A 4x3 PNG (73 bytes) as base64: the helper writes it, asks pictureDimensions
      // for its size, and removes it again.
      const png = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAEElEQVR4nGMQbbCFIwacHAC+OwnZnoSWhAAAAABJRU5ErkJggg==";
      let path = "";
      try {
        const folder = String(ObjC.unwrap($.NSTemporaryDirectory()) || "/tmp/");
        path = (folder.endsWith("/") ? folder : folder + "/") + "skywake-probe-" + Date.now() + ".png";
        const data = $.NSData.alloc.initWithBase64EncodedStringOptions(png, 0);
        if (!data) return { ok: false, say: "NSData.initWithBase64EncodedStringOptions gave nothing" };
        const wrote = Boolean(data.writeToFileAtomically(path, true));
        const exists = FILE_MANAGER.fileExistsAtPath(path);
        const size = wrote ? pictureDimensions(path) : null;
        FILE_MANAGER.removeItemAtPathError(path, null);
        const removed = !FILE_MANAGER.fileExistsAtPath(path);
        const ok = wrote && exists && Boolean(size) && size.width === 4 && size.height === 3 && removed;
        return { ok, say: `wrote: ${wrote}; exists: ${exists}; size: ${size ? size.width + "x" + size.height : "unread"}; removed: ${removed}` };
      } catch (error) {
        try { if (path) FILE_MANAGER.removeItemAtPathError(path, null); } catch (_) {}
        return { ok: false, say: "threw: " + String((error && error.message) || error) };
      }
    });
    add("CGPreflightScreenCaptureAccess says yes or no", () => {
      try {
        // SW20-66: the helper's own bound call. This is a needed line now, not a
        // compare: takePicture asks it before it runs screencapture.
        const yes = preflightScreenCapture();
        const text = yes === true || yes === 1 ? "yes (Screen Recording allowed)"
          : yes === false || yes === 0 ? "no (Screen Recording not allowed)" : "returned " + short(yes);
        return { ok: true, say: text };
      } catch (error) {
        return { ok: false, say: "threw: " + String((error && error.message) || error) };
      }
    });
    add("frontmostPid (helper)", () => {
      const value = frontmostPid();
      return { ok: typeof value === "number" && value > 0, say: `frontmostPid() = ${short(value)} (NSWorkspace)` };
    });
    add("$.malloc bytes + poll", () => {
      const memory = memoryFunctions();
      if (!memory) return { ok: false, say: "stdlib's malloc/free could not be bound" };
      const fds = memory.malloc(8);
      if (!fds) return { ok: false, say: "malloc gave " + whatIs(fds) };
      let wrote = false;
      let ready = null;
      let pollError = "";
      try {
        for (let i = 0; i < 8; i += 1) fds[i] = 0;
        fds[4] = 1;
        wrote = Number(fds[0]) === 0 && Number(fds[4]) === 1 && Number(fds[7]) === 0;
        try { ready = bind("poll", "int", ["void *", "unsigned int", "int"])(fds, 1, 0); }
        catch (error) { pollError = String((error && error.message) || error); }
      } finally { try { memory.free(fds); } catch (_) {} }
      // poll is an optimisation only: without it the helper reads stdin in a blocking way.
      const ok = wrote && (typeof ready === "number" || Boolean(pollError));
      const pollSay = typeof ready === "number" ? "poll returned " + short(ready)
        : "poll not available (" + pollError + "); the helper falls back to a blocking read";
      return { ok, say: `bytes written and read back: ${wrote}; ${pollSay}` };
    });
    add("rawWindows + readSession 200 times in a row", () => {
      let windows = 0;
      let sessions = 0;
      for (let i = 0; i < 200; i += 1) {
        const list = rawWindows(true);
        if (!Array.isArray(list)) return { ok: false, say: "rawWindows gave " + short(list) + " at " + i };
        windows += list.length;
        const dictionary = readSession();
        if (!dictionary) return { ok: false, say: "readSession gave nothing at " + i };
        sessions += 1;
      }
      return { ok: true, say: `200 lists (${windows} windows in all) and ${sessions} sessions read; each object let go through .release once` };
    });

    // ---- lines: alternatives that were measured (never fail the live test) -----
    add("compare: functions the bridge exposed before binding", () => ({
      ok: true,
      say: NATIVE_NAMES.length ? NATIVE_NAMES.join(", ") : "none (every one was bound with our signature)",
    }));
    add("compare: CGWindowListCopyWindowInfo through the bridge's own typing", () => {
      if (!NATIVE.has("CGWindowListCopyWindowInfo")) return { ok: true, say: "not on $ before binding" };
      try {
        const value = NATIVE.get("CGWindowListCopyWindowInfo")(1, 0);
        return { ok: true, say: `${whatIs(value)}; a raw pointer is not handed on, so only its look is measured` };
      } catch (error) {
        return { ok: true, say: "threw: " + String((error && error.message) || error) };
      }
    });
    add("compare: CGSessionCopyCurrentDictionary through the bridge's own typing", () => {
      if (!NATIVE.has("CGSessionCopyCurrentDictionary")) return { ok: true, say: "not on $ before binding" };
      try {
        const value = NATIVE.get("CGSessionCopyCurrentDictionary")();
        return { ok: true, say: `${whatIs(value)}; a raw pointer is not handed on, so only its look is measured` };
      } catch (error) {
        return { ok: true, say: "threw: " + String((error && error.message) || error) };
      }
    });
    add("compare: AXUIElementCreateApplication through the bridge's own typing", () => {
      const t = testTarget();
      if (!t) return NO_PROGRAM;
      if (!NATIVE.has("AXUIElementCreateApplication")) return { ok: true, say: "not on $ before binding" };
      try {
        const value = NATIVE.get("AXUIElementCreateApplication")(Number(t.pid));
        return { ok: true, say: `${whatIs(value)}; a raw pointer is not handed on, so only its look is measured` };
      } catch (error) {
        return { ok: true, say: "threw: " + String((error && error.message) || error) };
      }
    });
    // The attribute's name: CFString, NSString, or a plain string. Our axGet uses
    // the plain string; a wrong form here would say which one works.
    const nameForms = [
      { label: "CFString", make: () => { try { if (typeof $.CFStringCreateWithCString === "function") return $.CFStringCreateWithCString($.kCFAllocatorDefault, "AXRole", $.kCFStringEncodingUTF8); } catch (_) {} return null; } },
      { label: "NSString", make: () => $.NSString.stringWithString("AXRole") },
      { label: "a plain string", make: () => "AXRole" },
    ];
    for (const form of nameForms) {
      add("compare: AX attribute name as " + form.label, () => {
        const el = testApp();
        if (!el) return NO_TEST;
        let attr = null;
        try { attr = form.make(); } catch (_) { attr = null; }
        if (attr === null || attr === undefined) return { ok: false, say: "the " + form.label + " form could not be made" };
        try {
          const out = Ref();
          const code = axCopyAttribute(el, attr, out);
          const got = out[0];
          const role = got ? axString(got) : "";
          return { ok: code === 0 && role === "AXApplication", say: `code ${code}; out[0] is ${whatIs(got)}; read ${JSON.stringify(role)}` };
        } catch (error) {
          return { ok: false, say: "threw: " + String((error && error.message) || error) };
        }
      });
    }
    add('compare: AXValueGetValue with Ref("CGPoint")', () => {
      const w = testWindow();
      if (!w) return { ok: false, say: windowSay };
      const value = axGet(w, "AXPosition");
      if (!value) return { ok: false, say: "axGet AXPosition gave nothing" };
      const description = axValueDescription(value);
      let read = false, got = null, why = "";
      try {
        const ref = Ref("CGPoint");
        read = Boolean(axValueGetValue(value, 1, ref));
        got = ref[0] ?? null;
      } catch (error) { why = "; threw: " + String((error && error.message) || error); }
      return { ok: read, say: `read ${read}; got ${got ? Number(got.x) + "," + Number(got.y) : "unread"}${why}; description ${JSON.stringify(description)}` };
    });
    add('compare: AXValueGetValue with Ref("CGSize")', () => {
      const w = testWindow();
      if (!w) return { ok: false, say: windowSay };
      const value = axGet(w, "AXSize");
      if (!value) return { ok: false, say: "axGet AXSize gave nothing" };
      const description = axValueDescription(value);
      let read = false, got = null, why = "";
      try {
        const ref = Ref("CGSize");
        read = Boolean(axValueGetValue(value, 2, ref));
        got = ref[0] ?? null;
      } catch (error) { why = "; threw: " + String((error && error.message) || error); }
      return { ok: read, say: `read ${read}; got ${got ? Number(got.width) + "x" + Number(got.height) : "unread"}${why}; description ${JSON.stringify(description)}` };
    });
    add('compare: AXValueGetValue with Ref("CFRange")', () => {
      const field = testField();
      if (!field) return { ok: false, say: windowSay === "no test window" ? "no test window" : "no AXTextField in the test window" };
      const value = axGet(field, "AXSelectedTextRange");
      if (!value) return { ok: false, say: "axGet AXSelectedTextRange gave nothing" };
      const description = axValueDescription(value);
      let read = false, got = null, why = "";
      try {
        const ref = Ref("CFRange");
        read = Boolean(axValueGetValue(value, 4, ref));
        got = ref[0] ?? null;
      } catch (error) { why = "; threw: " + String((error && error.message) || error); }
      return { ok: read, say: `read ${read}; got ${got ? Number(got.location) + "," + Number(got.length) : "unread"}${why}; description ${JSON.stringify(description)}` };
    });
    add("compare: AXValue description", () => {
      const w = testWindow();
      if (!w) return { ok: false, say: windowSay };
      const position = axGet(w, "AXPosition");
      const size = axGet(w, "AXSize");
      return { ok: Boolean(position && size), say: `position ${JSON.stringify(axValueDescription(position))}; size ${JSON.stringify(axValueDescription(size))}` };
    });
    add("compare: CFRelease on an id object", () => {
      const t = testTarget();
      if (!t) return NO_PROGRAM;
      const app = axCreateApplication(Number(t.pid));
      if (!app) return { ok: false, say: "AXUIElementCreateApplication gave " + whatIs(app) };
      const answer = cfRelease(app);
      return { ok: true, say: `CFRelease returned ${short(answer)}; the helper never does this on an object` };
    });
    // ---- run: all lines, or only line n ----------------------------------------
    const total = plan.length;
    let chosen;
    if (job.calls === true) {
      chosen = plan;
    } else {
      const n = Number(job.calls);
      chosen = Number.isInteger(n) && n >= 1 && n <= total ? [plan[n - 1]] : [];
    }
    const calls = [];
    for (const entry of chosen) {
      if (job.calls !== true) note("trying " + entry.name + "\n");
      try {
        const r = entry.run() || {};
        calls.push({ name: entry.name, ok: Boolean(r.ok), say: String(r.say ?? "") });
      } catch (error) {
        calls.push({ name: entry.name, ok: false, say: "threw: " + String((error && error.message) || error) });
      }
    }
    return { calls, of: total };
  }

  function nativeStatus() {
    let trusted = false;
    try { trusted = Boolean($.AXIsProcessTrusted()); } catch (_) {}
    let dictionary = null;
    try { dictionary = readSession(); } catch (_) {}
    const noSession = !dictionary;
    const locked = !noSession && (dictionary.CGSSessionScreenIsLocked === true || dictionary.CGSSessionScreenIsLocked === 1);
    return statusDecision({ trusted, locked, noSession });
  }

  function runJob(job) {
    if (!job || typeof job !== "object" || job.v !== 2 || !Object.prototype.hasOwnProperty.call(job, "id")) {
      throw new SkyWakeError("failed", "The helper did not understand that job.");
    }
    currentStop = job.stop || null;
    if (job.mode === "windows") return successAnswer(job, "", { windows: listWindows().map(publicWindow) });
    if (job.mode === "status") {
      if (job.calls === true || (typeof job.calls === "number" && Number.isFinite(job.calls))) {
        const probe = systemCalls(job);
        return successAnswer(job, "", { ...nativeStatus(), calls: probe.calls, of: probe.of });
      }
      return successAnswer(job, "", nativeStatus());
    }
    if (sessionLocked()) throw new SkyWakeError("screen_locked", "The Mac is locked or has no active session.");
    if (stopRequested()) throw new SkyWakeError("stopped", "Stopped by the user.");
    if (job.mode === "look") return lookJob(job);
    if (job.mode === "step") return stepJob(job);
    if (job.mode === "open") {
      try {
        return successAnswer(job, "", openJob(job));
      } finally {
        if (watch) giveBack();
        stopWatch();
      }
    }
    throw new SkyWakeError("failed", "That job mode is not supported.");
  }

  function main() {
    note("SkyWake macOS helper started.\n");
    while (true) {
      let next = null;
      try {
        next = readJob();
      } catch (error) {
        // Reading standard input failed: say why on stderr and end cleanly. There
        // is no job to answer, but the caller sees the exit code and these words.
        note(`stdin: ${error?.message || error}\n`);
        break;
      }
      if (next?.eof) break;
      if (next?.line) {
        let job = null;
        try {
          job = JSON.parse(next.line);
          if (job?.mode === "step" && job.do === "type") job.letters = 0;
          writeAnswer(runJob(job), job);
        } catch (error) {
          const failure = error instanceof SkyWakeError ? error : new SkyWakeError("failed", String(error?.message || error));
          const extra = { ...failure.extra };
          if (pointerState?.at) { extra.flew = true; extra.at = [Math.round(pointerState.at.x), Math.round(pointerState.at.y)]; }
          if (lastGaveBack !== null) extra.gaveBack = lastGaveBack;
          writeAnswer(failureAnswer(job, failure.reason, failure.detail, extra), job);
          note(`${failure.reason}: ${failure.detail}\n`);
        } finally {
          currentStop = null;
          lastGaveBack = null;
        }
      } else {
        pointerRestTick();
        pump(0.05);
      }
    }
    restoreUnminimised();
    closePointer(true);
  }

  main();
})();
}

if (typeof module !== "undefined") {
  module.exports = {
    AX_ROLES, TEXT_ROLES, CLICK_ROLES, KEY_CODES, MODIFIER_FLAGS,
    parseWindowId, makeWindowId, windowMatches, selectWindow, roleFor, isSecret,
    controlId, controlPathId, nearPlace, sameControl, controlPriority,
    controlPlace, keyPlan, textLetters, lettersThatFit, pointInWindow, controlCenter,
    flightDuration, entryPoint, pointerFrame, pointerTail, userActive,
    statusDecision, normalizeText, exactText, textChanged, typeDid, tickValue, shownValue, hintText, hintFor,
    failureAnswer, successAnswer, asciiJson, allowedWays, canOwnKeys,
    chooseControls,
  };
}
