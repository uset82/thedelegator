// SW20-17 — a pretend Mac, so the whole macOS SkyWake helper can run in Node on any PC.
//
// This file is NOT a test. It stands in for what JavaScript for Automation (JXA) gives a
// script ($, ObjC, Ref, delay) and for the macOS functions lib/skywake/mac/skywake.js binds.
// It runs the helper unchanged (vm.runInNewContext), hands it jobs on a pretend standard
// input and collects its one-line answers. Time is virtual: every wait moves a clock of
// our own, so a 3-second wait costs no time at all and a runaway loop ends with an error.
//
// Where the behaviour comes from (Apple documentation; no Apple code is copied):
//   Accessibility  — AXUIElement, AXUIElementCopyAttributeValue / CopyMultipleAttributeValues /
//                    CopyActionNames / PerformAction / SetAttributeValue / SetMessagingTimeout,
//                    AXUIElementCreateApplication, AXValueGetValue, AXIsProcessTrusted.
//                    https://developer.apple.com/documentation/applicationservices/axuielement
//   CoreGraphics   — CGWindowListCopyWindowInfo (kCGWindowListOptionAll = 0, kCGWindowListOptionOnScreenOnly = 1;
//                    bounds are in screen points with the origin at the top-left of the main display),
//                    CGEventCreateKeyboardEvent, CGEventKeyboardSetUnicodeString, CGEventSetFlags,
//                    CGEventPost, CGEventPostToPid, CGEventSourceSecondsSinceLastEventType.
//                    https://developer.apple.com/documentation/coregraphics
//   AppKit         — NSWorkspace, NSRunningApplication (activationPolicy 0 = regular, i.e. in the Dock),
//                    NSScreen (frames use bottom-left origin; backingScaleFactor), NSTask, NSPanel.
//   Foundation     — NSFileHandle, NSFileManager, NSDate, NSRunLoop, NSString, NSNumber, NSArray,
//                    NSDictionary, NSURL, NSHomeDirectory.
//   Carbon         — TISCopyCurrentKeyboardLayoutInputSource, TISGetInputSourceProperty,
//                    CFDataGetBytePtr, LMGetKbdType, UCKeyTranslate (US layout key codes).
//   ImageIO        — CGImageSourceCreateWithURL, CGImageSourceCopyPropertiesAtIndex.
//   JXA            — ObjC.bindFunction / import / unwrap / deepUnwrap / castRefToObject, Ref, $.
//
// Guesses are marked "guess" where the exact macOS answer is not documented. The big ones:
//   * ObjC out-parameters (Ref cells) receive bridged objects, as JXA's Ref does for out values.
//   * A CF object returned through a binding declared "void *" is a raw pointer: ObjC.unwrap /
//     ObjC.deepUnwrap refuse it, and ObjC.castRefToObject turns it into a bridged object.
//   * SW20-60: the bridge already offers the helper's C functions with its own typing
//     (object results are raw pointers) and the helper registers its own "id"/"id*"
//     signatures over them; handing a raw object pointer to any function ends the
//     helper with SIGSEGV, as it did on GitHub's Mac. Plain memory (malloc, NSData.bytes,
//     CFDataGetBytePtr) may be handed on. 64-bit integer results come back as strings.
//   * AX position/size are in global screen points with the top-left origin (the same space as
//     CGWindowList bounds); `place` in this file is window-relative real pixels.
//   * A hung app takes its per-app AX messaging timeout before kAXErrorCannotComplete (-25204).
//   * A slow app answers every AX call but takes `slowReadMs` first (it is alive: the
//     question for its name is answered; only its window is slow to read).
//   * A window on another desktop or a minimised window is absent from CGWindowList's onscreen
//     flag; a minimised window is brought back without the front unless the app needs the front.
//   * Password AXValue holds dots; AXTitle is empty for AXStaticText, whose words are AXValue.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import zlib from "node:zlib";

export const HELPER_PATH = fileURLToPath(new URL("../lib/skywake/mac/skywake.js", import.meta.url));
// SW20_MAC_HELPER names another helper to run instead, for example one that was broken on purpose.
export function resolvedHelperPath(options = {}) {
  return options.helperPath || process.env.SW20_MAC_HELPER || HELPER_PATH;
}
export function readHelper(path = HELPER_PATH) {
  return readFileSync(path, "utf8");
}

export class PretendError extends Error {
  constructor(message, job = null) {
    super(job ? `${message} (job ${job})` : message);
    this.name = "PretendError";
    this.job = job;
  }
}

// SW20-60: on a real Mac the bridge offers these names with its own typing: an
// object result is a raw pointer (a Ref), and handing that pointer on as an
// argument ends the helper with SIGSEGV. The helper must bind its own "id"
// signatures; a raw pointer handed to any function is modelled as a crash.
const NATIVE_MAC_NAMES = new Set([
  "CGSessionCopyCurrentDictionary", "CGWindowListCopyWindowInfo",
  "IsSecureEventInputEnabled", "CGEventSourceSecondsSinceLastEventType",
  "CGEventSourceFlagsState", "CGEventCreateKeyboardEvent", "CGEventSetFlags",
  "CGEventKeyboardSetUnicodeString", "CGEventPostToPid", "CFRelease",
  "AXUIElementCreateApplication", "AXUIElementCopyAttributeValue",
  "AXUIElementCopyMultipleAttributeValues", "AXUIElementSetAttributeValue",
  "AXUIElementPerformAction", "AXUIElementCopyActionNames",
  "AXUIElementSetMessagingTimeout", "AXValueGetValue", "AXValueCreate",
]);

function crash(world, reason) {
  world.state.crash = reason;
  throw new PretendError(`the helper ended with SIGSEGV (${reason}) (pretend)`);
}

// A raw pointer that is plain memory may be handed to a function (the bytes of
// an NSData, a malloc buffer, CFDataGetBytePtr); a raw object pointer may not.
function rawObjectHandedOn(world, name, args) {
  for (const arg of args) {
    if (!isHandle(arg) || arg[BRIDGED]) continue;
    const target = targetOf(arg);
    if (target && (target.t === "Malloc" || target.t === "CFDataPtr")) continue;
    crash(world, `handing a raw pointer to ${name}`);
  }
}

// ---------------------------------------------------------------------------
// Handles: what a macOS object looks like from JXA.
//   bridged = an ObjC object (id): properties and methods reach the object.
//   raw     = a void * pointer: no JS properties; unwrap refuses it; castRefToObject bridges it.
// ---------------------------------------------------------------------------
const HANDLE = Symbol("pretend.handle");

export function isHandle(value) {
  return Boolean(value && value[HANDLE] === true);
}
export function targetOf(value) {
  return isHandle(value) ? value[RAW] : value;
}
const RAW = Symbol("pretend.raw-target");
const WORLD = Symbol("pretend.world");
const BRIDGED = Symbol("pretend.bridged");

function makeHandle(world, target, bridged = true) {
  if (target === null || target === undefined) return null;
  if (isHandle(target)) return target;
  const cell = { [HANDLE]: true, [RAW]: target, [WORLD]: world, [BRIDGED]: bridged, released: false };
  return new Proxy(cell, {
    get(object, prop) {
      if (prop === HANDLE) return true;
      if (prop === RAW) {
        if (object.released) throw new PretendError("use of an object after it was released");
        return object[RAW];
      }
      if (prop === WORLD) return object[WORLD];
      if (prop === BRIDGED) return object[BRIDGED];
      if (!object[BRIDGED]) {
        const target2 = object[RAW];
        if (target2 && target2.t === "Malloc") {
          if (prop === "length") return target2.bytes.length;
          const index = Number(prop);
          if (Number.isInteger(index) && index >= 0) return target2.bytes[index];
        }
        throw new PretendError(
          `Cannot read ${String(prop)} on a raw void * pointer (${target2?.t ?? "?"}); ` +
          `bind the function result as "id" or use ObjC.castRefToObject`);
      }
      if (prop === Symbol.toPrimitive || prop === "then" || prop === "toJSON" || prop === "inspect") return undefined;
      if (typeof prop === "symbol") return undefined;
      // SW20-53: a bridged object lets go of itself once. A second release, or a use
      // after release, is what a real Mac may do to a helper that lets go too early.
      if (prop === "isNil") {
        return () => {
          if (object.released) throw new PretendError("isNil on an object after it was released");
          return object[RAW]?.t === "Nil"; // $() is the one nil object
        };
      }
      if (prop === "release") {
        if (object.released) {
          object[WORLD].state.doubleReleases.push(object[RAW] && object[RAW].t ? object[RAW].t : "object");
          throw new PretendError("release called twice on the same object");
        }
        object.released = true;
        return undefined;
      }
      return memberGet(object[WORLD], object[RAW], prop);
    },
    set(object, prop, value) {
      if (!object[BRIDGED]) {
        const target2 = object[RAW];
        if (target2 && target2.t === "Malloc") {
          const index = Number(prop);
          if (Number.isInteger(index) && index >= 0) { target2.bytes[index] = Number(value) & 255; return true; }
        }
        throw new PretendError(`Cannot set ${String(prop)} on a raw void * pointer`);
      }
      return memberSet(object[WORLD], object[RAW], prop, value);
    },
  });
}
function handleWorld(handle) {
  return isHandle(handle) ? handle[WORLD] : null;
}

// ---------------------------------------------------------------------------
// Control kinds accepted by el(). The raw AX role is kept; names follow Apple's AXRole constants.
// ---------------------------------------------------------------------------
const ROLE_OF_KIND = {
  button: "AXButton",
  link: "AXLink",
  check: "AXCheckBox",
  radio: "AXRadioButton",
  switch: "AXSwitch",
  tab: "AXTabButton",
  field: "AXTextField",
  textarea: "AXTextArea",
  search: "AXSearchField",
  password: "AXTextField",
  static: "AXStaticText",
  text: "AXStaticText",
  heading: "AXHeading",
  slider: "AXSlider",
  image: "AXImage",
  combo: "AXComboBox",
  scrollbar: "AXScrollBar",
  group: "AXGroup",
  webarea: "AXWebArea",
  scrollarea: "AXScrollArea",
  toolbar: "AXToolbar",
  document: "AXDocument",
  list: "AXList",
  item: "AXRow",
  cell: "AXCell",
  menu: "AXMenuItem",
  split: "AXSplitGroup",
  sheet: "AXSheet",
};
const TEXT_KINDS = new Set(["field", "textarea", "search", "password", "combo"]);
const CHECK_KINDS = new Set(["check", "radio", "switch"]);
const FIELD_KINDS = new Set(["field", "textarea", "search", "password"]);
const DEFAULT_ACTIONS = {
  AXButton: ["AXPress"],
  AXLink: ["AXPress"],
  AXCheckBox: ["AXPress"],
  AXRadioButton: ["AXPress"],
  AXSwitch: ["AXPress"],
  AXTabButton: ["AXPress"],
  AXTab: ["AXPress"],
  AXMenuItem: ["AXPress"],
  AXRow: ["AXPress"],
  AXCell: ["AXPress"],
  AXPopUpButton: ["AXPress"],
  AXComboBox: ["AXPress"],
  AXSlider: ["AXIncrement", "AXDecrement"],
};

/**
 * Build a control for a window: el("button", { name: "Send", place: [420, 300, 90, 32] }).
 * `place` is [x, y, width, height] in window-relative real pixels. Children go inside a
 * container (group, scrollarea, webarea, list, ...). Without a place, controls stack top-down.
 */
export function el(kind, props = {}, children = []) {
  const key = String(kind).toLowerCase();
  const role = ROLE_OF_KIND[key] ?? (String(kind).startsWith("AX") ? kind : null);
  if (!role) throw new PretendError(`el(): unknown control kind "${kind}"`);
  const kids = children.length ? children : (Array.isArray(props.children) ? props.children : []);
  return { ...props, kind: key, role, children: kids };
}

