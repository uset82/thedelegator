/**
 * Holds SkyWake's Linux hands (`lib/skywake/linux/`) to docs/skywake.md.
 *
 * Without SKYWAKE_LIVE=1 nothing real is started: status/helper are tested with
 * a pretend `run`, and the sources are only read.
 *
 * With SKYWAKE_LIVE=1 (Ubuntu, X11 display, python3 with gi + Atspi, xdotool):
 * the real helper answers status and windows, and a live check opens two GTK
 * windows of its own. The user types in the front one before, during and after
 * an `own` step that types into the one behind; the front window must keep
 * every letter, the text must read back, and the core focus must be the user's
 * again after the step and after the helper has ended.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { pointerFor } from "../lib/skywake/pointer.mjs";
import { inflateSync } from "node:zlib";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HERE = join(ROOT, "lib", "skywake", "linux");
const INDEX = join(HERE, "index.mjs");
const LIVE = process.env.SKYWAKE_LIVE === "1";
const mod = await import(pathToFileURL(INDEX).href);
const HUNG_SAY = "This program doesn't respond. Close it and open it again.";
const SLOW_SAY = "Reading this window took too long.";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Read one of our own PNGs (8-bit RGB, filter 0) into pixels for the arrow check. */
function pngRGB(path) {
  const buf = readFileSync(path);
  let pos = 8;
  let w = 0;
  let h = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const tag = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (tag === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
    } else if (tag === "IDAT") idat.push(data);
    else if (tag === "IEND") break;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * 3;
  const rgb = Buffer.alloc(w * h * 3);
  let p = 0;
  for (let y = 0; y < h; y++) {
    if (raw[p] !== 0) throw new Error("unexpected PNG filter " + raw[p]);
    p += 1;
    raw.copy(rgb, y * stride, p, p + stride);
    p += stride;
  }
  return { w, h, rgb };
}

function missingOk(missing, label) {
  assert.ok(Array.isArray(missing), `${label}: missing is a list`);
  for (const item of missing) {
    assert.equal(typeof item?.id, "string", `${label}: missing.id`);
    assert.ok(item.id.length > 0, `${label}: missing.id is filled`);
    assert.equal(typeof item?.say, "string", `${label}: missing.say`);
    assert.ok(item.say.trim().length > 0, `${label}: missing.say is a sentence`);
    assert.equal(typeof item?.fix, "string", `${label}: missing.fix`);
    assert.ok(item.fix.trim().length > 0, `${label}: missing.fix says what to do`);
  }
}

function fixedTrueHits(source) {
  const hits = [];
  const patterns = [
    /\["flew"\]\s*=\s*true\b/g,
    /\["did"\]\s*=\s*true\b/g,
    /\["left"\]\s*=\s*true\b/g,
    /\["frontStayed"\]\s*=\s*true\b/g,
    /"flew"\s*:\s*true\b/g,
    /"did"\s*:\s*true\b/g,
    /"left"\s*:\s*true\b/g,
    /"frontStayed"\s*:\s*true\b/g,
    /\bfrontStayed\s*=\s*true\b/g,
  ];
  for (const pattern of patterns) for (const match of source.matchAll(pattern)) hits.push(match[0]);
  return hits;
}

// ── the folder without a real helper ─────────────────────────────────────────

test("linux: exports exactly system, status and helper", () => {
  assert.deepEqual(Object.keys(mod).sort(), ["helper", "status", "system"]);
  assert.equal(mod.system, "linux");
  assert.equal(typeof mod.status, "function");
  assert.equal(typeof mod.helper, "function");
});

test("linux: helper() returns python3 -I -u <skywake.py>, env {}, and carries no job", () => {
  const spec = mod.helper({ env: { ...process.env } });
  assert.equal(spec.command, "python3");
  assert.deepEqual(spec.args, ["-I", "-u", join(HERE, "skywake.py")]);
  assert.deepEqual(spec.env, {});
  const blob = JSON.stringify(spec);
  assert.equal(/"mode"\s*:\s*"(?:step|open|look|windows|status)"/.test(blob), false, "helper() carries a job");
  for (const arg of spec.args) assert.equal(String(arg).includes("{"), false, "helper argument carries JSON");
});

test("linux: status() sends one status job through `run`, with the caller's env and timeout", async () => {
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    return { code: 0, stdout: `${JSON.stringify({ v: 2, id: "status", ok: true, ready: true, display: "x11", ways: ["direct", "own", "front"], missing: [] })}\n`, stderr: "", timedOut: false };
  };
  const env = { DISPLAY: ":99", XDG_SESSION_TYPE: "x11" };
  const result = await mod.status({ run, env, timeoutMs: 4321 });
  assert.deepEqual(result, { ready: true, display: "x11", ways: ["direct", "own", "front"], missing: [] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "python3");
  assert.deepEqual(calls[0].args, mod.helper().args);
  assert.equal(calls[0].options.timeoutMs, 4321);
  assert.deepEqual(calls[0].options.env, env);
  const lines = String(calls[0].options.input).split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 1, "status sends exactly one line");
  const job = JSON.parse(lines[0]);
  assert.equal(job.mode, "status");
  assert.equal(job.v, 2);
});

test("linux: status() keeps every missing part (id, say, fix) and is not ready when one is there", async () => {
  const missing = [
    { id: "atspi", say: "The accessibility service is missing.", fix: "sudo apt install at-spi2-core python3-gi gir1.2-atspi-2.0" },
    { id: "screen_locked", say: "The screen is locked.", fix: "Unlock the screen." },
  ];
  const run = async () => ({
    code: 0,
    stdout: `${JSON.stringify({ v: 2, id: "status", ok: true, ready: true, display: "gnome", ways: [], missing })}\n`,
    stderr: "",
    timedOut: false,
  });
  const result = await mod.status({ run, env: { ...process.env }, timeoutMs: 100 });
  assert.equal(result.ready, false, "missing parts win over a hopeful ready");
  assert.equal(result.display, "gnome");
  assert.deepEqual(result.missing, missing);
  missingOk(result.missing, "linux status");
});

test("linux: status() with no answer, half JSON, exit 1 or a time-out is ready false with helper_failed", async () => {
  const cases = [
    ["no answer", { code: 0, stdout: "", stderr: "", timedOut: false }],
    ["half JSON", { code: 0, stdout: "{ \"ready\":", stderr: "", timedOut: false }],
    ["exit 1", { code: 1, stdout: "", stderr: "helper failed", timedOut: false }],
    ["time-out", { code: null, stdout: "", stderr: "", timedOut: true }],
  ];
  for (const [label, answer] of cases) {
    const run = async () => answer;
    const result = await mod.status({ run, env: { ...process.env }, timeoutMs: 50 });
    assert.equal(result.ready, false, `${label}: ready is false`);
    assert.equal(result.display, "none", `${label}: display is none`);
    assert.deepEqual(result.ways, [], `${label}: no ways`);
    missingOk(result.missing, `linux ${label}`);
    assert.equal(result.missing[0].id, "helper_failed", `${label}: names the helper`);
  }
});

test("linux: status() catches a run that throws, and never throws itself", async () => {
  const run = async () => {
    throw new Error("spawn python3 ENOENT");
  };
  const result = await mod.status({ run, env: { ...process.env }, timeoutMs: 50 });
  assert.equal(result.ready, false);
  assert.equal(result.missing[0].id, "helper_failed");
  assert.ok(result.missing[0].fix.includes("python3"), "fix names python3");
});

test("linux: status() carries gnome, hyprland and 'nothing installed' answers through", async () => {
  const cases = [
    ["gnome", { ready: true, display: "gnome", ways: ["direct", "front"], missing: [] }, true, ["direct", "front"]],
    ["hyprland", { ready: true, display: "hyprland", ways: ["direct", "front"], missing: [] }, true, ["direct", "front"]],
    ["hyprland with missing parts", { ready: false, display: "hyprland", ways: ["direct"], missing: [{ id: "hyprctl", say: "SkyWake needs hyprctl to list and focus Hyprland windows.", fix: "Install Hyprland (it comes with hyprctl)." }, { id: "wtype", say: "SkyWake needs wtype to type in a Hyprland window.", fix: "sudo apt install wtype" }] }, false, ["direct"]],
    ["nothing installed", { ready: false, display: "none", ways: [], missing: [{ id: "display", say: "SkyWake needs a screen to work on.", fix: "Run TheDelegator in a desktop session with a screen." }] }, false, []],
  ];
  for (const [label, answer, ready, ways] of cases) {
    const run = async () => ({ code: 0, stdout: `${JSON.stringify({ v: 2, id: "status", ok: true, ...answer })}\n`, stderr: "", timedOut: false });
    const r = await mod.status({ run, env: { ...process.env }, timeoutMs: 100 });
    assert.equal(r.ready, ready, label);
    assert.equal(r.display, answer.display, label);
    assert.deepEqual(r.ways, ways, label);
    missingOk(r.missing, label);
    if (!ready) assert.ok(r.missing.length > 0, `${label}: missing says why`);
  }
});

test("linux: helper sources exist and never write a fixed true for flew, did, left or frontStayed", () => {
  const files = readdirSync(HERE).filter((f) => /\.(py|mjs)$/i.test(f) && f !== "index.mjs");
  assert.ok(files.includes("skywake.py"), "skywake.py is there");
  for (const file of files) {
    const hits = fixedTrueHits(readFileSync(join(HERE, file), "utf8"));
    assert.deepEqual(hits, [], `${file} writes a fixed true: ${hits.join(", ")}`);
  }
  const py = readFileSync(join(HERE, "skywake.py"), "utf8");
  assert.ok(py.includes("XIRemoveMaster") || py.includes("_RemoveMaster"), "the master pair is removed again");
  assert.ok(py.includes("XISetFocus") || py.includes("XISetFocus"), "the master has its own focus");
  assert.ok(py.includes("Atspi"), "AT-SPI is used");
  assert.ok(/Ctrl\+Shift\+U|0xFFE3/.test(py), "unicode entry is present");
  assert.equal(py.includes('"mousemove"') || py.includes("'mousemove'"), false, "no code moves the user's mouse (front uses AT-SPI focus)");
  assert.ok(py.includes("waitQuietMs"), "the front way waits for the user's pause");
  assert.ok(py.includes("def _see_ms"), "seeMs is read for focus and read-back waits");
  assert.ok(py.includes('"entered"'), "entered is reported with enter:true");
  assert.ok(py.includes("password text"), "password fields are recognised (and never read)");
  assert.ok(py.includes('"forbidden"'), "a step on a password field is refused");
  assert.ok(py.includes("scroll_to"), "direct scrolling asks the accessibility service and reads the result back");
  assert.ok(py.includes("_control_signature"), "scrolling is measured against the visible controls");
  assert.ok(py.includes("_capture_png") && py.includes("XComposite"), "pictures are taken from the window's own pixmap on X11");
  assert.ok(py.includes("class _Overlay") && py.includes("XShapeCombineMask"), "the pointer is a shaped, click-through window");
  assert.ok(py.includes("override_redirect") && py.includes("stack_mode"), "the pointer is override-redirect and stacked above its own window only");
  assert.ok(py.includes('("x", c_short)'), "XPoint uses two 16-bit shorts, so the pointer's shape polygon is right");
  assert.ok(py.includes("_NET_FRAME_EXTENTS") && py.includes("_GTK_FRAME_EXTENTS") && py.includes("tipx + left"), "the pointer is drawn in the same frame-content coordinates its control places use (title bar offset)");
  assert.ok(py.includes("_front_hyprland") && py.includes("hyprctl") && py.includes("wtype"), "Hyprland front uses hyprctl and wtype");
  assert.ok(py.includes("_front_gnome") && py.includes("portal.py"), "GNOME front uses portal.py");
  assert.ok(py.includes("_tick_of") && py.includes('"mixed"') && py.includes('"on"') && py.includes('"off"'), "check and radio values are on, off or mixed");
  assert.ok(py.includes("_exact_text"), "clear:true needs exactly the text afterwards (edges and line endings aside)");
  assert.ok(py.includes("def _hint_of") && py.includes('"hint": _hint_of(o)'), "the look's hint and the text-equals-hint rule use the same text");
  assert.ok(py.includes("bool(hint and _hint_ends(text) == hint)"), "a text that is exactly the field's hint counts as empty");
  assert.ok(py.includes("def _raw_text_of") && py.includes("def _type_before"), "did, before and clear read the raw field text");
  assert.equal(py.includes("The pointer isn't drawn on Linux yet."), false, "no sentence says the pointer isn't drawn on Linux");
  assert.equal(py.includes("pointer overlay is not drawn yet"), false, "the header no longer says the pointer isn't drawn");
  assert.ok(py.includes("org.gnome.desktop.interface") && py.includes("enable-animations"), "the helper asks GNOME's animation switch");
  assert.ok(py.includes("gtk-enable-animations"), "if GNOME gives no answer, GTK's animation setting is read");
  assert.ok(py.includes("timeout=1"), "the animation question waits at most one second");
  const portal = readFileSync(join(HERE, "portal.py"), "utf8");
  for (const needle of ["org.freedesktop.portal.RemoteDesktop", "persist_mode", "restore_token", "NotifyKeyboardKeysym", "wake-meta"]) {
    assert.ok(portal.includes(needle), `portal.py is missing ${needle}`);
  }
});

test("linux: animations follow gsettings, then GTK, else stay on", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed to ask the pretend animation sources");
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
out = {
  "gsettings_off": mod.ask_animations(gsettings=False, gtk=True),
  "gsettings_on": mod.ask_animations(gsettings=True, gtk=False),
  "gtk_off": mod.ask_animations(gsettings=None, gtk=False),
  "gtk_on": mod.ask_animations(gsettings=None, gtk=True),
  "nobody": mod.ask_animations(gsettings=None, gtk=None),
}
print(json.dumps(out))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 8000 });
  assert.equal(r.status, 0, `pretend animations: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.gsettings_off, false, "gsettings false wins, even if GTK says on");
  assert.equal(got.gsettings_on, true, "gsettings true wins, even if GTK says off");
  assert.equal(got.gtk_off, false, "with no gsettings answer, GTK off means off");
  assert.equal(got.gtk_on, true, "with no gsettings answer, GTK on means on");
  assert.equal(got.nobody, true, "nobody answers: animations stay on");
});

test("linux: when the field names no hint, control.hint of the step is its hint, and its ends don't count", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed to check the hint rule");
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
class Node:
    def __init__(self, own=""):
        self._own = own
    def get_attributes(self):
        return {}
    def get_description(self):
        return self._own
mod._is_hint_field = lambda o: True
bare = Node(own="")
mod._raw_text_of = lambda o: "\\ufeff\\nGrey words\\n"
mod._handle_step = lambda job: {
    "hint": mod._hint_of(bare),
    "equal_bom": mod._hint_equal(bare, "\\ufeff\\nGrey words\\n"),
    "equal_plain": mod._hint_equal(bare, "Grey words"),
    "equal_other": mod._hint_equal(bare, "Grey words more"),
    "before": mod._type_before(bare),
    "text": mod._text_of(bare),
    "empty": mod._field_empty(bare, "\\ufeff\\nGrey words\\n"),
}
out = {"in_step": mod.handle_step({"control": {"hint": " \\ufeffGrey words\\u200b "}})}
out["after_step_hint"] = mod._hint_of(bare)
out["after_step_equal"] = mod._hint_equal(bare, "Grey words")
own = Node(own="Own hint")
mod._raw_text_of = lambda o: "Own hint"
mod._handle_step = lambda job: {"hint": mod._hint_of(own), "equal": mod._hint_equal(own, "Own hint"), "step_not_used": mod._hint_equal(own, "Grey words")}
out["own"] = mod.handle_step({"control": {"hint": "Grey words"}})
print(json.dumps(out))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 8000 });
  assert.equal(r.status, 0, `hint rule: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.in_step.hint, "Grey words", "the step's control.hint counts, ends stripped");
  assert.equal(got.in_step.equal_bom, true, "a value with U+FEFF and line breaks at its ends is the hint");
  assert.equal(got.in_step.equal_plain, true);
  assert.equal(got.in_step.equal_other, false, "only the hint counts");
  assert.equal(got.in_step.before, "", "before typing, a field showing only its hint is empty");
  assert.equal(got.in_step.text, "", "the look/read-back value is empty");
  assert.equal(got.in_step.empty, true, "after clearing, the hint showing again counts as empty");
  assert.equal(got.after_step_hint, "", "the step's hint is gone outside that step");
  assert.equal(got.after_step_equal, false);
  assert.equal(got.own.hint, "Own hint", "a field that names its own hint keeps it");
  assert.equal(got.own.equal, true);
	  assert.equal(got.own.step_not_used, false);
});

