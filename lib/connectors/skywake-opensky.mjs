/**
 * SkyWake 1.0 — Cross-Platform Opensky Connector (`lib/connectors/skywake-opensky.mjs`).
 *
 * Uses installed `saadkamal/opensky` (https://github.com/saadkamal/opensky, MIT)
 * desktop control & overlay pointer across Windows, macOS, and Linux while
 * TheDelegator remains the planner and safety governor:
 *   - Never vendors Opensky and never invokes `opensky-cli` (which is a model
 *     loop that asks for a terminal pairing code and rejects model typing).
 *   - Read-only discovery of installed Opensky app & native helpers.
 *   - Non-prompting OS privilege probes (never fakes or triggers system dialogs):
 *       * Windows: interactive desktop UI Automation + screen capture
 *       * macOS: Accessibility + Screen Recording on Opensky.app (not Terminal/Cursor)
 *       * Linux X11: xdotool + AT-SPI
 *       * Linux Hyprland: hyprctl + wtype / wlrctl
 *       * Linux GNOME Wayland: Freedesktop Desktop Portal ScreenCast + RemoteDesktop
 *   - Strict IDE process allowlist (no title-only matches), `sameTarget`
 *     windowId/HWND + PID verification right before typing, 250ms physical
 *     mouse/keyboard takeover abort, zero approval/Allow clicks, and single-line
 *     secret-scrubbed `buildSafeWakeText` only.
 */

import { execFile } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  IDE_WINDOW_ALLOWLIST,
  buildSafeWakeText,
  isAllowedIdeProcess,
  selectAllowedWindow,
  targetSpecFor,
} from "./skywake-win32.mjs";

export const OPENSKY_CONNECTOR = "opensky";
export const OPENSKY_MODES = Object.freeze(["off", "dry-run", "drive"]);

/** Cross-platform allowlisted IDE processes/bundles/WM_CLASS names (never generic Electron/browsers/terminals). */
export const CROSS_PLATFORM_IDE_ALLOWLIST = Object.freeze({
  opencode: {
    processes: [...IDE_WINDOW_ALLOWLIST.opencode.processes],
    bundles: ["ai.opencode.desktop", "com.opencode.app"],
    titlePattern: IDE_WINDOW_ALLOWLIST.opencode.titlePattern,
  },
  workbuddy: {
    processes: [...IDE_WINDOW_ALLOWLIST.workbuddy.processes, "WorkBuddyAI"],
    bundles: ["com.tencent.workbuddy", "com.tencent.codebuddy"],
    titlePattern: IDE_WINDOW_ALLOWLIST.workbuddy.titlePattern,
  },
  zcode: {
    processes: [...IDE_WINDOW_ALLOWLIST.zcode.processes],
    bundles: ["com.zcode.app", "ai.zcode.desktop"],
    titlePattern: IDE_WINDOW_ALLOWLIST.zcode.titlePattern,
  },
  cursor: {
    processes: [...IDE_WINDOW_ALLOWLIST.cursor.processes],
    bundles: ["com.todesktop.230313mzl4w4u92", "com.cursor.Cursor"],
    titlePattern: IDE_WINDOW_ALLOWLIST.cursor.titlePattern,
  },
  vscode: {
    processes: [...IDE_WINDOW_ALLOWLIST.vscode.processes, "code", "code-insiders", "Visual Studio Code"],
    bundles: ["com.microsoft.VSCode", "com.microsoft.VSCodeInsiders"],
    titlePattern: IDE_WINDOW_ALLOWLIST.vscode.titlePattern,
  },
  claude_code: {
    processes: [...IDE_WINDOW_ALLOWLIST.claude_code.processes],
    bundles: ["com.anthropic.claudefordesktop"],
    titlePattern: IDE_WINDOW_ALLOWLIST.claude_code.titlePattern,
  },
  codex: {
    processes: [...IDE_WINDOW_ALLOWLIST.codex.processes],
    bundles: ["com.openai.codex"],
    titlePattern: IDE_WINDOW_ALLOWLIST.codex.titlePattern,
  },
  antigravity: {
    processes: [...IDE_WINDOW_ALLOWLIST.antigravity.processes],
    bundles: ["com.google.antigravity"],
    titlePattern: IDE_WINDOW_ALLOWLIST.antigravity.titlePattern,
  },
  dsh: {
    processes: ["DeepSeek Harness", "deepseek-harness", "dsh"],
    bundles: ["com.deepseek.harness"],
    titlePattern: "DeepSeek",
  },
});

const isFile = (p) => {
  try {
    return Boolean(p) && existsSync(p) && lstatSync(p).isFile();
  } catch {
    return false;
  }
};

const isDir = (p) => {
  try {
    return Boolean(p) && existsSync(p) && lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};

const firstFile = (paths) => paths.filter(Boolean).find(isFile) ?? null;
const firstDir = (paths) => paths.filter(Boolean).find(isDir) ?? null;

/** Rejects `opensky-cli` wrappers: only the desktop Opensky binary/AppImage counts. */
function isCliBinaryName(filePath) {
  const base = String(filePath ?? "").replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
  return base.includes("opensky-cli");
}

function findOnPath(names, { env = process.env, platform = process.platform, rejectCli = false } = {}) {
  const raw = env.PATH ?? env.Path ?? "";
  const sep = platform === "win32" ? ";" : delimiter;
  const dirs = String(raw).split(sep).map((d) => d.trim()).filter(Boolean);
  const exts =
    platform === "win32"
      ? String(env.PATHEXT || ".exe;.cmd;.bat").split(";").map((e) => e.trim().toLowerCase()).filter(Boolean)
      : [""];
  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = join(dir, ext && !name.toLowerCase().endsWith(ext) ? `${name}${ext}` : name);
        if (rejectCli && isCliBinaryName(candidate)) continue;
        if (isFile(candidate)) return candidate;
      }
    }
  }
  return null;
}

function findLinuxAppImage(dir) {
  if (!isDir(dir)) return null;
  try {
    const match = readdirSync(dir)
      .filter((name) => /^opensky.*\.appimage$/i.test(name) && !/cli/i.test(name))
      .sort()
      .reverse()[0];
    return match ? join(dir, match) : null;
  } catch {
    return null;
  }
}

/**
 * Pure read-only discovery of installed Opensky desktop app and native control
 * helpers on Windows, macOS, and Linux. Never spawns a subprocess and never
 * treats `opensky-cli` as the desktop wake engine.
 */