// ---------------------------------------------------------------------------
// The world.
// ---------------------------------------------------------------------------
export function createMac(options = {}) {
  const s = {
    startMs: options.startMs ?? Date.UTC(2026, 0, 1, 12, 0, 0),
    now: options.startMs ?? Date.UTC(2026, 0, 1, 12, 0, 0),
    turns: 0,
    maxTurns: options.maxTurns ?? 200000,
    maxVirtualMs: options.maxVirtualMs ?? 15 * 60 * 1000,
    timers: [],
    timerSeq: 0,
    events: [],
    apps: [],
    windows: [],
    screens: [],
    frontPid: null,
    lastInputAt: (options.startMs ?? 0) - 60000,
    lastClickAt: -1e9, modifiers: 0,
    secureInput: Boolean(options.secureInput),
    locked: Boolean(options.locked),
    screenRecording: options.screenRecording !== false,
    trusted: options.trusted !== false,
    reduceMotion: Boolean(options.reduceMotion),
    // SW20-66: this Mac refuses to draw the pointer's panel (a non-SkyWakeError
    // inside flyPointer); the step still goes on with flew false.
    pointerRefused: Boolean(options.pointerRefused),
    files: new Map(),
    dirs: new Set(),
    screenshots: new Map(),
    stdin: { jobs: [], index: 0, readyAt: 0, gaps: [], currentJob: null },
    stdout: "",
    stderr: "",
    currentJob: null,
    nextPid: options.firstPid ?? 4001,
    nextWindowNumber: options.firstWindowNumber ?? 101,
    zTop: 0,
    keys: [],
    pressed: [],
    enters: [],
    opens: [],
    tasks: [],
    pointerOps: [],
    panels: [],
    layers: [],
    images: [],
    unknown: [],
    kCFNull: null,
    // What a macOS call takes, in milliseconds: { AXUIElementCopyAttributeValue: 1, ... }. Without
    // it calls are free, and then nothing can happen between a look and the key after it.
    costs: options.costs ?? {},
    // true: every bound call is written down in order, as { at, name, what }.
    calls: options.calls ? [] : null,
    // Every program that came to the front, as [when, pid]: also one that was there for no time at all.
    fronts: [],
    // Functions this Mac doesn't have, such as GetFrontProcess one day.
    missing: new Set(options.missing ?? []),
    // SW20-53 switches for the self-check's tests: a bound spelling that gives nothing
    // ("id" or "void *"), a function that throws when called, and a cast that refuses.
    idNothing: new Set(options.idNothing ?? []),
    voidNothing: new Set(options.voidNothing ?? []),
    throws: new Set(options.throws ?? []),
    castFails: Boolean(options.castFails),
    // SW20-60: the helper died handing a raw pointer on; typed Refs this Mac refuses.
    crash: null,
    refFails: new Set(options.refFails ?? []),
    // How often the helper itself calls CFRelease/CFRetain: it must not, except the
    // one "compare: CFRelease on an id object" line.
    cfReleases: [],
    cfRetains: [],
    // SW20-60: what each CGEventCreateKeyboardEvent got as its source (the helper
    // must hand $(), the nil object, never a plain null).
    keyEventSources: [],
    // Functions bound with ObjC.bindFunction; real JXA hangs them on $ and returns undefined.
    bound: new Map(),
    // SW20-60: the signatures registered with ObjC.bindFunction, so a test can see
    // that the helper registered its own even for a name the bridge already had.
    boundSpecs: new Map(),
    // SW20-60: the bridge's own functions (raw results), made on first use.
    nativeFns: new Map(),
    // SW20-53: a bridged object let go of twice; counted, so a caught error still shows.
    doubleReleases: [],
    // Frameworks this Mac's ObjC.import refuses, such as a name macOS 26 dropped.
    failImports: options.failImports ?? [],
    // Frameworks ObjC.import loaded here; $.malloc and $.free arrive with "stdlib".
    imported: new Set(),
    workspacePid: undefined,
  };

  let inFront = null;
  Object.defineProperty(s, "frontPid", {
    get: () => inFront,
    set(pid) { if (pid !== inFront) s.fronts.push([s.now, pid]); inFront = pid; },
  });

  const defaultScreens = options.screens ?? [{ x: 0, y: 0, width: 1440, height: 900, scale: 1 }];
  s.screens = defaultScreens.map((screen, index) => ({
    x: screen.x ?? 0,
    y: screen.y ?? 0,
    width: screen.width ?? 1440,
    height: screen.height ?? 900,
    scale: screen.scale ?? 1,
    main: index === 0,
    name: screen.name ?? `Screen ${index + 1}`,
  }));
  s.kCFNull = makeHandle(null, { t: "NSNull" }, true);
  // The handle's world pointer is fixed up below, once world exists.
  s.home = options.home ?? "/Users/pretend";
  s.dirs.add("/Applications");
  s.dirs.add("/System").add("/System/Applications").add("/Applications/Utilities");
  s.dirs.add(s.home);

  let world = null;

  function schedule(at, fn) {
    const timer = { at: Math.max(s.now, at), seq: ++s.timerSeq, fn };
    s.timers.push(timer);
    return timer;
  }
  function runUntil(target) {
    if (!Number.isFinite(target)) throw new PretendError("runUntilDate: not a finite date");
    if (target <= s.now) return;
    if (target > s.startMs + s.maxVirtualMs) {
      throw new PretendError(`virtual clock passed ${s.maxVirtualMs} ms; a loop is probably waiting forever`, s.currentJob?.id ?? null);
    }
    for (;;) {
      let next = null;
      for (const timer of s.timers) {
        if (timer.at <= target && (!next || timer.at < next.at || (timer.at === next.at && timer.seq < next.seq))) next = timer;
      }
      if (!next) break;
      s.timers.splice(s.timers.indexOf(next), 1);
      s.now = Math.max(s.now, next.at);
      s.turns += 1;
      if (s.turns > s.maxTurns) {
        throw new PretendError(`turn limit ${s.maxTurns} reached; the helper is looping`, s.currentJob?.id ?? null);
      }
      next.fn();
    }
    s.now = target;
  }
  function advance(ms) {
    runUntil(s.now + Math.max(0, Number(ms) || 0));
  }

  function addApp(spec = {}) {
    const existing = spec.pid !== undefined ? s.apps.find((app) => app.pid === spec.pid) : null;
    if (existing) return existing;
    const name = String(spec.name ?? spec.program ?? `App${s.apps.length + 1}`);
    const pid = spec.pid ?? nextPid();
    const bundle = spec.bundle ?? `/Applications/${name}.app`;
    const binaryName = spec.binary ?? name;
    const app = {
      name,
      pid,
      bundle,
      bundleId: spec.bundleId ?? `com.pretend.${name.toLowerCase().replace(/[^a-z0-9]/g, "")}`,
      binary: spec.binary ?? binaryName,
      binaryPath: spec.binaryPath ?? `${bundle}/Contents/MacOS/${binaryName}`,
      activationPolicy: spec.activationPolicy ?? (spec.dockIcon === false ? 1 : 0),
      electron: Boolean(spec.electron),
      needsManualAccessibility: Boolean(spec.needsManualAccessibility),
      manualAccessibility: false,
      hung: Boolean(spec.hung),
      refusesFront: Boolean(spec.refusesFront),
      // From macOS 14 on, activateWithOptions of a program in the background may do nothing.
      refusesActivate: Boolean(spec.refusesActivate),
      jumpOnTouch: Boolean(spec.jumpOnTouch),
      takesFrontOnOpen: Boolean(spec.takesFrontOnOpen),
      minimiseNeedsFront: Boolean(spec.minimiseNeedsFront),
      running: spec.running !== false,
      installed: spec.installed !== false,
      onOpen: spec.onOpen ?? null,
      openDelay: spec.openDelay ?? null,
      axTimeoutSec: 6, // guess: Apple's AX default messaging timeout is about six seconds
      slowReadMs: Number(spec.slowReadMs) || 0, // a slow program: each AX call takes this long, then answers
      windows: [],
      mainWindowNumber: null,
      focusedWindowNumber: null,
      installedPath: bundle,
      ...spec,
    };
    app.running = spec.running !== false;
    app.installed = spec.installed !== false;
    app.windows = [];
    app.axTimeoutSec = 6;
    app.slowReadMs = Number(spec.slowReadMs) || 0;
    app.mainWindowNumber = null;
    app.focusedWindowNumber = null;
    app.manualAccessibility = false;
    app._spec = spec;
    s.apps.push(app);
    if (app.installed) {
      s.dirs.add(app.bundle).add(`${app.bundle}/Contents`).add(`${app.bundle}/Contents/MacOS`);
      s.files.set(app.binaryPath, "");
      if (app.electron) {
        s.dirs.add(`${app.bundle}/Contents/Frameworks`);
        s.dirs.add(`${app.bundle}/Contents/Frameworks/Electron Framework.framework`);
        s.files.set(`${app.bundle}/Contents/Frameworks/Electron Framework.framework/Electron Framework`, "");
      }
    }
    return app;
  }
  function findApp(which) {
    if (which && typeof which === "object") return which;
    const key = String(which ?? "");
    return s.apps.find((app) => app.name === key || app.bundleId === key || app.bundle === key || String(app.pid) === key) ?? null;
  }
  function nextPid() {
    while (s.apps.some((app) => app.pid === s.nextPid)) s.nextPid += 1;
    return s.nextPid++;
  }
  function appForPid(pid) {
    return s.apps.find((app) => app.running && app.pid === Number(pid)) ?? null;
  }
  function screenScaleAt(point) {
    for (const screen of s.screens) {
      if (point.x >= screen.x && point.x <= screen.x + screen.width &&
          point.y >= screen.y && point.y <= screen.y + screen.height) return screen.scale;
    }
    return s.screens[0].scale;
  }
  function screenFrame(screen) {
    // NSScreen.frame is in AppKit coordinates: origin bottom-left of the main screen. (Apple docs.)
    const mainHeight = s.screens[0].height;
    return {
      origin: { x: screen.x, y: mainHeight - (screen.y + screen.height) },
      size: { width: screen.width, height: screen.height },
    };
  }

  // ---- focus and front ----------------------------------------------------
  function setFront(pid, window = null) {
    const app = appForPid(pid);
    if (!app) { s.frontPid = null; return false; }
    if (app.refusesFront) return false;
    s.frontPid = app.pid;
    const ordered = app.windows.filter((w) => !w.closed && w.onDesktopNow()).sort((a, b) => b.z - a.z);
    const chosen = window && !window.closed ? window : (ordered[0] ?? app.windows.find((w) => !w.closed) ?? null);
    if (chosen) {
      app.mainWindowNumber = chosen.number;
      app.focusedWindowNumber = chosen.number;
      // An app's other windows keep their relative order but sit below its chosen window.
      for (const other of ordered.slice().reverse()) if (other !== chosen) other.z = ++s.zTop;
      chosen.z = ++s.zTop;
    }
    return true;
  }
  function frontApp() {
    return appForPid(s.frontPid);
  }
  function frontWindow() {
    const app = frontApp();
    if (!app) return null;
    const wins = app.windows.filter((w) => !w.closed && w.minimised === false && w.desktop === 0)
      .sort((a, b) => b.z - a.z);
    return wins[0] ?? null;
  }
  function focusedNodeOf(app) {
    if (!app) return null;
    const w = app.windows.find((win) => !win.closed && win.number === app.focusedWindowNumber) ??
      app.windows.find((win) => !win.closed && win.number === app.mainWindowNumber) ??
      app.windows.find((win) => !win.closed) ?? null;
    return w ? { window: w, node: w.focusedNode } : { window: null, node: null };
  }
  function focusNode(node, keyboard = true) {
    if (!node) return false;
    const w = node.w;
    w.focusedNode = node;
    // Focus set from outside stays inside its window: the program's keyboard stays where it is.
    if (keyboard) node.w.app.focusedWindowNumber = w.number;
    if (node.selection && node.text !== undefined) {
      const len = String(node.text).length;
      if (!node.selection || node.selection.location + node.selection.length > len) node.selection = { location: len, length: 0 };
    }
    return true;
  }

  // ---- control tree -------------------------------------------------------
  function buildNode(spec, w, parent) {
    const role = spec.role ?? ROLE_OF_KIND[String(spec.kind ?? "").toLowerCase()];
    if (!role) throw new PretendError(`window(): control without a known role: ${JSON.stringify(spec.kind)}`);
    const kind = spec.kind ?? role;
    const node = {
      kind,
      role,
      subrole: spec.subrole ?? (kind === "password" ? "AXSecureTextField" : ""),
      w,
      app: w.app,
      parent,
      spec,
      props: spec,
      children: [],
      place: Array.isArray(spec.place) ? spec.place.slice(0, 4).map(Number) : null,
      // SW20-64: title: null means the element has no AXTitle attribute (a real
      // NSTextField is like that); undefined keeps the old default.
      title: spec.title === null ? null : (spec.title ?? (kind === "static" || kind === "text" || kind === "heading" ? "" : (spec.name ?? ""))),
      description: spec.description ?? "",
      hint: spec.hint ?? "",
      domId: spec.domId ?? spec.key ?? "",
      identifier: spec.identifier ?? "",
      hidden: Boolean(spec.hidden),
      enabled: spec.enabled !== false,
      actionsOverride: Array.isArray(spec.actions) ? spec.actions.slice() : null,
      presses: 0,
      selection: { location: 0, length: 0 },
      text: "",
      value: null,
      shown: null,
      scroll: spec.scroll ?? 0,
      contentHeight: spec.contentHeight ?? null,
      fixed: Boolean(spec.fixed),
      area: null, // nearest scroll area ancestor (set after building)
      focused: false,
    };
    if (TEXT_KINDS.has(kind)) {
      node.text = String(spec.text ?? spec.value ?? "");
      node.shown = node.text;
      node.selection = { location: node.text.length, length: 0 };
      node.focusable = spec.focusable !== false;
      node.focusRefused = Boolean(spec.focusRefused);
      node.enterLeaves = spec.enterLeaves !== false;
      node.leaveDelayMs = spec.leaveDelayMs ?? 300;
      node.changeDelayMs = spec.changeDelayMs;
      node.ignoreSelectAll = Boolean(spec.ignoreSelectAll);
      node.rejectSet = Boolean(spec.rejectSet);
      node.ignoresSet = Boolean(spec.ignoresSet); // says yes to a new AXValue and keeps the old one
      node.addsAfter = String(spec.addsAfter ?? ""); // completes what is written, as an address bar does
      node.keepsText = Boolean(spec.keepsText); // says yes to every order to delete, and deletes nothing
      node.webEditor = Boolean(spec.webEditor);
      node.showDelayMs = spec.showDelayMs ?? 0;
      node.enterText = spec.enterText; // optional text the program submits instead of the box
    } else if (CHECK_KINDS.has(kind)) {
      const raw = spec.value ?? spec.checked ?? 0;
      node.checked = raw === "on" ? 1 : raw === "off" ? 0 : raw === "mixed" ? 2 : Number(raw) || 0;
      node.changeDelayMs = spec.changeDelayMs ?? 400;
      node.focusable = Boolean(spec.focusable);
    } else if (kind === "slider") {
      node.number = Number(spec.value ?? 0);
      node.min = Number(spec.min ?? 0);
      node.max = Number(spec.max ?? 100);
      node.focusable = Boolean(spec.focusable);
    } else if (kind === "tab") {
      node.selected = Boolean(spec.selected ?? false);
      node.focusable = Boolean(spec.selected);
    } else if (kind === "scrollbar") {
      node.focusable = false;
    } else if (kind === "scrollarea") {
      node.scroll = Number(spec.scroll ?? 0);
      node.contentHeight = Number(spec.contentHeight ?? spec.place?.[3] ?? 200);
      node.focusable = false;
    } else if (kind === "static" || kind === "text") {
      node.text = String(spec.name ?? spec.text ?? spec.value ?? "");
      node.focusable = false;
    } else if (kind === "heading") {
      node.focusable = false;
    } else {
      node.focusable = Boolean(spec.focusable);
    }
    if (spec.scrollIntoView !== undefined) node.scrollIntoView = spec.scrollIntoView;
    node.children = (spec.children ?? []).map((child) => buildNode(child, w, node));
    if (kind === "heading") {
      // A heading is a container of its words: AXHeading -> AXStaticText(AXValue). (Apple AX role.)
      const text = String(spec.name ?? spec.text ?? "");
      node.children.push(buildNode(
        { ...el("static", { name: text }), place: null }, w, node));
    }
    if (kind === "scrollarea" && spec.scrollbar) {
      node.scrollbarNode = buildNode(el("scrollbar", { place: null, fixed: true }), w, node);
      node.children.push(node.scrollbarNode);
    }
    return node;
  }
  function annotateAreas(node, area) {
    if (area && node !== area) node.area = area;
    for (const child of node.children) {
      if (child.role === "AXScrollBar") { child.area = area ?? node; continue; }
      annotateAreas(child, node.role === "AXScrollArea" ? node : area);
    }
  }
  function defaultSize(node) {
    switch (node.kind) {
      case "button": case "link": case "menu": case "tab": return [120, 32];
      case "check": case "radio": case "switch": return [220, 24];
      case "field": case "search": case "password": case "textarea": case "combo": return [320, 32];
      case "static": case "text": case "heading": return [300, 20];
      case "slider": return [220, 24];
      case "image": return [120, 80];
      case "scrollarea": return [500, 300];
      case "webarea": return [800, 600];
      case "group": case "toolbar": case "list": return [400, 200];
      default: return [160, 32];
    }
  }
  function layoutNode(node, cursor) {
    let placed = false;
    if (node.place) {
      placed = true;
      cursor.y = Math.max(cursor.y, node.place[1] + node.place[3] + 8);
    }
    if (node.kind === "scrollarea" && !node.place) {
      const [w, h] = defaultSize(node);
      node.place = [cursor.x, cursor.y, w, h];
      placed = true;
      cursor.y += h + 12;
    }
    if (!placed && node.children.length && node.kind !== "heading") {
      const inner = { x: cursor.x + 12, y: cursor.y + 12 };
      for (const child of node.children) layoutNode(child, inner);
      const xs = node.children.map((c) => c.place[0]);
      const ys = node.children.map((c) => c.place[1]);
      const xe = node.children.map((c) => c.place[0] + c.place[2]);
      const ye = node.children.map((c) => c.place[1] + c.place[3]);
      const x = Math.min(...xs) - 10;
      const y = Math.min(...ys) - 10;
      node.place = [x, y, Math.max(...xe) - x + 10, Math.max(...ye) - y + 10];
      cursor.y = Math.max(cursor.y, node.place[1] + node.place[3] + 8);
      return;
    }
    if (!placed) {
      const [w, h] = defaultSize(node);
      node.place = [cursor.x, cursor.y, w, h];
      cursor.y += h + 8;
    }
    if (node.children.length) {
      const inner = { x: node.place[0] + 12, y: node.place[1] + 12 };
      for (const child of node.children) layoutNode(child, inner);
      if (node.kind === "heading" || node.kind === "webarea" || node.kind === "scrollarea") {
        // children of these keep their own places; a heading's only child sits in the heading
        if (node.kind === "heading" && node.children[0]) {
          node.children[0].place = [node.place[0], node.place[1], Math.max(1, node.place[2]), Math.max(1, Math.min(node.place[3], 20))];
        }
        if (node.kind === "scrollarea") {
          // children of a scroll area are content positions: only place missing ones
          for (const child of node.children) if (!child.place) child.place = [node.place[0] + 12, node.place[1] + 12, 200, 24];
        }
      } else {
        for (const child of node.children) {
          if (child.place[0] + child.place[2] > node.place[0] + node.place[2]) {
            node.place[2] = child.place[0] + child.place[2] - node.place[0] + 10;
          }
          if (child.place[1] + child.place[3] > node.place[1] + node.place[3]) {
            node.place[3] = child.place[1] + child.place[3] - node.place[1] + 10;
          }
        }
      }
    }
  }
  function allNodes(w) {
    const out = [];
    const walk = (node) => { out.push(node); for (const child of node.children) walk(child); };
    for (const child of w.children) walk(child);
    return out;
  }

  // ---- windows ------------------------------------------------------------
  function syncWindowGeometry(w) {
    w.points = [w.at[0], w.at[1], w.size[0], w.size[1]];
    w.place = [
      Math.round(w.points[0] * w.scale), Math.round(w.points[1] * w.scale),
      Math.round(w.points[2] * w.scale), Math.round(w.points[3] * w.scale),
    ];
  }
  function addWindow(spec = {}) {
    let app = spec.app ? findApp(spec.app) : (spec.program ? findApp(spec.program) : null);
    if (!app) app = addApp({ name: spec.program ?? spec.app?.name ?? `App${s.apps.length + 1}`, ...(spec.appSpec ?? {}), running: true });
    const number = spec.number ?? s.nextWindowNumber++;
    const at = Array.isArray(spec.at) ? spec.at.slice(0, 2).map(Number) : [100 + 24 * (s.windows.length % 8), 80 + 24 * (s.windows.length % 8)];
    const size = Array.isArray(spec.size) ? spec.size.slice(0, 2).map(Number) : [800, 600];
    const center = { x: at[0] + size[0] / 2, y: at[1] + size[1] / 2 };
    const w = {
      number,
      app,
      pid: app.pid,
      title: spec.title ?? app.name,
      at,
      size,
      points: [at[0], at[1], size[0], size[1]],
      place: [0, 0, 0, 0],
      scale: spec.scale ?? screenScaleAt(center),
      screenScale: spec.scale ?? screenScaleAt(center),
      minimised: Boolean(spec.minimised),
      desktop: Number(spec.desktop ?? 0),
      layer: Number(spec.layer ?? 0),
      closed: false,
      main: false,
      z: ++s.zTop,
      children: [],
      focusedNode: null,
      openTarget: spec.openTarget ?? null,
      openArgs: spec.openArgs ?? null,
      visibleChildren: false,
    };
    w.onDesktopNow = () => w.desktop === 0 && !w.closed;
    syncWindowGeometry(w);
    w.children = (spec.children ?? []).map((child) => buildNode(child, w, null));
    for (const child of w.children) annotateAreas(child, null);
    const cursor = { x: 20, y: 20 };
    for (const child of w.children) layoutNode(child, cursor);
    s.windows.push(w);
    app.windows.push(w);
    if (app.mainWindowNumber === null) app.mainWindowNumber = number;
    if (app.focusedWindowNumber === null) app.focusedWindowNumber = number;
    app.running = true;
    if (spec.front !== false) setFront(app.pid, w);
    else if (!s.frontPid) s.frontPid = app.pid;
    return w;
  }
  function removeWindow(w) {
    w.closed = true;
    const app = w.app;
    app.windows = app.windows.filter((win) => win !== w);
    if (app.mainWindowNumber === w.number) {
      const next = app.windows.slice().sort((a, b) => b.z - a.z)[0];
      app.mainWindowNumber = next ? next.number : null;
    }
    if (app.focusedWindowNumber === w.number) {
      const next = app.windows.slice().sort((a, b) => b.z - a.z)[0];
      app.focusedWindowNumber = next ? next.number : null;
    }
    if (s.frontPid === app.pid && !app.windows.some((win) => !win.closed && win.desktop === 0 && !win.minimised)) {
      const next = s.windows.filter((win) => !win.closed && win.desktop === 0 && !win.minimised && win.layer === 0 && win.app.activationPolicy === 0)
        .sort((a, b) => b.z - a.z)[0];
      s.frontPid = next ? next.pid : null;
    }
  }

  // Visible (onscreen) on the current desktop: layer 0, not minimised, desktop 0.
  function onscreenWindows() {
    return s.windows.filter((w) => !w.closed && w.desktop === 0 && !w.minimised && w.layer === 0 && w.app.running)
      .sort((a, b) => b.z - a.z);
  }
  function offscreenWindows() {
    return s.windows.filter((w) => !w.closed && !(w.desktop === 0 && !w.minimised && w.layer === 0) && w.layer === 0)
      .sort((a, b) => b.z - a.z);
  }

  // ---- nodes in scroll areas ---------------------------------------------
  function scrollMax(area) {
    return Math.max(0, (area.contentHeight ?? area.place[3]) - area.place[3]);
  }
  function nodeVisibleInArea(node) {
    if (node.fixed) return true;
    const area = node.area;
    if (!area || node === area) return true;
    const y = node.place[1] - area.scroll;
    return y + node.place[3] > area.place[1] + 1 && y < area.place[1] + area.place[3] - 1;
  }
  function effectivePlace(node) {
    const place = node.place.slice();
    if (node.area && !node.fixed && node !== node.area) place[1] -= node.area.scroll;
    return place;
  }
  function scrollAreaTo(area, scroll) {
    area.scroll = Math.max(0, Math.min(scrollMax(area), Math.round(scroll)));
    return area.scroll;
  }

  // ---- text editing through keys ------------------------------------------
  function nodeText(node) {
    return node.text ?? "";
  }
  function scheduleShow(node, text) {
    const delay = Number(node.showDelayMs) || 0;
    if (delay <= 0) { node.shown = text; return; }
    schedule(s.now + delay, () => { if (node.text === text || node.shown !== text) node.shown = node.text; });
  }
  function replaceText(node, text) {
    const before = node.text;
    node.text = text;
    if (node.webEditor) node.shown = text;
    else scheduleShow(node, text);
    const len = text.length;
    node.selection = { location: len, length: 0 };
    return before;
  }
  function deleteSelection(node) {
    const text = node.text;
    let { location, length } = node.selection ?? { location: text.length, length: 0 };
    if (length > 0) {
      const next = text.slice(0, location) + text.slice(location + length);
      replaceText(node, next);
      node.selection = { location, length: 0 };
      return next;
    }
    return text;
  }
  function typeInto(world2, app, node, text) {
    const before = node.text;
    const { location, length } = node.selection ?? { location: node.text.length, length: 0 };
    // What the program adds stays selected, so the next letter writes over it, as in an address bar.
    const added = node.addsAfter ?? "";
    const next = node.text.slice(0, location) + text + added + node.text.slice(location + length);
    replaceText(node, next);
    node.selection = { location: location + text.length, length: added.length };
    s.events.push({ at: s.now, kind: "type", pid: app.pid, node, text, before, after: next });
    return next;
  }
  function keyDown(world2, app, node, keyCode, flags) {
    const CMD = 1 << 20;
    const text = node ? node.text ?? "" : "";
    if (keyCode === 55 || keyCode === 56 || keyCode === 58 || keyCode === 59) return; // modifiers alone
    if (!node) { s.events.push({ at: s.now, kind: "key-nowhere", pid: app.pid, keyCode, flags }); return; }
    if (keyCode === 0 && (flags & CMD)) {
      if (!node.ignoreSelectAll) node.selection = { location: 0, length: text.length };
      else node.selection = { location: 0, length: 0 };
      s.events.push({ at: s.now, kind: "key", pid: app.pid, node, keyCode, flags, name: "mod+a" });
      return;
    }
    if (keyCode === 37 && (flags & CMD)) { s.events.push({ at: s.now, kind: "key", pid: app.pid, node, keyCode, flags, name: "mod+l" }); return; }
    switch (keyCode) {
      case 36: { // return
        submitField(world2, app, node);
        s.events.push({ at: s.now, kind: "key", pid: app.pid, node, keyCode, flags, name: "enter" });
        return;
      }
      case 51: { // delete (backspace)
        if (node.keepsText) {
          // The key arrives and changes nothing.
        } else if ((node.selection?.length ?? 0) > 0) {
          deleteSelection(node);
        } else {
          const at = Math.min(node.selection?.location ?? text.length, text.length);
          if (at > 0) {
            const next = text.slice(0, at - 1) + text.slice(at);
            node.text = next;
            if (node.webEditor) node.shown = next; else scheduleShow(node, next);
            node.selection = { location: at - 1, length: 0 };
          }
        }
        s.events.push({ at: s.now, kind: "key", pid: app.pid, node, keyCode, flags, name: "backspace" });
        return;
      }
      case 117: { // forward delete
        if ((node.selection?.length ?? 0) > 0) {
          deleteSelection(node);
        } else {
          const at = node.selection?.location ?? text.length;
          if (at < text.length) {
            const next = text.slice(0, at) + text.slice(at + 1);
            node.text = next;
            if (node.webEditor) node.shown = next; else scheduleShow(node, next);
            node.selection = { location: at, length: 0 };
          }
        }
        s.events.push({ at: s.now, kind: "key", pid: app.pid, node, keyCode, flags, name: "delete" });
        return;
      }
      case 49: { // space
        const next = text.slice(0, node.selection.location) + " " + text.slice(node.selection.location + node.selection.length);
        replaceText(node, next);
        node.selection = { location: (node.selection?.location ?? 0) + 1, length: 0 };
        s.events.push({ at: s.now, kind: "key", pid: app.pid, node, keyCode, flags, name: "space" });
        return;
      }
      case 123: case 124: case 115: case 119: case 125: case 126: {
        const len = text.length;
        let loc = node.selection?.location ?? len;
        if (keyCode === 123) loc = Math.max(0, loc - 1);
        if (keyCode === 124) loc = Math.min(len, loc + 1);
        if (keyCode === 115) loc = 0;
        if (keyCode === 119) loc = len;
        node.selection = { location: loc, length: 0 };
        s.events.push({ at: s.now, kind: "key", pid: app.pid, node, keyCode, flags, name: `arrow-${keyCode}` });
        return;
      }
      case 48: { // tab: the helper only sends shift+tab; moving focus is not modelled (kept as accepted)
        s.events.push({ at: s.now, kind: "key", pid: app.pid, node, keyCode, flags, name: "tab" });
        return;
      }
      case 53: { // escape
        s.events.push({ at: s.now, kind: "key", pid: app.pid, node, keyCode, flags, name: "escape" });
        return;
      }
      default: {
        // Printable US key code without a chord: insert the key's character.
        const chars = { 0: "a", 1: "s", 2: "d", 3: "f", 4: "h", 5: "g", 6: "z", 7: "x", 8: "c", 9: "v", 11: "b", 12: "q", 13: "w", 14: "e", 15: "r", 16: "y", 17: "t", 18: "1", 19: "2", 20: "3", 21: "4", 22: "6", 23: "5", 24: "=", 25: "9", 26: "7", 27: "-", 28: "8", 29: "0", 30: "]", 31: "o", 32: "u", 33: "[", 34: "i", 35: "p", 37: "l", 38: "j", 39: "'", 40: "k", 41: ";", 42: "\\", 43: ",", 44: "/", 45: "n", 46: "m", 47: "." };
        if (!(flags & CMD) && chars[keyCode] !== undefined) typeInto(world2, app, node, chars[keyCode]);
        s.events.push({ at: s.now, kind: "key", pid: app.pid, node, keyCode, flags });
      }
    }
  }
  function submitField(world2, app, node) {
    if (!node || !TEXT_KINDS.has(node.kind)) return false;
    const pageText = node.webEditor ? node.text : node.text;
    const visible = node.webEditor ? node.shown : node.shown;
    // A web editor's page has its own buffer: AXValue from outside only changes the visible
    // text, so Enter sends nothing until keys reached the page. (The page is the source of truth.)
    const sends = node.webEditor ? (pageText !== "" && pageText === visible) : (pageText !== "");
    const text = node.enterText ?? pageText;
    s.enters.push({ at: s.now, pid: app.pid, node, text: pageText, sent: sends, webEditor: node.webEditor });
    if (sends && typeof node.props.onEnter === "function") {
      try { node.props.onEnter(node, text, world2); } catch (error) { s.events.push({ at: s.now, kind: "onEnter-error", error: String(error?.message || error) }); }
    }
    if (sends && node.enterLeaves !== false) {
      const delay = node.leaveDelayMs ?? 300;
      const submitted = node.webEditor ? node.text : node.text;
      schedule(s.now + delay, () => {
        if (node.text === submitted) {
          node.text = "";
          node.shown = "";
          node.selection = { location: 0, length: 0 };
          s.events.push({ at: s.now, kind: "left", pid: app.pid, node });
        }
      });
    }
    return sends;
  }
  function onKeyEvent(world2, app, node, keyCode, down, flags) {
    if (!down) return;
    s.keys.push({ at: s.now, pid: app.pid, node, keyCode, flags });
    if (app.jumpOnTouch) setFront(app.pid);
    keyDown(world2, app, node, keyCode, flags);
  }
  function onUnicode(world2, app, node, text, down) {
    if (!down || !text) return;
    s.keys.push({ at: s.now, pid: app.pid, node, text });
    if (app.jumpOnTouch) setFront(app.pid);
    if (!node || !TEXT_KINDS.has(node.kind)) {
      s.events.push({ at: s.now, kind: "type-nowhere", pid: app.pid, text });
      return;
    }
    typeInto(world2, app, node, text);
  }

  // ---- the pointer panel's paint objects ----------------------------------
  function pointerState() {
    return s.pointer ?? { active: false, layers: [], panels: [], snapshots: [] };
  }
  function newestPanel() {
    for (let index = s.panels.length - 1; index >= 0; index -= 1) if (!s.panels[index].closed) return s.panels[index];
    return s.panels[s.panels.length - 1] ?? null;
  }
  function record(op, panel, layer, value) {
    s.pointerOps.push({ at: s.now, op, panel: panel?.id ?? null, layer: layer?.id ?? null, value });
  }

  // ---- launching programs (NSTask) ---------------------------------------
  function driverAppFor(path) {
    for (const app of s.apps) {
      if (path === app.binaryPath || path === app.bundle || path === `${app.bundle}/Contents/MacOS/${app.binary}`) return app;
      if (path.endsWith(`/${app.binary}`) && path.includes(app.bundle)) return app;
    }
    return null;
  }
  function openWindowFor(app, context) {
    if (typeof app.onOpen === "function") {
      const result = app.onOpen(world, app, context);
      if (result && result.number) return result;
      return app.windows.slice().sort((a, b) => b.z - a.z)[0] ?? null;
    }
    const spec = app._spec?.window ?? {};
    return addWindow({
      app,
      title: context.target ? String(context.target) : (spec.title ?? app.name),
      at: spec.at ?? [160 + 24 * (app.windows.length), 120 + 24 * (app.windows.length)],
      size: spec.size ?? [900, 640],
      front: false,
      openTarget: context.target ?? null,
      openArgs: context.args ?? [],
      children: spec.children ?? [],
    });
  }
  function launchApp(world2, app, context) {
    const wasRunning = app.running;
    if (!wasRunning) app.running = true;
    const delay = wasRunning ? (app.openDelay ?? 800) : (app.openDelay ?? 200);
    // For `open` of a program that already runs, --args are ignored (the running process sees the open event).
    const args = wasRunning && context.ignoreArgs ? [] : (context.args ?? []);
    const target = context.target ?? null;
    const spec = {
      at: s.now + delay,
      app: app.name,
      context: { ...context, args, target, again: wasRunning, binary: Boolean(context.binary) },
    };
    s.events.push({ at: s.now, kind: "launch", app: app.name, wasRunning, delay, args, target });
    schedule(s.now + delay, () => {
      const window = openWindowFor(app, spec.context);
      if (window) { window.openArgs = args; window.openTarget = target; }
      if (!wasRunning && app.takesFrontOnOpen) setFront(app.pid, window ?? null);
    });
    return delay;
  }
  function runCommand(world2, path, argv) {
    const args = Array.isArray(argv) ? argv.map(String) : [];
    const task = { at: s.now, path, args, exit: 0 };
    s.tasks.push(task);
    if (path === "/usr/bin/open") {
      let bundlePath = null;
      let newInstance = false;
      const positional = [];
      let appArgs = [];
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === "--args") { appArgs = args.slice(index + 1); break; }
        if ((arg === "-a" || arg === "-b") && index + 1 < args.length) { bundlePath = args[index + 1]; index += 1; }
        else if (arg === "-g" || arg === "-W") { /* flags */ }
        else if (arg === "-n") newInstance = true;
        else positional.push(arg);
      }
      const app = bundlePath
        ? s.apps.find((candidate) => candidate.installed && (candidate.bundle === bundlePath || candidate.name === bundlePath || candidate.bundleId === bundlePath || candidate.bundle.replace(/\.app$/, "") === bundlePath.replace(/\.app$/, "")))
        : driverAppFor(args[0]);
      if (!app || !app.installed) { task.exit = 1; return task; }
      // macOS `open`: positional arguments are documents handed to the program.
      // What follows --args is the program's own argv, and it reaches only a program
      // that is just starting. A program that already runs ignores --args: a
      // document opens in a new window, switches after --args reach nothing, and
      // with no document the running program simply stays as it is.
      const target = positional.length ? positional[0] : null;
      const openArgs = appArgs.filter((arg) => arg.startsWith("-"));
      if (newInstance) openArgs.push("-n");
      if (app.running && !target && !newInstance) {
        task.exit = 0;
        return task;
      }
      launchApp(world2, app, { mode: "open", args: openArgs, target, again: app.running, ignoreArgs: !newInstance });
      task.exit = 0;
      return task;
    }
    if (path === "/usr/sbin/screencapture") {
      const numberArg = args.find((arg) => arg.startsWith("-l"));
      const file = args.filter((arg) => !arg.startsWith("-"))[args.filter((arg) => !arg.startsWith("-")).length - 1];
      const number = numberArg ? Number(numberArg.slice(2)) : null;
      const window = s.windows.find((w) => w.number === number && !w.closed);
      if (!s.screenRecording || !window || !file) { task.exit = 1; return task; }
      const width = Math.max(1, Math.round(window.points[2] * window.scale));
      const height = Math.max(1, Math.round(window.points[3] * window.scale));
      try {
        writeFileSync(file, makePng(width, height));
        s.screenshots.set(file, { width, height });
        task.exit = 0;
      } catch (_) { task.exit = 1; }
      return task;
    }
    const app = driverAppFor(path);
    if (app) {
      const target = args.find((arg) => !arg.startsWith("-")) ?? null;
      launchApp(world2, app, { mode: "binary", args: args.slice(), target, again: app.running, binary: true });
      task.exit = 0;
      return task;
    }
    task.exit = 127;
    return task;
  }

  world = {
    state: s,
    // clock
    now() { return s.now; },
    el,
    at(ms, fn) { return schedule(Number(ms), fn); },
    after(ms, fn) { return schedule(s.now + Number(ms), fn); },
    advance(ms) { advance(ms); },
    runUntil(target) { runUntil(target); },
    turns() { return s.turns; },
    // apps and windows
    addApp,
    app(which) { return findApp(which); },
    addWindow,
    window(spec) { return addWindow(spec); },
    closeWindow(w) { removeWindow(w); },
    moveWindow(w, dx, dy) {
      w.at[0] += Number(dx); w.at[1] += Number(dy);
      syncWindowGeometry(w);
    },
    resizeWindow(w, width, height) {
      w.size[0] = Number(width); w.size[1] = Number(height);
      syncWindowGeometry(w);
    },
    moveControl(node, dx, dy) {
      const shift = (n) => {
        n.place[0] += Number(dx); n.place[1] += Number(dy);
        for (const child of n.children) if (!(n.kind === "scrollarea")) shift(child);
      };
      shift(node);
    },
    setMinimised(w, yes) { w.minimised = Boolean(yes); },
    setDesktop(w, desktop) { w.desktop = Number(desktop); },
    setFront(pid, window = null) { return setFront(pid, window); },
    focus(node) { return focusNode(node); },
    // the user acts: with a click or with a key, which macOS tells apart. "switch" is Cmd+Tab: Cmd
    // is held for 0.12 seconds, and the program comes to the front when it is let go.
    // With window: that very window of the program. Then it has the keyboard, too.
    userActs(pid = null, { input = true, window = null } = {}) {
      if (input === "switch") {
        s.modifiers = 1 << 20;
        s.lastInputAt = s.now;
        schedule(s.now + 120, () => { s.modifiers = 0; world.userActs(pid, { input: "key", window }); });
        return;
      }
      if (pid !== null && pid !== undefined) {
        const app = appForPid(pid);
        if (app && !app.refusesFront) setFront(app.pid, window);
        else if (app) s.frontPid = app.pid;
        if (app && window) app.focusedWindowNumber = window.number;
      }
      if (input) s.lastInputAt = s.now;
      if (input === "click" || input === true) s.lastClickAt = s.now;
    },
    touchInput(pid = null) { world.userActs(pid, { input: true }); },
    // files
    touch(path) { s.files.set(String(path), ""); },
    remove(path) { s.files.delete(String(path)); },
    writeFile(path, content = "") { s.files.set(String(path), String(content)); },
    // lookups used by tests
    byId(id) {
      const match = /^w:(\d+):(\d+)$/.exec(String(id ?? ""));
      if (!match) return null;
      return s.windows.find((w) => w.number === Number(match[1]) && w.pid === Number(match[2])) ?? null;
    },
    windowId(w) { return `w:${w.number}:${w.pid}`; },
    node(w, selector) {
      const nodes = allNodes(w);
      if (typeof selector === "number") return nodes[selector] ?? null;
      if (typeof selector === "string") return nodes.find((n) => n.props.key === selector || n.props.name === selector || n.title === selector || n.domId === selector) ?? null;
      return null;
    },
    nodes(w) { return allNodes(w); },
    frontPid() { return s.frontPid; },
    frontWindow() { return frontWindow(); },
    panel() { return newestPanel(); },
    screenAt(point) { return screenScaleAt(point); },
    // internal helpers shared with the bridge (not test API)
    _internal: {
      schedule, runUntil, advance, appForPid, addApp, setFront, focusedNodeOf, focusNode,
      onTop: () => ++s.zTop, onKeyEvent, onUnicode, submitField, scrollAreaTo, scrollMax, effectivePlace, nodeVisibleInArea,
      runCommand, launchApp, onscreenWindows, offscreenWindows, screenFrame, screenScaleAt,
      newestPanel, record, openWindowFor, allNodes, syncWindowGeometry, replaceText,
      xattrGet: null, xattrSet: null, performAction: null,
    },
  };
  world._world = world;
  s.kCFNull = makeHandle(world, { t: "NSNull" }, true);

  if (options.apps) for (const app of options.apps) addApp(app);
  for (const windowSpec of options.windows ?? []) addWindow(windowSpec);
  return world;
}

