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
 * Out-of-process PowerShell + C# UIAutomation / Win32 script.
 * Accepts parameters exclusively via environment variables (`SKYWAKE_ACTION`,
 * `SKYWAKE_PROCS`, `SKYWAKE_TITLE_RE`, `SKYWAKE_PROJECT_HINT`, `SKYWAKE_TEXT`)
 * so zero string-interpolation injection is ever possible.
 */
const PS_HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class SkyWakeWin32 {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT {
    public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; public ulong pad;
  }
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  public static void TypeUnicodeAndEnter(string text) {
    var list = new System.Collections.Generic.List<INPUT>();
    foreach (char c in text) {
      var down = new INPUT { type = 1, ki = new KEYBDINPUT { wVk = 0, wScan = (ushort)c, dwFlags = 0x0004 } };
      var up = new INPUT { type = 1, ki = new KEYBDINPUT { wVk = 0, wScan = (ushort)c, dwFlags = 0x0004 | 0x0002 } };
      list.Add(down); list.Add(up);
    }
    list.Add(new INPUT { type = 1, ki = new KEYBDINPUT { wVk = 0x0D, wScan = 0, dwFlags = 0 } });
    list.Add(new INPUT { type = 1, ki = new KEYBDINPUT { wVk = 0x0D, wScan = 0, dwFlags = 0x0002 } });
    var arr = list.ToArray();
    SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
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
$hasValue = $false
$vp = $null
try {
  $all = $rootEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $orCond)
  foreach ($el in $all) {
    if (-not $el.Current.IsEnabled -or $el.Current.IsOffscreen) { continue }
    $tmp = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$tmp)) {
      $valPat = [System.Windows.Automation.ValuePattern]$tmp
      if (-not $valPat.Current.IsReadOnly) {
        $composer = $el; $hasValue = $true; $vp = $valPat; break
      }
    }
    if (-not $composer -and $el.Current.IsKeyboardFocusable) { $composer = $el }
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
  if ($hasValue -and $null -ne $vp) {
    $vp.SetValue($wakeText)
    @{
      ok = $true; found = $true; mode = 'background'; submitted = $false;
      pid = [int]$targetPid; processName = $best.ProcessName; windowTitle = $best.MainWindowTitle;
      detail = 'Staged wake text via UIA ValuePattern without moving cursor'
    } | ConvertTo-Json -Compress
    exit 0
  }
  @{ ok = $false; found = $true; mode = 'background'; reason = 'no_background_value_pattern'; pid = [int]$targetPid; windowTitle = $best.MainWindowTitle } | ConvertTo-Json -Compress
  exit 0
}

if ($action -eq 'drive') {
  $p1 = New-Object SkyWakeWin32+POINT
  $p2 = New-Object SkyWakeWin32+POINT
  [void][SkyWakeWin32]::GetCursorPos([ref]$p1)
  Start-Sleep -Milliseconds 250
  [void][SkyWakeWin32]::GetCursorPos([ref]$p2)
  if ([Math]::Abs($p2.X - $p1.X) -gt 3 -or [Math]::Abs($p2.Y - $p1.Y) -gt 3) {
    @{ ok = $false; found = $true; deferred = $true; mode = 'drive'; reason = 'user_mouse_active'; detail = 'Deferred SkyWake because physical mouse is moving.' } | ConvertTo-Json -Compress
    exit 0
  }
  if ([SkyWakeWin32]::IsIconic($hwnd)) { [void][SkyWakeWin32]::ShowWindow($hwnd, 9); Start-Sleep -Milliseconds 80 }
  [void][SkyWakeWin32]::SetForegroundWindow($hwnd)
  Start-Sleep -Milliseconds 90
  $fg = [SkyWakeWin32]::GetForegroundWindow()
  $fgPid = [uint32]0
  [void][SkyWakeWin32]::GetWindowThreadProcessId($fg, [ref]$fgPid)
  if ($fg -ne $hwnd -or $fgPid -ne $targetPid) {
    @{ ok = $false; found = $true; mode = 'drive'; reason = 'same_target_failed'; detail = 'Target window did not hold foreground focus; aborted input safely.' } | ConvertTo-Json -Compress
    exit 0
  }
  if ($null -ne $composer) { try { $composer.SetFocus(); Start-Sleep -Milliseconds 40 } catch {} }
  [SkyWakeWin32]::TypeUnicodeAndEnter($wakeText)
  @{
    ok = $true; found = $true; mode = 'drive'; submitted = $true;
    pid = [int]$targetPid; processName = $best.ProcessName; windowTitle = $best.MainWindowTitle;
    detail = 'Delivered wake prompt to verified IDE window via SkyWake UIA/SendInput'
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
 *   - `mode: "background"`: stage via UIA ValuePattern only (never moves cursor or focus).
 *   - `mode: "drive"`: tries `background` first; if submission needs foreground keystroke, runs
 *     mouse-stillness guard + `sameTarget` foreground check + Unicode SendInput + Enter.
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

  // Always try background UIA first before taking foreground focus!
  const bg = guardProcess(await runner({ action: "background", spec, projectHint, text: safeText, timeoutMs }), "background");
  if (mode === "background" || (bg?.ok && bg?.submitted)) {
    return { ...bg, tier: "skywake", connector: SKYWAKE_CONNECTOR, durationMs: Date.now() - startedMs };
  }

  // Escalate to consented foreground drive (with 250ms mouse-stillness interrupt + sameTarget HWND check).
  const driven = guardProcess(await runner({ action: "drive", spec, projectHint, text: safeText, timeoutMs }), "drive");
  return {
    ...driven,
    tier: "skywake",
    connector: SKYWAKE_CONNECTOR,
    backgroundAttempted: true,
    durationMs: Date.now() - startedMs,
  };
}
