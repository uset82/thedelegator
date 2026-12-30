/**
 * SkyWake 2.0 Linux hands (`lib/skywake/linux/index.mjs`).
 *
 * The helper is `skywake.py` (Python 3, run with -I -u): one JSON line in, one
 * JSON line out. `portal.py` carries the GNOME front way. status() reads only:
 * it runs the helper's status job and maps the answer to the agreement's shape.
 *
 * Adapted from opensky/controls/linux.js (MIT, Copyright (c) 2026 Saad Kamal
 * and Opensky contributors) and cua-driver/linux (MIT, Copyright (c) 2026 Cua
 * AI, Inc.). See ../LICENSES.txt.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "skywake.py");

export const system = "linux";

async function runProgram(command, args, options) {
  const mod = await import("../run.mjs");
  return mod.runProgram(command, args, options);
}

const missingOf = (list) =>
  (Array.isArray(list) ? list : [])
    .filter((m) => m && typeof m === "object")
    .map((m) => ({ id: String(m.id ?? "missing"), say: String(m.say ?? ""), fix: String(m.fix ?? "") }));

/** Can this PC fly now? Reads only: moves nothing, opens nothing, asks for nothing. */
export async function status({ run = null, env = process.env, timeoutMs = 8000 } = {}) {
  const runImpl = typeof run === "function" ? run : runProgram;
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
      const got = JSON.parse(lines[i]);
      if (got && typeof got === "object") {
        answer = got;
        break;
      }
    } catch {}
  }
  if (!answer) {
    const why = res?.timedOut
      ? "The Linux helper timed out."
      : String(res?.stderr ?? "").trim() || "The Linux helper gave no answer.";
    return {
      ready: false,
      display: "none",
      ways: [],
      missing: [
        {
          id: "helper_failed",
          say: "SkyWake's Linux helper could not start.",
          fix: `Check python3 and run: node bin/delegator.mjs skywake status. (${why.slice(0, 120)})`,
        },
      ],
    };
  }
  const display = typeof answer.display === "string" && answer.display ? answer.display : "none";
  const missing = missingOf(answer.missing);
  return {
    ready: answer.ready === true && display !== "none" && missing.length === 0,
    display,
    ways: Array.isArray(answer.ways) ? answer.ways.filter((w) => typeof w === "string") : [],
    missing: missing.length || answer.ready === true ? missing : [{ id: "not_ready", say: "SkyWake isn't ready on this Linux PC.", fix: "Run: node bin/delegator.mjs skywake status" }],
  };
}

/** How to start the helper. Starts nothing itself. */
export function helper({ env = process.env } = {}) {
  return {
    command: "python3",
    args: ["-I", "-u", SCRIPT],
    env: {},
  };
}