// A tiny solid-colour PNG (real bytes) so the helper's ImageIO path reads real dimensions.
export function makePng(width, height, rgb = [245, 245, 245]) {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const row = Buffer.alloc(1 + w * 3);
  row[0] = 0;
  for (let x = 0; x < w; x += 1) { row[1 + x * 3] = rgb[0]; row[2 + x * 3] = rgb[1]; row[3 + x * 3] = rgb[2]; }
  const raw = Buffer.alloc(row.length * h);
  for (let y = 0; y < h; y += 1) row.copy(raw, y * row.length);
  const chunk = (type, data) => {
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32 ? zlib.crc32(body) >>> 0 : crc32(body), 0);
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 1 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ===========================================================================
// Accessibility: AXUIElement trees, attributes, actions
// ===========================================================================
const AX_OK = 0;
const AX_FAILURE = -25200;
const AX_CANNOT_COMPLETE = -25204;
const AX_ATTRIBUTE_UNSUPPORTED = -25205;
const AX_ACTION_UNSUPPORTED = -25206;
const AX_NO_VALUE = -25212;

const strTarget = (value) => ({ t: "NSString", value: String(value) });
const numTarget = (value) => ({ t: "NSNumber", value: Number(value), bool: false });
const boolTarget = (value) => ({ t: "NSNumber", value: Boolean(value), bool: true });
const arrTarget = (items) => ({ t: "NSArray", items });
const dictTarget = (entries) => ({ t: "NSDictionary", entries });
const pointTarget = (x, y) => ({ t: "CGPoint", x: Number(x), y: Number(y) });
const sizeTarget = (width, height) => ({ t: "CGSize", width: Number(width), height: Number(height) });

function nullTarget(world) { return targetOf(world.state.kCFNull); }
function outHandle(world, target) {
  if (target === null || target === undefined) return null;
  if (target === nullTarget(world)) return world.state.kCFNull;
  return makeHandle(world, target, true);
}

function axAppTarget(app) { return { t: "AXUIElement", kind: "app", app }; }
function axWindowTarget(win) { return { t: "AXUIElement", kind: "window", win }; }
function axNodeTarget(node) { return { t: "AXUIElement", kind: "node", node }; }
function axAppOf(el) {
  if (!el || el.t !== "AXUIElement") return null;
  if (el.kind === "app") return el.app;
  if (el.kind === "window") return el.win.app;
  if (el.kind === "node") return el.node.app;
  return null;
}
function axElement(world, handle) {
  const target = targetOf(handle);
  if (target && target.t === "AXUIElement") return target;
  if (target && target.t === "AXUIElementRef") return target.el;
  return null;
}

// Apple: AXUIElementCopyAttributeValue returns kAXErrorCannotComplete when the app does not
// answer within its messaging timeout. The helper sets that timeout to 0.25 s.
function axHung(world, el) {
  const app = axAppOf(el);
  if (app && app.hung) {
    world._internal.advance(app.axTimeoutSec * 1000);
    return true;
  }
  return false;
}

// A slow program is alive: the call answers, after `slowReadMs` have passed.
function axSlow(world, el) {
  const app = axAppOf(el);
  const ms = app ? Number(app.slowReadMs) || 0 : 0;
  if (ms > 0) world._internal.advance(ms);
}

function nodeHidden(world, node) {
  if (node.hidden) return true;
  if (node.area && node !== node.area && !node.fixed) return !world._internal.nodeVisibleInArea(node);
  return false;
}
function nodeFocused(node) {
  const app = node.app;
  return app.running && node.w.app === app && app.focusedWindowNumber === node.w.number && node.w.focusedNode === node;
}
function nodeAxPosition(world, node) {
  const w = node.w;
  const place = world._internal.effectivePlace(node);
  return {
    x: w.points[0] + place[0] / w.scale,
    y: w.points[1] + place[1] / w.scale,
    width: place[2] / w.scale,
    height: place[3] / w.scale,
  };
}
function axValueTarget(kind, value) { return { t: "AXValue", kind, value }; }

function windowChildren(world, w) {
  return w.children.filter((node) => {
    if (node.kind === "webarea" && node.app.needsManualAccessibility && !node.app.manualAccessibility) return false;
    return true;
  });
}

function nodeActions(world, node) {
  if (node.actionsOverride) return node.actionsOverride.slice();
  let list;
  if (TEXT_KINDS.has(node.kind)) list = node.props.confirm === false ? [] : ["AXConfirm"];
  else if (node.kind === "scrollarea") list = ["AXScrollToVisible"];
  else list = (DEFAULT_ACTIONS[node.role] ?? []).slice();
  if (node.area && node.scrollIntoView !== false && node.kind !== "scrollarea" && node.kind !== "scrollbar") {
    if (!list.includes("AXScrollToVisible")) list.push("AXScrollToVisible");
  }
  if (node.kind === "scrollbar") list = [];
  return list;
}

function nodeValueTarget(world, node) {
  if (node.kind === "static" || node.kind === "text") return strTarget(node.text);
  if (TEXT_KINDS.has(node.kind)) {
    if (node.role === "AXTextField" && node.subrole === "AXSecureTextField") {
      // Apple's secure text fields expose bullets through AXValue; the words never leave the field.
      return strTarget("•".repeat(String(node.text ?? "").length));
    }
    return strTarget(node.shown ?? node.text ?? "");
  }
  if (CHECK_KINDS.has(node.kind)) return numTarget(node.checked);
  if (node.kind === "slider") return numTarget(node.number);
  if (node.kind === "scrollbar") {
    const area = node.area;
    const max = area ? world._internal.scrollMax(area) : 0;
    return numTarget(area && max > 0 ? area.scroll / max : 0);
  }
  if (node.kind === "tab") return null;
  return null;
}

function axAttribute(world, el, name) {
  if (!el || el.t !== "AXUIElement") return { code: AX_FAILURE, target: null };
  if (axHung(world, el)) return { code: AX_CANNOT_COMPLETE, target: null };
  const s = world.state;
  const ok = (target) => ({ code: AX_OK, target });
  const none = { code: AX_NO_VALUE, target: null };
  if (el.kind === "app") {
    const app = el.app;
    switch (name) {
      case "AXRole": return ok(strTarget("AXApplication"));
      case "AXTitle": return ok(strTarget(app.name));
      case "AXWindows": {
        const wins = app.windows.filter((w) => !w.closed).sort((a, b) => b.z - a.z);
        return ok(arrTarget(wins.map(axWindowTarget)));
      }
      case "AXMainWindow": {
        const main = app.windows.find((w) => !w.closed && w.number === app.mainWindowNumber) ??
          app.windows.filter((w) => !w.closed).sort((a, b) => b.z - a.z)[0];
        return main ? ok(axWindowTarget(main)) : none;
      }
      case "AXFocusedWindow": {
        const win = app.windows.find((w) => !w.closed && w.number === app.focusedWindowNumber) ??
          app.windows.find((w) => !w.closed && w.number === app.mainWindowNumber);
        return win ? ok(axWindowTarget(win)) : none;
      }
      case "AXFocusedUIElement": {
        const { node } = world._internal.focusedNodeOf(app);
        return ok(node ? axNodeTarget(node) : nullTarget(world));
      }
      case "AXFrontmost": return ok(numTarget(s.frontPid === app.pid ? 1 : 0));
      case "AXPosition": return none;
      case "AXSize": return none;
      default: return { code: AX_ATTRIBUTE_UNSUPPORTED, target: null };
    }
  }
  if (el.kind === "window") {
    const w = el.win;
    const app = w.app;
    switch (name) {
      case "AXRole": return ok(strTarget("AXWindow"));
      case "AXSubrole": return ok(strTarget("AXStandardWindow"));
      case "AXTitle": return ok(strTarget(w.title));
      case "AXWindowNumber": return ok(numTarget(w.number));
      case "AXMinimized": return ok(numTarget(w.minimised ? 1 : 0));
      case "AXMain": return ok(numTarget(app.mainWindowNumber === w.number ? 1 : 0));
      case "AXFocused": return ok(numTarget(s.frontPid === app.pid && app.focusedWindowNumber === w.number ? 1 : 0));
      case "AXPosition": return ok(axValueTarget("CGPoint", { x: w.points[0], y: w.points[1] }));
      case "AXSize": return ok(axValueTarget("CGSize", { width: w.points[2], height: w.points[3] }));
      case "AXChildren": return ok(arrTarget(windowChildren(world, w).map(axNodeTarget)));
      case "AXVisibleChildren": {
        const visible = w.visibleChildren || (app.electron && app.manualAccessibility) || Boolean(w.props?.visibleChildren);
        return visible ? ok(arrTarget(windowChildren(world, w).map(axNodeTarget))) : none;
      }
      default: return { code: AX_ATTRIBUTE_UNSUPPORTED, target: null };
    }
  }
  const node = el.node;
  const w = node.w;
  switch (name) {
    case "AXRole": return ok(strTarget(node.role));
    case "AXSubrole": return node.subrole ? ok(strTarget(node.subrole)) : none;
    case "AXHidden": return ok(numTarget(nodeHidden(world, node) ? 1 : 0));
    case "AXEnabled": return ok(numTarget(node.enabled ? 1 : 0));
    case "AXTitle": return node.title === null ? none : ok(strTarget(node.title ?? ""));
    case "AXDescription": return node.description ? ok(strTarget(node.description)) : none;
    case "AXPlaceholderValue": return node.hint ? ok(strTarget(node.hint)) : none;
    case "AXDOMIdentifier": return node.domId ? ok(strTarget(node.domId)) : none;
    case "AXIdentifier": return node.identifier ? ok(strTarget(node.identifier)) : none;
    case "AXPosition": {
      const p = nodeAxPosition(world, node);
      return ok(axValueTarget("CGPoint", { x: p.x, y: p.y }));
    }
    case "AXSize": {
      const p = world._internal.effectivePlace(node);
      return ok(axValueTarget("CGSize", { width: p[2] / w.scale, height: p[3] / w.scale }));
    }
    case "AXFocused": return ok(numTarget(nodeFocused(node) ? 1 : 0));
    case "AXValue": {
      // SW20-25: a read that can't be answered: an error, kCFNull, or no value at all. A real ""
      // is still a string target (the node's own text).
      if (node.valueError) return { code: AX_FAILURE, target: null };
      if (node.valueNull) return { code: AX_OK, target: nullTarget(world) };
      if (node.valueNone) return { code: AX_NO_VALUE, target: null };
      const value = nodeValueTarget(world, node);
      return value ? ok(value) : none;
    }
    case "AXSelected": {
      if (node.kind === "tab") return ok(numTarget(node.selected ? 1 : 0));
      if (CHECK_KINDS.has(node.kind)) return ok(numTarget(node.checked === 1 ? 1 : 0));
      if (node.kind === "combo") return none;
      return none;
    }
    case "AXExpanded": return node.kind === "combo" ? ok(numTarget(0)) : none;
    case "AXMinValue": return node.kind === "slider" ? ok(numTarget(node.min)) : (node.kind === "scrollbar" ? ok(numTarget(0)) : none);
    case "AXMaxValue": return node.kind === "slider" ? ok(numTarget(node.max)) : (node.kind === "scrollbar" ? ok(numTarget(1)) : none);
    case "AXSelectedTextRange": {
      if (!TEXT_KINDS.has(node.kind)) return none;
      const sel = node.selection ?? { location: 0, length: 0 };
      return ok(axValueTarget("CFRange", { location: sel.location, length: sel.length }));
    }
    case "AXChildren": {
      if (!node.children.length) return ok(arrTarget([]));
      return ok(arrTarget(node.children.map(axNodeTarget)));
    }
    case "AXVisibleChildren": return none;
    default: return { code: AX_ATTRIBUTE_UNSUPPORTED, target: null };
  }
}

// What ObjC.unwrap does to an NSNumber: boolean for numberWithBoolean, number otherwise.
function unwrapNumberTarget(target) {
  if (!target || target.t !== "NSNumber") return null;
  return target.bool ? Boolean(target.value) : Number(target.value);
}

function plainValue(world, value) {
  const target = isHandle(value) ? targetOf(value) : (value && typeof value === "object" && value.t ? value : null);
  if (target) {
    if (target.t === "NSString") return target.value;
    if (target.t === "NSNumber") return unwrapNumberTarget(target);
    if (target.t === "NSNull") return null;
    if (target.t === "NSURL") return target.path;
    if (target.t === "AXValue") return target.value;
    if (target.t === "AXUIElement" || target.t === "AXValue") return isHandle(value) ? value : makeHandle(world, target, true);
    return target;
  }
  return value;
}
function plainStringValue(world, value) {
  const target = isHandle(value) ? targetOf(value) : (value && typeof value === "object" && value.t ? value : null);
  if (target) {
    if (target.t === "NSString") return target.value;
    if (target.t === "NSNumber") return String(unwrapNumberTarget(target));
    if (target.t === "NSURL") return target.path;
  }
  if (value === null || value === undefined) return "";
  return String(value);
}

function performAction(world, el, action) {
  if (!el || el.t !== "AXUIElement") return AX_FAILURE;
  if (axHung(world, el)) return AX_CANNOT_COMPLETE;
  const s = world.state;
  if (el.kind === "app") {
    if (action === "AXRaise") {
      if (el.app.refusesFront) return AX_FAILURE;
      world._internal.setFront(el.app.pid);
      return AX_OK;
    }
    return AX_ACTION_UNSUPPORTED;
  }
  if (el.kind === "window") {
    if (action === "AXRaise") {
      if (el.win.app.refusesFront || el.win.desktop !== 0) return AX_FAILURE;
      // On top, but the keyboard stays where it was: it follows AXMain.
      if (el.win.app.raiseOnlyOrders) { el.win.z = world._internal.onTop(); return AX_OK; }
      world._internal.setFront(el.win.app.pid, el.win);
      return AX_OK;
    }
    return AX_ACTION_UNSUPPORTED;
  }
  const node = el.node;
  if (!nodeActions(world, node).includes(action)) return AX_ACTION_UNSUPPORTED;
  const app = node.app;
  if (action === "AXScrollToVisible") {
    if (node.kind === "scrollarea") { world._internal.scrollAreaTo(node, 0); return AX_OK; }
    const area = node.area;
    if (area) world._internal.scrollAreaTo(area, node.place[1] - area.place[1] - 4);
    return AX_OK;
  }
  if (action === "AXIncrement" || action === "AXDecrement") {
    if (node.kind !== "slider") return AX_ACTION_UNSUPPORTED;
    const step = Number(node.props.step ?? 1) || 1;
    const delta = action === "AXIncrement" ? step : -step;
    node.number = Math.max(node.min, Math.min(node.max, node.number + delta));
    node.presses += 1;
    s.events.push({ at: s.now, kind: "slider", node, value: node.number, action });
    if (app.jumpOnTouch) world._internal.setFront(app.pid);
    if (typeof node.props.onValue === "function") node.props.onValue(node, node.number, world);
    return AX_OK;
  }
  if (action === "AXConfirm") {
    if (!TEXT_KINDS.has(node.kind)) return AX_ACTION_UNSUPPORTED;
    if (!nodeFocused(node)) return AX_FAILURE; // an unfocused field cannot confirm (no Enter is sent)
    world._internal.submitField(world, app, node);
    if (app.jumpOnTouch) world._internal.setFront(app.pid);
    return AX_OK;
  }
  if (action === "AXPress" || action === "AXPick") {
    if (!node.enabled) return AX_FAILURE;
    if (app.jumpOnTouch) world._internal.setFront(app.pid);
    node.presses += 1;
    s.pressed.push({ at: s.now, node, action, pid: app.pid });
    s.events.push({ at: s.now, kind: "press", node, action, pid: app.pid });
    if (CHECK_KINDS.has(node.kind)) {
      // A tick box shows the new state only after a moment (the helper must wait, up to seeMs).
      const delay = Number(node.changeDelayMs ?? 400) || 0;
      const before = node.checked;
      world._internal.schedule(s.now + delay, () => {
        if (node.w.closed) return;
        let next;
        if (node.kind === "radio") {
          next = before === 1 ? 1 : 1;
          if (okSibling(node)) for (const sib of node.parent ? node.parent.children : node.w.children) {
            if (sib !== node && sib.kind === "radio" && sameRadioGroup(node, sib)) sib.checked = 0;
          }
        } else {
          next = before === 1 ? 0 : before === 2 ? 1 : 1;
        }
        node.checked = next;
        s.events.push({ at: s.now, kind: "tick", node, from: before, to: next });
        if (typeof node.props.onChange === "function") node.props.onChange(node, next, world);
      });
      return AX_OK;
    }
    if (node.kind === "tab") {
      const delay = Number(node.changeDelayMs ?? 0) || 0;
      world._internal.schedule(s.now + delay, () => {
        for (const sib of node.parent ? node.parent.children : node.w.children) {
          if (sib !== node && sib.kind === "tab") sib.selected = false;
        }
        node.selected = true;
        s.events.push({ at: s.now, kind: "select-tab", node });
      });
      return AX_OK;
    }
    if (TEXT_KINDS.has(node.kind)) {
      if (node.focusable !== false && !node.focusRefused) world._internal.focusNode(node);
      if (typeof node.props.onPress === "function") node.props.onPress(node, world);
      return AX_OK;
    }
    if (typeof node.props.onPress === "function") node.props.onPress(node, world);
    return AX_OK;
  }
  return AX_ACTION_UNSUPPORTED;
}
function okSibling(node) { return true; }
function sameRadioGroup(a, b) {
  if (a.props.group !== undefined || b.props.group !== undefined) return a.props.group === b.props.group;
  return a.parent === b.parent;
}

function setAttribute(world, el, name, value) {
  if (!el || el.t !== "AXUIElement") return AX_FAILURE;
  if (axHung(world, el)) return AX_CANNOT_COMPLETE;
  const s = world.state;
  const plain = plainValue(world, value);
  if (el.kind === "app") {
    const app = el.app;
    if (name === "AXFrontmost") {
      if (plain) {
        if (app.refusesFront) return AX_FAILURE;
        world._internal.setFront(app.pid);
      }
      return AX_OK;
    }
    if (name === "AXManualAccessibility") {
      if (plain) app.manualAccessibility = true;
      return AX_OK;
    }
    if (name === "AXEnhancedUserInterface") return AX_OK;
    return AX_ATTRIBUTE_UNSUPPORTED;
  }
  if (el.kind === "window") {
    const w = el.win;
    const app = w.app;
    if (w.closed) return AX_FAILURE;
    switch (name) {
      case "AXMinimized": {
        const yes = Boolean(plain);
        if (!yes) {
          if (w.desktop !== 0) return AX_FAILURE;
          if (app.minimiseNeedsFront) {
            if (app.refusesFront) return AX_FAILURE;
            world._internal.setFront(app.pid, w);
            w.minimised = false;
          } else {
            w.minimised = false;
            // a window opened behind all others: lowest of the on-screen windows (Apple: it comes back where it was)
            const lowest = s.windows.filter((x) => !x.closed && x !== w).reduce((min, x) => Math.min(min, x.z), s.zTop);
            w.z = lowest - 1;
            if (s.frontPid === null) s.frontPid = app.pid;
          }
        } else {
          w.minimised = true;
          if (s.frontPid === app.pid) {
            const other = app.windows.filter((x) => !x.closed && x !== w && x.desktop === 0 && !x.minimised).sort((a, b) => b.z - a.z)[0];
            if (other) world._internal.setFront(app.pid, other);
            else {
              const next = s.windows.filter((x) => !x.closed && x.app !== app && x.desktop === 0 && !x.minimised && x.layer === 0 && x.app.activationPolicy === 0).sort((a, b) => b.z - a.z)[0];
              s.frontPid = next ? next.pid : null;
            }
          }
        }
        return AX_OK;
      }
      case "AXMain": {
        if (plain) app.mainWindowNumber = w.number;
        if (plain && s.frontPid === app.pid) app.focusedWindowNumber = w.number;
        return AX_OK;
      }
      case "AXFocused": return AX_OK;
      case "AXPosition": {
        const p = plain;
        if (p && typeof p === "object" && Number.isFinite(Number(p.x))) {
          w.at[0] = Number(p.x); w.at[1] = Number(p.y);
          world._internal.syncWindowGeometry(w);
          return AX_OK;
        }
        return AX_FAILURE;
      }
      case "AXSize": {
        const p = plain;
        if (p && typeof p === "object" && Number.isFinite(Number(p.width))) {
          w.size[0] = Number(p.width); w.size[1] = Number(p.height);
          world._internal.syncWindowGeometry(w);
          return AX_OK;
        }
        return AX_FAILURE;
      }
      default: return AX_ATTRIBUTE_UNSUPPORTED;
    }
  }
  const node = el.node;
  const app = node.app;
  switch (name) {
    case "AXFocused": {
      if (plain) {
        if (node.focusable === false) return AX_FAILURE;
        if (!node.focusRefused) world._internal.focusNode(node, false);
      } else if (nodeFocused(node)) {
        node.w.focusedNode = null;
      }
      return AX_OK;
    }
    case "AXValue": {
      if (TEXT_KINDS.has(node.kind)) {
        if (node.rejectSet) return AX_FAILURE;
        if (node.role === "AXTextField" && node.subrole === "AXSecureTextField") return AX_FAILURE;
        if (node.ignoresSet) return AX_OK;
        const text = String(plain ?? "") + (node.addsAfter ?? "");
        if (node.webEditor) {
          // A page editor's words live in the page: setting AXValue shows them, the page does not see them.
          node.shown = text;
        } else {
          node.text = text;
          node.shown = text;
        }
        const len = text.length;
        node.selection = { location: len, length: 0 };
        s.events.push({ at: s.now, kind: "set-value", node, text, webEditor: node.webEditor });
        return AX_OK;
      }
      if (CHECK_KINDS.has(node.kind)) {
        const raw = typeof plain === "boolean" ? (plain ? 1 : 0) : Number(plain);
        node.checked = raw === 2 ? 2 : raw === 1 ? 1 : 0;
        return AX_OK;
      }
      if (node.kind === "slider") {
        node.number = Math.max(node.min, Math.min(node.max, Number(plain) || 0));
        return AX_OK;
      }
      if (node.kind === "scrollbar") {
        const area = node.area;
        if (!area) return AX_FAILURE;
        const fraction = Math.max(0, Math.min(1, Number(plain) || 0));
        world._internal.scrollAreaTo(area, fraction * world._internal.scrollMax(area));
        return AX_OK;
      }
      return AX_ATTRIBUTE_UNSUPPORTED;
    }
    case "AXSelectedText": {
      // Writes over what is selected. A page's own editor doesn't offer it.
      if (!TEXT_KINDS.has(node.kind) || node.webEditor) return AX_ATTRIBUTE_UNSUPPORTED;
      if (node.keepsText) return AX_OK;
      const { location, length } = node.selection ?? { location: node.text.length, length: 0 };
      world._internal.replaceText(node, node.text.slice(0, location) + String(plain ?? "") + node.text.slice(location + length));
      node.selection = { location: location + String(plain ?? "").length, length: 0 };
      s.events.push({ at: s.now, kind: "set-selected", node, text: String(plain ?? "") });
      return AX_OK;
    }
    case "AXSelectedTextRange": {
      if (!TEXT_KINDS.has(node.kind)) return AX_ATTRIBUTE_UNSUPPORTED;
      const sel = plain;
      if (!sel || !Number.isFinite(Number(sel.location))) return AX_FAILURE;
      node.selection = { location: Number(sel.location), length: Number(sel.length) || 0 };
      return AX_OK;
    }
    case "AXSelected": {
      if (node.kind === "tab") {
        if (plain) {
          for (const sib of node.parent ? node.parent.children : node.w.children) {
            if (sib !== node && sib.kind === "tab") sib.selected = false;
          }
          node.selected = true;
        } else node.selected = false;
        return AX_OK;
      }
      if (CHECK_KINDS.has(node.kind)) { node.checked = plain ? 1 : 0; return AX_OK; }
      return AX_ATTRIBUTE_UNSUPPORTED;
    }
    case "AXHidden": {
      if (plain) node.hidden = true;
      else if (node.area && !node.fixed) node.hidden = false;
      return AX_OK;
    }
    case "AXEnabled": {
      if (plain) node.enabled = true;
      else if (node.area && !node.fixed) node.enabled = false;
      return AX_OK;
    }
    default: return AX_ATTRIBUTE_UNSUPPORTED;
  }
}

// ===========================================================================
// CoreGraphics events and Carbon keyboard layout
// ===========================================================================
const US_KEY_CHARS = {
  0: "a", 1: "s", 2: "d", 3: "f", 4: "h", 5: "g", 6: "z", 7: "x", 8: "c", 9: "v",
  11: "b", 12: "q", 13: "w", 14: "e", 15: "r", 16: "y", 17: "t", 18: "1", 19: "2",
  20: "3", 21: "4", 22: "6", 23: "5", 24: "=", 25: "9", 26: "7", 27: "-", 28: "8",
  29: "0", 30: "]", 31: "o", 32: "u", 33: "[", 34: "i", 35: "p", 37: "l", 38: "j",
  39: "'", 40: "k", 41: ";", 42: "\\", 43: ",", 44: "/", 45: "n", 46: "m", 47: ".",
  49: " ", 50: "`",
};

function deliverEvent(world, app, event) {
  if (!app || !event) return;
  const s = world.state;
  if (app.hung) { s.events.push({ at: s.now, kind: "event-to-hung", pid: app.pid }); return; }
  if (!app.running) return;
  const { node } = world._internal.focusedNodeOf(app);
  if (event.unicode !== null && event.unicode !== undefined) {
    world._internal.onUnicode(world, app, node, event.unicode, event.down);
  } else {
    world._internal.onKeyEvent(world, app, node, event.keyCode, event.down, event.flags);
  }
}

function sameTarget(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.t !== b.t) return false;
  if (a.t === "NSString") return a.value === b.value;
  if (a.t === "NSNumber") return a.value === b.value;
  if (a.t === "NSNull") return true;
  if (a.t === "AXUIElement") {
    if (a.kind !== b.kind) return false;
    if (a.kind === "app") return a.app === b.app;
    if (a.kind === "window") return a.win === b.win;
    if (a.kind === "node") return a.node === b.node;
  }
  if (a.t === "AXValue") return a.kind === b.kind && JSON.stringify(a.value) === JSON.stringify(b.value);
  return false;
}

