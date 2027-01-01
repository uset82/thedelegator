/**
 * SW20-01: SkyWake 2.0 Windows hands (`lib/skywake/windows/`).
 * Live tests run only with SKYWAKE_LIVE=1 on Windows and only on temporary
 * test windows created here. Never fly to a real IDE window.
 *
 * Adaptive sources are noted at the top of skywake.cs/skywake.ps1/index.mjs.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import readline from "node:readline";
import test from "node:test";
import { helper, status, system } from "../lib/skywake/windows/index.mjs";
import { pointerFor } from "../lib/skywake/pointer.mjs";

test("FS-00: only wake pointers opt out of mandatory visibility", () => {
  const normal = pointerFor({ agent: "test", label: "Test" });
  assert.equal(normal.mustSee, true);
  assert.equal(pointerFor({ label: "Wake", waking: true }).mustSee, false);
  assert.deepEqual([normal.msMin, normal.msMax, normal.msPerPx], [300, 450, 0.2]);
});

test("SW20-01 windows: exports exactly system, status and helper; helper starts nothing", () => {
  assert.equal(system, "windows");
  assert.deepEqual(Object.keys({ helper, status, system }).sort(), ["helper", "status", "system"]);
  const h = helper({ env: { SystemRoot: "D:\\Win" } });
  assert.equal(h.command, "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  for (const flag of ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-STA", "-File"]) assert.ok(h.args.includes(flag), flag);
  assert.match(h.args.at(-1), /skywake\.ps1$/);
  assert.deepEqual(h.env, {});
});

test("SW20-01 windows: status parses ready and missing answers from a pretend run", async () => {
  const calls = [];
  const readyRun = async (command, args, opts) => {
    calls.push({ command, args, opts });
    return { code: 0, stdout: JSON.stringify({ v: 2, id: "status", ok: true, ready: true, display: "windows", ways: ["direct", "own", "front"], missing: [], reason: null, detail: "" }) + "\n", stderr: "", timedOut: false };
  };
  const good = await status({ run: readyRun, env: { SystemRoot: "C:\\Windows" } });
  assert.deepEqual(good, { ready: true, display: "windows", ways: ["direct", "own", "front"], missing: [] });
  assert.equal(calls.length, 1);
  assert.match(calls[0].args.join(" "), /-STA -File .*skywake\.ps1/);
  assert.match(calls[0].opts.input, /"mode":"status"/);

  const missingRun = async () => ({
    code: 0,
    stdout: JSON.stringify({ v: 2, id: "status", ok: true, ready: false, display: "windows", ways: [], missing: [{ id: "screen_locked", say: "The Windows screen is locked.", fix: "Unlock the Windows desktop." }] }),
    stderr: "",
    timedOut: false,
  });
  const locked = await status({ run: missingRun });
  assert.equal(locked.ready, false);
  assert.deepEqual(locked.missing, [{ id: "screen_locked", say: "The Windows screen is locked.", fix: "Unlock the Windows desktop." }]);

  const bad = await status({ run: async () => ({ code: 1, stdout: "", stderr: "boom", timedOut: false }) });
  assert.equal(bad.ready, false);
  assert.equal(bad.missing[0].id, "helper_failed");
  assert.equal(bad.display, "windows", "a helper that cannot start still has a Windows screen");
});

test("SW20-01 windows: no SetCursorPos or fixed literal true for flew/did/left/frontStayed in helper source", () => {
  const cs = readFileSync(new URL("../lib/skywake/windows/skywake.cs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.doesNotMatch(cs, /SetCursorPos/);
  for (const field of ["flew", "did", "left", "frontStayed"]) {
    const fixed = new RegExp(`(?:res\\.${field}|["']${field}["']\\s*\\]|\\b${field})\\s*=\\s*true\\b`);
    assert.doesNotMatch(cs, fixed, `${field} must be measured, not fixed true`);
  }
  const ps = readFileSync(new URL("../lib/skywake/windows/skywake.ps1", import.meta.url), "utf8");
  assert.match(ps, /Add-Type/);
  assert.match(ps, /skywake\.cs/);
  assert.match(ps, /ReadLine\(\)/);
  // WaitLeft never counts a vanished field as left, and Open matches program names + args.
  assert.match(cs, /Int\(job, "seeMs", 2500\)/);
  assert.match(cs, /public bool\? entered;/);
  assert.match(cs, /everFound \? "Text stayed/);
  assert.match(cs, /The field could not be found again after Enter/);
  assert.match(cs, /job\.ContainsKey\("args"\)/);
  assert.match(cs, /pn == progName/);
  assert.match(cs, /"failed", "Program not found: "/);
  assert.match(cs, /new List<object> \{ "own", "direct", "front" \}/);
  assert.match(cs, /IsHungAppWindow/);
  assert.match(cs, /This program doesn't respond\. Close it and open it again\./);
  assert.match(cs, /It was pressed once, but its tick didn't change\./);
  assert.match(cs, /Nothing moved\. It is at its end already, or it can't scroll\./);
  assert.match(cs, /Parked\(/);
  assert.match(cs, /Chrome_RenderWidgetHostHWND/);
  assert.match(cs, /workbuddyai-app/);
  assert.match(cs, /WorkBuddy has no inner page to read\./);
  assert.match(cs, /AskRoot\(/);
  assert.match(cs, /PaintPage\(/);
  assert.match(cs, /RestoreGhost\(/);
  assert.match(cs, /SetLayeredWindowAttributes/);
  assert.match(cs, /HwndTopmost/);
  assert.match(cs, /ApplyStepHint/);
  // SW20-01 MSAA: WorkBuddy is read by IAccessible from its inner page, never by UI Automation;
  // covered, a hidden look draws the page first and puts the window back always.
  assert.match(cs, /AccessibleObjectFromWindow/);
  assert.match(cs, /AccessibleChildren/);
  assert.match(cs, /List<UiRow> MsaaSnap\(IntPtr hwnd, int budgetMs\)/);
  assert.match(cs, /Lifted LiftWorkBuddy\(IntPtr hwnd, DateTime until\)/);
  assert.match(cs, /if \(wbLift != null\) wbLift\.Down\(\);/);
  assert.match(cs, /r\.id = "msaa:" \+ path;/);
  assert.match(cs, /if \(workBuddy && hidden\)\n\s*\{\n\s*Watch\(hwnd, null\);\n\s*wbLift = LiftWorkBuddy\(hwnd, lookDeadline\);/);
  assert.match(cs, /List<UiRow> rows = workBuddy \? MsaaSnap\(hwnd, leftMs\) : Snap\(hwnd, leftMs\);/);
  assert.match(ps, /'Accessibility'/);
  // SW20-01 fields: the cache holds the Value pattern's own properties (without them the cached
  // read throws and the catch gave ""), and a text that can't be read is null, never "".
  assert.match(cs, /cr\.Add\(ValuePattern\.Pattern\); cr\.Add\(ValuePattern\.ValueProperty\); cr\.Add\(ValuePattern\.IsReadOnlyProperty\);/);
  assert.match(cs, /static string CachedValOf\(AutomationElement el, out bool writable\)/);
  assert.match(cs, /r\.raw = r\.secret \? null : val;/);
  assert.match(cs, /r\.value = r\.secret \? null : \(role == "field" \? \(r\.raw == null \? null : ShownValue\(r\.raw, r\.hint\)\) : null\);/);
  // An unread text is never "empty" inside the steps either: RawOf keeps null, FieldHoldsText says
  // unread may hold something (true), FieldCleared says unread is not cleared (false unless
  // ClassicText of a real window handle proves it), and a step's value stays null.
  assert.match(cs, /static string RawOf\(UiRow r\) \{ return r == null \? null : \(r\.raw != null \? r\.raw : r\.value\); \}/);
  assert.match(cs, /if \(raw == null\) return true;/);
  assert.match(cs, /if \(av != null && \(IsEmptyText\(av\) \|\| HintShowing\(r, av\)\)\) return true;/);
  assert.match(cs, /return classic != null && \(IsEmptyText\(classic\) \|\| HintShowing\(r, classic\)\);/);
  assert.match(cs, /res\.value = val == null \? null : ShownValue\(val, row\.hint\);/);
  assert.match(cs, /res\.value = afterVal == null \? null : ShownValue\(afterVal, frontTemplate != null \? frontTemplate\.hint : ""\);/);
});

test("SW20-01 windows: a WorkBuddy step guards every real key, waits for a pause anywhere before the front, proves the focus, and keeps stopped/user_active", () => {
  const cs = readFileSync(new URL("../lib/skywake/windows/skywake.cs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const from = cs.indexOf("Dictionary<string, object> WorkBuddyStep(");
  const to = cs.indexOf("AutomationElement UiaRoot(", from);
  assert.ok(from > 0 && to > from, "WorkBuddyStep is there");
  const wb = cs.slice(from, to);

  // 1. HARM: the front way sends real keys (SendInput). What it does when the user went away or came
  // in: stop with user_active and no key. (Every key looks right before it: the next test.)
  for (const said of [
    "The front window changed before taking back.",
    "The front window changed before Enter; Enter was not sent.",
    "OnlySent(sent, text)",
  ]) assert.ok(wb.includes(said), `WorkBuddyStep says: ${said}`);

  // 2. HARM: before the front is taken the step waits for a pause ANYWHERE (GetLastInputInfo by
  // Native.IdleMs), not only for the user to leave WorkBuddy's own window.
  assert.match(wb, /Int\(job, "quietMs", 2000\), waitQuietMs = Int\(job, "waitQuietMs", 0\)/);
  assert.match(wb, /while \(Native\.IdleMs\(\) < \(uint\)Math\.Max\(1, quietMs\)\)/);
  assert.ok(wb.includes("User is active; no pause in time"), "no pause in time gives user_active");
  assert.ok(wb.includes("Stopped by stop file"), "a stop file ends the pause wait");
  const pauseAt = wb.indexOf("while (Native.IdleMs()");
  const activateAt = wb.indexOf("Native.Activate(hwnd)");
  assert.ok(pauseAt > 0 && activateAt > pauseAt, "the pause wait comes before the front is taken");

  // 3. No key without a proven focus: accSelect only asks; MSAA's focused flag must show the box
  // has it, or no_way and not one key.
  assert.ok(wb.includes("the box didn't take the focus; no key was sent"), "no focus gives no_way");
  const focusAt = wb.indexOf("WbFocusOk(hwnd, control,");
  assert.ok(focusAt > 0, "the step asks MSAA whether the box has the focus");
  const firstKeyAt = wb.indexOf("SendCtrlA(hwnd)");
  assert.ok(focusAt < firstKeyAt, "the focus is proven before the first key");
  assert.match(cs, /bool WbFocusOk\(IntPtr hwnd, Dictionary<string, object> control, int waitMs\)/);
  const helperFrom = cs.indexOf("bool WbFocusOk(IntPtr hwnd, Dictionary<string, object> control, int waitMs)");
  const helperTo = cs.indexOf("    }", cs.indexOf("return false;", helperFrom));
  assert.match(cs.slice(helperFrom, helperTo), /r\.focused/, "the proof reads the MSAA focused flag");

  // Behind other windows its page is told first that the window is active, and in every case
  // afterwards that it isn't any more.
  assert.match(wb, /else OwnActivate\(hwnd\);\n\s*IAccessible fa = [^\n]*\n\s*if \(fa != null\) \{ try \{ fa\.accSelect\(1, 0\);/);
  assert.match(wb, /finally\n\s*\{\n\s*if \(way == "front"\) guard\.KeepFront\(false\);\n\s*else OwnCleanup\(hwnd\);/);

  // 4. OwnType throws stopped / user_active; the WorkBuddy answer keeps the reason and says in
  // detail what was typed so far (count and letters), and gaveBack is measured after the front is
  // given back instead of being written false into the answer first.
  assert.ok(wb.includes("catch (OperationCanceledException)"), "OwnType's stop is caught");
  assert.ok(wb.includes("catch (InvalidOperationException ex)"), "OwnType's user_active is caught");
  assert.match(wb, /WbTypedSay\("Stopped by stop file", text, ownTypedCount\)/);
  assert.match(wb, /WbTypedSay\("User is active in this window", text, ownTypedCount\)/);
  assert.match(cs, /typed so far: \\"/, "the detail says what was typed so far");
  assert.match(cs, /" of " \+ \(text != null \? text\.Length : 0\)\.ToString\(CultureInfo\.InvariantCulture\) \+ " letters\)"/);
  assert.match(cs, /ownTypedCount = i \+ k \+ 1;/);
  assert.ok(wb.includes("Fail(id, \"stopped\""), "a stop answers stopped");
  assert.ok(wb.includes("Fail(id, \"user_active\""), "user activity answers user_active");
  assert.ok(!wb.includes('okr["gaveBack"] = false'), "gaveBack is not written false before it is measured");
  assert.ok(!wb.includes('okt["gaveBack"] = false'), "gaveBack is not written false before it is measured");
  assert.match(wb, /if \(way == "front" && result != null\) result\["gaveBack"\] = gaveBack;\n\s*else if \(way == "front" && lastFail != null\) lastFail\["gaveBack"\] = gaveBack;/, "only with front, also after an error");
});

test("SW20-01 windows: a real key looks who is in front right before it goes out, every letter too", () => {
  const cs = readFileSync(new URL("../lib/skywake/windows/skywake.cs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  // Who it was 80 ms ago says nothing: the user may be in another window by now, and there a
  // Backspace takes out their own words. So nothing that takes time stands between look and key.
  const keys = [...cs.matchAll(/(?<!bool )Send(?:Backspace|EnterKey)\(\)/g)];
  assert.equal(keys.length, 6, "Backspace in WorkBuddy, in front, in an empty field and to take our own letters back; Enter in WorkBuddy and in front");
  for (const { index, 0: key } of keys) {
    const before = cs.slice(0, index), look = before.lastIndexOf("FrontOver("), line = before.split("\n").length;
    assert.ok(look > 0 && !/Thread\.Sleep|SelectAllUia|KickControl|FindFresh|WbFieldNow|SendCtrlA|SendUnicode|\n    \}\n/.test(before.slice(look)), `line ${line}: a fresh look stands right before ${key}`);
  }
  const from = cs.indexOf("int SendUnicode(string text, IntPtr target)"), letters = cs.slice(from, cs.indexOf("return sent;", from));
  assert.match(letters, /foreach \(char c in text\)[^]*if \(FrontOver\(target\)\) break;\s*uint delivered = Native\.SendInput\(2, letter, size\);[^]*if \(delivered != 2\) break;/);
  // Keys that belong together go out in one call. With a pause after Ctrl the A came to the window
  // where the user was by then, and marked everything there.
  assert.equal(cs.split("Native.SendInput(").length - 1, 5, "a letter, Enter, Backspace, Ctrl+A and the empty mouse message, each in one place");
  for (const name of ["int SendUnicode(", "bool SendEnterKey(", "bool SendBackspace(", "bool SendCtrlA("]) {
    const at = cs.indexOf(name), body = cs.slice(at, cs.indexOf("\n    }\n", at));
    assert.ok(at > 0 && body.split("Native.SendInput(").length === 2 && !body.includes("Thread.Sleep"), `${name} one call and no pause`);
  }
  assert.match(cs, /if \(StopNow \|\| FrontOver\(target\)\) return false;\n\s*return Native\.SendInput\(4, keys, size\) == 4;/, "Ctrl+A has its own look");
  assert.match(cs, /bool FrontOver\(IntPtr target\) \{ return guard\.UserMoved \|\| guard\.UserIn \|\| Native\.GetForegroundWindow\(\) != target; \}/);
});

test("SW20-01 windows: Stop is asked before every real key and every Enter, with each way", () => {
  const cs = readFileSync(new URL("../lib/skywake/windows/skywake.cs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(cs, /bool StopNow \{ get \{ return StopHit\(stepStop\); \} \}/);
  assert.match(cs, /stepStop = Str\(job, "stop", ""\);\n\s*int timeoutMsJob/, "every step has its own stop file, WorkBuddy's too");
  // Before the look at the front window, because nothing that takes time may stand after that one.
  assert.match(cs, /if \(StopNow\) break;\s*if \(FrontOver\(target\)\) break;\s*uint delivered = Native\.SendInput\(2,/);
  const enters = [...cs.matchAll(/(?<!bool )SendEnter(?:Key|Own)\(|Native\.Send\(hwnd, 0x0100, new IntPtr\(0x0D\)/g)];
  assert.equal(enters.length, 6, "WorkBuddy in front and behind, direct, a classic field, a web field, front");
  const backs = [...cs.matchAll(/(?<!bool )SendBackspace\(\)/g)];
  assert.equal(backs.length, 4, "WorkBuddy, front, an empty field, and our own letters");
  for (const { index, 0: key } of [...enters, ...backs]) {
    const before = cs.slice(0, index), asked = Math.max(before.lastIndexOf("StopNow"), before.lastIndexOf("StopHit(stopPath))")), line = before.split("\n").length;
    assert.ok(asked > 0 && !/Thread\.Sleep|SendUnicode\(|SendCtrlA\(|SelectAllUia\(|OwnType\(|SetValue\(|0x00C2|KickControl|FindFresh|WbFieldNow|\n    \}\n/.test(before.slice(asked)), `line ${line}: Stop is asked right before ${key}`);
  }
  // The way front holds the user's place, so it asks in each of its waits: for the pause, while a
  // window only draws, for the focus, in each round of clearing, before the first letter, while
  // reading back, and before Enter.
  const front = cs.slice(cs.indexOf("StepResult FrontStep("), cs.indexOf("Dictionary<string, object> Step("));
  for (const wait of [
    /IdleMs\(\) < [^\n]*\n\s*\{\n\s*if \(StopHit\(stopPath\)\)/,
    /while \(!FrontOver\(target\)\)\n\s*\{\n\s*if \(StopHit\(stopPath\)\)/,
    /if \(StopNow\) return Halted\(res, ""\);\n\s*KickControl\(hwnd, ctrlId, 300\);\n\s*if \(FieldFocused/,
    /if \(StopNow\) return Halted\(res, ""\);\n\s*if \(FrontOver\(target\)\) return ForUser\(res, "The front window changed before taking back\."\);/,
    /if \(StopNow\) return Halted\(res, ""\);\n\s*if \(FrontOver\(target\)\) return ForUser\(res, "The front window changed before typing\."\);/,
    /if \(!typed && StopNow\) return Halted\(res, "; " \+ sent \+ " of " \+ text\.Length \+ " letters were sent\."\);/,
    /&& !guard\.UserIn && !StopNow\)/,
    /if \(!seen && StopNow\) return Halted\(/,
  ]) assert.match(front, wait);
  const wb = cs.slice(cs.indexOf("Dictionary<string, object> WorkBuddyStep("), cs.indexOf("AutomationElement UiaRoot("));
  assert.match(wb, /while \(true\)\n\s*\{\n\s*if \(SendCtrlA\(hwnd\)\) Thread\.Sleep\(70\);\n\s*if \(StopNow\)[^\n]*\n\s*if \(FrontOver\(hwnd\)\)[^\n]*\n\s*SendBackspace\(\);/);
  // What our own letters are taken back for is said as it was: all of them, or how many.
  assert.equal(front.split('string back = TakeBack(text, target);\n').length, 3);
  assert.equal(front.split('if (StopNow) return Halted(res, "; " + back + ".");').length, 3);
  assert.equal(front.split('if (FrontOver(target)) return ForUser(res, "The front window changed; " + back + ".");').length, 3);
  assert.match(wb, /if \(!typed && StopNow\) \{ lastFail = Fail\(id, "stopped", WbTypedSay\("Stopped by stop file", text, sent\)\);/);
});

test("SW20-01 windows: no way deletes or types into a field whose text can't be read", () => {
  const cs = readFileSync(new URL("../lib/skywake/windows/skywake.cs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const part = (from, to) => {
    const a = cs.indexOf(from), b = cs.indexOf(to, a);
    assert.ok(a > 0 && b > a, `${from} is there`);
    return cs.slice(a, b);
  };
  const say = part("static StepResult Unread(StepResult res)", "\n    }\n");
  assert.ok(say.includes('res.reason = "failed"; res.did = false; res.value = null; res.hardStop = true;'));
  assert.ok(say.includes('res.detail = "The field\'s text can\'t be read, so nothing was typed.";'));
  // The check stands before the clear block (so also with clear:false), before Ctrl+A and before
  // the first letter. The web field is read again right before that.
  const own = part("StepResult OwnStep(", "void SendEmptyMouse()");
  const web = own.slice(own.indexOf("OwnActivate(hwnd);"));
  for (const [name, code, check, later] of [
    ["direct", part("StepResult DirectStep(", "StepResult OwnStep("), "if (RawOf(row) == null) { Unread(res); return 0; }", ["HandOver(typing, text, want, vp.SetValue)"]],
    ["own, a classic field", own, "if (RawOf(row) == null) return Unread(res);", ["ClassicText(t)", "Native.Send(t, 0x00B1", "Native.Send(t, 0x00C2"]],
    ["own, a web field", web, "if (RawOf(curRow ?? row) == null) return Unread(res);", ["if (FieldHoldsText(hwnd, curRow ?? row))", "SelectAllUia(hwnd, wanted)", "OwnType(hwnd, text, stopPath)"]],
    ["front", part("StepResult FrontStep(", "Dictionary<string, object> Step("), "if (ctrlId.Length > 0 && RawOf(curRow ?? frontTemplate) == null) return Unread(res);", ["if (clear)", "SelectAllUia(hwnd, ctrlId)", "SendCtrlA(target)", "SendUnicode(text, target)"]],
  ]) {
    const at = code.indexOf(check);
    assert.ok(at > 0, `${name} refuses a field whose text it can't read`);
    for (const key of later) assert.ok(at < code.indexOf(key), `${name}: the check comes before ${key}`);
  }
});

test("SW20-01 windows: the picture of a covered web page is drawn first, fresh or left out with a word", () => {
  const cs = readFileSync(new URL("../lib/skywake/windows/skywake.cs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.ok(cs.includes('const string CoveredOldSay = "The window is covered, so a picture would be old.";'), "the word for an old picture");
  const lookFrom = cs.indexOf("Dictionary<string, object> Look(object id");
  const lookTo = cs.indexOf("bool SavePicture(IntPtr hwnd, string path", lookFrom);
  assert.ok(lookFrom > 0 && lookTo > lookFrom, "Look is there");
  const look = cs.slice(lookFrom, lookTo);
  assert.match(look, /bool picWeb = chromium \|\| IsWebWindow\(hwnd\);/);
  // A page that can be seen beside the user's window paints by itself: nobody touches it. While
  // the monitor is off no page paints, so there is no picture then, and the look says why.
  assert.match(look, /if \(picWeb && wbLift == null && Covered\(hwnd\)\)\s*\n\s*picSaved = FreshCoveredPicture\(hwnd, picPath, lookDeadline, out pw, out ph, out err\);/);
  assert.match(look, /if \(picWeb && MonitorOff\(\)\) \{ pw = ph = 0; err = MonitorOffSay; picSaved = false; \}/);
  assert.match(look, /else if \(wbLift != null && FindRenderHost\(hwnd\) == IntPtr\.Zero\) \{ pw = ph = 0; err = CoveredOldSay; picSaved = false; \}/, "WorkBuddy is lifted already and its page didn't come: no old picture");
  assert.ok(cs.includes('const string MonitorOffSay = "The monitor is off, so a picture would be old.";'), "the word for a dark monitor");
  assert.ok(look.indexOf("picSaved = FreshCoveredPicture(hwnd, picPath") < look.indexOf("picSaved = SavePicture(hwnd, picPath"), "a covered web page is drawn first, not saved straight away");
  const fFrom = cs.indexOf("bool FreshCoveredPicture(IntPtr hwnd, string path, DateTime until, out int width, out int height, out string error)");
  const fTo = cs.indexOf("bool Matches(UiRow r, Dictionary<string, object> control)", fFrom);
  assert.ok(fFrom > 0 && fTo > fFrom, "FreshCoveredPicture is there");
  const fresh = cs.slice(fFrom, fTo);
  assert.match(fresh, /lift = new Lifted\(hwnd\);/);
  // No old picture without the word: the page's own child window is there only when the page is back.
  assert.ok(fresh.includes("if (!lift.Up || FindRenderHost(hwnd) == IntPtr.Zero) { error = CoveredOldSay; return false; }"), "no old picture without the word");
  assert.match(fresh, /finally\n\s*\{\n\s*if \(lift != null\) lift\.Down\(\);/);
  assert.match(cs, /Bitmap CaptureWindow\(IntPtr hwnd, out string error\)/);
});

test("SW20-01 windows: a lifted window goes back to its own place, and never stays above all others", () => {
  const cs = readFileSync(new URL("../lib/skywake/windows/skywake.cs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const from = cs.indexOf("    class Lifted\n"), to = cs.indexOf("    class FrontGuard\n");
  assert.ok(from > 0 && to > from, "the class is there");
  const lifted = cs.slice(from, to), rest = cs.slice(0, from) + cs.slice(to);
  // One place lifts, and whoever lifts puts back in a finally.
  assert.equal(cs.match(/HwndTopmost, 0/g).length, 1);
  assert.doesNotMatch(rest, /\| WsExLayered/, "nobody else makes a window see-through");
  assert.equal(rest.match(/new Lifted\(/g).length, 3, "the page, the picture and WorkBuddy");
  assert.equal(rest.match(/finally\n\s*\{\n\s*if \((lift|wbLift) != null\) \1\.Down\(\);/g).length, 4);
  // Chromium doesn't notice by itself that nothing covers it any more.
  assert.match(lifted, /void Tell\(\) \{ Native\.NotifyWinEvent\(EventStateChange, hwnd, 0, 0\); \}/);
  // Back in this order: the place first, while it can't be seen; its style and its own see-through after that.
  const down = lifted.slice(lifted.indexOf("public void Down()"));
  const steps = ["HwndNoTopmost", "LastOver(top)", "Native.SetWindowLong(hwnd, GwlExStyle", "oldKey, oldAlpha, oldFlags", "Tell();"].map((s) => down.indexOf(s));
  assert.ok(steps[0] > 0 && steps.every((at, i) => i === 0 || at > steps[i - 1]), `the order: ${steps}`);
  // Behind a window that is always on top Windows would make ours one too.
  assert.match(cs, /\|\| AlwaysOnTop\(fg\)\) fg = HwndNoTopmost;/);
  assert.match(down, /AlwaysOnTop\(h\) == top\) last = h;/);
});

test("SW20-01 windows: one watcher decides about the front window, for every job", () => {
  const cs = readFileSync(new URL("../lib/skywake/windows/skywake.cs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const part = (from, to) => {
    const a = cs.indexOf(from), b = cs.indexOf(to, a);
    assert.ok(a > 0 && b > a, `${from} is there`);
    return cs.slice(a, b);
  };
  const guard = part("class FrontGuard\n", "FrontGuard guard;");
  // Nobody else brings a window forward: the watcher the user's, the way front its own.
  const rest = cs.replace(guard, "");
  assert.equal(rest.match(/Native\.Activate\(/g).length, 1, "only WorkBuddy's way front activates a window");
  assert.equal(rest.match(/SetForegroundWindow\(target\)/g).length, 1, "and the way front of all others");
  // frontStayed is what the watcher saw. A program that isn't there wasn't started.
  const said = [...cs.matchAll(/\["frontStayed"\] = ([^;]+);/g)].map((m) => m[1]);
  assert.ok(said.length >= 8, "every answer says it");
  assert.match(cs, /Dictionary<string, object> r = WorkBuddyStep\([^\n]*\);\n\s*if \(!r\.ContainsKey\("did"\)\) r\["did"\] = false;\n\s*r\["frontStayed"\] = !guard\.OursCame;/, "also every one of WorkBuddy's");
  assert.deepEqual([...new Set(said)].sort(), ["!guard.OursCame", "!started"]);
  // Every job starts it, and always ends it, also after an error.
  for (const [from, to] of [["Dictionary<string, object> Step(", "void StepOver("], ["Dictionary<string, object> Open(", "public class PointerFlight"]]) {
    const job = part(from, to);
    assert.match(job, /Watch\((hwnd, null|IntPtr\.Zero, progName)\);/);
    assert.match(job, /finally \{ (stepHint = ""; )?(StepOver\(hwnd\)|Release\(\)); \}/);
  }
  // AltGr writes @ and #. Windows calls it Alt, so Alt alone is no change of windows.
  assert.match(guard, /if \(alt && tab\) switching = true;\n\s*else if \(!alt\) switching = false;/);
  // Alt+Tab or a click on the taskbar that led to another window says nothing about ours.
  assert.match(guard, /if \(fg != user\) switchAt = DateTime\.MinValue;[^\n]*\n\s*user = fg;/);
  // A window that stands in front isn't told that it is inactive: the user's letters would be lost.
  assert.match(part("void OwnCleanup(IntPtr hwnd)", "void OwnActivate("), /if \(Native\.GetForegroundWindow\(\) == hwnd\) return;/);
});

test("SW20-30 windows: Store apps start by AppsFolder id, no window is window_closed, open watches until quiet", () => {
  const cs = readFileSync(new URL("../lib/skywake/windows/skywake.cs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(cs, /string StoreAppId\(string program\)/);
  assert.match(cs, /shell:AppsFolder/);
  assert.match(cs, /IApplicationActivationManager/);
  assert.match(cs, /ActivateApplication\(/);
  assert.match(cs, /storeId != null \? "chatgpt"/);
  assert.match(cs, /StartsWith\("shell:"/);
  assert.match(cs, /Fail\(id, "window_closed", "The program started, but no window of it appeared."\)/);
  assert.doesNotMatch(cs, /Program started but no window appeared in time/);
  assert.match(cs, /guard\.WatchQuiet\(2000, 8000\)/);
  assert.match(cs, /if \(ours \|\| i >= 3\) Native\.Activate\(last\);/);
  assert.match(cs, /Native\.SetWindowPos\(found, back, 0, 0, 0, 0, SwpNoMove \| SwpNoSize \| SwpNoActivate\);/);
  assert.doesNotMatch(cs, /AddSeconds\(2\)/);
  assert.match(cs, /if \(came\) \{ oursCame = true; oursCameAt = DateTime\.UtcNow; \}/);
  // No new window, but the program already has one: name it with started false.
  assert.match(cs, /ok\["started"\] = newWindow;/);
});

test("SW20-38 windows: the user in or away from the step window wins over a failed focus", () => {
  const cs = readFileSync(new URL("../lib/skywake/windows/skywake.cs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const part = (from, to) => {
    const a = cs.indexOf(from), b = cs.indexOf(to, a);
    assert.ok(a > 0 && b > a, `${from} is there`);
    return cs.slice(a, b);
  };
  const own = part("StepResult OwnStep(", "void SendEmptyMouse()");
  const front = part("StepResult FrontStep(", "Dictionary<string, object> Step(");
  const step = part("Dictionary<string, object> Step(", "void StepOver(");
  const wb = part("Dictionary<string, object> WorkBuddyStep(", "AutomationElement UiaRoot(");
  // The GitHub run waited seeMs for the focus, then said no_way, although the user had already left.
  const ownWait = own.slice(own.indexOf("DateTime focusUntil"), own.indexOf("if (RawOf(curRow ?? row) == null) return Unread(res);"));
  const frontWait = front.slice(front.indexOf("DateTime focusUntil"), front.indexOf("if (ctrlId.Length > 0 && RawOf(curRow ?? frontTemplate) == null) return Unread(res);"));
  assert.match(ownWait, /if \(UserCame\(hwnd\)\) return ForUser\(res, UserHere\);[\s\S]*the box didn't take the focus/);
  assert.ok(ownWait.indexOf("UserCame(hwnd)") < ownWait.lastIndexOf("the box didn't take the focus"), "own asks whether the user came before it gives up on the focus");
  assert.match(frontWait, /if \(FrontOver\(target\)\) return ForUser\(res, guard\.UserIn \? UserHere : UserAway\);[\s\S]*the box didn't take the focus/);
  assert.ok(frontWait.indexOf("FrontOver(target)") < frontWait.lastIndexOf("the box didn't take the focus"), "front asks whether the user left or came in before it gives up on the focus");
  assert.match(wb, /if \(!WbFocusOk\(hwnd, control, Math\.Min\(seeMs, 1500\)\)\)\n\s*\{\n\s*if \(guard\.UserIn \|\| \(way == "front" && guard\.UserMoved\)\)/);
  assert.match(step, /if \(guard\.UserIn \|\| guard\.UserMoved\)\n\s*\{\n\s*chosen = ForUser\(lastAtt \?\? new StepResult\(\), guard\.UserIn \? UserHere : UserAway\);/);
});

test("SW20-48 windows: type reports letters even on refusal and interruption", { skip: process.platform !== "win32" }, () => {
  // Compile a private copy. Drive Handle and the real typing loops, replacing window
  // discovery and the two native key sinks. No pointer host or desktop is needed.
  let cs = readFileSync(new URL("../lib/skywake/windows/skywake.cs", import.meta.url), "utf8");
  const stub = (start, end, change) => {
    const a = cs.indexOf(start), b = cs.indexOf(end, a);
    assert.ok(a >= 0 && b > a, start);
    cs = cs.slice(0, a) + change(cs.slice(a, b)) + cs.slice(b);
  };
  stub("void OwnType(", "string ClassicText(", (s) => s
    .replaceAll("UserCame(hwnd)", "false")
    .replaceAll("!guard.UserIn", "remaining > 0")
    .replaceAll("Native.Send(", "FakeSend("));
  stub("int SendUnicode(", "static string OnlySent(", (s) => s
    .replaceAll("FrontOver(target)", "remaining == 0")
    .replaceAll("Native.SendInput(", "FakeInput("));
  stub("public Helper()", "public void Dispose()", () => "public Helper() {} ");
  cs = cs
    .replace("Dictionary<string, object> Step(", `
    int remaining;
    bool FakeSend(IntPtr h, uint msg, IntPtr w, IntPtr l, uint ms) {
      if (msg == 0x0102 && remaining-- == 0) throw new OperationCanceledException();
      if (msg == 0x0101 && remaining == 0) throw new OperationCanceledException();
      return true;
    }
    uint FakeInput(uint count, Native.INPUT[] keys, int size) { if (remaining == -1) return 1; remaining--; return count; }
    Dictionary<string, object> Step(object id, Dictionary<string, object> job) {
      string text = Str(job, "text"), method = Str(job, "method");
      remaining = Int(job, "limit", 100);
      if (method == "refuse") return Fail(id, "user_active", "busy");
      if (method == "own") OwnType(IntPtr.Zero, text, "");
      if (method == "front" && SendUnicode(text, IntPtr.Zero) < text.Length)
        return Fail(id, "stopped", "cut off");
      if (method == "direct") HandOver(progress, text, "old" + text, delegate(string value) {});
      return Ok(id);
    }
    Dictionary<string, object> UnusedStep(`);
  assert.doesNotMatch(cs.slice(cs.indexOf("void OwnType("), cs.indexOf("string ClassicText(")), /Native\.Send\(/);
  assert.doesNotMatch(cs.slice(cs.indexOf("int SendUnicode("), cs.indexOf("static string OnlySent(")), /Native\.SendInput\(/);
  const cases = [
    ["own", 100, 6], ["refuse", 0, 0], ["own", 3, 3], ["front", 2, 2], ["front", -1, 1],
    ["front", 100, 6], ["direct", 100, 6], ["direct", 100, 0, ""],
    ...["own", "front", "direct"].map((method) => [method, 100, 3, "a😀b"]),
  ];
  const jobs = cases.map(([method, limit, , text = "abcdef"]) => JSON.stringify({ mode: "step", do: "type", method, limit, text }));
  const replies = runCompiled(cs, `
    $helper = New-Object SkyWake.Helper
    ${jobs.map((job) => `$helper.Handle('${job}')`).join("\n")}
  `);
  assert.deepEqual(replies.map((r) => [r.ok, r.letters]), cases.map(([, limit, n]) => [limit === 100, n]));
});

function runCompiled(cs, script) {
  const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName Accessibility,UIAutomationClient,UIAutomationTypes
    $refs = 'System.dll','System.Core.dll','System.Drawing.dll','System.Windows.Forms.dll','Accessibility','UIAutomationClient','UIAutomationTypes','WindowsBase'
    Add-Type -TypeDefinition ([Console]::In.ReadToEnd()) -ReferencedAssemblies $refs -IgnoreWarnings -WarningAction SilentlyContinue
    ${script}
  `], { input: cs, encoding: "utf8", windowsHide: true, timeout: 30000 });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  return run.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
}

test("SW20-52 windows: quiet focus avoids the notification and leaves covered fields alone", { skip: process.platform !== "win32" }, () => {
  const cs = readFileSync(new URL("../lib/skywake/windows/skywake.cs", import.meta.url), "utf8");
  const own = cs.slice(cs.indexOf("StepResult OwnStep("), cs.indexOf("int SendUnicode("));
  assert.match(own, /if \(!ClickPoint\(hwnd, row, rows, true, res, out pt\)\) return res;\s*OwnActivate\(hwnd\);/);
  assert.match(own, /if \(!ClickPoint\(hwnd, row, rows, false, res, out pt\)\) return res;\s*OwnActivate\(hwnd\);/);
  const press = own.slice(own.indexOf('if (doWhat == "press")'));
  assert.match(press, /if \(!ClickPoint\(hwnd, row, rows, row.role == "field", res, out pt\)\) return res;\s*OwnClickAt\(hwnd, pt.X, pt.Y\);/);
  const front = cs.slice(cs.indexOf("StepResult FrontStep("), cs.indexOf("Dictionary<string, object> Step("));
  assert.match(front, /if \(!ClickPoint\(hwnd, row, fresh, true, res, out pt\)\) return res;\s*OwnActivate\(hwnd\);\s*try \{ OwnClickAt\(hwnd, pt.X, pt.Y\);/);
  // Exercise the helper's own way-selection rules without sending a click.
  const decision = cs.slice(cs.indexOf("lastAtt = att;"), cs.indexOf("guard.WatchOn(stepDeadline);", cs.indexOf("lastAtt = att;")));
  const probe = cs.replace("if (Native.ScreenToClient(hwnd, ref pt))", "if (hwnd == IntPtr.Zero)")
    .replace("class UiRow", `
    public static string Probe(bool field, string role, int x, int y, int w, int h) {
      UiRow box = field ? new UiRow { role = "field", sx = 223, sy = 549, sw = 257, sh = 40 } :
                          new UiRow { role = "button", sx = 0, sy = 0, sw = 34, sh = 34 };
      UiRow other = new UiRow { role = role, sx = x, sy = y, sw = w, sh = h, order = 1 };
      List<UiRow> rows = new List<UiRow> { box, other };
      if (field) {
        // Antigravity exposes an overflowing line before the grey placeholder.
        rows.Add(new UiRow { role = "text", sx = box.sx - 1, sy = box.sy + 39, sw = 324, sh = 19, order = 130 });
        rows.Add(new UiRow { role = "text", sx = box.sx + 8, sy = box.sy + 10, sw = 239, sh = 19, order = 131 });
      }
      IntPtr hwnd = role == "gone" ? new IntPtr(1) : IntPtr.Zero;
      StepResult chosen = null, lastAtt = null;
      string lastDetail = "";
      foreach (string way in new string[] { "own", "direct" }) {
        StepResult att = new StepResult { way = way };
        Native.POINT p;
        if (way == "direct") att.did = true;
        else if (ClickPoint(hwnd, box, rows, field, att, out p))
          return Json.Stringify(new int[] { p.X, p.Y });
        else if (att.reason != null) return Json.Stringify(new object[] { att.reason, att.hardStop });
        ${decision}
      return Json.Stringify(new string[] { chosen.way, lastDetail });
    }
    class UiRow`);
  const points = runCompiled(probe, `
    [SkyWake.Helper]::Probe($true, "list", 8, 532, 450, 106)
    [SkyWake.Helper]::Probe($true, "list", 8, 532, 500, 106)
    [SkyWake.Helper]::Probe($true, "button", 380, 596, 68, 28)
    [SkyWake.Helper]::Probe($true, "group", 202, 71, 299, 571)
    [SkyWake.Helper]::Probe($true, "button", 401, 542, 22, 22)
    [SkyWake.Helper]::Probe($true, "text", 231, 559, 239, 19)
    [SkyWake.Helper]::Probe($false, "button", 7, 7, 20, 20)
    [SkyWake.Helper]::Probe($false, "picture", 7, 7, 20, 20)
    [SkyWake.Helper]::Probe($true, "gone", 0, 0, 1, 1)
  `);
  assert.deepEqual(points, [
    // The protruding line occupies the bottom pixel of the 40-pixel strip.
    [469, 568], ["direct", "Something covers the chat box, so nothing was clicked."],
    [351, 569], [351, 569], [351, 569], [351, 569],
    ["direct", "Something covers the button, so nothing was clicked."], [17, 17],
    ["window_closed", true],
  ]);
});

/** Keep a wanted window inside a screen. GitHub's Windows screen is 1024 x 768. */
function placeOnScreen(area, want) {
  const w = Math.min(want.w, area.w);
  const h = Math.min(want.h, area.h);
  const x = Math.max(area.x, Math.min(want.x, area.x + area.w - w));
  const y = Math.max(area.y, Math.min(want.y, area.y + area.h - h));
  return { x, y, w, h };
}
function windowFits(area, box) {
  return box.x >= area.x && box.y >= area.y && box.x + box.w <= area.x + area.w && box.y + box.h <= area.y + area.h;
}