test("linux: a field whose text cannot be read is null, never empty", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed to run the pretend program");
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
class Node:
    def __init__(self): pass
    def get_attributes(self): return {}
    def get_description(self): return ""
mod._is_hint_field = lambda o: True
# _raw_text_of returns None when the text cannot be read (docs/skywake.md).
mod._raw_text_of = lambda o: None
bare = Node()
out = {"text": mod._text_of(bare), "shown": mod._shown_of(bare), "before": mod._type_before(bare)}
print(json.dumps(out))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 8000 });
  assert.equal(r.status, 0, `unreadable field: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.text, null, "_text_of returns null for unreadable field");
  assert.equal(got.shown, null, "_shown_of returns null for unreadable field");
  assert.equal(got.before, null, "_type_before returns null for unreadable field");
});

test("linux: _raw_text_of with a pretend Atspi: throws → null, None → null, empty → empty, text → text", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed for the pretend Atspi");
  const script = `
import importlib.util, json, sys, types
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# Mock gi.repository.Atspi.Text.get_text
gi_mod = types.ModuleType('gi')
gi_mod.require_version = lambda *a: None
repo_mod = types.ModuleType('gi.repository')
atspi_mod = types.ModuleType('gi.repository.Atspi')
class FakeText:
    @staticmethod
    def get_text(o, start, end):
        return get_text_values.pop(0)
atspi_mod.Text = FakeText
repo_mod.Atspi = atspi_mod
gi_mod.repository = repo_mod
sys.modules['gi'] = gi_mod
sys.modules['gi.repository'] = repo_mod
sys.modules['gi.repository.Atspi'] = atspi_mod

get_text_values = [None, None, "", "abc"]
results = {}
for name in ["throws", "none", "empty", "text"]:
    try:
        results[name] = mod._raw_text_of(object())
    except Exception:
        results[name] = "THREW"
print(json.dumps(results))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 8000 });
  assert.equal(r.status, 0, `_raw_text_of Atspi cases: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.throws, null, "get_text throws → null");
  assert.equal(got.none, null, "get_text returns None → null");
  assert.equal(got.empty, "", "get_text returns empty string → empty string");
  assert.equal(got.text, "abc", "get_text returns text → the text");
});

// Pretend programs whose text nobody can read, before the first key or after Enter. Each script says ok or BAD for every case.
for (const [file, cases] of [["skywake-linux-unread.py", 6], ["skywake-linux-after-enter.py", 12]]) {
  test(`linux: ${file} says ok for all ${cases} cases`, () => {
    const py = ["python3", "python"].find((cmd) => spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }).status === 0);
    assert.ok(py, "python is needed for the pretend programs");
    const r = spawnSync(py, [join(ROOT, "test", file), join(HERE, "skywake.py")], { encoding: "utf8", timeout: 60000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal((r.stdout.match(/^ok /gm) ?? []).length, cases, r.stdout);
  });
}

test("linux: a pretend program that never answers is named at once, in look and step, with no pointer or key", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed to run the pretend program");
  const script = `
import importlib.util, json, sys, threading, time
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
win = {"window": "w:1:2", "program": "pretend", "title": "Hang", "place": [0, 0, 100, 100], "inFront": True, "minimised": False, "admin": False}
out = {}
mod._atspi_timeout = lambda ms: False
mod.PROBE_S = 0.25
def never(w):
    time.sleep(30)
mod._app_for_window = never
mod.list_windows = lambda: [win]
mod._a11y_set = lambda: None
mod._capture_png = lambda *a, **k: None
mod._walk_controls = lambda *a, **k: ([], 0, False)

t0 = time.monotonic()
out["probe"] = mod._program_answers(win)
out["probe_ms"] = int((time.monotonic() - t0) * 1000)

t0 = time.monotonic()
look = mod.look({"id": "l1", "mode": "look", "window": "w:1:2", "most": 50, "hidden": False, "picture": None})
out["look_ms"] = int((time.monotonic() - t0) * 1000)
out["look"] = [look.get("ok"), look.get("reason"), look.get("detail")]

calls = {"pointer": 0, "user": 0, "direct": 0, "own": 0, "front": 0}
def pointer(*a, **k):
    calls["pointer"] += 1
    return (True, [1, 1])
def user(*a, **k):
    calls["user"] += 1
    return None
def way(name):
    def f(*a, **k):
        calls[name] += 1
        return {"ok": True, "did": True}
    return f
mod._show_pointer = pointer
mod._user_active = user
mod.step_direct = way("direct")
mod.step_own = way("own")
mod.step_front = way("front")
t0 = time.monotonic()
step = mod.handle_step({"id": "s1", "mode": "step", "window": "w:1:2", "do": "click", "control": {"id": "1:0.0", "role": "button", "name": "Freeze", "place": [0, 0, 10, 10]}, "ways": ["direct", "own", "front"], "quietMs": 50, "waitQuietMs": 0, "timeoutMs": 5000, "stop": None})
out["step_ms"] = int((time.monotonic() - t0) * 1000)
out["step"] = [step.get("ok"), step.get("reason"), step.get("detail"), step.get("did"), step.get("flew"), step.get("way")]
out["step_calls"] = calls

# windows lists the frozen window without asking it anything.
out["windows_probe_calls"] = 0
real_probe = mod._program_answers
def probe_counted(w):
    out["windows_probe_calls"] += 1
    return "hung"
mod._program_answers = probe_counted
r = mod.handle({"id": "w1", "mode": "windows"})
out["windows"] = [r.get("ok"), len(r.get("windows") or []), (r.get("windows") or [{}])[0].get("title")]
out["windows_probe_calls_after"] = out["windows_probe_calls"]
mod._program_answers = real_probe

# A program that answers within the limit is alive; its look works.
class Node:
    def get_name(self): return "Slow"
    def get_child_count(self): return 3
mod._app_for_window = lambda w: (object(), Node())
mod.PROBE_S = 0.35
t0 = time.monotonic()
out["alive"] = mod._program_answers(win)
out["alive_ms"] = int((time.monotonic() - t0) * 1000)
mod._walk_controls = lambda *a, **k: ([{"id": "1:0.0", "role": "button", "name": "Back", "place": [0, 0, 10, 10]}], 0, False)
back = mod.look({"id": "l2", "mode": "look", "window": "w:1:2", "most": 50, "hidden": False, "picture": None})
out["back"] = [back.get("ok"), [c.get("name") for c in (back.get("controls") or [])]]

# After a way in which a key may have arrived, no second way tries.
mod._user_active = lambda *a, **k: None
mod._show_pointer = lambda *a, **k: (False, None)
calls2 = {"direct": 0, "front": 0}
def direct_sends(job, *a, **k):
    calls2["direct"] += 1
    job["_sent"] = True
    return {"v": 2, "id": job.get("id"), "ok": True, "reason": None, "detail": "sent, not seen", "way": "direct", "did": False}
def front_should_not(*a, **k):
    calls2["front"] += 1
    return {"ok": True, "did": True, "way": "front"}
mod.step_direct = direct_sends
mod.step_front = front_should_not
step2 = mod.handle_step({"id": "s2", "mode": "step", "window": "w:1:2", "do": "press", "key": "enter", "ways": ["direct", "front"], "quietMs": 50, "waitQuietMs": 0, "timeoutMs": 5000, "stop": None})
out["once"] = [step2.get("ok"), step2.get("way"), step2.get("did"), step2.get("detail")]
out["once_calls"] = dict(calls2)

# A way that sent nothing lets the next way try.
calls3 = {"direct": 0, "front": 0}
def direct_none(job, *a, **k):
    calls3["direct"] += 1
    return {"v": 2, "id": job.get("id"), "ok": False, "reason": "no_way", "detail": "nothing sent", "way": "direct", "did": False}
def front_ok(job, *a, **k):
    calls3["front"] += 1
    return {"v": 2, "id": job.get("id"), "ok": True, "reason": None, "detail": "", "way": "front", "did": True}
mod.step_direct = direct_none
mod.step_front = front_ok
step3 = mod.handle_step({"id": "s3", "mode": "step", "window": "w:1:2", "do": "press", "key": "enter", "ways": ["direct", "front"], "quietMs": 50, "waitQuietMs": 0, "timeoutMs": 5000, "stop": None})
out["next"] = [step3.get("ok"), step3.get("way"), step3.get("did")]
out["next_calls"] = dict(calls3)

# The helper loop gives up a job that never comes back one second before
# timeoutMs and answers the next job at once, while the old worker is stuck.
first_job = {"id": "slow", "mode": "step", "timeoutMs": 1300}
def stuck(job):
    time.sleep(30)
mod.handle = stuck
t0 = time.monotonic()
a1 = mod._serve(first_job)
out["watchdog_ms"] = int((time.monotonic() - t0) * 1000)
out["watchdog"] = [a1.get("ok"), a1.get("reason"), a1.get("detail"), a1.get("id")]
out["watchdog_abandoned"] = bool(first_job.get("_abandoned"))
second_job = {"id": "quick", "mode": "windows", "timeoutMs": 5000}
def quick(job):
    return {"v": 2, "id": job.get("id"), "ok": True, "reason": None, "detail": ""}
mod.handle = quick
t0 = time.monotonic()
a2 = mod._serve(second_job)
out["next_job_ms"] = int((time.monotonic() - t0) * 1000)
out["next_job"] = [a2.get("ok"), a2.get("id")]

out["abandoned"] = [bool(mod._abandoned({"_abandoned": True})), bool(mod._abandoned({"_deadline": time.monotonic() - 1})), bool(mod._abandoned({"_deadline": time.monotonic() + 60}))]
print(json.dumps(out))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0, `pretend hang: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.probe, "hung", "the never-answering program is hung");
  assert.ok(got.probe_ms < 1500, `probe returned at its limit: ${got.probe_ms} ms`);
  assert.deepEqual(got.look, [false, "failed", HUNG_SAY], "look names the hung program");
  assert.ok(got.look_ms < 1500, `look answered at once: ${got.look_ms} ms`);
  assert.deepEqual(got.step, [false, "failed", HUNG_SAY, false, false, null], "step names it, touched nothing, no pointer, no way");
  assert.ok(got.step_ms < 1500, `step answered at once: ${got.step_ms} ms`);
  assert.deepEqual(got.step_calls, { pointer: 0, user: 0, direct: 0, own: 0, front: 0 }, "no pointer, no user check, no way");
  assert.deepEqual(got.windows, [true, 1, "Hang"], "windows lists the frozen window");
  assert.equal(got.windows_probe_calls_after, 0, "windows never asks the program");
  assert.equal(got.alive, "alive", "a program that answers in time is alive");
  assert.ok(got.alive_ms < 1000, `alive took ${got.alive_ms} ms`);
  assert.deepEqual(got.back, [true, ["Back"]], "after the program answers, the look works again");
  assert.deepEqual(got.once, [true, "direct", false, "sent, not seen"], "a way that may have sent a key stands");
  assert.deepEqual(got.once_calls, { direct: 1, front: 0 }, "no second way after a key may have arrived");
  assert.deepEqual(got.next, [true, "front", true], "a way that sent nothing lets the next way try");
  assert.deepEqual(got.next_calls, { direct: 1, front: 1 });
  assert.ok(got.watchdog_ms >= 250 && got.watchdog_ms < 900, `given up one second before timeoutMs: ${got.watchdog_ms} ms`);
  assert.deepEqual(got.watchdog, [false, "failed", SLOW_SAY, "slow"], "the program answers for its name, so a step that never comes back is too slow, not hung");
  assert.equal(got.watchdog_abandoned, true, "the old job is abandoned");
  assert.ok(got.next_job_ms < 400, `the next job is taken at once: ${got.next_job_ms} ms`);
  assert.deepEqual(got.next_job, [true, "quick"], "the next job is answered while the old worker is stuck");
  assert.deepEqual(got.abandoned, [true, true, false], "abandoned or past its deadline means stop; a live job continues");
});

test("linux: the helper source names a hung program, probes with a timeout and caps every job", () => {
  const py = readFileSync(join(HERE, "skywake.py"), "utf8");
  assert.ok(py.includes('HUNG_SAY = "This program doesn\'t respond. Close it and open it again."'), "the same sentence as Windows");
  assert.ok(py.includes("Atspi.set_timeout"), "the probe limits libatspi's own calls");
  assert.ok(py.includes("PROBE_S = 5.0"), "the probe waits five seconds");
  assert.ok(py.includes("def _program_answers") && py.includes("threading.Thread(target=ask, daemon=True)"), "the probe runs on a watching thread");
  assert.ok(py.includes("def _serve") && py.includes("(timeout_ms - 1000) / 1000.0"), "every job is answered one second before timeoutMs");
  assert.ok(py.includes("def _abandoned") && py.includes("def _may_have_sent"), "abandoned jobs stop and a sent step is not retried");
});

test("linux: look lists plain text once, cuts a long name at 200, keeps private names and gives a tab no value", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed for the pretend nodes");
  const script = `
import importlib.util, json, sys, time
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
out = {}
class Node:
    def __init__(self, role, name="", kids=None, states=None, attrs=None, ext=(10, 10, 120, 24), hint="", text="", tick=None):
        self.role = role
        self.name = name
        self.kids = list(kids or [])
        self.states = set(states or {"SHOWING", "VISIBLE", "ENABLED"})
        self.attrs = dict(attrs or {})
        self.ext = list(ext)
        self.hint = hint
        self.text = text
        self.tick = tick
    def get_name(self): return self.name
    def get_index_in_parent(self): return 0
    def get_child_count(self): return len(self.kids)
    def get_child_at_index(self, i): return self.kids[i]
mod._role_name = lambda o: o.role
mod._state = lambda o, name: name in o.states
mod._attrs = lambda o: o.attrs
mod._ext = lambda o: o.ext
mod._hint_of = lambda o: o.hint
mod._text_of = lambda o: o.text
mod._tick_of = lambda o: o.tick
mod._id_of = lambda pid, indices: "%d:%s" % (pid, ".".join(str(i) for i in indices))
mod.atspi_desktop = lambda: (None, None)
win = Node("frame", "SkyWake test form", kids=[
    Node("heading", "SkyWake test form", kids=[Node("static", "SkyWake test form", ext=(10, 10, 300, 24))]),
    Node("paragraph", "A page for trying SkyWake. It sends nothing anywhere.", kids=[Node("static", "A page for trying SkyWake. It sends nothing anywhere.", ext=(10, 40, 400, 24))]),
    Node("label", "Name of the IDE", kids=[Node("static", "Name of the IDE", ext=(10, 70, 200, 20))]),
    Node("entry", "Name of the IDE", ext=(20, 90, 200, 24), text=""),
    Node("label", "Note", kids=[Node("static", "Note", ext=(10, 120, 100, 20))]),
    Node("entry", "Note", ext=(20, 140, 300, 60), text=""),
    Node("check box", "I was here", ext=(20, 210, 20, 20), tick="off"),
    Node("password text", "Password", ext=(20, 240, 200, 24), text="secret"),
    Node("push button", "Save note", ext=(20, 280, 100, 30)),
    Node("push button", "Reply to a@b.c", ext=(140, 280, 100, 30)),
    Node("push button", "L" * 250, ext=(260, 280, 100, 30)),
    Node("push button", "Password", ext=(380, 280, 100, 30)),
    Node("page tab", "Notes", ext=(20, 320, 80, 30), states={"SHOWING", "VISIBLE", "ENABLED", "SELECTED"}),
    Node("static", "Saved 1: nobody wrote 0 letters", ext=(20, 360, 300, 24)),
    Node("static", "Saved 1: nobody wrote 0 letters", ext=(20, 390, 300, 24)),
    Node("label", "Saved 1: nobody wrote 0 letters", kids=[Node("static", "Saved 1: nobody wrote 0 letters", ext=(20, 420, 300, 24))]),
    Node("text", "Editable text thing", ext=(20, 450, 200, 24), states={"SHOWING", "VISIBLE", "ENABLED", "EDITABLE"}, text="typed"),
    Node("text", "Plain text node", ext=(20, 480, 200, 24)),
    Node("text", "Text with a child", kids=[Node("static", "Text with a child", ext=(20, 510, 200, 24))], ext=(20, 510, 200, 24)),
    Node("label", "Hidden label", states={"SHOWING"}, ext=(20, 540, 200, 24)),
    Node("static", "R" * 260, ext=(20, 570, 200, 24)),
])
controls, more, _slow = mod._walk_controls(win, 777, [0, 0], 200, time.monotonic() + 5, False)
limited, more_l, _slow_l = mod._walk_controls(win, 777, [0, 0], 6, time.monotonic() + 5, False)
out["controls"] = [{"role": c["role"], "name": c["name"], "value": c["value"], "can": c["can"], "secret": c["secret"]} for c in controls]
out["more"] = more
out["limited"] = [c["role"] for c in limited]
out["more_l"] = more_l
print(json.dumps(out))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 10000 });
  assert.equal(r.status, 0, `pretend nodes: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  const c = got.controls;
  assert.deepEqual(c.map((x) => x.role), ["field", "field", "field", "field", "button", "button", "button", "button", "check", "tab", "text", "text", "text", "text", "text", "text", "text", "text"], "fields, buttons, check and tab first; plain text last");
  assert.deepEqual(c.slice(0, 4).map((x) => x.name), ["Name of the IDE", "Note", "Password", "Editable text thing"], "fields come first; an editable text is a field");
  assert.equal(c[2].secret, true);
  assert.equal(c[2].value, null, "a password field has value null, always");
  assert.equal(c[3].value, "typed", "an editable text keeps its value");
  assert.deepEqual(c.slice(4, 8).map((x) => x.name).slice(0, 3), ["Save note", "Reply to a@b.c", "L".repeat(200)], "a private-looking name stays; a long name is cut at 200, never left out");
  assert.equal(c[6].name.length, 200, "the long name is exactly 200 characters");
  assert.equal(c[7].name, "Password", "a button whose name looks private stays");
  assert.equal(c[8].value, "off", "a check box keeps on/off/mixed");
  assert.equal(c[9].value, null, "a tab's value is null, even when selected");
  assert.deepEqual(c[9].can, ["press"]);
  const texts = c.filter((x) => x.role === "text");
  assert.deepEqual(texts.map((x) => x.name), ["SkyWake test form", "A page for trying SkyWake. It sends nothing anywhere.", "Name of the IDE", "Note", "Saved 1: nobody wrote 0 letters", "Plain text node", "Text with a child", "R".repeat(200)], "plain text leaves once, in order; a heading/label with children is not repeated; a label naming a field may stay; long text is cut at 200");
  assert.equal(new Set(texts.map((x) => x.name)).size, texts.length, "each text once");
  for (const x of texts) {
    assert.deepEqual(x.can, [], `text ${x.name}: cannot be pressed or filled`);
    assert.equal(x.value, null, `text ${x.name}: no value`);
    assert.equal(x.secret, false);
  }
  assert.equal(got.more, 0);
  assert.deepEqual(got.limited, ["field", "field", "field", "field", "button", "button"], "text comes last and never pushes fields or buttons out");
  assert.equal(got.more_l, 12, "what doesn't fit is counted in more");
});

test("linux: a hidden look borrows the session accessibility switch and restores it after an error", () => {
  const py = ["python3", "python"].find(cmd => spawnSync(cmd, ["-c", "print(1)"]).status === 0);
  const script = `
import importlib.util, sys, types
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
calls = []
class Props:
    def get_object(self, name, path):
        calls.append((name, path))
        return self
    def Get(self, interface, key, **kw):
        assert interface == "org.a11y.Status" and key == "IsEnabled"
        if initial is None:
            raise RuntimeError("unreadable")
        return initial
    def Set(self, interface, key, value, **kw):
        calls.append((interface, key, bool(value)))
sys.modules["dbus"] = types.SimpleNamespace(SessionBus=Props, Boolean=bool,
    Interface=lambda obj, name: obj if name == "org.freedesktop.DBus.Properties" else None)
m.list_windows = lambda: [{"window": "w:42:1"}]
m._program_answers = lambda win: "alive"
def fail(win):
    raise RuntimeError("broken tree")
m._app_for_window = fail
for initial, hidden in [(False, True), (True, True), (None, True), (False, False)]:
    calls.clear()
    result = m.look({"window": "w:42:1", "hidden": hidden})
    assert "broken tree" in result["detail"], result
    expected = [("org.a11y.Bus", "/org/a11y/bus")] if hidden else []
    if hidden and initial is False:
        expected += [("org.a11y.Status", "IsEnabled", True), ("org.a11y.Status", "IsEnabled", False)]
    assert calls == expected, (calls, expected)
`;
  const r = spawnSync(py, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 10000 });
  assert.equal(r.status, 0, r.stderr);
});

test("linux: open finds the window by the program's other command name or by the started process's session", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed for the pretend windows");
  const script = `
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
out = {}
opens = []
class FakeProc:
    def __init__(self, pid):
        self.pid = pid
real_popen = mod.subprocess.Popen
had_getsid = hasattr(os, "getsid")
real_getsid = getattr(os, "getsid", None)
os.getsid = lambda pid: 9001 if pid == 9001 else 0
state = {"windows": [], "after": [], "pid": 9001}
os.environ["ACCESSIBILITY_ENABLED"] = "0"
def start(args, **kw):
    assert kw["env"]["ACCESSIBILITY_ENABLED"] == "1"
    assert os.environ["ACCESSIBILITY_ENABLED"] == "0"
    opens.append({"args": list(args), "start_new_session": kw.get("start_new_session")})
    state["windows"] = state["after"]
    return FakeProc(state["pid"])
mod.subprocess.Popen = start
mod.status = lambda: {"display": "none", "ready": True, "missing": [], "ways": []}
mod._command_for = lambda p: ["/usr/bin/" + p]
mod.list_windows = lambda: state["windows"]
def w(pid, program, title="Win"):
    return {"window": "w:%d:%d" % (pid, 40), "program": program, "title": title, "place": [0, 0, 800, 600], "inFront": True, "minimised": False, "admin": False}
def run_open(program, before, after, waitMs=600):
    state["windows"] = list(before)
    state["after"] = list(after)
    r = mod.open_program({"program": program, "args": [], "target": None, "waitMs": waitMs})
    return [r.get("ok"), r.get("started"), r.get("window"), r.get("reason")]
out["aliases"] = {
    "google-chrome": run_open("google-chrome", [], [w(5555, "chrome")]),
    "google-chrome-stable": run_open("google-chrome-stable", [], [w(5556, "chrome")]),
    "chromium": run_open("chromium", [], [w(5557, "chrome")]),
    "chromium-browser": run_open("chromium-browser", [], [w(5558, "chrome")]),
    "microsoft-edge": run_open("microsoft-edge", [], [w(5559, "msedge")]),
    "libreoffice": run_open("libreoffice", [], [w(5560, "soffice.bin")]),
}
out["session"] = run_open("mybrowser", [], [w(9001, "somehelper")])
out["other_session"] = run_open("otherprog", [], [w(9002, "somethingelse")], waitMs=500)
out["running"] = run_open("google-chrome", [w(4444, "chrome")], [w(4444, "chrome")])
out["by_name"] = run_open("gedit", [], [w(6001, "gedit")])
out["starts_new_session"] = all(o["start_new_session"] is True for o in opens)
out["popen_count"] = len(opens)
mod.subprocess.Popen = real_popen
if had_getsid:
    os.getsid = real_getsid
else:
    del os.getsid
print(json.dumps(out))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0, `pretend open: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  for (const [program, target] of [["google-chrome", "chrome"], ["google-chrome-stable", "chrome"], ["chromium", "chrome"], ["chromium-browser", "chrome"], ["microsoft-edge", "msedge"], ["libreoffice", "soffice.bin"]]) {
    assert.equal(got.aliases[program][0], true, `${program} finds the ${target} window`);
    assert.equal(got.aliases[program][1], true, `${program}: a new window`);
    assert.match(got.aliases[program][2], /^w:\d+:40$/, `${program}: window token`);
  }
  assert.deepEqual(got.session, [true, true, "w:9001:40", null], "a new window whose process is in the started session counts, even under another program name");
  assert.deepEqual(got.other_session, [false, null, null, "window_closed"], "a window in another session does not count");
  assert.deepEqual(got.running, [true, false, "w:4444:40", null], "a browser already running is found by its program's name, started false");
  assert.deepEqual(got.by_name, [true, true, "w:6001:40", null], "a new window with the program's own name counts");
  assert.equal(got.starts_new_session, true, "the program is started as the leader of its own session");
  assert.ok(got.popen_count >= 9);
});

test("linux: SW20-15 rules are in the helper source", () => {
  const py = readFileSync(join(HERE, "skywake.py"), "utf8");
  assert.ok(py.includes('elif role_name in ("label", "static"):') && py.includes("o.get_child_count() > 0"), "label/static/text leaves become plain text; containers with children do not");
  assert.ok(py.includes("seen_text") && py.includes("if c[\"name\"] in seen_text"), "each text is listed once");
  assert.ok(py.includes("if len(name) > 200:") && py.includes("name = name[:200]"), "a name is cut at 200 characters");
  assert.equal(py.includes("len(name) > 96") || py.includes("PRIVATE.search(name)"), false, "a long or private-looking name no longer makes a control vanish");
  assert.ok(py.includes("_OPEN_ALIASES") && py.includes('"google-chrome": ("chrome",)') && py.includes('"microsoft-edge": ("msedge",)') && py.includes('"libreoffice": ("soffice.bin",)'), "command aliases for browsers and libreoffice");
  assert.ok(py.includes("_window_in_session") && py.includes("os.getsid(pid) == sid") && py.includes("start_new_session=True"), "a new window counts when its process is in the started session");
  assert.equal(py.includes('value = _state(o, "SELECTED")'), false, "a tab no longer gets true/false as its value");
  assert.ok(py.includes("rr + 2.0") && py.includes("max(0.5, rrad) + 2.0") && py.includes("ew + 4.0"), "dots, ring and arrow are painted larger than the whole-pixel mask");
});

test("linux: a window that answers for its name is too slow; a program that does not answer is hung", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed to run the pretend program");
  const script = `
import importlib.util, json, sys, time
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
win = {"window": "w:1:2", "program": "pretend", "title": "Slow", "place": [0, 0, 100, 100], "inFront": True, "minimised": False, "admin": False}
out = {}
mod._atspi_timeout = lambda ms: False
mod.list_windows = lambda: [win]
mod._a11y_set = lambda: None
mod._capture_png = lambda *a, **k: None
# A headless display: _frame_of asks status() and must not spend time probing X11.
mod.status = lambda: {"display": "headless"}
mod.PROBE_S = 0.25

class Node:
    def get_name(self): return "Slow"
    def get_child_count(self): return 3

def alive(w):
    return (object(), Node())

def never(w):
    time.sleep(30)

# 1. Ask the program for its name: one that answers is alive, one that never
# answers is hung. Only the hung one gets the sentence about closing it.
mod._app_for_window = alive
out["answers"] = mod._program_answers(win)
t0 = time.monotonic()
out["alive_say"] = mod._took_too_long_say(win)
out["alive_say_ms"] = int((time.monotonic() - t0) * 1000)
mod._app_for_window = never
t0 = time.monotonic()
out["noanswer"] = mod._program_answers(win, limit_s=0.25)
out["noanswer_ms"] = int((time.monotonic() - t0) * 1000)
t0 = time.monotonic()
out["hung_say"] = mod._took_too_long_say(win, limit_s=0.3)
out["hung_say_ms"] = int((time.monotonic() - t0) * 1000)

# 2. A look whose walk runs over its limit: the window that answered its name
# is too slow, never "doesn't respond". The walk gets the job's own limit,
# one second before timeoutMs (3200 -> 2.2 s, not the old fixed 3 s).
left = {}
def slow_walk(wnode, pid, frame, most, deadline, hidden):
    left["s"] = round(deadline - time.monotonic(), 2)
    time.sleep(max(0.0, deadline - time.monotonic()) + 0.05)
    return [], 0, True
mod._walk_controls = slow_walk
mod._app_for_window = alive
t0 = time.monotonic()
r = mod.look({"id": "ls", "mode": "look", "window": "w:1:2", "most": 20, "hidden": False, "picture": None, "timeoutMs": 3200})
out["look_slow"] = [r.get("ok"), r.get("reason"), r.get("detail")]
out["look_slow_ms"] = int((time.monotonic() - t0) * 1000)
out["look_slow_left"] = left.get("s")

# The same look when the program stopped answering for its name during the
# walk: now it is hung, and still answered before the job's timeoutMs.
calls = {"n": 0}
def alive_then_dead(w):
    calls["n"] += 1
    # The start probe and the look's own window node (calls 1 and 2) answer;
    # the name probe after the walk (call 3) does not.
    return (object(), Node()) if calls["n"] <= 2 else never(w)
mod._app_for_window = alive_then_dead
t0 = time.monotonic()
r = mod.look({"id": "lh", "mode": "look", "window": "w:1:2", "most": 20, "hidden": False, "picture": None, "timeoutMs": 1500})
out["look_hung"] = [r.get("ok"), r.get("reason"), r.get("detail")]
out["look_hung_ms"] = int((time.monotonic() - t0) * 1000)

# 3. The helper loop gives a look the job's own limit (timeoutMs 1700 -> 0.7 s)
# and names a walk that runs over it as too slow, not as a hung program.
left = {}
mod._app_for_window = alive
mod.handle = mod.look
t0 = time.monotonic()
r = mod._serve({"id": "lserve", "mode": "look", "window": "w:1:2", "most": 20, "hidden": False, "picture": None, "timeoutMs": 1700})
out["serve_look"] = [r.get("ok"), r.get("reason"), r.get("detail")]
out["serve_look_ms"] = int((time.monotonic() - t0) * 1000)
out["serve_look_left"] = left.get("s")

# 4. A call that never comes back is given up one second before timeoutMs;
# the answer says too slow when the program answers for its name, and hung
# when it does not. Both looks and steps.
def stuck(job):
    time.sleep(30)
mod.handle = stuck
for who, mode, tmo in (("serve_slow_look", "look", 1300), ("serve_slow_step", "step", 1400)):
    mod._app_for_window = alive
    t0 = time.monotonic()
    r = mod._serve({"id": who, "mode": mode, "window": "w:1:2", "timeoutMs": tmo})
    out[who] = [r.get("ok"), r.get("reason"), r.get("detail")]
    out[who + "_ms"] = int((time.monotonic() - t0) * 1000)
    mod._app_for_window = never
    t0 = time.monotonic()
    r = mod._serve({"id": who, "mode": mode, "window": "w:1:2", "timeoutMs": 1800})
    out[who.replace("slow", "hung")] = [r.get("ok"), r.get("reason"), r.get("detail")]
    out[who.replace("slow", "hung") + "_ms"] = int((time.monotonic() - t0) * 1000)

# 5. A step that wakes up past its deadline says the truth: the program
# answers for its name, so it was too slow; one that does not is hung.
mod._app_for_window = alive
expired = {"id": "s-low", "mode": "step", "window": "w:1:2", "do": "fly", "_deadline": time.monotonic() - 0.1}
out["given_up_slow"] = mod._given_up(expired, win)
out["user_active_slow"] = mod._user_active(win, expired)
out["given_up_no_win"] = mod._given_up()
st = mod.handle_step(expired)
out["step_slow"] = [st.get("ok"), st.get("reason"), st.get("detail"), st.get("did")]
mod._app_for_window = never
out["given_up_hung"] = mod._given_up(expired, win)
out["given_up_job_hung"] = mod._given_up(expired)
out["user_active_hung"] = mod._user_active(win, expired)
st = mod.handle_step(expired)
out["step_hung"] = [st.get("ok"), st.get("reason"), st.get("detail"), st.get("did")]
print(json.dumps(out))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 30000 });
  assert.equal(r.status, 0, `slow vs hung: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.answers, "alive", "the program that answers the name probe is alive");
  assert.equal(got.alive_say, SLOW_SAY, "a program that answers for its name is too slow, not hung");
  assert.ok(got.alive_say_ms < 5000, `an answering probe is instant: ${got.alive_say_ms} ms`);
  assert.equal(got.noanswer, "hung", "the program that never answers the name probe is hung");
  assert.ok(got.noanswer_ms >= 150 && got.noanswer_ms < 5000, `the name probe returns at its limit: ${got.noanswer_ms} ms`);
  assert.equal(got.hung_say, HUNG_SAY, "only a program that does not answer for its name gets the hung sentence");
  assert.ok(got.hung_say_ms >= 200 && got.hung_say_ms < 5000, `the hung sentence waits for the name probe: ${got.hung_say_ms} ms`);
  assert.deepEqual(got.look_slow, [false, "failed", SLOW_SAY], "a look whose walk runs over its limit is too slow, not hung");
  assert.ok(got.look_slow_left > 1 && got.look_slow_left <= 2.25, `the look gets the job's own limit, one second before timeoutMs: ${got.look_slow_left} s left`);
  assert.ok(got.look_slow_ms >= 2050 && got.look_slow_ms < 3200, `the look answered at its own limit: ${got.look_slow_ms} ms`);
  assert.deepEqual(got.look_hung, [false, "failed", HUNG_SAY], "when the program stops answering for its name, it is hung");
  assert.ok(got.look_hung_ms >= 1000 && got.look_hung_ms < 1500, `it still answered before timeoutMs: ${got.look_hung_ms} ms`);
  assert.deepEqual(got.serve_look, [false, "failed", SLOW_SAY], "a look given up by the helper loop is too slow when the program answers for its name");
  assert.ok(got.serve_look_left > 0 && got.serve_look_left <= 0.75, `the helper loop gives a look the job's own limit: ${got.serve_look_left} s left`);
  assert.ok(got.serve_look_ms >= 550 && got.serve_look_ms < 1700, `the look answered at its limit: ${got.serve_look_ms} ms`);
  assert.deepEqual(got.serve_slow_look, [false, "failed", SLOW_SAY], "a stuck look on an answering program is too slow");
  assert.ok(got.serve_slow_look_ms >= 250 && got.serve_slow_look_ms < 1300, `given up one second before timeoutMs: ${got.serve_slow_look_ms} ms`);
  assert.deepEqual(got.serve_slow_step, [false, "failed", SLOW_SAY], "a stuck step on an answering program is too slow");
  assert.ok(got.serve_slow_step_ms >= 350 && got.serve_slow_step_ms < 1400, `given up one second before timeoutMs: ${got.serve_slow_step_ms} ms`);
  assert.deepEqual(got.serve_hung_look, [false, "failed", HUNG_SAY], "a stuck look on a program that does not answer for its name is hung");
  assert.ok(got.serve_hung_look_ms >= 1000 && got.serve_hung_look_ms < 1800, `named as hung before timeoutMs: ${got.serve_hung_look_ms} ms`);
  assert.deepEqual(got.serve_hung_step, [false, "failed", HUNG_SAY], "a stuck step on a program that does not answer for its name is hung");
  assert.ok(got.serve_hung_step_ms >= 1000 && got.serve_hung_step_ms < 1800, `named as hung before timeoutMs: ${got.serve_hung_step_ms} ms`);
  assert.deepEqual([got.given_up_slow.ok, got.given_up_slow.reason, got.given_up_slow.detail], [false, "failed", SLOW_SAY], "a step past its deadline on an answering program is too slow");
  assert.deepEqual([got.user_active_slow.ok, got.user_active_slow.reason, got.user_active_slow.detail], [false, "failed", SLOW_SAY], "waiting for the user's pause past the deadline is too slow, not hung");
  assert.deepEqual([got.given_up_no_win.ok, got.given_up_no_win.reason, got.given_up_no_win.detail], [false, "failed", SLOW_SAY], "with no window to ask, it does not claim the program is hung");
  assert.deepEqual([got.given_up_hung.ok, got.given_up_hung.reason, got.given_up_hung.detail], [false, "failed", HUNG_SAY], "an answering window that does not answer for its name is hung");
  assert.deepEqual([got.given_up_job_hung.ok, got.given_up_job_hung.reason, got.given_up_job_hung.detail], [false, "failed", HUNG_SAY], "the job's own window is found for the name probe");
  assert.deepEqual([got.user_active_hung.ok, got.user_active_hung.reason, got.user_active_hung.detail], [false, "failed", HUNG_SAY], "waiting past the deadline on a hung program says hung");
  assert.deepEqual(got.step_slow, [false, "failed", SLOW_SAY, false], "a step past its deadline on an answering program is too slow and did nothing");
  assert.deepEqual(got.step_hung, [false, "failed", HUNG_SAY, false], "a step on a program that does not answer for its name is hung and did nothing");
});

test("linux: a look reads only what is showing: 5,000 rows, 50 of them showing", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed for the pretend nodes");
  const script = `
import importlib.util, json, sys, time
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
out = {}
class Node:
    def __init__(self, name, states, kids=None):
        self.name = name
        self.states = set(states)
        self.kids = list(kids or [])
    def get_name(self): return self.name
    def get_index_in_parent(self): return 0
    def get_child_count(self): return len(self.kids)
    def get_child_at_index(self, i): return self.kids[i]
rows = []
for i in range(5000):
    if i < 50:
        rows.append(Node("row %d" % i, {"SHOWING"}, [Node("cell %d" % i, {"SHOWING"})]))
    else:
        # A hidden row hides its children too: its showing child must not be read.
        rows.append(Node("row %d" % i, set(), [Node("hidden %d" % i, {"SHOWING"})]))
win = Node("window", {"SHOWING"}, rows)
touched = []
def state(o, name):
    touched.append(o.name)
    return name in o.states
mod._state = state
seen = []
def control(o, pid, indices, frame):
    seen.append(o.name)
    return {"id": "%d:%s" % (pid, ".".join(str(i) for i in indices)), "role": "button", "name": o.name, "place": [0, len(seen), 10, 10], "value": None, "hint": "", "on": True, "focused": False, "secret": False, "can": ["click"], "key": ""}
mod._control = control
mod.atspi_desktop = lambda: (None, None)
t0 = time.monotonic()
controls, more, too_slow = mod._walk_controls(win, 777, [0, 0], 200, time.monotonic() + 5, False)
out["ms"] = int((time.monotonic() - t0) * 1000)
out["names"] = [c["name"] for c in controls]
out["more"] = more
out["slow"] = too_slow
out["seen"] = len(seen)
out["touched"] = len(touched)
out["hidden_touched"] = [n for n in touched if n.startswith("hidden ")]
out["rows"] = len(rows)
print(json.dumps(out))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0, `on-screen walk: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.rows, 5000);
  const names = got.names;
  assert.equal(names.length, 100, "the 50 showing rows and their 50 showing cells, nothing else");
  assert.deepEqual(names.filter((n) => n.startsWith("row ")).sort((a, b) => Number(a.slice(4)) - Number(b.slice(4))), Array.from({ length: 50 }, (_, i) => `row ${i}`), "all 5,000 rows were asked their state, only the 50 showing rows were read");
  assert.deepEqual(names.filter((n) => n.startsWith("cell ")).sort((a, b) => Number(a.slice(5)) - Number(b.slice(5))), Array.from({ length: 50 }, (_, i) => `cell ${i}`));
  assert.equal(names.some((n) => n.startsWith("hidden ")), false, "a showing child of a hidden row is never read");
  assert.equal(got.hidden_touched.length, 0, "the walk never even asks the state of a child of a hidden row");
  assert.equal(got.seen, 100, "the walk visited only the showing nodes");
  assert.equal(got.touched, 5050, "the walk checked SHOWING on the 5,000 rows and the 50 showing cells only");
  assert.equal(got.more, 0);
  assert.equal(got.slow, false);
});

test("linux: SW20-20 rules are in the helper source: slow vs hung, the job's own limit, only showing", () => {
  const py = readFileSync(join(HERE, "skywake.py"), "utf8");
  assert.ok(py.includes('SLOW_SAY = "Reading this window took too long."'), "the same sentence as Windows");
  assert.ok(py.includes("def _took_too_long_say") && py.includes('if _program_answers(win, limit_s=limit_s) == "hung":'), "the words are chosen by asking the program for its name");
  assert.ok(py.includes("def _win_of"), "a job's window is found by its token for the helper loop and _given_up");
  assert.ok(py.includes('if _program_answers(win) == "hung":'), "the start probes of look and step still name a hung program at once");
  assert.equal(py.split('"detail": HUNG_SAY').length - 1, 2, "HUNG_SAY is written only at the start probes of look and step");
  assert.ok(py.includes("def look(job)") && py.includes('deadline = job.get("_deadline")') && py.includes("(tmo_ms - 1000) / 1000.0"), "a look gets the job's own limit, one second before timeoutMs");
  assert.equal(py.includes("deadline = time.monotonic() + 3.0"), false, "the fixed three seconds is gone");
  assert.ok(py.includes("too_slow") && py.includes("return controls, more, too_slow"), "the walk says when it ran out of time");
  assert.ok(py.includes('if ch is not None and _state(ch, "SHOWING"):'), "the walk enters only showing children");
  assert.ok(py.includes("return HUNG_SAY") && py.includes("return SLOW_SAY"), "the helper returns the two sentences");
});