export function findOpenskyRuntime({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || join(home, "AppData", "Local");
    const prog = env.ProgramFiles || "C:\\Program Files";
    const progX86 = env["ProgramFiles(x86)"] || "";
    const binary =
      findOnPath(["Opensky.exe", "opensky.exe", "Opensky"], { env, platform, rejectCli: true }) ??
      firstFile([
        join(local, "Programs", "Opensky", "Opensky.exe"),
        join(local, "Programs", "opensky", "Opensky.exe"),
        join(local, "Opensky", "Opensky.exe"),
        join(prog, "Opensky", "Opensky.exe"),
        progX86 ? join(progX86, "Opensky", "Opensky.exe") : null,
      ]);
    const appDir = binary ? dirname(binary) : join(local, "Programs", "Opensky");
    const helper = firstFile([
      join(appDir, "resources", "vendor", "control", "opensky-controls.exe"),
      join(appDir, "resources", "opensky-controls.exe"),
      join(appDir, "vendor", "control", "opensky-controls.exe"),
      join(local, "Programs", "Opensky", "resources", "vendor", "control", "opensky-controls.exe"),
    ]);
    return {
      available: Boolean(binary),
      platform,
      app: binary ? dirname(binary) : null,
      binary,
      helper,
    };
  }

  if (platform === "darwin") {
    const app = firstDir([
      "/Applications/Opensky.app",
      join(home, "Applications", "Opensky.app"),
    ]);
    const binary =
      firstFile([
        app ? join(app, "Contents", "MacOS", "Opensky") : null,
        "/Applications/Opensky.app/Contents/MacOS/Opensky",
        join(home, "Applications", "Opensky.app", "Contents", "MacOS", "Opensky"),
      ]) ?? findOnPath(["Opensky", "opensky"], { env, platform, rejectCli: true });
    const helper = app
      ? firstFile([
          join(app, "Contents", "Resources", "native.js"),
          join(app, "Contents", "Resources", "app.asar"),
        ])
      : null;
    return {
      available: Boolean(app || binary),
      platform,
      app,
      binary,
      helper,
    };
  }

  if (platform === "linux") {
    const binary =
      findOnPath(["opensky", "Opensky", "Opensky.AppImage"], { env, platform, rejectCli: true }) ??
      firstFile([
        join(home, ".local", "bin", "opensky"),
        join(home, "Applications", "Opensky.AppImage"),
        findLinuxAppImage(join(home, "Applications")),
        "/opt/Opensky/opensky",
        "/opt/opensky/opensky",
        "/usr/local/bin/opensky",
        "/usr/bin/opensky",
      ]);
    return {
      available: Boolean(binary),
      platform,
      app: binary ? dirname(binary) : null,
      binary,
      helper: null,
    };
  }

  return { available: false, platform, app: null, binary: null, helper: null };
}

export function osLabelFor(platform = process.platform) {
  if (platform === "win32") return "Windows";
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  return String(platform || "unknown");
}

export function detectLinuxSession(env = process.env) {
  if (env.HYPRLAND_INSTANCE_SIGNATURE) return "hyprland";
  const sessionType = String(env.XDG_SESSION_TYPE || "").trim().toLowerCase();
  const desktop = `${env.XDG_CURRENT_DESKTOP || ""} ${env.DESKTOP_SESSION || ""}`.toLowerCase();
  if (sessionType === "wayland" || env.WAYLAND_DISPLAY) {
    return desktop.includes("gnome") || !desktop.trim() ? "wayland-gnome" : "wayland";
  }
  if (sessionType === "x11" || env.DISPLAY) return "x11";
  return "headless";
}

function isValidPortalRestoreToken(value) {
  if (typeof value !== "string") return false;
  const token = value.trim();
  if (token.length < 8) return false;
  if (/^(false|true|null|undefined|none|denied|disabled|off|no|0|1|portal(?:[-_][a-z0-9]+)*)$/i.test(token)) {
    return false;
  }
  return /^[A-Za-z0-9._:/+=@-]+$/.test(token);
}

function objectHasPortalRemoteGrant(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const explicitDenialKeys = [
    "remoteInteraction",
    "remote_interaction",
    "allowRemoteInteraction",
    "allow_remote_interaction",
    "gnome_portal_remote_interaction",
    "granted",
    "authorized",
  ];
  for (const key of explicitDenialKeys) {
    if (obj[key] === false) return false;
  }

  const boolGrantKeys = [
    "remoteInteraction",
    "remote_interaction",
    "allowRemoteInteraction",
    "allow_remote_interaction",
    "gnome_portal_remote_interaction",
  ];
  for (const key of boolGrantKeys) {
    if (obj[key] === true) return true;
  }

  const tokenKeys = [
    "restoreToken",
    "restore_token",
    "remoteDesktopRestoreToken",
    "remote_desktop_restore_token",
    "portalRestoreToken",
    "portal_restore_token",
  ];
  for (const key of tokenKeys) {
    if (isValidPortalRestoreToken(obj[key])) return true;
  }
  return false;
}

export function hasLinuxPortalToken(home, env = {}) {
  const cfgRoot = env.XDG_CONFIG_HOME || join(home, ".config");
  const containerKeys = ["portal", "remoteDesktop", "remote_desktop", "wayland", "gnomePortal", "gnome_portal"];
  for (const dirName of ["Opensky", "opensky"]) {
    for (const fileName of ["portal.json", "settings.json", "config.json", "session.json"]) {
      const candidate = join(cfgRoot, dirName, fileName);
      if (!isFile(candidate)) continue;
      try {
        const parsed = JSON.parse(readFileSync(candidate, "utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        if (objectHasPortalRemoteGrant(parsed)) return true;
        for (const subKey of containerKeys) {
          if (objectHasPortalRemoteGrant(parsed[subKey])) return true;
        }
      } catch {}
    }
  }
  return false;
}

function execProbe(cmd, args, timeoutMs = 2500, env = process.env) {
  return new Promise((resolveProbe) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, env }, (err, stdout, stderr) => {
      resolveProbe({
        ok: !err,
        stdout: String(stdout ?? "").trim(),
        stderr: String(stderr ?? "").trim(),
      });
    });
  });
}

const require = createRequire(import.meta.url);

/**
 * Read `CFBundleIdentifier` from `<Opensky.app>/Contents/Info.plist` without spawning `osascript`.
 */
export function readDarwinOpenskyBundleId(appPath) {
  if (!appPath) return "com.saadkamal.opensky";
  const plist = join(appPath, "Contents", "Info.plist");
  if (!isFile(plist)) return "com.saadkamal.opensky";
  try {
    const xml = readFileSync(plist, "utf8");
    const m = xml.match(/<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>\s*([^<\s]+)\s*<\/string>/i);
    if (m?.[1]) return m[1].trim();
  } catch {}
  return "com.saadkamal.opensky";
}

/**
 * Inspect macOS TCC grants specifically for `Opensky.app` (by its `CFBundleIdentifier`),
 * NEVER measuring `osascript`, `Terminal`, or `Cursor`.
 * Checks read-only TCC SQLite databases (when readable) and Opensky.app's own
 * bundle-stamped preflight state file, failing closed when unverified.
 */