const C_FUNCTIONS = {
  // poll(2): waits for one of the fds. Only stdin (fd 0) is modelled; the helper polls with timeout 0.
  poll(world, args) {
    const fds = targetOf(args[0]);
    let ready = 0;
    if (fds && fds.t === "Malloc") {
      const bytes = fds.bytes;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const nfds = Number(args[1]) || 1;
      for (let i = 0; i < nfds; i += 1) {
        const fd = view.getInt32(i * 8, true);
        const events = view.getInt16(i * 8 + 4, true);
        if (fd === 0 && (events & 1)) {
          const s = world.state;
          if (s.stdin.index >= s.stdin.jobs.length) ready += 1;
          else if (s.now >= s.stdin.readyAt) ready += 1;
        }
      }
    }
    return ready;
  },
  // SW20-66: on macOS, but not offered by the bridge by itself; the helper has to
  // bind it with ObjC.bindFunction, or $.CGPreflightScreenCaptureAccess is undefined.
  CGPreflightScreenCaptureAccess(world) { return world.state.screenRecording; },
  CGSessionCopyCurrentDictionary(world) {
    // Apple: a CFDictionary with key CGSSessionScreenIsLocked (CFBoolean) for the login session.
    return dictTarget({ CGSSessionScreenIsLocked: boolTarget(world.state.locked) });
  },
  CGWindowListCopyWindowInfo(world, args) {
    const s = world.state;
    const option = Number(args[0]) || 0;
    const onscreenOnly = Boolean(option & 1);
    const onscreen = world._internal.onscreenWindows();
    const real = onscreenOnly ? onscreen : [...onscreen, ...world._internal.offscreenWindows()];
    const entriesFor = (w, isOnscreen) => {
      const entries = {
        kCGWindowNumber: numTarget(w.number),
        kCGWindowOwnerPID: numTarget(w.pid),
        kCGWindowOwnerName: strTarget(w.app.name),
        kCGWindowLayer: numTarget(w.layer),
        kCGWindowBounds: dictTarget({
          X: numTarget(w.points[0]), Y: numTarget(w.points[1]),
          Width: numTarget(w.points[2]), Height: numTarget(w.points[3]),
        }),
        kCGWindowAlpha: numTarget(1),
        kCGWindowSharingState: numTarget(1),
        kCGWindowStoreType: numTarget(1),
        kCGWindowMemoryUsage: numTarget(1),
      };
      // SW20-62: Apple's CGWindow.h: "If the key is not present, then the window is
      // not ordered on screen." It is there, as true, only for an on-screen window.
      if (isOnscreen) entries.kCGWindowIsOnscreen = boolTarget(true);
      // Apple: without Screen Recording permission, kCGWindowName is simply not there.
      if (s.screenRecording) entries.kCGWindowName = strTarget(w.title);
      return dictTarget(entries);
    };
    if (onscreenOnly) return arrTarget(real.map((w) => entriesFor(w, true)));
    // SW20-62: every program has one invisible layer-0 window before its real one.
    // It is not ordered on screen (no kCGWindowIsOnscreen), so it used to steal
    // inFront from the real window; its bounds are empty so windows never lists it.
    const out = [];
    const seenPids = new Set();
    let hidden = 0;
    for (const w of real) {
      if (!seenPids.has(w.pid)) {
        seenPids.add(w.pid);
        hidden += 1;
        out.push(dictTarget({
          kCGWindowNumber: numTarget(900000 + hidden),
          kCGWindowOwnerPID: numTarget(w.pid),
          kCGWindowOwnerName: strTarget(w.app.name),
          kCGWindowLayer: numTarget(0),
          kCGWindowBounds: dictTarget({ X: numTarget(0), Y: numTarget(0), Width: numTarget(0), Height: numTarget(0) }),
          kCGWindowAlpha: numTarget(0),
          kCGWindowSharingState: numTarget(0),
        }));
      }
      out.push(entriesFor(w, w.desktop === 0 && !w.minimised && !w.closed));
    }
    return arrTarget(out);
  },
  IsSecureEventInputEnabled(world) { return world.state.secureInput; },
  // Apple: seconds since the last event of that type, or a large value if none ever came.
  // 1 to 4 are the clicks: left and right, down and up.
  CGEventSourceSecondsSinceLastEventType(world, args) {
    const clicks = [1, 2, 3, 4].includes(Number(args[1]));
    return Math.max(0, (world.state.now - (clicks ? world.state.lastClickAt : world.state.lastInputAt)) / 1000);
  },
  // The keys that are held right now: 1 << 20 is Cmd.
  CGEventSourceFlagsState(world) { return world.state.modifiers; },
  CGEventCreateKeyboardEvent(world, args) {
    const source = targetOf(args[0]);
    world.state.keyEventSources.push(source && source.t ? source.t : String(args[0]));
    return { t: "CGEvent", keyCode: Number(args[1]) || 0, down: Boolean(args[2]), flags: 0, unicode: null };
  },
  CGEventSetFlags(world, args) {
    const event = targetOf(args[0]);
    if (event && event.t === "CGEvent") event.flags = Number(args[1]) || 0;
  },
  CGEventKeyboardSetUnicodeString(world, args) {
    const event = targetOf(args[0]);
    const length = Number(args[1]) || 0;
    const buffer = targetOf(args[2]);
    if (!event || event.t !== "CGEvent" || !buffer || !buffer.bytes) return;
    let text = "";
    for (let i = 0; i < length; i += 1) {
      const unit = buffer.bytes[i * 2] | (buffer.bytes[i * 2 + 1] << 8);
      text += String.fromCharCode(unit);
    }
    event.unicode = text;
  },
  // Reads back what CGEventKeyboardSetUnicodeString put into the event.
  CGEventKeyboardGetUnicodeString(world, args) {
    const event = targetOf(args[0]);
    const maxLength = Number(args[1]) || 0;
    const count = args[2];
    const buffer = targetOf(args[3]);
    if (!event || event.t !== "CGEvent" || !buffer || !buffer.bytes) {
      if (count && typeof count === "object") count[0] = 0;
      return;
    }
    const text = String(event.unicode ?? "");
    const length = Math.min(maxLength, text.length);
    for (let i = 0; i < length; i += 1) {
      const unit = text.charCodeAt(i);
      buffer.bytes[i * 2] = unit & 255;
      buffer.bytes[i * 2 + 1] = (unit >> 8) & 255;
    }
    if (count && typeof count === "object") count[0] = length;
  },
  // Asks the system itself, so it is always up to date. The number of a process says nothing about its pid.
  GetFrontProcess(world, args) {
    const app = world._internal.appForPid(world.state.frontPid);
    if (!app) return -600; // procNotFound
    args[0][0] = app.pid * 4096 + 1;
    return 0;
  },
  GetProcessPID(world, args) {
    const app = world.state.apps.find((one) => one.running && one.pid * 4096 + 1 === Number(args[0][0]));
    if (!app) return -600;
    args[1][0] = app.pid;
    return 0;
  },
  CGEventPostToPid(world, args) {
    const app = world._internal.appForPid(Number(args[0]));
    const event = targetOf(args[1]);
    if (event && event.t === "CGEvent") deliverEvent(world, app, event);
  },
  // kCGHIDEventTap = 0: the event goes to the frontmost program.
  CGEventPost(world, args) {
    const app = world._internal.appForPid(world.state.frontPid);
    const event = targetOf(args[1]);
    world.state.events.push({ at: world.state.now, kind: "to-whoever-is-in-front", pid: app?.pid ?? null });
    if (event && event.t === "CGEvent") deliverEvent(world, app, event);
  },
  CFRelease(world, args) {
    // SW20-60: the helper itself must not call this on an object; the one
    // "compare: CFRelease on an id object" line is recorded here.
    world.state.cfReleases.push(targetOf(args[0])?.t ?? "?");
  },
  CFMakeCollectable(world, args) {
    return targetOf(args[0]) ?? null;
  },
  CFRetain(world, args) {
    world.state.cfRetains.push(targetOf(args[0])?.t ?? "?");
    const target = targetOf(args[0]);
    return target ?? null;
  },
  CFEqual(world, args) {
    return sameTarget(targetOf(args[0]), targetOf(args[1]));
  },
  CFArrayGetCount(world, args) {
    const target = targetOf(args[0]);
    if (!target) return 0;
    if (target.t === "NSArray" || target.t === "NSMutableArray") return target.items.length;
    return 0;
  },
  CFArrayGetValueAtIndex(world, args) {
    const target = targetOf(args[0]);
    const index = Number(args[1]) || 0;
    if (!target || (target.t !== "NSArray" && target.t !== "NSMutableArray")) return null;
    return target.items[index] ?? null;
  },
  CFDataGetBytePtr(world, args) {
    const target = targetOf(args[0]);
    if (!target || !target.bytes) return null;
    return { t: "CFDataPtr", bytes: target.bytes };
  },
  AXUIElementCreateApplication(world, args) {
    const app = world._internal.appForPid(Number(args[0]));
    return app ? axAppTarget(app) : null;
  },
  AXUIElementGetPid(world, args) {
    const el = axElement(world, args[0]);
    const out = args[1];
    const app = axAppOf(el);
    if (out && typeof out === "object") out[0] = app ? app.pid : 0;
    return app ? AX_OK : AX_FAILURE;
  },
  AXUIElementCopyAttributeValue(world, args) {
    const el = axElement(world, args[0]);
    const name = plainStringValue(world, args[1]);
    const out = args[2];
    if (!out || typeof out !== "object") return AX_FAILURE;
    axSlow(world, el);
    const result = axAttribute(world, el, name);
    if (result.code === AX_OK) out[0] = outHandle(world, result.target);
    return result.code;
  },
  AXUIElementCopyMultipleAttributeValues(world, args) {
    const el = axElement(world, args[0]);
    const out = args[3];
    if (!out || typeof out !== "object") return AX_FAILURE;
    axSlow(world, el);
    if (axHung(world, el)) return AX_CANNOT_COMPLETE;
    const keysTarget = targetOf(args[1]);
    const keys = keysTarget?.items ? keysTarget.items : Array.isArray(args[1]) ? args[1] : [];
    const values = keys.map((key) => {
      const result = axAttribute(world, el, plainStringValue(world, key));
      // SW20-64: for an attribute that is not there, CopyMultipleAttributeValues
      // puts an AXValueRef of type kAXValueAXErrorType into its place (Apple's
      // AXUIElement.h); ObjC.unwrap of it is an NSObject and String() says
      // "[object NSObject]". It is not: kCFNull is only for a real null value.
      return result.code === AX_OK ? result.target : { t: "AXError", code: result.code };
    });
    out[0] = makeHandle(world, arrTarget(values), true);
    return AX_OK;
  },
  AXUIElementSetAttributeValue(world, args) {
    const el = axElement(world, args[0]);
    const name = plainStringValue(world, args[1]);
    axSlow(world, el);
    return setAttribute(world, el, name, args[2]);
  },
  AXUIElementPerformAction(world, args) {
    const el = axElement(world, args[0]);
    const action = plainStringValue(world, args[1]);
    axSlow(world, el);
    return performAction(world, el, action);
  },
  AXUIElementCopyActionNames(world, args) {
    const el = axElement(world, args[0]);
    const out = args[1];
    if (!out || typeof out !== "object") return AX_FAILURE;
    if (!el) return AX_FAILURE;
    axSlow(world, el);
    if (axHung(world, el)) return AX_CANNOT_COMPLETE;
    let names = [];
    if (el.kind === "node") names = nodeActions(world, el.node);
    else if (el.kind === "window") names = ["AXRaise"];
    else names = ["AXRaise"];
    out[0] = makeHandle(world, arrTarget(names.map(strTarget)), true);
    return AX_OK;
  },
  AXUIElementSetMessagingTimeout(world, args) {
    const el = axElement(world, args[0]);
    const app = axAppOf(el);
    if (app) app.axTimeoutSec = Number(args[1]) || 0;
    return AX_OK;
  },
  AXValueGetValue(world, args) {
    const value = targetOf(args[0]);
    const type = Number(args[1]);
    const ref = args[2];
    if (!value || value.t !== "AXValue" || !ref || typeof ref !== "object") return false;
    // SW20-62: on a real Mac the call answers true but leaves Ref("CGPoint") (and
    // CGSize, CFRange) empty. The helper reads the value's description instead.
    if (type === 1 && value.kind === "CGPoint") return true;
    if (type === 2 && value.kind === "CGSize") return true;
    if (type === 4 && value.kind === "CFRange") return true;
    if (type === 3 && value.kind === "CGRect") return true;
    return false;
  },
  AXValueCreate(world, args) {
    const type = Number(args[0]);
    const ref = args[1];
    // SW20-64: a Ref("CFRange") that JavaScript filled arrives as 0,0 on a real
    // Mac; only the bytes of an NSData (handed over as its raw "void *") carry
    // the numbers. A Ref struct is read as its empty (zero) memory.
    const target = isHandle(ref) ? targetOf(ref) : null;
    if (type === 4) {
      let location = 0, length = 0;
      if (target && target.bytes && target.bytes.length >= 16) {
        const view = new DataView(target.bytes.buffer, target.bytes.byteOffset, target.bytes.byteLength);
        location = Number(view.getBigInt64(0, true));
        length = Number(view.getBigInt64(8, true));
      }
      return axValueTarget("CFRange", { location, length });
    }
    if (type === 1) return axValueTarget("CGPoint", { x: 0, y: 0 });
    if (type === 2) return axValueTarget("CGSize", { width: 0, height: 0 });
    if (type === 3) return axValueTarget("CGRect", { origin: { x: 0, y: 0 }, size: { width: 0, height: 0 } });
    return null;
  },
  AXIsProcessTrusted(world) { return world.state.trusted; },
  // SW20-60: stdlib's malloc/free are C functions like any other: the helper
  // binds them ("void *" / "void"), it does not read $.malloc directly.
  malloc(world, args) {
    return { t: "Malloc", bytes: new Uint8Array(Math.max(0, Number(args[0]) || 0)) };
  },
  free(world, args) {
    const target = targetOf(args[0]);
    if (!target || target.t !== "Malloc") throw new PretendError("free: not a buffer from malloc");
  },
  TISCopyCurrentKeyboardLayoutInputSource(world) { return { t: "TISSource", layout: "US" }; },
  TISGetInputSourceProperty(world, args) {
    return { t: "CFData", bytes: Buffer.from(US_KEY_LAYOUT_NAME, "utf8") };
  },
  LMGetKbdType(world) { return 40; }, // ANSI
  UCKeyTranslate(world, args) {
    const code = Number(args[1]) || 0;
    const dead = args[6];
    const length = args[8];
    const character = args[9];
    const text = US_KEY_CHARS[code] ?? "";
    if (dead && typeof dead === "object") dead[0] = 0;
    if (length && typeof length === "object") length[0] = text ? 1 : 0;
    if (character && typeof character === "object") character[0] = text ? text.charCodeAt(0) : 0;
    return 0;
  },
};
const US_KEY_LAYOUT_NAME = "US keyboard layout (pretend Mac)";

