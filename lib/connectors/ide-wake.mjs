/**
 * Tier-2 Pure-Code IDE Wake Connectors (`lib/connectors/ide-wake.mjs`).
 *
 * Wakes an idle IDE purely via its native localhost RPC or session-resuming CLI
 * before touching any desktop window:
 *   - OpenCode: localhost HTTP `/session/:id/prompt_async` (`opencode serve`) or `opencode run --session <id>`
 *   - WorkBuddy / CodeBuddy: session discovery in `~/.workbuddy-ai/projects/<slug>/*.jsonl` + `codebuddy --resume <id> -p`
 *   - ZCode: read-only SQLite session discovery in `~/.zcode/cli/db/db.sqlite` + `zcode.cjs` / `zcode --resume <id> -p`
 *   - Claude Code: `claude --resume <id> -p`
 *   - Codex: `codex-app-server` JSON-RPC connector
 */

import { spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readWindows } from "../presence.mjs";
import { resolveWorktree } from "../worktree-layout.mjs";

const require = createRequire(import.meta.url);

export const PURE_CODE_CONNECTOR = "pure-code";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;

const canonical = (p, platform = process.platform) =>
  platform === "win32" ? resolve(String(p)).replace(/^\\\\\?\\/, "").toLowerCase() : resolve(String(p));

const projectSlug = (p) => String(p).replace(/[\\/:]+/g, "-");

function allowedRoots(repoRoot, manifest = {}, platform = process.platform) {
  const roots = new Set([canonical(repoRoot, platform)]);
  for (const cfg of Object.values(manifest?.agents ?? {})) {
    if (!cfg?.worktree) continue;
    try {
      roots.add(canonical(resolveWorktree(repoRoot, manifest, cfg), platform));
    } catch {}
  }
  return roots;
}

function findInPath(names, { env = process.env, platform = process.platform } = {}) {
  const rawPath = env.PATH ?? env.Path ?? "";
  const dirs = rawPath.split(delimiter).map((d) => d.trim()).filter(Boolean);
  const exts = platform === "win32"
    ? (env.PATHEXT ? env.PATHEXT.split(";").filter(Boolean) : [".exe", ".cmd", ".bat", ".ps1"])
    : [""];
  for (const base of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = join(dir, base.endsWith(ext) && ext ? base : `${base}${ext}`);
        try {
          if (existsSync(candidate) && lstatSync(candidate).isFile()) return candidate;
        } catch {}
      }
    }
  }
  return null;
}

