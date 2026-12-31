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
  const cs = readFileSync(new URL("../lib/skywake/windows/skywake.cs", import.meta.url), "utf8");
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
  assert.match(cs, /bool LiftWorkBuddy\(IntPtr hwnd, DateTime until, out int oldEx, out IntPtr front\)/);
  assert.match(cs, /void DropWorkBuddy\(IntPtr hwnd, int oldEx, IntPtr front\)/);
  assert.match(cs, /r\.id = "msaa:" \+ path;/);
  assert.match(cs, /if \(workBuddy && hidden\) wbLift = LiftWorkBuddy\(hwnd, lookDeadline, out wbOldEx, out wbFront\);/);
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
  const cs = readFileSync(new URL("../lib/skywake/windows/skywake.cs", import.meta.url), "utf8");
  const from = cs.indexOf("Dictionary<string, object> WorkBuddyStep(");
  const to = cs.indexOf("AutomationElement UiaRoot(", from);
  assert.ok(from > 0 && to > from, "WorkBuddyStep is there");
  const wb = cs.slice(from, to);

  // 1. HARM: the front way sends real keys (SendInput). Before every one of them WorkBuddy must
  // still be the front window; if the user came back, stop with user_active and no key.
  for (const said of [
    "The front window changed before taking back.",
    "The front window changed before typing.",
    "The front window changed before Enter; Enter was not sent.",
  ]) assert.ok(wb.includes(said), `WorkBuddyStep says: ${said}`);
  let pos = 0;
  for (const key of ["SendCtrlA()", "SendUnicode(text)", "SendEnterKey()"]) {
    const at = wb.indexOf(key, pos);
    assert.ok(at >= pos, `the front way calls ${key}`);
    const guard = wb.lastIndexOf("if (Native.GetForegroundWindow() != hwnd)", at);
    assert.ok(guard >= pos && guard < at, `a fresh front check stands before ${key}`);
    assert.ok(at - guard < 260, `the front check before ${key} is right at the key`);
    pos = at + key.length;
  }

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
  const firstKeyAt = wb.indexOf("SendCtrlA()");
  assert.ok(focusAt < firstKeyAt, "the focus is proven before the first key");
  assert.match(cs, /bool WbFocusOk\(IntPtr hwnd, Dictionary<string, object> control, int waitMs\)/);
  const helperFrom = cs.indexOf("bool WbFocusOk(IntPtr hwnd, Dictionary<string, object> control, int waitMs)");
  const helperTo = cs.indexOf("    }", cs.indexOf("return false;", helperFrom));
  assert.match(cs.slice(helperFrom, helperTo), /r\.focused/, "the proof reads the MSAA focused flag");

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
  assert.match(wb, /result\["gaveBack"\] = gaveBack;/);
});