// ===========================================================================
// What ObjC.unwrap / deepUnwrap do
// ===========================================================================
function unwrapTarget(world, target, deep, seen = new Set()) {
  if (!target) return null;
  switch (target.t) {
    case "NSString": return target.value;
    case "NSNumber": return unwrapNumberTarget(target);
    case "NSNull": return null;
    case "NSDate": return new Date(target.ms);
    case "NSURL": return target.path; // guess: JXA unwraps an NSURL to its string
    case "NSArray":
    case "NSMutableArray": {
      if (seen.has(target)) return [];
      seen.add(target);
      return target.items.map((item) => {
        if (!deep && item && (item.t === "NSArray" || item.t === "NSMutableArray" || item.t === "NSDictionary" || item.t === "NSMutableDictionary" || item.t === "AXUIElement")) {
          return makeHandle(world, item, true);
        }
        return unwrapTarget(world, item, deep, seen);
      });
    }
    case "NSDictionary":
    case "NSMutableDictionary": {
      const entries = target.entries ?? (target.map ? Object.fromEntries([...target.map.entries()].map(([k, v]) => [k, v])) : {});
      const out = {};
      for (const [key, value] of Object.entries(entries)) {
        if (!deep && value && typeof value === "object" && value.t && value.t !== "NSString" && value.t !== "NSNumber" && value.t !== "NSNull") {
          out[key] = makeHandle(world, value, true);
        } else out[key] = unwrapTarget(world, value, deep, seen);
      }
      return out;
    }
    case "AXValue": return { kind: target.kind, value: target.value };
    case "AXError": return { toString() { return "[object NSObject]"; } };
    default: return makeHandle(world, target, true);
  }
}

function unwrapBridge(world, value, deep) {
  if (!isHandle(value)) return value;
  if (!value[BRIDGED]) {
    throw new PretendError(
      `ObjC.${deep ? "deepUnwrap" : "unwrap"}: a void * pointer is not an ObjC object; ` +
      `bind the function result as "id" or use ObjC.castRefToObject`);
  }
  return unwrapTarget(world, targetOf(value), Boolean(deep));
}

// ===========================================================================
// Members: properties and methods on the bridged objects
// ===========================================================================
const METHOD_NAMES = {
  NSString: ["dataUsingEncoding", "isEqualToString", "stringByAppendingString", "UTF8String"],
  NSMutableArray: ["addObject", "objectAtIndex", "addObjectsFromArray"],
  NSArray: ["objectAtIndex", "containsObject"],
  NSMutableDictionary: ["setObjectForKey", "setValueForKey", "objectForKey", "removeObjectForKey"],
  NSDictionary: ["objectForKey"],
  NSDate: ["timeIntervalSinceDate"],
  NSRunLoop: ["runUntilDate", "runModeBeforeDate"],
  NSFileHandle: ["writeData"],
  NSFileManager: ["fileExistsAtPath", "isExecutableFileAtPath", "contentsOfDirectoryAtPathError", "removeItemAtPathError"],
  NSWorkspace: ["URLForApplicationWithBundleIdentifier", "openURL", "launchApplication"],
  NSRunningApplication: ["activateWithOptions"],
  NSTask: ["setLaunchPath", "setArguments", "setCurrentDirectoryPath", "setEnvironment", "setStandardOutput", "setStandardError"],
  NSPanel: ["setFloatingPanel", "setOpaque", "setBackgroundColor", "setHasShadow", "setIgnoresMouseEvents", "setHidesOnDeactivate", "setReleasedWhenClosed", "setSharingType", "setLevel", "setCollectionBehavior", "setAlphaValue", "setFrameOrigin", "setFrame", "orderWindowRelativeTo", "orderOut", "setTitle", "setStyleMask", "makeKeyAndOrderFront", "setFrameTopLeftPoint"],
  NSView: ["setWantsLayer", "addSubview", "setFrame", "setAlphaValue"],
  CALayer: ["setContents", "setFrame", "setBounds", "setPosition", "setOpacity", "setCornerRadius", "setBorderWidth", "setBorderColor", "setBackgroundColor", "addSublayer", "setAffineTransform", "setTransform", "setAnchorPoint", "setHidden", "setMasksToBounds", "setZPosition", "setShadowOpacity", "setShadowRadius"],
  NSImage: [],
  NSBezierPath: ["moveToPoint", "lineToPoint", "setLineWidth", "curveToPointControlPoint1ControlPoint2"],
  NSColor: [],
  NSFont: [],
  NSAttributedString: ["drawAtPoint", "drawInRect"],
  NSApplication: ["setActivationPolicy", "activateIgnoringOtherApps"],
  NSURL: [],
  NSNumber: [],
  NSData: ["writeToFileAtomically"],
  NSBitmapImageRep: [],
  NSEvent: ["charactersByApplyingModifiers"],
  CGImageSource: [],
  NSButton: [],
  NSScreen: [],
  CABasicAnimation: ["setDuration", "setFromValue", "setToValue", "setBeginTime", "setTimingFunction", "setRemovedOnCompletion", "setFillMode"],
};

