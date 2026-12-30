/**
 * SkyWake 2.0 Windows hands (`lib/skywake/windows/index.mjs`).
 *
 * Adaptive sources:
 *   - opensky/controls/windows-helper.cs (MIT, Copyright (c) 2026 Saad Kamal and Opensky contributors)
 *   - cua-driver/windows/* (MIT, Copyright (c) 2026 Cua AI, Inc.)
 *   - nimwing/overlay.py (MIT, Copyright (c) 2026 Freefall contributors)
 *   - localdive (Apache-2.0) for the `front` wake path
 */

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "skywake.ps1");

export const system = "windows";

function fallbackRun(command, args, { input = "", env = process.env, timeoutMs = 8000, signal = null } = {}) {
  return new Promise((resolveRun) => {
    const started = Date.now();
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({ code: code ?? null, stdout, stderr, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {}
      finish(null);
    }, Math.max(1, Number(timeoutMs) || 8000));
    if (signal) {
      const abort = () => {
        try {
          child.kill();
        } catch {}
        finish(null);
      };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", (err) => {
      stderr += String(err?.message ?? err);
      finish(null);
    });
    child.on("exit", (code) => finish(code));
    try {
      child.stdin.end(String(input ?? ""));
    } catch {}
    started;
  });
}

async function runProgram(command, args, options) {
  try {
    const mod = await import("../run.mjs");
    if (typeof mod.runProgram === "function") return mod.runProgram(command, args, options);
  } catch {}
  return fallbackRun(command, args, options);
}

/** Can this PC fly now? Reads only: moves nothing, opens nothing, asks for nothing. */
export async function status({ run = null, env = process.env, timeoutMs = 8000 } = {}) {
  const customRun = typeof run === "function";
  if (!customRun && process.platform !== "win32") {
    return {
      ready: false,
      display: "none",
      ways: [],
      missing: [
        {
          id: "not_windows",
          say: "SkyWake's Windows hands only run on Windows.",
          fix: "Run TheDelegator on Windows to use the Windows hands.",
        },
      ],
    };
  }
  const runImpl = customRun ? run : runProgram;
  const h = helper({ env });
  const job = JSON.stringify({ v: 2, id: "status", mode: "status" }) + "\n";
  let res;
  try {
    res = await runImpl(h.command, h.args, { input: job, env: { ...(env ?? {}) }, timeoutMs });
  } catch (err) {
    res = { code: null, stdout: "", stderr: String(err?.message ?? err), timedOut: false };
  }
  const lines = String(res?.stdout ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let answer = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      answer = JSON.parse(lines[i]);
      break;
    } catch {}
  }
  if (!answer || typeof answer !== "object") {
    const why = res?.timedOut
      ? "The Windows helper timed out."
      : String(res?.stderr ?? "").trim() || "The Windows helper gave no answer.";
    return {
      ready: false,
      display: "windows",
      ways: [],
      missing: [
        {
          id: "helper_failed",
          say: "SkyWake's Windows helper could not start.",
          fix: `Check Windows PowerShell 5 and run: node bin/delegator.mjs skywake status. (${why.slice(0, 120)})`,
        },
      ],
    };
  }
  return {
    ready: Boolean(answer.ready ?? answer.ok),
    display: typeof answer.display === "string" && answer.display ? answer.display : "windows",
    ways: Array.isArray(answer.ways) ? answer.ways.filter((w) => typeof w === "string") : [],
    missing: Array.isArray(answer.missing)
      ? answer.missing
          .filter((m) => m && typeof m === "object")
          .map((m) => ({ id: String(m.id ?? "missing"), say: String(m.say ?? ""), fix: String(m.fix ?? "") }))
      : [],
  };
}

/** How to start the helper. Starts nothing itself. */
export function helper({ env = process.env } = {}) {
  const root = String(env?.SystemRoot || env?.WINDIR || "C:\\Windows").replace(/[\\/]+$/, "");
  return {
    command: `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-STA", "-File", SCRIPT],
    env: {},
  };
}