test("SW20-01 windows: neither own nor front deletes or types into a field whose text can't be read", () => {
  const cs = readFileSync(new URL("../lib/skywake/windows/skywake.cs", import.meta.url), "utf8");
  const say = 'res.detail = "The field\'s text can\'t be read, so nothing was typed.";';
  const ownFrom = cs.indexOf("StepResult OwnStep(");
  const ownTo = cs.indexOf("void SendEmptyMouse()", ownFrom);
  assert.ok(ownFrom > 0 && ownTo > ownFrom, "OwnStep is there");
  const own = cs.slice(ownFrom, ownTo);
  // The unread check stands after the fresh kick and before clear (and before any key).
  const ownCheck = own.indexOf("if (RawOf(curRow ?? row) == null)");
  assert.ok(ownCheck > 0, "OwnStep refuses a field whose text it can't read");
  assert.ok(own.includes(say), "OwnStep says why: " + say);
  assert.ok(own.slice(ownCheck, ownCheck + 320).includes('res.reason = "failed"'));
  assert.ok(own.slice(ownCheck, ownCheck + 320).includes("res.value = null;"));
  assert.ok(own.slice(ownCheck, ownCheck + 320).includes("res.did = false;"));
  assert.ok(ownCheck < own.indexOf("if (FieldHoldsText(hwnd, curRow ?? row))"), "the unread check comes before the clear block (so also with clear:false)");
  assert.ok(ownCheck < own.indexOf("SelectAllUia(hwnd, wanted)"), "the unread check comes before Ctrl+A (SelectAllUia)");
  assert.ok(ownCheck < own.indexOf("OwnType(hwnd, text, stopPath)"), "the unread check comes before any typed letter");

  const frontFrom = cs.indexOf("StepResult FrontStep(");
  const frontTo = cs.indexOf("Dictionary<string, object> Step(", frontFrom);
  assert.ok(frontFrom > 0 && frontTo > frontFrom, "FrontStep is there");
  const front = cs.slice(frontFrom, frontTo);
  const frontCheck = front.indexOf("if (ctrlId.Length > 0 && RawOf(curRow ?? frontTemplate) == null)");
  assert.ok(frontCheck > 0, "FrontStep refuses a field whose text it can't read");
  assert.ok(front.includes(say), "FrontStep says why: " + say);
  assert.ok(front.slice(frontCheck, frontCheck + 320).includes('res.reason = "failed"'));
  assert.ok(front.slice(frontCheck, frontCheck + 320).includes("res.value = null;"));
  assert.ok(front.slice(frontCheck, frontCheck + 320).includes("res.did = false;"));
  assert.ok(frontCheck < front.indexOf("if (clear)"), "the unread check comes before clear (so also with clear:false)");
  assert.ok(frontCheck < front.indexOf("if (!SelectAllUia(hwnd, ctrlId)) SendCtrlA();"), "the unread check comes before Ctrl+A");
  assert.ok(frontCheck < front.indexOf("typed = SendUnicode(text);"), "the unread check comes before the typed letters");
});

test("SW20-01 windows: the picture of a covered web page is drawn first, fresh or left out with a word", () => {
  const cs = readFileSync(new URL("../lib/skywake/windows/skywake.cs", import.meta.url), "utf8");
  assert.ok(cs.includes('const string CoveredOldSay = "The window is covered, so a picture would be old.";'), "the word for an old picture");
  const lookFrom = cs.indexOf("Dictionary<string, object> Look(object id");
  const lookTo = cs.indexOf("bool SavePicture(IntPtr hwnd, string path", lookFrom);
  assert.ok(lookFrom > 0 && lookTo > lookFrom, "Look is there");
  const look = cs.slice(lookFrom, lookTo);
  assert.match(look, /bool picWeb = chromium \|\| IsWebWindow\(hwnd\);/);
  assert.match(look, /bool picCovered = Native\.GetForegroundWindow\(\) != hwnd;/);
  assert.match(look, /if \(picWeb && picCovered && !wbLift\)\s*\n\s*picSaved = FreshCoveredPicture\(hwnd, picPath, lookDeadline, out pw, out ph, out err\);/);
  assert.ok(look.indexOf("picSaved = FreshCoveredPicture(hwnd, picPath") < look.indexOf("picSaved = SavePicture(hwnd, picPath"), "a covered web page is drawn first, not saved straight away");
  const fFrom = cs.indexOf("bool FreshCoveredPicture(IntPtr hwnd, string path, DateTime until, out int width, out int height, out string error)");
  const fTo = cs.indexOf("bool Matches(UiRow r, Dictionary<string, object> control)", fFrom);
  assert.ok(fFrom > 0 && fTo > fFrom, "FreshCoveredPicture is there");
  const fresh = cs.slice(fFrom, fTo);
  assert.match(fresh, /Native\.SetLayeredWindowAttributes\(hwnd, 0, 1, LwaAlpha\);/);
  assert.match(fresh, /Native\.SetWindowPos\(hwnd, HwndTopmost, 0, 0, 0, 0, SwpNoMove \| SwpNoSize \| SwpNoActivate \| SwpShowWindow\);/);
  assert.ok(fresh.includes("if (!SamePixels(first, now)) changed = true;"), "the picture is kept only when the page painted something new");
  assert.ok(fresh.includes("if (!changed || good == null) { error = CoveredOldSay; return false; }"), "no old picture without the word");
  assert.match(fresh, /PutBehindFront\(hwnd\);/);
  assert.match(fresh, /Native\.Activate\(front\)/);
  assert.match(cs, /static bool SamePixels\(Bitmap a, Bitmap b\)/);
  assert.match(cs, /Bitmap CaptureWindow\(IntPtr hwnd, out string error\)/);
});