function findAppByPidOrName(world, which) {
  const s = world.state;
  if (which && typeof which === "object") return which;
  const key = String(which ?? "");
  return s.apps.find((app) => app.name === key || app.bundleId === key || app.bundle === key || String(app.pid) === key) ?? null;
}

function worldFileExists(world, rawPath) {
  const s = world.state;
  const path = String(plainStringValue(world, rawPath));
  return s.files.has(path) || s.dirs.has(path);
}

function stdinData(world) {
  const s = world.state;
  const stdin = s.stdin;
  if (stdin.index >= stdin.jobs.length) return makeHandle(world, { t: "NSData", bytes: Buffer.alloc(0) }, true);
  // A blocking read waits for the next line: time moves on until it is there. (The
  // helper normally polls first and only reads when a job is ready; where poll(2)
  // is missing it reads straight away, and this is what the read does then.)
  if (s.now < stdin.readyAt) world._internal.runUntil(stdin.readyAt);
  const line = stdin.jobs[stdin.index];
  let info = { index: stdin.index, id: null, mode: null };
  try {
    const job = JSON.parse(line);
    info = { index: stdin.index, id: job?.id ?? null, mode: job?.mode ?? null };
  } catch (_) { /* malformed jobs are delivered as they are */ }
  s.currentJob = info;
  stdin.currentJob = info;
  stdin.index += 1;
  if (stdin.index < stdin.jobs.length) stdin.readyAt = s.now + (stdin.gaps[stdin.index] ?? 0);
  return makeHandle(world, { t: "NSData", bytes: Buffer.from(line + "\n", "utf8") }, true);
}

function plainKey(world, key) {
  if (isHandle(key)) {
    const target = targetOf(key);
    if (target?.t === "NSString" || target?.t === "NSNumber") return String(unwrapNumberTarget(target) ?? target.value);
  }
  return String(key);
}
function toTarget(world, value) {
  if (isHandle(value)) return targetOf(value);
  if (value === null || value === undefined) return nullTarget(world);
  if (typeof value === "object") return value;
  return value;
}

function newPanel(world) {
  const s = world.state;
  const panel = {
    t: "NSPanel", id: s.panels.length + 1, origin: { x: 0, y: 0 }, alpha: 0, visible: false,
    relativeTo: null, orderedAt: null, closed: false, layers: [], root: null,
    rect: { x: 0, y: 0, width: 320, height: 320 }, level: 0, sharingType: 0,
    backgroundColor: null, opaque: true, hasShadow: true, floating: false,
    ignoresMouseEvents: false, hidesOnDeactivate: true, releasedWhenClosed: true, collectionBehavior: 0,
  };
  s.panels.push(panel);
  return panel;
}
function newLayer(world, panel = null) {
  const s = world.state;
  const layer = {
    t: "CALayer", id: s.layers.length + 1, panel, root: false, sublayers: [], parent: null,
    contents: null, bounds: null, frame: null, position: null, opacity: 1, cornerRadius: 0,
    borderWidth: 0, borderColor: null, backgroundColor: null, affineTransform: null, hidden: false,
    zPosition: 0, masksToBounds: false, anchorPoint: { x: 0.5, y: 0.5 },
  };
  s.layers.push(layer);
  if (panel) panel.layers.push(layer);
  return layer;
}

function taskLaunch(world, task) {
  const s = world.state;
  task.launched = true;
  task.finished = false;
  const result = world._internal.runCommand(world, task.launchPath, task.args ?? []);
  task.pendingExit = result.exit;
  task.status = result.exit;
  task.finishAt = s.now + (task.launchPath === "/usr/bin/open" ? 4 : 8);
  s.events.push({ at: s.now, kind: "task", path: task.launchPath, args: (task.args ?? []).slice(), exit: result.exit });
}
function taskWait(world, task) {
  if (!task.finished) {
    world._internal.runUntil(task.finishAt ?? world.state.now);
    task.finished = true;
    task.status = task.pendingExit ?? 0;
  }
}

function memberGet(world, target, prop) {
  const s = world.state;
  const methods = METHOD_NAMES[target.t];
  if (methods && methods.includes(prop)) return (...args) => memberCall(world, target, prop, args);
  // SW20-60: JXA's bridged objects: .js gives the plain value, .isEqual compares
  // two objects (same underlying AX element or CF value), .description says what
  // an AXValue holds without a pointer.
  if (prop === "isEqual") return (other) => sameTarget(target, targetOf(other));
  if (prop === "js") return plainJsOf(world, target);
  if (prop === "description") return makeHandle(world, strTarget(describeTarget(world, target)), true);
  switch (target.t) {
    // SW20-62: Apple's JXA notes: longs of a bridged object come to JavaScript as
    // strings ("0", not 0). length and count are NSUInteger; the helper makes
    // numbers of them.
    case "NSString": if (prop === "length") return String(target.value.length); break;
    case "NSNumber": {
      if (prop === "intValue" || prop === "integerValue" || prop === "doubleValue" || prop === "floatValue") return Number(target.value);
      if (prop === "boolValue") return Boolean(target.value);
      break;
    }
    case "NSData": {
      if (prop === "length") return String(target.bytes.length);
      if (prop === "bytes") return makeHandle(world, { t: "Malloc", bytes: target.bytes }, false);
      break;
    }
    case "NSBitmapImageRep": {
      // SW20-64: pixelsWide/pixelsHigh are NSInteger (a long -> a string).
      if (prop === "pixelsWide") return String(target.width);
      if (prop === "pixelsHigh") return String(target.height);
      break;
    }
    case "NSArray": case "NSMutableArray": {
      if (prop === "count") return String(target.items.length);
      // SW20-66: a bridged NSArray has no [0] on a real Mac (screens[0] is
      // undefined, so screens[0].frame throws); objectAtIndex is the way.
      if (/^\d+$/.test(String(prop))) return undefined;
      if (target.t === "NSMutableArray" && prop === "removeAllObjects") { target.items = []; return undefined; }
      break;
    }
    case "NSDictionary": case "NSMutableDictionary": if (prop === "count") return String(target.map ? target.map.size : Object.keys(target.entries ?? {}).length); break;
    case "NSDate": {
      if (prop === "timeIntervalSince1970") return target.ms / 1000;
      if (prop === "timeIntervalSinceNow") return (target.ms - s.now) / 1000;
      break;
    }
    case "NSURL": {
      if (prop === "path") return makeHandle(world, strTarget(target.path), true);
      if (prop === "absoluteString") return makeHandle(world, strTarget(`file://${target.path}`), true);
      if (prop === "lastPathComponent") return makeHandle(world, strTarget(target.path.split("/").filter(Boolean).pop() ?? ""), true);
      if (prop === "fileSystemRepresentation") return target.path;
      break;
    }
    case "NSRunningApplication": {
      const app = target.app;
      if (prop === "processIdentifier") return app.pid;
      if (prop === "localizedName") return makeHandle(world, strTarget(app.name), true);
      if (prop === "bundleURL") return makeHandle(world, { t: "NSURL", path: app.bundle }, true);
      if (prop === "executableURL") return makeHandle(world, { t: "NSURL", path: app.binaryPath }, true);
      if (prop === "bundleIdentifier") return makeHandle(world, strTarget(app.bundleId), true);
      if (prop === "activationPolicy") return app.activationPolicy;
      if (prop === "isActive") return s.frontPid === app.pid;
      if (prop === "isHidden") return false;
      if (prop === "terminated") return !app.running;
      if (prop === "terminate" || prop === "forceTerminate") {
        app.running = false;
        for (const w of app.windows) world._internal.closeWindow(w);
        return undefined;
      }
      if (prop === "hide") return undefined;
      break;
    }
    case "NSWorkspace": {
      if (prop === "frontmostApplication") {
        // Measured by others on macOS 26 and 27: this answer only changes when the run loop turns.
        if (s.workspacePid === undefined) s.workspacePid = s.frontPid;
        // SW20-60: the helper asks NSWorkspace who is in front on every look; recorded
        // like a call so tests can see when the answer was somebody else.
        if (s.calls) s.calls.push({ at: s.now, name: "NSWorkspace.frontmostApplication", what: s.workspacePid });
        const app = world._internal.appForPid(s.workspacePid);
        return app ? makeHandle(world, { t: "NSRunningApplication", app }, true) : null;
      }
      if (prop === "runningApplications") {
        const running = s.apps.filter((app) => app.running).sort((a, b) => {
          if (a.pid === s.frontPid) return -1;
          if (b.pid === s.frontPid) return 1;
          return a.name.localeCompare(b.name);
        });
        return makeHandle(world, { t: "NSArray", items: running.map((app) => ({ t: "NSRunningApplication", app })) }, true);
      }
      if (prop === "accessibilityDisplayShouldReduceMotion") return s.reduceMotion;
      if (prop === "menuBarOwningApplication") return makeHandle(world, { t: "NSWorkspace" }, true); // unused
      break;
    }
    case "NSScreen": {
      const screen = target.screen;
      if (prop === "frame") return world._internal.screenFrame(screen);
      if (prop === "visibleFrame") return world._internal.screenFrame(screen);
      if (prop === "backingScaleFactor") return screen.scale;
      if (prop === "localizedName") return makeHandle(world, strTarget(screen.name), true);
      if (prop === "deviceDescription") return makeHandle(world, dictTarget({}), true);
      break;
    }
    case "NSFileHandle": {
      if (prop === "availableData") return stdinData(world);
      if (prop === "readDataToEndOfFile") return stdinData(world);
      if (prop === "closeFile" || prop === "synchronizeFile") return undefined;
      if (prop === "fileDescriptor") return target.which === "stdin" ? 0 : target.which === "stdout" ? 1 : 2;
      break;
    }
    case "NSFileManager": break;
    case "NSPanel": {
      const panel = target;
      if (prop === "contentView") return makeHandle(world, { t: "NSView", panel }, true);
      if (prop === "alphaValue") return panel.alpha;
      if (prop === "isVisible") return panel.visible;
      if (prop === "frame") return { origin: { x: panel.origin.x, y: panel.origin.y }, size: { width: panel.rect.width, height: panel.rect.height } };
      if (prop === "level") return panel.level;
      // zero-argument ObjC methods are properties in JXA: panel.close, not panel.close()
      if (prop === "close") {
        panel.closed = true; panel.visible = false;
        world._internal.record("panel.close", panel, null, null);
        return undefined;
      }
      break;
    }
    case "NSView": {
      const panel = target.panel;
      if (prop === "layer") {
        if (!panel.root) {
          panel.root = newLayer(world, panel);
          panel.root.root = true;
        }
        return makeHandle(world, panel.root, true);
      }
      if (prop === "wantsLayer") return target.wantsLayer ?? true;
      break;
    }
    case "CALayer": {
      const layer = target;
      if (prop === "bounds") return layer.bounds ?? { origin: { x: 0, y: 0 }, size: { width: 0, height: 0 } };
      if (prop === "position") return layer.position ?? { x: 0, y: 0 };
      if (prop === "opacity") return layer.opacity;
      if (prop === "frame") return layer.frame;
      if (prop === "hidden") return layer.hidden;
      if (prop === "sublayers") return makeHandle(world, arrTarget(layer.sublayers), true);
      if (prop === "superlayer") return layer.parent ? makeHandle(world, layer.parent, true) : null;
      if (prop === "removeFromSuperlayer") {
        if (layer.parent) layer.parent.sublayers = layer.parent.sublayers.filter((x) => x !== layer);
        layer.parent = null;
        return undefined;
      }
      break;
    }
    case "NSImage": {
      if (prop === "size") return { width: target.width, height: target.height };
      if (prop === "lockFocus" || prop === "unlockFocus") return undefined;
      break;
    }
    case "NSBezierPath": {
      if (prop === "closePath" || prop === "fill" || prop === "stroke" || prop === "addClip") { target.ops.push({ op: prop }); return undefined; }
      break;
    }
    case "NSAttributedString": if (prop === "size") return { width: 80, height: 16 }; break;
    case "NSColor": {
      // SW20-64: CGColor is a raw pointer; handing it to setBackgroundColor /
      // setBorderColor ended a real JXA program with a segfault.
      if (prop === "CGColor") return makeHandle(world, { t: "CGColor", color: target }, false);
      if (prop === "setFill") { s.fillColor = target; return undefined; }
      if (prop === "setStroke") { s.strokeColor = target; return undefined; }
      break;
    }
    case "NSTask": {
      const task = target;
      if (prop === "launch") { taskLaunch(world, task); return undefined; }
      if (prop === "waitUntilExit") { taskWait(world, task); return undefined; }
      if (prop === "terminate" || prop === "interrupt") { task.finished = true; task.status = 15; task.pendingExit = 15; task.finishAt = s.now; return undefined; }
      if (prop === "terminationStatus") {
        if (!task.finished && task.launched && s.now >= (task.finishAt ?? s.now)) { task.finished = true; task.status = task.pendingExit ?? 0; }
        return task.finished ? task.status : 0;
      }
      if (prop === "isRunning") return Boolean(task.launched) && !task.finished && s.now < (task.finishAt ?? s.now);
      if (prop === "launchPath") return task.launchPath ? makeHandle(world, strTarget(task.launchPath), true) : null;
      if (prop === "arguments") return makeHandle(world, arrTarget((task.args ?? []).map(strTarget)), true);
      break;
    }
    case "NSApplication": {
      if (prop === "activationPolicy") return target.policy ?? 1;
      if (prop === "finishLaunching" || prop === "run" || prop === "stop") return undefined;
      break;
    }
    case "NSButton": break;
    case "NSNull": return null;
    case "CABasicAnimation": {
      if (prop === "keyPath") return target.keyPath;
      break;
    }
    case "AXUIElement": break;
  }
  throw new PretendError(`Unknown property or method .${String(prop)} on ${target.t}`);
}

function memberSet(world, target, prop, value) {
  const s = world.state;
  switch (target.t) {
    case "NSPanel": {
      if (prop === "alphaValue") { target.alpha = Number(value); return true; }
      if (prop === "level") { target.level = Number(value); return true; }
      break;
    }
    case "CALayer": {
      if (prop === "opacity") { target.opacity = Number(value); return true; }
      if (prop === "hidden") { target.hidden = Boolean(value); return true; }
      if (prop === "backgroundColor") { target.backgroundColor = value; return true; }
      break;
    }
    case "NSDate": if (prop === "ms") { target.ms = Number(value); return true; } break;
  }
  throw new PretendError(`Cannot set .${String(prop)} on ${target.t}`);
}