export function probeDarwinOpenskyPrivileges({
  runtime,
  home = homedir(),
  tccDbs = null,
} = {}) {
  const bundleId = readDarwinOpenskyBundleId(runtime?.app);
  let axGranted = false;
  let screenGranted = false;
  let axDenied = false;
  let screenDenied = false;
  let tccReadable = false;

  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch {}

  const dbPaths = Array.isArray(tccDbs)
    ? tccDbs
    : [
        "/Library/Application Support/com.apple.TCC/TCC.db",
        join(home, "Library", "Application Support", "com.apple.TCC", "TCC.db"),
      ];

  if (DatabaseSync) {
    for (const dbFile of dbPaths) {
      if (!isFile(dbFile)) continue;
      let db = null;
      try {
        const uri = pathToFileURL(resolve(dbFile));
        uri.search = "?mode=ro";
        db = new DatabaseSync(uri.href, { readOnly: true });
        const rows = db
          .prepare(
            "SELECT service, auth_value FROM access WHERE client = ? AND service IN ('kTCCServiceAccessibility', 'kTCCServiceScreenCapture')",
          )
          .all(bundleId);
        tccReadable = true;
        for (const row of rows) {
          const authVal = Number(row?.auth_value);
          if (row.service === "kTCCServiceAccessibility") {
            if (authVal === 2) axGranted = true;
            else axDenied = true;
          }
          if (row.service === "kTCCServiceScreenCapture") {
            if (authVal === 2) screenGranted = true;
            else screenDenied = true;
          }
        }
      } catch {
        // TCC.db under SIP without Full Disk Access is unreadable; only when NO TCC.db could be read may bundle-stamped preflight be consulted.
      } finally {
        try {
          db?.close();
        } catch {}
      }
    }
  }

  let ax = axGranted && !axDenied;
  let screen = screenGranted && !screenDenied;

  // Fail closed whenever any TCC.db was readable: userland permissions.json can NEVER override a readable TCC denial or missing TCC grant.
  if (!tccReadable && !axDenied && !screenDenied) {
    for (const rel of [
      join(home, "Library", "Application Support", "Opensky", "permissions.json"),
      join(home, "Library", "Application Support", "opensky", "permissions.json"),
    ]) {
      if (!isFile(rel)) continue;
      try {
        const parsed = JSON.parse(readFileSync(rel, "utf8"));
        if (parsed && parsed.bundleId === bundleId) {
          if (parsed.accessibility === false) axDenied = true;
          else if (parsed.accessibility === true && !axDenied) ax = true;
          if (parsed.screenRecording === false || parsed.screen_recording === false) screenDenied = true;
          else if ((parsed.screenRecording === true || parsed.screen_recording === true) && !screenDenied) screen = true;
        }
      } catch {}
    }
    if (axDenied) ax = false;
    if (screenDenied) screen = false;
  }

  return { bundleId, ax, screen };
}

/**
 * Non-prompting OS privilege probe across Windows, macOS, and Linux.
 * Never triggers system permission popups and never grants itself access.
 */
export async function probeSkyWakePrivileges({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  opensky = null,
  probeRunner = null,
  execImpl = execProbe,
  darwinTccDbs = null,
} = {}) {
  const runtime = opensky ?? findOpenskyRuntime({ home, env, platform });

  if (typeof probeRunner === "function") {
    const custom = await probeRunner({ platform, home, env, opensky: runtime });
    const missing = Array.isArray(custom?.missing) ? custom.missing : [];
    const granted = Array.isArray(custom?.granted) ? custom.granted : [];
    return {
      ok: missing.length === 0 && custom?.ok !== false,
      platform,
      osLabel: osLabelFor(platform),
      sessionType: custom?.sessionType ?? (platform === "linux" ? detectLinuxSession(env) : platform),
      openskyInstalled: Boolean(runtime?.available),
      granted,
      missing,
      remediation: custom?.remediation ?? null,
    };
  }

  if (platform === "win32") {
    const sessionName = String(env.SESSIONNAME ?? "").trim().toLowerCase();
    const nonInteractiveService = sessionName === "services";
    const granted = [];
    const missing = [];
    if (nonInteractiveService) {
      missing.push("ui_automation", "screen_capture");
    } else {
      granted.push("ui_automation", "screen_capture");
    }
    return {
      ok: missing.length === 0,
      platform,
      osLabel: "Windows",
      sessionType: nonInteractiveService ? "headless" : "win32",
      openskyInstalled: Boolean(runtime?.available),
      granted,
      missing,
      remediation: missing.length
        ? "Run TheDelegator in an unlocked interactive Windows desktop session with UI Automation and screen capture available."
        : null,
    };
  }

  if (platform === "darwin") {
    if (!runtime?.available) {
      return {
        ok: false,
        platform,
        osLabel: "macOS",
        sessionType: "aqua",
        openskyInstalled: false,
        granted: [],
        missing: ["accessibility", "screen_recording"],
        remediation:
          "Install Opensky.app and grant Accessibility and Screen Recording to Opensky.app in System Settings -> Privacy & Security (not Terminal or Cursor).",
      };
    }
    // Measure Opensky.app's own CFBundleIdentifier TCC grants — NEVER osascript, Terminal, or Cursor!
    const { bundleId, ax, screen } = probeDarwinOpenskyPrivileges({ runtime, home, tccDbs: darwinTccDbs });
    const granted = [...(ax ? ["accessibility"] : []), ...(screen ? ["screen_recording"] : [])];
    const missing = [...(!ax ? ["accessibility"] : []), ...(!screen ? ["screen_recording"] : [])];
    return {
      ok: missing.length === 0,
      platform,
      osLabel: "macOS",
      sessionType: "aqua",
      openskyInstalled: true,
      bundleId,
      granted,
      missing,
      remediation: missing.length
        ? `Grant Accessibility and Screen Recording to Opensky.app (${bundleId}) in System Settings -> Privacy & Security (for Opensky.app, not Terminal or Cursor).`
        : null,
    };
  }

  if (platform === "linux") {
    const sessionType = detectLinuxSession(env);
    if (sessionType === "headless") {
      return {
        ok: false,
        platform,
        osLabel: "Linux",
        sessionType,
        openskyInstalled: Boolean(runtime?.available),
        granted: [],
        missing: ["desktop_session"],
        remediation: "Start TheDelegator inside an active X11, Hyprland, or GNOME Wayland desktop session.",
      };
    }

    if (sessionType === "x11") {
      const hasXdotool = Boolean(findOnPath(["xdotool"], { env, platform }));
      let hasAtSpi = Boolean(env.AT_SPI_BUS_ADDRESS || env.AT_SPI_BUS);
      if (!hasAtSpi && env.DBUS_SESSION_BUS_ADDRESS && findOnPath(["gdbus"], { env, platform })) {
        // Verify genuine AT-SPI bus registration — DBUS_SESSION_BUS_ADDRESS alone does NOT prove AT-SPI is enabled!
        const a11y = await execImpl(
          "gdbus",
          [
            "call",
            "--session",
            "--dest",
            "org.a11y.Bus",
            "--object-path",
            "/org/a11y/bus",
            "--method",
            "org.a11y.Bus.GetAddress",
          ],
          2000,
          env,
        );
        hasAtSpi = Boolean(a11y.ok && /unix:/i.test(a11y.stdout));
      }
      const granted = [...(hasXdotool ? ["x11_xdotool"] : []), ...(hasAtSpi ? ["at_spi"] : [])];
      const missing = [...(!hasXdotool ? ["x11_xdotool"] : []), ...(!hasAtSpi ? ["at_spi"] : [])];
      return {
        ok: missing.length === 0,
        platform,
        osLabel: "Linux",
        sessionType,
        openskyInstalled: Boolean(runtime?.available),
        granted,
        missing,
        remediation: missing.length ? "Install xdotool and enable AT-SPI accessibility (org.a11y.Bus) in your Linux X11 session." : null,
      };
    }

    if (sessionType === "hyprland") {
      const hasHyprctl = Boolean(findOnPath(["hyprctl"], { env, platform }));
      const hasInputTool = Boolean(findOnPath(["wtype", "wlrctl", "ydotool"], { env, platform }));
      const granted = [...(hasHyprctl ? ["hyprland_control"] : []), ...(hasInputTool ? ["wayland_input"] : [])];
      const missing = [...(!hasHyprctl ? ["hyprland_control"] : []), ...(!hasInputTool ? ["wayland_input"] : [])];
      return {
        ok: missing.length === 0,
        platform,
        osLabel: "Linux",
        sessionType,
        openskyInstalled: Boolean(runtime?.available),
        granted,
        missing,
        remediation: missing.length ? "Install hyprctl and wtype (or wlrctl) as documented by Opensky for Hyprland." : null,
      };
    }

    // GNOME / Wayland Desktop Portal (ScreenCast + RemoteDesktop) — non-prompting introspect only!
    const hasGdbus = Boolean(findOnPath(["gdbus"], { env, platform }));
    let hasPortalInterfaces = false;
    if (hasGdbus && env.DBUS_SESSION_BUS_ADDRESS) {
      const portal = await execImpl(
        "gdbus",
        [
          "introspect",
          "--session",
          "--dest",
          "org.freedesktop.portal.Desktop",
          "--object-path",
          "/org/freedesktop/portal/desktop",
        ],
        2500,
        env,
      );
      hasPortalInterfaces =
        portal.ok &&
        portal.stdout.includes("org.freedesktop.portal.ScreenCast") &&
        portal.stdout.includes("org.freedesktop.portal.RemoteDesktop");
    }
    const hasRemoteGrant =
      hasPortalInterfaces && (isValidPortalRestoreToken(env.OPENSKY_PORTAL_TOKEN) || hasLinuxPortalToken(home, env));
    const granted = [
      ...(hasPortalInterfaces ? ["gnome_portal_screencast"] : []),
      ...(hasRemoteGrant ? ["gnome_portal_remote_interaction"] : []),
    ];
    const missing = [
      ...(!hasPortalInterfaces ? ["gnome_portal_screencast"] : []),
      ...(!hasRemoteGrant ? ["gnome_portal_remote_interaction"] : []),
    ];
    return {
      ok: missing.length === 0,
      platform,
      osLabel: "Linux",
      sessionType,
      openskyInstalled: Boolean(runtime?.available),
      granted,
      missing,
      remediation: missing.length
        ? "Open Opensky on GNOME Wayland and approve Desktop Portal screen sharing with Allow Remote Interaction enabled."
        : null,
    };
  }

  return {
    ok: false,
    platform,
    osLabel: osLabelFor(platform),
    sessionType: "unsupported",
    openskyInstalled: false,
    granted: [],
    missing: ["supported_os"],
    remediation: `SkyWake 1.0 supports Windows, macOS, and Linux (current: ${platform}).`,
  };
}

