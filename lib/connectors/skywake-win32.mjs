/**
 * Tier-3 SkyWake Desktop UIA / Win32 Fallback (`lib/connectors/skywake-win32.mjs`).
 *
 * Synthesized from:
 *   - `uset82/nimwing` (app-scoped target, physical mouse-move abort, zero approvals/secrets)
 *   - `saadkamal/opensky` (isolated out-of-process UIA helper so a hung HWND never blocks Node + sameTarget re-check)
 *   - `BOT-HARI-01/opendive` (zero-Python/zero-addon PowerShell C# bridge + 4 local control modes: off | dry-run | background | drive)
 *   - `nafisfaysal/OpenSkydive` (zero-LLM deterministic <400ms local reflex)
 */

import { execFile } from "node:child_process";
import { containsSecret } from "../board.mjs";

export const SKYWAKE_CONNECTOR = "skywake";
export const SKYWAKE_MODES = Object.freeze(["off", "dry-run", "background", "drive"]);

/** Strict allowlist of IDE process names and window title matchers. Never targets arbitrary apps or title-only foreign processes. */
export const IDE_WINDOW_ALLOWLIST = Object.freeze({
  opencode: { processes: ["OpenCode", "opencode", "opencode-desktop", "OpenCode-app"], titlePattern: "OpenCode|opencode" },
  workbuddy: { processes: ["WorkBuddyAI-app", "WorkBuddy", "CodeBuddy", "CodeBuddyAI-app", "workbuddy", "codebuddy"], titlePattern: "WorkBuddy|CodeBuddy" },
  zcode: { processes: ["ZCode", "zcode", "ZCode-app"], titlePattern: "ZCode" },
  cursor: { processes: ["Cursor", "cursor"], titlePattern: "Cursor" },
  vscode: { processes: ["Code", "Code - Insiders"], titlePattern: "Visual Studio Code" },
  claude_code: { processes: ["Claude", "claude"], titlePattern: "Claude" },
  codex: { processes: ["Codex", "codex"], titlePattern: "Codex" },
  antigravity: { processes: ["Antigravity", "antigravity"], titlePattern: "Antigravity" },
  dsh: { processes: ["DeepSeek Harness", "deepseek-harness"], titlePattern: "DeepSeek" },
});

export function isAllowedIdeProcess(processName, spec) {
  const proc = String(processName ?? "").trim().replace(/\.exe$/i, "").toLowerCase();
  if (!proc || !Array.isArray(spec?.processes)) return false;
  return spec.processes.some((allowed) => String(allowed).trim().replace(/\.exe$/i, "").toLowerCase() === proc);
}

/**
 * Pure window-candidate selector: strictly refuses any window whose processName
 * is not in `spec.processes`, even if its windowTitle mentions the IDE name.
 */