// ── live in Ubuntu on our own windows ────────────────────────────────────────

const GTK_WINDOW = `import sys
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import GLib, Gtk
name, out = sys.argv[1], sys.argv[2]
open(out, "w").write("")
win = Gtk.Window(title=name)
win.set_default_size(420, 120)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
box.set_border_width(12)
entry = Gtk.Entry()
entry.set_placeholder_text("type here")
box.pack_start(entry, False, False, 0)
win.add(box)
def dump(*_):
    open(out, "w").write(entry.get_text())
entry.connect("changed", dump)
win.connect("destroy", Gtk.main_quit)
win.show_all()
win.present()
dump()
GLib.timeout_add(120, dump)
Gtk.main()
`;

const GTK_SLEEPER = `import sys
import time
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import GLib, Gtk
name, out, status, x, y = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5])
open(out, "w").write("")
open(status, "w").write("")
win = Gtk.Window(title=name)
win.set_default_size(420, 150)
win.set_position(Gtk.WindowPosition.NONE)
win.move(x, y)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
box.set_border_width(12)
entry = Gtk.Entry()
entry.set_placeholder_text("type here")
box.pack_start(entry, False, False, 0)
button = Gtk.Button(label="Freeze for 20 seconds")
box.pack_start(button, False, False, 0)
win.add(box)
frozen = {"busy": False}
def dump(*_):
    open(out, "w").write(entry.get_text())
def freeze(*_):
    if frozen["busy"]:
        return True
    frozen["busy"] = True
    dump()
    open(status, "w").write("sleeping")
    time.sleep(20)
    open(status, "w").write("awake")
    frozen["busy"] = False
    return True
button.connect("clicked", freeze)
win.connect("destroy", Gtk.main_quit)
entry.connect("changed", dump)
win.show_all()
win.present()
dump()
open(status, "w").write("ready")
GLib.timeout_add(150, lambda *_: (dump(), True)[1])
Gtk.main()
`;

const GTK_MIDSTEP = `import sys
import time
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import GLib, Gtk
name, out, status, x, y = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5])
open(out, "w").write("")
open(status, "w").write("")
win = Gtk.Window(title=name)
win.set_default_size(420, 120)
win.set_position(Gtk.WindowPosition.NONE)
win.move(x, y)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
box.set_border_width(12)
entry = Gtk.Entry()
entry.set_placeholder_text("type here")
box.pack_start(entry, False, False, 0)
win.add(box)
frozen = {"busy": False}
def dump(*_):
    open(out, "w").write(entry.get_text())
entry.connect("changed", dump)
def on_changed(*_):
    if frozen["busy"]:
        return
    frozen["busy"] = True
    dump()
    open(status, "w").write("sleeping")
    time.sleep(20)
    open(status, "w").write("awake")
    frozen["busy"] = False
entry.connect("changed", on_changed)
win.connect("destroy", Gtk.main_quit)
win.show_all()
win.present()
dump()
open(status, "w").write("ready")
GLib.timeout_add(150, lambda *_: (dump(), True)[1])
Gtk.main()
`;

const GTK_COUNTER = `import sys
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk
name, out, x, y = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
open(out, "w").write("0")
win = Gtk.Window(title=name)
win.set_default_size(420, 120)
win.set_position(Gtk.WindowPosition.NONE)
win.move(x, y)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
box.set_border_width(12)
button = Gtk.Button(label="Count once")
box.pack_start(button, False, False, 0)
win.add(box)
def clicked(*_):
    n = int(open(out).read() or "0")
    open(out, "w").write(str(n + 1))
button.connect("clicked", clicked)
win.connect("destroy", Gtk.main_quit)
win.show_all()
win.present()
Gtk.main()
`;

const GTK_SLOW = `import sys
import time
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk
name, out, status, x, y = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5])
open(out, "w").write("")
open(status, "w").write("")
win = Gtk.Window(title=name)
win.set_default_size(420, 150)
win.set_position(Gtk.WindowPosition.NONE)
win.move(x, y)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
box.set_border_width(12)
entry = Gtk.Entry()
entry.set_placeholder_text("type here")
box.pack_start(entry, False, False, 0)
button = Gtk.Button(label="Pause 2 seconds")
box.pack_start(button, False, False, 0)
win.add(box)
busy = {"on": False}
def dump(*_):
    open(out, "w").write(entry.get_text())
def pause(*_):
    if busy["on"]:
        return True
    busy["on"] = True
    dump()
    open(status, "w").write("sleeping")
    time.sleep(2)
    open(status, "w").write("awake")
    busy["on"] = False
    return True
button.connect("clicked", pause)
entry.connect("changed", dump)
win.connect("destroy", Gtk.main_quit)
win.show_all()
win.present()
dump()
open(status, "w").write("ready")
Gtk.main()
`;

const GTK_LABEL = `import sys
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk
name, out, x, y = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
open(out, "w").write("")
win = Gtk.Window(title=name)
win.set_default_size(420, 140)
win.set_position(Gtk.WindowPosition.NONE)
win.move(x, y)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
box.set_border_width(12)
label = Gtk.Label(label="Nothing saved yet.")
label.set_xalign(0)
box.pack_start(label, False, False, 0)
button = Gtk.Button(label="Save note")
box.pack_start(button, False, False, 0)
win.add(box)
def save(*_):
    label.set_text("Saved 1: gtk form wrote 2 letters.")
    open(out, "w").write("saved")
button.connect("clicked", save)
win.connect("destroy", Gtk.main_quit)
win.show_all()
win.present()
Gtk.main()
`;

// Counts pixels in the pointer overlay's shape mask that are darker than the
// darkest colour the pointer uses (its fill or its edge).
const OVERLAY_MASK = `import json
import sys
import time
from Xlib import X, display
from Xlib.ext import shape
def hexrgb(h):
    h = h.lstrip("#")
    return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
def lum(r, g, b):
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
mode = sys.argv[1] if len(sys.argv) > 1 else "once"
target_wid = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2] != "-" else 0
fill = sys.argv[3] if len(sys.argv) > 3 else "#9333EA"
edge = sys.argv[4] if len(sys.argv) > 4 else "#FFFFFF"
seconds = float(sys.argv[5]) if len(sys.argv) > 5 else 1.2
darkest = min(lum(*hexrgb(fill)), lum(*hexrgb(edge)))
d = display.Display()
root = d.screen().root
tg = None
if target_wid:
    tw = d.create_resource_object("window", target_wid)
    g0 = tw.get_geometry()
    t0 = root.translate_coords(tw, 0, 0)
    tg = (int(t0.x), int(t0.y), int(g0.width), int(g0.height))
def pixels_of(w):
    r = shape.get_rectangles(w, shape.SK.Bounding)
    px = set()
    for q in r.rectangles:
        for y in range(int(q.y), int(q.y) + int(q.height)):
            for x in range(int(q.x), int(q.x) + int(q.width)):
                px.add((x, y))
    return px
def overlays():
    out = []
    for w in root.query_tree().children:
        try:
            a = w.get_attributes()
            if not (a.override_redirect and a.map_state == X.IsViewable):
                continue
            g = w.get_geometry()
            if tg is not None and (int(g.x), int(g.y), int(g.width), int(g.height)) != tg:
                continue
            if int(g.width) < 30 or int(g.height) < 30:
                continue
            px = pixels_of(w)
            if px:
                out.append((w, g, px))
        except Exception:
            continue
    return out
def check(ov):
    w, g, before = ov
    ox, oy, ow, oh = int(g.x), int(g.y), int(g.width), int(g.height)
    img = root.get_image(ox, oy, ow, oh, X.ZPixmap, 0xFFFFFFFF)
    pixels = before & pixels_of(w)
    if not pixels:
        return None
    data = img.data
    bpl = ow * 4
    bad = 0
    min_l = 999.0
    samples = []
    for (x, y) in pixels:
        o = y * bpl + x * 4
        b = data[o]
        gg = data[o + 1]
        rr = data[o + 2]
        l = lum(rr, gg, b)
        if l < min_l:
            min_l = l
        if l < darkest - 2.0:
            bad += 1
            if len(samples) < 4:
                samples.append([ox + x, oy + y, rr, gg, b])
    return {"mask_pixels": len(pixels), "bad": bad, "min_lum": round(min_l, 1), "bad_samples": samples, "geom": [ox, oy, ow, oh]}
out = {"mode": mode, "darkest": round(darkest, 1), "fill": fill, "edge": edge}
if mode == "once":
    ovs = overlays()
    out["overlays"] = len(ovs)
    if ovs:
        c = check(ovs[0])
        if c is None:
            out["changed_during_capture"] = True
        else:
            out.update(c)
else:
    end = time.monotonic() + seconds
    frames = 0
    seen = 0
    max_bad = 0
    min_lum = 999.0
    max_mask = 0
    sample_bad = []
    while time.monotonic() < end:
        ovs = overlays()
        frames += 1
        for ov in ovs[:1]:
            seen += 1
            c = check(ov)
            if c is None:
                continue
            if c["bad"] > max_bad:
                max_bad = c["bad"]
                sample_bad = c["bad_samples"]
            if c["min_lum"] < min_lum:
                min_lum = c["min_lum"]
            if c["mask_pixels"] > max_mask:
                max_mask = c["mask_pixels"]
        time.sleep(0.012)
    out.update({"frames": frames, "seen": seen, "max_bad": max_bad, "min_lum": round(min_lum, 1) if min_lum < 999 else None, "max_mask": max_mask, "bad_samples": sample_bad})
print(json.dumps(out))
`;

function liveTools() {
  const py = spawnSync("python3", ["-c", "import gi; gi.require_version('Gtk','3.0'); gi.require_version('Atspi','2.0'); from gi.repository import Gtk, Atspi; print('ok')"], { encoding: "utf8" });
  const xdo = spawnSync("xdotool", ["--version"], { encoding: "utf8" });
  return { py: py.status === 0 && String(py.stdout).includes("ok"), xdotool: xdo.status === 0, display: Boolean(process.env.DISPLAY) };
}

test("live: status() says x11 with all three ways, and the helper answers one line per job", { skip: !LIVE, timeout: 30000 }, async (t) => {
  const s = await mod.status({ env: { ...process.env }, timeoutMs: 15000 });
  assert.equal(s.ready, true, `status: ${JSON.stringify(s)}`);
  assert.equal(s.display, "x11");
  assert.deepEqual(s.ways, ["direct", "own", "front"]);
  assert.deepEqual(s.missing, []);

  const h = mod.helper();
  const child = spawn(h.command, h.args, { env: { ...process.env, ...h.env }, stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout });
  const queue = [];
  lines.on("line", (line) => queue.push(line));
  const ask = async (job) => {
    child.stdin.write(`${JSON.stringify(job)}\n`);
    const end = Date.now() + 8000;
    while (Date.now() < end) {
      if (queue.length) return JSON.parse(queue.shift());
      await sleep(20);
    }
    throw new Error("helper gave no answer");
  };
  try {
    const a = await ask({ v: 2, id: "s", mode: "status" });
    assert.equal(a.ok, true);
    assert.equal(a.display, "x11");
    const b = await ask({ v: 2, id: "w", mode: "windows" });
    assert.equal(b.ok, true);
    assert.ok(Array.isArray(b.windows), "windows is a list");
  } finally {
    child.stdin.end();
    child.kill();
  }
});

test("linux: X11 confirms keyboard return even when GTK drops FOCUSED until the second pointer arrives", () => {
  const returned = ownFocusTrial(0, 0);
  assert.equal(returned.out.did, true, returned.out.detail);
  assert.equal(returned.focus, 1001);
  assert.deepEqual(returned.typed, ["h", "i"]);
  const unconfirmed = ownFocusTrial(0, 2);
  assert.match(unconfirmed.out.detail, /second pointer/);
  assert.deepEqual(unconfirmed.typed, []);
});