function firstExistingFile(paths) {
  for (const p of paths) {
    if (!p) continue;
    try {
      if (existsSync(p) && lstatSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}

/**
 * Discover installed CLI binaries or embedded Node scripts for an IDE without
 * running any external subprocess.
 */
export function discoverIdeRuntime(ide, { home = homedir(), env = process.env, platform = process.platform } = {}) {
  const localApp = env.LOCALAPPDATA || join(home, "AppData", "Local");
  const roamingApp = env.APPDATA || join(home, "AppData", "Roaming");
  const progFiles = env.ProgramFiles || "C:\\Program Files";

  switch (ide) {
    case "opencode": {
      const binary =
        findInPath(["opencode"], { env, platform }) ??
        firstExistingFile([
          join(localApp, "Programs", "opencode", "opencode.exe"),
          join(home, ".opencode", "bin", platform === "win32" ? "opencode.exe" : "opencode"),
          join(roamingApp, "npm", platform === "win32" ? "opencode.cmd" : "opencode"),
          join(home, ".bun", "bin", platform === "win32" ? "opencode.exe" : "opencode"),
        ]);
      return { ide, binary, script: null };
    }
    case "workbuddy": {
      const binary =
        findInPath(["codebuddy", "workbuddy"], { env, platform }) ??
        firstExistingFile([
          join(roamingApp, "npm", platform === "win32" ? "codebuddy.cmd" : "codebuddy"),
          join(roamingApp, "npm", platform === "win32" ? "workbuddy.cmd" : "workbuddy"),
          join(localApp, "Programs", "WorkBuddy", "resources", "app", "bin", platform === "win32" ? "codebuddy.cmd" : "codebuddy"),
          join(localApp, "Programs", "CodeBuddy", "resources", "app", "bin", platform === "win32" ? "codebuddy.cmd" : "codebuddy"),
        ]);
      return { ide, binary, script: null };
    }
    case "zcode": {
      const binary =
        findInPath(["zcode", "zc"], { env, platform }) ??
        firstExistingFile([
          join(roamingApp, "npm", platform === "win32" ? "zcode.cmd" : "zcode"),
          join(home, ".zcode", "bin", platform === "win32" ? "zcode.exe" : "zcode"),
        ]);
      const script = firstExistingFile([
        join(localApp, "Programs", "ZCode", "resources", "glm", "zcode.cjs"),
        join(progFiles, "ZCode", "resources", "glm", "zcode.cjs"),
        "/opt/ZCode/resources/glm/zcode.cjs",
        "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
      ]);
      return { ide, binary, script };
    }
    case "claude_code": {
      const binary =
        findInPath(["claude"], { env, platform }) ??
        firstExistingFile([
          join(home, ".local", "bin", platform === "win32" ? "claude.exe" : "claude"),
          join(roamingApp, "npm", platform === "win32" ? "claude.cmd" : "claude"),
        ]);
      return { ide, binary, script: null };
    }
    case "codex": {
      const binary =
        findInPath(["codex"], { env, platform }) ??
        firstExistingFile([join(roamingApp, "npm", platform === "win32" ? "codex.cmd" : "codex")]);
      return { ide, binary, script: null };
    }
    default:
      return { ide, binary: null, script: null };
  }
}

function discoverWorkBuddySession(repoRoot, manifest, { home = homedir(), platform = process.platform, workbuddyDir = null } = {}) {
  const baseDir = workbuddyDir ?? join(home, ".workbuddy-ai", "projects");
  const roots = allowedRoots(repoRoot, manifest, platform);
  const slugs = new Set([...roots].map((r) => (platform === "win32" ? projectSlug(r).toLowerCase() : projectSlug(r))));
  let candidates = [];
  try {
    for (const dir of readdirSync(baseDir, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const dirKey = platform === "win32" ? dir.name.toLowerCase() : dir.name;
      if (!slugs.has(dirKey)) continue;
      const folder = join(baseDir, dir.name);
      for (const f of readdirSync(folder, { withFileTypes: true })) {
        if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
        const abs = join(folder, f.name);
        const st = lstatSync(abs, { throwIfNoEntry: false });
        if (st?.isFile() && st.size > 0 && st.size <= 32 * 1024 * 1024) {
          candidates.push({ abs, mtimeMs: st.mtimeMs });
        }
      }
    }
  } catch {
    return null;
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const { abs } of candidates.slice(0, 6)) {
    try {
      const lines = readFileSync(abs, "utf8").trim().split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i]) continue;
        const row = JSON.parse(lines[i]);
        if (row?.cwd && isAbsolute(row.cwd) && roots.has(canonical(row.cwd, platform)) && SESSION_ID_RE.test(String(row.sessionId ?? ""))) {
          return String(row.sessionId);
        }
      }
    } catch {}
  }
  return null;
}

function discoverZCodeSession(repoRoot, manifest, { home = homedir(), platform = process.platform, zcodeDb = null } = {}) {
  const dbFile = resolve(zcodeDb ?? join(home, ".zcode", "cli", "db", "db.sqlite"));
  const st = lstatSync(dbFile, { throwIfNoEntry: false });
  if (!st?.isFile() || st.nlink !== 1) return null;
  const wal = lstatSync(`${dbFile}-wal`, { throwIfNoEntry: false });
  const shm = lstatSync(`${dbFile}-shm`, { throwIfNoEntry: false });
  if ((wal || shm) && !(wal?.isFile() && shm?.isFile())) return null;
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch {
    return null;
  }
  const uri = pathToFileURL(dbFile);
  uri.search = wal ? "?mode=ro" : "?mode=ro&immutable=1";
  const roots = allowedRoots(repoRoot, manifest, platform);
  const db = new DatabaseSync(uri.href, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN");
    const rows = db.prepare("SELECT id, directory, owner_project_path, rowid FROM session ORDER BY rowid DESC LIMIT 50").all();
    for (const r of rows) {
      if (!SESSION_ID_RE.test(String(r?.id ?? ""))) continue;
      const dirOk = typeof r.directory === "string" && isAbsolute(r.directory) && roots.has(canonical(r.directory, platform));
      const ownerOk = r.owner_project_path == null || (typeof r.owner_project_path === "string" && isAbsolute(r.owner_project_path) && roots.has(canonical(r.owner_project_path, platform)));
      if (dirOk && ownerOk) return String(r.id);
    }
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {}
  }
  return null;
}

function safeLoopbackServerUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if ((u.protocol !== "http:" && u.protocol !== "https:") || !LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * Resolve the best known session ID and loopback server URL for an agent on this project.
 */
export function resolveIdeSession(ctx, agent, ide, opts = {}) {
  const { repoRoot, manifest = {} } = ctx;
  const explicit = typeof opts.threadId === "string" && opts.threadId.trim() && opts.threadId.trim() !== "auto" ? opts.threadId.trim() : null;
  const windows = readWindows(ctx, agent);
  const hookWin = windows.find((w) => w.session && SESSION_ID_RE.test(String(w.session)));
  const serverUrl = safeLoopbackServerUrl(opts.serverUrl ?? windows.find((w) => w.serverUrl)?.serverUrl ?? null);

  if (explicit && SESSION_ID_RE.test(explicit)) return { sessionId: explicit, source: "consent", serverUrl };
  if (hookWin) return { sessionId: String(hookWin.session), source: "hook-window", serverUrl };
  if (ide === "workbuddy") {
    const wb = discoverWorkBuddySession(repoRoot, manifest, opts);
    if (wb) return { sessionId: wb, source: "workbuddy-jsonl", serverUrl: null };
  }
  if (ide === "zcode") {
    const zc = discoverZCodeSession(repoRoot, manifest, opts);
    if (zc) return { sessionId: zc, source: "zcode-sqlite", serverUrl: null };
  }
  return { sessionId: null, source: null, serverUrl };
}

function quoteCmdArg(arg) {
  const s = String(arg ?? "");
  // Double-quote and escape cmd.exe metacharacters (% -> ^%, " -> "") safely with /s /c.
  return `"${s.replaceAll('"', '""').replaceAll("%", "^%")}"`;
}

/** Build a safe win32 .cmd/.bat invocation without shell:true so metacharacters (& | > % ^) cannot execute. */
export function buildCmdShellInvocation(command, args = [], env = process.env) {
  const comspec = env?.ComSpec || env?.COMSPEC || "cmd.exe";
  const line = `"${quoteCmdArg(command)}${args.length ? ` ${args.map(quoteCmdArg).join(" ")}` : ""}"`;
  return { command: comspec, args: ["/d", "/s", "/c", line], shell: false };
}

function spawnDetachedTurn({ command, args, cwd, env = process.env, spawnImpl = spawn, timeoutMs = 60 * 60_000, onExit = null }) {
  const isCmdShim = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
  const spec = isCmdShim ? buildCmdShellInvocation(command, args, env) : { command, args, shell: false };
  const child = spawnImpl(spec.command, spec.args, {
    cwd,
    env: { ...env, DELEGATOR_LISTEN: "0", DELEGATOR_WAKE_SUBPROCESS: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    shell: spec.shell,
    windowsHide: true,
    ...(isCmdShim ? { windowsVerbatimArguments: true } : {}),
  });

  return new Promise((resolveStart, rejectStart) => {
    let settled = false;
    let earlyStderr = "";
    child.stderr?.on("data", (d) => {
      if (earlyStderr.length < 1024) earlyStderr += String(d);
    });
    const lifeTimer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
    }, timeoutMs);
    lifeTimer.unref?.();

    const settleOk = () => {
      if (settled) return;
      settled = true;
      resolveStart({ pid: child.pid ?? null, child });
    };

    child.once("error", (err) => {
      clearTimeout(lifeTimer);
      onExit?.({ code: null, error: err.message });
      if (!settled) {
        settled = true;
        rejectStart(err);
      }
    });

    child.once("exit", (code, signal) => {
      clearTimeout(lifeTimer);
      onExit?.({ code, signal });
      if (!settled) {
        settled = true;
        if (code === 0) resolveStart({ pid: child.pid ?? null, completedImmediately: true });
        else rejectStart(new Error(`exited immediately (${code ?? signal})${earlyStderr.trim() ? `: ${earlyStderr.trim().slice(0, 200)}` : ""}`));
      }
    });

    // Give spawn 120ms to surface ENOENT or immediate flag-rejection exit.
    const bootTimer = setTimeout(settleOk, 120);
    bootTimer.unref?.();
    child.once("spawn", () => {
      clearTimeout(bootTimer);
      const quickCheck = setTimeout(settleOk, 80);
      quickCheck.unref?.();
    });
  });
}

/**
 * Inspect or execute a Tier-2 Pure-Code wake for an IDE.
 */
export async function wakeViaPureCode(
  ctx,
  {
    agent,
    ide,
    threadId = null,
    text,
    dryRun = false,
    fetchImpl = fetch,
    spawnImpl = spawn,
    home = homedir(),
    env = process.env,
    platform = process.platform,
    workbuddyDir = null,
    zcodeDb = null,
    serverUrl: serverUrlOverride = null,
    onExit = null,
  } = {},
) {
  const { repoRoot } = ctx;
  const runtime = discoverIdeRuntime(ide, { home, env, platform });
  const session = resolveIdeSession(ctx, agent, ide, { threadId, home, platform, workbuddyDir, zcodeDb, serverUrl: serverUrlOverride });

  // 1. OpenCode HTTP server (`opencode serve` on 127.0.0.1) — pure localhost HTTP!
  if (ide === "opencode" && session.serverUrl && session.sessionId) {
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        tier: "pure-code",
        connector: "opencode-http",
        sessionId: session.sessionId,
        sessionSource: session.source,
        serverUrl: session.serverUrl,
        detail: `Ready to wake OpenCode session ${session.sessionId} via ${session.serverUrl}`,
      };
    }
    try {
      const endpoint = `${session.serverUrl}/session/${encodeURIComponent(session.sessionId)}/prompt_async`;
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parts: [{ type: "text", text }] }),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok || res.status === 204 || res.status === 202) {
        onExit?.({ code: 0 });
        return {
          ok: true,
          tier: "pure-code",
          connector: "opencode-http",
          sessionId: session.sessionId,
          serverUrl: session.serverUrl,
          detail: `Sent prompt_async to OpenCode server (${session.serverUrl})`,
        };
      }
    } catch {
      // Fall through to opencode CLI if server port went stale.
    }
  }

  // 2. Pure-Code CLI / Embedded Runtime Resume
  let command = null;
  let args = null;
  let connector = null;

  if (ide === "opencode" && runtime.binary) {
    connector = "opencode-cli";
    command = runtime.binary;
    args = ["run", ...(session.sessionId ? ["--session", session.sessionId] : ["--continue"]), text];
  } else if (ide === "workbuddy" && runtime.binary) {
    connector = "workbuddy-cli";
    command = runtime.binary;
    args = [...(session.sessionId ? ["--resume", session.sessionId] : []), "-p", text];
  } else if (ide === "zcode" && (runtime.script || runtime.binary)) {
    connector = runtime.script ? "zcode-cjs" : "zcode-cli";
    command = runtime.script ? process.execPath : runtime.binary;
    const prefix = runtime.script ? [runtime.script] : [];
    args = [...prefix, ...(session.sessionId ? ["--resume", session.sessionId] : ["-c"]), "-p", text, "--cwd", resolve(repoRoot)];
  } else if (ide === "claude_code" && runtime.binary) {
    connector = "claude-cli";
    command = runtime.binary;
    args = [...(session.sessionId ? ["--resume", session.sessionId] : ["--continue"]), "-p", text];
  }

  if (!command) {
    return {
      ok: false,
      dryRun,
      tier: "pure-code",
      connector: null,
      sessionId: session.sessionId,
      sessionSource: session.source,
      detail: `No pure-code CLI or local server found for ${ide || agent}.`,
    };
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      tier: "pure-code",
      connector,
      command,
      sessionId: session.sessionId,
      sessionSource: session.source,
      detail: `Ready to wake via ${connector}${session.sessionId ? ` (session ${session.sessionId})` : ""}`,
    };
  }

  const started = await spawnDetachedTurn({ command, args, cwd: resolve(repoRoot), env, spawnImpl, onExit });
  return {
    ok: true,
    tier: "pure-code",
    connector,
    pid: started.pid,
    sessionId: session.sessionId,
    sessionSource: session.source,
    detail: `Started ${connector}${session.sessionId ? ` on session ${session.sessionId}` : ""}`,
  };
}