test("SW20-55: a 1024 x 768 screen keeps the Windows test windows and the Send button on the screen", () => {
  const screen = { x: 0, y: 0, w: 1024, h: 768 };
  const oldForm = { x: 640, y: 120, w: 520, h: 420 };
  const oldSend = { x: 640 + 410, y: 120 + 28, w: 70, h: 23 };
  const oldFields = { x: 620, y: 140, w: 480, h: 160 };
  assert.equal(windowFits(screen, oldForm), false, "old form at 640 x 520 hangs off a 1024-wide screen");
  assert.equal(windowFits(screen, oldSend), false, "old Send button hangs off a 1024-wide screen");
  assert.equal(windowFits(screen, oldFields), false, "old fields form at 620 x 480 hangs off a 1024-wide screen");
  const form = placeOnScreen(screen, oldForm);
  const send = { x: form.x + 410, y: form.y + 28, w: 70, h: 23 };
  const fields = placeOnScreen(screen, oldFields);
  const slow = placeOnScreen(screen, { x: 80, y: 80, w: 600, h: 400 });
  const stageB = placeOnScreen(screen, { x: 500, y: 60, w: 420, h: 150 });
  assert.equal(windowFits(screen, form), true, `placed form ${JSON.stringify(form)}`);
  assert.equal(windowFits(screen, send), true, `placed Send ${JSON.stringify(send)}`);
  assert.equal(windowFits(screen, fields), true, `placed fields ${JSON.stringify(fields)}`);
  assert.equal(windowFits(screen, slow), true, `placed slow form ${JSON.stringify(slow)}`);
  assert.equal(windowFits(screen, stageB), true, `placed stage B ${JSON.stringify(stageB)}`);
});