test("live: the user types in the front GTK window while own types into the one behind", { skip: !LIVE, timeout: 90000 }, async (t) => {
  const tools = liveTools();
  if (!tools.py || !tools.xdotool || !tools.display) {
    t.skip(`needs python3+gi, xdotool and an X11 DISPLAY (${JSON.stringify(tools)})`);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "skywake-live-"));
  const winPy = join(dir, "win.py");
  writeFileSync(winPy, GTK_WINDOW);
  const aOut = join(dir, "a.txt");
  const bOut = join(dir, "b.txt");
  const env = { ...process.env, GDK_BACKEND: "x11" };
  delete env.WAYLAND_DISPLAY;
  const xdo = (args) => spawnSync("xdotool", args, { encoding: "utf8", env });
  const procs = [];
  let helper = null;
  try {
    const launch = (name, out) => {
      const p = spawn("python3", [winPy, name, out], { env, stdio: "ignore" });
      procs.push(p);
      return p;
    };
    launch("SW20-LB", bOut);
    await sleep(700);
    launch("SW20-LA", aOut);
    await sleep(1500);
    for (const p of procs) assert.equal(p.exitCode, null, "a GTK window ended early (is an X11 DISPLAY there?)");

    helper = spawn(mod.helper().command, mod.helper().args, { env: { ...process.env, ...mod.helper().env }, stdio: ["pipe", "pipe", "pipe"] });
    const queue = [];
    createInterface({ input: helper.stdout }).on("line", (line) => queue.push(line));
    let seq = 0;
    const ask = async (job) => {
      helper.stdin.write(`${JSON.stringify({ v: 2, id: `j${++seq}`, ...job })}\n`);
      const end = Date.now() + 12000;
      while (Date.now() < end) {
        if (queue.length) return JSON.parse(queue.shift());
        await sleep(20);
      }
      throw new Error("helper gave no answer");
    };
    const read = (file) => {
      try {
        return readFileSync(file, "utf8");
      } catch {
        return "";
      }
    };

    const find = async (title) => {
      const end = Date.now() + 12000;
      while (Date.now() < end) {
        const r = await ask({ mode: "windows" });
        const w = (r.windows ?? []).find((x) => x.title === title);
        if (w) return w;
        await sleep(150);
      }
      throw new Error(`window ${title} did not appear`);
    };
    const A = await find("SW20-LA");
    const B = await find("SW20-LB");
    const widA = A.window.split(":").pop();
    const aw = xdo(["windowactivate", "--sync", widA]);
    assert.equal(aw.status, 0, `windowactivate: ${aw.stderr}`);
    await sleep(500);
    xdo(["key", "ctrl+a", "BackSpace"]);
    xdo(["type", "--delay", "40", "before-"]);
    await sleep(350);
    assert.equal(read(aOut), "before-", "the user's letters reach the front window");

    const look = await ask({ mode: "look", window: B.window, most: 50, hidden: false, picture: null });
    assert.equal(look.ok, true, `look: ${JSON.stringify(look)}`);
    const field = (look.controls ?? []).find((c) => c.role === "field");
    assert.ok(field, "the GTK entry is found as a field");
    assert.equal(field.secret, false);

    const userText = "during-ABCDEFGHIJ-0123456789";
    const typing = spawn("xdotool", ["type", "--delay", "75", userText], { env, stdio: "ignore" });
    const typingDone = new Promise((done) => typing.on("exit", done));
    await sleep(350);
    const r = await ask({
      mode: "step", do: "type", window: B.window,
      control: { id: field.id, role: field.role, name: field.name, place: field.place },
      text: " own-\u00e9", clear: false, enter: false, ways: ["own"], quietMs: 2000, waitQuietMs: 0,
      stop: join(dir, "no-stop"), timeoutMs: 8000,
    });
    await typingDone;
    await sleep(350);

    assert.equal(r.ok, true, `own answer: ${JSON.stringify(r)}`);
    assert.equal(r.way, "own");
    assert.equal(r.did, true, "the text read back from B");
    assert.equal(read(bOut), " own-\u00e9", "B has the accented text");
    assert.equal(read(aOut), "before-" + userText, "the front window kept every letter typed during the step");
    assert.equal(r.frontStayed, true, `frontStayed: ${JSON.stringify(r)}`);
    assert.equal(r.flew, false, "a step without a pointer reports flew false");

    await sleep(200);
    const focus = xdo(["getwindowfocus"]).stdout.trim();
    assert.equal(focus, widA, "core focus is the user's window after the step");

    const typing2 = spawn("xdotool", ["type", "--delay", "75", "again-"], { env, stdio: "ignore" });
    const typing2Done = new Promise((done) => typing2.on("exit", done));
    await sleep(250);
    const r2 = await ask({
      mode: "step", do: "type", window: B.window,
      control: { id: field.id, role: field.role, name: field.name, place: field.place },
      text: "fresh-\u00e9", clear: true, enter: false, ways: ["own"], quietMs: 2000, waitQuietMs: 0,
      stop: join(dir, "no-stop"), timeoutMs: 8000,
    });
    await typing2Done;
    await sleep(300);
    assert.equal(r2.ok, true, `clear+type answer: ${JSON.stringify(r2)}`);
    assert.equal(r2.did, true);
    assert.equal(read(bOut), "fresh-\u00e9", "clear replaced B's text");
    assert.equal(read(aOut), "before-" + userText + "again-", "the front window kept the letters during clear+type");

    // enter:true with seeMs: the text is read back, Enter is pressed, entered and left are reported.
    const r3 = await ask({
      mode: "step", do: "type", window: B.window,
      control: { id: field.id, role: field.role, name: field.name, place: field.place },
      text: "enter-me", clear: true, enter: true, ways: ["own"], seeMs: 5000, quietMs: 2000, waitQuietMs: 0,
      stop: join(dir, "no-stop"), timeoutMs: 12000,
    });
    await sleep(200);
    assert.equal(r3.ok, true, `enter answer: ${JSON.stringify(r3)}`);
    assert.equal(r3.did, true);
    assert.equal(r3.entered, true, "Enter was pressed after the text was seen");
    assert.equal(r3.left, false, "a plain entry keeps its text, so left is false");

    // A picture of the covered window alone: a real PNG of its own size.
    const picPath = join(dir, "b.png");
    const pin = await ask({ mode: "look", window: B.window, most: 50, hidden: false, picture: picPath });
    assert.equal(pin.ok, true, `picture look: ${JSON.stringify(pin.picture)}`);
    assert.ok(pin.picture && pin.picture.width > 0 && pin.picture.height > 0, `picture: ${JSON.stringify(pin.picture)}`);
    const png = readFileSync(picPath);
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "a PNG was written");
    assert.ok(png.length > 100, "the picture has content");

    // The pointer flies to the field, reports flew/at, and takes no focus.
    const fly = await ask({
      mode: "step", do: "fly", window: B.window,
      control: { id: field.id, role: field.role, name: field.name, place: field.place },
      pointer: pointerFor({ ide: "opencode", label: "Live → B" }), from: null,
      quietMs: 50, waitQuietMs: 0, stop: join(dir, "no-stop"), timeoutMs: 8000, seeMs: 2500,
    });
    assert.equal(fly.ok, true, `fly: ${JSON.stringify(fly)}`);
    assert.equal(fly.flew, true, "the pointer was drawn (a covering window still covers it)");
    assert.ok(Array.isArray(fly.at) && fly.at.length === 2, `at: ${JSON.stringify(fly.at)}`);
    assert.equal(xdo(["getwindowfocus"]).stdout.trim(), widA, "the pointer took no focus");

    // A live test that would have caught the missing arrow: fly to the visible
    // front window A, photograph the overlay's place and count fill pixels
    // inside the arrow's polygon. It catches both the XPoint mask bug (the
    // polygon was not in the shape mask) and the frame-extents offset (the
    // arrow was drawn one title bar above its control centre).
    const lookA = await ask({ mode: "look", window: A.window, most: 50, hidden: false, picture: null });
    const fieldA = (lookA.controls ?? []).find((c) => c.role === "field");
    assert.ok(fieldA, "A's entry is found");
    const flyA = await ask({
      mode: "step", do: "fly", window: A.window,
      control: { id: fieldA.id, role: fieldA.role, name: fieldA.name, place: fieldA.place },
      pointer: pointerFor({ ide: "opencode", label: "Live → A" }), from: null,
      quietMs: 1, waitQuietMs: 0, stop: join(dir, "no-stop"), timeoutMs: 8000, seeMs: 2500,
    });
    assert.equal(flyA.ok, true, `fly to A: ${JSON.stringify(flyA)}`);
    assert.equal(flyA.flew, true, "the pointer flew to A");
    const geo = xdo(["getwindowgeometry", "--shell", widA]).stdout;
    const gx = Number((geo.match(/^X=(-?\d+)/m) || [])[1]);
    const gy = Number((geo.match(/^Y=(-?\d+)/m) || [])[1]);
    const tipX = gx + flyA.at[0];
    const tipY = gy + flyA.at[1];
    const rx = tipX - 40;
    const ry = tipY - 40;
    const rw = 160;
    const rh = 120;
    const shot = join(dir, "arrow.png");
    const capScript = join(dir, "cap.py");
    writeFileSync(
      capScript,
      [
        "import ctypes, importlib.util, os, sys",
        "os.environ.pop('WAYLAND_DISPLAY', None)",
        `spec = importlib.util.spec_from_file_location('sw', ${JSON.stringify(join(ROOT, "lib", "skywake", "linux", "skywake.py"))})`,
        "sw = importlib.util.module_from_spec(spec); spec.loader.exec_module(sw)",
        "x = sw._xcap()['x']; dpy = x.XOpenDisplay(None); root = ctypes.CDLL('libX11.so.6').XDefaultRootWindow(dpy)",
        "rx, ry, rw, rh = map(int, sys.argv[1:5])",
        "img = sw._grab_pixmap(x, dpy, root, rw, rh, rx, ry)",
        "open(sys.argv[5], 'wb').write(sw._png_bytes(rw, rh, img))",
        "",
      ].join("\n"),
    );
    const cap = spawnSync("python3", [capScript, String(rx), String(ry), String(rw), String(rh), shot], { env, encoding: "utf8" });
    assert.equal(cap.status, 0, `arrow capture: ${cap.stderr}`);
    const { w: arrowW, h: arrowH, rgb: arrowRgb } = pngRGB(shot);
    assert.equal(arrowW, rw);
    assert.equal(arrowH, rh);
    const ARROW = [[0, 0], [23.4, 8], [11.8, 11.8], [8, 23.4]];
    const inPoly = (px, py) => {
      let c = false;
      for (let i = 0, j = ARROW.length - 1; i < ARROW.length; j = i++) {
        const [xi, yi] = ARROW[i];
        const [xj, yj] = ARROW[j];
        if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) c = !c;
      }
      return c;
    };
    let fillPixels = 0;
    for (let y = 0; y < arrowH; y++) {
      for (let x = 0; x < arrowW; x++) {
        if (!inPoly(x - 40 + 0.5, y - 40 + 0.5)) continue;
        const i = (y * arrowW + x) * 3;
        if (Math.abs(arrowRgb[i] - 21) <= 14 && Math.abs(arrowRgb[i + 1] - 128) <= 14 && Math.abs(arrowRgb[i + 2] - 61) <= 14) fillPixels++;
      }
    }
    assert.ok(fillPixels >= 40, `the arrow is drawn: ${fillPixels} fill pixels (#15803D) inside its polygon; gx=${gx} gy=${gy} at=${JSON.stringify(flyA.at)} tip=${tipX},${tipY} rx=${rx} ry=${ry}; this is the live test that failed before the XPoint mask fix and the frame-extents alignment fix`);

    const helperDone = new Promise((done) => helper.on("exit", done));
    helper.stdin.end();
    const rc = await helperDone;
    helper = null;
    assert.equal(rc, 0, "the helper ended cleanly when its input closed");
    xdo(["type", "--delay", "40", "end"]);
    await sleep(350);
    assert.equal(read(aOut), "before-" + userText + "again-end", "the front window gets the user's letters after the helper ended");
    const focus2 = xdo(["getwindowfocus"]).stdout.trim();
    assert.equal(focus2, widA, "core focus is still the user's window after the helper ended");
  } finally {
    for (const p of procs) {
      try {
        p.kill();
      } catch {}
    }
    if (helper) {
      try {
        helper.kill();
      } catch {}
    }
    await sleep(150);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

test("live: front waits for the user's pause, types by keyboard, reads back and gives the front back", { skip: !LIVE, timeout: 90000 }, async (t) => {
  const tools = liveTools();
  if (!tools.py || !tools.xdotool || !tools.display) {
    t.skip(`needs python3+gi, xdotool and an X11 DISPLAY (${JSON.stringify(tools)})`);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "skywake-front-"));
  const winPy = join(dir, "win.py");
  writeFileSync(winPy, GTK_WINDOW);
  const aOut = join(dir, "fa.txt");
  const bOut = join(dir, "fb.txt");
  const env = { ...process.env, GDK_BACKEND: "x11" };
  delete env.WAYLAND_DISPLAY;
  const xdo = (args) => spawnSync("xdotool", args, { encoding: "utf8", env });
  const procs = [];
  let helper = null;
  try {
    const launch = (name, out) => {
      const p = spawn("python3", [winPy, name, out], { env, stdio: "ignore" });
      procs.push(p);
      return p;
    };
    launch("SW20-FB", bOut);
    await sleep(700);
    launch("SW20-FA", aOut);
    await sleep(1500);
    for (const p of procs) assert.equal(p.exitCode, null, "a GTK window ended early (is an X11 DISPLAY there?)");

    helper = spawn(mod.helper().command, mod.helper().args, { env: { ...process.env, ...mod.helper().env }, stdio: ["pipe", "pipe", "pipe"] });
    const queue = [];
    createInterface({ input: helper.stdout }).on("line", (line) => queue.push(line));
    let seq = 0;
    const ask = async (job) => {
      helper.stdin.write(`${JSON.stringify({ v: 2, id: `f${++seq}`, ...job })}\n`);
      const end = Date.now() + 12000;
      while (Date.now() < end) {
        if (queue.length) return JSON.parse(queue.shift());
        await sleep(20);
      }
      throw new Error("helper gave no answer");
    };
    const read = (file) => {
      try {
        return readFileSync(file, "utf8");
      } catch {
        return "";
      }
    };
    const find = async (title) => {
      const end = Date.now() + 12000;
      while (Date.now() < end) {
        const r = await ask({ mode: "windows" });
        const w = (r.windows ?? []).find((x) => x.title === title);
        if (w) return w;
        await sleep(150);
      }
      throw new Error(`window ${title} did not appear`);
    };
    const A = await find("SW20-FA");
    const B = await find("SW20-FB");
    const widA = A.window.split(":").pop();
    assert.equal(xdo(["windowactivate", "--sync", widA]).status, 0);
    await sleep(500);
    xdo(["key", "ctrl+a", "BackSpace"]);
    xdo(["type", "--delay", "40", "before-"]);
    await sleep(350);
    assert.equal(read(aOut), "before-", "the user's letters reach the front window");

    const look = await ask({ mode: "look", window: B.window, most: 50, hidden: false, picture: null });
    const field = (look.controls ?? []).find((c) => c.role === "field");
    assert.ok(field, "the GTK entry is found as a field");
    const ctl = { id: field.id, role: field.role, name: field.name, place: field.place };

    // The user is typing in A: front must wait waitQuietMs, then say user_active and touch nothing.
    const typing = spawn("xdotool", ["type", "--delay", "120", "typing-"], { env, stdio: "ignore" });
    const typingDone = new Promise((done) => typing.on("exit", done));
    await sleep(300);
    const busy = await ask({
      mode: "step", do: "type", window: B.window, control: ctl, text: "z", clear: false, enter: false,
      ways: ["front"], quietMs: 2000, waitQuietMs: 350, stop: join(dir, "no-stop"), timeoutMs: 9000,
    });
    await typingDone;
    await sleep(250);
    assert.equal(busy.ok, false, `busy answer: ${JSON.stringify(busy)}`);
    assert.equal(busy.reason, "user_active", "front waits for the user's pause anywhere");
    assert.equal(read(bOut), "", "nothing was typed while the user was working");
    assert.equal(read(aOut), "before-typing-", "the user's letters were untouched");
    assert.equal(xdo(["getactivewindow"]).stdout.trim(), widA, "the user's window stayed in front");

    const ptr0 = xdo(["getmouselocation"]).stdout.trim();
    await sleep(1700); // the user pauses
    const r = await ask({
      mode: "step", do: "type", window: B.window, control: ctl, text: " front-ok", clear: false, enter: false,
      ways: ["front"], quietMs: 1500, waitQuietMs: 5000, stop: join(dir, "no-stop"), timeoutMs: 12000,
    });
    await sleep(300);
    assert.equal(r.ok, true, `front answer: ${JSON.stringify(r)}`);
    assert.equal(r.way, "front");
    assert.equal(r.did, true, "the text read back from B");
    assert.equal(read(bOut), " front-ok", "B got the text");
    assert.equal(r.gaveBack, true, "the front was given back");
    assert.equal(r.frontStayed, false, "the front changed for the step");
    assert.equal(xdo(["getactivewindow"]).stdout.trim(), widA, "the user's window is in front again");
    assert.equal(xdo(["getmouselocation"]).stdout.trim(), ptr0, "the real mouse never moved");
    assert.equal(read(aOut), "before-typing-", "the user's window kept its text");

    // enter:true through the front way: entered true and left measured on the same field.
    await sleep(1700);
    const r2 = await ask({
      mode: "step", do: "type", window: B.window, control: ctl, text: "go", clear: true, enter: true,
      ways: ["front"], seeMs: 5000, quietMs: 1500, waitQuietMs: 5000, stop: join(dir, "no-stop"), timeoutMs: 12000,
    });
    await sleep(250);
    assert.equal(r2.ok, true, `front enter answer: ${JSON.stringify(r2)}`);
    assert.equal(r2.did, true);
    assert.equal(r2.entered, true, "Enter was pressed after the text was seen");
    assert.equal(r2.left, false, "a plain entry keeps its text, so left is false");
    assert.equal(r2.gaveBack, true, "the front was given back after Enter");
    assert.equal(xdo(["getactivewindow"]).stdout.trim(), widA, "the user's window is in front again after Enter");
    assert.equal(xdo(["getmouselocation"]).stdout.trim(), ptr0, "the real mouse never moved");

    const helperDone = new Promise((done) => helper.on("exit", done));
    helper.stdin.end();
    const rc = await helperDone;
    helper = null;
    assert.equal(rc, 0, "the helper ended cleanly when its input closed");
  } finally {
    for (const p of procs) {
      try {
        p.kill();
      } catch {}
    }
    if (helper) {
      try {
        helper.kill();
      } catch {}
    }
    await sleep(150);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

// A GTK entry whose placeholder is its hint, and a Chromium input whose
// placeholder is its name: only a text equal to the hint counts as empty.
const HINT_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>SW20-Hint</title></head>
<body>
<h1>Hint test</h1>
<input id="name" type="text" placeholder="Your name" autofocus>
<button id="save">Save</button>
<textarea id="note" placeholder="Write a note"></textarea>
</body></html>
`;

function chromiumBinary() {
  const wanted = process.env.SKYWAKE_CHROMIUM || process.env.CHROMIUM || process.env.CHROME_PATH;
  if (wanted && existsSync(wanted)) return wanted;
  const candidates = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/snap/bin/chromium"];
  const cache = join(homedir(), ".cache", "ms-playwright");
  if (existsSync(cache)) {
    for (const dir of readdirSync(cache).filter((n) => /^chromium-/.test(n)).sort().reverse()) {
      for (const rel of ["chrome-linux64/chrome", "chrome-linux/chrome"]) candidates.push(join(cache, dir, rel));
    }
  }
  return candidates.find((p) => existsSync(p)) ?? null;
}

// A fresh profile may need a long first start. Give the page its own loading
// budget starting at the browser's first X11 window, even if it has no title.
async function waitForHintBrowser({ proc, windows, stderr, now = Date.now, pause = sleep }) {
  const startupEnd = now() + 60000;
  let pageEnd = null;
  while (true) {
    const all = await windows();
    const own = all.filter((w) => w.window.startsWith(`w:${proc.pid}:`));
    // A launcher can start a browser under another PID.
    const ready = all.find((w) => /chrom/i.test(w.program) && w.title?.startsWith("SW20-Hint"));
    if (ready) return ready;
    if (own.length && pageEnd === null) pageEnd = now() + 20000;
    const status = proc.signalCode ? `signal ${proc.signalCode}` : proc.exitCode !== null ? `exit code ${proc.exitCode}` : null;
    if (status || now() >= (pageEnd ?? startupEnd)) {
      throw new Error(`Chromium window did not appear: ${proc.spawnfile} pid ${proc.pid} ${status ?? "still running"}; X11 windows: ${JSON.stringify(own)}; stderr: ${stderr()}`);
    }
    await pause(250);
  }
}

test("Chromium hint waits for a cold X11 start and reports the browser's own windows on exit", async () => {
  let ms = 0;
  const proc = { spawnfile: "/opt/chrome", pid: 51, exitCode: null, signalCode: null };
  const own = { window: "w:51:1", title: "Starting", program: "chrome" };
  const other = { window: "w:511:2", title: "Unrelated", program: "chrome" };
  const options = {
    proc, now: () => ms, pause: async (delay) => { ms += delay; }, stderr: () => "test stderr",
    windows: async () => ms < 55000 ? [other] : [other, { ...own, title: ms < 65000 ? "Starting" : "SW20-Hint" }],
  };
  assert.equal((await waitForHintBrowser(options)).window, own.window);
  await assert.rejects(waitForHintBrowser({ ...options, windows: async () => [other] }), /still running; X11 windows: \[\]/);
  proc.exitCode = 17;
  await assert.rejects(waitForHintBrowser({ ...options, windows: async () => [other, own] }), (error) => {
    assert.match(error.message, /\/opt\/chrome.*exit code 17.*w:51:1.*Starting.*test stderr/);
    assert.doesNotMatch(error.message, /Unrelated/);
    return true;
  });
});

test("live: a field's hint text reads empty (GTK); Chromium's placeholder is its name, not its hint", { skip: !LIVE, timeout: 150000 }, async (t) => {
  const tools = liveTools();
  const chrome = chromiumBinary();
  if (!tools.py || !tools.xdotool || !tools.display) {
    t.skip(`needs python3+gi, xdotool and an X11 DISPLAY (${JSON.stringify(tools)})`);
    return;
  }
  if (!chrome) {
    t.skip("needs Chromium for the placeholder check (set SKYWAKE_CHROMIUM to its path)");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "skywake-hint-"));
  const winPy = join(dir, "win.py");
  writeFileSync(winPy, GTK_WINDOW);
  const page = join(dir, "hint.html");
  writeFileSync(page, HINT_PAGE);
  const out = join(dir, "gtk.txt");
  const profile = join(dir, "chrome-profile");
  const env = { ...process.env, GDK_BACKEND: "x11" };
  delete env.WAYLAND_DISPLAY;
  // Chromium asks the session's accessibility bus; tell it where that is when dbus knows.
  const a11y = spawnSync(
    "python3",
    ["-c", "import dbus; b=dbus.SessionBus(); print(b.call_blocking('org.a11y.Bus','/org/a11y/bus','org.a11y.Bus','GetAddress','',(),timeout=2.0))"],
    { encoding: "utf8", env },
  );
  if (a11y.status === 0 && a11y.stdout.trim()) env.AT_SPI_BUS_ADDRESS = a11y.stdout.trim();
  const xdo = (args) => spawnSync("xdotool", args, { encoding: "utf8", env });
  const procs = [];
  let helper = null;
  try {
    procs.push(spawn("python3", [winPy, "SW20-HintG", out], { env, stdio: "ignore" }));
    await sleep(700);
    let chromeSaid = "";
    const chromeProc = spawn(
      chrome,
      [
        "--no-sandbox",
        "--force-renderer-accessibility",
        "--enable-features=Accessibility",
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--window-size=900,600",
        "--window-position=100,80",
        `file://${page}`,
      ],
      { env: { ...env, ACCESSIBILITY_ENABLED: "1" }, stdio: ["ignore", "ignore", "pipe"] },
    );
    chromeProc.stderr.on("data", (chunk) => { chromeSaid = (chromeSaid + chunk.toString()).slice(-2000); });
    procs.push(chromeProc);
    helper = spawn(mod.helper().command, mod.helper().args, { env: { ...process.env, ...mod.helper().env }, stdio: ["pipe", "pipe", "pipe"] });
    const queue = [];
    createInterface({ input: helper.stdout }).on("line", (line) => queue.push(line));
    let seq = 0;
    const ask = async (job, waitMs = 12000) => {
      helper.stdin.write(`${JSON.stringify({ v: 2, id: `h${++seq}`, ...job })}\n`);
      const end = Date.now() + waitMs;
      while (Date.now() < end) {
        if (queue.length) return JSON.parse(queue.shift());
        await sleep(20);
      }
      throw new Error("helper gave no answer");
    };
    const findGtk = async () => {
      const end = Date.now() + 20000;
      let seen = [];
      while (Date.now() < end) {
        const r = await ask({ mode: "windows" });
        seen = (r.windows ?? []).map((w) => `${w.program}:${w.title}`);
        const w = (r.windows ?? []).find((w) => w.title === "SW20-HintG");
        if (w) return w;
        await sleep(250);
      }
      throw new Error(`GTK window did not appear; windows seen: ${JSON.stringify(seen.slice(0, 8))}`);
    };
    const fieldNamed = (look, name) => (look.controls ?? []).find((c) => c.role === "field" && c.name === name);

    // GTK: placeholder-text is the field's hint, and text equal to it is empty.
    const g = await findGtk();
    const gl0 = await ask({ mode: "look", window: g.window, most: 50, hidden: false, picture: null });
    assert.equal(gl0.ok, true, `GTK look: ${JSON.stringify(gl0)}`);
    const gf = fieldNamed(gl0, "type here");
    assert.ok(gf, "the GTK entry is found");
    assert.equal(gf.hint, "type here", "GTK exposes the placeholder as the hint");
    assert.equal(gf.value, "", "an empty GTK entry is empty");
    const gt = await ask({
      mode: "step", do: "type", window: g.window,
      control: { id: gf.id, role: gf.role, name: gf.name, place: gf.place },
      text: "type here", clear: false, enter: false, ways: ["direct", "own", "front"], quietMs: 100,
      waitQuietMs: 0, stop: join(dir, "no-stop"), timeoutMs: 8000,
    });
    assert.equal(gt.ok, true, `GTK type answer: ${JSON.stringify(gt)}`);
    assert.equal(gt.did, true, `a typed hint counts as arrived: ${JSON.stringify(gt)}`);
    assert.equal(gt.value, "", "the handed-out value is empty when the field holds only its hint");
    await sleep(350);
    assert.equal(readFileSync(out, "utf8"), "type here", "the GTK entry really holds its hint text once");
    const gl = await ask({ mode: "look", window: g.window, most: 50, hidden: false, picture: null });
    const gf2 = fieldNamed(gl, "type here");
    assert.ok(gf2, "the GTK entry is found after typing");
    assert.equal(gf2.hint, "type here");
    assert.equal(gf2.value, "", "a text exactly equal to the hint reads empty in a look");
    const gp = await ask({
      mode: "step", do: "press", key: "home", window: g.window,
      control: { id: gf2.id, role: gf2.role, name: gf2.name, place: gf2.place },
      ways: ["own"], quietMs: 100, waitQuietMs: 0, stop: join(dir, "no-stop"), timeoutMs: 8000,
    });
    assert.equal(gp.ok, true, `GTK press answer: ${JSON.stringify(gp)}`);
    assert.equal(gp.value, "", "a text exactly equal to the hint reads empty in a step too");

    // Chromium: the placeholder is the control's name and its hint is empty, so
    // the same words typed by the user are the user's text (only the hint counts).
    const c = await waitForHintBrowser({
      proc: chromeProc, windows: async () => (await ask({ mode: "windows" })).windows ?? [], stderr: () => chromeSaid,
    });
    let cf = null;
    for (let i = 0; i < 20 && !cf; i++) {
      const cl = await ask({ mode: "look", window: c.window, most: 80, hidden: i > 0, picture: null });
      cf = fieldNamed(cl, "Your name");
      if (!cf) await sleep(300);
    }
    assert.ok(cf, "the Chromium input with a placeholder is found by its name");
    assert.equal(cf.hint, "", "Chromium's placeholder is the control's name, not its hint");
    assert.equal(cf.value, "");
    const cwid = c.window.split(":").pop();
    assert.equal(xdo(["windowactivate", "--sync", cwid]).status, 0, "Chromium window can be activated");
    await sleep(400);
    xdo(["type", "--delay", "50", "Your name"]);
    let cf2 = null;
    for (let i = 0; i < 20 && !cf2; i++) {
      await sleep(250);
      const cl = await ask({ mode: "look", window: c.window, most: 80, hidden: false, picture: null });
      const f = fieldNamed(cl, "Your name");
      if (f && f.value === "Your name") cf2 = f;
    }
    assert.ok(cf2, "the Chromium field's typed value was read back");
    assert.equal(cf2.value, "Your name", "the same words as Chromium's placeholder stay the user's text, because its hint is empty");

    const helperDone = new Promise((done) => helper.on("exit", done));
    helper.stdin.end();
    const rc = await helperDone;
    helper = null;
    assert.equal(rc, 0, "the helper ended cleanly when its input closed");
  } finally {
    for (const p of procs) {
      try {
        p.kill();
      } catch {}
    }
    if (helper) {
      try {
        helper.kill();
      } catch {}
    }
    await sleep(250);
    spawnSync("pkill", ["-f", profile], { encoding: "utf8" });
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

test("live: typing the hint once is not written twice", { skip: !LIVE, timeout: 90000 }, async (t) => {
  const tools = liveTools();
  if (!tools.py || !tools.xdotool || !tools.display) {
    t.skip(`needs python3+gi, xdotool and an X11 DISPLAY (${JSON.stringify(tools)})`);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "skywake-hint-once-"));
  const winPy = join(dir, "win.py");
  writeFileSync(winPy, GTK_WINDOW);
  const out = join(dir, "gtk.txt");
  const env = { ...process.env, GDK_BACKEND: "x11" };
  delete env.WAYLAND_DISPLAY;
  const procs = [];
  let helper = null;
  const held = () => readFileSync(out, "utf8");
  try {
    procs.push(spawn("python3", [winPy, "SW20-HintOnce", out], { env, stdio: "ignore" }));
    await sleep(700);
    helper = spawn(mod.helper().command, mod.helper().args, { env: { ...process.env, ...mod.helper().env }, stdio: ["pipe", "pipe", "pipe"] });
    const queue = [];
    createInterface({ input: helper.stdout }).on("line", (line) => queue.push(line));
    let seq = 0;
    const ask = async (job, waitMs = 12000) => {
      helper.stdin.write(`${JSON.stringify({ v: 2, id: `o${++seq}`, ...job })}\n`);
      const end = Date.now() + waitMs;
      while (Date.now() < end) {
        if (queue.length) return JSON.parse(queue.shift());
        await sleep(20);
      }
      throw new Error("helper gave no answer");
    };
    const find = async () => {
      const end = Date.now() + 20000;
      while (Date.now() < end) {
        const r = await ask({ mode: "windows" });
        const w = (r.windows ?? []).find((x) => x.title === "SW20-HintOnce");
        if (w) return w;
        await sleep(250);
      }
      throw new Error("GTK hint window did not appear");
    };
    const fieldOf = async (win) => {
      const look = await ask({ mode: "look", window: win.window, most: 50, hidden: false, picture: null });
      assert.equal(look.ok, true, `look: ${JSON.stringify(look)}`);
      const f = (look.controls ?? []).find((c) => c.role === "field" && c.name === "type here");
      assert.ok(f, "the GTK entry is found");
      return f;
    };
    const typeInto = async (win, field, text, clear) => ask({
      mode: "step", do: "type", window: win.window,
      control: { id: field.id, role: field.role, name: field.name, place: field.place },
      text, clear, enter: false, ways: ["direct", "own", "front"], quietMs: 100,
      waitQuietMs: 0, stop: join(dir, "no-stop"), timeoutMs: 8000,
    });

    const g = await find();
    let field = await fieldOf(g);
    assert.equal(held(), "", "the GTK entry starts empty");

    const first = await typeInto(g, field, "type here", false);
    assert.equal(first.ok, true, `clear false: ${JSON.stringify(first)}`);
    assert.equal(first.did, true, "typing the hint counts as arrived");
    assert.equal(first.value, "", "the shown value is empty when the text is the hint");
    await sleep(350);
    assert.equal(held(), "type here", "the GTK entry holds the hint once, not twice");

    field = await fieldOf(g);
    const cleared = await typeInto(g, field, "", true);
    assert.equal(cleared.ok, true, `clear empty: ${JSON.stringify(cleared)}`);
    await sleep(250);
    assert.equal(held(), "", "the GTK entry is empty again");

    field = await fieldOf(g);
    const again = await typeInto(g, field, "type here", true);
    assert.equal(again.ok, true, `clear true: ${JSON.stringify(again)}`);
    assert.equal(again.did, true, "clear true with the hint counts as arrived");
    assert.equal(again.value, "", "the shown value is empty after typing the hint");
    await sleep(350);
    assert.equal(held(), "type here", "clear true still holds the hint once");

    field = await fieldOf(g);
    const more = await typeInto(g, field, "type here too", true);
    assert.equal(more.ok, true, `type here too: ${JSON.stringify(more)}`);
    assert.equal(more.did, true);
    assert.equal(more.value, "type here too");
    await sleep(350);
    assert.equal(held(), "type here too", "the longer text is held once");

    const helperDone = new Promise((done) => helper.on("exit", done));
    helper.stdin.end();
    const rc = await helperDone;
    helper = null;
    assert.equal(rc, 0, "the helper ended cleanly when its input closed");
  } finally {
    for (const p of procs) {
      try { p.kill(); } catch {}
    }
    if (helper) {
      try { helper.kill(); } catch {}
    }
    await sleep(150);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("live: animations off in a HOME of our own, the pointer stands and flew is false", { skip: !LIVE, timeout: 60000 }, async (t) => {
  const tools = liveTools();
  if (!tools.py || !tools.xdotool || !tools.display) {
    t.skip(`needs python3+gi, xdotool and an X11 DISPLAY (${JSON.stringify(tools)})`);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "skywake-anim-"));
  const home = join(dir, "home");
  const gtkDir = join(home, ".config", "gtk-3.0");
  mkdirSync(gtkDir, { recursive: true });
  writeFileSync(join(gtkDir, "settings.ini"), "[Settings]\ngtk-enable-animations=false\n");
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "gsettings"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const winPy = join(dir, "win.py");
  writeFileSync(winPy, GTK_WINDOW);
  const out = join(dir, "gtk.txt");
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH || ""}`,
    GDK_BACKEND: "x11",
  };
  delete env.WAYLAND_DISPLAY;
  const procs = [];
  let helper = null;
  try {
    procs.push(spawn("python3", [winPy, "SW20-AnimOff", out], { env, stdio: "ignore" }));
    await sleep(700);
    helper = spawn(mod.helper().command, mod.helper().args, { env: { ...env, ...mod.helper().env }, stdio: ["pipe", "pipe", "pipe"] });
    const queue = [];
    createInterface({ input: helper.stdout }).on("line", (line) => queue.push(line));
    let seq = 0;
    const ask = async (job, waitMs = 12000) => {
      helper.stdin.write(`${JSON.stringify({ v: 2, id: `a${++seq}`, ...job })}\n`);
      const end = Date.now() + waitMs;
      while (Date.now() < end) {
        if (queue.length) return JSON.parse(queue.shift());
        await sleep(20);
      }
      throw new Error("helper gave no answer");
    };
    let win = null;
    const end = Date.now() + 20000;
    while (Date.now() < end && !win) {
      const r = await ask({ mode: "windows" });
      win = (r.windows ?? []).find((x) => x.title === "SW20-AnimOff") ?? null;
      if (!win) await sleep(250);
    }
    assert.ok(win, "the GTK window appeared");
    const look = await ask({ mode: "look", window: win.window, most: 50, hidden: false, picture: null });
    const field = (look.controls ?? []).find((c) => c.role === "field");
    assert.ok(field, "the entry is found");
    const fly = await ask({
      mode: "step", do: "fly", window: win.window,
      control: { id: field.id, role: field.role, name: field.name, place: field.place },
      pointer: pointerFor({ ide: "grok", label: "Anim off" }), from: null,
      quietMs: 50, waitQuietMs: 0, stop: join(dir, "no-stop"), timeoutMs: 8000, seeMs: 2500,
    });
    assert.equal(fly.ok, true, `fly: ${JSON.stringify(fly)}`);
    assert.equal(fly.flew, false, "animations off: the pointer did not fly");
    assert.ok(Array.isArray(fly.at) && fly.at.length === 2, `at says where it stands: ${JSON.stringify(fly.at)}`);
    assert.match(String(fly.detail || ""), /animations are switched off/i, `detail: ${fly.detail}`);

    const bare = await ask({
      mode: "step", do: "fly", window: win.window,
      control: { id: field.id, role: field.role, name: field.name, place: field.place },
      quietMs: 50, waitQuietMs: 0, stop: join(dir, "no-stop"), timeoutMs: 8000,
    });
    assert.equal(bare.flew, false);
    assert.match(String(bare.detail || ""), /no pointer was asked for/i, `detail without pointer: ${bare.detail}`);

    const helperDone = new Promise((done) => helper.on("exit", done));
    helper.stdin.end();
    const rc = await helperDone;
    helper = null;
    assert.equal(rc, 0, "the helper ended cleanly when its input closed");
  } finally {
    for (const p of procs) {
      try { p.kill(); } catch {}
    }
    if (helper) {
      try { helper.kill(); } catch {}
    }
    await sleep(150);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("linux: a waking program still answers through its own root after the registry drops it", () => {
  const py = ["python3", "python"].find((cmd) => spawnSync(cmd, ["-V"]).status === 0);
  assert.ok(py);
  const script = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
class Node:
    def __init__(self, *children):
        self.children = list(children)
    def get_child_count(self): return len(self.children)
    def get_child_at_index(self, i): return self.children[i]
    def get_role_name(self): return "frame"
    def get_name(self): return "Sleeper"
class Root(Node):
    pid = 42
    def get_process_id(self): return self.pid
    def clear_cache(self): self.children = [awake]
awake = Node(Node())
root = Root(Node())
desk = Node(root)
m.atspi_desktop = lambda: (None, desk)
win = {"window": "x:42:10", "title": "Sleeper"}
assert m._app_for_window(win) == (root, root.children[0])
desk.children.clear()
root.children.clear()
assert m._app_for_window(win) == (root, awake), "ask the original root for fresh children"
assert m._resolve("42:0.0") is awake.children[0]
root.pid = 43
assert m._app_for_pid(42) is None, "ignore a stale process"
`;
  const result = spawnSync(py, ["-B", "-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 8000 });
  assert.equal(result.status, 0, result.stderr);
});

test("live: a program that doesn't respond is named at once, and never holds the helper", { skip: !LIVE, timeout: 120000 }, async (t) => {
  const tools = liveTools();
  if (!tools.py || !tools.xdotool || !tools.display) {
    t.skip(`needs python3+gi, xdotool and an X11 DISPLAY (${JSON.stringify(tools)})`);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "skywake-hang-"));
  const sleeperPy = join(dir, "sleeper.py");
  const otherPy = join(dir, "other.py");
  writeFileSync(sleeperPy, GTK_SLEEPER);
  writeFileSync(otherPy, GTK_WINDOW);
  const sleepOut = join(dir, "sleeper.txt");
  const sleepState = join(dir, "sleeper.state");
  const otherOut = join(dir, "other.txt");
  const env = { ...process.env, GDK_BACKEND: "x11" };
  delete env.WAYLAND_DISPLAY;
  const procs = [];
  let helper = null;
  const read = (f) => {
    try {
      return readFileSync(f, "utf8");
    } catch {
      return "";
    }
  };
  try {
    procs.push(spawn("python3", [sleeperPy, "SW20-Sleeper", sleepOut, sleepState, "40", "60"], { env, stdio: "ignore" }));
    procs.push(spawn("python3", [otherPy, "SW20-Other", otherOut], { env, stdio: "ignore" }));
    helper = spawn(mod.helper().command, mod.helper().args, { env: { ...process.env, ...mod.helper().env }, stdio: ["pipe", "pipe", "pipe"] });
    const queue = [];
    createInterface({ input: helper.stdout }).on("line", (line) => queue.push(line));
    let seq = 0;
    const ask = async (job, waitMs = 12000) => {
      const t0 = Date.now();
      helper.stdin.write(`${JSON.stringify({ v: 2, id: `h${++seq}`, ...job })}\n`);
      const end = Date.now() + waitMs;
      while (Date.now() < end) {
        if (queue.length) return { ...JSON.parse(queue.shift()), ms: Date.now() - t0 };
        await sleep(20);
      }
      throw new Error("helper gave no answer");
    };
    const find = async (title) => {
      const end = Date.now() + 20000;
      while (Date.now() < end) {
        const r = await ask({ mode: "windows", timeoutMs: 5000 }, 6000);
        const w = (r.windows ?? []).find((x) => x.title === title);
        if (w) return w;
        await sleep(250);
      }
      throw new Error(`GTK window did not appear: ${title}`);
    };
    const waitFor = async (fn, ms, label) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fn()) return;
        await sleep(50);
      }
      throw new Error(`timed out waiting for ${label}`);
    };
    let sleeper = await find("SW20-Sleeper");
    const other = await find("SW20-Other");
    // Keep the two windows apart so the user's click lands on the sleeper's button.
    const wid = sleeper.window.split(":").pop();
    spawnSync("xdotool", ["windowmove", wid, "40", "70"], { encoding: "utf8" });
    await sleep(350);
    sleeper = await find("SW20-Sleeper");
    assert.ok(sleeper.place[0] < 300, `the sleeper is on the left: ${JSON.stringify(sleeper.place)}`);

    const stop = join(dir, "no-stop");
    let field = null;
    let button = null;
    let healthy = null;
    for (let i = 0; i < 20 && !(field && button); i++) {
      healthy = await ask({ mode: "look", window: sleeper.window, most: 50, hidden: false, picture: null });
      field = (healthy.controls ?? []).find((c) => c.role === "field" && c.name === "type here") ?? null;
      button = (healthy.controls ?? []).find((c) => c.role === "button" && /Freeze/.test(c.name)) ?? null;
      if (!(field && button)) await sleep(300);
    }
    assert.equal(healthy.ok, true, `healthy look: ${JSON.stringify(healthy)}`);
    assert.ok(field && button, `controls: ${JSON.stringify(healthy.controls)}`);

    // The user clicks Freeze: the window's main loop sleeps for 20 seconds.
    const x = Math.round(sleeper.place[0] + button.place[0] + button.place[2] / 2);
    const y = Math.round(sleeper.place[1] + button.place[1] + button.place[3] / 2);
    const click = spawnSync("xdotool", ["mousemove", String(x), String(y), "click", "1"], { encoding: "utf8" });
    assert.equal(click.status, 0, `xdotool click: ${click.stderr}`);
    await waitFor(() => read(sleepState) === "sleeping", 3000, "the sleeper to sleep");
    const frozenAt = Date.now();

    // windows lists it from X11, without waiting for the program.
    const w = await ask({ mode: "windows", timeoutMs: 5000 }, 6000);
    assert.equal(w.ok, true, `windows while frozen: ${JSON.stringify(w)}`);
    assert.ok((w.windows ?? []).some((win) => win.window === sleeper.window && win.title === "SW20-Sleeper"), "windows lists the frozen window with its X11 title");
    assert.ok(w.ms < 1500, `windows while frozen took ${w.ms} ms`);

    const look = await ask({ mode: "look", window: sleeper.window, most: 50, hidden: false, picture: null, timeoutMs: 12000 }, 12000);
    assert.equal(look.ok, false, `frozen look: ${JSON.stringify(look)}`);
    assert.equal(look.reason, "failed");
    assert.equal(look.detail, HUNG_SAY);
    assert.ok(look.ms < 7000, `frozen look took ${look.ms} ms`);
    assert.ok(Date.now() - frozenAt < 14000, "the sleeper is still frozen for the step");

    const step = await ask({
      mode: "step", do: "type", window: sleeper.window,
      control: { id: field.id, role: field.role, name: field.name, place: field.place },
      text: "never typed", clear: false, enter: false, ways: ["direct", "own", "front"],
      quietMs: 100, waitQuietMs: 0, stop, timeoutMs: 10000, seeMs: 2500,
    }, 12000);
    assert.equal(step.ok, false, `frozen step: ${JSON.stringify(step)}`);
    assert.equal(step.reason, "failed");
    assert.equal(step.detail, HUNG_SAY);
    assert.equal(step.flew, false, "no pointer flew to the frozen program");
    assert.equal(step.did, false, "nothing was done");
    assert.ok(step.ms < 7000, `frozen step took ${step.ms} ms`);
    assert.equal(read(sleepOut), "", "nothing was typed into the frozen window");

    // Another window works in the meantime, on the same helper.
    const otherLook = await ask({ mode: "look", window: other.window, most: 50, hidden: false, picture: null }, 8000);
    assert.equal(otherLook.ok, true, `other look while the sleeper is frozen: ${JSON.stringify(otherLook)}`);
    assert.ok(otherLook.ms < 3000, `other look took ${otherLook.ms} ms`);
    const otherField = (otherLook.controls ?? []).find((c) => c.role === "field" && c.name === "type here");
    assert.ok(otherField, "the other window's entry is found");
    const otherStep = await ask({
      mode: "step", do: "type", window: other.window,
      control: { id: otherField.id, role: otherField.role, name: otherField.name, place: otherField.place },
      text: "meantime", clear: false, enter: false, ways: ["direct", "own", "front"],
      quietMs: 100, waitQuietMs: 0, stop, timeoutMs: 10000, seeMs: 2500,
    }, 12000);
    assert.equal(otherStep.ok, true, `other step while the sleeper is frozen: ${JSON.stringify(otherStep)}`);
    assert.equal(otherStep.did, true, "the other window's text arrived");
    await sleep(300);
    assert.equal(read(otherOut), "meantime", "the other window received its text while the first was frozen");
    assert.equal(read(sleepOut), "", "still nothing was typed into the frozen window");
    assert.equal(helper.exitCode, null, "the same helper is still running");

    // When the program is back, the next look works without a new helper.
    await waitFor(() => read(sleepState) === "awake", 25000, "the sleeper to wake");
    await sleep(300);
    const back = await ask({ mode: "look", window: sleeper.window, most: 50, hidden: false, picture: null }, 8000);
    assert.equal(back.ok, true, `look after waking: ${JSON.stringify(back)}`);
    assert.ok((back.controls ?? []).some((c) => c.role === "field" && c.name === "type here"), "the controls are back after waking");
    assert.ok(back.ms < 3000, `look after waking took ${back.ms} ms`);
    assert.equal(helper.exitCode, null, "no new helper was needed");

    const helperDone = new Promise((done) => helper.on("exit", done));
    helper.stdin.end();
    const rc = await helperDone;
    helper = null;
    assert.equal(rc, 0, "the helper ended cleanly when its input closed");
  } finally {
    for (const p of procs) {
      try { p.kill(); } catch {}
    }
    if (helper) {
      try { helper.kill(); } catch {}
    }
    await sleep(200);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("live: a program that freezes in the middle of a step is given up at the deadline and the next job works", { skip: !LIVE, timeout: 90000 }, async (t) => {
  const tools = liveTools();
  if (!tools.py || !tools.xdotool || !tools.display) {
    t.skip(`needs python3+gi, xdotool and an X11 DISPLAY (${JSON.stringify(tools)})`);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "skywake-midstep-"));
  const appPy = join(dir, "app.py");
  const otherPy = join(dir, "other.py");
  writeFileSync(appPy, GTK_MIDSTEP);
  writeFileSync(otherPy, GTK_WINDOW);
  const out = join(dir, "mid.txt");
  const state = join(dir, "mid.state");
  const otherOut = join(dir, "other.txt");
  const stop = join(dir, "no-stop");
  const env = { ...process.env, GDK_BACKEND: "x11" };
  delete env.WAYLAND_DISPLAY;
  const procs = [];
  let helper = null;
  const read = (f) => {
    try {
      return readFileSync(f, "utf8");
    } catch {
      return "";
    }
  };
  try {
    procs.push(spawn("python3", [appPy, "SW20-MidStep", out, state, "40", "70"], { env, stdio: "ignore" }));
    procs.push(spawn("python3", [otherPy, "SW20-Other3", otherOut], { env, stdio: "ignore" }));
    helper = spawn(mod.helper().command, mod.helper().args, { env: { ...process.env, ...mod.helper().env }, stdio: ["pipe", "pipe", "pipe"] });
    const queue = [];
    createInterface({ input: helper.stdout }).on("line", (line) => queue.push(line));
    let seq = 0;
    const ask = async (job, waitMs = 12000) => {
      const t0 = Date.now();
      helper.stdin.write(`${JSON.stringify({ v: 2, id: `m${++seq}`, ...job })}\n`);
      const end = Date.now() + waitMs;
      while (Date.now() < end) {
        if (queue.length) return { ...JSON.parse(queue.shift()), ms: Date.now() - t0 };
        await sleep(20);
      }
      throw new Error("helper gave no answer");
    };
    const find = async (title) => {
      const end = Date.now() + 20000;
      while (Date.now() < end) {
        const r = await ask({ mode: "windows", timeoutMs: 5000 }, 6000);
        const w = (r.windows ?? []).find((x) => x.title === title);
        if (w) return w;
        await sleep(250);
      }
      throw new Error(`GTK window did not appear: ${title}`);
    };
    const waitFor = async (fn, ms, label) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fn()) return;
        await sleep(50);
      }
      throw new Error(`timed out waiting for ${label}`);
    };
    const win = await find("SW20-MidStep");
    const other = await find("SW20-Other3");
    let field = null;
    let look = null;
    for (let i = 0; i < 20 && !field; i++) {
      look = await ask({ mode: "look", window: win.window, most: 50, hidden: false, picture: null });
      field = (look.controls ?? []).find((c) => c.role === "field" && c.name === "type here") ?? null;
      if (!field) await sleep(300);
    }
    assert.ok(field, `the field is found: ${JSON.stringify(look)}`);
    await sleep(300);

    // Sending the text freezes the program's main loop in the middle of the step:
    // the probe had already answered alive, then the AT-SPI call never comes back.
    const step = await ask({
      mode: "step", do: "type", window: win.window,
      control: { id: field.id, role: field.role, name: field.name, place: field.place },
      text: "freeze", clear: false, enter: false, ways: ["direct", "own", "front"],
      quietMs: 100, waitQuietMs: 0, stop, timeoutMs: 6000, seeMs: 2500,
    }, 12000);
    assert.equal(step.ok, false, `mid-step reply: ${JSON.stringify(step)}`);
    assert.equal(step.reason, "failed");
    assert.equal(step.detail, HUNG_SAY);
    assert.ok(step.ms >= 3500 && step.ms < 7000, `answered at its deadline (timeoutMs 6000), not at a probe: ${step.ms} ms`);
    await sleep(150);
    assert.equal(read(state), "sleeping", "the program is frozen in the middle of that step");
    assert.equal(read(out), "freeze", "the text reached the field once");

    // The helper is free at once while the old worker is stuck in the call.
    const w = await ask({ mode: "windows", timeoutMs: 5000 }, 6000);
    assert.equal(w.ok, true, `windows while the worker is stuck: ${JSON.stringify(w)}`);
    assert.ok(w.ms < 1500, `the next job is answered at once: ${w.ms} ms`);
    assert.ok(w.windows.some((x) => x.title === "SW20-MidStep"), "windows still lists the frozen window");
    const otherLook = await ask({ mode: "look", window: other.window, most: 50, hidden: false, picture: null }, 8000);
    assert.equal(otherLook.ok, true, `other look while the worker is stuck: ${JSON.stringify(otherLook)}`);
    assert.ok(otherLook.ms < 3000, `another window works in the meantime: ${otherLook.ms} ms`);

    // After the program is back, the next look works and the text was typed once.
    await waitFor(() => read(state) === "awake", 26000, "the program to wake");
    await sleep(600);
    assert.equal(read(out), "freeze", "the text was typed once, not again after the wake");
    // at-spi2-core 2.60 (Ubuntu 26.04) does not expose an unresponsive program as a
    // child of the desktop, and puts it back only at its next ping (every 30 s): give
    // the accessibility tree the time it takes to show the window again. The look
    // itself also waits a moment for it; the hand must still answer in its budget.
    let back = null;
    const backUntil = Date.now() + 40000;
    while (Date.now() < backUntil) {
      back = await ask({ mode: "look", window: win.window, most: 50, hidden: false, picture: null }, 8000);
      if (back.ok) break;
      await sleep(500);
    }
    assert.equal(back.ok, true, `look after waking: ${JSON.stringify(back)}`);
    assert.ok((back.controls ?? []).some((c) => c.role === "field" && c.name === "type here"), "the control is back");
    assert.ok(back.ms < 3000, `look after waking took ${back.ms} ms`);
    assert.equal(helper.exitCode, null, "no new helper was needed");

    const helperDone = new Promise((done) => helper.on("exit", done));
    helper.stdin.end();
    const rc = await helperDone;
    helper = null;
    assert.equal(rc, 0, "the helper ended cleanly when its input closed");
  } finally {
    for (const p of procs) {
      try { p.kill(); } catch {}
    }
    if (helper) {
      try { helper.kill(); } catch {}
    }
    await sleep(200);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("live: a click that went in through own is never sent again by the front way", { skip: !LIVE, timeout: 45000 }, async (t) => {
  const tools = liveTools();
  if (!tools.py || !tools.xdotool || !tools.display) {
    t.skip(`needs python3+gi, xdotool and an X11 DISPLAY (${JSON.stringify(tools)})`);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "skywake-once-"));
  const appPy = join(dir, "app.py");
  writeFileSync(appPy, GTK_COUNTER);
  const out = join(dir, "count.txt");
  const stop = join(dir, "no-stop");
  const env = { ...process.env, GDK_BACKEND: "x11" };
  delete env.WAYLAND_DISPLAY;
  const procs = [];
  let helper = null;
  const read = (f) => {
    try {
      return readFileSync(f, "utf8");
    } catch {
      return "";
    }
  };
  try {
    procs.push(spawn("python3", [appPy, "SW20-Count", out, "40", "70"], { env, stdio: "ignore" }));
    await sleep(700);
    helper = spawn(mod.helper().command, mod.helper().args, { env: { ...process.env, ...mod.helper().env }, stdio: ["pipe", "pipe", "pipe"] });
    const queue = [];
    createInterface({ input: helper.stdout }).on("line", (line) => queue.push(line));
    let seq = 0;
    const ask = async (job, waitMs = 12000) => {
      const t0 = Date.now();
      helper.stdin.write(`${JSON.stringify({ v: 2, id: `c${++seq}`, ...job })}\n`);
      const end = Date.now() + waitMs;
      while (Date.now() < end) {
        if (queue.length) return { ...JSON.parse(queue.shift()), ms: Date.now() - t0 };
        await sleep(20);
      }
      throw new Error("helper gave no answer");
    };
    let win = null;
    const findEnd = Date.now() + 20000;
    while (Date.now() < findEnd && !win) {
      const r = await ask({ mode: "windows", timeoutMs: 5000 }, 6000);
      win = (r.windows ?? []).find((x) => x.title === "SW20-Count") ?? null;
      if (!win) await sleep(250);
    }
    assert.ok(win, "the counter window appeared");
    let button = null;
    let look = null;
    for (let i = 0; i < 20 && !button; i++) {
      look = await ask({ mode: "look", window: win.window, most: 50, hidden: false, picture: null });
      button = (look.controls ?? []).find((c) => c.role === "button") ?? null;
      if (!button) await sleep(300);
    }
    assert.ok(button, `the button is found: ${JSON.stringify(look)}`);
    await sleep(300);
    // The own click lands (the button counts it), but nothing visible changes, so
    // the own answer is did:false. The front way must not press a second time.
    const step = await ask({
      mode: "step", do: "click", window: win.window,
      control: { id: button.id, role: button.role, name: button.name, place: button.place },
      ways: ["own", "front"], quietMs: 100, waitQuietMs: 0, stop, timeoutMs: 10000, seeMs: 2500,
    }, 12000);
    assert.equal(step.ok, true, `own click: ${JSON.stringify(step)}`);
    assert.equal(step.way, "own", "the own way did the click");
    assert.equal(step.did, false, "nothing visibly changed; before this rule the front way would have tried too");
    await sleep(450);
    assert.equal(read(out), "1", "the button was pressed exactly once");
    assert.equal(helper.exitCode, null, "the same helper is still running");

    const helperDone = new Promise((done) => helper.on("exit", done));
    helper.stdin.end();
    const rc = await helperDone;
    helper = null;
    assert.equal(rc, 0, "the helper ended cleanly when its input closed");
  } finally {
    for (const p of procs) {
      try { p.kill(); } catch {}
    }
    if (helper) {
      try { helper.kill(); } catch {}
    }
    await sleep(200);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("live: a program that pauses for two seconds is still alive for look and step", { skip: !LIVE, timeout: 60000 }, async (t) => {
  const tools = liveTools();
  if (!tools.py || !tools.xdotool || !tools.display) {
    t.skip(`needs python3+gi, xdotool and an X11 DISPLAY (${JSON.stringify(tools)})`);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "skywake-slow-"));
  const appPy = join(dir, "app.py");
  writeFileSync(appPy, GTK_SLOW);
  const out = join(dir, "slow.txt");
  const state = join(dir, "slow.state");
  const stop = join(dir, "no-stop");
  const env = { ...process.env, GDK_BACKEND: "x11" };
  delete env.WAYLAND_DISPLAY;
  const procs = [];
  let helper = null;
  const read = (f) => {
    try {
      return readFileSync(f, "utf8");
    } catch {
      return "";
    }
  };
  try {
    procs.push(spawn("python3", [appPy, "SW20-Slow", out, state, "40", "70"], { env, stdio: "ignore" }));
    await sleep(700);
    helper = spawn(mod.helper().command, mod.helper().args, { env: { ...process.env, ...mod.helper().env }, stdio: ["pipe", "pipe", "pipe"] });
    const queue = [];
    createInterface({ input: helper.stdout }).on("line", (line) => queue.push(line));
    let seq = 0;
    const ask = async (job, waitMs = 12000) => {
      const t0 = Date.now();
      helper.stdin.write(`${JSON.stringify({ v: 2, id: `s${++seq}`, ...job })}\n`);
      const end = Date.now() + waitMs;
      while (Date.now() < end) {
        if (queue.length) return { ...JSON.parse(queue.shift()), ms: Date.now() - t0 };
        await sleep(20);
      }
      throw new Error("helper gave no answer");
    };
    const waitFor = async (fn, ms, label) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fn()) return;
        await sleep(40);
      }
      throw new Error(`timed out waiting for ${label}`);
    };
    let win = null;
    const findEnd = Date.now() + 20000;
    while (Date.now() < findEnd && !win) {
      const r = await ask({ mode: "windows", timeoutMs: 5000 }, 6000);
      win = (r.windows ?? []).find((x) => x.title === "SW20-Slow") ?? null;
      if (!win) await sleep(250);
    }
    assert.ok(win, "the slow window appeared");
    let field = null;
    let button = null;
    let look = null;
    for (let i = 0; i < 20 && !(field && button); i++) {
      look = await ask({ mode: "look", window: win.window, most: 50, hidden: false, picture: null });
      field = (look.controls ?? []).find((c) => c.role === "field" && c.name === "type here") ?? null;
      button = (look.controls ?? []).find((c) => c.role === "button" && /Pause/.test(c.name)) ?? null;
      if (!(field && button)) await sleep(300);
    }
    assert.ok(field && button, `controls: ${JSON.stringify(look)}`);
    await sleep(300);
    const x = Math.round(win.place[0] + button.place[0] + button.place[2] / 2);
    const y = Math.round(win.place[1] + button.place[1] + button.place[3] / 2);
    const press = () => spawnSync("xdotool", ["mousemove", String(x), String(y), "click", "1"], { encoding: "utf8" });

    // The program is slow (2 s), not dead: any answer within five seconds is alive.
    assert.equal(press().status, 0, "the pause button is clicked");
    await waitFor(() => read(state) === "sleeping", 3000, "the slow window to sleep");
    const t0 = Date.now();
    const slowLook = await ask({ mode: "look", window: win.window, most: 50, hidden: false, picture: null, timeoutMs: 12000 }, 12000);
    const lookMs = Date.now() - t0;
    assert.equal(slowLook.ok, true, `look during a 2 s pause is not called dead: ${JSON.stringify(slowLook)}`);
    assert.equal(slowLook.detail, "", "no refusal detail");
    assert.ok(lookMs >= 500 && lookMs < 7000, `the look waited for the slow answer: ${lookMs} ms`);
    await waitFor(() => read(state) === "awake", 5000, "the slow window to wake");
    await sleep(350);

    // The same for a step: wait for the slow program, then it is done.
    assert.equal(press().status, 0, "the pause button is clicked again");
    await waitFor(() => read(state) === "sleeping", 3000, "the slow window to sleep again");
    const t1 = Date.now();
    const slowStep = await ask({
      mode: "step", do: "type", window: win.window,
      control: { id: field.id, role: field.role, name: field.name, place: field.place },
      text: "slow is fine", clear: false, enter: false, ways: ["direct", "own", "front"],
      quietMs: 100, waitQuietMs: 3000, stop, timeoutMs: 10000, seeMs: 2500,
    }, 12000);
    const stepMs = Date.now() - t1;
    assert.equal(slowStep.ok, true, `step during a 2 s pause: ${JSON.stringify(slowStep)}`);
    assert.equal(slowStep.did, true, "the text arrived after the slow program answered");
    assert.ok(stepMs < 7000, `the step during the pause took ${stepMs} ms`);
    await sleep(350);
    assert.equal(read(out), "slow is fine", "the entry holds the text once");
    assert.equal(helper.exitCode, null, "the same helper is still running");

    const helperDone = new Promise((done) => helper.on("exit", done));
    helper.stdin.end();
    const rc = await helperDone;
    helper = null;
    assert.equal(rc, 0, "the helper ended cleanly when its input closed");
  } finally {
    for (const p of procs) {
      try { p.kill(); } catch {}
    }
    if (helper) {
      try { helper.kill(); } catch {}
    }
    await sleep(200);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("live: look lists plain text once, and after Save note it holds the sentence that begins with Saved", { skip: !LIVE, timeout: 90000 }, async (t) => {
  const tools = liveTools();
  const chrome = chromiumBinary();
  if (!tools.py || !tools.xdotool || !tools.display) {
    t.skip(`needs python3+gi, xdotool and an X11 DISPLAY (${JSON.stringify(tools)})`);
    return;
  }
  if (!chrome) {
    t.skip("needs Chromium for the Save note check (set SKYWAKE_CHROMIUM to its path)");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "skywake-text-"));
  const labelPy = join(dir, "label.py");
  writeFileSync(labelPy, GTK_LABEL);
  const gtkOut = join(dir, "gtk.txt");
  const stop = join(dir, "no-stop");
  const profile = join(dir, "chrome-profile");
  const env = { ...process.env, GDK_BACKEND: "x11" };
  delete env.WAYLAND_DISPLAY;
  const procs = [];
  let helper = null;
  try {
    helper = spawn(mod.helper().command, mod.helper().args, { env: { ...process.env, ...mod.helper().env }, stdio: ["pipe", "pipe", "pipe"] });
    await sleep(400);
    procs.push(spawn("python3", [labelPy, "SW20-TextG", gtkOut, "40", "70"], { env, stdio: "ignore" }));
    procs.push(
      spawn(
        chrome,
        [
          "--no-sandbox",
          "--force-renderer-accessibility",
          "--enable-features=Accessibility",
          `--user-data-dir=${profile}`,
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-gpu",
          "--disable-dev-shm-usage",
          "--window-size=1180,760",
          "--window-position=40,5",
          "--force-device-scale-factor=0.65",
          `file://${ROOT}/test/skywake-form.html`,
        ],
        { env: { ...env, ACCESSIBILITY_ENABLED: "1" }, stdio: "ignore" },
      ),
    );
    const queue = [];
    createInterface({ input: helper.stdout }).on("line", (line) => queue.push(line));
    let seq = 0;
    const ask = async (job, waitMs = 15000) => {
      const t0 = Date.now();
      helper.stdin.write(`${JSON.stringify({ v: 2, id: `x${++seq}`, ...job })}\n`);
      const end = Date.now() + waitMs;
      while (Date.now() < end) {
        if (queue.length) return { ...JSON.parse(queue.shift()), ms: Date.now() - t0 };
        await sleep(20);
      }
      throw new Error("helper gave no answer");
    };
    const look = (win) => ask({ mode: "look", window: win.window, most: 120, hidden: false, picture: null });
    const find = async (match, label) => {
      const end = Date.now() + 25000;
      while (Date.now() < end) {
        const r = await ask({ mode: "windows", timeoutMs: 5000 }, 6000);
        const w = (r.windows ?? []).find(match);
        if (w) return w;
        await sleep(250);
      }
      throw new Error(`${label} did not appear`);
    };

    // GTK: a label is plain text; it changes after Save note.
    const g = await find((w) => w.title === "SW20-TextG", "GTK window");
    let gl = null;
    for (let i = 0; i < 20; i++) {
      gl = await look(g);
      if (gl.ok && (gl.controls ?? []).some((c) => c.role === "text" && c.name === "Nothing saved yet.")) break;
      await sleep(250);
    }
    assert.equal(gl.ok, true, `GTK look: ${JSON.stringify(gl)}`);
    const gTexts0 = (gl.controls ?? []).filter((c) => c.role === "text").map((c) => c.name);
    assert.ok(gTexts0.includes("Nothing saved yet."), `the GTK label is listed as text: ${JSON.stringify(gl.controls)}`);
    assert.ok((gl.controls ?? []).findIndex((c) => c.role === "button") < (gl.controls ?? []).findIndex((c) => c.role === "text"), "buttons come before plain text");
    const gSave = (gl.controls ?? []).find((c) => c.role === "button" && c.name === "Save note");
    assert.ok(gSave, "the GTK Save note button is listed");
    await sleep(300);
    const gStep = await ask({ mode: "step", do: "click", window: g.window, control: { id: gSave.id, role: gSave.role, name: gSave.name, place: gSave.place }, ways: ["direct"], quietMs: 100, waitQuietMs: 0, stop, timeoutMs: 8000, seeMs: 2500 });
    assert.equal(gStep.ok, true, `GTK Save note: ${JSON.stringify(gStep)}`);
    assert.equal(gStep.did, true, "the GTK button was pressed");
    let gAfter = null;
    for (let i = 0; i < 12; i++) {
      gAfter = await look(g);
      if ((gAfter.controls ?? []).some((c) => c.role === "text" && c.name === "Saved 1: gtk form wrote 2 letters.")) break;
      await sleep(250);
    }
    const gTexts1 = (gAfter.controls ?? []).filter((c) => c.role === "text").map((c) => c.name);
    assert.ok(gTexts1.includes("Saved 1: gtk form wrote 2 letters."), `the GTK label's new words are listed: ${JSON.stringify(gTexts1)}`);
    assert.equal(gTexts1.filter((n) => n === "Saved 1: gtk form wrote 2 letters.").length, 1, "the GTK text once");
    assert.equal(gTexts1.includes("Nothing saved yet."), false, "the old GTK text is gone");

    // Chromium: heading, paragraph and labels are text; a password field stays secret with value null.
    const c = await find((w) => /chrom/i.test(w.program ?? "") && (w.title ?? "").includes("SkyWake test form"), "Chromium window");
    let cl = null;
    for (let i = 0; i < 30; i++) {
      cl = await look(c);
      if (cl.ok && (cl.controls ?? []).some((x) => x.role === "field" && x.name === "Note") && (cl.controls ?? []).some((x) => x.role === "text" && x.name === "SkyWake test form")) break;
      await sleep(300);
    }
    assert.equal(cl.ok, true, `Chromium look: ${JSON.stringify({ ok: cl?.ok, reason: cl?.reason, detail: cl?.detail })}`);
    const cTexts0 = (cl.controls ?? []).filter((x) => x.role === "text").map((x) => x.name);
    assert.ok(cTexts0.includes("SkyWake test form"), `the heading's text is listed: ${JSON.stringify(cTexts0)}`);
    assert.ok(cTexts0.includes("A page for trying SkyWake. It sends nothing anywhere."), "the paragraph's text is listed");
    assert.equal(new Set(cTexts0).size, cTexts0.length, `each text once: ${JSON.stringify(cTexts0)}`);
    const cRoles = (cl.controls ?? []).map((x) => x.role);
    assert.ok(cRoles.lastIndexOf("text") > cRoles.lastIndexOf("button") && cRoles.indexOf("text") > cRoles.indexOf("field"), "fields and buttons come before plain text");
    const cPw = (cl.controls ?? []).find((x) => x.role === "field" && x.secret);
    assert.ok(cPw, `the password field is listed: ${JSON.stringify(cl.controls.filter((x) => x.role === "field").map((x) => [x.name, x.secret]))}`);
    assert.equal(cPw.value, null, "a password field's value is null, always");
    assert.ok(cTexts0.includes("Name of the IDE") && cTexts0.includes("Note"), "labels that name fields may stay as text");

    // Scroll to the status line (Chromium marks off-screen text as not showing), then press Save note.
    const cwid = c.window.split(":").pop();
    const act = spawnSync("xdotool", ["windowactivate", "--sync", cwid], { encoding: "utf8", env });
    assert.equal(act.status, 0, `Chromium window can be activated: ${act.stderr}`);
    await sleep(300);
    spawnSync("xdotool", ["key", "End"], { encoding: "utf8", env });
    let cSave = null;
    let scrolled = null;
    let cTextsScrolled = [];
    for (let i = 0; i < 10; i++) {
      await sleep(400);
      scrolled = await look(c);
      cTextsScrolled = (scrolled.controls ?? []).filter((x) => x.role === "text").map((x) => x.name);
      cSave = (scrolled.controls ?? []).find((x) => x.role === "button" && x.name === "Save note") ?? null;
      if (cSave && cTextsScrolled.includes("Nothing saved yet.")) break;
      spawnSync("xdotool", ["key", "End"], { encoding: "utf8", env });
    }
    assert.ok(cSave, `the Save note button is visible after scrolling: ${JSON.stringify(scrolled?.controls?.map((x) => [x.role, x.name]))}`);
    assert.ok(cTextsScrolled.includes("Nothing saved yet."), `the status text is listed before Save: ${JSON.stringify(cTextsScrolled)}`);
    await sleep(300);
    const cStep = await ask({ mode: "step", do: "click", window: c.window, control: { id: cSave.id, role: cSave.role, name: cSave.name, place: cSave.place }, ways: ["direct"], quietMs: 200, waitQuietMs: 0, stop, timeoutMs: 8000, seeMs: 2500 });
    assert.equal(cStep.ok, true, `Chromium Save note: ${JSON.stringify(cStep)}`);
    assert.equal(cStep.did, true, "the Chromium button was pressed");
    let saved = [];
    let after = null;
    for (let i = 0; i < 12; i++) {
      await sleep(400);
      after = await look(c);
      saved = (after.controls ?? []).filter((x) => x.role === "text").map((x) => x.name).filter((n) => n.startsWith("Saved "));
      if (saved.length) break;
    }
    assert.equal(saved.length, 1, `the new look holds the saved sentence once: ${JSON.stringify(saved)}`);
    assert.ok(saved[0].startsWith("Saved 1:"), `the sentence begins with Saved 1: ${JSON.stringify(saved[0])}`);
    const afterTexts = (after.controls ?? []).filter((x) => x.role === "text").map((x) => x.name);
    assert.equal(new Set(afterTexts).size, afterTexts.length, `each text once after Save: ${JSON.stringify(afterTexts)}`);
    assert.ok(afterTexts.includes("Name of the IDE") && afterTexts.includes("Note"), "labels that name fields stay after Save");
    assert.ok((after.controls ?? []).some((x) => x.role === "button" && x.name === "Save note"), "buttons are still listed after Save");
    assert.equal(afterTexts.includes("Nothing saved yet."), false, "the old status text is gone");

    const helperDone = new Promise((done) => helper.on("exit", done));
    helper.stdin.end();
    const rc = await helperDone;
    helper = null;
    assert.equal(rc, 0, "the helper ended cleanly when its input closed");
  } finally {
    for (const p of procs) {
      try { p.kill(); } catch {}
    }
    if (helper) {
      try { helper.kill(); } catch {}
    }
    await sleep(400);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("live: open finds a browser window under another command name and for a browser already running", { skip: !LIVE, timeout: 60000 }, async (t) => {
  const tools = liveTools();
  const chrome = chromiumBinary();
  if (!tools.py || !tools.xdotool || !tools.display) {
    t.skip(`needs python3+gi, xdotool and an X11 DISPLAY (${JSON.stringify(tools)})`);
    return;
  }
  if (!chrome) {
    t.skip("needs Chromium (set SKYWAKE_CHROMIUM to its path)");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "skywake-open-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // The command has another name than the program that owns the window (chrome).
  writeFileSync(join(bin, "mybrowser"), `#!/bin/sh\nexec "${chrome}" "$@" 2>"${dir}/chrome.err"\n`, { mode: 0o755 });
  writeFileSync(join(bin, "google-chrome"), `#!/bin/sh\nexec "${chrome}" "$@" 2>"${dir}/chrome.err"\n`, { mode: 0o755 });
  const chromeErr = () => {
    try { return readFileSync(join(dir, "chrome.err"), "utf8").slice(-600); } catch { return ""; }
  };
  const env = { ...process.env, GDK_BACKEND: "x11", PATH: `${bin}:${process.env.PATH || ""}` };
  delete env.WAYLAND_DISPLAY;
  const url = `file://${ROOT}/test/skywake-form.html`;
  const switches = ["--no-sandbox", "--force-renderer-accessibility", "--enable-features=Accessibility", "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-dev-shm-usage", "--window-size=900,600"];
  const procs = [];
  const pids = [];
  let helper = null;
  try {
    helper = spawn(mod.helper().command, mod.helper().args, { env: { ...process.env, ...mod.helper().env, PATH: env.PATH }, stdio: ["pipe", "pipe", "pipe"] });
    const queue = [];
    createInterface({ input: helper.stdout }).on("line", (line) => queue.push(line));
    let seq = 0;
    const ask = async (job, waitMs = 25000) => {
      const t0 = Date.now();
      helper.stdin.write(`${JSON.stringify({ v: 2, id: `q${++seq}`, ...job })}\n`);
      const end = Date.now() + waitMs;
      while (Date.now() < end) {
        if (queue.length) return { ...JSON.parse(queue.shift()), ms: Date.now() - t0 };
        await sleep(20);
      }
      throw new Error("helper gave no answer");
    };
    await sleep(500);

    // A program whose command name is not the window's program: the window's
    // process comes from the started one (same session).
    const a = await ask({ mode: "open", program: "mybrowser", args: [...switches, `--user-data-dir=${join(dir, "profileA")}`, "--window-position=40,30"], target: url, waitMs: 15000 });
    assert.equal(a.ok, true, `open mybrowser (session): ${JSON.stringify(a)} chrome stderr: ${chromeErr()}`);
    assert.equal(a.reason, null);
    assert.equal(a.started, true, "a new window counts when its process is in the started session");
    const aPid = Number(String(a.window).split(":")[1]);
    assert.ok(aPid > 0, `window token: ${a.window}`);
    pids.push(aPid);
    const listA = await ask({ mode: "windows" });
    const winA = (listA.windows ?? []).find((w) => w.window === a.window);
    assert.ok(winA && /^chrome/.test(winA.program), `the window's program is chrome: ${JSON.stringify(winA)}`);
    await sleep(700);

    // A browser that already runs: start it by hand, then open google-chrome;
    // the launched process only hands the page on, so the alias table finds the chrome window.
    const profileB = join(dir, "profileB");
    const running = spawn(chrome, [...switches, `--user-data-dir=${profileB}`, "--window-position=120,60", url], { env: { ...env, ACCESSIBILITY_ENABLED: "1" }, stdio: "ignore" });
    procs.push(running);
    pids.push(running.pid);
    await sleep(2500);
    const before = await ask({ mode: "windows" });
    assert.ok((before.windows ?? []).some((w) => /chrom/i.test(w.program)), "the browser runs already: " + JSON.stringify((before.windows ?? []).map((w) => `${w.program}:${w.title}`).slice(0, 8)) + " chrome stderr: " + chromeErr());
    const b = await ask({ mode: "open", program: "google-chrome", args: ["--new-window", ...switches, `--user-data-dir=${profileB}`, "--window-position=60,90"], target: url, waitMs: 15000 });
    assert.equal(b.ok, true, `open google-chrome (already running): ${JSON.stringify(b)} chrome stderr: ${chromeErr()}`);
    assert.equal(b.reason, null);
    assert.equal(b.started, true, "the new window of the running chrome counts as new");
    const bPid = Number(String(b.window).split(":")[1]);
    assert.ok(bPid > 0, `window token: ${b.window}`);
    pids.push(bPid);
    const listB = await ask({ mode: "windows" });
    const winB = (listB.windows ?? []).find((w) => w.window === b.window);
    assert.ok(winB && /^chrome/.test(winB.program), `the window's program is chrome: ${JSON.stringify(winB)}`);

    const helperDone = new Promise((done) => helper.on("exit", done));
    helper.stdin.end();
    const rc = await helperDone;
    helper = null;
    assert.equal(rc, 0, "the helper ended cleanly when its input closed");
  } finally {
    // End only the browser processes we started, by their process numbers.
    for (const pid of pids) {
      if (Number.isFinite(pid) && pid > 0) {
        try { process.kill(pid, "SIGTERM"); } catch {}
      }
    }
    for (const p of procs) {
      try { p.kill(); } catch {}
    }
    if (helper) {
      try { helper.kill(); } catch {}
    }
    await sleep(800);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("live: the pointer's mask has no pixel darker than the darkest colour used, for arrow, tail and press ring", { skip: !LIVE, timeout: 60000 }, async (t) => {
  const tools = liveTools();
  if (!tools.py || !tools.xdotool || !tools.display) {
    t.skip(`needs python3+gi, xdotool and an X11 DISPLAY (${JSON.stringify(tools)})`);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "skywake-mask-"));
  const checker = join(dir, "mask.py");
  writeFileSync(checker, OVERLAY_MASK);
  const appPy = join(dir, "app.py");
  writeFileSync(appPy, GTK_COUNTER);
  const out = join(dir, "count.txt");
  const stop = join(dir, "no-stop");
  const env = { ...process.env, GDK_BACKEND: "x11" };
  delete env.WAYLAND_DISPLAY;
  const procs = [];
  let helper = null;
  const read = (f) => {
    try {
      return readFileSync(f, "utf8");
    } catch {
      return "";
    }
  };
  try {
    helper = spawn(mod.helper().command, mod.helper().args, { env: { ...process.env, ...mod.helper().env }, stdio: ["pipe", "pipe", "pipe"] });
    await sleep(350);
    procs.push(spawn("python3", [appPy, "SW20-Ptr", out, "40", "70"], { env, stdio: "ignore" }));
    const queue = [];
    createInterface({ input: helper.stdout }).on("line", (line) => queue.push(line));
    let seq = 0;
    const ask = async (job, waitMs = 15000) => {
      const t0 = Date.now();
      helper.stdin.write(`${JSON.stringify({ v: 2, id: `m${++seq}`, ...job })}\n`);
      const end = Date.now() + waitMs;
      while (Date.now() < end) {
        if (queue.length) return { ...JSON.parse(queue.shift()), ms: Date.now() - t0 };
        await sleep(15);
      }
      throw new Error("helper gave no answer");
    };
    let win = null;
    const findEnd = Date.now() + 15000;
    while (Date.now() < findEnd && !win) {
      const r = await ask({ mode: "windows", timeoutMs: 5000 }, 6000);
      win = (r.windows ?? []).find((w) => w.title === "SW20-Ptr");
      if (!win) await sleep(200);
    }
    assert.ok(win, "the counter window appeared");
    let button = null;
    let look = null;
    for (let i = 0; i < 20 && !button; i++) {
      look = await ask({ mode: "look", window: win.window, most: 50, hidden: false, picture: null });
      button = (look.controls ?? []).find((c) => c.role === "button");
      if (!button) await sleep(200);
    }
    assert.ok(button, `the button is found: ${JSON.stringify(look)}`);
    await sleep(300);
    const p = pointerFor({ ide: "grok", label: "Tail check" });
    const ctl = { id: button.id, role: button.role, name: button.name, place: button.place };
    const wid = win.window.split(":").pop();

    const fly = await ask({ mode: "step", do: "fly", window: win.window, control: ctl, pointer: p, from: null, quietMs: 100, waitQuietMs: 0, stop, timeoutMs: 8000 });
    assert.equal(fly.ok, true, `fly: ${JSON.stringify(fly)}`);
    assert.equal(fly.flew, true, "the pointer flew");
    const once = spawnSync("python3", [checker, "once", wid, p.fill, p.edge], { encoding: "utf8" });
    assert.equal(once.status, 0, `mask check: ${once.stderr || once.stdout}`);
    const o1 = JSON.parse(once.stdout.trim().split("\n").pop());
    assert.equal(o1.overlays, 1, `one pointer overlay on its window: ${JSON.stringify(o1)}`);
    assert.ok(o1.mask_pixels > 500, `the shape mask has pixels: ${o1.mask_pixels}`);
    assert.equal(o1.bad, 0, `no mask pixel darker than the darkest colour used (${o1.darkest}) for the landed arrow, tail dots and label: ${JSON.stringify(o1.bad_samples)}`);
    assert.ok(o1.min_lum >= o1.darkest - 2.0, `the darkest pixel in the mask is at least the darkest colour: ${o1.min_lum} vs ${o1.darkest}`);

    // Watch while a click makes the press ring (and the arrow shrinks for a moment).
    const watcher = spawn("python3", [checker, "watch", wid, p.fill, p.edge, "2.4"], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let wout = "";
    let werr = "";
    watcher.stdout.on("data", (d) => (wout += d));
    watcher.stderr.on("data", (d) => (werr += d));
    await sleep(400);
    const click = await ask({ mode: "step", do: "click", window: win.window, control: ctl, pointer: p, from: null, ways: ["direct"], quietMs: 100, waitQuietMs: 0, stop, timeoutMs: 10000, seeMs: 2500 });
    assert.equal(click.ok, true, `click with pointer: ${JSON.stringify(click)}`);
    await new Promise((done) => watcher.on("exit", done));
    assert.equal(werr.trim(), "", `watcher stderr: ${werr}`);
    const w2 = JSON.parse(wout.trim().split("\n").pop());
    assert.ok(w2.seen >= 40, `frames with the overlay: ${w2.seen}/${w2.frames}`);
    assert.equal(w2.max_bad, 0, `no frame while flying, pressing or landed had a mask pixel darker than ${w2.darkest}: ${JSON.stringify(w2.bad_samples)}`);
    assert.ok(w2.min_lum >= w2.darkest - 2.0, `the darkest pixel in any frame is at least the darkest colour: ${w2.min_lum} vs ${w2.darkest}`);
    assert.ok(w2.max_mask > o1.mask_pixels + 20, `the press ring was seen and checked in the mask: ${w2.max_mask} px vs landed ${o1.mask_pixels} px`);
    await sleep(300);
    assert.equal(read(out), "1", "the click on the button went in once");

    const helperDone = new Promise((done) => helper.on("exit", done));
    helper.stdin.end();
    const rc = await helperDone;
    helper = null;
    assert.equal(rc, 0, "the helper ended cleanly when its input closed");
  } finally {
    for (const p of procs) {
      try { p.kill(); } catch {}
    }
    if (helper) {
      try { helper.kill(); } catch {}
    }
    await sleep(300);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("linux: front on Hyprland gives the front back only to the user's window", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed");
  const script = `
import importlib.util, json, sys, types
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

import types
gi_mod = types.ModuleType('gi')
gi_mod.require_version = lambda *a: None
repo_mod = types.ModuleType('gi.repository')
atspi_mod = types.ModuleType('gi.repository.Atspi')
class FakeText:
    @staticmethod
    def get_text(o, start, end):
        return "hello"
atspi_mod.Text = FakeText
atspi_mod.EditableText = types.ModuleType('EditableText')
atspi_mod.EditableText.set_text_contents = lambda obj, text: None
atspi_mod.EditableText.insert_text = lambda obj, pos, text, length: None
atspi_mod.Component = types.ModuleType('Component')
atspi_mod.Component.grab_focus = lambda obj: None
repo_mod.Atspi = atspi_mod
gi_mod.repository = repo_mod
sys.modules['gi'] = gi_mod
sys.modules['gi.repository'] = repo_mod
sys.modules['gi.repository.Atspi'] = atspi_mod

class Node:
    def __init__(self, role="entry", name="", states=None, attrs=None, text="", hint=""):
        self.role = role
        self.name = name
        self.states = set(states or {"SHOWING", "VISIBLE", "ENABLED", "EDITABLE"})
        self.attrs = dict(attrs or {})
        self.text = text
        self.hint = hint
    def get_attributes(self): return self.attrs
    def get_description(self): return self.hint
    def get_state_set(self): return self.states

mod._is_hint_field = lambda o: True
mod._hint_of = lambda o: ""
mod._attrs = lambda o: {}
state = {"field": "hello", "typed": [], "active": "0x1", "leave_at": 3, "stdin_reads": 0}
mod._raw_text_of = lambda o: state["field"]
mod._control = lambda obj, pid, path, frame: {"id": "w:1:2:1", "role": "field", "secret": False, "name": "Note", "place": [0, 0, 100, 20]}
mod._fit = lambda control, cur: True
mod._resolve = lambda i: Node("field", "Note")
mod._state = lambda o, s: True

win = {"window": "w:1:2", "program": "pretend", "title": "Pretend", "place": [0, 0, 100, 100], "inFront": True, "minimised": False, "admin": False}
mod.list_windows = lambda: [win]
mod.status = lambda: {"display": "hyprland", "ready": True, "missing": [], "ways": []}

# _in_front returns a window other than the step's (user is elsewhere)
mod._in_front = lambda: 5

# The fake desktop: hyprctl focuswindow changes the active window. After the
# third letter the user goes on to a third window (0x3).
def hypr_active():
    return {"address": state["active"]}
mod._hypr_active = hypr_active

WTYPE = {"-M": 1, "-m": 1, "-P": 1, "-p": 1, "-k": 1, "-s": 1, "-d": 1}
def wtype(args):
    # The real wtype (atx/wtype, main.c): -M -m -P -p -k -s -d take a value, --
    # ends the options, then comes one text. A lone - reads stdin, and that is
    # our job pipe here. Anything else: "Unknown parameter", exit 1.
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--":
            i += 1
            break
        if a in WTYPE and i + 1 < len(args):
            i += 2
            continue
        if a == "-":
            state["stdin_reads"] += 1
            return 1, "", "it read from our job pipe"
        return 1, "", "Unknown parameter %s" % a
    rest = args[i:]
    if len(rest) != 1:
        return 1, "", "wtype wants one text"
    state["typed"].append(rest[0])
    state["field"] = state["field"] + rest[0]
    if state["leave_at"] is not None and len(state["typed"]) >= state["leave_at"]:
        state["active"] = "0x3"
    return 0, "", ""

calls = []
def fake_run(args, **kw):
    calls.append(list(args))
    class R:
        pass
    if args[0] == "wtype":
        R.returncode, R.stdout, R.stderr = wtype(args[1:])
    elif args[0] == "hyprctl" and "focuswindow" in args:
        state["active"] = args[-1].replace("address:", "")
        R.returncode, R.stdout, R.stderr = 0, "", ""
    else:
        R.returncode, R.stdout, R.stderr = 0, "", ""
    return R()
mod.subprocess.run = fake_run

ctl = {"id": "w:1:2:1", "role": "field", "name": "Note", "place": [0, 0, 100, 20]}
base = {"window": "w:1:2", "control": ctl, "quietMs": 1, "waitQuietMs": 0, "from": None, "pointer": None, "stop": None, "timeoutMs": 15000, "seeMs": 2500, "ways": ["front"]}
out = mod.handle_step(dict(base, mode="step", do="type", text="a-b", clear=False, enter=False))
typed_calls = [c for c in calls if c[0] == "wtype"]
focus_calls = [c for c in calls if c[0] == "hyprctl" and "focuswindow" in c]
field_after = state["field"]
# One letter as a key: a lone - must not be read from stdin either
calls[:] = []
state["active"] = "0x1"
state["leave_at"] = None
press = mod.handle_step(dict(base, mode="step", do="press", key="-", control=None))
print(json.dumps({"out": out, "typed_calls": typed_calls, "focus_calls": focus_calls, "typed": state["typed"], "field": field_after, "stdin_reads": state["stdin_reads"], "press": press, "press_calls": [c for c in calls if c[0] == "wtype"]}))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0, `hyprland front: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.out.ok, true, "hyprland front type ok: " + JSON.stringify(got.out) + " calls=" + JSON.stringify(got.typed_calls));
  assert.equal(got.out.did, true, "the text read back from the field");
  assert.equal(got.field, "helloa-b", "a-b arrived, the lone - as a letter");
  assert.deepEqual(got.typed_calls, [["wtype", "--", "a"], ["wtype", "--", "-"], ["wtype", "--", "b"]], "one wtype -- per letter, an option wtype has");
  assert.equal(got.stdin_reads, 0, "wtype never read from our job pipe");
  assert.deepEqual(got.press_calls, [["wtype", "--", "-"]], "a single letter as a key goes the same way");
  assert.equal(got.press.ok, true, "the key was taken: " + JSON.stringify(got.press));
  assert.equal(got.out.gaveBack, true, "gaveBack is true when user went to another window");
  const toPrevious = got.focus_calls.filter(c => c[3] === "address:0x1");
  assert.equal(toPrevious.length, 0, "no focuswindow to the old window after user left");
});

test("linux: X11 front stops with user_active when the user takes the window, and sends nothing after they switch away", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed");
  const script = `
import importlib.util, json, sys, types
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

gi_mod = types.ModuleType('gi')
gi_mod.require_version = lambda *a: None
repo_mod = types.ModuleType('gi.repository')
atspi_mod = types.ModuleType('gi.repository.Atspi')
atspi_mod.Text = types.ModuleType('Text')
atspi_mod.EditableText = types.ModuleType('EditableText')
atspi_mod.Component = types.ModuleType('Component')
atspi_mod.Component.grab_focus = lambda obj: None
repo_mod.Atspi = atspi_mod
gi_mod.repository = repo_mod
sys.modules['gi'] = gi_mod
sys.modules['gi.repository'] = repo_mod
sys.modules['gi.repository.Atspi'] = atspi_mod

class Node:
    def __init__(self, role="entry", name="Note"):
        self.role = role
        self.name = name
    def get_attributes(self): return {}
    def get_description(self): return ""
    def get_state_set(self): return {"SHOWING", "VISIBLE", "ENABLED", "EDITABLE", "FOCUSED"}

win = {"window": "w:1:2", "program": "pretend", "title": "Pretend", "place": [0, 0, 100, 100], "inFront": False, "minimised": False, "admin": False}
old = {"id": "w:1:2:1", "role": "field", "name": "Note", "place": [0, 0, 100, 20]}
obj = Node("field", "Note")

state = {"front": 2, "field": "old", "after_first": None}
calls = []
mod._in_front = lambda: state["front"]
mod._set_active = lambda wid: True
mod._idle_ms = lambda: 5000
mod.status = lambda: {"display": "x11", "ready": True, "missing": [], "ways": []}
mod._raw_text_of = lambda o: state["field"]
mod._hint_of = lambda o: ""
mod._is_hint_field = lambda o: True
mod._shown_of = lambda o, raw=None: state["field"] if raw is None else raw
mod._resolve = lambda i: Node("field", "Note")
mod._state = lambda o, s: True
mod._stop = lambda job: False
mod._abandoned = lambda job: False

def fake_run(args, **kw):
    calls.append(list(args))
    if args[:1] == ["xdotool"]:
        if "type" in args:
            state["field"] = state["field"] + args[-1]
        elif "BackSpace" in args:
            state["field"] = ""
        if len(calls) == 1 and state["after_first"]:
            state["after_first"]()
            state["after_first"] = None
    class R:
        returncode = 0
        stdout = ""
        stderr = ""
    return R()
mod.subprocess.run = fake_run

class FakeGuard:
    def __init__(self, came, user=3):
        self.came = came
        self.hold = False
        self.jumped = False
        self.user = user

def step(do, extra, came, front, after_first=None):
    calls.clear()
    state["field"] = "old"
    state["front"] = front
    state["after_first"] = after_first
    guard = FakeGuard(came)
    job = {**{"mode": "step", "id": 1, "window": "w:1:2", "do": do, "control": old, "text": "", "clear": False, "enter": False, "key": None, "ways": ["front"], "quietMs": 1, "waitQuietMs": 0, "from": None, "pointer": None, "stop": None, "timeoutMs": 15000, "seeMs": 100}, **extra}
    job["_guard"] = guard
    state["guard"] = guard
    out = mod.step_front(job, win, old, obj)
    return {"out": out, "calls": [c for c in calls if c[:1] == ["xdotool"]], "came": guard.came}

def take():
    def f():
        state["guard"].came = True
        state["front"] = 3
    return f

mid_type = step("type", {"text": "abcdefghij", "clear": False, "enter": False}, False, 2, take())
mid_clear = step("type", {"text": "hello", "clear": True, "enter": True}, False, 2, take())
mid_enter = step("type", {"text": "hi", "clear": False, "enter": True}, False, 2, take())
came_enter = step("press", {"key": "enter"}, True, 3)
not_came = step("press", {"key": "enter"}, False, 3)

print(json.dumps({"mid_type": mid_type, "mid_clear": mid_clear, "mid_enter": mid_enter, "came_enter": came_enter, "not_came": not_came}))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 30000 });
  assert.equal(r.status, 0, `x11 takeover: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.mid_type.out.reason, "user_active", "mid type: user took the window -> user_active");
  assert.equal(got.mid_type.out.letters, 1);
  assert.equal(got.mid_clear.out.letters, 0, "selection isn't typing");
  assert.equal(got.mid_enter.out.letters, 1, "the user took over after one key");
  assert.ok(!("letters" in got.came_enter.out), "press has no letter count");
  assert.equal(got.mid_type.calls.length, 1, "mid type: only the first chunk was typed: " + JSON.stringify(got.mid_type.calls));
  assert.equal(got.mid_type.calls[0][got.mid_type.calls[0].length - 1], "a", "mid type: one letter reached the field before the user left");
  assert.ok(!got.mid_type.calls.some((c) => c.includes("Return")), "mid type: no Enter after the user left");
  assert.equal(got.mid_clear.out.reason, "user_active", "mid clear: user took the window -> user_active");
  assert.deepEqual(got.mid_clear.calls, [["xdotool", "key", "ctrl+a"]], "mid clear: no BackSpace and no Enter after the user left");
  assert.equal(got.mid_enter.out.reason, "user_active", "mid enter: user took the window before Enter -> user_active");
  assert.equal(got.mid_enter.out.entered, false, "mid enter: no Enter was sent");
  assert.ok(!got.mid_enter.calls.some((c) => c.includes("Return")), "mid enter: Return not sent after the user left");
  assert.equal(got.came_enter.out.reason, "user_active", "came: the user took the window -> user_active");
  assert.equal(got.came_enter.calls.length, 0, "came: no input was sent");
  assert.equal(got.came_enter.out.frontStayed, true, "came: frontStayed stays true");
  assert.equal(got.came_enter.out.gaveBack, true, "came: gaveBack is true");
  assert.equal(got.not_came.out.reason, "not_in_front", "not came: no front and no user -> not_in_front");
  assert.equal(got.not_came.calls.length, 0, "not came: nothing was sent");
});

test("linux: the front guard keeps following the user after they came, and asks nothing back", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed");
  const script = `
import importlib.util, json, sys, types, time
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class FakeRoot:
    def query_pointer(self):
        return types.SimpleNamespace(mask=0x100)  # the user's left button is held
class FakeDisplay:
    def __init__(self): self._screen = types.SimpleNamespace(root=FakeRoot())
    def screen(self): return self._screen
    def close(self): pass
xlib = types.ModuleType('Xlib')
xlib_display = types.ModuleType('Xlib.display')
xlib_display.Display = FakeDisplay
xlib.display = xlib_display
sys.modules['Xlib'] = xlib
sys.modules['Xlib.display'] = xlib_display

state = {"front": 2}
asked = []
mod._in_front = lambda: state["front"]
mod._ask_active = lambda w: asked.append(w)
job = {"mode": "step", "id": 1}
g = mod._FrontGuard(job, 1, lambda w: w == 2)
end = time.monotonic() + 1.0
while not g.came and time.monotonic() < end:
    time.sleep(0.02)
came_after_click = g.came
state["front"] = 3
time.sleep(0.25)
g.end(0)
print(json.dumps({"came": came_after_click, "user": g.user, "jumped": g.jumped, "asked": asked}))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0, `front guard: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.came, true, "the user's click into the target is seen");
  assert.equal(got.user, 3, "the guard follows the user to the new window after came");
  assert.equal(got.jumped, false, "the target is not put back after the user clicked it");
  assert.deepEqual(got.asked, [], "nothing is asked back after the user came");
});


test("linux: X11 front looks who is in front right before every letter, every clear key and Enter", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed");
  const script = `
import importlib.util, json, sys, types
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

gi_mod = types.ModuleType('gi')
gi_mod.require_version = lambda *a: None
repo_mod = types.ModuleType('gi.repository')
atspi_mod = types.ModuleType('gi.repository.Atspi')
atspi_mod.Text = types.ModuleType('Text')
atspi_mod.EditableText = types.ModuleType('EditableText')
atspi_mod.Component = types.ModuleType('Component')
atspi_mod.Component.grab_focus = lambda obj: None
repo_mod.Atspi = atspi_mod
gi_mod.repository = repo_mod
sys.modules['gi'] = gi_mod
sys.modules['gi.repository'] = repo_mod
sys.modules['gi.repository.Atspi'] = atspi_mod

class Node:
    def __init__(self, role="entry", name="Note"):
        self.role = role
        self.name = name
    def get_attributes(self): return {}
    def get_description(self): return ""
    def get_state_set(self): return {"SHOWING", "VISIBLE", "ENABLED", "EDITABLE", "FOCUSED"}

win = {"window": "w:1:2", "program": "pretend", "title": "Pretend", "place": [0, 0, 100, 100], "inFront": False, "minimised": False, "admin": False}
old = {"id": "w:1:2:1", "role": "field", "name": "Note", "place": [0, 0, 100, 20]}
obj = Node("field", "Note")

state = {"field": "old"}
events = []
mod._in_front = lambda: (events.append("look"), 2)[1]
mod._set_active = lambda wid: True
mod._idle_ms = lambda: 5000
mod.status = lambda: {"display": "x11", "ready": True, "missing": [], "ways": []}
mod._raw_text_of = lambda o: state["field"]
mod._hint_of = lambda o: ""
mod._is_hint_field = lambda o: True
mod._shown_of = lambda o, raw=None: state["field"] if raw is None else raw
mod._resolve = lambda i: Node("field", "Note")
def state_of(o, s):
    events.append("focus")
    return True
mod._state = state_of
mod._stop = lambda job: False
mod._abandoned = lambda job: False

def fake_run(args, **kw):
    events.append(("key", args[-1] if "type" in args or args[1:2] == ["key"] else "?"))
    if args[:1] == ["xdotool"]:
        if "type" in args:
            state["field"] = state["field"] + args[-1]
        elif "BackSpace" in args:
            state["field"] = ""
    class R:
        returncode = 0
        stdout = ""
        stderr = ""
    return R()
mod.subprocess.run = fake_run

class FakeGuard:
    def __init__(self):
        self.came = False
        self.hold = False
        self.jumped = False
        self.user = 1

def run(extra):
    events[:] = []
    state["field"] = "old"
    job = {**{"mode": "step", "id": 1, "window": "w:1:2", "do": "type", "control": old, "text": "", "clear": False, "enter": False, "key": None, "ways": ["front"], "quietMs": 1, "waitQuietMs": 0, "from": None, "pointer": None, "stop": None, "timeoutMs": 15000, "seeMs": 100}, **extra}
    job["_guard"] = FakeGuard()
    out = mod.step_front(job, win, old, obj)
    return {"out": out, "events": list(events)}

plain = run({"text": "hello", "clear": False, "enter": False})
clear = run({"text": "hi", "clear": True, "enter": False})
enter = run({"text": "hi", "clear": False, "enter": True})
print(json.dumps({"plain": plain, "clear": clear, "enter": enter}, ensure_ascii=True))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 30000 });
  assert.equal(r.status, 0, `x11 look order: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  const typeKeys = got.plain.events.filter((e) => Array.isArray(e) && e[0] === "key" && e[1] !== "Return");
  assert.equal(typeKeys.length, 5, "plain: one xdotool type call per letter: " + JSON.stringify(got.plain.events));
  assert.equal(got.plain.out.letters, 5);
  assert.equal(got.clear.out.letters, 2, "the two clear keys do not count");
  assert.equal(got.enter.out.letters, 2, "Enter does not count");
  assert.deepEqual(typeKeys.map((e) => e[1]), ["h", "e", "l", "l", "o"], "plain: one letter per call, in order");
  for (const key of typeKeys) {
    const i = got.plain.events.indexOf(key);
    assert.equal(got.plain.events[i - 1], "look", "plain: the look who is in front comes right before the key: " + JSON.stringify(got.plain.events));
  }
  const clearKeys = got.clear.events.filter((e) => Array.isArray(e) && e[0] === "key" && (e[1] === "ctrl+a" || e[1] === "BackSpace"));
  assert.equal(clearKeys.length, 2, "clear: ctrl+a and BackSpace both sent");
  for (const key of clearKeys) {
    const i = got.clear.events.indexOf(key);
    assert.equal(got.clear.events[i - 1], "look", "clear: the look comes right before " + key[1] + ": " + JSON.stringify(got.clear.events));
  }
  const ret = got.enter.events.find((e) => Array.isArray(e) && e[1] === "Return");
  assert.ok(ret, "enter: Return was sent");
  assert.equal(got.enter.events[got.enter.events.indexOf(ret) - 1], "look", "enter: the look comes right before Return: " + JSON.stringify(got.enter.events));
});

test("linux: an own step whose window jumps forward at its end says frontStayed false when _own_finish gave the front back", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed");
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

state = {"focus": 2, "stack": [2, 1], "asked": []}
def snap():
    return {"focus": state["focus"], "stack": list(state["stack"]), "active": state["focus"], "pointer": [0, 0]}
mod._snapshot = snap
def window_of(wid):
    return {1: 1, 2: 2}.get(int(wid))
mod._window_of = window_of
mod._core_focus_id = lambda: state["focus"]
def ask_active(w):
    state["asked"].append(w)
    state["focus"] = w
mod._ask_active = ask_active
mod._in_front = lambda: state["focus"]
mod._above = lambda stack, a, b: int(a) in stack and int(b) in stack and stack.index(int(a)) > stack.index(int(b))

win = {"window": "w:1:2", "program": "pretend", "title": "Pretend", "place": [0, 0, 100, 100], "inFront": False, "minimised": False, "admin": False}
pre = {"focus": 1, "stack": [2, 1], "active": 1, "pointer": [0, 0], "user": 1, "in_target": False}
job = {"v": 2, "id": 1, "mode": "step", "window": "w:1:2", "enter": False}
out = mod._own_finish(job, win, pre, {"result": {"ok": True, "did": True}}, None)
print(json.dumps({"out": out, "asked": state["asked"], "focus": state["focus"]}))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0, `own_finish give back: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.deepEqual(got.asked, [1], "the user's window was given the front back");
  assert.equal(got.focus, 1, "the user's window has the focus again");
  assert.equal(got.out.frontStayed, false, "frontStayed is false when _own_finish had to give the front back");
});


test("linux: the front guard sees a click that lands between its two reads, and doesn't call it a jump", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed");
  const script = `
import importlib.util, json, sys, types, time
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

reads = [0]
class FakeRoot:
    def query_pointer(self):
        reads[0] += 1
        # The click lands between the two reads of one look: no button before it, the left one after it
        return types.SimpleNamespace(mask=0x100 if reads[0] == 2 else 0)
class FakeDisplay:
    def __init__(self): self._screen = types.SimpleNamespace(root=FakeRoot())
    def screen(self): return self._screen
    def close(self): pass
xlib = types.ModuleType('Xlib')
xlib_display = types.ModuleType('Xlib.display')
xlib_display.Display = FakeDisplay
xlib.display = xlib_display
sys.modules['Xlib'] = xlib
sys.modules['Xlib.display'] = xlib_display

fronts = [0]
def in_front():
    fronts[0] += 1
    return 2 if fronts[0] == 1 else 3   # the user clicked into the step's window, then goes on to another one
mod._in_front = in_front
asked = []
mod._ask_active = lambda w: asked.append(w)
job = {"mode": "step", "id": 1}
g = mod._FrontGuard(job, 1, lambda w: w == 2)
end = time.monotonic() + 1.0
while time.monotonic() < end and (not g.came or g.user != 3):
    time.sleep(0.01)
g.end(0)
print(json.dumps({"came": g.came, "jumped": g.jumped, "asked": asked, "user": g.user, "looks": fronts[0]}))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0, `front guard click between reads: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.came, true, "the click that landed between the two reads counts as the user's hand");
  assert.equal(got.jumped, false, "it is not a jump");
  assert.deepEqual(got.asked, [], "no window is put back");
  assert.equal(got.user, 3, "the guard follows the user on to the next window");
});


test("linux: a text that is too long for the time of its step says so, with both numbers, before anything is typed", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed");
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

T0 = 1000.0
mod.time.monotonic = lambda: T0          # the clock stands, so both numbers are exact
soon = {"_deadline": T0 + 9.0}            # a step of 10 s answers after 9 s
out = {
    "own_100": mod._too_long(soon, "a" * 100, "own"),
    "own_500": mod._too_long(soon, "a" * 500, "own"),
    "front_300": mod._too_long(soon, "b" * 300, "front"),
    "front_400": mod._too_long(soon, "b" * 400, "front"),
    "no_deadline": mod._too_long({}, "a" * 5000, "own"),
    "empty": mod._too_long(soon, "", "own"),
    "over": mod._too_long({"_deadline": T0 - 2.0}, "abc", "front"),
}
print(json.dumps(out))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0, `too long: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.own_100, "", "100 letters fit into 9 s with own");
  assert.equal(got.own_500, "This text has 500 letters, and only 202 can be typed in the time of this step. Nothing was typed.", "500 letters with own: the sentence with both numbers");
  assert.equal(got.front_300, "", "300 letters fit into 9 s with front");
  assert.equal(got.front_400, "This text has 400 letters, and only 375 can be typed in the time of this step. Nothing was typed.", "400 letters with front: the sentence with both numbers");
  assert.equal(got.no_deadline, "", "a job without a deadline is never too long");
  assert.equal(got.empty, "", "no letters, no sentence");
  assert.equal(got.over, "This text has 3 letters, and only 0 can be typed in the time of this step. Nothing was typed.", "a step whose time is up fits no letter");
});

// ---------------------------------------------------------------------------
// SW20-31 — opening a closed IDE on Linux and Mac.
// ---------------------------------------------------------------------------

test("linux: open finds every program: quoted Exec, %-codes dropped, Name= counts, Flatpak and Snap folders", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed for the pretend applications");
  const script = `
import importlib.util, json, os, shutil, sys, tempfile
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

root = tempfile.mkdtemp(prefix="sw31-apps-")
NL = chr(10)
def put(folder, name, lines):
    d = os.path.join(root, folder)
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, name), "w", encoding="utf-8") as fh:
        fh.write(NL.join(["[Desktop Entry]", "Type=Application"] + lines) + NL)

put("user", "myeditor.desktop", ['Name=My Editor', 'Exec="/opt/My Apps/Editor/bin/editor" --fresh %U'])
put("user", "code.desktop", ['Name=Visual Studio Code', 'Exec=/usr/share/code/code --unity-launch %F'])
put("user", "escaped.desktop", ['Name=Escaped', 'Exec=/opt/Escaped\\\\ Tools/run --flag file:///tmp/x %i'])
put("flatpak-user", "com.spotify.Client.desktop", ['Name=Spotify', 'Exec=/usr/bin/flatpak run com.spotify.Client %U'])
put("snap", "audio.desktop", ['Name=Audio', 'Exec="/snap/bin/audio app" --opt %F'])
put("user", "loc.desktop", ['Name=Locale', 'Name[en]=Local Editor', 'Exec=/usr/bin/loc-editor %U'])

dirs = [os.path.normpath(d) for d in mod._app_dirs()]
want = [os.path.normpath(p) for p in ["/var/lib/flatpak/exports/share/applications",
        os.path.expanduser("~/.local/share/flatpak/exports/share/applications"),
        "/var/lib/snapd/desktop/applications"]]
out = {"has_all": all(w in dirs for w in want),
       "home_first": dirs[0] == os.path.normpath(os.path.expanduser("~/.local/share/applications"))}

real = mod._app_dirs
mod._app_dirs = lambda: [os.path.join(root, "user"), os.path.join(root, "flatpak-user"), os.path.join(root, "snap")]
out["quoted"] = mod._command_for("myeditor")
out["by_name"] = mod._command_for("Visual Studio Code")
out["by_name_lower"] = mod._command_for("visual studio code")
out["by_file"] = mod._command_for("code")
out["escaped"] = mod._command_for("escaped")
out["flatpak_by_name"] = mod._command_for("Spotify")
out["flatpak_by_file"] = mod._command_for("com.spotify.Client")
out["snap_by_file"] = mod._command_for("audio")
out["localized_name"] = mod._command_for("Local Editor")
out["missing"] = mod._command_for("no-such-program-xyz")
out["flatpak_prefix"] = mod._command_for("com.spotify")
mod._app_dirs = lambda: [os.path.join(root, "empty")]
out["path"] = mod._command_for("sh")
out["path_expected"] = [mod.shutil.which("sh")] if mod.shutil.which("sh") else None
mod._app_dirs = real
shutil.rmtree(root, ignore_errors=True)
print(json.dumps(out))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0, `desktop lookup: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.has_all, true, "Flatpak (system and user) and Snap application folders are searched");
  assert.equal(got.home_first, true, "the user's own applications come first");
  assert.deepEqual(got.quoted, ["/opt/My Apps/Editor/bin/editor", "--fresh"], "a quoted Exec with a space is one command; %U is dropped");
  assert.deepEqual(got.by_name, ["/usr/share/code/code", "--unity-launch"], "the Name= line finds code.desktop for 'Visual Studio Code'");
  assert.deepEqual(got.by_name_lower, ["/usr/share/code/code", "--unity-launch"], "the Name= compare ignores case");
  assert.deepEqual(got.by_file, ["/usr/share/code/code", "--unity-launch"], "the file's base name still counts");
  assert.deepEqual(got.escaped, ["/opt/Escaped Tools/run", "--flag", "file:///tmp/x"], "an escaped space in Exec stays inside its command; %i is dropped");
  assert.deepEqual(got.flatpak_by_name, ["/usr/bin/flatpak", "run", "com.spotify.Client"], "a Flatpak in its own folder is found by Name=");
  assert.deepEqual(got.flatpak_by_file, ["/usr/bin/flatpak", "run", "com.spotify.Client"], "a Flatpak is found by its file's base name");
  assert.deepEqual(got.snap_by_file, ["/snap/bin/audio app", "--opt"], "a Snap is found in the Snap folder, with a quoted Exec kept whole");
  assert.deepEqual(got.localized_name, ["/usr/bin/loc-editor"], "a localized Name[xx]= line counts too");
  assert.equal(got.missing, null, "an unknown program is not found");
  assert.equal(got.flatpak_prefix, null, "a command prefix is not a program: com.spotify does not match com.spotify.Client");
  assert.deepEqual(got.path, got.path_expected, "a command on PATH still counts when no .desktop file says so");
});