export function selectAllowedWindow(windows = [], spec, projectHint = "") {
  if (!spec || !Array.isArray(windows)) return null;
  const titleRe = spec.titlePattern ? new RegExp(spec.titlePattern, "i") : null;
  const hint = String(projectHint ?? "").trim().toLowerCase();
  const scored = [];
  for (const w of windows) {
    const title = String(w?.windowTitle ?? "").trim();
    if (!w || !title || !isAllowedIdeProcess(w.processName, spec)) continue;
    let score = 2;
    if (titleRe && titleRe.test(title)) score += 2;
    if (hint && title.toLowerCase().includes(hint)) score += 4;
    scored.push({ window: w, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.window ?? null;
}

export function targetSpecFor(ide, agent = "") {
  const key = String(ide || "").toLowerCase();
  if (IDE_WINDOW_ALLOWLIST[key]) return IDE_WINDOW_ALLOWLIST[key];
  const cleanAgent = String(agent || "").toLowerCase();
  if (cleanAgent === "vsc" || cleanAgent.startsWith("vscode")) return IDE_WINDOW_ALLOWLIST.vscode;
  if (cleanAgent === "grok") return IDE_WINDOW_ALLOWLIST.cursor;
  if (cleanAgent === "deepseek") return IDE_WINDOW_ALLOWLIST.dsh;
  if (IDE_WINDOW_ALLOWLIST[cleanAgent]) return IDE_WINDOW_ALLOWLIST[cleanAgent];
  return null;
}

/**
 * Deterministic, single-line, plain-ASCII wake prompt.
 * Never carries user secrets, shell metacharacters, or multi-line scripts.
 */
export function buildSafeWakeText(agent, customText = null) {
  const safeAgent = String(agent ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
  if (!safeAgent) throw new Error("Invalid agent name for SkyWake.");
  const fallback = `[TheDelegator] New team work is waiting for ${safeAgent}. Call delegator_next with agent "${safeAgent}" and handle your next step.`;
  if (!customText) return fallback;
  const oneLine = String(customText).replace(/[\r\n\t]+/g, " ").replace(/[^\x20-\x7E]/g, "").trim().slice(0, 260);
  if (!oneLine || containsSecret(oneLine)) return fallback;
  return oneLine;
}

/**
 * Original sky-wake pointer art shared by the Win32 drive overlay and the
 * Opensky Windows overlay. Draws a two-tone teal dart cursor with a motion arc
 * on a click-through, non-activating, always-on-top layered window. Pure
 * drawing: never moves the real pointer, never clicks, never steals focus.
 */
export const FLYING_POINTER_OVERLAY_PS = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @"
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;
public class SkyWakePointerOverlayForm : Form {
  public SkyWakePointerOverlayForm() {
    FormBorderStyle = FormBorderStyle.None;
    ShowInTaskbar = false;
    TopMost = true;
    StartPosition = FormStartPosition.Manual;
    Size = new Size(44, 44);
    BackColor = Color.Magenta;
    TransparencyKey = Color.Magenta;
    DoubleBuffered = true;
  }
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      // Click-through (WS_EX_TRANSPARENT) layered, tool, non-activating; never steals focus or pointer.
      cp.ExStyle |= 0x80000 | 0x20 | 0x80 | 0x08000000;
      return cp;
    }
  }
  protected override void OnPaint(PaintEventArgs e) {
    Graphics g = e.Graphics;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    using (Pen trail = new Pen(Color.FromArgb(186, 230, 253), 2f)) {
      g.DrawArc(trail, 6f, 17f, 22f, 20f, 118f, 86f);
    }
    using (GraphicsPath path = new GraphicsPath()) {
      path.AddPolygon(new PointF[] {
        new PointF(7f, 4f), new PointF(8f, 30f), new PointF(15f, 24f), new PointF(20f, 36f),
        new PointF(25f, 34f), new PointF(20f, 22f), new PointF(31f, 21f)
      });
      using (SolidBrush fill = new SolidBrush(Color.FromArgb(20, 184, 166))) g.FillPath(fill, path);
      using (Pen outline = new Pen(Color.White, 2.2f)) { outline.LineJoin = LineJoin.Round; g.DrawPath(outline, path); }
      using (SolidBrush core = new SolidBrush(Color.FromArgb(13, 148, 136))) g.FillEllipse(core, 10f, 9f, 5f, 5f);
    }
  }
  public void MoveTo(int x, int y) {
    Location = new Point(x, y);
    Refresh();
  }
}
"@

function New-SkyWakePointerOverlay {
  param([int]$X, [int]$Y)
  $overlay = New-Object SkyWakePointerOverlayForm
  $overlay.Location = New-Object System.Drawing.Point($X, $Y)
  $overlay.Show()
  [System.Windows.Forms.Application]::DoEvents()
  return $overlay
}

function Move-SkyWakePointerOverlay {
  param($Overlay, [int]$X, [int]$Y)
  if ($null -eq $Overlay) { return }
  $Overlay.MoveTo($X, $Y)
  [System.Windows.Forms.Application]::DoEvents()
}

function Close-SkyWakePointerOverlay {
  param($Overlay)
  if ($null -eq $Overlay) { return }
  try { $Overlay.Hide() } catch {}
  try { $Overlay.Close() } catch {}
  try { $Overlay.Dispose() } catch {}
}
`;

/**
 * Out-of-process PowerShell + C# UIAutomation / Win32 script.
 * Accepts parameters exclusively via environment variables (`SKYWAKE_ACTION`,
 * `SKYWAKE_PROCS`, `SKYWAKE_TITLE_RE`, `SKYWAKE_PROJECT_HINT`, `SKYWAKE_TEXT`)
 * so zero string-interpolation injection is ever possible.
 */
const PS_HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
${FLYING_POINTER_OVERLAY_PS}
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class SkyWakeWin32 {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT {
    public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; public ulong pad;
  }
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  public static void ActivateWindow(IntPtr hWnd) {
    if (IsIconic(hWnd)) { ShowWindow(hWnd, 9); }
    IntPtr fg = GetForegroundWindow();
    if (fg == hWnd) return;
    uint fgPid = 0;
    uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
    uint curTid = GetCurrentThreadId();
    bool attached = false;
    try {
      if (fgTid != 0 && fgTid != curTid) {
        attached = AttachThreadInput(curTid, fgTid, true);
      }
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
    } finally {
      if (attached) AttachThreadInput(curTid, fgTid, false);
    }
  }

  public static bool AnyUserKeyDown() {
    int[] keys = new int[] { 0x1B, 0x10, 0x11, 0x12, 0x5B, 0x5C, 0x20, 0x0D };
    foreach (int k in keys) {
      if ((GetAsyncKeyState(k) & 0x8000) != 0) return true;
    }
    return false;
  }

  static bool Send(INPUT[] arr) {
    if (arr == null || arr.Length == 0) return true;
    return SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT))) == (uint)arr.Length;
  }

  public static bool TypeUnicode(string text) {
    var list = new System.Collections.Generic.List<INPUT>();
    foreach (char c in text) {
      var down = new INPUT { type = 1, ki = new KEYBDINPUT { wVk = 0, wScan = (ushort)c, dwFlags = 0x0004 } };
      var up = new INPUT { type = 1, ki = new KEYBDINPUT { wVk = 0, wScan = (ushort)c, dwFlags = 0x0004 | 0x0002 } };
      list.Add(down); list.Add(up);
    }
    return Send(list.ToArray());
  }

  public static bool PressEnter() {
    const uint KEYEVENTF_KEYUP = 0x0002;
    const uint KEYEVENTF_SCANCODE = 0x0008;
    var scan = new INPUT[] {
      new INPUT { type = 1, ki = new KEYBDINPUT { wVk = 0, wScan = 0x1C, dwFlags = KEYEVENTF_SCANCODE } },
      new INPUT { type = 1, ki = new KEYBDINPUT { wVk = 0, wScan = 0x1C, dwFlags = KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP } }
    };
    if (Send(scan)) return true;
    var vk = new INPUT[] {
      new INPUT { type = 1, ki = new KEYBDINPUT { wVk = 0x0D, wScan = 0x1C, dwFlags = 0 } },
      new INPUT { type = 1, ki = new KEYBDINPUT { wVk = 0x0D, wScan = 0x1C, dwFlags = KEYEVENTF_KEYUP } }
    };
    return Send(vk);
  }
}
"@

$action = $env:SKYWAKE_ACTION
$procAllow = @(($env:SKYWAKE_PROCS -split ',') | ForEach-Object { $_.Trim().ToLowerInvariant() -replace '\.exe$','' } | Where-Object { $_ -ne '' })
$titleRe = $env:SKYWAKE_TITLE_RE
$projHint = $env:SKYWAKE_PROJECT_HINT
$wakeText = $env:SKYWAKE_TEXT

$candidates = @()
foreach ($p in Get-Process) {
  if ($p.MainWindowHandle -eq 0 -or [string]::IsNullOrWhiteSpace($p.MainWindowTitle)) { continue }
  $pLower = ($p.ProcessName.Trim().ToLowerInvariant() -replace '\.exe$','')
  $nameMatch = $procAllow -contains $pLower
  # Security invariant: NEVER match by window title alone; process MUST be in the IDE allowlist!
  if (-not $nameMatch) { continue }
  $titleMatch = ($titleRe -and ($p.MainWindowTitle -match $titleRe))
  $score = 2
  if ($titleMatch) { $score += 2 }
  if ($projHint -and ($p.MainWindowTitle -match [regex]::Escape($projHint))) { $score += 4 }
  $candidates += [PSCustomObject]@{ Proc = $p; Score = $score }
}

if ($candidates.Count -eq 0) {
  @{ ok = $false; found = $false; reason = 'window_not_found' } | ConvertTo-Json -Compress
  exit 0
}

$best = ($candidates | Sort-Object -Property Score -Descending)[0].Proc
$hwnd = $best.MainWindowHandle
$targetPid = [uint32]$best.Id
$rootEl = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)

$condEdit = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::Edit
)
$condDoc = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::Document
)
$orCond = New-Object System.Windows.Automation.OrCondition($condEdit, $condDoc)
$composer = $null
$bestCompScore = -100
$hasValue = $false
try {
  $winTop = $rootEl.Current.BoundingRectangle.Top
  $winHeight = $rootEl.Current.BoundingRectangle.Height
  $winMidY = $winTop + ($winHeight / 2.0)
  $all = $rootEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $orCond)
  foreach ($el in $all) {
    if (-not $el.Current.IsEnabled -or $el.Current.IsOffscreen -or -not $el.Current.IsKeyboardFocusable) { continue }
    $tmp = $null
    $isWritableVal = $false
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$tmp)) {
      $valPat = [System.Windows.Automation.ValuePattern]$tmp
      if ($valPat.Current.IsReadOnly) { continue }
      $isWritableVal = $true
    }
    $label = "$($el.Current.Name) $($el.Current.AutomationId) $($el.Current.HelpText)".ToLowerInvariant()
    if ($label -match 'search|find|replace|filter|command palette|go to file') { continue }
    $cScore = 1
    if ($isWritableVal) { $cScore += 3 }
    if ($label -match 'chat|message|ask|prompt|agent|composer|copilot|write|reply|followup|send') { $cScore += 20 }
    if ($winHeight -gt 0 -and $el.Current.BoundingRectangle.Top -ge $winMidY) { $cScore += 4 }
    if ($cScore -gt $bestCompScore) {
      $bestCompScore = $cScore
      $composer = $el
      $hasValue = $isWritableVal
    }
  }
} catch {}

if ($action -eq 'dry-run') {
  @{
    ok = $true; found = $true; mode = 'dry-run';
    pid = [int]$targetPid; processName = $best.ProcessName; windowTitle = $best.MainWindowTitle;
    composerFound = [bool]($null -ne $composer); hasValuePattern = $hasValue
  } | ConvertTo-Json -Compress
  exit 0
}

if ($action -eq 'background') {
  # Never stage unsent text via ValuePattern.SetValue because UIA ValuePattern cannot press Enter and leaves unsent lines in IDE composers.
  @{ ok = $false; found = $true; mode = 'background'; submitted = $false; reason = 'background_cannot_submit_enter'; pid = [int]$targetPid; processName = $best.ProcessName; windowTitle = $best.MainWindowTitle } | ConvertTo-Json -Compress
  exit 0
}

if ($action -eq 'drive') {
  $p1 = New-Object SkyWakeWin32+POINT
  $p2 = New-Object SkyWakeWin32+POINT
  [void][SkyWakeWin32]::GetCursorPos([ref]$p1)
  if ([SkyWakeWin32]::AnyUserKeyDown()) {
    @{ ok = $false; found = $true; deferred = $true; mode = 'drive'; reason = 'user_input_active'; pointerFlown = $false; detail = 'Deferred SkyWake because user keyboard is active.' } | ConvertTo-Json -Compress
    exit 0
  }
  Start-Sleep -Milliseconds 250
  [void][SkyWakeWin32]::GetCursorPos([ref]$p2)
  if ([Math]::Abs($p2.X - $p1.X) -gt 3 -or [Math]::Abs($p2.Y - $p1.Y) -gt 3 -or [SkyWakeWin32]::AnyUserKeyDown()) {
    @{ ok = $false; found = $true; deferred = $true; mode = 'drive'; reason = 'user_input_active'; pointerFlown = $false; detail = 'Deferred SkyWake because physical mouse or keyboard moved.' } | ConvertTo-Json -Compress
    exit 0
  }
  [SkyWakeWin32]::ActivateWindow($hwnd)
  Start-Sleep -Milliseconds 110

  $destX = $p2.X; $destY = $p2.Y
  if ($null -ne $composer) {
    try {
      $rect = $composer.Current.BoundingRectangle
      if ($rect.Width -gt 0 -and $rect.Height -gt 0) {
        $destX = [int]($rect.Left + ($rect.Width / 2))
        $destY = [int]($rect.Top + [Math]::Min(24, ($rect.Height / 2)))
      }
    } catch {}
  } elseif ($null -ne $rootEl) {
    try {
      $wRect = $rootEl.Current.BoundingRectangle
      if ($wRect.Width -gt 0 -and $wRect.Height -gt 0) {
        $destX = [int]($wRect.Left + ($wRect.Width / 2))
        $destY = [int]($wRect.Bottom - 72)
      }
    } catch {}
  }

  $overlay = $null
  $pointerFlown = $false
  $abortedFlight = $false
  try {
    $overlay = New-SkyWakePointerOverlay -X $p2.X -Y $p2.Y
    $steps = 14
    for ($i = 1; $i -le $steps; $i++) {
      $cur = New-Object SkyWakeWin32+POINT
      [void][SkyWakeWin32]::GetCursorPos([ref]$cur)
      if ([Math]::Abs($cur.X - $p2.X) -gt 3 -or [Math]::Abs($cur.Y - $p2.Y) -gt 3 -or [SkyWakeWin32]::AnyUserKeyDown()) {
        $abortedFlight = $true; break
      }
      $t = $i / [double]$steps
      $ease = 1.0 - [Math]::Pow(1.0 - $t, 3)
      $nx = [int]($p2.X + (($destX - $p2.X) * $ease))
      $ny = [int]($p2.Y + (($destY - $p2.Y) * $ease))
      Move-SkyWakePointerOverlay -Overlay $overlay -X $nx -Y $ny
      Start-Sleep -Milliseconds 16
    }
    if (-not $abortedFlight) { $pointerFlown = $true }
  } finally {
    Close-SkyWakePointerOverlay -Overlay $overlay
  }

  if ($abortedFlight) {
    @{ ok = $false; found = $true; deferred = $true; mode = 'drive'; reason = 'user_input_active'; pointerFlown = $false; detail = 'Aborted SkyWake pointer flight immediately on user input.' } | ConvertTo-Json -Compress
    exit 0
  }

  $fg = [SkyWakeWin32]::GetForegroundWindow()
  $fgPid = [uint32]0
  [void][SkyWakeWin32]::GetWindowThreadProcessId($fg, [ref]$fgPid)
  if ($fg -ne $hwnd -or $fgPid -ne $targetPid) {
    @{ ok = $false; found = $true; mode = 'drive'; reason = 'same_target_failed'; pointerFlown = $pointerFlown; detail = 'Target window did not hold foreground focus; aborted input safely.' } | ConvertTo-Json -Compress
    exit 0
  }
  if ($null -ne $composer) { try { $composer.SetFocus(); Start-Sleep -Milliseconds 40 } catch {} }
  if (-not [SkyWakeWin32]::TypeUnicode($wakeText)) {
    @{ ok = $false; found = $true; mode = 'drive'; submitted = $false; reason = 'type_failed'; pointerFlown = $pointerFlown; pid = [int]$targetPid; processName = $best.ProcessName; windowTitle = $best.MainWindowTitle; detail = 'SendInput failed while typing the wake line.' } | ConvertTo-Json -Compress
    exit 0
  }
  Start-Sleep -Milliseconds 80
  $fg = [SkyWakeWin32]::GetForegroundWindow()
  $fgPid = [uint32]0
  [void][SkyWakeWin32]::GetWindowThreadProcessId($fg, [ref]$fgPid)
  if ($fg -ne $hwnd -or $fgPid -ne $targetPid) {
    @{ ok = $false; found = $true; mode = 'drive'; submitted = $false; reason = 'same_target_failed'; pointerFlown = $pointerFlown; pid = [int]$targetPid; processName = $best.ProcessName; windowTitle = $best.MainWindowTitle; detail = 'Target window lost foreground focus before Enter; aborted submit.' } | ConvertTo-Json -Compress
    exit 0
  }
  if (-not [SkyWakeWin32]::PressEnter()) {
    @{ ok = $false; found = $true; mode = 'drive'; submitted = $false; reason = 'enter_failed'; pointerFlown = $pointerFlown; pid = [int]$targetPid; processName = $best.ProcessName; windowTitle = $best.MainWindowTitle; detail = 'SendInput failed while pressing Enter to submit the wake line.' } | ConvertTo-Json -Compress
    exit 0
  }
  Start-Sleep -Milliseconds 90
  if ($null -ne $composer) {
    try {
      $tmpAfter = $null
      if ($composer.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$tmpAfter)) {
        $afterVal = [string]([System.Windows.Automation.ValuePattern]$tmpAfter).Current.Value
        if ($afterVal -and $wakeText -and $afterVal.Contains($wakeText)) {
          @{ ok = $false; found = $true; mode = 'drive'; submitted = $false; reason = 'enter_not_accepted'; pointerFlown = $pointerFlown; pid = [int]$targetPid; processName = $best.ProcessName; windowTitle = $best.MainWindowTitle; detail = 'Wake text stayed in the IDE composer after Enter.' } | ConvertTo-Json -Compress
          exit 0
        }
      }
    } catch {}
  }
  @{
    ok = $true; found = $true; mode = 'drive'; submitted = $true; pointerFlown = $pointerFlown;
    pid = [int]$targetPid; processName = $best.ProcessName; windowTitle = $best.MainWindowTitle;
    detail = 'Flew original SkyWake pointer overlay and delivered wake prompt to verified IDE window via SkyWake UIA/SendInput and Enter'
  } | ConvertTo-Json -Compress
  exit 0
}

@{ ok = $false; reason = 'invalid_action' } | ConvertTo-Json -Compress
`;

function defaultWin32Runner({ action, spec, projectHint, text, timeoutMs = 8000 }) {
  return new Promise((resolveRun) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", PS_HELPER_SCRIPT],
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 512 * 1024,
        env: {
          ...process.env,
          SKYWAKE_ACTION: action,
          SKYWAKE_PROCS: (spec.processes ?? []).join(","),
          SKYWAKE_TITLE_RE: spec.titlePattern ?? "",
          SKYWAKE_PROJECT_HINT: projectHint ?? "",
          SKYWAKE_TEXT: text ?? "",
        },
      },
      (err, stdout) => {
        if (err) {
          resolveRun({ ok: false, reason: err.killed ? "helper_timeout" : "helper_error", detail: err.message });
          return;
        }
        const line = String(stdout ?? "").trim().split(/\r?\n/).at(-1) ?? "";
        try {
          resolveRun(JSON.parse(line));
        } catch {
          resolveRun({ ok: false, reason: "bad_helper_json", detail: line.slice(0, 200) });
        }
      },
    );
  });
}