export function openskyTargetSpecFor(ide, agent = "") {
  const key = String(ide || "").toLowerCase();
  if (CROSS_PLATFORM_IDE_ALLOWLIST[key]) return CROSS_PLATFORM_IDE_ALLOWLIST[key];
  const cleanAgent = String(agent || "").toLowerCase();
  if (cleanAgent === "vsc" || cleanAgent.startsWith("vscode")) return CROSS_PLATFORM_IDE_ALLOWLIST.vscode;
  if (cleanAgent === "grok") return CROSS_PLATFORM_IDE_ALLOWLIST.cursor;
  if (cleanAgent === "deepseek") return CROSS_PLATFORM_IDE_ALLOWLIST.dsh;
  if (CROSS_PLATFORM_IDE_ALLOWLIST[cleanAgent]) return CROSS_PLATFORM_IDE_ALLOWLIST[cleanAgent];
  return targetSpecFor(ide, agent);
}

/**
 * Windows PowerShell + UIA + smooth flying pointer + click-through Opensky blue
 * pointer indicator script used when Opensky is installed on Windows.
 */
const WIN32_OPENSKY_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class OpenskyWin32 {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT {
    public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; public ulong pad;
  }
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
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

$action = $env:OPENSKY_ACTION
$procAllow = @(($env:OPENSKY_PROCS -split ',') | ForEach-Object { $_.Trim().ToLowerInvariant() -replace '\\.exe$','' } | Where-Object { $_ -ne '' })
$titleRe = $env:OPENSKY_TITLE_RE
$projHint = $env:OPENSKY_PROJECT_HINT
$wakeText = $env:OPENSKY_TEXT

$candidates = @()
foreach ($p in Get-Process) {
  if ($p.MainWindowHandle -eq 0 -or [string]::IsNullOrWhiteSpace($p.MainWindowTitle)) { continue }
  $pLower = ($p.ProcessName.Trim().ToLowerInvariant() -replace '\\.exe$','')
  if (-not ($procAllow -contains $pLower)) { continue }
  $score = 2
  if ($titleRe -and ($p.MainWindowTitle -match $titleRe)) { $score += 2 }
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
$composer = $null
$bestCompScore = -100
try {
  $winTop = $rootEl.Current.BoundingRectangle.Top
  $winHeight = $rootEl.Current.BoundingRectangle.Height
  $winMidY = $winTop + ($winHeight / 2.0)
  $condEdit = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
  $condDoc = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)
  $orCond = New-Object System.Windows.Automation.OrCondition($condEdit, $condDoc)
  $all = $rootEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $orCond)
  foreach ($el in $all) {
    if (-not $el.Current.IsEnabled -or $el.Current.IsOffscreen -or -not $el.Current.IsKeyboardFocusable) { continue }
    $label = "$($el.Current.Name) $($el.Current.AutomationId) $($el.Current.HelpText)".ToLowerInvariant()
    if ($label -match 'search|find|replace|filter|command palette|go to file') { continue }
    $cScore = 1
    if ($label -match 'chat|message|ask|prompt|agent|composer|copilot|write|reply|followup|send') { $cScore += 20 }
    if ($winHeight -gt 0 -and $el.Current.BoundingRectangle.Top -ge $winMidY) { $cScore += 4 }
    if ($cScore -gt $bestCompScore) {
      $bestCompScore = $cScore
      $composer = $el
    }
  }
} catch {}

if ($action -eq 'dry-run') {
  @{
    ok = $true; found = $true; mode = 'dry-run';
    pid = [int]$targetPid; windowId = [string]$hwnd; processName = $best.ProcessName; windowTitle = $best.MainWindowTitle;
    composerFound = [bool]($null -ne $composer)
  } | ConvertTo-Json -Compress
  exit 0
}