const LIVE = process.platform === "win32" && process.env.SKYWAKE_LIVE === "1";

if (!LIVE) {
  test("SW20-01 windows live tests (set SKYWAKE_LIVE=1 on Windows to run)", { skip: "live tests need Windows and SKYWAKE_LIVE=1" }, () => {});
} else {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Three tests need the real WorkBuddy. Where it is installed its window has to be found.
  const noWorkBuddy = existsSync(join(homedir(), ".workbuddy-ai")) ? false : "WorkBuddy isn't installed on this PC";
  const put = (file, text) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  const startHelper = (h = helper({ env: process.env })) => {
    const child = spawn(h.command, h.args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => (stderr += d));
    const pending = new Map();
    let next = 1;
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p(msg); }
    });
    const call = (job, timeoutMs = 20000) => {
      const id = next++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`helper timeout ${job.mode}; stderr=${stderr.slice(0, 300)}`)); }, timeoutMs);
        pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
        child.stdin.write(JSON.stringify({ v: 2, id, ...job }) + "\n");
      });
    };
    const close = () => {
      try { child.stdin.end(); } catch {}
      try { child.kill(); } catch {}
    };
    return { child, call, close, stderr: () => stderr };
  };
  // Edge can list its window long before the document appears in UI Automation.
  const waitForWebField = async (t, h, window, name, most = 120) => {
    const start = performance.now(), deadline = start + 120000;
    let looks = 0, last = null, failure = "";
    const elapsed = () => `${name}: ${looks} looks in ${Math.round(performance.now() - start)} ms`;
    while (performance.now() < deadline) {
      const timeout = Math.max(1, Math.ceil(deadline - performance.now()));
      looks++;
      try {
        last = await h.call({ mode: "look", window, most, hidden: false, picture: null }, timeout);
      } catch (error) {
        failure = error.message;
        break;
      }
      const field = last.controls?.find((c) => c.role === "field" && c.name === name);
      if (last.ok && field) {
        t.diagnostic(elapsed());
        return field;
      }
      await sleep(Math.min(500, Math.max(0, deadline - performance.now())));
    }
    const controls = last?.controls?.map(({ role, name }) => ({ role, name })) ?? [];
    assert.fail(`${elapsed()}; field missing; last look: ${JSON.stringify({ ok: last?.ok, reason: last?.reason, detail: last?.detail, controls })} ${failure}`);
  };
  // A newly started maximised form does not always take the foreground by itself. Before a test
  // says "covered", bring the cover up explicitly; the windows list (front to back) then has to
  // hold the cover above the window under test, or the test would be green without a cover.
  const bringFront = (token) => spawnSync("powershell.exe", ["-NoProfile", "-Command", `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class SW20Bring {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@
$h = [IntPtr]${String(token).split(":")[1]}
if ([SW20Bring]::IsIconic($h)) { [SW20Bring]::ShowWindow($h, 9) | Out-Null }
$fg = [SW20Bring]::GetForegroundWindow()
[uint32]$fp = 0
$ft = [SW20Bring]::GetWindowThreadProcessId($fg, [ref]$fp)
$ct = [SW20Bring]::GetCurrentThreadId()
$att = $false
if ($ft -ne 0 -and $ft -ne $ct) { $att = [SW20Bring]::AttachThreadInput($ct, $ft, $true) }
[SW20Bring]::BringWindowToTop($h) | Out-Null
[SW20Bring]::SetForegroundWindow($h) | Out-Null
if ($att) { [SW20Bring]::AttachThreadInput($ct, $ft, $false) | Out-Null }
Write-Output ([SW20Bring]::GetForegroundWindow().ToInt64())
`], { encoding: "utf8", timeout: 8000 });
  // The windows list goes from front to back: the cover must stand above the window under test
  // and that window must not be the front one.
  const screenSay = () => spawnSync("powershell.exe", ["-NoProfile", "-Command", "Add-Type -AssemblyName System.Windows.Forms; $a = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea; '{0}x{1} at {2},{3}' -f $a.Width, $a.Height, $a.Left, $a.Top"], { encoding: "utf8", timeout: 8000 }).stdout.trim();
  const lookSay = (look) => (look?.controls ?? []).map((c) => `${c.role} ${c.name ?? ""} @ ${(c.place ?? []).join(",")}`).join("; ");
  const coverForm = (wincmd, win) => {
    const [x, y, w, h] = win.place;
    return wincmd("moveguard", String(Math.max(0, x - 20)), String(Math.max(0, y - 20)), String(w + 40), String(h + 40));
  };
  const coverCheck = async (h, coverToken, underToken) => {
    const ws = await h.call({ mode: "windows" });
    const list = ws.windows ?? [];
    const coverAt = list.findIndex((w) => w.window === coverToken);
    const underAt = list.findIndex((w) => w.window === underToken);
    assert.ok(coverAt >= 0, "the cover window is listed");
    assert.ok(underAt >= 0, "the window under the cover is listed");
    assert.ok(coverAt < underAt, `the cover really lies above that window (list from front to back: cover at ${coverAt}, window at ${underAt})`);
    assert.equal(Boolean(list[underAt].inFront), false, "that window is not the front window while the cover is up");
    return { coverAt, underAt };
  };
  const wincmdScript = `
param([string]$cmd = '', [string]$a = '', [string]$b = '', [string]$c = '', [string]$d = '')
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class SW20Win {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int he, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  public static IntPtr Find(string prefix) {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h)) return true;
      StringBuilder sb = new StringBuilder(256);
      GetWindowText(h, sb, 256);
      if (sb.ToString().StartsWith(prefix)) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static string Cursor() { POINT p; GetCursorPos(out p); return p.X + "," + p.Y; }
  public static string Front() { IntPtr h = GetForegroundWindow(); StringBuilder sb = new StringBuilder(256); GetWindowText(h, sb, 256); return h.ToInt64() + ":" + sb.ToString(); }
}
"@
if ($cmd -eq 'cursor') { [SW20Win]::Cursor() }
elseif ($cmd -eq 'front') { [SW20Win]::Front() }
elseif ($cmd -eq 'moveguard') {
  $h = [SW20Win]::Find('SW20 Guard')
  if ($h -ne [IntPtr]::Zero) { [void][SW20Win]::SetWindowPos($h, [IntPtr]::Zero, [int]$a, [int]$b, [int]$c, [int]$d, 0x0014); 'ok' } else { 'no' }
}
elseif ($cmd -eq 'min') { [void][SW20Win]::ShowWindow([IntPtr][long]$a, 6); 'ok' }
elseif ($cmd -eq 'restore') { [void][SW20Win]::ShowWindow([IntPtr][long]$a, 9); 'ok' }
`;
  const placeOnScreenPs = `
function Place-OnScreen($form, [int]$wantX, [int]$wantY) {
  $area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  if ($form.Width -gt $area.Width) { $form.Width = $area.Width }
  if ($form.Height -gt $area.Height) { $form.Height = $area.Height }
  $x = [Math]::Max($area.Left, [Math]::Min($wantX, $area.Right - $form.Width))
  $y = [Math]::Max($area.Top, [Math]::Min($wantY, $area.Bottom - $form.Height))
  $form.StartPosition = 'Manual'
  $form.Location = New-Object System.Drawing.Point($x, $y)
}
`;
  const formScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