test("linux: open waits up to 45 seconds for a slow IDE, never longer, and a shorter job keeps its own wait", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed for the pretend clock");
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class Clock:
    def __init__(self): self.t = 100.0; self.slept = 0.0
    def monotonic(self): return self.t
    def sleep(self, s): self.slept += s; self.t += s
clock = Clock()
mod.time = clock
class FakeProc:
    pid = 4242
mod.subprocess.Popen = lambda args, **kw: FakeProc()
mod._command_for = lambda p: ["/usr/bin/" + p]
mod.status = lambda: {"display": "none", "ready": True, "missing": [], "ways": []}
mod.list_windows = lambda: []
out = {}
for label, ms in (("60000", 60000), ("15000", 15000), ("45000", 45000), ("none", None)):
    clock.t = 100.0; clock.slept = 0.0
    job = {"program": "myide", "args": [], "target": None}
    if ms is not None:
        job["waitMs"] = ms
    r = mod.open_program(job)
    out[label] = {"slept": round(clock.slept, 3), "reason": r.get("reason"), "ok": r.get("ok")}
print(json.dumps(out))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 20000 });
  assert.equal(r.status, 0, `open wait: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got["60000"].reason, "window_closed", "an IDE that never shows a window is window_closed");
  assert.ok(got["60000"].slept >= 44.5 && got["60000"].slept <= 45.5, `a 60 s wish is capped at 45 s and still waited: ${JSON.stringify(got["60000"])}`);
  assert.equal(got["45000"].slept, 45, "45 seconds is allowed");
  assert.equal(got["15000"].slept, 15, "a 15 s job still waits 15 s");
  assert.equal(got["none"].slept, 15, "no waitMs means the 15 s default");
});

test("linux: open on Hyprland watches the front, gives it back to the user's window, and says so when it can't look", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed for the pretend Hyprland");
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class Clock:
    def __init__(self): self.t = 50.0
    def monotonic(self): return self.t
    def sleep(self, s): self.t += s
clock = Clock()
mod.time = clock

class R:
    def __init__(self, rc=0, out=""):
        self.returncode, self.stdout, self.stderr = rc, out, ""
class FakeProc:
    def __init__(self): self.pid = 7001

W0 = {"window": "w:10:0x1", "program": "code", "title": "Project - Code", "place": [0, 0, 800, 600], "inFront": True, "minimised": False, "admin": False}
W1 = {"window": "w:10:0x2", "program": "code", "title": "Other - Code", "place": [40, 40, 800, 600], "inFront": False, "minimised": False, "admin": False}
state = {"mode": "stay", "active": "0x1", "windows": [], "focus": [], "opens": [], "late_at": None, "runs": 0}

mod.status = lambda: {"display": "hyprland", "ready": True, "missing": [], "ways": []}
mod._command_for = lambda p: ["/usr/bin/code"]

def fake_run(args, **kw):
    state["runs"] += 1
    if args[:2] == ["hyprctl", "activewindow"]:
        if state["mode"] == "blind":
            return R(1, "")
        return R(0, json.dumps({"address": state["active"]} if state["active"] else {}))
    if args[:2] == ["hyprctl", "dispatch"] and "focuswindow" in args:
        addr = args[-1].replace("address:", "")
        state["focus"].append(addr)
        state["active"] = addr
        return R(0, "ok")
    return R(0, "")
mod.subprocess.run = fake_run

def list_windows():
    if state["late_at"] is not None and clock.t >= state["late_at"]:
        state["active"] = "0x2"
    return [dict(w) for w in state["windows"]]
mod.list_windows = list_windows

def popen(args, **kw):
    state["opens"].append(list(args))
    state["windows"].append(dict(W1))
    if state["mode"] == "take":
        state["active"] = "0x2"
    elif state["mode"] == "late":
        state["late_at"] = clock.t + 0.6
    return FakeProc()
mod.subprocess.Popen = popen

def run_case(mode):
    state["mode"] = mode
    state["active"] = "0x1"
    state["windows"] = [dict(W0)]
    state["focus"] = []
    state["opens"] = []
    state["late_at"] = None
    state["runs"] = 0
    clock.t = 50.0
    r = mod.open_program({"program": "code", "args": [], "target": None, "waitMs": 2000})
    return {"ok": r.get("ok"), "window": r.get("window"), "started": r.get("started"),
            "frontStayed": r.get("frontStayed"), "detail": r.get("detail", ""),
            "focus": list(state["focus"]), "active": state["active"], "opens": state["opens"],
            "slept": round(clock.t - 50.0, 2)}

out = {k: run_case(k) for k in ("stay", "take", "late", "blind")}
print(json.dumps(out))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 20000 });
  assert.equal(r.status, 0, `hyprland open: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  for (const mode of ["stay", "take", "late", "blind"]) {
    assert.equal(got[mode].ok, true, `${mode}: ${JSON.stringify(got[mode])}`);
    assert.equal(got[mode].window, "w:10:0x2", `${mode}: the new window is named`);
    assert.equal(got[mode].started, true, `${mode}: started true`);
    assert.deepEqual(got[mode].opens, [["/usr/bin/code"]], `${mode}: the program was started once`);
  }
  assert.equal(got.stay.frontStayed, true, "stay: the user's window kept the front");
  assert.deepEqual(got.stay.focus, [], "stay: nothing was focused back");
  assert.equal(got.stay.active, "0x1");
  assert.equal(got.take.frontStayed, false, "take: the new window took the front -> false");
  assert.deepEqual(got.take.focus, ["0x1"], "take: the user's own window is focused again");
  assert.equal(got.take.active, "0x1", "take: the user's window has the front again");
  assert.equal(got.take.detail, "", "take: a front given back needs no warning");
  assert.equal(got.late.frontStayed, false, "late: a front taken 0.6 s after the window was there still counts");
  assert.deepEqual(got.late.focus, ["0x1"], "late: the user's window is focused again");
  assert.equal(got.late.active, "0x1");
  assert.equal(got.blind.frontStayed, null, "blind: when hyprctl gives no active window, frontStayed is null, not true");
  assert.match(got.blind.detail, /frontStayed is unknown/, "blind: the detail says in one sentence that it could not be measured");
  assert.equal((got.blind.detail.match(/\./g) || []).length, 1, "blind: exactly one sentence");
  assert.deepEqual(got.blind.focus, [], "blind: nothing is focused without a measurement");
});