if ($action -eq 'drive') {
  $p1 = New-Object OpenskyWin32+POINT
  $p2 = New-Object OpenskyWin32+POINT
  [void][OpenskyWin32]::GetCursorPos([ref]$p1)
  if ([OpenskyWin32]::AnyUserKeyDown()) {
    @{ ok = $false; found = $true; deferred = $true; mode = 'drive'; reason = 'user_input_active'; detail = 'Deferred Opensky wake because user keyboard is active.' } | ConvertTo-Json -Compress
    exit 0
  }
  Start-Sleep -Milliseconds 250
  [void][OpenskyWin32]::GetCursorPos([ref]$p2)
  if ([Math]::Abs($p2.X - $p1.X) -gt 3 -or [Math]::Abs($p2.Y - $p1.Y) -gt 3 -or [OpenskyWin32]::AnyUserKeyDown()) {
    @{ ok = $false; found = $true; deferred = $true; mode = 'drive'; reason = 'user_input_active'; detail = 'Deferred Opensky wake because physical mouse or keyboard moved.' } | ConvertTo-Json -Compress
    exit 0
  }

  [OpenskyWin32]::ActivateWindow($hwnd)
  Start-Sleep -Milliseconds 110

  $destX = $p2.X; $destY = $p2.Y
  if ($null -ne $composer) {
    $rect = $composer.Current.BoundingRectangle
    if ($rect.Width -gt 0 -and $rect.Height -gt 0) {
      $destX = [int]($rect.Left + ($rect.Width / 2))
      $destY = [int]($rect.Top + [Math]::Min(24, $rect.Height / 2))
    }
  } else {
    $wRect = New-Object OpenskyWin32+RECT
    if ([OpenskyWin32]::GetWindowRect($hwnd, [ref]$wRect)) {
      $destX = [int](($wRect.Left + $wRect.Right) / 2)
      $destY = [int]($wRect.Bottom - 72)
    }
  }

  # Click-through overlay pointer flight (WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW).
  $overlay = New-Object System.Windows.Forms.Form
  $overlay.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
  $overlay.ShowInTaskbar = $false
  $overlay.TopMost = $true
  $overlay.Width = 22; $overlay.Height = 22
  $overlay.BackColor = [System.Drawing.Color]::FromArgb(37, 99, 235)
  $overlay.Opacity = 0.88
  $overlay.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
  $overlay.Location = New-Object System.Drawing.Point($p2.X, $p2.Y)
  $overlay.Show()
  $ex = [OpenskyWin32]::GetWindowLong($overlay.Handle, -20)
  [void][OpenskyWin32]::SetWindowLong($overlay.Handle, -20, ($ex -bor 0x80000 -bor 0x20 -bor 0x80))

  $aborted = $false
  try {
    $steps = 12
    for ($i = 1; $i -le $steps; $i++) {
      $cur = New-Object OpenskyWin32+POINT
      [void][OpenskyWin32]::GetCursorPos([ref]$cur)
      if ([Math]::Abs($cur.X - $p2.X) -gt 3 -or [Math]::Abs($cur.Y - $p2.Y) -gt 3 -or [OpenskyWin32]::AnyUserKeyDown()) {
        $aborted = $true; break
      }
      $t = $i / [double]$steps
      $ease = 1.0 - [Math]::Pow(1.0 - $t, 3)
      $nx = [int]($p2.X + (($destX - $p2.X) * $ease))
      $ny = [int]($p2.Y + (($destY - $p2.Y) * $ease))
      $overlay.Location = New-Object System.Drawing.Point($nx, $ny)
      [System.Windows.Forms.Application]::DoEvents()
      Start-Sleep -Milliseconds 16
    }
  } finally {
    $overlay.Close()
    $overlay.Dispose()
  }

  if ($aborted) {
    @{ ok = $false; found = $true; deferred = $true; mode = 'drive'; reason = 'user_input_active'; detail = 'Aborted Opensky pointer flight immediately on user input.' } | ConvertTo-Json -Compress
    exit 0
  }

  $fg = [OpenskyWin32]::GetForegroundWindow()
  $fgPid = [uint32]0
  [void][OpenskyWin32]::GetWindowThreadProcessId($fg, [ref]$fgPid)
  if ($fg -ne $hwnd -or $fgPid -ne $targetPid) {
    @{ ok = $false; found = $true; mode = 'drive'; reason = 'same_target_failed'; detail = 'Target IDE lost foreground focus before typing; aborted safely.' } | ConvertTo-Json -Compress
    exit 0
  }

  if ($null -ne $composer) { try { $composer.SetFocus(); Start-Sleep -Milliseconds 35 } catch {} }
  if (-not [OpenskyWin32]::TypeUnicode($wakeText)) {
    @{ ok = $false; found = $true; mode = 'drive'; submitted = $false; pointerFlown = $true; reason = 'type_failed'; pid = [int]$targetPid; windowId = [string]$hwnd; processName = $best.ProcessName; windowTitle = $best.MainWindowTitle; detail = 'SendInput failed while typing the wake line.' } | ConvertTo-Json -Compress
    exit 0
  }
  Start-Sleep -Milliseconds 80
  $fg = [OpenskyWin32]::GetForegroundWindow()
  $fgPid = [uint32]0
  [void][OpenskyWin32]::GetWindowThreadProcessId($fg, [ref]$fgPid)
  if ($fg -ne $hwnd -or $fgPid -ne $targetPid) {
    @{ ok = $false; found = $true; mode = 'drive'; submitted = $false; pointerFlown = $true; reason = 'same_target_failed'; pid = [int]$targetPid; windowId = [string]$hwnd; processName = $best.ProcessName; windowTitle = $best.MainWindowTitle; detail = 'Target IDE lost foreground focus before Enter; aborted submit.' } | ConvertTo-Json -Compress
    exit 0
  }
  if (-not [OpenskyWin32]::PressEnter()) {
    @{ ok = $false; found = $true; mode = 'drive'; submitted = $false; pointerFlown = $true; reason = 'enter_failed'; pid = [int]$targetPid; windowId = [string]$hwnd; processName = $best.ProcessName; windowTitle = $best.MainWindowTitle; detail = 'SendInput failed while pressing Enter to submit the wake line.' } | ConvertTo-Json -Compress
    exit 0
  }
  Start-Sleep -Milliseconds 90
  if ($null -ne $composer) {
    try {
      $tmpAfter = $null
      if ($composer.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$tmpAfter)) {
        $afterVal = [string]([System.Windows.Automation.ValuePattern]$tmpAfter).Current.Value
        if ($afterVal -and $wakeText -and $afterVal.Contains($wakeText)) {
          @{ ok = $false; found = $true; mode = 'drive'; submitted = $false; pointerFlown = $true; reason = 'enter_not_accepted'; pid = [int]$targetPid; windowId = [string]$hwnd; processName = $best.ProcessName; windowTitle = $best.MainWindowTitle; detail = 'Wake text stayed in the IDE composer after Enter.' } | ConvertTo-Json -Compress
          exit 0
        }
      }
    } catch {}
  }
  @{
    ok = $true; found = $true; mode = 'drive'; submitted = $true; pointerFlown = $true;
    pid = [int]$targetPid; windowId = [string]$hwnd; processName = $best.ProcessName; windowTitle = $best.MainWindowTitle;
    detail = 'Flew Opensky overlay pointer and delivered safe wake line to verified IDE window with Enter'
  } | ConvertTo-Json -Compress
  exit 0
}
@{ ok = $false; reason = 'invalid_action' } | ConvertTo-Json -Compress
`;

/**
 * macOS JXA / System Events + CoreGraphics driver under Opensky privileges.
 * Strictly matches allowlisted process names, binds real CGWindowNumber + PID
 * (`sameTarget`), aborts on physical mouse OR keyboard takeover, and never
 * clicks approval dialogs.
 */
export const DARWIN_OPENSKY_JXA = `
ObjC.import("stdlib");
ObjC.import("Foundation");
ObjC.import("CoreGraphics");
ObjC.import("AppKit");

function userKeyboardActive() {
  // kCGEventSourceStateHIDSystemState = 1; kCGEventKeyDown = 10, kCGEventKeyUp = 11, kCGEventFlagsChanged = 12
  if ($.CGEventSourceSecondsSinceLastEventType(1, 10) < 0.35) return true;
  if ($.CGEventSourceSecondsSinceLastEventType(1, 11) < 0.35) return true;
  if ($.CGEventSourceSecondsSinceLastEventType(1, 12) < 0.35) return true;
  const keys = [53, 36, 49, 48, 51, 55, 56, 58, 59];
  for (let i = 0; i < keys.length; i++) {
    if ($.CGEventSourceKeyState(1, keys[i])) return true;
  }
  return false;
}