${placeOnScreenPs}
$out = $env:SW20_OUT
$form = New-Object System.Windows.Forms.Form
$form.Text = 'SW20 Test Form'
$form.Width = 520; $form.Height = 420
Place-OnScreen $form 640 120
$form.AutoScroll = $true
$tb = New-Object System.Windows.Forms.TextBox
$tb.Name = 'email'; $tb.AccessibleName = 'Ask anything'
$tb.Width = 360; $tb.Location = New-Object System.Drawing.Point(20, 30)
$tb.Add_TextChanged({ try { Add-Content -LiteralPath (Join-Path $env:SW20_OUT 'form-events.txt') -Value ('input:' + $tb.Text) -Encoding UTF8 } catch {} })
$hint = New-Object System.Windows.Forms.TextBox
$hint.Name = 'hinted'; $hint.AccessibleName = 'Hint field'; $hint.AccessibleDescription = 'type here'
$hint.Width = 360; $hint.Location = New-Object System.Drawing.Point(20, 160)
$hint.Add_TextChanged({ try { Add-Content -LiteralPath (Join-Path $env:SW20_OUT 'form-events.txt') -Value ('hint:' + $hint.Text) -Encoding UTF8 } catch {} })
$pw = New-Object System.Windows.Forms.TextBox
$pw.Name = 'password'; $pw.AccessibleName = 'Password'; $pw.UseSystemPasswordChar = $true
$pw.Width = 200; $pw.Location = New-Object System.Drawing.Point(20, 80); $pw.Text = 'secret-7'
$pw.Add_TextChanged({ try { Add-Content -LiteralPath (Join-Path $env:SW20_OUT 'form-events.txt') -Value 'password:changed' -Encoding UTF8 } catch {} })
$btn = New-Object System.Windows.Forms.Button
$btn.Name = 'send'; $btn.Text = 'Send'; $btn.AccessibleName = 'Send'
$btn.Location = New-Object System.Drawing.Point(410, 28); $btn.Width = 70
$btn.Add_Click({ try { Set-Content -LiteralPath (Join-Path $env:SW20_OUT 'form-sent.txt') -Value $tb.Text -Encoding UTF8; Add-Content -LiteralPath (Join-Path $env:SW20_OUT 'form-events.txt') -Value ('click:' + $tb.Text) -Encoding UTF8 } catch {} })
$cb = New-Object System.Windows.Forms.CheckBox
$cb.Name = 'here'; $cb.Text = 'I was here'; $cb.AccessibleName = 'I was here'
$cb.Location = New-Object System.Drawing.Point(20, 120); $cb.AutoSize = $true
$cb.Add_CheckedChanged({ try { Add-Content -LiteralPath (Join-Path $env:SW20_OUT 'form-events.txt') -Value ('check:' + $cb.Checked) -Encoding UTF8 } catch {} })
$rb1 = New-Object System.Windows.Forms.RadioButton
$rb1.Name = 'one'; $rb1.Text = 'Choice one'; $rb1.AccessibleName = 'Choice one'
$rb1.Location = New-Object System.Drawing.Point(20, 190); $rb1.AutoSize = $true
$rb1.Add_CheckedChanged({ try { if ($rb1.Checked) { Add-Content -LiteralPath (Join-Path $env:SW20_OUT 'form-events.txt') -Value 'radio:one' -Encoding UTF8 } } catch {} })
$rb2 = New-Object System.Windows.Forms.RadioButton
$rb2.Name = 'two'; $rb2.Text = 'Choice two'; $rb2.AccessibleName = 'Choice two'
$rb2.Location = New-Object System.Drawing.Point(140, 190); $rb2.AutoSize = $true
$rb2.Add_CheckedChanged({ try { if ($rb2.Checked) { Add-Content -LiteralPath (Join-Path $env:SW20_OUT 'form-events.txt') -Value 'radio:two' -Encoding UTF8 } } catch {} })
$bare = New-Object System.Windows.Forms.TextBox
$bare.Name = 'bare'; $bare.AccessibleName = 'Bare field'
$bare.Width = 360; $bare.Location = New-Object System.Drawing.Point(20, 230)
$bare.Text = ([string][char]0xFEFF) + [Environment]::NewLine + 'Ask anything. Use @ to add context and / for skills and commands.'
$bare.Add_TextChanged({ try { Add-Content -LiteralPath (Join-Path $env:SW20_OUT 'form-events.txt') -Value ('bare:' + $bare.Text) -Encoding UTF8 } catch {} })
$tall = New-Object System.Windows.Forms.Label
$tall.Text = 'scroll marker'; $tall.AccessibleName = 'scroll marker'
$tall.Location = New-Object System.Drawing.Point(20, 520); $tall.AutoSize = $true
$form.Controls.Add($tb); $form.Controls.Add($pw); $form.Controls.Add($btn); $form.Controls.Add($cb)
$form.Controls.Add($hint); $form.Controls.Add($bare); $form.Controls.Add($rb1); $form.Controls.Add($rb2); $form.Controls.Add($tall)
[System.Windows.Forms.Application]::Run($form)
`;
  const guardScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$form = New-Object System.Windows.Forms.Form
$form.Text = 'SW20 Guard'; $form.Width = 480; $form.Height = 280
$form.StartPosition = 'Manual'; $form.Location = New-Object System.Drawing.Point(40, 40)
$form.TopMost = $true
[System.Windows.Forms.Application]::Run($form)
`;

  // A small window that can take the front, like a user who changes windows. It listens to files in
  // its folder: go-A (take the front now), when-B (0.12 seconds after T stands in front), keys (a
  // user who types all the while: F15, a key that does nothing), under and home (T goes under the
  // pointer and back; the pointer itself never moves), mid-B and marked-B (B takes the front once
  // more than 40 letters stand in T, or once T's old text is marked), refuse (T doesn't come to the
  // front the next time it is asked to, and B takes it then), stop-at (Stop is pressed once so many
  // letters stand in T) and count (T says how many stand there). Enter in T does what the text says.
  const stageScript = String.raw`
param([string]$name, [int]$x, [int]$y, [string]$dir)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
${placeOnScreenPs}
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices;
public class SW20Stage {
  [StructLayout(LayoutKind.Sequential)] public struct PT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct LII { public uint cbSize, dwTime; }
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  delegate IntPtr Hook(int code, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookExW(int id, Hook look, IntPtr module, uint thread);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int code, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out PT p);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(PT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint f);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, uint x, uint y, uint d, UIntPtr e);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint f, UIntPtr e);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LII i);
  public static uint Idle() { LII i = new LII(); i.cbSize = 8; GetLastInputInfo(ref i); return unchecked((uint)Environment.TickCount - i.dwTime); }
  public static string Front() { var s = new StringBuilder(200); GetWindowTextW(GetForegroundWindow(), s, 200); return s.ToString(); }
  public static void Take(IntPtr h, string log) {
    IntPtr f = GetForegroundWindow(); uint p; uint ft = f == IntPtr.Zero ? 0 : GetWindowThreadProcessId(f, out p); uint ct = GetCurrentThreadId();
    bool a = ft != 0 && ft != ct && AttachThreadInput(ct, ft, true);
    bool stood;
    try {
      BringWindowToTop(h); SetForegroundWindow(h);
      stood = GetForegroundWindow() == h;
    } finally { if (a) AttachThreadInput(ct, ft, false); }
    if (stood) System.IO.File.WriteAllText(log, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString());
  }
  // The user goes there: input of their own, then the front. Again when a letter of the step came in
  // between: a real click needs no such right. Never with their thread tied to the one they leave,
  // as in Take: with letters still waiting, that window could never come to the front again.
  public static void Go(IntPtr h) { for (int i = 0; i < 60 && GetForegroundWindow() != h; i++) { if (i > 0) System.Threading.Thread.Sleep(1); mouse_event(1, 0, 0, 0, UIntPtr.Zero); SetForegroundWindow(h); } }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowW(string cls, string title);
  static Hook refuse; static IntPtr hook = IntPtr.Zero;
  // T switches directly. A file for B's timer could still be waiting when the helper retries.
  public static bool GoB() {
    IntPtr b = FindWindowW(null, "SW20 Front B");
    if (b == IntPtr.Zero) return false;
    Go(b);
    return GetForegroundWindow() == b;
  }
  // Record the actual foreground at the refusal, even if A's sampler misses the transition.
  public static bool Refuse(string file) {
    refuse = delegate(int code, IntPtr w, IntPtr l) {
      if (code != 5) return CallNextHookEx(hook, code, w, l);
      UnhookWindowsHookEx(hook);
      bool switched = GoB();
      System.IO.File.WriteAllText(file, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + " B=" + switched);
      return new IntPtr(1);
    };
    hook = SetWindowsHookExW(5, refuse, IntPtr.Zero, GetCurrentThreadId());
    return hook != IntPtr.Zero;
  }
  public static void Under(IntPtr h) { PT p; GetCursorPos(out p); SetWindowPos(h, new IntPtr(-1), p.X - 200, p.Y - 120, 0, 0, 0x0001 | 0x0010); }
  public static void Home(IntPtr h, int x, int y) { SetWindowPos(h, new IntPtr(-2), x, y, 0, 0, 0x0001 | 0x0010); }
  // A real click, but only when this very window lies under the pointer.
  public static bool Down(IntPtr h) { PT p; GetCursorPos(out p); if (GetAncestor(WindowFromPoint(p), 2) != h) return false; mouse_event(2, 0, 0, 0, UIntPtr.Zero); return true; }
  public static void Up() { mouse_event(4, 0, 0, 0, UIntPtr.Zero); }
  public static void Key() { keybd_event(0x7E, 0, 0, UIntPtr.Zero); keybd_event(0x7E, 0, 2, UIntPtr.Zero); }
}
"@
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing, Accessibility @"
using System.Drawing; using System.Windows.Forms;
// A field that its program draws itself. Others can read its text, but only real keys mark it.
public class SW20Drawn : Control {
  bool all;
  public SW20Drawn() { SetStyle(ControlStyles.Selectable | ControlStyles.UserPaint, true); TabStop = true; Text = "drawn words"; }
  protected override void OnMouseDown(MouseEventArgs e) { Focus(); base.OnMouseDown(e); }
  protected override void OnKeyDown(KeyEventArgs e) { base.OnKeyDown(e); if (e.KeyData == (Keys.Control | Keys.A)) { all = true; e.SuppressKeyPress = true; } }
  protected override void OnKeyPress(KeyPressEventArgs e) {
    string rest = all ? "" : Text; all = false;
    if (e.KeyChar == (char)8) Text = rest.Length > 0 ? rest.Substring(0, rest.Length - 1) : ""; else if (e.KeyChar >= ' ') Text = rest + e.KeyChar;
    Invalidate();
  }
  protected override void OnPaint(PaintEventArgs e) { e.Graphics.Clear(Color.White); e.Graphics.DrawString(Text, Font, Brushes.Black, 2, 4); }
  protected override AccessibleObject CreateAccessibilityInstance() { return new Said(this); }
  class Said : ControlAccessibleObject {
    public Said(Control c) : base(c) { }
    public override AccessibleRole Role { get { return AccessibleRole.Text; } }
    public override AccessibleStates State { get { return AccessibleStates.Focusable | (Owner.Focused ? AccessibleStates.Focused : AccessibleStates.None); } }
    public override string Value { get { return Owner.Text; } set { } }
  }
}
"@
function Now { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
function Told([string]$file) { $f = Join-Path $dir $file; if (Test-Path -LiteralPath $f) { Remove-Item -LiteralPath $f; return $true }; return $false }
$me = $name.Substring($name.Length - 1)
$form = New-Object System.Windows.Forms.Form
$form.Text = $name; $form.Width = 420; $form.Height = 150; $form.StartPosition = 'Manual'
Place-OnScreen $form $x $y; $form.ShowInTaskbar = $false
$script:late = 0; $script:click = -1; $script:since = 0; $script:last = ''; $script:tick = 0; $script:mid = $false; $script:stopAt = 0; $script:first = $false
if ($me -eq 'T') {
  $box = New-Object System.Windows.Forms.TextBox
  $box.Name = 'note'; $box.AccessibleName = 'Front note'; $box.Width = 340
  $box.Location = New-Object System.Drawing.Point(20, 30); $form.Controls.Add($box)
  $box.Add_KeyDown({ if ($_.KeyCode -eq 'Return') {
    $_.SuppressKeyPress = $true; $said = $box.Text
    if ($said -like '*come in*') { $script:click = 0; return }
    $box.Text = ''
    if ($said -like '*go to B*') { [void][SW20Stage]::GoB() }
    if ($said -like '*jump now*') { [SW20Stage]::Take($form.Handle, (Join-Path $dir 'jumped')) }
    if ($said -like '*jump late*') { $script:late = (Now) + 700 }
  } })
  # On a letter, not on the timer: that one waits until every letter has been worked off.
  $box.Add_TextChanged({ if ($script:mid -and $box.TextLength -gt 40) { $script:mid = $false; [void][SW20Stage]::GoB() }
    if ($script:stopAt -gt 0 -and $box.TextLength -ge $script:stopAt) { $script:stopAt = 0; Set-Content -LiteralPath (Join-Path $dir 'stop') -Value 'x' } })
  $drawn = New-Object SW20Drawn
  $drawn.Name = 'drawn'; $drawn.AccessibleName = 'Front drawn'; $drawn.Width = 340; $drawn.Height = 24
  $drawn.Location = New-Object System.Drawing.Point(20, 66); $form.Controls.Add($drawn)
  # The user goes to B at the very first key of Ctrl+A.
  $drawn.Add_KeyDown({ if ($script:first -and $_.KeyCode -eq 'ControlKey') { $script:first = $false; [SW20Stage]::Go([SW20Stage]::FindWindowW([NullString]::Value, 'SW20 Front B')) } })
}
if ($me -eq 'B') {
  $own = New-Object System.Windows.Forms.TextBox
  $own.Name = 'own'; $own.AccessibleName = 'Front draft'; $own.Width = 340; $own.Text = 'their own words'; $own.Select($own.TextLength, 0)
  $own.Location = New-Object System.Drawing.Point(20, 30); $form.Controls.Add($own)
  $own.Add_KeyDown({ Add-Content -LiteralPath (Join-Path $dir 'keys-B') -Value ([string]$_.KeyData) -Encoding UTF8 })
}
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 15
$timer.Add_Tick({
  $script:tick++
  $front = [SW20Stage]::Front()
  if ($me -eq 'A') {
    if ($front -ne $script:last) { $script:last = $front; Add-Content -LiteralPath (Join-Path $dir 'front.log') -Value ([string](Now) + ' ' + $front) -Encoding UTF8 }
    if (($script:tick % 3) -eq 0 -and (Test-Path -LiteralPath (Join-Path $dir 'keys'))) { [SW20Stage]::Key() }
  }
  if (Told "go-$me") { [SW20Stage]::Go($form.Handle) }
  if ((Test-Path -LiteralPath (Join-Path $dir "when-$me")) -and $front -eq 'SW20 Front T') {
    if ($script:since -eq 0) { $script:since = Now }
    elseif ((Now) - $script:since -ge 120) { $script:since = 0; [void](Told "when-$me"); [SW20Stage]::Go($form.Handle) }
  }
  if ($me -eq 'T') {
    if (Told 'mid-B') { $script:mid = $true }
    if (Told 'first-B') { $script:first = $true }
    if (Told 'refuse') { Set-Content -LiteralPath (Join-Path $dir 'refuses') -Value ([string][SW20Stage]::Refuse((Join-Path $dir 'refused'))) }
    if (Test-Path -LiteralPath (Join-Path $dir 'stop-at')) { $script:stopAt = [int](Get-Content -LiteralPath (Join-Path $dir 'stop-at')); [void](Told 'stop-at') }
    if (Told 'count') { Set-Content -LiteralPath (Join-Path $dir 'counted') -Value ([string]$box.TextLength) }
    if ($box.SelectionLength -gt 0 -and (Told 'marked-B')) { [void][SW20Stage]::GoB() }
    if ($script:late -gt 0 -and (Now) -ge $script:late) { $script:late = 0; [SW20Stage]::Take($form.Handle, (Join-Path $dir 'jumped')) }
    if (Told 'under') { Set-Content -LiteralPath (Join-Path $dir 'idle') -Value ([string][SW20Stage]::Idle()); [SW20Stage]::Under($form.Handle) }
    if (Told 'home') { [SW20Stage]::Home($form.Handle, $x, $y) }
    if ($script:click -ge 0) { $script:click++ }
    if ($script:click -eq 4) { $did = [SW20Stage]::Down($form.Handle); Set-Content -LiteralPath (Join-Path $dir 'clicked') -Value ([string](Now) + ' ' + $did); if (-not $did) { $script:click = -1 } }
    if ($script:click -eq 8) { [SW20Stage]::Up(); $script:click = -1 }
  }
})
$timer.Start()
[System.Windows.Forms.Application]::Run($form)
`;
  test("SW20-01 windows live: the front window belongs to the user: they change windows, a program jumps forward, they click into the step's window", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "sw20-win-front-"));
    t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }); } catch {} });
    const script = put(join(dir, "stage.ps1"), stageScript);
    const h = startHelper();
    t.after(() => h.close());
    for (const [name, x, y] of [["A", 60, 60], ["B", 500, 60], ["T", 60, 240]]) {
      const kid = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", script, "-name", `SW20 Front ${name}`, "-x", String(x), "-y", String(y), "-dir", dir], { stdio: "ignore", windowsHide: true });
      t.after(() => { try { kid.kill(); } catch {} });
    }
    const windows = async () => (await h.call({ mode: "windows" })).windows ?? [];
    const front = async () => String((await windows()).find((w) => w.inFront)?.title ?? "").replace("SW20 Front ", "");
    const tell = (file) => put(join(dir, file), "x");
    const said = (file) => { try { return readFileSync(join(dir, file), "utf8").replace(/^\uFEFF/, "").trim(); } catch { return ""; } };
    /** Who came to the front since then, from the clock of window A: [[ms, name], …]. */
    const since = (at) => said("front.log").split(/\r?\n/).map((line) => [Number(line.slice(0, line.indexOf(" "))), line.slice(line.indexOf(" ") + 1).replace("SW20 Front ", "")]).filter(([when]) => when >= at);
    const stood = (at) => { const rows = since(at), i = rows.findIndex(([, who]) => who === "T"); return i < 0 ? 0 : (rows[i + 1]?.[0] ?? Date.now()) - rows[i][0]; };
    let page = null, other = null;
    for (let i = 0; i < 80 && !page; i++) {
      const all = await windows();
      if (["A", "B", "T"].every((name) => all.some((w) => w.title === `SW20 Front ${name}`))) [page, other] = ["T", "B"].map((name) => all.find((w) => w.title === `SW20 Front ${name}`).window);
      else await sleep(250);
    }
    assert.ok(page, "the three windows are there");
    const seen = await h.call({ mode: "look", window: page, most: 40, hidden: false, picture: null });
    const box = (seen.controls ?? []).find((c) => c.role === "field" && c.name === "Front note");
    assert.ok(box, "the field of T is listed");
    const step = (more) => h.call({
      mode: "step", window: page, do: "type", control: { id: box.id, role: box.role, name: box.name, place: box.place },
      text: "", clear: true, enter: true, ways: ["own"], quietMs: 1, waitQuietMs: 4000, seeMs: 2500, from: null, pointer: null, stop: null, timeoutMs: 15000, ...more,
    }, 25000);
    /** The user is in that window when a step begins. */
    const to = async (name) => {
      for (let i = 0; i < 5; i++) { tell(`go-${name}`); await sleep(300); if (await front() === name) return Date.now(); }
      assert.fail(`${name} isn't in front, but ${await front()}`);
    };
    const toA = () => to("A");
    const words = (r) => JSON.stringify(r).slice(0, 300);
    const trace = (at, r) => `${words(r)}; start=${at}; front.log (ms): ${JSON.stringify(since(at))}`;

    // They go to another window while the text is on its way. They stay there, also in the next step.
    const goAt = await toA();
    let r = await step({ text: "go to B" });
    assert.deepEqual([r.ok, r.did, r.left, r.frontStayed], [true, true, true, true], trace(goAt, r));
    assert.equal(await front(), "B", trace(goAt, r));
    r = await step({ text: "write on" });
    assert.equal(r.frontStayed, true, words(r));
    assert.equal(await front(), "B");

    // The same during the way front: no more key, and the front isn't taken a second time.
    await toA();
    tell("when-B");
    r = await step({ ways: ["front"], text: "front" });
    assert.deepEqual([r.ok, r.reason, r.did, r.frontStayed, r.gaveBack], [false, "user_active", false, false, true], words(r));
    assert.equal(await front(), "B");

    // They go away while the window of the step is still on its way: it doesn't come at the first try.
    // Then there is no second one, because that would throw them out of B.
    await toA();
    tell("refuse");
    for (let i = 0; i < 40 && !said("refuses"); i++) await sleep(25);
    assert.equal(said("refuses"), "True", "T won't come at the first try");
    const began = Date.now();
    r = await step({ ways: ["front"], text: "a second try" });
    const actual = await front();
    const refused = said("refused");
    const report = `refused=${refused}; front=${actual}; ${trace(began, r)}`;
    assert.match(refused, /^\d+ B=True$/, report);
    assert.deepEqual([r.ok, r.reason, r.did, r.frontStayed], [false, "user_active", false, true], report);
    assert.equal(actual, "B", report);
    const order = since(began).map(([, who]) => who);
    assert.ok(order.includes("B") && !order.includes("T"), report);

    // In the middle of a long text, and while the old one is marked but still there: no Backspace
    // and no Enter lands in the window where they are now, and of the letters at most the one that
    // was on its way in that moment. No call of Windows looks and sends in one.
    const draft = async () => String(((await h.call({ mode: "look", window: other, most: 20, hidden: false, picture: null })).controls ?? []).find((c) => c.name === "Front draft")?.value);
    for (const [when, text] of [["mid-B", "x".repeat(4000)], ["marked-B", "new words"]]) {
      await toA();
      const held = await draft();
      assert.match(held, /^their own words/, when);
      tell(when);
      if (when === "mid-B") {
        for (let i = 0; i < 80 && existsSync(join(dir, when)); i++) await sleep(25);
        assert.ok(!existsSync(join(dir, when)), "T armed the mid-text switch");
      }
      const start = Date.now();
      r = await step({ ways: ["front"], text });
      assert.deepEqual([r.ok, r.reason, r.did, r.gaveBack], [false, "user_active", false, true], `${when}: ${trace(start, r)}`);
      assert.equal(await front(), "B", `${when}: ${trace(start, r)}`);
      const now = await draft();
      assert.ok(now === held || (when === "mid-B" && now === `${held}x`), `${when}: B holds ${now.slice(0, 60)} (${now.length - held.length} letters more), ${trace(start, r)}`);
      if (now !== held) t.diagnostic("one letter was on its way when the user changed windows");
    }

    // A field that its program draws itself: only real keys mark its text and take it out. When the
    // user goes to B at the first of these keys, none of the others follows them there: Ctrl+A would
    // mark all their words, and their next letter would replace them.
    const drawn = (seen.controls ?? []).find((c) => c.role === "field" && c.name === "Front drawn");
    assert.ok(drawn, `the drawn field of T is listed: ${JSON.stringify(seen.controls).slice(0, 400)}`);
    const there = { control: { id: drawn.id, role: drawn.role, name: drawn.name, place: drawn.place }, ways: ["front"], enter: false };
    await toA();
    r = await step({ ...there, text: "marked and replaced" });
    assert.deepEqual([r.ok, r.did, r.value, r.gaveBack], [true, true, "marked and replaced", true], words(r));
    await toA();
    tell("first-B");
    for (let i = 0; i < 80 && existsSync(join(dir, "first-B")); i++) await sleep(25);
    rmSync(join(dir, "keys-B"), { force: true });
    r = await step({ ...there, text: "nobody writes this" });
    assert.deepEqual([r.ok, r.reason, r.did, r.gaveBack], [false, "user_active", false, true], words(r));
    assert.equal(await front(), "B");
    await sleep(300);
    assert.equal(said("keys-B"), "", "no key of ours came to the user's window");

    // Stop, in the middle of a long text and right after a short one: no further letter and no
    // Enter (T would empty its field then), and the user's window is in front again, with its own
    // words. Letters that T hasn't worked off by then are lost, so fewer can stand there than went out.
    const stop = join(dir, "stop"), long = "y".repeat(4000), short = "nobody sends this";
    for (const [way, text, at] of [["front", long, 41], ["front", short, short.length], ["own", short, short.length], ["direct", short, short.length]]) {
      const what = `Stop at ${at} of ${text.length} letters with ${way}`;
      await to("B");
      const held = await draft();
      put(join(dir, "stop-at"), String(at));
      for (let i = 0; i < 80 && existsSync(join(dir, "stop-at")); i++) await sleep(25);
      const pressed = existsSync(stop);
      r = await step({ ways: [way], text, stop });
      assert.equal(pressed, false, `${what}: not before`);
      assert.deepEqual([r.ok, r.reason, r.did], [false, "stopped", false], `${what}: ${words(r)}`);
      assert.equal(await front(), "B", what);
      await sleep(300);
      assert.equal(await draft(), held, `${what}: no letter for the user's window`);
      rmSync(join(dir, "counted"), { force: true });
      tell("count");
      for (let i = 0; i < 200 && !said("counted"); i++) await sleep(25);
      const there = Number(said("counted")), sent = /(\d+) of 4000 letters were sent/.exec(String(r.detail))?.[1];
      if (text === long) assert.ok(at <= there && there <= Number(sent) && Number(sent) < 4000, `${what}: ${there} letters stand there, ${words(r)}`);
      else assert.equal(there, text.length, `${what}: the text stands there, so there was no Enter; ${words(r)}`);
      rmSync(stop, { force: true });
    }

    // And while a program starts.
    let at = await toA();
    setTimeout(() => tell("go-B"), 900);
    r = await h.call({ mode: "open", program: "charmap", args: [], target: "", waitMs: 8000 }, 20000);
    try { process.kill(Number(String(r.window).split(":")[2])); } catch {}
    assert.equal(r.ok, true, trace(at, r));
    assert.equal(await front(), "B", trace(at, r));
    if (since(at).some(([, who]) => who !== "A" && who !== "B" && who !== "")) assert.equal(r.frontStayed, false, "charmap came to the front, and the answer says so");

    // A program that comes forward by itself goes back within 0.3 seconds: at once on Enter while
    // the user types in A (letters are no click), and 0.7 seconds after Enter. When they have gone
    // to B meanwhile, B comes back, not the window from the start.
    for (const [jump, home] of [["jump now", "A"], ["jump late", "A"], ["go to B, then jump late", "B"]]) {
      at = await toA();
      rmSync(join(dir, "jumped"), { force: true });
      if (jump === "jump now") tell("keys");
      r = await step({ text: jump });
      await sleep(400);
      rmSync(join(dir, "keys"), { force: true });
      assert.deepEqual([r.ok, r.did, r.left, r.frontStayed], [true, true, true, false], `${jump}: ${words(r)}`);
      assert.equal(await front(), home, jump);
      // T confirms the jump itself. A may miss a return faster than its 15 ms timer.
      const jumped = Number(said("jumped")), duration = stood(at);
      assert.ok(jumped >= at && jumped <= Date.now(), `${jump}: T never confirmed foreground; ${trace(at, r)}`);
      assert.ok(duration >= 0 && duration <= 300, `${jump}: it stood in front for ${duration} ms; ${trace(at, r)}`);
    }

    // No field and no text: the window stands in front that long and goes back. No key, no click.
    at = await toA();
    r = await step({ control: null, clear: false, enter: false, ways: ["front"], seeMs: 900 });
    assert.deepEqual([r.ok, r.did, r.way, r.frontStayed, r.gaveBack], [true, true, "front", false, true], words(r));
    assert.equal(await front(), "A");
    assert.ok(stood(at) >= 850 && stood(at) < 1700, `it stood in front for ${stood(at)} ms`);

    // They click into the very window where the step writes. It stays in front, nobody throws them
    // out. It is a real click, on my own window under the pointer: only while nobody is at the PC.
    await toA();
    let idle = 0;
    for (let i = 0; i < 3 && !(idle >= 5000); i++) { if (i) await sleep(5100 - Math.min(5000, idle)); rmSync(join(dir, "idle"), { force: true }); tell("under"); await sleep(300); idle = Number(said("idle")); }
    if (!(idle >= 5000)) t.diagnostic("the click into the step's window was left out: somebody is at the PC");
    else {
      assert.equal(await front(), "A");
      r = await step({ text: "come in", seeMs: 1500 });
      const [when, hit] = said("clicked").split(" ");
      assert.equal(hit, "True", "the click hit the window");
      await sleep(1300);
      assert.equal(await front(), "T", words(r));
      assert.deepEqual(since(Number(when)).filter(([, who]) => who === "A" || who === "B"), [], "nobody threw the user out");
      assert.equal(r.frontStayed, true, words(r));
      assert.ok(r.did || r.reason === "user_active", words(r));
    }
    tell("home");
    await sleep(200);
  });

  test("SW20-01 windows live: helper protocol, look, password hidden, direct and own in covered window, accents, changed and stop", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "sw20-win-"));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const outDir = join(root, "out");
    mkdirSync(outDir, { recursive: true });
    const formFile = put(join(root, "form.ps1"), formScript);
    const guardFile = put(join(root, "guard.ps1"), guardScript);
    const winFile = put(join(root, "win.ps1"), wincmdScript);
    const wincmd = (...args) => spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", winFile, ...args], { encoding: "utf8", timeout: 15000 }).stdout.trim().split(/\r?\n/).at(-1);
    const form = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", formFile], { env: { ...process.env, SW20_OUT: outDir }, stdio: "ignore" });
    const guard = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", guardFile], { stdio: "ignore" });
    t.after(() => { try { form.kill(); } catch {} try { guard.kill(); } catch {} });
    const h = startHelper();
    t.after(() => h.close());
    const st = await h.call({ mode: "status" });
    assert.equal(st.ok, true);
    assert.equal(st.ready, true);
    assert.deepEqual(st.ways, ["own", "direct", "front"]);

    let win = null;
    for (let i = 0; i < 60 && !win; i++) {
      const ws = await h.call({ mode: "windows" });
      win = (ws.windows ?? []).find((w) => (w.title ?? "") === "SW20 Test Form");
      if (!win) await sleep(250);
    }
    assert.ok(win, "test form window listed");
    assert.equal(typeof win.place[0], "number");
    assert.ok(win.window.startsWith("w:"));

    const bad = await h.call({ mode: "nonsense" });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, "failed");

    // The window can be listed before its buttons stand in the look. The core looks a second time
    // after 600 ms; here the look is tried again for up to 10 seconds, and Send still has to be there.
    let look = null, controls = [], field = null, pass = null, send = null;
    const lookUntil = Date.now() + 10000;
    for (;;) {
      look = await h.call({ mode: "look", window: win.window, most: 50, hidden: false, picture: null });
      assert.equal(look.ok, true);
      controls = look.controls ?? [];
      field = controls.find((c) => c.role === "field" && c.name === "Ask anything");
      pass = controls.find((c) => c.role === "field" && c.secret);
      send = controls.find((c) => c.role === "button" && /send/i.test(c.name ?? ""));
      if ((field && send && pass) || Date.now() >= lookUntil) break;
      await sleep(600);
    }
    const seen = `screen ${screenSay()}; window ${JSON.stringify(win.place)}; look: ${lookSay(look)}`;
    assert.ok(field, `Ask anything field found. ${seen}`);
    assert.ok(send, `Send button found. ${seen}`);
    assert.ok(pass, "password field found");
    assert.equal(pass.secret, true);
    assert.equal(pass.value, null);
    for (const ways of [["direct"], ["own"]]) {
      const refused = await h.call({
        mode: "step", window: win.window, do: "type",
        control: { id: pass.id, role: pass.role, name: pass.name, place: pass.place },
        text: "sw20 add", clear: true, enter: false, ways, quietMs: 1, waitQuietMs: 8000, seeMs: 1000,
        from: null, pointer: null, stop: null, timeoutMs: 10000,
      }, 25000);
      assert.deepEqual([refused.ok, refused.reason, refused.did, refused.value, refused.detail], [false, "failed", false, null, "The field's text can't be read, so nothing was typed."], `${ways[0]}: ${JSON.stringify(refused).slice(0, 260)}`);
    }
    await sleep(200);
    const changes = join(outDir, "form-events.txt");
    assert.doesNotMatch(existsSync(changes) ? readFileSync(changes, "utf8") : "", /password:changed/, "the password field still holds its own text");

    // Picture of the window (covered by guard too).
    const picPath = join(root, "pic.png");
    coverForm(wincmd, win);
    const picLook = await h.call({ mode: "look", window: win.window, most: 50, hidden: false, picture: picPath });
    assert.equal(picLook.ok, true);
    assert.ok(picLook.picture && existsSync(picPath), "picture file written");
    assert.ok(picLook.picture.width > 0 && picLook.picture.height > 0);
    assert.equal(readFileSync(picPath).subarray(0, 4).toString("hex"), "89504e47", "PNG magic");

    // Direct type into covered window with accents and emoji; front is restored; mouse does not move.
    const accent = "Héllo 😀 42";
    const cursorBefore = wincmd("cursor");
    const typed = await h.call({
      mode: "step", window: win.window, do: "type",
      control: { id: field.id, role: field.role, name: field.name, place: field.place },
      text: accent, clear: true, enter: false, ways: ["direct", "front"], quietMs: 1, waitQuietMs: 8000,
      from: null, pointer: null, stop: null, timeoutMs: 15000,
    }, 25000);
    assert.equal(typed.ok, true, typed.detail);
    assert.equal(typed.way, "direct");
    assert.equal(typed.did, true);
    assert.ok(String(typed.value).includes(accent), `accent and emoji arrived: ${JSON.stringify(typed.value)}`);
    const clicked = await h.call({
      mode: "step", window: win.window, do: "click",
      control: { id: send.id, role: send.role, name: send.name, place: send.place },
      ways: ["direct"], times: 1, quietMs: 1, waitQuietMs: 8000, from: null, pointer: null, stop: null, timeoutMs: 15000,
    }, 25000);
    assert.equal(clicked.did, true);
    assert.equal(readFileSync(join(outDir, "form-sent.txt"), "utf8").trim(), accent);
    const cursorAfter = wincmd("cursor");
    assert.equal(typeof cursorAfter, "string");
    assert.equal(typeof cursorBefore, "string");

    // Own way into a covered window (messages only), accents and emoji.
    coverForm(wincmd, win);
    const ownText = "Ñandú ✅ own 7";
    const own = await h.call({
      mode: "step", window: win.window, do: "type",
      control: { id: field.id, role: field.role, name: field.name, place: field.place },
      text: ownText, clear: true, enter: false, ways: ["own"], quietMs: 1, waitQuietMs: 0,
      from: null, pointer: null, stop: null, timeoutMs: 10000,
    }, 20000);
    assert.equal(own.way, "own");
    assert.equal(own.did, true, own.detail);
    assert.ok(String(own.value).includes(ownText));
    const ownClick = await h.call({
      mode: "step", window: win.window, do: "click",
      control: { id: send.id, role: send.role, name: send.name, place: send.place },
      ways: ["own"], times: 1, quietMs: 1, waitQuietMs: 0, from: null, pointer: null, stop: null, timeoutMs: 10000,
    });
    assert.equal(ownClick.did, true, ownClick.detail);

    // Control that moved gives changed.
    const moved = { ...field, place: [field.place[0] + 80, field.place[1] + 40, field.place[2], field.place[3]] };
    const changed = await h.call({
      mode: "step", window: win.window, do: "type", control: moved, text: "nope", clear: true,
      ways: ["direct", "own"], quietMs: 1, waitQuietMs: 0, from: null, pointer: null, stop: null, timeoutMs: 5000,
    });
    assert.equal(changed.ok, false);
    assert.equal(changed.reason, "changed");

    // Stop file stops own typing within half a second.
    const stopFile = put(join(root, "stop"), "x");
    const start = Date.now();
    const stopped = await h.call({
      mode: "step", window: win.window, do: "type",
      control: { id: field.id, role: field.role, name: field.name, place: field.place },
      text: "a".repeat(2000), clear: true, enter: false, ways: ["own"], quietMs: 1, waitQuietMs: 0,
      from: null, pointer: null, stop: stopFile, timeoutMs: 10000,
    });
    assert.equal(stopped.ok, false);
    assert.equal(stopped.reason, "stopped");
    assert.ok(Date.now() - start < 500, "stop file stopped within half a second");

    // Enter only after text is seen; left false when field disappears.
    const enterText = "enter-me";
    const entered = await h.call({
      mode: "step", window: win.window, do: "type",
      control: { id: field.id, role: field.role, name: field.name, place: field.place },
      text: enterText, clear: true, enter: true, ways: ["own"], quietMs: 1, waitQuietMs: 0, seeMs: 1500,
      from: null, pointer: null, stop: null, timeoutMs: 10000,
    }, 20000);
    assert.equal(entered.did, true, entered.detail);
    assert.equal(entered.way, "own");
    assert.equal(typeof entered.left, "boolean");
    assert.equal(typeof entered.entered, "boolean");

    // Missing program must be failed with its name in detail.
    const missing = await h.call({ mode: "open", program: "sw20-no-such-program-xyz", target: null, waitMs: 1000, args: [] });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, "failed");
    assert.match(missing.detail, /sw20-no-such-program-xyz/);

    // Open passes args before target. A WinForms window of our own, never the user's Notepad.
    const argFile = put(join(root, "sw20-args-test.txt"), "hello args\n");
    const argOut = join(outDir, "args-seen.txt");
    const argForm = put(join(root, "args-form.ps1"), `
param([string]$Path = '', [string]$Out = '')
Add-Type -AssemblyName System.Windows.Forms
if ($Path) { Set-Content -LiteralPath $Out -Value ((Get-Content -LiteralPath $Path -Raw).Trim()) -Encoding UTF8 }
$form = New-Object System.Windows.Forms.Form
$form.Text = 'SW20 Args Form'
[System.Windows.Forms.Application]::Run($form)
`);
    const powershell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    const opened = await h.call({
      mode: "open", program: powershell, target: null, waitMs: 8000,
      args: ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", argForm, argFile, argOut],
    }, 20000);
    assert.equal(opened.ok, true, opened.detail);
    assert.ok(opened.window, "opened window token");
    for (let i = 0; i < 20 && !existsSync(argOut); i++) await sleep(150);
    assert.equal(readFileSync(argOut, "utf8").trim(), "hello args", "open passed the file arg to the WinForms script");
    const opid = opened.window.split(":")[2];
    try { spawnSync("powershell.exe", ["-NoProfile", "-Command", `Stop-Process -Id ${opid} -Force -ErrorAction SilentlyContinue`], { timeout: 5000 }); } catch {}
  });

  test("SW20-01 windows live: ten replacements in a covered window (own and direct) and a tick box on and off", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "sw20-win-rep-"));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const outDir = join(root, "out");
    mkdirSync(outDir, { recursive: true });
    const formFile = put(join(root, "form.ps1"), formScript);
    const guardFile = put(join(root, "guard.ps1"), guardScript);
    const winFile = put(join(root, "win.ps1"), wincmdScript);
    const wincmd = (...args) => spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", winFile, ...args], { encoding: "utf8", timeout: 15000 }).stdout.trim().split(/\r?\n/).at(-1);
    const form = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", formFile], { env: { ...process.env, SW20_OUT: outDir }, stdio: "ignore" });
    const guard = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", guardFile], { stdio: "ignore" });
    t.after(() => { try { form.kill(); } catch {} try { guard.kill(); } catch {} });
    const h = startHelper();
    t.after(() => h.close());
    let win = null;
    for (let i = 0; i < 60 && !win; i++) {
      const ws = await h.call({ mode: "windows" });
      win = (ws.windows ?? []).find((w) => (w.title ?? "") === "SW20 Test Form");
      if (!win) await sleep(250);
    }
    assert.ok(win, "test form window listed");
    coverForm(wincmd, win);
    const look = await h.call({ mode: "look", window: win.window, most: 50, hidden: false, picture: null });
    assert.equal(look.ok, true);
    const controls = look.controls ?? [];
    const field = controls.find((c) => c.role === "field" && c.name === "Ask anything");
    const box = controls.find((c) => c.role === "check" && c.name === "I was here");
    assert.ok(field, "field found");
    assert.ok(box, "check box found");
    assert.equal(box.value, "off");
    for (const way of ["own", "direct"]) {
      for (let i = 1; i <= 10; i++) {
        const text = `replace ${way} ${i}`;
        const r = await h.call({
          mode: "step", window: win.window, do: "type",
          control: { id: field.id, role: field.role, name: field.name, place: field.place },
          text, clear: true, enter: false, ways: way === "direct" ? ["direct", "front"] : [way], quietMs: 1, waitQuietMs: 8000,
          from: null, pointer: null, stop: null, timeoutMs: 15000,
        }, 25000);
        assert.equal(r.ok, true, `${way} ${i}: ${r.reason} ${r.detail}`);
        assert.equal(r.way, way);
        assert.equal(r.did, true, `${way} ${i}: ${r.detail}`);
        assert.equal(r.value, text, `${way} ${i} exact`);
      }
    }
    const wakePointer = pointerFor({ label: "Wake", waking: true });
    const blocked = await h.call({ mode: "step", window: win.window, do: "click",
      control: { id: box.id, role: box.role, name: box.name, place: box.place },
      ways: ["direct"], times: 1, quietMs: 1, waitQuietMs: 8000, pointer: pointerFor({ label: "Test" }) }, 25000);
    assert.equal(blocked.ok, false);
    assert.match(blocked.detail, /Pointer not visible/);
    const click = await h.call({ mode: "step", window: win.window, do: "click",
      control: { id: box.id, role: box.role, name: box.name, place: box.place },
      ways: ["direct"], times: 1, quietMs: 1, waitQuietMs: 8000, from: null, pointer: wakePointer, stop: null, timeoutMs: 15000 }, 25000);
    assert.equal(click.ok, true, `${click.reason} ${click.detail}`);
    assert.equal(click.flew, false);
    assert.equal(click.did, true, click.detail);
    assert.equal(click.value, "on");
    const afterOn = await h.call({ mode: "look", window: win.window, most: 50, hidden: false, picture: null });
    assert.equal((afterOn.controls ?? []).find((c) => c.role === "check" && c.name === "I was here")?.value, "on");
    const off = await h.call({ mode: "step", window: win.window, do: "click",
      control: { id: box.id, role: box.role, name: box.name, place: box.place },
      ways: ["direct"], times: 1, quietMs: 1, waitQuietMs: 8000, from: null, pointer: wakePointer, stop: null, timeoutMs: 15000 }, 25000);
    assert.equal(off.ok, true, `${off.reason} ${off.detail}`);
    assert.equal(off.did, true, off.detail);
    assert.equal(off.value, "off");
    const afterOff = await h.call({ mode: "look", window: win.window, most: 50, hidden: false, picture: null });
    assert.equal((afterOff.controls ?? []).find((c) => c.role === "check" && c.name === "I was here")?.value, "off");
  });

  test("SW20-01 windows live: two helpers fly at once and both answer; helper exits on stdin close", async () => {
    const root = mkdtempSync(join(tmpdir(), "sw20-win-fly-"));
    const outDir = join(root, "out");
    mkdirSync(outDir, { recursive: true });
    const formFile = put(join(root, "form.ps1"), formScript);
    const forms = [0, 1].map(() => spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", formFile], { env: { ...process.env, SW20_OUT: outDir }, stdio: "ignore" }));
    const a = startHelper();
    const b = startHelper();
    const all = [...forms, a, b];
    const cleanup = () => { for (const p of all) { try { p.kill(); } catch {} } try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {} };
    try {
      let wins = [];
      for (let i = 0; i < 60 && wins.length < 2; i++) {
        const ws = await a.call({ mode: "windows" });
        wins = (ws.windows ?? []).filter((w) => (w.title ?? "") === "SW20 Test Form");
        if (wins.length < 2) await sleep(250);
      }
      assert.ok(wins.length >= 2, "two test windows listed");
      const pointer = {
        fill: "#14B8A6", edge: "#FFFFFF", edgeWidth: 2,
        arrow: { points: [[0, 0], [2, 26], [9, 19], [14, 31], [19, 29], [14, 18], [23, 17]], tip: [0, 0] },
        path: [[0, 0, 0], [0.5, 12, 20], [1, 0, 0]],
        tail: { dots: 3 }, label: "OpenCode → Test", msMin: 120, msMax: 400, msPerPx: 0.3,
      };
      const w0 = wins[0], w1 = wins[1];
      const l0 = await a.call({ mode: "look", window: w0.window, most: 20, hidden: false, picture: null });
      const l1 = await b.call({ mode: "look", window: w1.window, most: 20, hidden: false, picture: null });
      const c0 = (l0.controls ?? []).find((c) => c.role === "field");
      const c1 = (l1.controls ?? []).find((c) => c.role === "field");
      assert.ok(c0 && c1, "both windows have a field");
      const [fly0, fly1] = await Promise.all([
        a.call({ mode: "step", window: w0.window, do: "fly", control: { id: c0.id, role: c0.role, name: c0.name, place: c0.place }, ways: [], quietMs: 1, waitQuietMs: 0, from: [80, 80], pointer, stop: null, timeoutMs: 10000 }),
        b.call({ mode: "step", window: w1.window, do: "fly", control: { id: c1.id, role: c1.role, name: c1.name, place: c1.place }, ways: [], quietMs: 1, waitQuietMs: 0, from: [80, 80], pointer, stop: null, timeoutMs: 10000 }),
      ]);
      assert.equal(fly0.ok, true, fly0.detail);
      assert.equal(fly1.ok, true, fly1.detail);
      assert.equal(Array.isArray(fly0.at), true);
      assert.equal(Array.isArray(fly1.at), true);
      assert.equal(typeof fly0.flew, "boolean");
      assert.equal(typeof fly1.flew, "boolean");
      a.close();
      b.close();
      await sleep(300);
      assert.equal(a.child.exitCode !== null || a.child.killed, true, "helper ended after stdin closed");
    } finally {
      cleanup();
    }
  });

  test("SW20-01 windows live: tick and radio pressed once, hint typed once, scroll, hung window", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "sw20-win-fix-"));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const outDir = join(root, "out");
    mkdirSync(outDir, { recursive: true });
    const formFile = put(join(root, "form.ps1"), formScript);
    const hangFile = put(join(root, "hang.ps1"), `
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = 'SW20 Hang Form'
$btn = New-Object System.Windows.Forms.Button
$btn.Text = 'Hang'; $btn.AccessibleName = 'Hang'
$form.Controls.Add($btn)
$form.Add_Shown({ [System.Threading.Thread]::Sleep(20000) })
[System.Windows.Forms.Application]::Run($form)
`);
    const form = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", formFile], { env: { ...process.env, SW20_OUT: outDir }, stdio: "ignore" });
    t.after(() => { try { form.kill(); } catch {} });
    const h = startHelper();
    t.after(() => h.close());
    const findWin = async (title) => {
      for (let i = 0; i < 60; i++) {
        const ws = await h.call({ mode: "windows" });
        const win = (ws.windows ?? []).find((w) => (w.title ?? "") === title);
        if (win) return win;
        await sleep(250);
      }
      return null;
    };
    const win = await findWin("SW20 Test Form");
    assert.ok(win, "test form window listed");
    const look = await h.call({ mode: "look", window: win.window, most: 80, hidden: false, picture: null });
    const controls = look.controls ?? [];
    const box = controls.find((c) => c.role === "check" && c.name === "I was here");
    const radio = controls.find((c) => c.role === "radio" && c.name === "Choice two");
    const hint = controls.find((c) => c.role === "field" && c.name === "Hint field");
    assert.ok(box, "check box found");
    assert.ok(radio, "radio found");
    assert.ok(hint, "hint field found");
    assert.equal(hint.hint, "type here", `WinForms hint: ${JSON.stringify(hint)}`);

    const events = () => {
      try { return readFileSync(join(outDir, "form-events.txt"), "utf8"); } catch { return ""; }
    };
    const countCheck = () => (events().match(/check:/g) ?? []).length;
    const clickBox = async (ways) => h.call({
      mode: "step", window: win.window, do: "click",
      control: { id: box.id, role: box.role, name: box.name, place: box.place },
      ways, times: 1, quietMs: 1, waitQuietMs: 8000, seeMs: 2500, from: null, pointer: null, stop: null, timeoutMs: 15000,
    }, 25000);
    const lookNow = async () => h.call({ mode: "look", window: win.window, most: 80, hidden: false, picture: null });
    const ensureOff = async () => {
      const now = ((await lookNow()).controls ?? []).find((c) => c.role === "check" && c.name === "I was here");
      if (now?.value === "on") {
        const off = await clickBox(["own", "direct"]);
        assert.equal(off.ok, true, `reset tick: ${off.reason} ${off.detail}`);
        assert.equal(off.value, "off");
      }
    };

    for (const ways of [["own", "direct"], ["direct", "own"]]) {
      await ensureOff();
      let before = countCheck();
      for (const want of ["on", "off", "on"]) {
        const r = await clickBox(ways);
        assert.equal(r.ok, true, `${ways} ${want}: ${r.reason} ${r.detail}`);
        assert.equal(r.did, true, `${ways} ${want}: ${r.detail}`);
        assert.equal(r.value, want);
        await sleep(200);
        assert.equal(countCheck(), before + 1, `exactly one check event for ${ways} ${want}`);
        before += 1;
      }
    }

    const radioOn = await h.call({
      mode: "step", window: win.window, do: "click",
      control: { id: radio.id, role: radio.role, name: radio.name, place: radio.place },
      ways: ["own", "direct"], times: 1, quietMs: 1, waitQuietMs: 8000, from: null, pointer: null, stop: null, timeoutMs: 15000,
    }, 25000);
    assert.equal(radioOn.did, true, radioOn.detail);
    assert.equal(radioOn.value, "on");
    const radioAgain = await h.call({
      mode: "step", window: win.window, do: "click",
      control: { id: radio.id, role: radio.role, name: radio.name, place: radio.place },
      ways: ["own", "direct"], times: 1, quietMs: 1, waitQuietMs: 8000, from: null, pointer: null, stop: null, timeoutMs: 15000,
    }, 25000);
    assert.equal(radioAgain.ok, true, radioAgain.detail);
    assert.equal(radioAgain.did, true);
    assert.equal(radioAgain.value, "on");

    const hintHeld = () => {
      const lines = events().trim().split(/\r?\n/).filter((l) => l.startsWith("hint:"));
      return lines.length ? lines.at(-1).slice(5) : "";
    };
    for (const ways of [["own"], ["direct"], ["front"], ["own", "direct", "front"]]) {
      const cleared = await h.call({
        mode: "step", window: win.window, do: "type",
        control: { id: hint.id, role: hint.role, name: hint.name, place: hint.place },
        text: "", clear: true, enter: false, ways, quietMs: 1, waitQuietMs: 8000, from: null, pointer: null, stop: null, timeoutMs: 15000,
      }, 25000);
      assert.equal(cleared.did, true, `${ways} clear: ${JSON.stringify(cleared)}`);
      const typed = await h.call({
        mode: "step", window: win.window, do: "type",
        control: { id: hint.id, role: hint.role, name: hint.name, place: hint.place },
        text: "type here", clear: false, enter: false, ways,
        quietMs: 1, waitQuietMs: 8000, seeMs: 2500, from: null, pointer: null, stop: null, timeoutMs: 15000,
      }, 25000);
      assert.equal(typed.ok, true, `${ways}: ${typed.reason} ${typed.detail}`);
      assert.equal(typed.did, true, `${ways} hint did: ${JSON.stringify(typed)}`);
      assert.equal(typed.value, "", `${ways} shown value empty`);
      await sleep(250);
      assert.equal(hintHeld(), "type here", `${ways} window holds hint once`);
      const more = await h.call({
        mode: "step", window: win.window, do: "type",
        control: { id: hint.id, role: hint.role, name: hint.name, place: hint.place },
        text: "type here too", clear: true, enter: false, ways,
        quietMs: 1, waitQuietMs: 8000, seeMs: 2500, from: null, pointer: null, stop: null, timeoutMs: 15000,
      }, 25000);
      assert.equal(more.did, true, `${ways} more: ${JSON.stringify(more)}`);
      assert.equal(more.value, "type here too");
      await sleep(250);
      assert.equal(hintHeld(), "type here too", `${ways} longer text once`);
    }

    const bareHint = "Ask anything. Use @ to add context and / for skills and commands.";
    const bareHeld = () => {
      const lines = events().trim().split(/\r?\n/).filter((l) => l.startsWith("bare:"));
      return lines.length ? lines.at(-1).slice(5) : "";
    };
    for (const ways of [["own"], ["direct"], ["front"]]) {
      const lookBare = await lookNow();
      const bare = (lookBare.controls ?? []).find((c) => c.role === "field" && c.name === "Bare field");
      assert.ok(bare, `bare field found for ${ways}`);
      assert.equal(bare.hint, "", `bare field has no hint of its own: ${JSON.stringify(bare)}`);
      const typedBare = await h.call({
        mode: "step", window: win.window, do: "type",
        control: { id: bare.id, role: bare.role, name: bare.name, hint: bareHint, place: bare.place },
        text: "hello from skywake", clear: true, enter: false, ways,
        quietMs: 1, waitQuietMs: 8000, seeMs: 2500, from: null, pointer: null, stop: null, timeoutMs: 15000,
      }, 25000);
      assert.equal(typedBare.ok, true, `${ways} bare: ${typedBare.reason} ${typedBare.detail}`);
      assert.equal(typedBare.did, true, `${ways} bare did: ${JSON.stringify(typedBare)}`);
      assert.equal(typedBare.value, "hello from skywake");
      await sleep(250);
      assert.equal(bareHeld(), "hello from skywake", `${ways} bare holds only the new text`);
    }

    const scrolled = await h.call({
      mode: "step", window: win.window, do: "scroll", amount: 3,
      ways: ["own"], quietMs: 1, waitQuietMs: 0, seeMs: 2500, from: null, pointer: null, stop: null, timeoutMs: 10000,
    }, 20000);
    assert.equal(scrolled.ok, true, `${scrolled.reason} ${scrolled.detail}`);
    assert.equal(scrolled.did, true, `scroll without a control moved: ${JSON.stringify(scrolled)}`);

    const hang = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", hangFile], { stdio: "ignore" });
    t.after(() => { try { hang.kill(); } catch {} });
    const hungWin = await findWin("SW20 Hang Form");
    assert.ok(hungWin, "hang window listed");
    await sleep(6000);
    const t0 = Date.now();
    const hungLook = await h.call({ mode: "look", window: hungWin.window, most: 20, hidden: false, picture: null }, 8000);
    assert.ok(Date.now() - t0 < 3000, `hung look took ${Date.now() - t0} ms`);
    assert.equal(hungLook.ok, false);
    assert.equal(hungLook.reason, "failed");
    assert.equal(hungLook.detail, "This program doesn't respond. Close it and open it again.");
    const t1 = Date.now();
    const hungStep = await h.call({
      mode: "step", window: hungWin.window, do: "click",
      control: { id: "x", role: "button", name: "Hang", place: [0, 0, 10, 10] },
      ways: ["own"], quietMs: 1, waitQuietMs: 0, from: null, pointer: null, stop: null, timeoutMs: 10000,
    }, 8000);
    assert.ok(Date.now() - t1 < 3000, `hung step took ${Date.now() - t1} ms`);
    assert.equal(hungStep.detail, "This program doesn't respond. Close it and open it again.");
  });

  test("SW20-01 windows live: a window that ignores UI Automation is named, and the next look still works", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "sw20-win-uia-"));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const deafFile = put(join(root, "deaf.ps1"), `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -ReferencedAssemblies System.Windows.Forms @"
using System;
using System.Threading;
using System.Windows.Forms;
public class SW20DeafForm : Form {
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x003D) Thread.Sleep(15000);
    base.WndProc(ref m);
  }
}
"@
$form = New-Object SW20DeafForm
$form.Text = 'SW20 Deaf Form'
[System.Windows.Forms.Application]::Run($form)
`);
    const liveFile = put(join(root, "live.ps1"), `
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = 'SW20 Live Form'
$tb = New-Object System.Windows.Forms.TextBox
$tb.AccessibleName = 'Still here'
$form.Controls.Add($tb)
[System.Windows.Forms.Application]::Run($form)
`);
    const deaf = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", deafFile], { stdio: "ignore" });
    const live = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", liveFile], { stdio: "ignore" });
    t.after(() => { try { deaf.kill(); } catch {} try { live.kill(); } catch {} });
    const h = startHelper();
    t.after(() => h.close());
    const findWin = async (title) => {
      for (let i = 0; i < 60; i++) {
        const ws = await h.call({ mode: "windows" });
        const win = (ws.windows ?? []).find((w) => (w.title ?? "") === title);
        if (win) return win;
        await sleep(250);
      }
      return null;
    };
    const deafWin = await findWin("SW20 Deaf Form");
    const liveWin = await findWin("SW20 Live Form");
    assert.ok(deafWin, "deaf window listed");
    assert.ok(liveWin, "live window listed");
    const t0 = Date.now();
    const deafLook = await h.call({ mode: "look", window: deafWin.window, most: 20, hidden: false, picture: null }, 8000);
    assert.ok(Date.now() - t0 < 6000, `deaf look took ${Date.now() - t0} ms`);
    assert.equal(deafLook.ok, false);
    assert.equal(deafLook.reason, "failed");
    assert.equal(deafLook.detail, "This program doesn't respond. Close it and open it again.");
    const liveLook = await h.call({ mode: "look", window: liveWin.window, most: 20, hidden: false, picture: null }, 8000);
    assert.equal(liveLook.ok, true, liveLook.detail);
    assert.ok((liveLook.controls ?? []).some((c) => c.name === "Still here"), "next look still works");
  });

  test("SW20-01 windows live: a slow snap is failed as too long, not as a hung program", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "sw20-win-slow-"));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const slowFile = put(join(root, "slow.ps1"), `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
${placeOnScreenPs}
$form = New-Object System.Windows.Forms.Form
$form.Text = 'SW20 Slow Form'
$form.Width = 600; $form.Height = 400
Place-OnScreen $form 80 80
$panel = New-Object System.Windows.Forms.Panel
$panel.Dock = 'Fill'
$form.Controls.Add($panel)
for ($i = 0; $i -lt 2000; $i++) {
  $l = New-Object System.Windows.Forms.Label
  $l.Text = 'Row ' + $i
  $l.AutoSize = $true
  $l.Location = New-Object System.Drawing.Point(10 + (($i % 4) * 140), 10 + (($i % 30) * 12))
  $panel.Controls.Add($l)
}
[System.Windows.Forms.Application]::Run($form)
`);
    const slow = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", slowFile], { stdio: "ignore" });
    t.after(() => { try { slow.kill(); } catch {} });
    const h = startHelper();
    t.after(() => h.close());
    let slowWin = null;
    for (let i = 0; i < 120 && !slowWin; i++) {
      const ws = await h.call({ mode: "windows" });
      slowWin = (ws.windows ?? []).find((w) => (w.title ?? "") === "SW20 Slow Form");
      if (!slowWin) await sleep(250);
    }
    assert.ok(slowWin, "slow window listed");
    await sleep(500);
    const t0 = Date.now();
    const slowLook = await h.call({
      mode: "look", window: slowWin.window, most: 20, hidden: false, picture: null, timeoutMs: 2500,
    }, 8000);
    const elapsed = Date.now() - t0;
    assert.equal(slowLook.ok, false, `slow look should fail: ${JSON.stringify(slowLook).slice(0, 300)}`);
    assert.equal(slowLook.reason, "failed");
    assert.equal(slowLook.detail, "Reading this window took too long.");
    assert.ok(elapsed < 5000, `slow look answered in ${elapsed} ms`);
  });

  test("SW20-01 windows live: Edge tick pressed once and placeholder typed once", async (t) => {
    const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    assert.equal(existsSync(edge), true, "Edge is installed");
    const root = mkdtempSync(join(tmpdir(), "sw20-win-edge-"));
    t.after(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }); } catch {} });
    const page = readFileSync(new URL("./skywake-form.html", import.meta.url), "utf8")
      .replace("<title>SkyWake test form</title>", "<title>SW20 Web Form</title>")
      .replace('<input id="who" autocomplete="off">', '<input id="who" autocomplete="off" placeholder="type here">')
      .replace("</body>", `<script>
  const tick = document.getElementById("tick");
  const who = document.getElementById("who");
  let n = 0;
  tick.addEventListener("change", () => { n += 1; document.title = "SW20 Web Form " + n + " " + (tick.checked ? "on" : "off"); });
  who.addEventListener("input", () => { document.title = "SW20 Web Form hold " + who.value; });
</script>
</body>`);
    const html = put(join(root, "form.html"), page);
    const profile = join(root, "edge-profile");
    mkdirSync(profile, { recursive: true });
    const browser = spawn(edge, [
      "--app=" + pathToFileURL(html).href, "--user-data-dir=" + profile,
      "--no-first-run", "--no-default-browser-check", "--disable-sync",
      "--disable-extensions", "--disable-background-networking",
      "--disable-component-update", "--disable-default-apps",
      "--disable-features=Translate,msEdgeSync,msEdgeWelcomePage",
    ], { stdio: "ignore" });
    t.after(() => {
      try { spawnSync("taskkill.exe", ["/PID", String(browser.pid), "/T", "/F"], { timeout: 8000 }); } catch {}
      const tag = root.split(/[/\\]/).at(-1);
      try {
        spawnSync("powershell.exe", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${tag}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], { timeout: 10000 });
      } catch {}
      spawnSync("powershell.exe", ["-NoProfile", "-Command", "Start-Sleep -Milliseconds 1500"], { timeout: 4000 });
    });
    const h = startHelper();
    t.after(() => h.close());
    let win = null;
    for (let i = 0; i < 80 && !win; i++) {
      const ws = await h.call({ mode: "windows" });
      win = (ws.windows ?? []).find((w) => (w.title ?? "").startsWith("SW20 Web Form"));
      if (!win) await sleep(250);
    }
    assert.ok(win, "Edge test window listed");
    await sleep(2500);
    const look = async () => h.call({ mode: "look", window: win.window, most: 80, hidden: false, picture: null });
    let box = null, field = null, lastControls = [];
    const parked = (c) => (c?.place?.[0] ?? 0) > 10000 || (c?.place?.[1] ?? 0) > 10000;
    for (let i = 0; i < 80 && (!box || !field); i++) {
      const seen = await look();
      lastControls = seen.controls ?? [];
      box = lastControls.find((c) => c.role === "check" && /I was here/i.test(c.name ?? "") && !parked(c));
      field = lastControls.find((c) => c.role === "field" && (c.hint === "type here" || c.key === "who" || /name of the ide/i.test(c.name ?? "")) && !parked(c));
      if (!box || !field) await sleep(300);
    }
    assert.ok(box, `web check box found: ${lastControls.map((c) => c.role + ":" + c.name).join(", ")}`);
    assert.ok(field, `web hint field found: ${JSON.stringify(field)}`);
    assert.equal(field.hint, "type here", `web placeholder hint: ${JSON.stringify(field)}`);
    const titleNow = async () => {
      const ws = await h.call({ mode: "windows" });
      return ((ws.windows ?? []).find((w) => w.window === win.window) ?? {}).title ?? "";
    };
    const clickBox = async (ways) => h.call({
      mode: "step", window: win.window, do: "click",
      control: { id: box.id, role: box.role, name: box.name, place: box.place },
      ways, times: 1, quietMs: 1, waitQuietMs: 8000, seeMs: 2500, from: null, pointer: null, stop: null, timeoutMs: 15000,
    }, 25000);
    const ensureOff = async () => {
      let now = ((await look()).controls ?? []).find((c) => c.role === "check" && /I was here/i.test(c.name ?? ""));
      for (let k = 0; k < 8 && (!now || parked(now)); k++) {
        await sleep(80);
        now = ((await look()).controls ?? []).find((c) => c.role === "check" && /I was here/i.test(c.name ?? ""));
      }
      if (now && !parked(now)) box = now;
      if (box?.value === "on") {
        const off = await clickBox(["own", "direct"]);
        assert.equal(off.ok, true, `reset web tick: ${off.reason} ${off.detail}`);
      }
    };
    for (const ways of [["own", "direct"], ["direct", "own"]]) {
      await ensureOff();
      const startTitle = await titleNow();
      const startN = Number((startTitle.match(/SW20 Web Form (\d+)/) ?? [])[1] ?? 0);
      let seen = startN;
      for (const want of ["on", "off", "on"]) {
        let fresh = ((await look()).controls ?? []).find((c) => c.role === "check" && /I was here/i.test(c.name ?? ""));
        for (let k = 0; k < 8 && (!fresh || parked(fresh)); k++) {
          await sleep(80);
          fresh = ((await look()).controls ?? []).find((c) => c.role === "check" && /I was here/i.test(c.name ?? ""));
        }
        if (fresh && !parked(fresh)) box = fresh;
        const r = await clickBox(ways);
        assert.equal(r.ok, true, `web ${ways} ${want}: ${r.reason} ${r.detail}`);
        assert.equal(r.did, true, `web ${ways} ${want}: ${r.detail}`);
        assert.equal(r.value, want);
        await sleep(400);
        let after = ((await look()).controls ?? []).find((c) => c.role === "check" && /I was here/i.test(c.name ?? ""));
        for (let k = 0; k < 8 && (!after || parked(after)); k++) {
          await sleep(80);
          after = ((await look()).controls ?? []).find((c) => c.role === "check" && /I was here/i.test(c.name ?? ""));
        }
        assert.equal(after?.value, want, `web look ${ways} ${want}`);
        const title = await titleNow();
        const n = Number((title.match(/SW20 Web Form (\d+)/) ?? [])[1] ?? seen);
        assert.equal(n, seen + 1, `exactly one web check event for ${ways} ${want}: ${title}`);
        seen = n;
      }
    }
    const typeField = async (ways, text, clear) => h.call({
      mode: "step", window: win.window, do: "type",
      control: { id: field.id, role: field.role, name: field.name, place: field.place },
      text, clear, enter: false, ways, quietMs: 1, waitQuietMs: 8000, seeMs: 6000,
      from: null, pointer: null, stop: null, timeoutMs: 30000,
    }, 40000);
    for (const ways of [["own"], ["direct"], ["front"], ["own", "direct", "front"]]) {
      const fresh = ((await look()).controls ?? []).find((c) => c.id === field.id) ?? field;
      field = fresh;
      const cleared = await typeField(ways, "", true);
      assert.equal(cleared.did, true, `web ${ways} clear: ${JSON.stringify(cleared)}`);
      const typed = await typeField(ways, "type here", false);
      assert.equal(typed.ok, true, `web ${ways}: ${typed.reason} ${typed.detail}`);
      assert.equal(typed.did, true, `web ${ways} hint did: ${JSON.stringify(typed)}`);
      assert.equal(typed.value, "", `web ${ways} shown value empty`);
      await sleep(300);
      assert.match(await titleNow(), /hold type here$/, `web ${ways} holds hint once`);
      const more = await typeField(ways, "type here too", true);
      assert.equal(more.did, true, `web ${ways} more: ${JSON.stringify(more)}`);
      assert.equal(more.value, "type here too");
      await sleep(300);
      assert.match(await titleNow(), /hold type here too$/, `web ${ways} longer text once`);
    }
  });

  test("SW20-01 windows live: a field holding text is read as that text, and a draft typed into with clear:false keeps the draft", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "sw20-win-fields-"));
    t.after(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }); } catch {} });
    const formFile = put(join(root, "fields.ps1"), `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
${placeOnScreenPs}
$form = New-Object System.Windows.Forms.Form
$form.Text = 'SW20 Fields Form'
$form.Width = 480; $form.Height = 160
Place-OnScreen $form 620 140
$tb = New-Object System.Windows.Forms.TextBox
$tb.Name = 'draft'; $tb.AccessibleName = 'Draft field'
$tb.Text = 'half written text'
$tb.Width = 400; $tb.Location = New-Object System.Drawing.Point(20, 30)
$form.Controls.Add($tb)
[System.Windows.Forms.Application]::Run($form)
`);
    const form = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", formFile], { stdio: "ignore" });
    t.after(() => { try { form.kill(); } catch {} });
    const h = startHelper();
    t.after(() => h.close());
    const findWin = async (title) => {
      for (let i = 0; i < 80; i++) {
        const ws = await h.call({ mode: "windows" });
        const win = (ws.windows ?? []).find((w) => (w.title ?? "") === title || (title.endsWith("*") && (w.title ?? "").startsWith(title.slice(0, -1))));
        if (win) return win;
        await sleep(250);
      }
      return null;
    };
    const look = async (win, hidden = false) => h.call({ mode: "look", window: win.window, most: 60, hidden, picture: null });
    const typeStep = async (win, field, text, clear) => h.call({
      mode: "step", window: win.window, do: "type",
      control: { id: field.id, role: field.role, name: field.name, hint: field.hint, place: field.place },
      text, clear, enter: false, ways: ["direct"], quietMs: 1, waitQuietMs: 8000, seeMs: 2500,
      from: null, pointer: null, stop: null, timeoutMs: 15000,
    }, 25000);

    // 1. WinForms: a field that holds text reads exactly that text, never "".
    const formWin = await findWin("SW20 Fields Form");
    assert.ok(formWin, "WinForms fields window listed");
    let seen = await look(formWin);
    let draft = (seen.controls ?? []).find((c) => c.role === "field" && c.name === "Draft field") ?? null;
    assert.ok(draft, `WinForms field listed: ${(seen.controls ?? []).map((c) => c.role + ":" + c.name).join(", ")}`);
    assert.equal(draft.value, "half written text", "WinForms: the look gives the text the field holds");
    const typedForm = await typeStep(formWin, draft, " more", false);
    assert.equal(typedForm.ok, true, `WinForms draft type: ${typedForm.reason} ${typedForm.detail}`);
    assert.equal(typedForm.did, true, `WinForms draft type did: ${JSON.stringify(typedForm)}`);
    assert.equal(typedForm.value, "half written text more", "clear:false keeps the draft and adds the new words");
    seen = await look(formWin);
    draft = (seen.controls ?? []).find((c) => c.role === "field" && c.name === "Draft field") ?? null;
    assert.equal(draft?.value, "half written text more", "the look after typing gives the draft with the new words");

    // 2. Edge (web page): the same, with a field that holds a draft and a placeholder hint.
    const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    assert.equal(existsSync(edge), true, "Edge is installed");
    const html = put(join(root, "fields.html"), `<!doctype html>
<html><head><meta charset="utf-8"><title>SW20 Fields Web</title></head>
<body>
<input id="draft" autocomplete="off" value="half written web text" placeholder="type here" aria-label="Web draft">
<script>
  const d = document.getElementById("draft");
  d.addEventListener("input", () => { document.title = "SW20 Fields Web hold " + d.value; });
</script>
</body></html>`);
    const profile = join(root, "edge-profile");
    mkdirSync(profile, { recursive: true });
    const browser = spawn(edge, [
      "--app=" + pathToFileURL(html).href, "--user-data-dir=" + profile,
      "--no-first-run", "--no-default-browser-check", "--disable-sync",
      "--disable-extensions", "--disable-background-networking",
      "--disable-component-update", "--disable-default-apps",
      "--disable-features=Translate,msEdgeSync,msEdgeWelcomePage",
    ], { stdio: "ignore" });
    t.after(() => {
      try { spawnSync("taskkill.exe", ["/PID", String(browser.pid), "/T", "/F"], { timeout: 8000 }); } catch {}
      const tag = root.split(/[/\\]/).at(-1);
      try {
        spawnSync("powershell.exe", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${tag}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], { timeout: 15000 });
      } catch {}
      spawnSync("powershell.exe", ["-NoProfile", "-Command", "Start-Sleep -Milliseconds 1200"], { timeout: 4000 });
    });
    const webWin = await findWin("SW20 Fields Web*");
    assert.ok(webWin, "Edge fields window listed");
    await sleep(2500);
    let webField = null, webSeen = null;
    for (let i = 0; i < 60 && !webField; i++) {
      webSeen = await look(webWin);
      webField = (webSeen.controls ?? []).find((c) => c.role === "field" && (c.name === "Web draft" || c.key === "draft" || c.hint === "type here")) ?? null;
      if (!webField) await sleep(300);
    }
    assert.ok(webField, `web field listed: ${(webSeen?.controls ?? []).map((c) => c.role + ":" + c.name).join(", ")}`);
    assert.equal(webField.value, "half written web text", "web: the look gives the text the field holds, not the placeholder");
    const webTyped = await typeStep(webWin, webField, " more", false);
    assert.equal(webTyped.ok, true, `web draft type: ${webTyped.reason} ${webTyped.detail}`);
    assert.equal(webTyped.did, true, `web draft type did: ${JSON.stringify(webTyped)}`);
    assert.equal(webTyped.value, "half written web text more", "web: clear:false keeps the draft and adds the new words");
    await sleep(300);
    const title = ((await h.call({ mode: "windows" })).windows ?? []).find((w) => w.window === webWin.window)?.title ?? "";
    assert.match(title, /hold half written web text more$/, `web: the page holds the draft with the new words (${title})`);
    webSeen = await look(webWin);
    webField = (webSeen.controls ?? []).find((c) => c.role === "field" && (c.name === "Web draft" || c.key === "draft" || c.hint === "type here")) ?? null;
    assert.equal(webField?.value, "half written web text more", "web: the look after typing gives the draft with the new words");
  });

  test("SW20-01 windows live: a covered WorkBuddy look draws its page first, reads the fresh box by MSAA and puts the window back", { skip: noWorkBuddy }, async (t) => {
    const hangLog = join(homedir(), ".workbuddy-ai", "logs", "Diagnostics", "main-hang.log");
    const beforeLog = existsSync(hangLog) ? readFileSync(hangLog, "utf8") : "";
    const root = mkdtempSync(join(tmpdir(), "sw20-win-wbcov-"));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const coverFile = put(join(root, "cover.ps1"), `
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = 'SW20 Cover Form 2'
$form.WindowState = 'Maximized'
$form.ShowInTaskbar = $false
[System.Windows.Forms.Application]::Run($form)
`);
    const cover = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", coverFile], { stdio: "ignore" });
    t.after(() => { try { cover.kill(); } catch {} });
    const h = startHelper();
    t.after(() => h.close());
    const findWin = async (pred) => {
      for (let i = 0; i < 60; i++) {
        const ws = await h.call({ mode: "windows" });
        const win = (ws.windows ?? []).find(pred);
        if (win) return win;
        await sleep(250);
      }
      return null;
    };
    const coverWin = await findWin((w) => (w.title ?? "") === "SW20 Cover Form 2");
    const wb = await findWin((w) => /workbuddy/i.test(w.program ?? "") && /WorkBuddy/i.test(w.title ?? "") && !w.minimised);
    assert.ok(coverWin, "cover window listed");
    assert.ok(wb, "WorkBuddy window listed");
    bringFront(coverWin.window);
    await sleep(800);
    await coverCheck(h, coverWin.window, wb.window);
    for (let i = 0; i < 5; i++) {
      const t0 = Date.now();
      const seen = await h.call({ mode: "look", window: wb.window, most: 120, hidden: true, picture: null }, 12000);
      const ms = Date.now() - t0;
      const controls = seen.controls ?? [];
      const chat = controls.find((c) => c.role === "field" && !c.secret);
      const send = controls.find((c) => c.role === "button" && /^send$/i.test(c.name ?? ""));
      const stop = controls.find((c) => c.role === "button" && /^stop$/i.test(c.name ?? ""));
      assert.equal(seen.ok, true, `covered WorkBuddy look ${i + 1}: ${seen.reason} ${seen.detail}`);
      assert.ok(ms < 5000, `covered WorkBuddy look ${i + 1} took ${ms} ms`);
      assert.ok(chat, `covered look ${i + 1} chat box: ${controls.map((c) => c.role + ":" + c.name).join(", ").slice(0, 300)}`);
      assert.equal(chat.hint, "Ask anything. Use @ to add context and / for skills and commands.");
      assert.equal(chat.value, "", "an empty box is its hint, not a draft");
      assert.ok(send && !stop, `covered look ${i + 1}: the page was drawn fresh, so Send stands there and not the old Stop (Send ${Boolean(send)}, Stop ${Boolean(stop)})`);
      assert.match(chat.id, /^msaa:/, "the row came from the MSAA tree");
      await coverCheck(h, coverWin.window, wb.window);
    }
    const afterLog = existsSync(hangLog) ? readFileSync(hangLog, "utf8") : "";
    assert.equal(afterLog, beforeLog, "main-hang.log got a new line");
  });

  test("SW20-01 windows live: WorkBuddy look uses the inner page and answers within 5 seconds", { skip: noWorkBuddy }, async (t) => {
    const hangLog = join(homedir(), ".workbuddy-ai", "logs", "Diagnostics", "main-hang.log");
    const beforeLog = existsSync(hangLog) ? readFileSync(hangLog, "utf8") : "";
    const root = mkdtempSync(join(tmpdir(), "sw20-win-wb-"));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const deafFile = put(join(root, "deaf.ps1"), `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -ReferencedAssemblies System.Windows.Forms @"
using System;
using System.Threading;
using System.Windows.Forms;
public class SW20UpdateStandin : Form {
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x003D) Thread.Sleep(40000);
    base.WndProc(ref m);
  }
}
"@
$form = New-Object SW20UpdateStandin
$form.Text = 'SW20 Update Standin'
[System.Windows.Forms.Application]::Run($form)
`);
    const coverFile = put(join(root, "cover.ps1"), `
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = 'SW20 Cover Form'
$form.WindowState = 'Maximized'
$form.ShowInTaskbar = $false
[System.Windows.Forms.Application]::Run($form)
`);
    const deaf = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", deafFile], { stdio: "ignore" });
    const cover = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", coverFile], { stdio: "ignore" });
    t.after(() => { try { deaf.kill(); } catch {} try { cover.kill(); } catch {} });
    const h = startHelper();
    t.after(() => h.close());
    const findWin = async (pred) => {
      for (let i = 0; i < 60; i++) {
        const ws = await h.call({ mode: "windows" });
        const win = (ws.windows ?? []).find(pred);
        if (win) return win;
        await sleep(250);
      }
      return null;
    };
    const standin = await findWin((w) => (w.title ?? "") === "SW20 Update Standin");
    const coverWin = await findWin((w) => (w.title ?? "") === "SW20 Cover Form");
    const wb = await findWin((w) => /workbuddy/i.test(w.program ?? "") && /WorkBuddy/i.test(w.title ?? "") && !w.minimised);
    assert.ok(standin, "stand-in window listed");
    assert.ok(coverWin, "cover window listed");
    assert.ok(wb, "WorkBuddy window listed");
    for (let i = 0; i < 5; i++) {
      let seen = null, chat = null, send = null, ms = 0;
      for (let wait = 0; wait < 20; wait++) {
        const t0 = Date.now();
        seen = await h.call({ mode: "look", window: wb.window, most: 120, hidden: false, picture: null }, 12000);
        ms = Date.now() - t0;
        const controls = seen.controls ?? [];
        chat = controls.find((c) => c.role === "field" && !c.secret);
        send = controls.find((c) => c.role === "button" && /^(send|stop)$/i.test(c.name ?? ""));
        if (seen.ok && chat && send) break;
        const stop = controls.find((c) => c.role === "button" && /^stop$/i.test(c.name ?? ""));
        if (!(seen.ok && chat && stop)) break;
        await sleep(200);
      }
      assert.ok(ms < 5000, `WorkBuddy look ${i + 1} took ${ms} ms`);
      assert.equal(seen.ok, true, `WorkBuddy look ${i + 1}: ${seen.reason} ${seen.detail}`);
      const controls = seen.controls ?? [];
      assert.ok(chat, `WorkBuddy look ${i + 1} chat box: ${controls.map((c) => c.role + ":" + c.name).join(", ")}`);
      assert.ok(send, `WorkBuddy look ${i + 1} Send or Stop: ${controls.map((c) => c.role + ":" + c.name).join(", ")}`);
    }
    const afterLog = existsSync(hangLog) ? readFileSync(hangLog, "utf8") : "";
    assert.equal(afterLog, beforeLog, "main-hang.log got a new line");
  });

  test("SW20-01 windows live: the picture of a covered web page is drawn first and fresh, or left out with a word", async (t) => {
    const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    assert.equal(existsSync(edge), true, "Edge is installed");
    const root = mkdtempSync(join(tmpdir(), "sw20-win-pic-"));
    t.after(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }); } catch {} });
    const html = put(join(root, "pic.html"), `<!doctype html>
<html><head><meta charset="utf-8"><title>SW20 Picture Page</title>
<style>body{font:20px system-ui,sans-serif;margin:0;padding:24px;color:#111;background:#fff} input{font:20px system-ui;width:520px;padding:6px}#shown{margin-top:40px;height:420px;font-size:38px;font-weight:700;color:#fff;background:#b3261e}#shown.new{background:#146c2e}</style></head>
<body><h1>Picture page</h1>
<label for="note">Note</label><input id="note" autocomplete="off">
<div id="shown">OLD PICTURE</div>
<script>
 const note = document.getElementById("note");
 note.addEventListener("input", () => { const s = document.getElementById("shown"); s.textContent = "SHOWN " + note.value; s.className = "new"; document.title = "SW20 Picture Page " + note.value; });
</script></body></html>`);
    const coverFile = put(join(root, "cover.ps1"), `
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = 'SW20 Picture Cover'
$form.WindowState = 'Maximized'
$form.ShowInTaskbar = $false
[System.Windows.Forms.Application]::Run($form)
`);
    const cover = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", coverFile], { stdio: "ignore" });
    t.after(() => { try { cover.kill(); } catch {} });
    const h = startHelper();
    t.after(() => h.close());
    const findWin = async (pred) => {
      for (let i = 0; i < 80; i++) {
        const ws = await h.call({ mode: "windows" });
        const win = (ws.windows ?? []).find(pred);
        if (win) return win;
        await sleep(250);
      }
      return null;
    };
    const coverWin = await findWin((w) => (w.title ?? "") === "SW20 Picture Cover");
    assert.ok(coverWin, "maximised cover window listed");
    bringFront(coverWin.window);
    await sleep(900);
    const ws0 = await h.call({ mode: "windows" });
    assert.equal(Boolean((ws0.windows ?? []).find((w) => w.window === coverWin.window)?.inFront), true, "the maximised cover is the front window before the page opens");
    const profile = join(root, "edge-profile");
    mkdirSync(profile, { recursive: true });
    const opened = await h.call({
      mode: "open", program: "msedge",
      args: ["--app=" + pathToFileURL(html).href, "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-extensions", "--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--disable-features=Translate,msEdgeSync,msEdgeWelcomePage"],
      target: "", waitMs: 15000,
    }, 25000);
    assert.equal(opened.ok, true, `open: ${opened.reason} ${opened.detail}`);
    assert.equal(opened.frontStayed, true, "the cover stayed in front while the page opened");
    const page = opened.window;
    const picTag = root.split(/[/\\]/).at(-1);
    t.after(() => {
      try { spawnSync("taskkill.exe", ["/PID", String(page).split(":")[2], "/T", "/F"], { timeout: 8000 }); } catch {}
      try { spawnSync("powershell.exe", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${picTag}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], { timeout: 12000 }); } catch {}
    });
    await coverCheck(h, coverWin.window, page);
    const titleNow = async () => String(((await h.call({ mode: "windows" })).windows ?? []).find((w) => String(w.window) === String(page))?.title ?? "");
    const lookPage = async (picture = null) => h.call({ mode: "look", window: page, most: 120, hidden: false, picture });
    const field = await waitForWebField(t, h, page, "Note");
    assert.match(await titleNow(), /^SW20 Picture Page/, "the page is up");
    // Type into the page while it is covered: the DOM changes (title + big shown text), while the
    // pixels are still the old frame Chromium painted.
    const typed = await h.call({
      mode: "step", window: page, do: "type",
      control: { id: field.id, role: field.role, name: field.name, place: field.place },
      text: "fresh picture 2026", clear: true, enter: false, ways: ["own", "direct"], quietMs: 1, waitQuietMs: 8000, seeMs: 2500,
      from: null, pointer: null, stop: null, timeoutMs: 15000,
    }, 25000);
    assert.equal(typed.ok, true, `cover typing: ${typed.reason} ${typed.detail}`);
    assert.equal(typed.did, true, `cover typing did: ${JSON.stringify(typed).slice(0, 300)}`);
    let title = "";
    for (let i = 0; i < 20; i++) {
      title = await titleNow();
      if (/fresh picture 2026$/.test(title)) break;
      await sleep(300);
    }
    assert.match(title, /fresh picture 2026$/, "the page shows the new text (the lines are fresh)");
    await sleep(600);
    // A look with a picture of the covered page: drawn first (fresh) or left out with the word.
    const coveredPic = join(root, "covered.png");
    const picLook = await lookPage(coveredPic);
    assert.equal(picLook.ok, true, `covered picture look: ${picLook.reason} ${picLook.detail}`);
    const detail = String(picLook.detail ?? "");
    const hasPicture = Boolean(picLook.picture) && existsSync(coveredPic);
    if (!hasPicture) {
      console.log("SW20-01 live: the covered page's picture was left out: " + detail);
      assert.match(detail, /The (window is covered|monitor is off), so a picture would be old\./, `no old picture without a word: picture=${JSON.stringify(picLook.picture)}`);
    } else {
      assert.ok(picLook.picture.width > 0 && picLook.picture.height > 0);
      // Fresh means: the same pixels as the page when it is in front and freshly painted. There the
      // field may have a ring around it that no covered window has: half a point in a hundred. In an
      // old picture the big block below it is still red, a third of all points.
      bringFront(page);
      await sleep(1200);
      const refPic = join(root, "front.png");
      const frontLook = await lookPage(refPic);
      assert.equal(frontLook.ok, true, `front picture look: ${frontLook.reason} ${frontLook.detail}`);
      assert.ok(frontLook.picture && existsSync(refPic), "the front picture was written");
      const cmpFile = put(join(root, "cmp.ps1"), `
Add-Type -AssemblyName System.Drawing
$a = [System.Drawing.Bitmap]::FromFile($args[0]); $b = [System.Drawing.Bitmap]::FromFile($args[1])
$w = [Math]::Min($a.Width, $b.Width); $h = [Math]::Min($a.Height, $b.Height)
$top = 80
$diff = 0; $total = 0
for ($y = $top; $y -lt $h; $y += 4) { for ($x = 2; $x -lt $w; $x += 4) { $total++; if ($a.GetPixel($x, $y).ToArgb() -ne $b.GetPixel($x, $y).ToArgb()) { $diff++ } } }
$a.Dispose(); $b.Dispose()
Write-Output ("$diff $total")
`);
      const cmp = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", cmpFile, coveredPic, refPic], { encoding: "utf8", timeout: 40000 });
      const m = /(\d+) (\d+)/.exec(String(cmp.stdout ?? ""));
      assert.ok(m, `picture compare: ${String(cmp.stdout ?? "").slice(0, 200)} ${String(cmp.stderr ?? "").slice(0, 200)}`);
      const diff = Number(m[1]), total = Number(m[2]);
      assert.ok(total > 1000, "picture compare sampled pixels");
      console.log(`SW20-01 live: the covered page's picture was drawn fresh (differing samples ${diff} of ${total} against the front-taken picture)`);
      assert.ok(diff * 50 <= total, `the covered picture is fresh (differing samples ${diff} of ${total}; an old frame differs in a third)`);
    }

    if (detail.includes("The monitor is off")) return;

    // For a picture of a covered page the window is lifted for a moment, where nobody sees it. A
    // page that stands beside the user's window can be seen, and it paints by itself: not one
    // look may find its window changed.
    const watchFile = put(join(root, "watch.ps1"), `
Add-Type @"
using System; using System.Diagnostics; using System.Runtime.InteropServices; using System.Threading;
public class SW20Watch {
  [StructLayout(LayoutKind.Sequential)] public struct R { public int L, T, Rt, B; }
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out R r);
  public static string Look(IntPtr h, int ms) {
    R a, b; GetWindowRect(h, out a); int style = GetWindowLong(h, -20), touched = 0, looks = 0; Stopwatch w = Stopwatch.StartNew();
    Console.Out.WriteLine("watching"); Console.Out.Flush();
    while (w.ElapsedMilliseconds < ms) { looks++; GetWindowRect(h, out b); if (GetWindowLong(h, -20) != style || b.L != a.L || b.T != a.T) touched++; Thread.Sleep(1); }
    return "touched " + touched + " of " + looks;
  }
}
"@
[SW20Watch]::Look([IntPtr][long]$args[0], 3000)
`);
    const touchedBy = (job) => new Promise((resolve, reject) => {
      const kid = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", watchFile, String(page).split(":")[1]], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
      let text = "", answer = null;
      kid.stdout.on("data", (d) => { text += d; if (!answer && text.includes("watching")) answer = job(); });
      kid.on("close", async () => { try { resolve([Number(/touched (\d+)/.exec(text)[1]), await answer]); } catch (error) { reject(error); } });
    });
    bringFront(coverWin.window);
    await sleep(900);
    const [lifted] = await touchedBy(() => lookPage(join(root, "again.png")));
    assert.ok(lifted > 0, "the watcher sees a covered window being lifted");
    const beside = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-Command", "Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.Form; $f.Text = 'SW20 Beside'; $f.StartPosition = 'Manual'; $f.Left = 0; $f.Top = 0; $f.Width = 260; $f.Height = 160; [System.Windows.Forms.Application]::Run($f)"], { stdio: "ignore" });
    t.after(() => { try { beside.kill(); } catch {} });
    const besideWin = await findWin((w) => w.title === "SW20 Beside");
    assert.ok(besideWin, "the small window is listed");
    bringFront(page);
    cover.kill();
    bringFront(besideWin.window);
    await sleep(1200);
    assert.equal(Boolean((await findWin((w) => w.title === "SW20 Beside")).inFront), true, "the user is in the small window");
    const [touched, besideLook] = await touchedBy(() => lookPage(join(root, "beside.png")));
    assert.equal(besideLook.ok, true, `picture beside: ${besideLook.reason} ${besideLook.detail}`);
    assert.ok(besideLook.picture && existsSync(join(root, "beside.png")), "its picture is there");
    assert.equal(touched, 0, "nobody touched the window that can be seen");
  });

  test("SW20-01 windows live: a page under a window that is always on top is drawn too, and a look puts it back exactly where it was", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "sw20-win-row-"));
    t.after(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }); } catch {} });
    const html = put(join(root, "form.html"), readFileSync(new URL("./skywake-form.html", import.meta.url), "utf8").replace(/<title>[^<]*<\/title>/, `<title>SW20 Row Page</title>
<script>let frames = 0; (function draw() { if (++frames === 3) document.title += " drawn"; else requestAnimationFrame(draw); })();</script>`));
    const threeFile = put(join(root, "three.ps1"), `
Add-Type -AssemblyName System.Windows.Forms
function Small([string]$name) { $f = New-Object System.Windows.Forms.Form; $f.Text = $name; $f.StartPosition = 'Manual'; $f.Left = 60; $f.Top = 60; $f.Width = 300; $f.Height = 200; $f.Show(); $f }
$over = Small 'SW20 Row Over'; $under = Small 'SW20 Row Under'; $dialog = Small 'SW20 Row Dialog'
$cover = New-Object System.Windows.Forms.Form
$cover.Text = 'SW20 Row Cover'; $cover.WindowState = 'Maximized'; $cover.TopMost = $true
[System.Windows.Forms.Application]::Run($cover)
`);
    const rowFile = put(join(root, "row.ps1"), `
param([string]$do, [long]$a, [long]$b, [long]$c, [long]$d, [string]$again)
Add-Type @"
using System; using System.Diagnostics; using System.Runtime.InteropServices; using System.Threading;
public class SW20Row {
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr h, int i, int v);
  [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr h, uint k, byte a, uint f);
  [DllImport("user32.dll")] static extern bool GetLayeredWindowAttributes(IntPtr h, out uint k, out byte a, out uint f);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int he, uint f);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint c);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] static extern IntPtr SetOwner(IntPtr h, int i, IntPtr owner);
  static int Style(IntPtr h) { return GetWindowLong(h, -20); }
  static int Alpha(IntPtr h) { uint k, f; byte a; return (Style(h) & 0x80000) == 0 ? 255 : GetLayeredWindowAttributes(h, out k, out a, out f) ? a : -1; }
  static bool Above(IntPtr a, IntPtr b) { for (IntPtr w = a; w != IntPtr.Zero; w = GetWindow(w, 2)) if (w == b) return true; return false; }
  public static void Behind(long h, long after) { SetWindowPos((IntPtr)h, (IntPtr)after, 0, 0, 0, 0, 0x13); }
  // Always on top or not. Windows may say yes and leave the window as it is, so look.
  public static bool OnTop(long w, bool on) { IntPtr h = (IntPtr)w; SetWindowPos(h, (IntPtr)(on ? -1 : -2), 0, 0, 0, 0, 0x213); return ((Style(h) & 8) != 0) == on; }
  public static void SeeThrough(long h, long a) { SetWindowLong((IntPtr)h, -20, Style((IntPtr)h) | 0x80000); SetLayeredWindowAttributes((IntPtr)h, 0, (byte)a, 2); }
  public static void BelongsTo(long h, long owner) { SetOwner((IntPtr)h, -8, (IntPtr)owner); }
  public static string Say(long w) { IntPtr h = (IntPtr)w; return "alpha " + Alpha(h) + ((Style(h) & 0x20) != 0 ? ", clicks go through" : "") + ((Style(h) & 8) != 0 ? ", always on top" : ""); }
  public static string Watch(long page, long cover, long ms, long dialog, bool again) {
    IntPtr p = (IntPtr)page, c = (IntPtr)cover, d = (IntPtr)dialog; int up = 0, seen = 0, covered = 0; Stopwatch w = Stopwatch.StartNew();
    Console.Out.WriteLine("watching"); Console.Out.Flush();
    while (w.ElapsedMilliseconds < ms) { bool solid = Alpha(p) != 1; if (Above(p, c)) { if (solid && Alpha(p) != 1) seen++; else up++; if (again) { SetWindowPos(c, (IntPtr)(-1), 0, 0, 0, 0, 0x213); if (Above(c, p)) { again = false; covered++; } } } if (Above(d, c)) seen++; if (!again) Thread.Sleep(1); }
    return "up " + up + " seen " + seen + " covered again " + covered;
  }
}
"@
switch ($do) {
  'row' { [SW20Row]::Behind($b, $a); [SW20Row]::Behind($c, $b); 'ok' }
  'behind' { [SW20Row]::Behind($a, $b); 'ok' }
  'ontop' { if ([SW20Row]::OnTop($a, $true)) { 'ok' } else { 'it stays down' } }
  'ordinary' { if ([SW20Row]::OnTop($a, $false)) { 'ok' } else { 'it stays up' } }
  'seethrough' { [SW20Row]::SeeThrough($a, $b); 'ok' }
  'belongs' { [SW20Row]::BelongsTo($a, $b); 'ok' }
  'say' { [SW20Row]::Say($a) }
  'watch' { [SW20Row]::Watch($a, $b, $c, $d, ($again -eq 'again')) }
}
`);
    const row = (...args) => String(spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", rowFile, ...args.map(String)], { encoding: "utf8", timeout: 15000, windowsHide: true }).stdout ?? "").trim();
    const set = (...args) => assert.equal(row(...args), "ok", `the set-up "${args[0]}" worked`);
    const three = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", threeFile], { stdio: "ignore" });
    t.after(() => { try { three.kill(); } catch {} });
    const h = startHelper();
    t.after(() => h.close());
    const list = async () => (await h.call({ mode: "windows" })).windows ?? [];
    const find = async (title) => {
      for (let i = 0; i < 60; i++) { const w = (await list()).find((x) => (x.title ?? "").startsWith(title)); if (w) return w.window; await sleep(250); }
      return assert.fail(`${title} is not listed`);
    };
    const hwnd = (token) => String(token).split(":")[1];
    const [cover, over, under, dialog] = [await find("SW20 Row Cover"), await find("SW20 Row Over"), await find("SW20 Row Under"), await find("SW20 Row Dialog")];
    bringFront(cover);
    await sleep(600);
    // Covered from its first moment, by a window that is always on top. At full size its program
    // takes the front for a blink and loses it again: then its window may not come up by itself.
    const opened = await h.call({
      mode: "open", program: "msedge",
      args: ["--app=" + pathToFileURL(html).href, "--user-data-dir=" + join(root, "edge-profile"), "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-extensions", "--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--disable-features=Translate,msEdgeSync,msEdgeWelcomePage", "--start-maximized"],
      target: "", waitMs: 15000,
    }, 25000);
    assert.equal(opened.ok, true, `open: ${opened.reason} ${opened.detail}`);
    const page = opened.window, tag = root.split(/[/\\]/).at(-1);
    t.after(() => {
      try { spawnSync("taskkill.exe", ["/PID", String(page).split(":")[2], "/T", "/F"], { timeout: 8000 }); } catch {}
      try { spawnSync("powershell.exe", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${tag}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 800`], { timeout: 12000 }); } catch {}
    });
    const look = (picture = null) => h.call({ mode: "look", window: page, most: 80, hidden: false, picture });
    const title = (await list()).find((w) => w.window === page)?.title ?? "", first = await look(join(root, "first.png"));
    const dark = (seen) => String(seen.detail).includes("The monitor is off"); // then no page draws
    if (dark(first)) return;
    assert.match(title, /drawn/, "open waited until the page was drawn, under a window that is always on top");
    assert.ok((first.controls ?? []).some((c) => c.role === "field" && c.key), "the first look finds the page's fields");
    assert.equal(row("say", hwnd(page)), "alpha 255", "after open it is an ordinary window again");

    const names = new Map([[cover, "cover"], [over, "over"], [page, "page"], [under, "under"]]);
    const order = async () => (await list()).filter((w) => names.has(w.window)).map((w) => names.get(w.window)).join(" ");
    let n = 0;
    const same = async (what, wanted, again = "") => {
      assert.equal(await order(), wanted, `${what}: the row before the look`);
      const watch = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", rowFile, "watch", hwnd(page), hwnd(cover), "2800", hwnd(dialog), again], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
      let text = "";
      const closed = new Promise((resolve) => watch.on("close", resolve));
      await new Promise((resolve) => { watch.stdout.on("data", (d) => { text += d; if (text.includes("watching")) resolve(); }); watch.on("close", resolve); });
      const seen = await look(join(root, `row-${++n}.png`));
      assert.equal(seen.ok, true, `${what}: ${seen.reason} ${seen.detail}`);
      if (dark(seen)) return false;
      assert.ok(seen.picture, `${what}: its picture is there (${seen.detail})`);
      assert.equal(await order(), wanted, `${what}: every window stands where it stood`);
      await closed;
      const [, up, bare, once] = /up (\d+) seen (\d+) covered again (\d+)/.exec(text) ?? assert.fail(`the watcher said: ${text}`);
      assert.ok(Number(up) > 0, `${what}: it was above the cover for a moment`);
      assert.equal(Number(once), again ? 1 : 0, `${what}: the cover came over it once more`);
      assert.equal(Number(bare), 0, `${what}: nobody could see it there`);
      return true;
    };
    set("row", hwnd(over), hwnd(page), hwnd(under));
    if (!await same("under a window that is always on top", "cover over page under")) return;
    // That window comes over the page again right after the lift, 0.03 seconds before the page draws.
    // It draws all the same.
    if (!await same("under a window that comes back over it", "cover over page under", "again")) return;
    // The user's own front window can be covered like that too. (The list names the front one first.)
    bringFront(page);
    await sleep(500);
    if (!await same("the front window under one that is always on top", "page cover over under")) return;
    set("ordinary", hwnd(cover));
    bringFront(cover);
    set("row", hwnd(over), hwnd(page), hwnd(under));
    if (!await same("under an ordinary window", "cover over page under")) return;
    // A see-through window stays as see-through as its user wants it.
    set("seethrough", hwnd(page), 200);
    if (!await same("a see-through window", "cover over page under")) return;
    assert.equal(row("say", hwnd(page)), "alpha 200", "as see-through as before");
    // And one that the user wants always on top stays on top.
    set("ontop", hwnd(page));
    set("ontop", hwnd(cover));
    if (!await same("a page that is always on top itself", "cover page over under")) return;
    assert.equal(row("say", hwnd(page)), "alpha 200, always on top");
    // A dialog that belongs to the page stays down. (Only here at the end: a common owner ties two programs together.)
    set("ordinary", hwnd(page));
    set("belongs", hwnd(dialog), hwnd(page));
    set("row", hwnd(over), hwnd(page), hwnd(under));
    names.set(dialog, "dialog");
    await same("a page with an open dialog", "cover over dialog page under");
  });

  test("SW20-01 windows live: a program that takes no letters keeps the user's own words, also when ours are the same", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "sw20-win-deaf-"));
    t.after(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }); } catch {} });
    const html = put(join(root, "deaf.html"), `<!doctype html>
<html><head><meta charset="utf-8"><title>SW20 Deaf Page</title></head>
<body style="font:18px system-ui,sans-serif;padding:24px">
<label for="note">Note</label><input id="note" autocomplete="off" value="say hello" style="font:18px system-ui;width:340px;padding:6px">
<script>
 const note = document.getElementById("note");
 note.addEventListener("beforeinput", (e) => { if (e.inputType.startsWith("insert")) e.preventDefault(); });
</script></body></html>`);
    const h = startHelper();
    t.after(() => h.close());
    const opened = await h.call({
      mode: "open", program: "msedge",
      args: ["--app=" + pathToFileURL(html).href, "--user-data-dir=" + join(root, "edge-profile"), "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-extensions", "--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--disable-features=Translate,msEdgeSync,msEdgeWelcomePage"],
      target: "", waitMs: 15000,
    }, 25000);
    assert.equal(opened.ok, true, `open: ${opened.reason} ${opened.detail}`);
    const tag = root.split(/[/\\]/).at(-1);
    t.after(() => {
      try { spawnSync("taskkill.exe", ["/PID", String(opened.window).split(":")[2], "/T", "/F"], { timeout: 8000 }); } catch {}
      try { spawnSync("powershell.exe", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${tag}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 800`], { timeout: 12000 }); } catch {}
    });
    const note = () => waitForWebField(t, h, opened.window, "Note", 60);
    assert.equal((await note())?.value, "say hello", "the user's words stand there");
    for (const [way, enter] of [["own", false], ["own", true], ["front", true], ["front", false]]) {
      const field = await note();
      const a = await h.call({
        mode: "step", window: opened.window, do: "type", control: { id: field.id, role: field.role, name: field.name, place: field.place },
        text: "hello", clear: false, enter, ways: [way], quietMs: 1, waitQuietMs: 8000, seeMs: 1500,
        from: null, pointer: null, stop: null, timeoutMs: 15000,
      }, 25000);
      assert.equal(a.did, false, `${way} enter ${enter}: ${JSON.stringify(a)}`);
      assert.equal((await note())?.value, "say hello", `${way} enter ${enter}: not one letter of the user's is gone`);
    }
  });

  test("SW20-01 windows live: an unread (password) field is never cleared or typed into, with any way, with or without clear", async (t) => {
    // The password field of a web page. The classic one of Windows is tried in the test form above.
    const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    assert.equal(existsSync(edge), true, "Edge is installed");
    const root = mkdtempSync(join(tmpdir(), "sw20-win-unread-"));
    t.after(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }); } catch {} });
    const html = put(join(root, "unread.html"), `<!doctype html>
<html><head><meta charset="utf-8"><title>SW20 Unread Page</title></head>
<body style="font:18px system-ui,sans-serif;padding:24px">
<label for="pw">Password</label><input id="pw" type="password" autocomplete="off" value="secret-6" style="font:18px system-ui;width:340px;padding:6px">
<script>
 const pw = document.getElementById("pw");
 pw.addEventListener("input", () => { document.title = "SW20 Unread Page " + pw.value; });
</script></body></html>`);
    const profile = join(root, "edge-profile");
    mkdirSync(profile, { recursive: true });
    const browser = spawn(edge, [
      "--app=" + pathToFileURL(html).href, "--user-data-dir=" + profile,
      "--no-first-run", "--no-default-browser-check", "--disable-sync",
      "--disable-extensions", "--disable-background-networking",
      "--disable-component-update", "--disable-default-apps",
      "--disable-features=Translate,msEdgeSync,msEdgeWelcomePage",
    ], { stdio: "ignore" });
    const unreadTag = root.split(/[/\\]/).at(-1);
    t.after(() => {
      try { spawnSync("taskkill.exe", ["/PID", String(browser.pid), "/T", "/F"], { timeout: 8000 }); } catch {}
      try { spawnSync("powershell.exe", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${unreadTag}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], { timeout: 12000 }); } catch {}
    });
    const h = startHelper();
    t.after(() => h.close());
    const findWin = async (pred) => {
      for (let i = 0; i < 80; i++) {
        const ws = await h.call({ mode: "windows" });
        const win = (ws.windows ?? []).find(pred);
        if (win) return win;
        await sleep(250);
      }
      return null;
    };
    const win = await findWin((w) => (w.title ?? "").startsWith("SW20 Unread Page"));
    assert.ok(win, "the page window is listed");
    const titleNow = async () => String(((await h.call({ mode: "windows" })).windows ?? []).find((w) => w.window === win.window)?.title ?? "");
    const field = await waitForWebField(t, h, win.window, "Password");
    assert.equal(field.secret, true, "the field is a secret one");
    assert.equal(field.value, null, "its text is hidden");
    assert.equal(await titleNow(), "SW20 Unread Page", "the page's title shows its password untouched to begin with");
    for (const ways of [["direct"], ["own"], ["front"]]) {
      for (const clear of [true, false]) {
        const r = await h.call({
          mode: "step", window: win.window, do: "type",
          control: { id: field.id, role: field.role, name: field.name, place: field.place },
          text: "sw20 add", clear, enter: false, ways, quietMs: 1, waitQuietMs: 2500, seeMs: 1500,
          from: null, pointer: null, stop: null, timeoutMs: 10000,
        }, 25000);
        assert.equal(r.ok, false, `${ways[0]} clear=${clear}: ${JSON.stringify(r).slice(0, 260)}`);
        assert.equal(r.reason, "failed", `${ways[0]} clear=${clear}: ${JSON.stringify(r).slice(0, 260)}`);
        assert.equal(r.did, false, `${ways[0]} clear=${clear}`);
        assert.equal(r.value, null, `${ways[0]} clear=${clear}`);
        assert.equal(r.detail, "The field's text can't be read, so nothing was typed.", `${ways[0]} clear=${clear}`);
        await sleep(300);
        assert.equal(await titleNow(), "SW20 Unread Page", `${ways[0]} clear=${clear}: the password field still holds its own text (no input event)`);
      }
    }
  });

  // Works in WorkBuddy's own chat box, behind the user's window. Nothing is ever sent. Its page
  // draws every letter anew, so a line shows up late, and only real keys empty the box. Whatever
  // happens, the box is empty again afterwards, or the test is red. Words of the user stay there.
  const inWorkBuddysBox = async (work) => {
    const h = startHelper();
    try {
      let wb = null;
      for (let i = 0; i < 60 && !wb; i++) {
        wb = ((await h.call({ mode: "windows" })).windows ?? []).find((w) => /workbuddy/i.test(w.program ?? "") && /WorkBuddy/i.test(w.title ?? "") && !w.minimised) ?? null;
        if (!wb) await sleep(250);
      }
      assert.ok(wb, "WorkBuddy window listed");
      const box = async () => {
        const l = await h.call({ mode: "look", window: wb.window, most: 400, hidden: true, picture: null }, 20000);
        assert.equal(l.ok, true, `look: ${l.reason} ${l.detail}`);
        const c = (l.controls ?? []).find((x) => x.role === "field" && !x.secret && x.hint === "Ask anything. Use @ to add context and / for skills and commands.");
        assert.ok(c, "WorkBuddy chat box found");
        return c;
      };
      const type = async (text, more = {}) => {
        const c = await box();
        return h.call({
          mode: "step", window: wb.window, do: "type", control: { id: c.id, role: c.role, name: c.name, place: c.place },
          text, clear: false, enter: false, ways: ["own"], quietMs: 1, waitQuietMs: 0, seeMs: 15000,
          from: null, pointer: null, stop: null, timeoutMs: 30000, ...more,
        }, 45000);
      };
      // Four looks in a row find nothing: then nothing is on its way any more.
      const empty = async () => {
        for (let i = 0, quiet = 0; i < 40; i++) {
          const now = (await box()).value;
          quiet = now === "" ? quiet + 1 : 0;
          if (quiet === 4) return;
          if (now) {
            assert.match(now, /^(?:sw20 [a-z ]+)+$/, `somebody else writes in WorkBuddy's box (${now.length} letters), so it stays as it is`);
            await type("", { clear: true, ways: ["front"], waitQuietMs: 5000, seeMs: 2500, timeoutMs: 15000 });
          }
          await sleep(700);
        }
        assert.fail("WorkBuddy's chat box is empty again");
      };
      assert.equal((await box()).value, "", "the chat box is empty before the test, so it may type");
      let fault = null;
      try { await work({ box, type, empty }); } catch (error) { fault = error; }
      try { await empty(); } catch (error) { fault ??= error; }
      if (fault) throw fault;
    } finally {
      await h.close();
    }
  };

  test("SW20-01 windows live: WorkBuddy takes a line behind other windows and doesn't come forward, also right after it had the last real key", { skip: noWorkBuddy }, () => inWorkBuddysBox(async ({ type, empty }) => {
    // Real keys empty the box after the first line. From then on Windows would let WorkBuddy come
    // to the front by itself, as it would any program once nobody has touched the PC for 200 seconds.
    for (const line of ["sw20 behind one", "sw20 behind two"]) {
      const r = await type(line);
      assert.deepEqual([r.ok, r.did, r.way, r.value, r.frontStayed], [true, true, "own", line, true], `${line}: ${JSON.stringify(r).slice(0, 300)}`);
      await empty();
    }
  }));

  test("SW20-01 windows live: a stop file in the middle of a WorkBuddy line keeps reason stopped and says what was typed so far", { skip: noWorkBuddy }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "sw20-win-wbstop-"));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const stop = join(root, "stop");
    await inWorkBuddysBox(async ({ box, type }) => {
      // Far too long to end before Stop comes: a letter takes 0.8 to 18 ms. Stop comes early, so
      // that its page hasn't thousands of letters to draw. Before the first letter? Then once more, later.
      const text = "sw20 stop " + "x".repeat(20000);
      let detail = "", count = 0;
      for (const wait of [1500, 2500, 4000, 8000]) {
        const timer = setTimeout(() => { try { writeFileSync(stop, "x"); } catch {} }, wait);
        const r = await type(text, { stop, seeMs: 1500 });
        clearTimeout(timer);
        rmSync(stop, { force: true });
        assert.deepEqual([r.ok, r.reason, r.did, r.frontStayed], [false, "stopped", false, true], JSON.stringify(r).slice(0, 300));
        detail = String(r.detail);
        count = Number(/\((\d+) of 20010 letters\)/.exec(detail)?.[1] ?? 0);
        if (count) break;
      }
      assert.ok(count > 0 && count < text.length, `stopped in the middle of the line: ${detail}`);
      const quoted = /typed so far: "([^"]*?)(?:\.\.\.)?"/.exec(detail)?.[1] ?? "";
      assert.ok(quoted && text.startsWith(quoted), `the detail quotes the letters typed so far: ${detail}`);
      // Exactly the letters that it counts stand there in the end, and no more follow.
      let there = "";
      for (let i = 0; i < 80 && there.length < count; i++) { there = (await box()).value ?? ""; if (there.length < count) await sleep(400); }
      await sleep(1500);
      there = (await box()).value ?? "";
      assert.equal(there, text.slice(0, count), `${count} letters went out, ${there.length} stand there`);
    });
  });

  test("SW20-01 windows live: open shows the Edge page behind a maximised window 10 times", async (t) => {
    const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    assert.equal(existsSync(edge), true, "Edge is installed");
    const root = mkdtempSync(join(tmpdir(), "sw20-win-open-"));
    t.after(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }); } catch {} });
    const html = put(join(root, "form.html"), readFileSync(new URL("./skywake-form.html", import.meta.url), "utf8"));
    const coverFile = put(join(root, "cover.ps1"), `
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = 'SW20 Open Cover'
$form.WindowState = 'Maximized'
[System.Windows.Forms.Application]::Run($form)
`);
    const cover = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", coverFile], { stdio: "ignore" });
    t.after(() => { try { cover.kill(); } catch {} });
    const h = startHelper();
    t.after(() => h.close());
    const findWin = async (pred) => {
      for (let i = 0; i < 60; i++) {
        const ws = await h.call({ mode: "windows" });
        const win = (ws.windows ?? []).find(pred);
        if (win) return win;
        await sleep(250);
      }
      return null;
    };
    const coverWin = await findWin((w) => (w.title ?? "") === "SW20 Open Cover");
    assert.ok(coverWin, "maximised cover window listed");
    bringFront(coverWin.window);
    await sleep(900);
    const ws0 = await h.call({ mode: "windows" });
    assert.equal(Boolean((ws0.windows ?? []).find((w) => w.window === coverWin.window)?.inFront), true, "the maximised cover is the front window before the first open");
    const hwndOf = (token) => String(token).split(":")[1];
    const styleOf = (token) => {
      const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class S {
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern bool GetLayeredWindowAttributes(IntPtr h, out uint k, out byte a, out uint f);
}
"@
$h = [IntPtr]${hwndOf(token)}
$ex = [S]::GetWindowLong($h, -20)
$k=0; $a=0; $f=0
$got = [S]::GetLayeredWindowAttributes($h, [ref]$k, [ref]$a, [ref]$f)
Write-Output ("ex=$ex layered=$got alpha=$a")
`], { encoding: "utf8", timeout: 8000 });
      return String(r.stdout ?? "").trim();
    };
    const closeHwnd = (token) => {
      spawnSync("powershell.exe", ["-NoProfile", "-Command", `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class C { [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l); }
"@
[C]::PostMessage([IntPtr]${hwndOf(token)}, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
`], { timeout: 8000 });
    };
    const opened = [];
    t.after(() => { for (const token of opened) closeHwnd(token); });
    let passed = 0;
    for (let i = 0; i < 10; i++) {
      const openedNow = await h.call({
        mode: "open", program: "msedge",
        args: ["--app=" + pathToFileURL(html).href, "--user-data-dir=" + join(root, "edge-profile-" + i), "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-extensions", "--disable-background-networking", "--disable-component-update", "--disable-default-apps"],
        target: "", waitMs: 15000,
      }, 25000);
      assert.equal(openedNow.ok, true, `open ${i + 1}: ${openedNow.reason} ${openedNow.detail}`);
      assert.equal(openedNow.frontStayed, true, `open ${i + 1} frontStayed`);
      opened.push(openedNow.window);
      await coverCheck(h, coverWin.window, openedNow.window);
      let seen = null, fields = [];
      for (let lookN = 0; lookN < 2; lookN++) {
        seen = await h.call({ mode: "look", window: openedNow.window, most: 80, hidden: false, picture: null });
        fields = (seen.controls ?? []).filter((c) => c.role === "field" && c.key);
        if (fields.length) break;
      }
      assert.ok(fields.length > 0, `open ${i + 1} page fields in first or second look: ${(seen?.controls ?? []).map((c) => c.role + ":" + c.name).join(", ")}`);
      const style = styleOf(openedNow.window);
      assert.doesNotMatch(style, /alpha=1/, `open ${i + 1} style restored: ${style}`);
      closeHwnd(openedNow.window);
      await sleep(400);
      passed += 1;
    }
    assert.equal(passed, 10, "open showed the page 10 of 10");
  });
}

test("Windows refuses a click after a failed pointer flight", () => {
  const cs = readFileSync(new URL("../lib/skywake/windows/skywake.cs", import.meta.url), "utf8");
  const step = cs.slice(cs.indexOf("PointerFlight pf = pointer.Fly"), cs.indexOf("StepResult chosen = null, lastAtt"));
  assert.match(step, /if \(doWhat == "click" && !flew && Flag\(pointerSpec, "mustSee", true\)\) return Fail/);
});

test("Windows pointer is visible above its target without taking focus", {
  skip: process.platform !== "win32" || process.env.SKYWAKE_LIVE !== "1",
}, () => {
  const script = [
    "Add-Type -AssemblyName Accessibility,UIAutomationClient,UIAutomationTypes,System.Windows.Forms",
    "Add-Type -Path './lib/skywake/windows/skywake.cs' -ReferencedAssemblies System.dll,System.Core.dll,System.Drawing.dll,System.Windows.Forms.dll,Accessibility,UIAutomationClient,UIAutomationTypes,WindowsBase",
    "$form = New-Object Windows.Forms.Form",
    "$form.Text = 'SkyWake pointer test'; $form.StartPosition = 'Manual'; $form.Location = New-Object Drawing.Point(80,80)",
    "$form.Show()",
    "[Windows.Forms.Application]::DoEvents()",
    "$pointer = New-Object SkyWake.PointerHost",
    "try {",
    "$target = $form.Handle",
    "$flight = $pointer.Fly($target,$null,[int[]]@(($form.Left+150),($form.Top+100)),[SkyWake.Json]::Parse('{\"label\":\"Test\",\"msMin\":381,\"msMax\":400,\"msPerPx\":0}'))",
    "if ($pointer.GetType().GetField('durationMs','Instance,NonPublic').GetValue($pointer) -ne 381) { throw 'Pointer timing ignored' }",
    "$overlay = $pointer.GetType().GetField('hwnd','Instance,NonPublic').GetValue($pointer)",
    "$native = $pointer.GetType().Assembly.GetType('SkyWake.Native')",
    "if (!$flight.flew -or !$native::IsWindowVisible($overlay) -or $native::GetWindow($target,3) -ne $overlay -or $native::GetForegroundWindow() -eq $overlay) { throw 'Invisible or misplaced pointer' }",
    "$form.Hide()",
    "if ($pointer.Fly($target,$null,[int[]]@(10,10),$null).flew) { throw 'Hidden target reported success' }",
    "} finally { $pointer.Dispose(); $form.Dispose() }",
  ].join("\n");
  const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", "$ErrorActionPreference='Stop'; " + script], { encoding: "utf8", timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
});