/**
 * Execute a Tier-3 SkyWake operation:
 *   - `mode: "dry-run"`: probe target IDE window and composer without touching input or focus.
 *   - `mode: "background"`: refuses to stage unsent text, because ValuePattern cannot press Enter.
 *   - `mode: "drive"`: mouse-stillness guard + `sameTarget` foreground check + Unicode SendInput + Enter.
 */
export async function wakeViaSkyWake({
  agent,
  ide,
  projectHint = "",
  text = null,
  mode = "drive",
  platform = process.platform,
  runner = defaultWin32Runner,
  timeoutMs = 8000,
} = {}) {
  if (mode === "off") return { ok: false, tier: "skywake", mode: "off", reason: "disabled", detail: "SkyWake is off." };
  if (!SKYWAKE_MODES.includes(mode)) throw new Error(`Invalid SkyWake mode "${mode}".`);

  const spec = targetSpecFor(ide, agent);
  if (!spec) {
    return {
      ok: false,
      tier: "skywake",
      mode,
      reason: "unlisted_ide",
      detail: `SkyWake only targets allowlisted IDE windows; "${ide || agent}" is not in the allowlist.`,
    };
  }

  if (platform !== "win32" && runner === defaultWin32Runner) {
    return {
      ok: false,
      tier: "skywake",
      mode,
      reason: "unsupported_platform",
      detail: `Built-in Win32 UIA SkyWake runs on Windows (current: ${platform}).`,
    };
  }

  const safeText = buildSafeWakeText(agent, text);
  const startedMs = Date.now();
  const guardProcess = (res, requestedMode) => {
    if (!res?.ok) return res;
    if (!isAllowedIdeProcess(res.processName, spec)) {
      return {
        ok: false,
        found: false,
        mode: requestedMode,
        reason: "foreign_process_rejected",
        detail: `Refused non-allowlisted process "${res.processName ?? "unknown"}" even though window title matched.`,
      };
    }
    return res;
  };

  if (mode === "dry-run") {
    const res = guardProcess(await runner({ action: "dry-run", spec, projectHint, text: "", timeoutMs }), "dry-run");
    return { ...res, tier: "skywake", connector: SKYWAKE_CONNECTOR, dryRun: true, durationMs: Date.now() - startedMs };
  }

  if (mode === "background") {
    const bg = guardProcess(await runner({ action: "background", spec, projectHint, text: safeText, timeoutMs }), "background");
    return { ...bg, tier: "skywake", connector: SKYWAKE_CONNECTOR, durationMs: Date.now() - startedMs };
  }

  // Never pre-stage unsent text via background SetValue before mouse-stillness + sameTarget pass; drive types and always presses Enter.
  const driven = guardProcess(await runner({ action: "drive", spec, projectHint, text: safeText, timeoutMs }), "drive");
  return {
    ...driven,
    tier: "skywake",
    connector: SKYWAKE_CONNECTOR,
    durationMs: Date.now() - startedMs,
  };
}