function memberCall(world, target, prop, args) {
  const s = world.state;
  const H = (t) => makeHandle(world, t, true);
  // SW20-64: handing a raw object pointer (a NSColor.CGColor, a CGImageSource) to a
  // method ended the helper on a real Mac; plain memory may be handed on.
  rawObjectHandedOn(world, `-${target.t} ${String(prop)}`, args);
  switch (target.t) {
    case "NSString": {
      if (prop === "dataUsingEncoding") {
        // SW20-60: the helper hands key-event letters over as the bytes of an
        // NSData in UTF-16LE, so no malloc buffer is needed for a key event.
        if (Number(args[0]) === 0x94000100 || Number(args[0]) === 10) {
          const utf16 = Buffer.alloc(target.value.length * 2);
          for (let i = 0; i < target.value.length; i += 1) {
            const unit = target.value.charCodeAt(i);
            utf16[i * 2] = unit & 255;
            utf16[i * 2 + 1] = (unit >> 8) & 255;
          }
          return H({ t: "NSData", bytes: utf16 });
        }
        return H({ t: "NSData", bytes: Buffer.from(target.value, "utf8") });
      }
      if (prop === "isEqualToString") return target.value === plainStringValue(world, args[0]);
      if (prop === "stringByAppendingString") return H(strTarget(target.value + plainStringValue(world, args[0])));
      if (prop === "UTF8String") return H({ t: "CFDataPtr", bytes: Buffer.from(target.value + "\0", "utf8") });
      break;
    }
    case "NSMutableArray": {
      if (prop === "addObject") {
        const value = args[0];
        target.items.push(isHandle(value) ? targetOf(value) : value);
        return undefined;
      }
      if (prop === "objectAtIndex") return H(target.items[Number(args[0])] ?? null);
      if (prop === "removeAllObjects") { target.items = []; return undefined; }
      if (prop === "addObjectsFromArray") {
        const other = targetOf(args[0]);
        if (other?.items) target.items.push(...other.items);
        return undefined;
      }
      break;
    }
    case "NSArray": {
      if (prop === "objectAtIndex") return H(target.items[Number(args[0])] ?? null);
      if (prop === "containsObject") return target.items.some((item) => sameTarget(item, toTarget(world, args[0])));
      break;
    }
    case "NSMutableDictionary": {
      if (prop === "setObjectForKey" || prop === "setValueForKey") {
        const value = toTarget(world, args[0]);
        const key = plainKey(world, args[1]);
        target.map.set(key, value);
        return undefined;
      }
      if (prop === "objectForKey") { const value = target.map.get(plainKey(world, args[0])); return value === undefined ? null : H(value); }
      if (prop === "removeObjectForKey") { target.map.delete(plainKey(world, args[0])); return undefined; }
      break;
    }
    case "NSDictionary": {
      if (prop === "objectForKey") { const value = (target.entries ?? {})[plainKey(world, args[0])]; return value === undefined ? null : H(value); }
      break;
    }
    case "NSDate": {
      if (prop === "timeIntervalSinceDate") {
        const other = targetOf(args[0]);
        return (target.ms - (other?.ms ?? 0)) / 1000;
      }
      break;
    }
    case "NSRunLoop": {
      if (prop === "runUntilDate" || prop === "runModeBeforeDate") {
        const other = targetOf(args[0]);
        if (other?.t === "NSDate") world._internal.runUntil(other.ms);
        s.workspacePid = s.frontPid;
        return undefined;
      }
      break;
    }
    case "NSFileHandle": {
      if (prop === "writeData") {
        const data = targetOf(args[0]);
        const bytes = data?.bytes ?? Buffer.alloc(0);
        const text = Buffer.from(bytes).toString("utf8");
        if (target.which === "stdout") s.stdout += text;
        else s.stderr += text;
        return undefined;
      }
      if (prop === "readDataToEndOfFile") return stdinData(world);
      if (prop === "closeFile" || prop === "synchronizeFile") return undefined;
      break;
    }
    case "NSFileManager": {
      if (prop === "fileExistsAtPath") return worldFileExists(world, args[0]);
      if (prop === "isExecutableFileAtPath") return worldFileExists(world, args[0]);
      if (prop === "removeItemAtPathError") {
        const path = String(plainStringValue(world, args[0]));
        const had = s.files.delete(path) || s.screenshots.delete(path);
        return had || s.dirs.delete(path);
      }
      if (prop === "contentsOfDirectoryAtPathError") {
        const path = String(plainStringValue(world, args[0])).replace(/\/+$/, "");
        const names = new Set();
        for (const key of [...s.files.keys(), ...s.dirs]) {
          if (key.startsWith(`${path}/`)) {
            const rest = key.slice(path.length + 1);
            if (rest && !rest.includes("/")) names.add(rest);
          }
        }
        return H(arrTarget([...names].sort().map(strTarget)));
      }
      break;
    }
    case "NSWorkspace": {
      if (prop === "URLForApplicationWithBundleIdentifier") {
        const id = plainStringValue(world, args[0]);
        const app = s.apps.find((a) => a.installed && a.bundleId === id);
        return app ? H({ t: "NSURL", path: app.bundle }) : null;
      }
      if (prop === "openURL") { s.events.push({ at: s.now, kind: "workspace-open-url" }); return false; }
      break;
    }
    case "NSRunningApplication": {
      const app = target.app;
      if (prop === "activateWithOptions") {
        if (!app.running) return false;
        if (app.refusesFront || app.refusesActivate) return false;
        world._internal.setFront(app.pid);
        return true;
      }
      if (prop === "terminate" || prop === "forceTerminate") {
        app.running = false;
        for (const w of app.windows) world._internal.closeWindow(w);
        return true;
      }
      if (prop === "hide") return true;
      break;
    }
    case "NSTask": {
      if (prop === "setLaunchPath") { target.launchPath = plainStringValue(world, args[0]); return undefined; }
      if (prop === "setArguments") {
        const raw = args[0];
        if (isHandle(raw)) {
          const t = targetOf(raw);
          target.args = (t?.items ?? []).map((item) => plainStringValue(world, item));
        } else if (Array.isArray(raw)) target.args = raw.map((item) => plainStringValue(world, item));
        else target.args = [];
        return undefined;
      }
      if (prop === "setCurrentDirectoryPath" || prop === "setEnvironment" || prop === "setStandardOutput" || prop === "setStandardError") return undefined;
      if (prop === "launch") {
        target.launched = true;
        target.finished = false;
        const result = world._internal.runCommand(world, target.launchPath, target.args ?? []);
        target.pendingExit = result.exit;
        target.status = result.exit;
        target.finishAt = s.now + (target.launchPath === "/usr/bin/open" ? 4 : 8);
        s.events.push({ at: s.now, kind: "task", path: target.launchPath, args: (target.args ?? []).slice(), exit: result.exit });
        return undefined;
      }
      if (prop === "waitUntilExit") {
        if (!target.finished) {
          world._internal.runUntil(target.finishAt ?? s.now);
          target.finished = true;
          target.status = target.pendingExit ?? 0;
        }
        return undefined;
      }
      if (prop === "terminate" || prop === "interrupt") {
        target.finished = true;
        target.status = 15;
        target.pendingExit = 15;
        target.finishAt = s.now;
        return undefined;
      }
      break;
    }
    case "NSPanel": {
      const panel = target;
      const rec = (value) => world._internal.record(`panel.${prop}`, panel, null, value);
      if (prop === "setAlphaValue") { panel.alpha = Number(args[0]); rec(panel.alpha); return undefined; }
      if (prop === "setFrameOrigin") {
        const point = args[0] ?? {};
        panel.origin = { x: Number(point.x) || 0, y: Number(point.y) || 0 };
        rec(panel.origin);
        return undefined;
      }
      if (prop === "setFrame") {
        const frame = args[0] ?? {};
        if (frame.origin) panel.origin = { x: Number(frame.origin.x) || 0, y: Number(frame.origin.y) || 0 };
        rec(frame);
        return undefined;
      }
      if (prop === "orderWindowRelativeTo") {
        panel.visible = Number(args[0]) !== 0;
        panel.relativeTo = args[1] === undefined ? null : Number(args[1]);
        panel.orderedAt = s.now;
        rec({ place: Number(args[0]), relativeTo: panel.relativeTo });
        return undefined;
      }
      if (prop === "orderOut") { panel.visible = false; rec(null); return undefined; }
      if (prop === "close") { panel.closed = true; panel.visible = false; rec(null); return undefined; }
      if (prop === "setLevel") { panel.level = Number(args[0]); return undefined; }
      if (prop === "setSharingType") { panel.sharingType = Number(args[0]); return undefined; }
      if (prop === "setBackgroundColor") { panel.backgroundColor = args[0]; return undefined; }
      if (prop === "setCollectionBehavior") { panel.collectionBehavior = Number(args[0]); return undefined; }
      if (prop === "setFrameTopLeftPoint") { return undefined; }
      return undefined; // setFloatingPanel, setOpaque, setHasShadow, ... are accepted and stored nowhere
    }
    case "NSView": {
      if (prop === "setWantsLayer") { target.wantsLayer = Boolean(args[0]); return undefined; }
      if (prop === "addSubview" || prop === "setFrame" || prop === "setAlphaValue") return undefined;
      break;
    }
    case "CALayer": {
      const layer = target;
      const rec = (value) => world._internal.record(`layer.${prop}`, layer.panel, layer, value);
      if (prop === "setContents") { layer.contents = toTarget(world, args[0]); rec(layer.contents); return undefined; }
      if (prop === "setFrame") {
        const r = args[0] ?? {};
        layer.frame = r.origin ? { origin: { x: Number(r.origin.x), y: Number(r.origin.y) }, size: { width: Number(r.size.width), height: Number(r.size.height) } } : r;
        rec(layer.frame);
        return undefined;
      }
      if (prop === "setBounds") {
        const r = args[0] ?? {};
        layer.bounds = r.origin ? { origin: { x: Number(r.origin.x), y: Number(r.origin.y) }, size: { width: Number(r.size.width), height: Number(r.size.height) } } : r;
        rec(layer.bounds);
        return undefined;
      }
      if (prop === "setPosition") {
        const p = args[0] ?? {};
        layer.position = { x: Number(p.x), y: Number(p.y) };
        rec(layer.position);
        return undefined;
      }
      if (prop === "setOpacity") { layer.opacity = Number(args[0]); rec(layer.opacity); return undefined; }
      if (prop === "setCornerRadius") { layer.cornerRadius = Number(args[0]); rec(layer.cornerRadius); return undefined; }
      if (prop === "setBorderWidth") { layer.borderWidth = Number(args[0]); rec(layer.borderWidth); return undefined; }
      if (prop === "setBorderColor") { layer.borderColor = toTarget(world, args[0]); rec(layer.borderColor); return undefined; }
      if (prop === "setBackgroundColor") { layer.backgroundColor = toTarget(world, args[0]); rec(layer.backgroundColor); return undefined; }
      if (prop === "addSublayer") {
        const child = toTarget(world, args[0]);
        if (child && child.t === "CALayer") {
          child.parent = layer;
          if (!layer.sublayers.includes(child)) layer.sublayers.push(child);
        }
        return undefined;
      }
      if (prop === "removeFromSuperlayer") {
        if (layer.parent) layer.parent.sublayers = layer.parent.sublayers.filter((x) => x !== layer);
        layer.parent = null;
        return undefined;
      }
      if (prop === "setAffineTransform" || prop === "setTransform") { layer.affineTransform = args[0]; rec(args[0]); return undefined; }
      if (prop === "setAnchorPoint") { layer.anchorPoint = args[0]; rec(args[0]); return undefined; }
      if (prop === "setHidden") { layer.hidden = Boolean(args[0]); rec(layer.hidden); return undefined; }
      if (prop === "setMasksToBounds") { layer.masksToBounds = Boolean(args[0]); rec(layer.masksToBounds); return undefined; }
      if (prop === "setZPosition") { layer.zPosition = Number(args[0]); rec(layer.zPosition); return undefined; }
      if (prop === "setShadowOpacity" || prop === "setShadowRadius") { rec(args[0]); return undefined; }
      break;
    }
    case "NSImage": {
      if (prop === "lockFocus" || prop === "unlockFocus") return undefined;
      if (prop === "size") return { width: target.width, height: target.height };
      break;
    }
    case "NSBezierPath": {
      if (prop === "moveToPoint" || prop === "lineToPoint" || prop === "curveToPointControlPoint1ControlPoint2") { target.ops.push({ op: prop, args }); return undefined; }
      if (prop === "closePath" || prop === "fill" || prop === "stroke" || prop === "addClip") { target.ops.push({ op: prop }); return undefined; }
      if (prop === "setLineWidth") { target.ops.push({ op: prop, width: Number(args[0]) }); return undefined; }
      break;
    }
    case "NSColor": {
      if (prop === "setFill") { s.fillColor = target; return undefined; }
      if (prop === "setStroke") { s.strokeColor = target; return undefined; }
      break;
    }
    case "NSFont": break;
    case "NSAttributedString": {
      if (prop === "drawAtPoint" || prop === "drawInRect") { s.textDrawn = s.textDrawn ?? []; s.textDrawn.push({ at: s.now, text: target.string, rect: args[0] }); return undefined; }
      if (prop === "size") return { width: 80, height: 16 };
      break;
    }
    case "NSApplication": {
      if (prop === "setActivationPolicy") { target.policy = Number(args[0]); return true; }
      if (prop === "finishLaunching" || prop === "run" || prop === "stop" || prop === "activateIgnoringOtherApps") return undefined;
      break;
    }
    // SW20-62: the keyboard layout without a pointer: an NSEvent for the key code,
    // then charactersByApplyingModifiers (US layout here; Shift upper-cases).
    case "NSEvent": {
      if (prop === "charactersByApplyingModifiers") {
        const base = US_KEY_CHARS[target.keyCode] ?? "";
        const flags = Number(args[0]) || 0;
        return H(strTarget(flags & (1 << 17) ? base.toUpperCase() : base));
      }
      break;
    }
    case "NSURL": break;
    case "NSNumber": break;
    case "NSData": {
      // SW20-64: a PNG the helper wrote: keep its bytes and remember the size, as
      // NSBitmapImageRep.imageRepWithContentsOfFile finds it. Real files written by
      // screencapture are read from disk by that method, not here.
      if (prop === "writeToFileAtomically") {
        const path = String(plainStringValue(world, args[0]));
        const bytes = Buffer.from(target.bytes);
        s.files.set(path, bytes.toString("latin1"));
        if (bytes.length >= 24 && bytes[0] === 137 && bytes[1] === 80) {
          s.screenshots.set(path, { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) });
        }
        return true;
      }
      break;
    }
    case "CGImageSource": break;
    case "NSScreen": break;
    case "NSButton": break;
    case "CABasicAnimation": {
      if (prop === "setDuration") target.duration = Number(args[0]);
      else if (prop === "setFromValue") target.from = args[0];
      else if (prop === "setToValue") target.to = args[0];
      else if (prop === "setBeginTime") target.beginTime = Number(args[0]);
      else if (prop === "setTimingFunction") target.timing = args[0];
      else if (prop === "setRemovedOnCompletion") target.removedOnCompletion = Boolean(args[0]);
      else if (prop === "setFillMode") target.fillMode = args[0];
      else break;
      return undefined;
    }
  }
  throw new PretendError(`Unknown method .${String(prop)}() on ${target.t}`);
}

// ===========================================================================
// $, ObjC, Ref, delay
// ===========================================================================
// SW20-60: what JXA's .js gives for a bridged object: plain values, and bridged
// handles for things that stay objects (AX elements, CF values).
function plainJsOf(world, target) {
  if (!target) return null;
  const staysObject = (item) => Boolean(item) && typeof item === "object" && item.t &&
    !["NSString", "NSNumber", "NSNull", "NSDate"].includes(item.t);
  switch (target.t) {
    case "NSString": return target.value;
    case "NSNumber": return unwrapNumberTarget(target);
    case "NSNull": return null;
    case "NSArray": case "NSMutableArray":
      return target.items.map((item) => (staysObject(item) ? makeHandle(world, item, true) : unwrapTarget(world, item, false)));
    case "NSDictionary": case "NSMutableDictionary": {
      const entries = target.entries ?? (target.map ? Object.fromEntries(target.map) : {});
      const out = {};
      for (const [key, value] of Object.entries(entries)) {
        out[key] = staysObject(value) ? makeHandle(world, value, true) : unwrapTarget(world, value, false);
      }
      return out;
    }
    default: return makeHandle(world, target, true);
  }
}

// SW20-60: AXValue's description on a real Mac: "{value = x:20.000000 y:40.000000
// type = kAXValueCGPointType}", "w:... h:...", "location:... length:...". The
// helper reads these when AXValueGetValue's typed Ref is refused.
function describeTarget(world, target) {
  if (target && target.t === "AXValue") {
    const value = target.value ?? {};
    if (target.kind === "CGPoint") return `{value = x:${Number(value.x).toFixed(6)} y:${Number(value.y).toFixed(6)} type = kAXValueCGPointType}`;
    if (target.kind === "CGSize") return `{value = w:${Number(value.width).toFixed(6)} h:${Number(value.height).toFixed(6)} type = kAXValueCGSizeType}`;
    if (target.kind === "CFRange") return `{value = location:${Number(value.location)} length:${Number(value.length)} type = kAXValueCFRangeType}`;
  }
  return `{${target?.t ?? "object"}}`;
}

// SW20-60: the bridge's own typing for the functions the helper binds. Object
// results are RAW pointers (Refs): ObjC.unwrap refuses them, and handing one on
// as an argument ends the helper. CGEventSourceFlagsState answers a 64-bit number
// as a string ("0").
function nativeMacFunction(world, name) {
  if (world.state.nativeFns.has(name)) return world.state.nativeFns.get(name);
  const s = world.state;
  const impl = C_FUNCTIONS[name];
  const fn = function nativeBridge(...args) {
    if (s.throws.has(name)) throw new PretendError(`${name} threw (pretend)`);
    rawObjectHandedOn(world, name, args);
    const result = impl ? impl(world, args) : null;
    if (name === "CGEventSourceFlagsState") return String(result);
    if (result && typeof result === "object" && !isHandle(result)) return makeHandle(world, result, false);
    return result;
  };
  s.nativeFns.set(name, fn);
  return fn;
}

function makeRef(world) {
  return function Ref(type) {
    if (world && world.state.refFails.has(type)) throw new PretendError(`Ref has incompatible type (pretend): ${String(type)}`);
    // SW20-62: a typed Ref for a struct starts empty (ref[0] is null), as on a real
    // Mac: what the call says and what it leaves in ref[0] are two different things.
    const cell = type === "CGPoint" || type === "CGSize" || type === "CFRange" || type === "CGRect" ? [null] : [0];
    cell.__ref = true;
    cell.__type = type ?? "id";
    return cell;
  };
}

