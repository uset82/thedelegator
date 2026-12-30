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
  assert.ok(py.includes("hint and text == hint"), "a text that is exactly the field's hint counts as empty");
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
mod._a11y_set = lambda on: None
mod._capture_png = lambda *a, **k: None
mod._walk_controls = lambda *a, **k: ([], 0)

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
mod._walk_controls = lambda *a, **k: ([{"id": "1:0.0", "role": "button", "name": "Back", "place": [0, 0, 10, 10]}], 0)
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
  assert.deepEqual(got.watchdog, [false, "failed", HUNG_SAY, "slow"], "a step that never comes back gets the sentence");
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

test("live: a field's hint text reads empty (GTK); Chromium's placeholder is its name, not its hint", { skip: !LIVE, timeout: 90000 }, async (t) => {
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
          "--window-size=900,600",
          "--window-position=100,80",
          `file://${page}`,
        ],
        { env, stdio: "ignore" },
      ),
    );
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
    const find = async (match, label) => {
      const end = Date.now() + 20000;
      while (Date.now() < end) {
        const r = await ask({ mode: "windows" });
        const w = (r.windows ?? []).find(match);
        if (w) return w;
        await sleep(250);
      }
      throw new Error(`${label} did not appear`);
    };
    const fieldNamed = (look, name) => (look.controls ?? []).find((c) => c.role === "field" && c.name === name);

    // GTK: placeholder-text is the field's hint, and text equal to it is empty.
    const g = await find((w) => w.title === "SW20-HintG", "GTK window");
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
    const c = await find((w) => /chrom/i.test(w.program ?? "") && (w.title ?? "").startsWith("SW20-Hint"), "Chromium window");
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
    const back = await ask({ mode: "look", window: win.window, most: 50, hidden: false, picture: null }, 8000);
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