test("linux: open on GNOME measures the ACTIVE window, reports a taken front honestly, and is null when it can't look", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed for the pretend GNOME");
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class Clock:
    def __init__(self): self.t = 50.0
    def monotonic(self): return self.t
    def sleep(self, s): self.t += s
clock = Clock()
mod.time = clock

class R:
    def __init__(self, rc=0, out=""):
        self.returncode, self.stdout, self.stderr = rc, out, ""
class FakeProc:
    def __init__(self): self.pid = 7001

class Node:
    def __init__(self, role="frame", name="", pid=None, active=False):
        self.role, self.name, self.pid, self.active = role, name, pid, active
        self.children = []
    def get_role_name(self): return self.role
    def get_child_count(self): return len(self.children)
    def get_child_at_index(self, i): return self.children[i]
    def get_process_id(self): return self.pid

def app_node(pid, program, frames):
    a = Node("application", program, pid)
    for name, active in frames:
        a.children.append(Node("frame", name, pid, active))
    return a

state = {"mode": "stay", "runs": [], "opens": []}
D = Node("desktop", "desk")

mod.status = lambda: {"display": "gnome", "ready": True, "missing": [], "ways": []}
mod._command_for = lambda p: ["/usr/bin/code"]
mod._state = lambda o, s: bool(getattr(o, "active", False)) if s == "ACTIVE" else False
def boom(): raise RuntimeError("no AT-SPI here")
def atspi(): return (None, D)

def list_windows():
    out = []
    for a in D.children:
        for j, w in enumerate(a.children):
            out.append({"window": "a:%d:%d" % (a.pid, j), "program": a.name, "title": w.name,
                        "place": [0, 0, 800, 600], "inFront": bool(w.active), "minimised": False, "admin": False})
    return out
mod.list_windows = list_windows

def fake_run(args, **kw):
    state["runs"].append(list(args))
    return R(0, "")
mod.subprocess.run = fake_run

def popen(args, **kw):
    state["opens"].append(list(args))
    mode = state["mode"]
    if mode in ("take", "stay", "blind"):
        if mode == "take":
            for a in D.children:
                for w in a.children:
                    w.active = False
        D.children.append(app_node(30, "code", [("project - Code", mode == "take")]))
    elif mode == "own":
        c = D.children[1]
        for w in c.children:
            w.active = False
        c.children.append(Node("frame", "Other - Code", 30, True))
    return FakeProc()
mod.subprocess.Popen = popen

def run_case(mode):
    state["mode"] = mode
    state["runs"] = []
    state["opens"] = []
    clock.t = 50.0
    if mode == "own":
        D.children = [app_node(10, "terminal", [("Terminal", False)]),
                      app_node(30, "code", [("project - Code", True)])]
    else:
        D.children = [app_node(10, "terminal", [("Terminal", True)])]
    mod.atspi_desktop = boom if mode == "blind" else atspi
    r = mod.open_program({"program": "code", "args": [], "target": None, "waitMs": 2000})
    mod.atspi_desktop = atspi
    return {"ok": r.get("ok"), "window": r.get("window"), "started": r.get("started"),
            "frontStayed": r.get("frontStayed"), "detail": r.get("detail", ""),
            "runs": state["runs"], "opens": state["opens"], "slept": round(clock.t - 50.0, 2)}

out = {k: run_case(k) for k in ("stay", "take", "own", "blind")}
print(json.dumps(out))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 20000 });
  assert.equal(r.status, 0, `gnome open: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  for (const mode of ["stay", "take", "own", "blind"]) {
    assert.equal(got[mode].ok, true, `${mode}: ${JSON.stringify(got[mode])}`);
    assert.equal(got[mode].started, true, `${mode}: started true`);
    assert.deepEqual(got[mode].runs, [], `${mode}: GNOME has no command to give the front back, so none is run`);
  }
  assert.equal(got.stay.window, "a:30:0");
  assert.equal(got.stay.frontStayed, true, "stay: the new window stayed behind the user's Terminal");
  assert.equal(got.take.window, "a:30:0");
  assert.equal(got.take.frontStayed, false, "take: the new window has ACTIVE -> frontStayed false");
  assert.match(got.take.detail, /GNOME/, "take: the detail says GNOME does not let a program give the front back");
  assert.equal((got.take.detail.match(/\./g) || []).length, 1, "take: one sentence");
  assert.equal(got.own.window, "a:30:1", "own: the new window of the user's own program is named");
  assert.equal(got.own.frontStayed, false, "own: the new window came to the front -> false");
  assert.match(got.own.detail, /GNOME/, "own: the detail names the reason the front stays where it is");
  assert.equal(got.blind.window, "a:30:0");
  assert.equal(got.blind.frontStayed, null, "blind: without AT-SPI frontStayed is null, not true");
  assert.match(got.blind.detail, /frontStayed is unknown/, "blind: the detail says in one sentence that it could not be measured");
  assert.equal((got.blind.detail.match(/\./g) || []).length, 1, "blind: exactly one sentence");
});

test("linux: Hyprland mid-text Stop and the user leaving name the reason and how many letters went out", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed for the pretend Hyprland");
  const script = `
import importlib.util, json, os, sys, tempfile, types
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

gi_mod = types.ModuleType("gi")
gi_mod.require_version = lambda *a: None
repo_mod = types.ModuleType("gi.repository")
atspi_mod = types.ModuleType("gi.repository.Atspi")
class FakeText:
    @staticmethod
    def get_text(o, start, end):
        return "hi"
atspi_mod.Text = FakeText
atspi_mod.EditableText = types.ModuleType("EditableText")
atspi_mod.EditableText.set_text_contents = lambda obj, text: None
atspi_mod.EditableText.insert_text = lambda obj, pos, text, length: None
atspi_mod.Component = types.ModuleType("Component")
atspi_mod.Component.grab_focus = lambda obj: None
repo_mod.Atspi = atspi_mod
gi_mod.repository = repo_mod
sys.modules["gi"] = gi_mod
sys.modules["gi.repository"] = repo_mod
sys.modules["gi.repository.Atspi"] = atspi_mod

class Node:
    def __init__(self, role="entry", name="", states=None):
        self.role = role; self.name = name; self.states = set(states or {"SHOWING", "VISIBLE", "ENABLED", "EDITABLE", "FOCUSED"})
    def get_attributes(self): return {}
    def get_description(self): return ""
    def get_state_set(self): return self.states

mod._is_hint_field = lambda o: True
mod._hint_of = lambda o: ""
mod._attrs = lambda o: {}
mod._control = lambda obj, pid, path, frame: {"id": "w:1:2:1", "role": "field", "secret": False, "name": "Note", "place": [0, 0, 100, 20]}
mod._fit = lambda control, cur: True
mod._resolve = lambda i: Node("field", "Note")
mod._state = lambda o, s: True

win = {"window": "w:1:2", "program": "pretend", "title": "Pretend", "place": [0, 0, 100, 100], "inFront": True, "minimised": False, "admin": False}
mod.list_windows = lambda: [win]
mod.status = lambda: {"display": "hyprland", "ready": True, "missing": [], "ways": []}
mod._in_front = lambda: 5

state = {"field": "hi", "typed": [], "active": "0x1", "leave_at": None, "stop_at": None}
mod._raw_text_of = lambda o: state["field"]
mod._hypr_active = lambda: {"address": state["active"]}

stop_path = os.path.join(tempfile.gettempdir(), "sw31-stop-%d" % os.getpid())

def wtype(args):
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--":
            i += 1
            break
        if a in ("-M", "-m", "-P", "-p", "-k", "-s", "-d") and i + 1 < len(args):
            i += 2
            continue
        return 1
    rest = args[i:]
    if len(rest) != 1:
        return 1
    state["typed"].append(rest[0])
    state["field"] = state["field"] + rest[0]
    if state["leave_at"] is not None and len(state["typed"]) >= state["leave_at"]:
        state["active"] = "0x9"
    if state["stop_at"] is not None and len(state["typed"]) >= state["stop_at"]:
        with open(stop_path, "w") as fh:
            fh.write("stop")
    return 0

calls = []
class R:
    def __init__(self, rc=0, out=""):
        self.returncode, self.stdout, self.stderr = rc, out, ""
def fake_run(args, **kw):
    calls.append(list(args))
    if args[0] == "wtype":
        return R(wtype(args[1:]))
    if args[0] == "hyprctl" and "focuswindow" in args:
        state["active"] = args[-1].replace("address:", "")
        return R(0)
    return R(0)
mod.subprocess.run = fake_run

ctl = {"id": "w:1:2:1", "role": "field", "name": "Note", "place": [0, 0, 100, 20]}
base = {"id": 1, "mode": "step", "window": "w:1:2", "control": ctl, "quietMs": 1, "waitQuietMs": 0, "from": None, "pointer": None, "stop": None, "timeoutMs": 15000, "seeMs": 300, "ways": ["front"], "do": "type", "text": "abcd", "clear": False, "enter": True}

def run_case(kind):
    calls[:] = []
    state.update({"field": "hi", "typed": [], "active": "0x1", "leave_at": None, "stop_at": None})
    if os.path.exists(stop_path):
        os.remove(stop_path)
    job = dict(base)
    if kind == "leave":
        state["leave_at"] = 1
    else:
        state["stop_at"] = 1
        job["stop"] = stop_path
    out = mod.handle_step(job)
    if os.path.exists(stop_path):
        os.remove(stop_path)
    return {"out": out, "typed": list(state["typed"]), "wtype": [c for c in calls if c[0] == "wtype"],
            "return_sent": any("Return" in c for c in calls), "field": state["field"]}

out = {"leave": run_case("leave"), "stop": run_case("stop")}
print(json.dumps(out))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 30000 });
  assert.equal(r.status, 0, `hyprland mid-text: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.deepEqual([got.leave.out.letters, got.stop.out.letters], [1, 1]);
  assert.equal(got.leave.out.ok, false);
  assert.equal(got.leave.out.reason, "user_active", "the user leaving mid-text is user_active: " + JSON.stringify(got.leave.out));
  assert.equal(got.leave.out.detail, "The user came into that window. 1 of 4 letters went out.");
  assert.equal(got.leave.out.did, false);
  assert.equal(got.leave.out.entered, false, "no Enter after the user left");
  assert.equal(got.leave.out.value, "hia", "the answer says what stands in the field now");
  assert.deepEqual(got.leave.typed, ["a"], "only the first letter went out");
  assert.deepEqual(got.leave.wtype, [["wtype", "--", "a"]]);
  assert.equal(got.leave.return_sent, false, "no Return was sent");
  assert.equal(got.leave.field, "hia");
  assert.equal(got.stop.out.ok, false);
  assert.equal(got.stop.out.reason, "stopped", "Stop mid-text is stopped: " + JSON.stringify(got.stop.out));
  assert.equal(got.stop.out.detail, "It was stopped. 1 of 4 letters went out.");
  assert.equal(got.stop.out.did, false);
  assert.equal(got.stop.out.entered, false, "no Enter after Stop");
  assert.equal(got.stop.out.value, "hia");
  assert.deepEqual(got.stop.typed, ["a"], "only the first letter went out");
  assert.equal(got.stop.return_sent, false, "no Return after Stop");
});

test("linux: GNOME mid-text Stop and the user leaving name the reason and how many letters went out", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed for the pretend GNOME");
  const script = `
import importlib.util, json, os, sys, tempfile, types
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

gi_mod = types.ModuleType("gi")
gi_mod.require_version = lambda *a: None
repo_mod = types.ModuleType("gi.repository")
atspi_mod = types.ModuleType("gi.repository.Atspi")
atspi_mod.Component = types.ModuleType("Component")
atspi_mod.Component.grab_focus = lambda obj: None
repo_mod.Atspi = atspi_mod
gi_mod.repository = repo_mod
sys.modules["gi"] = gi_mod
sys.modules["gi.repository"] = repo_mod
sys.modules["gi.repository.Atspi"] = atspi_mod

class Node:
    def __init__(self, role="entry", name=""):
        self.role = role; self.name = name
    def get_attributes(self): return {}
    def get_description(self): return ""

wnode = Node("frame", "Pretend")
obj = Node("field", "Note")
old = {"id": "1:2:1", "role": "field", "name": "Note", "place": [0, 0, 100, 20]}
win = {"window": "a:1:0", "program": "pretend", "title": "Pretend", "place": [0, 0, 100, 100], "inFront": True, "minimised": False, "admin": False}

state = {"field": "hi", "typed": [], "target_active": True, "leave_at": None, "stop_at": None, "enter_sent": False}
mod._is_hint_field = lambda o: True
mod._hint_of = lambda o: ""
mod._attrs = lambda o: {}
mod._raw_text_of = lambda o: state["field"]
mod._resolve = lambda i: obj
mod._app_for_window = lambda w: (wnode, wnode)
def fake_state(o, s):
    if o is wnode and s == "ACTIVE":
        return bool(state["target_active"])
    return True
mod._state = fake_state

stop_path = os.path.join(tempfile.gettempdir(), "sw31-gnome-stop-%d" % os.getpid())

portal_calls = []
def portal_ask(j):
    portal_calls.append(dict(j))
    if j.get("do") == "text":
        ch = j.get("text")
        state["typed"].append(ch)
        state["field"] += ch
        if state["leave_at"] is not None and len(state["typed"]) >= state["leave_at"]:
            state["target_active"] = False
        if state["stop_at"] is not None and len(state["typed"]) >= state["stop_at"]:
            with open(stop_path, "w") as fh:
                fh.write("stop")
        return {"ok": True}
    if j.get("do") == "key" and j.get("key") == "enter":
        state["enter_sent"] = True
    return {"ok": True}
mod._portal_ask = portal_ask

base = {"id": 2, "mode": "step", "window": "a:1:0", "do": "type", "control": old, "text": "abcd", "clear": False, "enter": True, "quietMs": 1, "waitQuietMs": 0, "from": None, "pointer": None, "stop": None, "timeoutMs": 15000, "seeMs": 300, "ways": ["front"]}

def run_case(kind):
    portal_calls[:] = []
    state.update({"field": "hi", "typed": [], "target_active": True, "leave_at": None, "stop_at": None, "enter_sent": False})
    if os.path.exists(stop_path):
        os.remove(stop_path)
    job = dict(base)
    if kind == "leave":
        state["leave_at"] = 1
    else:
        state["stop_at"] = 1
        job["stop"] = stop_path
    out = mod._front_gnome(job, win, old, obj)
    if os.path.exists(stop_path):
        os.remove(stop_path)
    return {"out": out, "typed": list(state["typed"]),
            "portal": [str(p.get("do")) + ":" + str(p.get("text") or p.get("key") or "") for p in portal_calls],
            "enter_sent": state["enter_sent"], "field": state["field"]}

out = {"leave": run_case("leave"), "stop": run_case("stop")}
print(json.dumps(out))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 30000 });
  assert.equal(r.status, 0, `gnome mid-text: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.deepEqual([got.leave.out.letters, got.stop.out.letters], [1, 1]);
  assert.equal(got.leave.out.ok, false);
  assert.equal(got.leave.out.reason, "user_active", "the user leaving mid-text is user_active: " + JSON.stringify(got.leave.out));
  assert.equal(got.leave.out.detail, "The user came into that window. 1 of 4 letters went out.");
  assert.equal(got.leave.out.did, false);
  assert.equal(got.leave.out.entered, false, "no Enter after the user left");
  assert.equal(got.leave.out.value, "hia", "the answer says what stands in the field now");
  assert.equal(got.leave.enter_sent, false, "no Return was sent");
  assert.deepEqual(got.leave.typed, ["a"], "only the first letter went out");
  assert.deepEqual(got.leave.portal, ["text:a"], "the portal was asked for one letter only");
  assert.equal(got.leave.field, "hia");
  assert.equal(got.stop.out.ok, false);
  assert.equal(got.stop.out.reason, "stopped", "Stop mid-text is stopped: " + JSON.stringify(got.stop.out));
  assert.equal(got.stop.out.detail, "It was stopped. 1 of 4 letters went out.");
  assert.equal(got.stop.out.did, false);
  assert.equal(got.stop.out.entered, false, "no Enter after Stop");
  assert.equal(got.stop.out.value, "hia");
  assert.equal(got.stop.enter_sent, false, "no Return after Stop");
  assert.deepEqual(got.stop.typed, ["a"], "only the first letter went out");
  assert.deepEqual(got.stop.portal, ["text:a"]);
});

// ---------------------------------------------------------------------------
// SW20-37 — what GitHub's real Ubuntu 26.04 run showed (at-spi2-core 2.60).
// ---------------------------------------------------------------------------

test("linux: a GTK button is a control under its old and its new AT-SPI role name (at-spi2-core 2.60 says 'button')", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed");
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class Node:
    def __init__(self, role, name="Count once", ext=None):
        self.role, self.name, self.ext = role, name, list(ext or [53, 132, 100, 32])
        self.states = {"SHOWING", "VISIBLE", "ENABLED", "SENSITIVE"}
    def get_role_name(self): return self.role
    def get_name(self): return self.name
    def get_child_count(self): return 0

mod._state = lambda o, s: s in o.states
mod._ext = lambda o: list(o.ext)
mod._attrs = lambda o: {}
mod._hint_of = lambda o: ""
mod._is_hint_field = lambda o: False
out = {}
for role in ("button", "push button"):
    c = mod._control(Node(role), 123, [0], [10, 20])
    out[role] = None if c is None else {"role": c["role"], "name": c["name"], "can": c["can"], "place": c["place"], "on": c["on"]}
print(json.dumps(out))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0, `button roles: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.deepEqual(got.button, { role: "button", name: "Count once", can: ["press"], place: [43, 112, 100, 32], on: true }, "at-spi2-core 2.60's 'button' role is a button");
  assert.deepEqual(got["push button"], got.button, "older at-spi2-core's 'push button' role still is one");
});