function layerZeroWindows() {
  // kCGWindowListOptionOnScreenOnly (1) | kCGWindowListExcludeDesktopElements (16) = 17
  const raw = ObjC.deepUnwrap($.CGWindowListCopyWindowInfo(17, 0)) || [];
  return raw.filter(w => w && Number(w.kCGWindowLayer) === 0 && Number(w.kCGWindowNumber) > 0 && Number(w.kCGWindowOwnerPID) > 0);
}

function run() {
  const action = $.getenv("OPENSKY_ACTION") ? ObjC.unwrap($.getenv("OPENSKY_ACTION")) : "dry-run";
  const allow = (ObjC.unwrap($.getenv("OPENSKY_PROCS")) || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
  const hint = (ObjC.unwrap($.getenv("OPENSKY_PROJECT_HINT")) || "").trim().toLowerCase();
  const wakeText = ObjC.unwrap($.getenv("OPENSKY_TEXT")) || "";
  const se = Application("System Events");
  const procs = se.applicationProcesses.whose({ backgroundOnly: false })();
  const cgWins = layerZeroWindows();
  let best = null;
  let bestScore = -1;
  for (let i = 0; i < procs.length; i++) {
    const p = procs[i];
    const pName = String(p.name() || "");
    if (!allow.includes(pName.toLowerCase())) continue;
    const pid = Number(p.unixId());
    const matchingCg = cgWins.filter(w => Number(w.kCGWindowOwnerPID) === pid);
    if (!matchingCg.length) continue;
    const topCg = matchingCg.find(w => hint && String(w.kCGWindowName || "").toLowerCase().includes(hint)) || matchingCg[0];
    const wTitle = String(topCg.kCGWindowName || pName);
    const cgId = String(Number(topCg.kCGWindowNumber));
    let score = 2 + (hint && wTitle.toLowerCase().includes(hint) ? 4 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = { proc: p, processName: pName, pid: pid, windowTitle: wTitle, windowId: cgId };
    }
  }
  if (!best) return JSON.stringify({ ok: false, found: false, reason: "window_not_found" });
  if (action === "dry-run") {
    return JSON.stringify({ ok: true, found: true, mode: "dry-run", pid: best.pid, windowId: best.windowId, processName: best.processName, windowTitle: best.windowTitle, composerFound: true });
  }
  if (userKeyboardActive()) {
    return JSON.stringify({ ok: false, found: true, deferred: true, mode: "drive", reason: "user_input_active", detail: "Deferred Opensky wake because user keyboard is active on macOS." });
  }
  const ev1 = $.CGEventCreate(null);
  const pt1 = $.CGEventGetLocation(ev1);
  delay(0.25);
  const ev2 = $.CGEventCreate(null);
  const pt2 = $.CGEventGetLocation(ev2);
  if (Math.abs(pt2.x - pt1.x) > 3 || Math.abs(pt2.y - pt1.y) > 3 || userKeyboardActive()) {
    return JSON.stringify({ ok: false, found: true, deferred: true, mode: "drive", reason: "user_input_active", detail: "Deferred Opensky wake because physical mouse or keyboard moved on macOS." });
  }
  best.proc.frontmost = true;
  delay(0.1);
  const verifySameTarget = () => {
    const front = se.applicationProcesses.whose({ frontmost: true })()[0];
    if (!front || Number(front.unixId()) !== best.pid) return false;
    const frontCg = layerZeroWindows()[0];
    if (!frontCg) return false;
    return Number(frontCg.kCGWindowOwnerPID) === best.pid && String(Number(frontCg.kCGWindowNumber)) === best.windowId;
  };
  if (!verifySameTarget()) {
    return JSON.stringify({ ok: false, found: true, mode: "drive", reason: "same_target_failed", detail: "Target IDE CGWindowNumber + PID did not hold frontmost focus on macOS." });
  }
  se.keystroke(wakeText);
  delay(0.05);
  if (!verifySameTarget()) {
    return JSON.stringify({ ok: false, found: true, mode: "drive", submitted: false, reason: "same_target_failed", detail: "Target IDE lost CGWindowNumber + PID focus before Return on macOS." });
  }
  se.keyCode(36);
  return JSON.stringify({ ok: true, found: true, mode: "drive", submitted: true, pointerFlown: true, pid: best.pid, windowId: best.windowId, processName: best.processName, windowTitle: best.windowTitle, detail: "Delivered safe wake line to verified macOS IDE CGWindowNumber + PID" });
}
`;

function defaultOpenskyRunner({ action, spec, projectHint, text, platform = process.platform, env = process.env, timeoutMs = 10_000 }) {
  if (platform === "win32") {
    return new Promise((resolveRun) => {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WIN32_OPENSKY_SCRIPT],
        {
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 512 * 1024,
          env: {
            ...env,
            OPENSKY_ACTION: action,
            OPENSKY_PROCS: (spec.processes ?? []).join(","),
            OPENSKY_TITLE_RE: spec.titlePattern ?? "",
            OPENSKY_PROJECT_HINT: projectHint ?? "",
            OPENSKY_TEXT: text ?? "",
          },
        },
        (err, stdout) => {
          if (err) return resolveRun({ ok: false, reason: err.killed ? "helper_timeout" : "helper_error", detail: err.message });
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

  if (platform === "darwin") {
    return new Promise((resolveRun) => {
      execFile(
        "osascript",
        ["-l", "JavaScript", "-e", DARWIN_OPENSKY_JXA],
        {
          timeout: timeoutMs,
          env: {
            ...env,
            OPENSKY_ACTION: action,
            OPENSKY_PROCS: (spec.processes ?? []).join(","),
            OPENSKY_PROJECT_HINT: projectHint ?? "",
            OPENSKY_TEXT: text ?? "",
          },
        },
        (err, stdout) => {
          if (err) return resolveRun({ ok: false, reason: err.killed ? "helper_timeout" : "helper_error", detail: err.message });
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

  if (platform === "linux") {
    const sessionType = detectLinuxSession(env);
    return runLinuxOpenskyHelper({ action, spec, projectHint, text, sessionType, env, timeoutMs });
  }

  return Promise.resolve({ ok: false, reason: "unsupported_platform", detail: `Unsupported platform ${platform}` });
}

/**
 * Sample Linux keyboard activity & hardware keyboard IRQ counters before and
 * after the 250ms stillness window so both X11 and Hyprland abort on user
 * keyboard input in addition to cursor movement.
 */
export async function probeLinuxKeyboardSnapshot({
  sessionType,
  env = process.env,
  execImpl = execProbe,
  readFileImpl = readFileSync,
} = {}) {
  const parts = [];
  let active = false;

  if (sessionType === "x11") {
    const idle = await execImpl("xprintidle", [], 1000, env);
    if (idle.ok && /^\d+$/.test(idle.stdout) && Number(idle.stdout) < 350) {
      active = true;
    }
    const list = await execImpl("xinput", ["list", "--short"], 1200, env);
    if (list.ok) {
      const kbdIds = [];
      for (const line of list.stdout.split(/\r?\n/)) {
        if (!/keyboard/i.test(line) || /virtual core|xtest/i.test(line)) continue;
        const m = line.match(/\bid=(\d+)\b/);
        if (m) kbdIds.push(m[1]);
      }
      for (const id of kbdIds.slice(0, 4)) {
        const st = await execImpl("xinput", ["query-state", id], 1000, env);
        if (!st.ok) continue;
        if (/key\[\d+\]=down/i.test(st.stdout)) active = true;
        parts.push(`xinput:${id}:${st.stdout}`);
      }
    }
  } else if (sessionType === "hyprland") {
    const devs = await execImpl("hyprctl", ["devices", "-j"], 1500, env);
    if (devs.ok) {
      try {
        const parsed = JSON.parse(devs.stdout);
        const kbds = Array.isArray(parsed?.keyboards) ? parsed.keyboards : [];
        for (const k of kbds) {
          if (k?.pressed || (Array.isArray(k?.pressedKeys) && k.pressedKeys.length > 0)) active = true;
          parts.push(`hyprkbd:${k?.name}:${k?.active_keymap}:${k?.capsLock}:${k?.numLock}:${JSON.stringify(k?.pressedKeys ?? [])}`);
        }
      } catch {}
    }
  }

  try {
    const irqs = String(readFileImpl("/proc/interrupts", "utf8") ?? "");
    const kbdIrqs = irqs
      .split(/\r?\n/)
      .filter((line) => /i8042|keyboard|atkbd|hid/i.test(line))
      .join("|");
    if (kbdIrqs) parts.push(`irq:${kbdIrqs}`);
  } catch {}

  return { active, snapshot: parts.join("\n") };
}

export async function runLinuxOpenskyHelper({
  action,
  spec,
  projectHint,
  text,
  sessionType,
  env = process.env,
  timeoutMs = 10_000,
  execImpl = execProbe,
  readFileImpl = readFileSync,
  stillnessMs = 250,
} = {}) {
  if (sessionType === "hyprland") {
    const clientsRes = await execImpl("hyprctl", ["clients", "-j"], timeoutMs, env);
    if (!clientsRes.ok) return { ok: false, reason: "helper_error", detail: clientsRes.stderr || "hyprctl clients failed" };
    let clients = [];
    try {
      clients = JSON.parse(clientsRes.stdout);
    } catch {
      return { ok: false, reason: "bad_helper_json", detail: "Invalid JSON from hyprctl clients" };
    }
    const candidates = clients
      .filter((c) => c?.pid && c?.address && (c?.title || c?.class))
      .map((c) => ({
        pid: Number(c.pid),
        windowId: String(c.address),
        processName: String(c.class || c.initialClass || ""),
        windowTitle: String(c.title || c.class || ""),
      }));
    const best = selectAllowedWindow(candidates, spec, projectHint);
    if (!best) return { ok: false, found: false, reason: "window_not_found" };
    if (action === "dry-run") {
      return { ok: true, found: true, mode: "dry-run", ...best, composerFound: true };
    }
    const kbd1 = await probeLinuxKeyboardSnapshot({ sessionType, env, execImpl, readFileImpl });
    if (kbd1.active) {
      return { ok: false, found: true, deferred: true, mode: "drive", reason: "user_input_active", detail: "Deferred Opensky wake because user keyboard is active on Hyprland." };
    }
    const c1 = await execImpl("hyprctl", ["cursorpos"], 1500, env);
    await new Promise((r) => setTimeout(r, stillnessMs));
    const c2 = await execImpl("hyprctl", ["cursorpos"], 1500, env);
    const kbd2 = await probeLinuxKeyboardSnapshot({ sessionType, env, execImpl, readFileImpl });
    if ((c1.ok && c2.ok && c1.stdout !== c2.stdout) || kbd2.active || (kbd1.snapshot && kbd2.snapshot && kbd1.snapshot !== kbd2.snapshot)) {
      return { ok: false, found: true, deferred: true, mode: "drive", reason: "user_input_active", detail: "Deferred Opensky wake because cursor or keyboard moved on Hyprland." };
    }
    await execImpl("hyprctl", ["dispatch", "focuswindow", `address:${best.windowId}`], 2000, env);
    const verifyHyprSameTarget = async () => {
      const activeRes = await execImpl("hyprctl", ["activewindow", "-j"], 2000, env);
      if (!activeRes.ok) return false;
      try {
        const active = JSON.parse(activeRes.stdout);
        return (
          Number(active?.pid) === best.pid &&
          String(active?.address || "").trim().toLowerCase() === String(best.windowId).trim().toLowerCase()
        );
      } catch {
        return false;
      }
    };
    if (!(await verifyHyprSameTarget())) {
      return { ok: false, found: true, mode: "drive", reason: "same_target_failed", detail: "Target Hyprland window address + PID did not hold focus." };
    }
    const typed = await execImpl("wtype", [text], timeoutMs, env);
    if (!typed.ok) return { ok: false, found: true, mode: "drive", reason: "helper_error", detail: typed.stderr || "wtype failed" };
    await new Promise((r) => setTimeout(r, Math.min(45, stillnessMs)));
    if (!(await verifyHyprSameTarget())) {
      return { ok: false, found: true, mode: "drive", submitted: false, reason: "same_target_failed", detail: "Target Hyprland window address + PID lost focus before Return." };
    }
    const entered = await execImpl("wtype", ["-k", "Return"], 2000, env);
    if (!entered.ok) return { ok: false, found: true, mode: "drive", submitted: false, reason: "helper_error", detail: entered.stderr || "wtype Return failed" };
    return { ok: true, found: true, mode: "drive", submitted: true, pointerFlown: true, ...best, detail: "Delivered safe wake line via Hyprland Opensky control" };
  }

  if (sessionType === "x11") {
    const search = await execImpl("xdotool", ["search", "--onlyvisible", "--name", "."], timeoutMs, env);
    if (!search.ok) return { ok: false, found: false, reason: "window_not_found" };
    const ids = search.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 60);
    const candidates = [];
    for (const id of ids) {
      const pidRes = await execImpl("xdotool", ["getwindowpid", id], 1500, env);
      const nameRes = await execImpl("xdotool", ["getwindowname", id], 1500, env);
      if (!pidRes.ok || !nameRes.ok) continue;
      const pid = Number(pidRes.stdout);
      let comm = "";
      try {
        comm = String(readFileImpl(`/proc/${pid}/comm`, "utf8") ?? "").trim();
      } catch {}
      if (!comm) continue;
      candidates.push({ pid, windowId: id, processName: comm, windowTitle: nameRes.stdout });
    }
    const best = selectAllowedWindow(candidates, spec, projectHint);
    if (!best) return { ok: false, found: false, reason: "window_not_found" };
    if (action === "dry-run") {
      return { ok: true, found: true, mode: "dry-run", ...best, composerFound: true };
    }
    const kbd1 = await probeLinuxKeyboardSnapshot({ sessionType, env, execImpl, readFileImpl });
    if (kbd1.active) {
      return { ok: false, found: true, deferred: true, mode: "drive", reason: "user_input_active", detail: "Deferred Opensky wake because X11 keyboard is active." };
    }
    const m1 = await execImpl("xdotool", ["getmouselocation"], 1500, env);
    await new Promise((r) => setTimeout(r, stillnessMs));
    const m2 = await execImpl("xdotool", ["getmouselocation"], 1500, env);
    const kbd2 = await probeLinuxKeyboardSnapshot({ sessionType, env, execImpl, readFileImpl });
    if ((m1.ok && m2.ok && m1.stdout !== m2.stdout) || kbd2.active || (kbd1.snapshot && kbd2.snapshot && kbd1.snapshot !== kbd2.snapshot)) {
      return { ok: false, found: true, deferred: true, mode: "drive", reason: "user_input_active", detail: "Deferred Opensky wake because X11 mouse or keyboard moved." };
    }
    await execImpl("xdotool", ["windowactivate", "--sync", best.windowId], 2500, env);
    const verifyX11SameTarget = async () => {
      const activeId = await execImpl("xdotool", ["getactivewindow"], 1500, env);
      const activePid = activeId.ok ? await execImpl("xdotool", ["getwindowpid", activeId.stdout], 1500, env) : { ok: false };
      return Boolean(activeId.ok && activeId.stdout === best.windowId && Number(activePid.stdout) === best.pid);
    };
    if (!(await verifyX11SameTarget())) {
      return { ok: false, found: true, mode: "drive", reason: "same_target_failed", detail: "Target X11 window ID + PID did not match active window." };
    }
    const typed = await execImpl("xdotool", ["type", "--clearmodifiers", "--delay", "8", "--window", best.windowId, text], timeoutMs, env);
    if (!typed.ok) return { ok: false, found: true, mode: "drive", reason: "helper_error", detail: typed.stderr || "xdotool type failed" };
    await new Promise((r) => setTimeout(r, Math.min(45, stillnessMs)));
    if (!(await verifyX11SameTarget())) {
      return { ok: false, found: true, mode: "drive", submitted: false, reason: "same_target_failed", detail: "Target X11 window ID + PID lost focus before Return." };
    }
    const entered = await execImpl("xdotool", ["key", "--window", best.windowId, "Return"], 2000, env);
    if (!entered.ok) return { ok: false, found: true, mode: "drive", submitted: false, reason: "helper_error", detail: entered.stderr || "xdotool Return failed" };
    return { ok: true, found: true, mode: "drive", submitted: true, pointerFlown: true, ...best, detail: "Delivered safe wake line via X11 Opensky control" };
  }

  return {
    ok: false,
    found: false,
    reason: "portal_session_inactive",
    detail: "GNOME Wayland portal session is ready for Opensky desktop control; start Opensky desktop app to attach active portal stream.",
  };
}

/**
 * Execute a SkyWake 1.0 wake through Opensky across Windows, macOS, and Linux.
 *
 * Rules:
 *   - Never invokes `opensky-cli`.
 *   - If Opensky is not installed, returns `reason: "opensky_not_installed"` so
 *     `lib/wake.mjs` can fall back to Win32 SkyWake on `win32` or fail honestly
 *     with `opensky_required` on `darwin`/`linux`.
 *   - If any OS privilege is off, refuses live typing and stays `dry-run` safe
 *     with `missingPrivileges` reported for `#team`.
 */
export async function wakeViaOpensky({
  agent,
  ide,
  projectHint = "",
  text = null,
  mode = "drive",
  platform = process.platform,
  home = homedir(),
  env = process.env,
  opensky = null,
  probeRunner = null,
  runner = null,
  timeoutMs = 10_000,
} = {}) {
  if (mode === "off") {
    return { ok: false, tier: "opensky", connector: OPENSKY_CONNECTOR, mode: "off", reason: "disabled", detail: "Opensky wake is off." };
  }
  if (!OPENSKY_MODES.includes(mode)) throw new Error(`Invalid Opensky mode "${mode}".`);

  const spec = openskyTargetSpecFor(ide, agent);
  if (!spec) {
    return {
      ok: false,
      tier: "opensky",
      connector: OPENSKY_CONNECTOR,
      mode,
      reason: "unlisted_ide",
      detail: `SkyWake 1.0 only targets allowlisted IDE windows; "${ide || agent}" is not in the allowlist.`,
    };
  }

  const runtime = opensky ?? findOpenskyRuntime({ home, env, platform });
  const privileges = await probeSkyWakePrivileges({ platform, home, env, opensky: runtime, probeRunner });

  if (!runtime.available) {
    return {
      ok: false,
      installed: false,
      tier: "opensky",
      connector: OPENSKY_CONNECTOR,
      platform,
      osLabel: osLabelFor(platform),
      mode,
      privileges,
      missingPrivileges: privileges.missing,
      reason: "opensky_not_installed",
      detail:
        platform === "win32"
          ? "Opensky is not installed; Windows SkyWake fallback will be used."
          : `SkyWake 1.0 on ${osLabelFor(platform)} requires Opensky (https://github.com/saadkamal/opensky).`,
    };
  }

  const safeText = buildSafeWakeText(agent, text);
  const startedMs = Date.now();
  const execRunner = runner ?? ((opts) => defaultOpenskyRunner({ ...opts, platform, env }));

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
    if (requestedMode === "drive") {
      const winId = String(res.windowId ?? "").trim();
      const pidNum = Number(res.pid ?? 0);
      const synthesizedId = `${String(res.processName ?? "").trim()}:${pidNum}`.toLowerCase();
      if (!winId || !(pidNum > 0) || winId.toLowerCase() === synthesizedId || winId === String(pidNum)) {
        return {
          ok: false,
          found: true,
          submitted: false,
          mode: requestedMode,
          reason: "same_target_failed",
          detail: "Refused drive result lacking distinct OS windowId + PID sameTarget identity.",
        };
      }
    }
    return res;
  };

  // If a required OS privilege is off, wake MUST stay dry-run and report missing privileges!
  if (!privileges.ok) {
    let probeWindow = null;
    if (runner) {
      try {
        probeWindow = guardProcess(await execRunner({ action: "dry-run", spec, projectHint, text: "", timeoutMs }), "dry-run");
      } catch {}
    }
    return {
      ...(probeWindow && typeof probeWindow === "object" ? probeWindow : {}),
      ok: false,
      installed: true,
      tier: "dry-run",
      connector: OPENSKY_CONNECTOR,
      platform,
      osLabel: osLabelFor(platform),
      dryRun: true,
      dryRunOnly: true,
      mode: "dry-run",
      privileges,
      missingPrivileges: privileges.missing,
      reason: "missing_privilege",
      detail: privileges.remediation || `Missing OS privileges for SkyWake 1.0: ${privileges.missing.join(", ")}`,
      durationMs: Date.now() - startedMs,
    };
  }

  if (mode === "dry-run") {
    const dry = guardProcess(await execRunner({ action: "dry-run", spec, projectHint, text: "", timeoutMs }), "dry-run");
    return {
      ...dry,
      installed: true,
      tier: "opensky",
      connector: OPENSKY_CONNECTOR,
      platform,
      osLabel: osLabelFor(platform),
      dryRun: true,
      privileges,
      missingPrivileges: [],
      durationMs: Date.now() - startedMs,
    };
  }

  const driven = guardProcess(await execRunner({ action: "drive", spec, projectHint, text: safeText, timeoutMs }), "drive");
  return {
    ...driven,
    installed: true,
    tier: "opensky",
    connector: OPENSKY_CONNECTOR,
    platform,
    osLabel: osLabelFor(platform),
    privileges,
    missingPrivileges: [],
    durationMs: Date.now() - startedMs,
  };
}