function makeDollar(world) {
  const s = world.state;
  const H = (target) => makeHandle(world, target, true);
  const STR = (value) => H(strTarget(value));
  const NUM = (value, bool = false) => H({ t: "NSNumber", value: bool ? Boolean(value) : Number(value), bool });
  const RECT = (x, y, width, height) => ({ origin: { x: Number(x), y: Number(y) }, size: { width: Number(width), height: Number(height) } });
  const newestPanel = () => world._internal.newestPanel();

  const dollar = {
    NSUTF8StringEncoding: 4,
    NSUTF16StringEncoding: 10,
    NSUTF16LittleEndianStringEncoding: 0x94000100,
    NSASCIIStringEncoding: 1,
    NSEventTypeKeyDown: 10,
    NSFontAttributeName: STR("NSFont"),
    NSForegroundColorAttributeName: STR("NSForegroundColor"),
    kTISPropertyUnicodeKeyLayoutData: STR("kTISPropertyUnicodeKeyLayoutData"),
    kAXValueCGPointType: 1,
    kAXValueCGSizeType: 2,
    kAXValueCGRectType: 3,
    kAXValueCFRangeType: 4,
    NSApplicationActivationPolicyRegular: 0,
    NSApplicationActivationPolicyAccessory: 1,
    NSApplicationActivationPolicyProhibited: 2,
    NSCompositingOperationCopy: 0,
    NSCompositingOperationSourceOver: 2,
    NSCompositingOperationSourceIn: 1,
    NSWindowAbove: 1,
    NSWindowBelow: -1,
    NSWindowOut: 0,
    CGWindowListOptionAll: 0,
    CGWindowListOptionOnScreenOnly: 1,
    kCFAllocatorDefault: null,
    kCFStringEncodingUTF8: 0x08000100,
    CFStringCreateWithCString(allocator, value, encoding) { return STR(String(value)); },
    get kCFNull() { return s.kCFNull; },

    NSString: {
      stringWithString(value) { return STR(plainStringValue(world, value)); },
      stringWithUTF8String(value) { return STR(String(value)); },
      alloc: {
        initWithDataEncoding(data, encoding) {
          const t = targetOf(data);
          return STR(Buffer.from(t?.bytes ?? []).toString("utf8"));
        },
        initWithString(value) { return STR(plainStringValue(world, value)); },
        initWithUTF8String(ptr) {
          const t = targetOf(ptr);
          return STR(Buffer.from(t?.bytes ?? []).toString("utf8").replace(/\0+$/, ""));
        },
      },
    },
    NSNumber: {
      numberWithBool(value) { return NUM(Boolean(value), true); },
      numberWithDouble(value) { return NUM(Number(value)); },
      numberWithFloat(value) { return NUM(Number(value)); },
      numberWithInt(value) { return NUM(Number(value)); },
      numberWithInteger(value) { return NUM(Number(value)); },
      numberWithLong(value) { return NUM(Number(value)); },
    },
    NSMutableArray: {
      get array() { return H({ t: "NSMutableArray", items: [] }); },
      alloc: { get init() { return H({ t: "NSMutableArray", items: [] }); } },
    },
    NSArray: {
      arrayWithArray(items) {
        const other = targetOf(items);
        return H({ t: "NSArray", items: other?.items ? other.items.slice() : [] });
      },
      alloc: {
        initWithArray(items) {
          const other = targetOf(items);
          return H({ t: "NSArray", items: other?.items ? other.items.slice() : [] });
        },
      },
    },
    NSMutableDictionary: {
      alloc: {
        get init() { return H({ t: "NSMutableDictionary", map: new Map() }); },
        initWithDictionary(other) {
          const t = targetOf(other);
          const map = new Map();
          if (t?.map) for (const [k, v] of t.map) map.set(k, v);
          if (t?.entries) for (const [k, v] of Object.entries(t.entries)) map.set(k, v);
          return H({ t: "NSMutableDictionary", map });
        },
      },
    },
    NSDictionary: {
      dictionaryWithObjectForKey(value, key) {
        return H(dictTarget({ [plainKey(world, key)]: toTarget(world, value) }));
      },
      dictionaryWithContentsOfFile(path) {
        const p = String(plainStringValue(world, path));
        const app = s.apps.find((a) => p === `${a.bundle}/Contents/Info.plist` || (p.startsWith(`${a.bundle}/`) && p.endsWith("Info.plist")));
        if (!app) return null;
        return H(dictTarget({
          CFBundleIdentifier: strTarget(app.bundleId),
          CFBundleExecutable: strTarget(app.binary ?? app.name),
          CFBundleName: strTarget(app.name),
          CFBundleDisplayName: strTarget(app.name),
        }));
      },
      dictionaryWithContentsOfURL(url) {
        const target = targetOf(url);
        return dollar.NSDictionary.dictionaryWithContentsOfFile(target?.path ?? "");
      },
      alloc: { initWithDictionary(other) { return H(other); } },
    },
    NSDate: {
      dateWithTimeIntervalSinceNow(seconds) { return H({ t: "NSDate", ms: s.now + Number(seconds) * 1000 }); },
      get date() { return H({ t: "NSDate", ms: s.now }); },
      alloc: { get init() { return H({ t: "NSDate", ms: s.now }); } },
    },
    // SW20-64: NSData from base64 (the helper's CFRange bytes) and a bitmap rep
    // that reads a PNG's pixel size (pictureDimensions).
    NSData: {
      alloc: {
        initWithBase64EncodedStringOptions(text, options) {
          const clean = plainStringValue(world, text).replace(/\s+/g, "");
          return H({ t: "NSData", bytes: Buffer.from(clean, "base64") });
        },
      },
    },
    NSBitmapImageRep: {
      imageRepWithContentsOfFile(path) {
        const p = String(plainStringValue(world, path));
        let dims = s.screenshots.get(p) ?? null;
        if (!dims) {
          try {
            const bytes = readFileSync(p);
            if (bytes.length >= 24 && bytes[0] === 137 && bytes[1] === 80) {
              dims = { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
              s.screenshots.set(p, dims);
            }
          } catch (_) { dims = null; }
        }
        return dims ? H({ t: "NSBitmapImageRep", width: dims.width, height: dims.height, path: p }) : null;
      },
    },
    NSRunLoop: {
      get currentRunLoop() { return H({ t: "NSRunLoop" }); },
      get mainRunLoop() { return H({ t: "NSRunLoop" }); },
    },
    NSFileHandle: {
      get fileHandleWithStandardInput() { return H({ t: "NSFileHandle", which: "stdin" }); },
      get fileHandleWithStandardOutput() { return H({ t: "NSFileHandle", which: "stdout" }); },
      get fileHandleWithStandardError() { return H({ t: "NSFileHandle", which: "stderr" }); },
      fileHandleWithNullDevice() { return H({ t: "NSFileHandle", which: "null" }); },
    },
    NSFileManager: {
      get defaultManager() { return H({ t: "NSFileManager" }); },
    },
    NSWorkspace: {
      get sharedWorkspace() { return H({ t: "NSWorkspace" }); },
    },
    NSRunningApplication: {
      runningApplicationWithProcessIdentifier(pid) {
        const app = world._internal.appForPid(Number(pid));
        return app ? H({ t: "NSRunningApplication", app }) : null;
      },
      runningApplicationsWithBundleIdentifier(id) {
        const apps = s.apps.filter((app) => app.running && app.bundleId === String(id));
        return H(arrTarget(apps.map((app) => ({ t: "NSRunningApplication", app }))));
      },
    },
    NSScreen: {
      get screens() { return H(arrTarget(s.screens.map((screen) => ({ t: "NSScreen", screen })))); },
      get mainScreen() { return H({ t: "NSScreen", screen: s.screens[0] }); },
    },
    NSURL: {
      fileURLWithPath(path) { return H({ t: "NSURL", path: String(plainStringValue(world, path)) }); },
      URLWithString(text) {
        const value = String(plainStringValue(world, text));
        return H({ t: "NSURL", path: value.replace(/^file:\/\//, "") });
      },
    },
    NSTask: {
      alloc: {
        get init() {
          return H({ t: "NSTask", launchPath: null, args: [], status: 0, pendingExit: 0, finishAt: null, launched: false, finished: false });
        },
      },
    },
    NSApplication: {
      get sharedApplication() {
        if (s.pointerRefused) throw new PretendError("the pointer's panel is refused (pretend)");
        if (!s.nsApp) s.nsApp = { t: "NSApplication", policy: 1 };
        return H(s.nsApp);
      },
    },
    NSPanel: {
      alloc: {
        initWithContentRectStyleMaskBackingDefer(rect, style, backing, defer) {
          const panel = newPanel(world);
          if (rect && rect.size) panel.rect = { x: Number(rect.origin?.x ?? 0), y: Number(rect.origin?.y ?? 0), width: Number(rect.size.width), height: Number(rect.size.height) };
          return H(panel);
        },
      },
    },
    CALayer: {
      get layer() { return H(newLayer(world, newestPanel())); },
      get alloc() { return { get init() { return H(newLayer(world, newestPanel())); } }; },
    },
    NSImage: {
      alloc: {
        initWithSize(size) { return H({ t: "NSImage", width: Number(size?.width ?? 0), height: Number(size?.height ?? 0), path: null }); },
        initWithContentsOfFile(path) {
          return H({ t: "NSImage", width: 32, height: 32, path: String(plainStringValue(world, path)) });
        },
        init() { return H({ t: "NSImage", width: 0, height: 0, path: null }); },
      },
      imageWithSystemSymbolNameAccessibilityDescription() { return H({ t: "NSImage", width: 24, height: 24, path: null }); },
    },
    NSColor: {
      colorWithCalibratedRedGreenBlueAlpha(r, g, b, a) {
        return H({ t: "NSColor", rgb: [Number(r) * 255, Number(g) * 255, Number(b) * 255], alpha: Number(a) });
      },
      colorWithRedGreenBlueAlpha(r, g, b, a) {
        return H({ t: "NSColor", rgb: [Number(r) * 255, Number(g) * 255, Number(b) * 255], alpha: Number(a) });
      },
      get clearColor() { return H({ t: "NSColor", rgb: [0, 0, 0], alpha: 0 }); },
      get blackColor() { return H({ t: "NSColor", rgb: [0, 0, 0], alpha: 1 }); },
      get whiteColor() { return H({ t: "NSColor", rgb: [255, 255, 255], alpha: 1 }); },
    },
    NSFont: {
      systemFontOfSize(size) { return H({ t: "NSFont", size: Number(size), name: "System" }); },
      boldSystemFontOfSize(size) { return H({ t: "NSFont", size: Number(size), name: "System-Bold" }); },
      fontWithNameSize(name, size) { return H({ t: "NSFont", size: Number(size), name: String(name) }); },
      monospacedSystemFontOfSizeWeight(size) { return H({ t: "NSFont", size: Number(size), name: "Menlo" }); },
    },
    NSAttributedString: {
      alloc: {
        initWithStringAttributes(str, attributes) {
          const attrs = targetOf(attributes);
          return H({ t: "NSAttributedString", string: plainStringValue(world, str), attrs: attrs?.map ? Object.fromEntries(attrs.map) : {} });
        },
        initWithString(str) { return H({ t: "NSAttributedString", string: plainStringValue(world, str), attrs: {} }); },
      },
    },
    NSBezierPath: {
      get bezierPath() { return H({ t: "NSBezierPath", ops: [] }); },
      bezierPathWithRect(rect) { return H({ t: "NSBezierPath", ops: [{ op: "rect", rect }] }); },
      bezierPathWithOvalInRect(rect) { return H({ t: "NSBezierPath", ops: [{ op: "oval", rect }] }); },
      bezierPathWithRoundedRectXRadiusYRadius(rect, rx, ry) { return H({ t: "NSBezierPath", ops: [{ op: "roundedRect", rect, rx, ry }] }); },
    },
    CATransaction: {
      begin() {}, commit() {}, setAnimationDuration() {}, setDisableActions() {}, flush() {},
    },
    CABasicAnimation: {
      animationWithKeyPath(key) { return H({ t: "CABasicAnimation", keyPath: String(key) }); },
    },
    CGAffineTransformMakeScale(sx, sy) { return { a: Number(sx), b: 0, c: 0, d: Number(sy), tx: 0, ty: 0 }; },
    CGAffineTransformMakeRotation(angle) { return { a: Math.cos(angle), b: Math.sin(angle), c: -Math.sin(angle), d: Math.cos(angle), tx: 0, ty: 0 }; },

    NSHomeDirectory() { return STR(s.home); },
    NSTemporaryDirectory() { return STR("/tmp/"); },
    CFStringCreateWithCString(allocator, key, encoding) { return STR(String(key)); },
    NSRectFillUsingOperation(rect, operation) {
      (s.fills ??= []).push({ at: s.now, rect, operation: Number(operation), color: s.fillColor ?? null });
    },
    NSRectFill(rect) {
      (s.fills ??= []).push({ at: s.now, rect, operation: 2, color: s.fillColor ?? null });
    },
    NSMakePoint(x, y) { return { x: Number(x), y: Number(y) }; },
    NSEvent: {
      keyEventWithTypeLocationModifierFlagsTimestampWindowNumberContextCharactersCharactersIgnoringModifiersIsARepeatKeyCode(type, location, flags, time, windowNumber, context, characters, charactersIgnoringModifiers, isARepeat, keyCode) {
        return H({ t: "NSEvent", keyCode: Number(keyCode) || 0 });
      },
    },
    NSMakeSize(width, height) { return { width: Number(width), height: Number(height) }; },
    NSMakeRect(x, y, width, height) { return RECT(x, y, width, height); },
    CGPointMake(x, y) { return { x: Number(x), y: Number(y) }; },
    CGSizeMake(width, height) { return { width: Number(width), height: Number(height) }; },
    CGRectMake(x, y, width, height) { return RECT(x, y, width, height); },
    malloc(size) { return makeHandle(world, { t: "Malloc", bytes: new Uint8Array(Math.max(0, Number(size) || 0)) }, false); },
    free(pointer) {
      const target = targetOf(pointer);
      if (!target || target.t !== "Malloc") throw new PretendError("free: not a buffer from malloc");
    },
    CGWindowListCopyWindowInfo(option, relativeTo) { return H(C_FUNCTIONS.CGWindowListCopyWindowInfo(world, [option, relativeTo])); },
    CGSessionCopyCurrentDictionary() { return H(C_FUNCTIONS.CGSessionCopyCurrentDictionary(world)); },
    AXIsProcessTrusted() { return s.trusted; },
    CGImageSourceCreateWithURL(url, options) {
      const target = targetOf(url);
      const path = target?.t === "NSURL" ? target.path : String(plainStringValue(world, url));
      let dims = s.screenshots.get(path) ?? null;
      if (!dims) {
        try {
          const bytes = readFileSync(path);
          if (bytes.length >= 24 && bytes[0] === 137 && bytes[1] === 80) {
            dims = { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
            s.screenshots.set(path, dims);
          }
        } catch (_) { dims = null; }
      }
      // SW20-64: CGImageSourceCreateWithURL is a raw pointer; handing it to
      // CGImageSourceCopyPropertiesAtIndex ends the helper, as on a real Mac.
      return dims ? makeHandle(world, { t: "CGImageSource", path, width: dims.width, height: dims.height }, false) : null;
    },
    CGImageSourceCopyPropertiesAtIndex(source, index, options) {
      rawObjectHandedOn(world, "CGImageSourceCopyPropertiesAtIndex", [source]);
      const target = targetOf(source);
      if (!target || target.t !== "CGImageSource") return null;
      return H(dictTarget({
        kCGImagePropertyPixelWidth: numTarget(target.width),
        kCGImagePropertyPixelHeight: numTarget(target.height),
      }));
    },
  };
  // SW20-60: $() with no arguments is the bridge's nil object (the open JXA
  // examples pass $() into an "id" slot); a plain null there ends the helper.
  const dollarCall = function (...args) {
    if (args.length) throw new PretendError("$() takes no arguments (pretend)");
    return makeHandle(world, { t: "Nil" }, true);
  };
  return new Proxy(dollarCall, {
    get(object, prop) {
      if (typeof prop === "symbol") return dollar[prop];
      // malloc and free come with the stdlib import; before it (or when the Mac
      // refuses it) they are undefined, as in a helper that did not import stdlib.
      if ((prop === "malloc" || prop === "free") && !world.state.imported.has("stdlib")) return undefined;
      // ObjC.bindFunction returns undefined on a real Mac; the function stands on $.
      if (world.state.bound.has(prop)) return world.state.bound.get(prop);
      // SW20-60: the bridge already offers these names with its own typing before
      // anything is bound; a missing function is not offered.
      if (NATIVE_MAC_NAMES.has(prop) && !world.state.missing.has(prop)) return nativeMacFunction(world, prop);
      if (Object.prototype.hasOwnProperty.call(dollar, prop) || prop in dollar) return dollar[prop];
      // SW20-66: a C function macOS has, but which the bridge does not offer by
      // itself, is undefined until ObjC.bindFunction hangs it on $ (for example
      // CGPreflightScreenCaptureAccess).
      if (Object.prototype.hasOwnProperty.call(C_FUNCTIONS, prop)) return undefined;
      throw new PretendError(`Unknown pretend macOS symbol: $.${String(prop)}`);
    },
  });
}

const ORDERS = new Set(["CGEventPostToPid", "CGEventPost", "AXUIElementSetAttributeValue", "AXUIElementPerformAction"]);

function makeObjC(world) {
  const objc = {
    import(name) {
      const framework = String(name);
      if ((world.state.failImports ?? []).includes(framework)) {
        throw new PretendError(`No such framework: ${framework}`);
      }
      world.state.imported.add(framework.toLowerCase());
      return {};
    },
    bindFunction(name, spec) {
      const s = world.state;
      if (s.missing.has(name)) throw new Error(`Can't find function ${name}`);
      // A plain copy (the helper's arrays come from another realm, so deepEqual must
      // compare plain arrays).
      s.boundSpecs.set(String(name), [String(spec[0]), Array.isArray(spec[1]) ? Array.from(spec[1], (item) => String(item)) : []]);
      const impl = C_FUNCTIONS[name];
      const retType = String(Array.isArray(spec) ? spec[0] : "").trim().toLowerCase();
      const argTypes = Array.isArray(spec) && Array.isArray(spec[1]) ? spec[1] : [];
      let fn;
      if (!impl) {
        fn = function unknownBoundFunction() {
          throw new PretendError(`Unknown pretend macOS function: ${name} (bound with ObjC.bindFunction)`);
        };
      } else {
        fn = function bound(...args) {
          // An order takes effect at the end of its time, and an answer is as old as the time it took.
          const ms = Number(s.costs[name]) || 0;
          if (s.throws.has(name)) throw new PretendError(`${name} threw (pretend)`);
          // SW20-60: a raw object pointer from the bridge's own typing may not be
          // handed on, whatever the binding says; plain memory may.
          rawObjectHandedOn(world, name, args);
          // SW20-60: a plain null/undefined is no ObjC object. Handing it into an
          // "id" slot of a bound function ends the helper; $() is the documented nil.
          for (let index = 0; index < argTypes.length; index += 1) {
            const type = String(argTypes[index] ?? "").replace(/\s+/g, "");
            if ((type === "id" || type === "id*") && (args[index] === null || args[index] === undefined)) {
              crash(world, `${name} with ${args[index] === null ? "null" : "undefined"} in its id slot`);
            }
          }
          if (retType === "id" && s.idNothing.has(name)) return null;
          if (retType.includes("*") && s.voidNothing.has(name)) return null;
          if (ms && ORDERS.has(name)) world._internal.advance(ms);
          if (s.calls) {
            const attrArg = args[1];
            const what = /^AXUIElement(CopyAttributeValue|SetAttributeValue|PerformAction)$/.test(name)
              ? (isHandle(attrArg) ? targetOf(attrArg)?.value : attrArg)
              : name === "CGEventPostToPid" ? (targetOf(args[1])?.down ? "down" : "up")
              : name === "GetFrontProcess" ? s.frontPid : null; // whom a look finds in front
            s.calls.push({ at: s.now, name, what });
          }
          const result = impl(world, args);
          if (ms && !ORDERS.has(name)) world._internal.advance(ms);
          // SW20-60: JXA answers a 64-bit integer as a string ("0"), whatever the
          // binding; the helper makes a number of it (CGEventSourceFlagsState).
          if (["unsigned long", "long", "unsigned long long", "long long"].includes(retType)) return String(result);
          if (result && typeof result === "object" && !isHandle(result)) {
            if (retType === "id") return makeHandle(world, result, true);
            if (retType.includes("*")) return makeHandle(world, result, false);
            return makeHandle(world, result, true);
          }
          return result;
        };
      }
      // Real JXA: ObjC.bindFunction returns undefined and hangs the function on $.
      s.bound.set(String(name), fn);
      return undefined;
    },
    unwrap(value) { return unwrapBridge(world, value, false); },
    deepUnwrap(value) { return unwrapBridge(world, value, true); },
    castRefToObject(value) {
      if (world.state.castFails) throw new PretendError("ObjC.castRefToObject refused (pretend)");
      if (!isHandle(value)) throw new PretendError("ObjC.castRefToObject: expected a pointer");
      const target = targetOf(value);
      if (!target) return null;
      return makeHandle(world, target, true);
    },
    wrap(value) { return value; },
  };
  return new Proxy(objc, {
    get(object, prop) {
      if (typeof prop === "symbol") return object[prop];
      if (Object.prototype.hasOwnProperty.call(object, prop)) return object[prop];
      throw new PretendError(`Unknown pretend ObjC member: ObjC.${String(prop)}`);
    },
  });
}

// ===========================================================================
// The JXA context and the runner
// ===========================================================================
export function createMacContext(world) {
  const s = world.state;
  const RealDate = Date;
  function FakeDate(...args) {
    if (!(this instanceof FakeDate)) return new RealDate(s.now).toString();
    return args.length ? new RealDate(...args) : new RealDate(s.now);
  }
  FakeDate.prototype = RealDate.prototype;
  FakeDate.now = () => s.now;
  FakeDate.parse = RealDate.parse;
  FakeDate.UTC = RealDate.UTC;
  return {
    $: makeDollar(world),
    ObjC: makeObjC(world),
    Ref: makeRef(world),
    delay(seconds) { world._internal.advance(Number(seconds) * 1000); },
    sleep(seconds) { world._internal.advance(Number(seconds) * 1000); },
    Date: FakeDate,
    console: {
      log: (...args) => { s.stderr += args.map(String).join(" ") + "\n"; },
      error: (...args) => { s.stderr += args.map(String).join(" ") + "\n"; },
      warn: (...args) => { s.stderr += args.map(String).join(" ") + "\n"; },
    },
    module: { exports: {} },
    exports: {},
  };
}

/**
 * Runs one script (the helper by default) in the pretend Mac, delivering `jobs` on stdin.
 * jobs: objects (JSON.stringify'd) or raw strings (for malformed input). gaps: idle ms before each.
 */
export function runScript(world, source, jobs = [], options = {}) {
  const s = world.state;
  const lines = jobs.map((job) => (typeof job === "string" ? job : JSON.stringify(job)));
  const gaps = Array.isArray(options.gaps) ? options.gaps.map((g) => Math.max(0, Number(g) || 0)) : [];
  s.stdin.jobs = lines;
  s.stdin.gaps = gaps;
  s.stdin.index = 0;
  s.stdin.readyAt = s.now + (gaps[0] ?? 0);
  s.stdin.currentJob = null;
  s.currentJob = null;
  // Each run is a fresh osascript process: nothing is bound or imported yet.
  s.bound = new Map();
  s.boundSpecs = new Map();
  s.imported = new Set();
  s.crash = null;
  s.stdout = "";
  s.stderr = "";
  s.turns = 0;
  const startedAt = s.now;
  const context = createMacContext(world);
  let failure = null;
  try {
    vm.runInNewContext(source, context, {
      filename: options.filename ?? "skywake-mac-helper.js",
      timeout: options.timeoutMs ?? 20000,
    });
  } catch (error) {
    failure = error;
  }
  // A real helper that handed a raw pointer on died there, even if JavaScript
  // caught the error: the process was already gone.
  if (s.crash) throw new PretendError(`the helper ended: SIGSEGV (${s.crash}) (pretend)`);
  const elapsedMs = s.now - startedAt;
  const raw = s.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  const answers = raw.map((line) => { try { return JSON.parse(line); } catch (_) { return null; } });
  if (failure) {
    if (failure instanceof PretendError) {
      throw new PretendError(failure.message, s.currentJob?.id ?? null);
    }
    const where = s.currentJob && s.currentJob.id !== null ? ` in job ${s.currentJob.id}` : "";
    throw new PretendError(`the script stopped${where}: ${failure?.message || failure}`, s.currentJob?.id ?? null);
  }
  return {
    world,
    exports: context.module.exports,
    answers,
    raw,
    stderr: s.stderr,
    elapsedMs,
    turns: s.turns,
    ended: s.stdin.index >= lines.length,
    ascii: raw.every((line) => /^[\x20-\x7e]*$/.test(line)),
    currentJob: s.currentJob,
  };
}

export function runHelper(world, jobs = [], options = {}) {
  const source = options.source ?? readHelper(resolvedHelperPath(options));
  return runScript(world, source, jobs, { ...options, filename: options.filename ?? "skywake-mac-helper.js" });
}
