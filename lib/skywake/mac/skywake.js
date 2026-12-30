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
  "AXLayoutArea", "AXLayoutItem", "AXUnknown",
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

function unicodeChunks(text, limit = 20) {
  const chunks = [];
  let current = "";
  let units = 0;
  for (const character of String(text ?? "")) {
    const size = character.length;
    if (units + size > limit && current) {
      chunks.push(current);
      current = "";
      units = 0;
    }
    current += character;
    units += size;
  }
  if (current) chunks.push(current);
  return chunks;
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

function tickValue(value) {
  return value === 2 || value === "mixed" ? "mixed" : value === 1 || value === "on" ? "on" : "off";
}

function shownValue(hint, value) {
  return hint && value === hint ? "" : value;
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
  ObjC.import("Foundation");
  ObjC.import("AppKit");
  ObjC.import("ApplicationServices");
  ObjC.import("CoreGraphics");
  ObjC.import("stdlib");
  ObjC.import("QuartzCore");
  ObjC.import("ImageIO");

  const STDIN = $.NSFileHandle.fileHandleWithStandardInput;
  const STDOUT = $.NSFileHandle.fileHandleWithStandardOutput;
  const STDERR = $.NSFileHandle.fileHandleWithStandardError;
  const FILE_MANAGER = $.NSFileManager.defaultManager;
  const WORKSPACE = $.NSWorkspace.sharedWorkspace;
  const STARTED = Date.now();
  let inputBuffer = "";
  let currentStop = null;
  let pointerState = null;
  let originalFrontPid = null;
  const unminimised = [];
  let lastAxCode = 0;

  function bind(name, result, args) {
    try {
      return ObjC.bindFunction(name, [result, args]);
    } catch (_) {
      return function () {
        throw new SkyWakeError("not_allowed", `macOS does not provide ${name}.`);
      };
    }
  }

  const pollFunction = bind("poll", "int", ["void *", "unsigned int", "int"]);
  const cgSession = bind("CGSessionCopyCurrentDictionary", "id", []);
  const cgWindowList = bind("CGWindowListCopyWindowInfo", "id", ["unsigned int", "unsigned int"]);
  const secureInput = bind("IsSecureEventInputEnabled", "bool", []);
  const lastEvent = bind("CGEventSourceSecondsSinceLastEventType", "double", ["int", "unsigned int"]);
  const createKeyboard = bind("CGEventCreateKeyboardEvent", "void *", ["void *", "unsigned short", "bool"]);
  const setEventFlags = bind("CGEventSetFlags", "void", ["void *", "unsigned long"]);
  const setUnicode = bind("CGEventKeyboardSetUnicodeString", "void", ["void *", "unsigned long", "void *"]);
  const postToPid = bind("CGEventPostToPid", "void", ["int", "void *"]);
  const postGlobal = bind("CGEventPost", "void", ["int", "void *"]);
  const cfRelease = bind("CFRelease", "void", ["void *"]);
  const cfRetain = bind("CFRetain", "void *", ["void *"]);
  const cfEqual = bind("CFEqual", "bool", ["void *", "void *"]);
  const cfArrayCount = bind("CFArrayGetCount", "long", ["void *"]);
  const cfArrayValue = bind("CFArrayGetValueAtIndex", "void *", ["void *", "long"]);
  const axCreateApplication = bind("AXUIElementCreateApplication", "void *", ["int"]);
  const axGetPid = bind("AXUIElementGetPid", "int", ["void *", "void *"]);
  const axCopyAttribute = bind("AXUIElementCopyAttributeValue", "int", ["void *", "void *", "void *"]);
  const axCopyMultiple = bind("AXUIElementCopyMultipleAttributeValues", "int", ["void *", "void *", "unsigned int", "void *"]);
  const axSetAttribute = bind("AXUIElementSetAttributeValue", "int", ["void *", "void *", "void *"]);
  const axPerformAction = bind("AXUIElementPerformAction", "int", ["void *", "void *"]);
  const axCopyActionNames = bind("AXUIElementCopyActionNames", "int", ["void *", "void *"]);
  const axSetMessagingTimeout = bind("AXUIElementSetMessagingTimeout", "int", ["void *", "float"]);
  const axValueGetValue = bind("AXValueGetValue", "bool", ["void *", "unsigned int", "void *"]);
  const axValueCreate = bind("AXValueCreate", "void *", ["unsigned int", "void *"]);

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

  function writeAnswer(value) {
    const data = $.NSString.stringWithString(asciiJson(value) + "\n").dataUsingEncoding($.NSUTF8StringEncoding);
    STDOUT.writeData(data);
  }

  function pump(seconds) {
    const until = $.NSDate.dateWithTimeIntervalSinceNow(Math.max(0, seconds));
    $.NSRunLoop.currentRunLoop.runUntilDate(until);
  }

  function stdinReady() {
    const fds = $.malloc(8);
    try {
      for (let index = 0; index < 8; index += 1) fds[index] = 0;
      fds[0] = 0; fds[1] = 0; fds[2] = 0; fds[3] = 0;
      fds[4] = 1; fds[5] = 0; fds[6] = 0; fds[7] = 0;
      return pollFunction(fds, 1, 0) > 0;
    } finally {
      $.free(fds);
    }
  }

  function readJob() {
    while (inputBuffer.indexOf("\n") < 0) {
      if (!stdinReady()) return null;
      const data = STDIN.availableData;
      if (!data || data.length === 0) {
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
      const ref = cgSession();
      if (!ref) return true;
      const dictionary = plainCF(ref);
      cfRelease(ref);
      return !dictionary || dictionary.CGSSessionScreenIsLocked === true || dictionary.CGSSessionScreenIsLocked === 1;
    } catch (_) {
      return true;
    }
  }

  function stopRequested() {
    return Boolean(currentStop && FILE_MANAGER.fileExistsAtPath(currentStop));
  }

  function frontmostPid() {
    try {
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

  function restoreFront(pid) {
    if (!pid || pid === frontmostPid()) return true;
    try {
      const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(pid));
      if (!app) return false;
      app.activateWithOptions(0);
      for (let round = 0; round < 3; round += 1) {
        pump(0.05);
        if (frontmostPid() === Number(pid)) return true;
      }
    } catch (_) {}
    return false;
  }

  function mainScreenHeight() {
    const screens = $.NSScreen.screens;
    return screens && screens.count ? Number(screens[0].frame.size.height) : 0;
  }

  function screenScaleAt(point) {
    try {
      const screens = $.NSScreen.screens;
      const appkitY = mainScreenHeight() - point.y;
      for (let index = 0; index < screens.count; index += 1) {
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

  function plainCF(ref) {
    if (!ref) return null;
    try {
      const object = typeof ObjC.castRefToObject === "function" ? ObjC.castRefToObject(ref) : ref;
      return ObjC.deepUnwrap(object);
    } catch (_) {
      try { return ObjC.deepUnwrap(ref); } catch (_) { return null; }
    }
  }

  function rawWindows() {
    const ref = cgWindowList(0, 0);
    if (!ref) return [];
    try { return plainCF(ref) || []; } finally { cfRelease(ref); }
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
    const seenFront = new Set();
    return rawWindows().filter((item) =>
      item && Number(item.kCGWindowLayer) === 0 && Number(item.kCGWindowNumber) > 0 &&
      Number(item.kCGWindowOwnerPID) > 0).map((item) => {
      const bounds = item.kCGWindowBounds || {};
      const x = Number(bounds.X), y = Number(bounds.Y);
      const width = Number(bounds.Width), height = Number(bounds.Height);
      const scale = screenScaleAt({ x: x + width / 2, y: y + height / 2 });
      const pid = Number(item.kCGWindowOwnerPID);
      const number = Number(item.kCGWindowNumber);
      const onscreen = item.kCGWindowIsOnscreen !== false && item.kCGWindowIsOnscreen !== 0;
      const metadata = axWindowMetadata(pid, number, [x, y, width, height], String(item.kCGWindowName || ""));
      const inFront = onscreen && pid === frontPid && !seenFront.has(pid);
      if (inFront) seenFront.add(pid);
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

  function findWindow(id) {
    const parsed = parseWindowId(id);
    if (!parsed) return null;
    return listWindows().find((item) => item.number === parsed.window && item.pid === parsed.pid) || null;
  }

  function windowStillThere(window) {
    return windowMatches(window, findWindow(window?.id));
  }

  function axString(value) {
    if (!value || value === $.kCFNull) return "";
    try {
      const unwrapped = ObjC.unwrap(value);
      return typeof unwrapped === "string" ? unwrapped : String(unwrapped ?? "");
    } catch (_) {
      return "";
    }
  }

  function axBoolean(value) {
    if (!value || value === $.kCFNull) return null;
    try {
      const plain = ObjC.unwrap(value);
      if (typeof plain === "boolean") return plain;
      if (typeof plain === "number") return plain !== 0;
      return null;
    } catch (_) {
      return null;
    }
  }

  function axNumber(value) {
    if (!value || value === $.kCFNull) return null;
    try {
      const plain = ObjC.unwrap(value);
      const number = Number(plain);
      return Number.isFinite(number) ? number : null;
    } catch (_) {
      return null;
    }
  }

  function axPoint(value) {
    if (!value) return null;
    try {
      const ref = Ref("CGPoint");
      ref[0] = $.CGPointMake(0, 0);
      if (!axValueGetValue(value, 1, ref)) return null;
      return { x: Number(ref[0].x), y: Number(ref[0].y) };
    } catch (_) {
      return null;
    }
  }

  function axSize(value) {
    if (!value) return null;
    try {
      const ref = Ref("CGSize");
      ref[0] = $.CGSizeMake(0, 0);
      if (!axValueGetValue(value, 2, ref)) return null;
      return { width: Number(ref[0].width), height: Number(ref[0].height) };
    } catch (_) {
      return null;
    }
  }

  function axRelease(ref) {
    if (ref) cfRelease(ref);
  }

  function axReleaseAll(refs) {
    for (const ref of refs || []) axRelease(ref);
  }

  function axGet(element, name) {
    if (!element) return null;
    const out = Ref();
    const key = $.NSString.stringWithString(name);
    const code = axCopyAttribute(element, key, out);
    lastAxCode = code;
    return code === 0 && out[0] && out[0] !== $.kCFNull ? out[0] : null;
  }

  function assertResponding(app) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const role = axGet(app, "AXRole");
      axRelease(role);
      if (lastAxCode !== -25204) return;
    }
    throw new SkyWakeError("failed", "This program doesn't respond. Close it and open it again.");
  }

  function axArrayElements(ref) {
    if (!ref) return [];
    const result = [];
    const count = Math.max(0, Number(cfArrayCount(ref)));
    for (let index = 0; index < count; index += 1) {
      const value = cfArrayValue(ref, index);
      if (value && value !== $.kCFNull) result.push(cfRetain(value));
    }
    return result;
  }

  function axGetArray(element, name) {
    const ref = axGet(element, name);
    if (!ref) return [];
    const values = axArrayElements(ref);
    axRelease(ref);
    return values;
  }

  function axGetMany(element, names) {
    if (!element) return names.map(() => null);
    const keys = $.NSMutableArray.array;
    for (const name of names) keys.addObject($.NSString.stringWithString(name));
    const out = Ref();
    const code = axCopyMultiple(element, keys, 0, out);
    if (code !== 0 || !out[0]) return names.map(() => null);
    const values = axArrayElements(out[0]);
    axRelease(out[0]);
    while (values.length < names.length) values.push(null);
    return values;
  }

  function axSet(element, name, value) {
    if (!element) return false;
    return axSetAttribute(element, $.NSString.stringWithString(name), value) === 0;
  }

  function axSetBoolean(element, name, value) {
    return axSet(element, name, $.NSNumber.numberWithBoolean(Boolean(value)));
  }

  function axSetString(element, name, value) {
    return axSet(element, name, $.NSString.stringWithString(String(value)));
  }

  function axSetNumber(element, name, value) {
    return axSet(element, name, $.NSNumber.numberWithDouble(Number(value)));
  }

  function axActions(element) {
    const out = Ref();
    const code = axCopyActionNames(element, out);
    if (code !== 0 || !out[0]) return [];
    const refs = axArrayElements(out[0]);
    axRelease(out[0]);
    const names = refs.map(axString);
    axReleaseAll(refs);
    return names;
  }

  function axPerform(element, name) {
    return Boolean(element) && axPerformAction(element, $.NSString.stringWithString(name)) === 0;
  }

  function axEqual(left, right) {
    return Boolean(left && right && cfEqual(left, right));
  }

  function axApp(pid) {
    const app = axCreateApplication(Number(pid));
    if (app) axSetMessagingTimeout(app, 0.25);
    return app;
  }

  function axWindowNumber(element) {
    const ref = axGet(element, "AXWindowNumber");
    const value = ref ? axNumber(ref) : null;
    axRelease(ref);
    return value;
  }

  function axWindowMatches(element, window) {
    const number = axWindowNumber(element);
    if (number !== null) return number === window.number;
    const values = axGetMany(element, ["AXPosition", "AXSize", "AXTitle"]);
    const position = axPoint(values[0]);
    const size = axSize(values[1]);
    const title = axString(values[2]);
    axReleaseAll(values);
    if (!position || !size) return false;
    const [x, y, width, height] = window.points;
    return Math.abs(position.x - x) <= 2 && Math.abs(position.y - y) <= 2 &&
      Math.abs(size.width - width) <= 2 && Math.abs(size.height - height) <= 2 &&
      (!window.title || title === window.title);
  }

  function axFindWindow(app, window) {
    const windows = axGetArray(app, "AXWindows");
    let found = null;
    try {
      const matches = windows.filter((element) => axWindowMatches(element, window));
      if (matches.length === 1) found = cfRetain(matches[0]);
      return found;
    } finally {
      axReleaseAll(windows);
    }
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
    const deadline = Date.now() + 3000;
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
          if (TEXT_ROLES.has(role)) value = shownValue(hint, axString(rawValue));
          else if (rawValue) value = axNumber(rawValue) ?? axBoolean(rawValue) ?? axString(rawValue);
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
    const scanLimit = 6000;
    const seenText = new Set();
    while (queue.length && visits < scanLimit && Date.now() < deadline) {
      const item = queue.shift();
      visits += 1;
      let control = null;
      try {
        control = inspectControl(item.element, item.path, window, deadline);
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
          controls.push(control);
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
    };
  }

  function axElementByPath(windowElement, path) {
    let current = cfRetain(windowElement);
    try {
      for (const index of path) {
        const children = axChildren(current);
        let next = null;
        try {
          if (index >= 0 && index < children.length) next = cfRetain(children[index]);
        } finally {
          axReleaseAll(children);
        }
        axRelease(current);
        current = next;
        if (!current) return null;
      }
      return current;
    } catch (_) {
      axRelease(current);
      return null;
    }
  }

  function findControl(windowElement, window, wanted, deadline) {
    const parsed = controlPathId(window.id, wanted?.id);
    if (!parsed) return null;
    const element = axElementByPath(windowElement, parsed.path);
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
        const front = frontmostPid();
        axSetBoolean(windowElement, "AXMinimized", false);
        pump(0.15);
        if (frontmostPid() !== front) {
          restoreFront(front);
          axSetBoolean(windowElement, "AXMinimized", true);
          throw new SkyWakeError("not_allowed", "That minimised window can only be opened by taking the front.");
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
    axRelease(context.windowElement);
    axRelease(context.app);
  }

  function restoreUnminimised() {
    while (unminimised.length) {
      const item = unminimised.pop();
      try {
        const context = openWindowContext(item.id, false);
        axSetBoolean(context.windowElement, "AXMinimized", true);
        closeWindowContext(context);
      } catch (_) {}
    }
  }

  let carbon = null;
  function keyboardLayout() {
    if (carbon) return carbon;
    ObjC.import("Carbon");
    carbon = {
      source: bind("TISCopyCurrentKeyboardLayoutInputSource", "void *", []),
      property: bind("TISGetInputSourceProperty", "void *", ["void *", "void *"]),
      bytes: bind("CFDataGetBytePtr", "void *", ["void *"]),
      kind: bind("LMGetKbdType", "unsigned char", []),
      translate: bind("UCKeyTranslate", "int", [
        "void *", "unsigned short", "unsigned short", "unsigned int", "unsigned int", "unsigned int",
        "void *", "unsigned long", "void *", "void *",
      ]),
    };
    return carbon;
  }

  function layoutCharacter(code, state) {
    try {
      const layout = keyboardLayout();
      const property = $.kTISPropertyUnicodeKeyLayoutData;
      if (!property) return "";
      const source = layout.source();
      if (!source) return "";
      try {
        const data = layout.property(source, property);
        const bytes = data ? layout.bytes(data) : null;
        if (!bytes) return "";
        const dead = Ref("unsigned int");
        const length = Ref("unsigned long");
        const character = Ref("UniChar");
        dead[0] = 0; length[0] = 0; character[0] = 0;
        const status = layout.translate(bytes, code, 3, state, layout.kind(), 1, dead, 4, length, character);
        return status === 0 && length[0] > 0 ? String.fromCharCode(character[0]) : "";
      } finally {
        cfRelease(source);
      }
    } catch (_) {
      return "";
    }
  }

  function resolveKeyCode(plan) {
    if (!plan.printableChord) return plan.code;
    const state = plan.modifiers.includes("mod") ? 1 : 0;
    const wanted = plan.key;
    const usual = layoutCharacter(plan.code, state);
    if (usual.toLowerCase() === wanted) return plan.code;
    for (let code = 0; code <= 50; code += 1) {
      if (layoutCharacter(code, state).toLowerCase() === wanted) return code;
    }
    return null;
  }

  function postEvent(pid, event, front = false) {
    if (!event) return;
    try {
      if (front) postGlobal(0, event);
      else postToPid(Number(pid), event);
    } finally {
      cfRelease(event);
    }
  }

  function keyEvent(code, down, flags) {
    const event = createKeyboard(null, Number(code), Boolean(down));
    if (!event) throw new SkyWakeError("no_way", "macOS could not create a keyboard event.");
    setEventFlags(event, Number(flags) || 0);
    return event;
  }

  function sendKeyChord(pid, plan, front, interrupt) {
    const code = resolveKeyCode(plan);
    if (code === null) throw new SkyWakeError("no_way", "The active keyboard layout could not resolve that shortcut.");
    const held = [];
    let flags = 0;
    try {
      for (const modifier of plan.modifiers) {
        interrupt();
        flags |= MODIFIER_FLAGS[modifier];
        postEvent(pid, keyEvent(MODIFIER_CODES[modifier], true, flags), front);
        held.push(modifier);
        pump(0.008);
      }
      if (interrupt()) interrupt();
      postEvent(pid, keyEvent(code, true, flags), front);
      pump(0.008);
      postEvent(pid, keyEvent(code, false, flags & ~MODIFIER_FLAGS.mod), front);
    } finally {
      while (held.length) {
        const modifier = held.pop();
        flags &= ~MODIFIER_FLAGS[modifier];
        try { postEvent(pid, keyEvent(MODIFIER_CODES[modifier], false, flags), front); } catch (_) {}
      }
    }
  }

  function sendUnicodeChunk(pid, text, front, interrupt) {
    if (!text) return;
    if (interrupt()) interrupt();
    const units = [];
    for (let index = 0; index < text.length; index += 1) units.push(text.charCodeAt(index));
    const bytes = $.malloc(Math.max(2, units.length * 2));
    try {
      for (let index = 0; index < units.length; index += 1) {
        bytes[index * 2] = units[index] & 255;
        bytes[index * 2 + 1] = (units[index] >> 8) & 255;
      }
      for (const down of [true, false]) {
        interrupt();
        const event = keyEvent(0, down, 0);
        try { setUnicode(event, units.length, bytes); } finally { postEvent(pid, event, front); }
        pump(0.008);
      }
    } finally {
      $.free(bytes);
    }
  }

  function focusField(app, element, timeoutMs = 2500) {
    axSetBoolean(element, "AXFocused", true);
    const deadline = Date.now() + Math.max(1, Number(timeoutMs) || 2500);
    while (Date.now() < deadline) {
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

  function mainWindowNumber(app) {
    const main = axGet(app, "AXMainWindow");
    try { return main ? axWindowNumber(main) : null; } finally { axRelease(main); }
  }

  function ownKeysAllowed(window) {
    const app = axApp(window.pid);
    if (!app) return false;
    try {
      const windowsRef = axGet(app, "AXWindows");
      if (!windowsRef) return false;
      const windows = axArrayElements(windowsRef);
      axRelease(windowsRef);
      try {
        if (windows.length <= 1) return true;
        return mainWindowNumber(app) === window.number;
      } finally {
        axReleaseAll(windows);
      }
    } finally {
      axRelease(app);
    }
  }

  function userActiveNow(job, window) {
    return userActive({
      frontmostPid: frontmostPid(),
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

  function quietInterrupt(job, window) {
    return () => {
      if (stopRequested()) throw new SkyWakeError("stopped", "Stopped by the user.");
      if (secureEventInput()) throw new SkyWakeError("user_active", "A secure password field has the keyboard.");
      if (!windowStillThere(window)) throw new SkyWakeError("window_closed", "That window closed.");
      if (userActiveNow(job, window)) throw new SkyWakeError("user_active", "The user is working in that window.");
      return false;
    };
  }

  function awaitUserQuiet(job, window) {
    if (!userActiveNow(job, window)) return;
    const deadline = Date.now() + Math.max(0, Number(job.waitQuietMs) || 0);
    while (Date.now() < deadline) {
      pump(0.05);
      if (stopRequested()) throw new SkyWakeError("stopped", "Stopped by the user.");
      if (!userActiveNow(job, window)) return;
    }
    throw new SkyWakeError("user_active", "The user is still working in that window.");
  }

  function controlValue(element) {
    const value = axGet(element, "AXValue");
    try { return value ? axString(value) : null; } finally { axRelease(value); }
  }

  function seeMs(job) {
    const value = Number(job.seeMs);
    return Number.isFinite(value) && value > 0 ? Math.min(120000, value) : 2500;
  }

  function axInWebArea(element) {
    let current = cfRetain(element);
    try {
      for (let depth = 0; current && depth < 30; depth += 1) {
        const role = axGet(current, "AXRole");
        const name = axString(role);
        axRelease(role);
        if (name === "AXWebArea") return true;
        if (name === "AXWindow" || name === "AXApplication") return false;
        const parent = axGet(current, "AXParent");
        axRelease(current);
        current = parent;
      }
      return false;
    } finally {
      axRelease(current);
    }
  }

  function axSelectRange(element, location, length) {
    const range = Ref("CFRange");
    range[0] = { location: Number(location), length: Number(length) };
    const value = axValueCreate(4, range);
    if (!value) return false;
    try { return axSet(element, "AXSelectedTextRange", value); } finally { axRelease(value); }
  }

  function rollbackText(element, before, text, clear, range, interrupt, front) {
    if (!text) return true;
    const after = controlValue(element);
    if (after === null || !after.includes(text)) return false;
    let start = clear ? 0 : range ? offsetForUnits(before, range.location) : String(before).length;
    if (after.slice(start, start + text.length) !== text) start = after.indexOf(text);
    if (start < 0 || after.slice(start, start + text.length) !== text) return false;
    if (!axSelectRange(element, start, text.length)) return false;
    if (front) {
      const app = axApp(axPid(element));
      try {
        if (!focusField(app, element)) return false;
      } finally { axRelease(app); }
    }
    interrupt();
    if (front) sendKeyChord(axPid(element), keyPlan("backspace"), true, interrupt);
    else {
      const selected = axGet(element, "AXSelectedText");
      axRelease(selected);
      if (!axSetString(element, "AXSelectedText", "")) return false;
    }
    return true;
  }

  function axPid(element) {
    const out = Ref("int");
    out[0] = 0;
    return axGetPid(element, out) === 0 ? Number(out[0]) : null;
  }

  function waitForControlValue(element, expected, timeoutMs = 600) {
    const deadline = Date.now() + timeoutMs;
    do {
      const value = controlValue(element);
      if (value === expected) return value;
      pump(0.025);
    } while (Date.now() < deadline);
    return controlValue(element);
  }

  function waitForControl(element, accepts, timeoutMs = 2500) {
    const deadline = Date.now() + Math.max(1, Number(timeoutMs) || 2500);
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
      const range = Ref("CFRange");
      range[0] = { location: 0, length: 0 };
      if (!axValueGetValue(value, 4, range)) return null;
      return { location: Number(range[0].location), length: Number(range[0].length) };
    } catch (_) {
      return null;
    } finally {
      axRelease(value);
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

  function clickDirect(element, control, times, interrupt) {
    const action = control.actions.includes("AXPress") ? "AXPress" :
      control.actions.includes("AXPick") ? "AXPick" : null;
    if (!action) throw new SkyWakeError("no_way", "That control has no Accessibility press action.");
    const count = Math.max(1, Math.min(2, Number(times) || 1));
    for (let index = 0; index < count; index += 1) {
      interrupt();
      if (!axPerform(element, action)) return { did: false, value: controlValue(element) };
      pump(0.06);
    }
    const after = controlValue(element);
    return { did: true, value: after };
  }

  function typeDirect(element, control, job, interrupt) {
    if (job.enter && !control.actions.includes("AXConfirm")) {
      throw new SkyWakeError("no_way", "This field has no Accessibility Confirm action for Enter.");
    }
    interrupt();
    const before = controlValue(element);
    if (before === null) return { did: false, value: null, left: null };
    const range = job.clear ? null : axSelectedRange(element);
    const expected = insertedValue(before, String(job.text ?? ""), Boolean(job.clear), range);
    axSetBoolean(element, "AXFocused", true);
    if (!axSetString(element, "AXValue", expected)) return { did: false, value: controlValue(element), left: null };
    let value = waitForControlValue(element, expected, 600);
    let left = null;
    if (value !== expected) return { did: false, value, left };
    if (job.enter) {
      interrupt();
      if (!axPerform(element, "AXConfirm")) return { did: true, value, left: false };
      const deadline = Date.now() + 1500;
      left = false;
      while (Date.now() < deadline) {
        interrupt();
        value = controlValue(element);
        if (value !== expected) { left = true; break; }
        pump(0.05);
      }
    }
    return { did: true, value, left };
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

  function scrollDirect(windowElement, control, job, interrupt) {
    if (control?.actions.includes("AXScrollToVisible")) {
      interrupt();
      axPerform(control.element, "AXScrollToVisible");
      return { did: true };
    }
    if (control?.role === "slider") {
      const beforeRef = axGet(control.element, "AXValue");
      const before = beforeRef ? axNumber(beforeRef) : null;
      axRelease(beforeRef);
      if (before === null) throw new SkyWakeError("no_way", "The slider's value could not be read.");
      const direction = Number(job.amount) >= 0 ? "AXIncrement" : "AXDecrement";
      const steps = Math.max(1, Math.min(100, Math.abs(Number(job.amount) || 1)));
      for (let index = 0; index < steps; index += 1) {
        interrupt();
        if (!axPerform(control.element, direction)) break;
      }
      const afterRef = axGet(control.element, "AXValue");
      const after = afterRef ? axNumber(afterRef) : null;
      axRelease(afterRef);
      return { did: after !== null && after !== before, value: after };
    }
    const scrollbar = axFindRole(windowElement, "AXScrollBar", Date.now() + 1000);
    if (!scrollbar) throw new SkyWakeError("no_way", "That window has no Accessibility scroll bar.");
    try {
      const beforeRef = axGet(scrollbar, "AXValue");
      const before = beforeRef ? axNumber(beforeRef) : null;
      axRelease(beforeRef);
      if (before === null) throw new SkyWakeError("no_way", "The scroll bar's value could not be read.");
      const minRef = axGet(scrollbar, "AXMinValue");
      const maxRef = axGet(scrollbar, "AXMaxValue");
      const min = minRef ? axNumber(minRef) : 0;
      const max = maxRef ? axNumber(maxRef) : 1;
      axRelease(minRef); axRelease(maxRef);
      const target = Math.max(min, Math.min(max, before + Number(job.amount || 0) / 100));
      interrupt();
      if (!axSetNumber(scrollbar, "AXValue", target)) return { did: false, value: before };
      const afterRef = axGet(scrollbar, "AXValue");
      const after = afterRef ? axNumber(afterRef) : null;
      axRelease(afterRef);
      return { did: after !== null && after !== before, value: after };
    } finally {
      axRelease(scrollbar);
    }
  }

  function directStep(job, context, found, interrupt) {
    const element = found?.element;
    const control = found?.control;
    if (job.do === "click") {
      if (!CLICK_ROLES.has(control?.role)) throw new SkyWakeError("no_way", "That control is not clickable.");
      return clickDirect(element, control, job.times, interrupt);
    }
    if (job.do === "type") {
      if (!TEXT_ROLES.has(control?.role) || control.secret) throw new SkyWakeError("no_way", "That field cannot be filled.");
      return typeDirect(element, control, job, interrupt);
    }
    if (job.do === "press") {
      const plan = keyPlan(job.key);
      if (!plan) throw new SkyWakeError("failed", "That key is not supported.");
      if (control && ["space", "enter"].includes(plan.key) && control.actions.includes("AXPress")) {
        return clickDirect(element, control, 1, interrupt);
      }
      throw new SkyWakeError("no_way", "Accessibility has no action for that key.");
    }
    if (job.do === "scroll") return scrollDirect(context.windowElement, control, job, interrupt);
    if (job.do === "fly") return { did: true };
    throw new SkyWakeError("failed", "That step is not supported.");
  }

  function typeWithEvents(pid, app, element, control, job, front, interrupt) {
    if (!focusField(app, element)) throw new SkyWakeError("no_way", "The field did not take keyboard focus.");
    interrupt();
    const before = controlValue(element);
    if (before === null) return { did: false, value: null, left: null };
    const range = job.clear ? null : axSelectedRange(element);
    const expected = insertedValue(before, String(job.text ?? ""), Boolean(job.clear), range);
    if (job.clear && before !== "") {
      sendKeyChord(pid, keyPlan("mod+a"), front, interrupt);
      sendKeyChord(pid, keyPlan("backspace"), front, interrupt);
      const cleared = waitForControlValue(element, "", 300);
      if (cleared !== "") return { did: false, value: cleared, left: null };
    }
    for (const chunk of unicodeChunks(job.text, 20)) sendUnicodeChunk(pid, chunk, front, interrupt);
    let value = waitForControlValue(element, expected, 800);
    let left = null;
    if (value !== expected) return { did: false, value, left };
    if (job.enter) {
      sendKeyChord(pid, keyPlan("enter"), front, interrupt);
      const deadline = Date.now() + 1500;
      left = false;
      while (Date.now() < deadline) {
        interrupt();
        value = controlValue(element);
        if (value !== expected) { left = true; break; }
        pump(0.05);
      }
    }
    return { did: true, value, left };
  }

  function ownStep(job, context, found, interrupt) {
    if (job.do === "fly") return { did: true };
    if (job.do === "click") {
      if (!CLICK_ROLES.has(found?.control?.role)) throw new SkyWakeError("no_way", "That control is not clickable.");
      return clickDirect(found.element, found.control, job.times, interrupt);
    }
    if (job.do === "scroll") throw new SkyWakeError("no_way", "This program takes no background scroll events.");
    if (!ownKeysAllowed(context.window)) throw new SkyWakeError("no_way", "That program has another window; its main window is not the target.");
    const pid = context.window.pid;
    if (job.do === "type") {
      if (!TEXT_ROLES.has(found?.control?.role) || found.control.secret) throw new SkyWakeError("no_way", "That field cannot be filled.");
      return typeWithEvents(pid, context.app, found.element, found.control, job, false, interrupt);
    }
    if (job.do === "press") {
      const plan = keyPlan(job.key);
      if (!plan) throw new SkyWakeError("failed", "That key is not supported.");
      if (found?.element && TEXT_ROLES.has(found.control.role) && !focusField(context.app, found.element)) {
        throw new SkyWakeError("no_way", "The field did not take keyboard focus.");
      }
      interrupt();
      sendKeyChord(pid, plan, false, interrupt);
      return { did: true, value: found?.control ? controlValue(found.element) : null };
    }
    throw new SkyWakeError("failed", "That step is not supported.");
  }

  function windowIsFront(window) {
    const front = listWindows().find((item) => item.inFront);
    return Boolean(front && front.number === window.number && front.pid === window.pid);
  }

  function bringWindowFront(context) {
    for (let round = 0; round < 3; round += 1) {
      axSetBoolean(context.app, "AXFrontmost", true);
      axPerform(context.windowElement, "AXRaise");
      axSetBoolean(context.windowElement, "AXMain", true);
      pump(0.15);
      if (frontmostPid() === context.window.pid && windowIsFront(context.window)) return true;
    }
    return false;
  }

  function awaitFrontPause(job) {
    if (secureEventInput()) throw new SkyWakeError("user_active", "A secure password field has the keyboard.");
    const quiet = Math.max(0, Number(job.quietMs ?? 2000)) / 1000;
    const deadline = Date.now() + Math.max(2000, Number(job.waitQuietMs) || 0);
    while (Date.now() < deadline) {
      if (stopRequested()) throw new SkyWakeError("stopped", "Stopped by the user.");
      if (lastInputSeconds() >= quiet) return;
      pump(0.05);
    }
    throw new SkyWakeError("user_active", "The user did not pause.");
  }

  function frontStep(job, context, found) {
    awaitFrontPause(job);
    if (!bringWindowFront(context)) throw new SkyWakeError("not_in_front", "macOS kept the window in the background.");
    const interrupt = () => {
      if (stopRequested()) throw new SkyWakeError("stopped", "Stopped by the user.");
      if (secureEventInput()) throw new SkyWakeError("user_active", "A secure password field has the keyboard.");
      if (!windowStillThere(context.window)) throw new SkyWakeError("window_closed", "That window closed.");
      if (!windowIsFront(context.window)) throw new SkyWakeError("not_in_front", "The target window lost the front.");
    };
    try {
      if (job.do === "fly") return { did: true };
      if (job.do === "click") {
        if (!CLICK_ROLES.has(found?.control?.role)) throw new SkyWakeError("no_way", "That control is not clickable.");
        return clickDirect(found.element, found.control, job.times, interrupt);
      }
      if (job.do === "type") {
        if (!TEXT_ROLES.has(found?.control?.role) || found.control.secret) throw new SkyWakeError("no_way", "That field cannot be filled.");
        return typeWithEvents(context.window.pid, context.app, found.element, found.control, job, true, interrupt);
      }
      if (job.do === "press") {
        const plan = keyPlan(job.key);
        if (!plan) throw new SkyWakeError("failed", "That key is not supported.");
        if (found?.element && TEXT_ROLES.has(found.control.role) && !focusField(context.app, found.element)) {
          throw new SkyWakeError("no_way", "The field did not take keyboard focus.");
        }
        sendKeyChord(context.window.pid, plan, true, interrupt);
        return { did: true, value: found?.control ? controlValue(found.element) : null };
      }
      if (job.do === "scroll") return scrollDirect(context.windowElement, found?.control, job, interrupt);
      throw new SkyWakeError("failed", "That step is not supported.");
    } finally {
      lastGaveBack = restoreFront(originalFrontPid);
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
    image.lockFocus();
    try {
      const path = $.NSBezierPath.bezierPath;
      points.forEach((point, index) => {
        const x = Number(point[0]) - minX + 20;
        const y = height - (Number(point[1]) - minY + 20);
        if (index === 0) path.moveTo($.NSMakePoint(x, y));
        else path.lineTo($.NSMakePoint(x, y));
      });
      path.closePath();
      pointerColour(pointer.fill || arrow.fill, 1).setFill();
      path.fill();
      if (Number(pointer.edgeWidth || arrow.edgeWidth) > 0) {
        pointerColour(pointer.edge || arrow.edge, 1).setStroke();
        path.setLineWidth(Number(pointer.edgeWidth || arrow.edgeWidth));
        path.stroke();
      }
      if (label) {
        const attributes = $.NSMutableDictionary.alloc.init;
        attributes.setObject($.NSFont.systemFontOfSize(12), $.NSFontAttributeName);
        attributes.setObject(pointerColour(pointer.edge || "#000000", 1), $.NSForegroundColorAttributeName);
        const text = $.NSAttributedString.alloc.initWithStringAttributes($.NSString.stringWithString(label), attributes);
        text.drawAtPoint($.NSMakePoint(20, 6));
      }
    } finally {
      image.unlockFocus();
    }
    const tip = Array.isArray(arrow.tip) ? arrow.tip : points[0];
    const hotspot = {
      x: Number(tip[0]) - minX + 20,
      y: height - (Number(tip[1]) - minY + 20),
    };
    return { image, width, height, hotspot };
  }

  function pointerSignature(pointer) {
    return JSON.stringify([pointer.arrow, pointer.label, pointer.fill, pointer.edge, pointer.edgeWidth, pointer.tail]);
  }

  function createPointerPanel(pointer) {
    const app = $.NSApplication.sharedApplication;
    app.setActivationPolicy(1);
    const panel = $.NSPanel.alloc.initWithContentRect($.NSMakeRect(0, 0, 320, 320), 0, 2, false);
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
    arrowLayer.setFrame($.NSMakeRect(160 - artwork.width / 2, 160 - artwork.height / 2, artwork.width, artwork.height));
    root.addSublayer(arrowLayer);
    const dots = Math.max(0, Math.min(20, Number(pointer.tail?.dots) || 0));
    const tailLayers = [];
    for (let index = 0; index < dots; index += 1) {
      const layer = $.CALayer.layer;
      layer.setBackgroundColor(pointerColour(pointer.fill || "#ffffff", 1).CGColor);
      layer.setCornerRadius(4);
      layer.setOpacity(0);
      root.addSublayer(layer);
      tailLayers.push(layer);
    }
    const ripple = $.CALayer.layer;
    ripple.setCornerRadius(12);
    ripple.setBorderWidth(2);
    ripple.setBorderColor(pointerColour(pointer.fill || "#ffffff", 1).CGColor);
    ripple.setOpacity(0);
    root.addSublayer(ripple);
    return {
      panel, root, arrowLayer, tailLayers, ripple,
      hotspot: { x: 160 - artwork.width / 2 + artwork.hotspot.x, y: 160 - artwork.height / 2 + artwork.hotspot.y },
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
    return pointerState;
  }

  function movePointerTo(at, window) {
    if (!pointerState) return;
    const scale = window.scale || 1;
    const point = appkitPoint(at, scale);
    pointerState.panel.setFrameOrigin($.NSMakePoint(point.x - pointerState.hotspot.x, point.y - pointerState.hotspot.y));
    pointerState.panel.orderWindow(1, Number(window.number));
    pointerState.panel.setAlphaValue(1);
    pointerState.at = { x: at.x, y: at.y };
    pointerState.lastPlace = window.place.slice();
    pointerState.window = window.id;
    pointerState.lastTick = Date.now();
  }

  function updatePointerTail(elapsedMs) {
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
      const size = Math.max(1, Number(pointer.tail?.size) || 6) * (1 - index / Math.max(1, tail.dots.length));
      layer.setBounds($.NSMakeRect(0, 0, size, size));
      layer.setPosition($.NSMakePoint(
        pointerState.hotspot.x + (dot.x - pointerState.at.x) / scale,
        pointerState.hotspot.y - (dot.y - pointerState.at.y) / scale));
      layer.setOpacity(Math.max(0, 0.45 * (1 - index / Math.max(1, tail.dots.length))));
    });
  }

  function flyPointer(job, context, found) {
    const pointer = job.pointer;
    if (!pointer || !pointer.arrow) return { flew: false, at: null };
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
    state.flightFrom = entryPoint(job.from || null, target, window);
    const started = Date.now();
    let frame = pointerFrame(pointer, job.from || null, target, window, 0, { reduceMotion });
    movePointerTo(frame, window);
    while (!frame.done) {
      if (stopRequested()) throw new SkyWakeError("stopped", "Stopped by the user.");
      pump(0.016);
      const currentWindow = findWindow(context.window.id);
      if (!currentWindow) throw new SkyWakeError("window_closed", "That window closed.");
      frame = pointerFrame(pointer, job.from || null, target, currentWindow, Date.now() - started, { reduceMotion });
      movePointerTo(frame, currentWindow);
    }
    updatePointerTail(Date.now() - started);
    return { flew: frame.flew, at: [Math.round(target.x), Math.round(target.y)] };
  }

  function pulsePointer() {
    if (!pointerState) return;
    pointerState.rippleStart = Date.now();
  }

  function pointerRestTick() {
    if (!pointerState?.at || Date.now() - pointerState.lastTick < 100) return;
    const window = findWindow(pointerState.window);
    if (!window) {
      pointerState.panel.orderOut(null);
      pointerState.panel.setAlphaValue(0);
      pointerState.at = null;
      return;
    }
    const deltaX = window.place[0] - pointerState.lastPlace[0];
    const deltaY = window.place[1] - pointerState.lastPlace[1];
    if (deltaX || deltaY) movePointerTo({ x: pointerState.at.x + deltaX, y: pointerState.at.y + deltaY }, window);
    else pointerState.panel.orderWindow(1, Number(window.number));
    pointerState.lastTick = Date.now();
    if (pointerState.rippleStart) {
      const elapsed = Date.now() - pointerState.rippleStart;
      const duration = Math.max(1, Number(pointerState.pointer.ripple?.ms) || 300);
      const progress = Math.min(1, elapsed / duration);
      const size = 12 + progress * 36;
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
    try { pointerState.panel.close(); } catch (_) {}
    pointerState = null;
  }

  function applicationPath(program) {
    const name = String(program || "").trim();
    if (!name) return null;
    if (name.endsWith(".app") && FILE_MANAGER.fileExistsAtPath(name)) return name;
    if (name.includes(".")) {
      try {
        const url = WORKSPACE.URLForApplicationWithBundleIdentifier(name);
        if (url) return String(ObjC.unwrap(url.path));
      } catch (_) {}
    }
    const home = String(ObjC.unwrap($.NSHomeDirectory()));
    const candidates = [
      `/Applications/${name}.app`, `${home}/Applications/${name}.app`, `/System/Applications/${name}.app`,
      `/Applications/Utilities/${name}.app`,
    ];
    for (const path of candidates) if (FILE_MANAGER.fileExistsAtPath(path)) return path;
    const apps = WORKSPACE.runningApplications;
    for (let index = 0; index < apps.count; index += 1) {
      const app = apps.objectAtIndex(index);
      const localized = String(ObjC.unwrap(app.localizedName) || "");
      const file = app.bundleURL ? String(ObjC.unwrap(app.bundleURL.lastPathComponent) || "") : "";
      if (localized === name || file.replace(/\.app$/i, "") === name) return String(ObjC.unwrap(app.bundleURL.path));
    }
    return null;
  }

  function runTask(path, args) {
    const task = $.NSTask.alloc.init;
    task.setLaunchPath(path);
    task.setArguments(args);
    task.launch();
    task.waitUntilExit();
    return Number(task.terminationStatus);
  }

  function publicWindow(window) {
    return {
      window: window.window,
      program: window.program,
      title: window.title,
      place: window.place,
      inFront: window.inFront,
      minimised: window.minimised,
      admin: window.admin,
    };
  }

  function openJob(job) {
    const path = applicationPath(job.program);
    if (!path) throw new SkyWakeError("not_allowed", `The program ${job.program} was not found.`);
    const before = listWindows();
    originalFrontPid = frontmostPid();
    const args = ["-g", "-a", path];
    if (job.target) args.push(String(job.target));
    const code = runTask("/usr/bin/open", args);
    if (code !== 0) throw new SkyWakeError("failed", `open exited with code ${code}.`);
    const deadline = Date.now() + Math.max(0, Number(job.waitMs) || 0);
    let opened = null;
    while (Date.now() < deadline) {
      const after = listWindows();
      opened = after.find((item) => !before.some((old) => old.window === item.window) && item.program === job.program) ||
        after.find((item) => item.program === job.program);
      if (opened) break;
      pump(0.1);
    }
    const frontStayed = frontmostPid() === originalFrontPid;
    if (!frontStayed) restoreFront(originalFrontPid);
    return {
      window: opened ? publicWindow(opened) : null,
      started: Boolean(opened && !before.some((item) => item.program === job.program)),
      frontStayed,
    };
  }

  function pictureDimensions(path) {
    try {
      const url = $.NSURL.fileURLWithPath(path);
      const source = $.CGImageSourceCreateWithURL(url, null);
      if (!source) return null;
      const properties = $.CGImageSourceCopyPropertiesAtIndex(source, 0, null);
      const plain = ObjC.deepUnwrap(properties);
      cfRelease(properties); cfRelease(source);
      const width = Number(plain.kCGImagePropertyPixelWidth || plain.PixelWidth || plain.Width);
      const height = Number(plain.kCGImagePropertyPixelHeight || plain.PixelHeight || plain.Height);
      return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { width, height } : null;
    } catch (_) {
      return null;
    }
  }

  function takePicture(job, window) {
    if (!job.picture) return { picture: null, detail: "" };
    try {
      if ($.CGPreflightScreenCaptureAccess && !$.CGPreflightScreenCaptureAccess()) {
        return { picture: null, detail: "Screen Recording permission is missing; no dialog was opened." };
      }
    } catch (_) {}
    const path = String(job.picture);
    const code = runTask("/usr/sbin/screencapture", ["-x", "-o", `-l${window.number}`, path]);
    if (code !== 0) return { picture: null, detail: `screencapture exited with code ${code}; Screen Recording permission may be missing.` };
    const dimensions = pictureDimensions(path);
    if (!dimensions) return { picture: null, detail: "screencapture wrote no readable PNG." };
    return { picture: { path, width: dimensions.width, height: dimensions.height }, detail: "" };
  }

  function lookJob(job) {
    const context = openWindowContext(job.window, true);
    try {
      const deadline = Date.now() + 3000;
      const scanned = scanControls(context.windowElement, context.window, job.most, deadline);
      const captured = takePicture(job, context.window);
      return successAnswer(job, captured.detail, {
        window: publicWindow(context.window),
        more: scanned.more,
        picture: captured.picture,
        hidden: Boolean(job.hidden || context.enabled),
        controls: scanned.controls,
      });
    } finally {
      closeWindowContext(context);
    }
  }

  let lastGaveBack = null;
  function stepJob(job) {
    const started = Date.now();
    const context = openWindowContext(job.window, true);
    let found = null;
    try {
      if (job.control) {
        found = findControl(context.windowElement, context.window, job.control, Date.now() + 3000);
        if (!found?.control || !sameControl(job.control, found.control)) {
          throw new SkyWakeError("changed", "The control moved or changed; nothing was touched.");
        }
      }
      if (job.do === "fly" && !found) throw new SkyWakeError("changed", "The pointer target was not found.");
      originalFrontPid = frontmostPid();
      const flight = job.pointer ? flyPointer(job, context, found) : { flew: false, at: null };
      if (job.do !== "fly") awaitUserQuiet(job, context.window);
      let result = null;
      let way = null;
      const interrupt = quietInterrupt(job, context.window);
      for (const candidate of allowedWays(job)) {
        try {
          if (candidate === "direct") result = directStep(job, context, found, interrupt);
          else if (candidate === "own") result = ownStep(job, context, found, interrupt);
          else if (candidate === "front") {
            way = "front";
            result = frontStep(job, context, found);
            lastGaveBack = restoreFront(originalFrontPid);
          }
          if (result?.did) { way = candidate; break; }
        } catch (error) {
          if (error instanceof SkyWakeError && error.reason === "no_way") continue;
          throw error;
        }
      }
      if (!result?.did) throw new SkyWakeError("no_way", "None of the allowed ways changed the control.");
      if (["click", "type", "press"].includes(job.do)) pulsePointer();
      const frontStayed = way === "front" ? false : frontmostPid() === originalFrontPid;
      if (!frontStayed && way !== "front") restoreFront(originalFrontPid);
      const answer = successAnswer(job, "", {
        way,
        did: true,
        flew: flight.flew,
        at: flight.at,
        value: found?.control?.secret ? null : (result.value ?? null),
        left: result.left ?? null,
        frontStayed,
        ms: Date.now() - started,
      });
      if (way === "front") answer.gaveBack = Boolean(lastGaveBack);
      return answer;
    } finally {
      if (found?.element) axRelease(found.element);
      closeWindowContext(context);
    }
  }

  function runJob(job) {
    if (!job || typeof job !== "object" || job.v !== 2 || !Object.prototype.hasOwnProperty.call(job, "id")) {
      throw new SkyWakeError("failed", "The helper did not understand that job.");
    }
    currentStop = job.stop || null;
    if (job.mode === "windows") return successAnswer(job, "", { windows: listWindows().map(publicWindow) });
    if (sessionLocked()) throw new SkyWakeError("screen_locked", "The Mac is locked or has no active session.");
    if (stopRequested()) throw new SkyWakeError("stopped", "Stopped by the user.");
    if (job.mode === "look") return lookJob(job);
    if (job.mode === "step") return stepJob(job);
    if (job.mode === "open") {
      const result = openJob(job);
      return successAnswer(job, "", result);
    }
    throw new SkyWakeError("failed", "That job mode is not supported.");
  }

  function main() {
    note("SkyWake macOS helper started.\n");
    while (true) {
      const next = readJob();
      if (next?.eof) break;
      if (next?.line) {
        let job = null;
        try {
          job = JSON.parse(next.line);
          writeAnswer(runJob(job));
        } catch (error) {
          const failure = error instanceof SkyWakeError ? error : new SkyWakeError("failed", String(error?.message || error));
          const extra = { ...failure.extra };
          if (pointerState?.at) { extra.flew = true; extra.at = [Math.round(pointerState.at.x), Math.round(pointerState.at.y)]; }
          if (lastGaveBack !== null) extra.gaveBack = lastGaveBack;
          writeAnswer(failureAnswer(job, failure.reason, failure.detail, extra));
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
    controlPlace, keyPlan, unicodeChunks, pointInWindow, controlCenter,
    flightDuration, entryPoint, pointerFrame, pointerTail, userActive,
    statusDecision, normalizeText, exactText, textChanged, tickValue, shownValue,
    failureAnswer, successAnswer, asciiJson, allowedWays, canOwnKeys,
    chooseControls,
  };
}