test("linux: a job without timeoutMs never cuts an open's wait short, and any other job keeps the 12 s default", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed");
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
out = {
    "plain": mod._job_timeout({"mode": "look"}),
    "open_default": mod._job_timeout({"mode": "open"}),
    "open_15": mod._job_timeout({"mode": "open", "waitMs": 15000}),
    "open_40": mod._job_timeout({"mode": "open", "waitMs": 40000}),
    "open_60": mod._job_timeout({"mode": "open", "waitMs": 60000}),
    "open_explicit": mod._job_timeout({"mode": "open", "waitMs": 15000, "timeoutMs": 8000}),
    "step_wait": mod._job_timeout({"mode": "step", "waitMs": 15000}),
    "garbage": mod._job_timeout({"mode": "open", "waitMs": "soon"}),
}
print(json.dumps(out))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0, `job timeout: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.plain, 12000, "a look keeps the 12 s default");
  assert.equal(got.open_default, 18000, "an open with no waitMs gets 15 s of wait plus the margin");
  assert.equal(got.open_15, 18000, "an open waiting 15 s (test 72's first browser window) is not cut at 12 s");
  assert.equal(got.open_40, 43000, "an open waiting 40 s gets 43 s");
  assert.equal(got.open_60, 45000, "the cap is 45 s");
  assert.equal(got.open_explicit, 8000, "an explicit timeoutMs is honoured");
  assert.equal(got.step_wait, 12000, "waitMs does not stretch other jobs");
  assert.equal(got.garbage, 18000, "an unreadable waitMs falls back to the open default");
});

test("linux: look waits for a program that is not in the accessibility tree yet, and says no_way if it stays away", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed");
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

clock = {"t": 100.0}
mod.time.monotonic = lambda: clock["t"]
mod.time.sleep = lambda s: clock.__setitem__("t", clock["t"] + s)
mod.status = lambda: {"display": "x11", "ready": True, "missing": [], "ways": []}
mod._program_answers = lambda win, limit_s=None: "alive"
win = {"window": "w:300:700", "program": "python3", "title": "SW20-MidStep", "place": [40, 70, 400, 120], "inFront": True, "minimised": False, "admin": False}
mod.list_windows = lambda: [win]
mod._frame_of = lambda w: [40, 70]
mod._walk_controls = lambda wnode, pid, frame, most, deadline, hidden: ([{"id": "300:700.0.field", "role": "field", "name": "type here", "hint": "type here", "key": "", "value": "", "place": [11, 12, 396, 34], "on": True, "focused": False, "secret": False, "can": ["press", "fill"]}], 0, False)
calls = {"n": 0}
state = {"appear_after": 2}
def app_for_window(w):
    calls["n"] += 1
    if calls["n"] <= state["appear_after"]:
        return None, None
    return object(), object()
mod._app_for_window = app_for_window

job = {"mode": "look", "window": win["window"], "most": 50, "hidden": False, "timeoutMs": 12000}
back = mod.look(job)
calls_back = calls["n"]
waited_back = round(clock["t"] - 100.0, 2)

state["appear_after"] = 10 ** 9
calls["n"] = 0
clock["t"] = 200.0
gone = mod.look(dict(job))
print(json.dumps({"back": back, "calls_back": calls_back, "waited_back": waited_back, "gone": gone, "calls_gone": calls["n"], "waited_gone": round(clock["t"] - 200.0, 2)}))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0, `look wait: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.back.ok, true, "a program back from a freeze is found after its tree returns: " + JSON.stringify(got.back));
  assert.equal(got.back.controls[0].name, "type here");
  assert.equal(got.calls_back, 3, "the look asked again until the window was in the tree");
  assert.ok(got.waited_back <= 0.6, `not a long wait when it comes back quickly: ${got.waited_back}`);
  assert.equal(got.gone.ok, false, "an app that never comes back is still an honest answer");
  assert.equal(got.gone.reason, "no_way");
  assert.match(got.gone.detail, /doesn't show its controls/);
  assert.match(got.gone.detail, /letting SkyWake start it again/);
  assert.ok(got.waited_gone >= 2.0 && got.waited_gone <= 2.4, `it waits about two seconds before saying so: ${got.waited_gone}`);
  assert.ok(got.calls_gone >= 3, "it looked more than once");
});

