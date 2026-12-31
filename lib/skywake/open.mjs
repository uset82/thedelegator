import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import timers from "node:timers/promises";
import { createOnce, fileKey, readJson, stateDir, writeJson } from "../store.mjs";
import { TARGETS, windowOf } from "./targets.mjs";

// Windows fallback, macOS application name, Linux desktop entry or command.
// Only these constants and local installation directories supply executables.
const programs = {
  stepcode: ["StepCode", "StepCode", "stepcode"],
  zcode: ["ZCode", "ZCode", "zcode"],
  vscode: ["Code", "Visual Studio Code", "code"],
  cursor: ["Cursor", "Cursor", "cursor"],
  dsh: ["DeepSeek Harness", "DeepSeek Harness", "dsh"],
  kavun: ["Kavun Code", "Kavun Code", "Kavun Code"],
  workbuddy: ["WorkBuddyAI-app", "WorkBuddy", "workbuddy"],
  codex: ["shell:AppsFolder\\OpenAI.Codex_2p2nqsd0c76g0!App", "Codex", "codex"],
  opencode: ["OpenCode", "OpenCode", "opencode"],
  antigravity: ["Antigravity IDE", "Antigravity IDE", "antigravity"],
  claude_code: ["Claude", "Claude", "claude"],
};

const installed = (path) => {
  try { return statSync(path).isFile(); } catch { return false; }
};

export function programFor(id, platform = process.platform, env = process.env) {
  if (!Object.hasOwn(programs, id)) return null;
  const [name, mac, linux] = programs[id];
  if (platform === "darwin") return mac;
  if (platform === "linux") return linux;
  if (platform !== "win32") return null;
  if (id === "stepcode" || id === "zcode") {
    const path = join(env.ProgramFiles || "C:\\Program Files", name, name + ".exe");
    return installed(path) ? path : name;
  }
  if (!env.LOCALAPPDATA) return name;
  const base = join(env.LOCALAPPDATA, "Programs");
  if (id === "workbuddy") {
    const dir = join(base, "WorkBuddyAI", "versions");
    try {
      const versions = readdirSync(dir).filter(v => /^\d+(\.\d+)*$/.test(v))
        .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
      return versions.map(v => join(dir, v, name + ".exe")).find(installed) ?? name;
    } catch { return name; }
  }
  const folder = { vscode: "Microsoft VS Code", cursor: "cursor", dsh: "DeepSeek Harness", kavun: "Kavun Code" }[id];
  if (!folder) return name;
  const path = join(base, folder, name + ".exe");
  return installed(path) ? path : name;
}

const closed = detail => ({ reason: "window_closed", detail });
// A start already in progress must not trigger the reserve connector.
const pendingStart = detail => ({ ...closed(detail), pending: true });
const cooldown = 15 * 60_000;

function reserve(ctx, agent, at) {
  const file = join(stateDir(ctx), "supervision", "skywake", "opened", fileKey(agent) + ".json");
  // Serialize the read and write across CLI and hub processes, never the wait.
  const lock = file + ".lock";
  const pending = readJson(lock)?.at;
  if (Number.isFinite(pending) && at - pending >= cooldown) rmSync(lock, { force: true });
  if (!createOnce(lock, { at })) return pendingStart("Another start is in progress. Check the IDE window.");
  try {
    const last = readJson(file)?.at;
    if (Number.isFinite(last) && at - last < cooldown) {
      return pendingStart("It was started at " + new Date(last).toTimeString().slice(0, 5) + " and shows no window yet.");
    }
    writeJson(file, { at });
    return null;
  } finally {
    rmSync(lock, { force: true });
  }
}

export async function openIde({ ctx, agent, target, project, windows = [], ask, now = Date.now, signal }) {
  const stopped = { reason: "stopped", detail: "Opening was stopped. Check the IDE window." };
  if (signal?.aborted) return stopped;
  const program = programFor(target.id);
  if (!program) return closed("No program is known for this IDE. Open it manually.");
  const ide = TARGETS[target.id];
  const existing = windowOf(windows, ide, project);
  if (existing) return { win: existing };
  const clock = () => new Date(typeof now === "function" ? now() : now).getTime();
  try {
    const denied = reserve(ctx, agent, clock());
    if (denied) return denied;
  } catch {
    return closed("The start time could not be saved. Open the IDE manually.");
  }

  // An adapter may not itself observe the signal while waiting for a reply.
  let cancel;
  const aborted = new Promise(resolve => { cancel = () => resolve(null); });
  signal?.addEventListener("abort", cancel, { once: true });
  const request = (job, timeoutMs) => Promise.race([ask(job, { timeoutMs }), aborted]);
  try {
    // A project in the window title doesn't imply support for a folder argument.
    const folder = ["vscode", "cursor", "antigravity"].includes(target.id) ? ctx.repoRoot : null;
    const result = await request({ mode: "open", program, args: [], target: folder, waitMs: 40000 }, 45000);
    if (signal?.aborted) return stopped;
    const missing = /^(?:program not found\b|no program named .+ is installed\.?$|the program .+ was not found\.?$)/i;
    if (!result?.started && missing.test(result?.detail ?? "")) {
      return closed(ide.label + " was not found. Check that it is installed.");
    }
    const start = clock();
    const end = start + 40000;
    for (let i = 1; i <= 40; i++) {
      const delay = start + i * 1000 - clock();
      if (delay > 0) await timers.setTimeout(Math.min(delay, 1000), undefined, { signal });
      const left = end - clock();
      if (left < 0 || signal?.aborted) break;
      const list = await request({ mode: "windows" }, Math.max(1, Math.min(1000, left)));
      if (signal?.aborted) return stopped;
      const win = list?.ok !== false && windowOf(list?.windows ?? [], ide, project);
      if (win) return { win };
    }
    if (signal?.aborted) return stopped;
    if (target.id === "stepcode") {
      return closed("StepCode runs, but it shows no window. Click its icon beside the clock.");
    }
  } catch {
    if (signal?.aborted) return stopped;
    return closed(ide.label + " could not be started. Open it manually.");
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
  return closed(ide.label + " shows no window for this project. Open the project there.");
}