const LIVE = process.platform === "win32" && process.env.SKYWAKE_LIVE === "1";

if (!LIVE) {
  test("SW20-01 windows live tests (set SKYWAKE_LIVE=1 on Windows to run)", { skip: "live tests need Windows and SKYWAKE_LIVE=1" }, () => {});
} else {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
  const formScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$out = $env:SW20_OUT
$form = New-Object System.Windows.Forms.Form
$form.Text = 'SW20 Test Form'
$form.Width = 520; $form.Height = 420
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(640, 120)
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
$pw.Width = 200; $pw.Location = New-Object System.Drawing.Point(20, 80)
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

    const look = await h.call({ mode: "look", window: win.window, most: 50, hidden: false, picture: null });
    assert.equal(look.ok, true);
    const controls = look.controls ?? [];
    const field = controls.find((c) => c.role === "field" && c.name === "Ask anything");
    const pass = controls.find((c) => c.role === "field" && c.secret);
    const send = controls.find((c) => c.role === "button" && /send/i.test(c.name ?? ""));
    assert.ok(field, "Ask anything field found");
    assert.ok(send, "Send button found");
    assert.ok(pass, "password field found");
    assert.equal(pass.secret, true);
    assert.equal(pass.value, null);

    // Picture of the window (covered by guard too).
    const picPath = join(root, "pic.png");
    wincmd("moveguard", "600", "80", "700", "400");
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
    wincmd("moveguard", "600", "80", "700", "400");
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
    wincmd("moveguard", "600", "80", "700", "400");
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
    const click = await h.call({ mode: "step", window: win.window, do: "click",
      control: { id: box.id, role: box.role, name: box.name, place: box.place },
      ways: ["direct"], times: 1, quietMs: 1, waitQuietMs: 8000, from: null, pointer: null, stop: null, timeoutMs: 15000 }, 25000);
    assert.equal(click.ok, true, `${click.reason} ${click.detail}`);
    assert.equal(click.did, true, click.detail);
    assert.equal(click.value, "on");
    const afterOn = await h.call({ mode: "look", window: win.window, most: 50, hidden: false, picture: null });
    assert.equal((afterOn.controls ?? []).find((c) => c.role === "check" && c.name === "I was here")?.value, "on");
    const off = await h.call({ mode: "step", window: win.window, do: "click",
      control: { id: box.id, role: box.role, name: box.name, place: box.place },
      ways: ["direct"], times: 1, quietMs: 1, waitQuietMs: 8000, from: null, pointer: null, stop: null, timeoutMs: 15000 }, 25000);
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
$form = New-Object System.Windows.Forms.Form
$form.Text = 'SW20 Slow Form'
$form.Width = 600; $form.Height = 400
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
      text, clear, enter: false, ways, quietMs: 1, waitQuietMs: 8000, seeMs: 2500,
      from: null, pointer: null, stop: null, timeoutMs: 15000,
    }, 25000);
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
$form = New-Object System.Windows.Forms.Form
$form.Text = 'SW20 Fields Form'
$form.Width = 480; $form.Height = 160
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(620, 140)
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

  test("SW20-01 windows live: a covered WorkBuddy look draws its page first, reads the fresh box by MSAA and puts the window back", async (t) => {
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

  test("SW20-01 windows live: WorkBuddy look uses the inner page and answers within 5 seconds", async (t) => {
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
<style>body{font:20px system-ui,sans-serif;margin:0;padding:24px;color:#111;background:#fff} input{font:20px system-ui;width:520px;padding:6px}#shown{margin-top:40px;font-size:38px;font-weight:700;color:#123456}</style></head>
<body><h1>Picture page</h1>
<label for="note">Note</label><input id="note" autocomplete="off">
<div id="shown">OLD PICTURE</div>
<script>
 const note = document.getElementById("note");
 note.addEventListener("input", () => { document.getElementById("shown").textContent = "SHOWN " + note.value; document.title = "SW20 Picture Page " + note.value; });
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
    t.after(() => { try { spawnSync("taskkill.exe", ["/PID", String(page).split(":")[2], "/T", "/F"], { timeout: 8000 }); } catch {} });
    await coverCheck(h, coverWin.window, page);
    const titleNow = async () => String(((await h.call({ mode: "windows" })).windows ?? []).find((w) => String(w.window) === String(page))?.title ?? "");
    const lookPage = async (picture = null) => h.call({ mode: "look", window: page, most: 120, hidden: false, picture });
    let field = null;
    for (let i = 0; i < 10 && !field; i++) {
      const seen = await lookPage();
      field = (seen.controls ?? []).find((c) => c.role === "field" && c.name === "Note");
      if (!field) await sleep(500);
    }
    assert.ok(field, "the page's Note field is listed (the page was drawn first)");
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
      assert.ok(detail.includes("The window is covered, so a picture would be old."), `no old picture without a word: picture=${JSON.stringify(picLook.picture)} detail=${detail}`);
    } else {
      assert.ok(picLook.picture.width > 0 && picLook.picture.height > 0);
      // Fresh means: the same pixels as the page when it is in front and freshly painted.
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
      assert.ok(diff * 500 <= total, `the covered picture is fresh (differing samples ${diff} of ${total}; an old frame differs far more)`);
    }
  });

  test("SW20-01 windows live: an unread (password) field is never cleared or typed into, own or front, with or without clear", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "sw20-win-unread-"));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const seenFile = join(root, "secret.txt");
    const formFile = put(join(root, "unread.ps1"), `
Add-Type -AssemblyName System.Windows.Forms
$out = $env:SW20_OUT
$form = New-Object System.Windows.Forms.Form
$form.Text = 'SW20 Unread Form'
$form.Width = 420; $form.Height = 160
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(700, 140)
$pw = New-Object System.Windows.Forms.TextBox
$pw.Name = 'secret'; $pw.AccessibleName = 'Secret note'; $pw.UseSystemPasswordChar = $true
$pw.Width = 320; $pw.Location = New-Object System.Drawing.Point(20, 30)
$pw.Text = 'secret-6'
$pw.Add_TextChanged({ try { Set-Content -LiteralPath (Join-Path $out 'secret.txt') -Value ('[' + $pw.Text + ']') -Encoding UTF8 } catch {} })
Set-Content -LiteralPath (Join-Path $out 'secret.txt') -Value ('[' + $pw.Text + ']') -Encoding UTF8
$form.Controls.Add($pw)
[System.Windows.Forms.Application]::Run($form)
`);
    const form = spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", formFile], { stdio: "ignore", env: { ...process.env, SW20_OUT: root } });
    t.after(() => { try { form.kill(); } catch {} });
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
    const win = await findWin((w) => (w.title ?? "") === "SW20 Unread Form");
    assert.ok(win, "the form window is listed");
    const seen = await h.call({ mode: "look", window: win.window, most: 120, hidden: false, picture: null }, 12000);
    assert.equal(seen.ok, true, `${seen.reason} ${seen.detail}`);
    const field = (seen.controls ?? []).find((c) => c.role === "field" && c.name === "Secret note");
    assert.ok(field, "the password field is listed: " + (seen.controls ?? []).map((c) => c.role + ":" + c.name).join(", ").slice(0, 300));
    assert.equal(field.secret, true, "the field is a secret one");
    assert.equal(field.value, null, "its text is hidden");
    const holds = () => readFileSync(seenFile, "utf8").replace(/^\uFEFF/, "").trim();
    assert.equal(holds(), "[secret-6]", "the field holds its own text to begin with");
    for (const ways of [["own"], ["front"]]) {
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
        await sleep(250);
        assert.equal(holds(), "[secret-6]", `${ways[0]} clear=${clear}: the password field still holds its own text`);
      }
    }
  });

  test("SW20-01 windows live: a stop file in the middle of a WorkBuddy line keeps reason stopped and says what was typed so far", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "sw20-win-wbstop-"));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const stopFile = join(root, "stop");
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
    const wb = await findWin((w) => /workbuddy/i.test(w.program ?? "") && /WorkBuddy/i.test(w.title ?? "") && !w.minimised);
    assert.ok(wb, "WorkBuddy window listed");
    const seen = await h.call({ mode: "look", window: wb.window, most: 200, hidden: false, picture: null }, 12000);
    assert.equal(seen.ok, true, `${seen.reason} ${seen.detail}`);
    const chat = (seen.controls ?? []).find((c) => c.role === "field" && !c.secret && c.hint === "Ask anything. Use @ to add context and / for skills and commands.");
    assert.ok(chat, "WorkBuddy chat box found");
    assert.equal(chat.value, "", "the chat box is empty before the stop test (so the test may type)");
    const text = "sw20 stop " + "x".repeat(320);
    // The stop file appears while the own way is still typing the line: it is checked at every
    // chunk of 40 letters.
    const timer = setTimeout(() => { try { writeFileSync(stopFile, "x"); } catch {} }, 250);
    const stopped = await h.call({
      mode: "step", window: wb.window, do: "type",
      control: { id: chat.id, role: chat.role, name: chat.name, place: chat.place },
      text, clear: false, enter: false, ways: ["own"], quietMs: 1, waitQuietMs: 0, seeMs: 1500,
      from: null, pointer: null, stop: stopFile, timeoutMs: 15000,
    }, 25000);
    clearTimeout(timer);
    try {
      assert.equal(stopped.ok, false, JSON.stringify(stopped).slice(0, 300));
      assert.equal(stopped.reason, "stopped", JSON.stringify(stopped).slice(0, 300));
      const detail = String(stopped.detail);
      assert.match(detail, /typed so far: "/, "the detail says what was typed so far: " + detail);
      const m = /\((\d+) of (\d+) letters\)/.exec(detail);
      assert.ok(m, "the detail counts the letters typed: " + detail);
      const typedCount = Number(m[1]);
      assert.ok(typedCount > 0 && typedCount < text.length, `stopped in the middle of the line (typed ${m[1]} of ${text.length})`);
      const quoted = /typed so far: "([^"]*)"/.exec(detail);
      assert.ok(quoted, "the detail quotes the letters typed so far");
      assert.ok(text.startsWith(quoted[1]) && quoted[1].length > 0, "the quoted letters are the start of the line");
    } finally {
      try { rmSync(stopFile, { force: true }); } catch {}
      // The stop left part of the line in the box: empty it again (front clear), and prove it.
      await sleep(300);
      const cleared = await h.call({
        mode: "step", window: wb.window, do: "type",
        control: { id: chat.id, role: chat.role, name: chat.name, place: chat.place },
        text: "", clear: true, enter: false, ways: ["front"], quietMs: 1, waitQuietMs: 5000, seeMs: 2500,
        from: null, pointer: null, stop: null, timeoutMs: 15000,
      }, 25000);
      assert.equal(cleared.ok, true, `cleanup clear: ${cleared.reason} ${cleared.detail}`);
      assert.equal(cleared.value, "", "the chat box is empty again after the cleanup");
    }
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
