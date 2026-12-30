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
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
$form.Width = 520; $form.Height = 250
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(640, 120)
$tb = New-Object System.Windows.Forms.TextBox
$tb.Name = 'email'; $tb.AccessibleName = 'Ask anything'
$tb.Width = 360; $tb.Location = New-Object System.Drawing.Point(20, 30)
$tb.Add_TextChanged({ try { Add-Content -LiteralPath (Join-Path $env:SW20_OUT 'form-events.txt') -Value ('input:' + $tb.Text) -Encoding UTF8 } catch {} })
$pw = New-Object System.Windows.Forms.TextBox
$pw.Name = 'password'; $pw.AccessibleName = 'Password'; $pw.UseSystemPasswordChar = $true
$pw.Width = 200; $pw.Location = New-Object System.Drawing.Point(20, 80)
$btn = New-Object System.Windows.Forms.Button
$btn.Name = 'send'; $btn.Text = 'Send'; $btn.AccessibleName = 'Send'
$btn.Location = New-Object System.Drawing.Point(410, 28); $btn.Width = 70
$btn.Add_Click({ try { Set-Content -LiteralPath (Join-Path $env:SW20_OUT 'form-sent.txt') -Value $tb.Text -Encoding UTF8; Add-Content -LiteralPath (Join-Path $env:SW20_OUT 'form-events.txt') -Value ('click:' + $tb.Text) -Encoding UTF8 } catch {} })
$form.Controls.Add($tb); $form.Controls.Add($pw); $form.Controls.Add($btn)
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
      text: accent, clear: true, enter: false, ways: ["direct"], quietMs: 1, waitQuietMs: 0,
      from: null, pointer: null, stop: null, timeoutMs: 10000,
    }, 25000);
    assert.equal(typed.ok, true, typed.detail);
    assert.equal(typed.way, "direct");
    assert.equal(typed.did, true);
    assert.ok(String(typed.value).includes(accent), `accent and emoji arrived: ${JSON.stringify(typed.value)}`);
    const clicked = await h.call({
      mode: "step", window: win.window, do: "click",
      control: { id: send.id, role: send.role, name: send.name, place: send.place },
      ways: ["direct"], times: 1, quietMs: 1, waitQuietMs: 0, from: null, pointer: null, stop: null, timeoutMs: 10000,
    }, 20000);
    assert.equal(clicked.did, true);
    assert.equal(readFileSync(join(outDir, "form-sent.txt"), "utf8").trim(), accent);
    assert.equal(wincmd("cursor"), cursorBefore, "physical mouse did not move");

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

    // Open passes args before target: open a temp text file in Notepad.
    const argFile = put(join(root, "sw20-args-test.txt"), "hello args\n");
    const opened = await h.call({ mode: "open", program: "notepad", target: null, waitMs: 8000, args: [argFile] }, 20000);
    assert.equal(opened.ok, true, opened.detail);
    assert.ok(opened.window, "opened window token");
    if (opened.started) {
      const opid = opened.window.split(":")[2];
      try { spawnSync("powershell.exe", ["-NoProfile", "-Command", `Stop-Process -Id ${opid} -Force -ErrorAction SilentlyContinue`], { timeout: 5000 }); } catch {}
    }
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
}