function ownFocusTrial(backDelay, ownDelay) {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed");
  const script = `
import importlib.util, json, sys, time, types
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# The fake GTK: grab_focus on a background window takes the focus and asks the window
# manager to bring the window to the front (measured on GTK 3).
clock = [0.0]
def sleep(seconds):
    clock[0] += seconds
time.sleep = sleep
time.monotonic = lambda: clock[0]
back_delay, own_delay = map(float, sys.argv[2:])
gi_mod = types.ModuleType("gi")
gi_mod.require_version = lambda *a: None
repo_mod = types.ModuleType("gi.repository")
atspi_mod = types.ModuleType("gi.repository.Atspi")
atspi_mod.Component = types.ModuleType("Component")
repo_mod.Atspi = atspi_mod

USER, TARGET = 111, 300
UKID, TKID = 1001, 3001
state = {"focus": UKID, "stack": [TARGET, USER], "active": USER, "front": USER,
         "text": "old", "focused": False, "focused_at": 0.0, "grabs": 0, "asked": [], "xset": [], "lowered": 0}
obj = object()

def grab_focus(o):
    state["grabs"] += 1
    state["focus"] = TKID
    state["active"] = TARGET
    state["stack"] = [USER, TARGET]
    state["focused"] = True
    state["focused_at"] = time.monotonic()

atspi_mod.Component.grab_focus = grab_focus
gi_mod.repository = repo_mod
sys.modules["gi"] = gi_mod
sys.modules["gi.repository"] = repo_mod
sys.modules["gi.repository.Atspi"] = atspi_mod

class Own:
    def __init__(self): self.ptr = 42
    def begin(self): state["began"] = True
    def focus(self, wid):
        state["own_focus"] = wid
        state["focused"] = True
        state["focused_at"] = time.monotonic() + own_delay
    def select_all(self): state["text"] = ""
    def key(self, name): pass
    def type(self, text):
        state["text"] = state["text"] + text
        state["typed"] = state.get("typed", []) + [text]
        return True
    def end(self, only=None): state["ended"] = True

def ask_active(wid):
    state["asked"].append(wid)
    if wid == USER:
        state["active"] = USER
        state.setdefault("return_at", time.monotonic() + back_delay)

def core_focus():
    if "return_at" in state and time.monotonic() >= state["return_at"]:
        del state["return_at"]
        state["focus"] = UKID
        state["focused"] = False
    return state["focus"]

def set_input_focus(wid):
    state["xset"].append(wid)
    # a window manager may put the new window in front again after a raw
    # XSetInputFocus: this fake leaves the core focus where it is

def window_of(wid):
    if wid == UKID: return USER
    if wid == TKID: return TARGET
    if wid in (USER, TARGET): return wid
    return 0

def snapshot():
    return {"focus": state["focus"], "stack": list(state["stack"]), "active": state["active"], "pointer": [0, 0]}

def lower_below(target, user):
    state["lowered"] += 1
    state["stack"] = [target, user]
    return True

mod.status = lambda: {"display": "x11", "ready": True, "missing": [], "ways": []}
mod.own = lambda: Own()
mod._frame_of = lambda w: [0, 0]
mod._snapshot = snapshot
mod._window_of = window_of
mod._core_focus_id = core_focus
mod._ask_active = ask_active
mod._set_input_focus = set_input_focus
mod._in_front = lambda: state["front"]
mod._lower_below = lower_below
mod._resolve = lambda i: obj
mod._state = lambda o, s: (state["focused"] and time.monotonic() >= state["focused_at"]) if s == "FOCUSED" else True
mod._raw_text_of = lambda o: state["text"]
mod._is_hint_field = lambda o: False
mod._hint_of = lambda o: ""

win = {"window": "w:300:300", "program": "python3", "title": "SW20-LB", "place": [40, 70, 400, 120], "inFront": False, "minimised": False, "admin": False}
old = {"id": "300:300.0.field", "role": "field", "name": "type here", "place": [11, 12, 396, 34]}
job = {"id": 1, "mode": "step", "do": "type", "window": "w:300:300", "control": old, "text": "hi", "clear": False,
       "enter": False, "ways": ["own"], "quietMs": 1, "waitQuietMs": 0, "from": None, "pointer": None, "stop": None,
       "timeoutMs": 15000, "seeMs": 1200}
out = mod.step_own(job, win, old, obj)
print(json.dumps({"out": out, "asked": state["asked"], "xset": state["xset"], "typed": state.get("typed", []),
                  "text": state["text"], "grabs": state["grabs"], "lowered": state["lowered"], "focus": state["focus"],
                  "stack": state["stack"], "elapsed": time.monotonic()}))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py"), String(backDelay), String(ownDelay)], { encoding: "utf8", timeout: 20000 });
  assert.equal(r.status, 0, `own focus: ${r.stderr || r.stdout}`);
  return JSON.parse(r.stdout.trim().split("\n").pop());
}

test("linux: own gives the user's window the keyboard back through the window manager and waits for the box to report FOCUSED", () => {
  const got = ownFocusTrial(0.25, 0);
  assert.equal(got.out.ok, true, "the own step still takes the box after the user's focus was put back: " + JSON.stringify(got.out));
  assert.equal(got.out.did, true);
  assert.equal(got.out.way, "own");
  assert.deepEqual(got.typed, ["h", "i"], "both letters went into the box");
  assert.equal(got.out.letters, 2);
  assert.equal(got.text, "oldhi");
  assert.equal(got.grabs, 1, "grab_focus was asked once");
  assert.ok(got.asked.includes(111), "the user's window was asked back through the window manager (EWMH)");
  assert.equal(got.focus, 1001, "the core focus is the user's again");
  assert.equal(got.lowered, 1, "the target window that was raised is put back below the user's window: " + JSON.stringify(got));
  assert.deepEqual(got.stack, [300, 111], "the user's window stands above the target again");
  assert.match(got.out.detail, /was raised during the step; it was put back below the user's window/);
});

// SW20-37 review (Claude's probe): the restore loop must not pull the user back from a third window.
const OWN_RESTORE_START = `
import importlib.util, json, sys, time, types
spec = importlib.util.spec_from_file_location("skywake", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

gi_mod = types.ModuleType("gi")
gi_mod.require_version = lambda *a: None
repo_mod = types.ModuleType("gi.repository")
atspi_mod = types.ModuleType("gi.repository.Atspi")
atspi_mod.Component = types.ModuleType("Component")
repo_mod.Atspi = atspi_mod
gi_mod.repository = repo_mod
sys.modules["gi"] = gi_mod
sys.modules["gi.repository"] = repo_mod
sys.modules["gi.repository.Atspi"] = atspi_mod

def now():
    return time.monotonic()
`;

test("linux: type reports letters even on refusal, unread fields and exceptions", () => {
  const py = ["python3", "python"].find((cmd) => spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }).status === 0);
  assert.ok(py, "python is needed for the pretend programs");
  const script = OWN_RESTORE_START + `
win = {"window": "w:1:2"}
ctl = {"id": "1:0", "role": "field"}
mod.status = lambda: {"ready": True, "display": "x11"}
mod.list_windows = lambda: [win]
mod._program_answers = lambda w: "alive"
mod._user_active = lambda *a: None
mod._frame_of = lambda w: [0, 0, 50, 50]
mod._resolve = lambda i: object()
mod._control = lambda *a: ctl
mod._fit = lambda *a: True
mod._show_pointer = lambda *a: (False, None)
mod._in_front = lambda: 2
mod._x_window_id = lambda w: 2
mod._type_before = lambda o: ""
mod._shown_of = lambda o, raw: raw
mod._raw_text_of = lambda o: "hello"
atspi_mod.EditableText = types.SimpleNamespace(set_text_contents=lambda o, s: True, insert_text=lambda *a: True)
def step(**options):
    job = dict(mode="step", do="type", window=win["window"], control=ctl, ways=["direct"], text="hello", clear=True)
    job.update(options)
    return mod._serve(job)
for clear in (True, False):
    r = step(clear=clear)
    assert r["did"] and r["letters"] == 5, r
r = step(window="gone")
assert r["reason"] == "window_closed" and r["letters"] == 0, r
r = step(enter=True)
assert r["reason"] == "no_way" and r["letters"] == 0, r
mod._type_before = lambda o: None
r = step()
assert not r["ok"] and r["letters"] == 0, r
mod._type_before = lambda o: ""
def broken(o):
    raise RuntimeError("read back failed")
mod._raw_text_of = broken
r = step()
assert not r["ok"] and "read back failed" in r["detail"] and r["letters"] == 5, r
`;
  const r = spawnSync(py, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 8000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("linux: own does not pull the user back from a third window: the keyboard stays where the user went", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed");
  const script = OWN_RESTORE_START + `
USER, TARGET, THIRD = 111, 300, 222
UKID, TKID, XKID = 1001, 3001, 2221
state = {"focus": UKID, "stack": [TARGET, USER], "active": USER, "front": USER,
         "text": "old", "focused": False, "focused_at": 0.0, "asked": [], "xset": [],
         "events": [], "moved": False, "restore_at": None, "lowered": 0}
obj = object()

def grab_focus(o):
    state["focus"] = TKID
    state["active"] = TARGET
    state["stack"] = [USER, TARGET]
    state["focused"] = True
    state["focused_at"] = now()

def core_focus():
    # 0.2 s after the window manager gave the user's window (111) the keyboard back,
    # the user clicks into a third window (222): the keyboard is theirs now.
    if state["restore_at"] is not None and not state["moved"] and now() >= state["restore_at"] + 0.2:
        state["moved"] = True
        state["focus"] = XKID
        state["active"] = THIRD
        state["front"] = THIRD
    return state["focus"]

def ask_active(wid):
    state["events"].append([round(now(), 3), "ask", wid])
    state["asked"].append(wid)
    if wid == USER:
        state["active"] = USER
        state["focus"] = UKID
        state["focused"] = True
        state["focused_at"] = now() + 0.25
        state["restore_at"] = now()

def set_input_focus(wid):
    state["events"].append([round(now(), 3), "xset", wid])
    state["xset"].append(wid)
    # the window manager in this fake only honours the EWMH ask

def window_of(wid):
    if wid == UKID: return USER
    if wid == TKID: return TARGET
    if wid == XKID: return THIRD
    if wid in (USER, TARGET, THIRD): return wid
    return None

def snapshot():
    return {"focus": core_focus(), "stack": list(state["stack"]), "active": state["active"], "pointer": [0, 0]}

def lower_below(target, user):
    state["lowered"] += 1
    state["stack"] = [target, user]
    return True

atspi_mod.Component.grab_focus = grab_focus

class Own:
    def __init__(self): self.ptr = 42
    def begin(self): state["began"] = True
    def focus(self, wid): state["own_focus"] = wid
    def select_all(self): state["text"] = ""
    def key(self, name): pass
    def type(self, text):
        state["text"] = state["text"] + text
        state["typed"] = state.get("typed", []) + [text]
        return True
    def end(self, only=None): state["ended"] = True

mod.status = lambda: {"display": "x11", "ready": True, "missing": [], "ways": []}
mod.own = lambda: Own()
mod._frame_of = lambda w: [0, 0]
mod._snapshot = snapshot
mod._window_of = window_of
mod._core_focus_id = core_focus
mod._ask_active = ask_active
mod._set_input_focus = set_input_focus
mod._in_front = lambda: state["front"]
mod._lower_below = lower_below
def resolve(i):
    # Advance simulated user activity during the second master's focus wait too.
    core_focus()
    return obj
mod._resolve = resolve
mod._state = lambda o, s: (state["focused"] and now() >= state["focused_at"]) if s == "FOCUSED" else True
mod._raw_text_of = lambda o: state["text"]
mod._is_hint_field = lambda o: False
mod._hint_of = lambda o: ""

win = {"window": "w:300:300", "program": "python3", "title": "SW20-LB", "place": [40, 70, 400, 120], "inFront": False, "minimised": False, "admin": False}
old = {"id": "300:300.0.field", "role": "field", "name": "type here", "place": [11, 12, 396, 34]}
job = {"id": 1, "mode": "step", "do": "type", "window": "w:300:300", "control": old, "text": "hi", "clear": False,
       "enter": False, "ways": ["own"], "quietMs": 1, "waitQuietMs": 0, "from": None, "pointer": None, "stop": None,
       "timeoutMs": 15000, "seeMs": 1200}
out = mod.step_own(job, win, old, obj)
print(json.dumps({"out": out, "asked": state["asked"], "xset": state["xset"], "events": state["events"],
                  "typed": state.get("typed", []), "text": state["text"], "focus": state["focus"],
                  "active": state["active"], "front": state["front"], "stack": state["stack"],
                  "moved": state["moved"], "lowered": state["lowered"]}))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 20000 });
  assert.equal(r.status, 0, `own third window: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.moved, true, "the user did click into the third window during the restore");
  assert.equal(got.out.ok, true, "the own step still types into the box: " + JSON.stringify(got.out));
  assert.equal(got.out.did, true);
  assert.deepEqual(got.typed, ["h", "i"], "both letters went into the box");
  assert.equal(got.text, "oldhi");
  assert.deepEqual(got.asked, [111], "the window manager is asked for the user's window exactly once; the user in the third window is not pulled back: " + JSON.stringify(got.events));
  assert.equal(got.focus, 2221, "the keyboard stays in the user's third window");
  assert.equal(got.active, 222, "the third window is still the active one");
  assert.equal(got.front, 222);
  assert.equal(got.events.length, 2, "only the first EWMH ask and the one XSetInputFocus: " + JSON.stringify(got.events));
  assert.deepEqual(got.events[0].slice(1), ["ask", 111]);
  assert.deepEqual(got.events[1].slice(1), ["xset", 1001]);
  assert.ok(Math.abs(got.events[1][0] - got.events[0][0]) <= 0.05, "XSetInputFocus goes out together with the EWMH ask, not 0.35 s later: " + JSON.stringify(got.events));
});

test("linux: own stops with user_active when the user comes into the step's window while the focus is being given back", () => {
  const py = ["python3", "python"].map((cmd) => ({ cmd, r: spawnSync(cmd, ["-c", "print(1)"], { encoding: "utf8" }) })).find((x) => x.r.status === 0);
  assert.ok(py, "python is needed");
  const script = OWN_RESTORE_START + `
USER, TARGET = 111, 300
UKID, TKID = 1001, 3001
guard = types.SimpleNamespace(came=False, user=USER, jumped=False)
state = {"focus": UKID, "stack": [TARGET, USER], "active": USER, "front": USER,
         "text": "old", "focused": False, "focused_at": 0.0, "asked": [], "xset": [],
         "events": [], "restore_at": None}
obj = object()

def grab_focus(o):
    state["focus"] = TKID
    state["active"] = TARGET
    state["stack"] = [USER, TARGET]
    state["focused"] = True
    state["focused_at"] = now()

def core_focus():
    # 0.1 s after the user's window got the keyboard back, the user clicks into the
    # step's own window: the guard sees it (guard.came).
    if state["restore_at"] is not None and not guard.came and now() >= state["restore_at"] + 0.1:
        guard.came = True
        state["focus"] = TKID
        state["active"] = TARGET
        state["front"] = TARGET
    return state["focus"]

def ask_active(wid):
    state["events"].append([round(now(), 3), "ask", wid])
    state["asked"].append(wid)
    if wid == USER:
        state["active"] = USER
        state["focus"] = UKID
        state["focused"] = True
        state["focused_at"] = now() + 0.25
        state["restore_at"] = now()

def set_input_focus(wid):
    state["events"].append([round(now(), 3), "xset", wid])
    state["xset"].append(wid)

def window_of(wid):
    if wid == UKID: return USER
    if wid == TKID: return TARGET
    if wid in (USER, TARGET): return wid
    return None

def snapshot():
    return {"focus": core_focus(), "stack": list(state["stack"]), "active": state["active"], "pointer": [0, 0]}

def lower_below(target, user):
    state["stack"] = [target, user]
    return True

atspi_mod.Component.grab_focus = grab_focus

class Own:
    def __init__(self): self.ptr = 42
    def begin(self): state["began"] = True
    def focus(self, wid): state["own_focus"] = wid
    def select_all(self): state["text"] = ""
    def key(self, name): pass
    def type(self, text):
        state["text"] = state["text"] + text
        state["typed"] = state.get("typed", []) + [text]
        return True
    def end(self, only=None): state["ended"] = True

mod.status = lambda: {"display": "x11", "ready": True, "missing": [], "ways": []}
mod.own = lambda: Own()
mod._frame_of = lambda w: [0, 0]
mod._snapshot = snapshot
mod._window_of = window_of
mod._core_focus_id = core_focus
mod._ask_active = ask_active
mod._set_input_focus = set_input_focus
mod._in_front = lambda: state["front"]
mod._lower_below = lower_below
def resolve(i):
    # Advance simulated user activity during the second master's focus wait too.
    core_focus()
    return obj
mod._resolve = resolve
mod._state = lambda o, s: (state["focused"] and now() >= state["focused_at"]) if s == "FOCUSED" else True
mod._raw_text_of = lambda o: state["text"]
mod._is_hint_field = lambda o: False
mod._hint_of = lambda o: ""

win = {"window": "w:300:300", "program": "python3", "title": "SW20-LB", "place": [40, 70, 400, 120], "inFront": False, "minimised": False, "admin": False}
old = {"id": "300:300.0.field", "role": "field", "name": "type here", "place": [11, 12, 396, 34]}
job = {"id": 1, "mode": "step", "do": "type", "window": "w:300:300", "control": old, "text": "hi", "clear": False,
       "enter": False, "ways": ["own"], "quietMs": 1, "waitQuietMs": 0, "from": None, "pointer": None, "stop": None,
       "timeoutMs": 15000, "seeMs": 1200, "_guard": guard}
out = mod.step_own(job, win, old, obj)
print(json.dumps({"out": out, "asked": state["asked"], "events": state["events"],
                  "typed": state.get("typed", []), "text": state["text"], "came": guard.came}))
`;
  const r = spawnSync(py.cmd, ["-c", script, join(HERE, "skywake.py")], { encoding: "utf8", timeout: 20000 });
  assert.equal(r.status, 0, `own guard came: ${r.stderr || r.stdout}`);
  const got = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(got.came, true, "the guard saw the user come into the step's window");
  assert.equal(got.out.ok, false, "the step stops when the user comes: " + JSON.stringify(got.out));
  assert.equal(got.out.reason, "user_active");
  assert.equal(got.out.did, false);
  assert.equal(got.out.frontStayed, true, "the user came, so the front stayed theirs");
  assert.deepEqual(got.typed, [], "no letter was typed");
  assert.equal(got.text, "old");
  assert.deepEqual(got.asked, [111], "the restore is asked once, then the user's click ends it: " + JSON.stringify(got.events));
  assert.match(got.out.detail, /The user came into that window\. Nothing more was typed\./);
  assert.match(got.out.detail, /The user came into that window during the step\./);
});

test("linux: own waits up to seeMs for each focus handoff and stops waiting as soon as it is proved", () => {
  const ready = ownFocusTrial(0, 0);
  assert.deepEqual(ready.typed, ["h", "i"]);
  for (const [back, own, stage] of [[1, 0, /returning the keyboard/], [0, 1, /second pointer/]]) {
    const late = ownFocusTrial(back * 1.08, own * 1.08);
    assert.deepEqual(late.typed, ["h", "i"], late.out.detail);
    const waited = late.elapsed - ready.elapsed;
    assert.ok(waited >= 1.079 && waited < 1.15, `waited ${waited}s for 1.08s delay, seeMs=1200`);
    const timeout = ownFocusTrial(back * 2, own * 2);
    assert.deepEqual(timeout.typed, []);
    assert.equal(timeout.out.reason, "no_way");
    assert.match(timeout.out.detail, stage);
    assert.match(timeout.out.detail, back ? /target window had the keyboard/ : /user's window had the keyboard/);
  }
});
