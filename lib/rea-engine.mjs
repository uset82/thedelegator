/**
 * Built-in REA engine bridge for TheDelegator (RE-01).
 *
 * Connects TheDelegator directly to morluto/rea using REA's own bundled Node
 * runtime (or an explicit DELEGATOR_REA_CMD override for deterministic tests),
 * caches and searches REA's tool catalog, routes every tool execution through
 * judgeTool (so acting tools ask the user first in "block" mode), and records
 * automatic `checked` evidence via saveCheck.
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { MessageBus } from "./bus.mjs";
import { containsSecret } from "./board.mjs";
import { ChatError } from "./chat.mjs";
import { cleanChecked, noteUse, saveCheck, targetOf, useKey } from "./evidence.mjs";
import { actsBy, findRea, judgeTool, listTools, taskNow } from "./real-tools.mjs";
import { ensureGitExcluded, keepOutOfGit, readJson, stateDir, writeJson } from "./store.mjs";
import { HUMAN, findMember, onlyYou } from "./team.mjs";
import { snippet } from "./words.mjs";

const CLIENT_NAME = "thedelegator";
const PROTOCOL_VERSION = "2025-06-18";
const CATALOG_TTL_MS = 60 * 60_000;

const catalogFile = (ctx) => join(stateDir(ctx), "supervision", "rea-catalog.json");
const labelsFile = (ctx) => join(stateDir(ctx), "supervision", "rea-tools.json");
const engineStateFile = (ctx) => join(stateDir(ctx), "rea", "engine.json");

const oneLine = (v, max = 500) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

function versionFromScript(args = []) {
  const script = args.find((a) => /rea\.mjs$/i.test(String(a)));
  if (!script) return null;
  return readJson(join(dirname(dirname(script)), "package.json"))?.version ?? null;
}

/**
 * Resolve how to start the REA MCP server on this machine.
 *
 * Honors `env.DELEGATOR_REA_CMD` first (a JSON `[command, ...args]` array, a
 * `.mjs`/`.js` script path executed with `process.execPath`, or an executable
 * path; `"none"` / `"off"` forces offline mode for tests), then falls back to
 * `findRea` (which prefers REA's bundled Node 24 runtime when installed).
 */
export function resolveReaRuntime({ home = homedir(), repoRoot = null, env = process.env } = {}) {
  const rawOverride = String(env?.DELEGATOR_REA_CMD ?? "").trim();
  if (rawOverride) {
    if (/^(?:none|off|disabled|0|false)$/i.test(rawOverride)) {
      return {
        available: false,
        command: null,
        args: [],
        mcpArgs: [],
        version: null,
        source: "disabled",
      };
    }
    let command = null;
    let args = [];
    if (rawOverride.startsWith("[")) {
      let parsed;
      try {
        parsed = JSON.parse(rawOverride);
      } catch {
        throw new ChatError("DELEGATOR_REA_CMD JSON array could not be parsed.");
      }
      if (!Array.isArray(parsed) || !parsed[0]) {
        throw new ChatError("DELEGATOR_REA_CMD JSON array must start with an executable path.");
      }
      command = String(parsed[0]);
      args = parsed.slice(1).map(String);
    } else if (/\.(?:mjs|cjs|js)$/i.test(rawOverride)) {
      command = process.execPath;
      args = [rawOverride];
    } else {
      command = rawOverride;
      args = [];
    }
    const mcpArgs = args.includes("mcp") ? args : [...args, "mcp"];
    return {
      available: true,
      command,
      args: args.filter((a) => a !== "mcp"),
      mcpArgs,
      version: versionFromScript(args) ?? "custom",
      source: "env",
    };
  }

  const found = findRea({ home, repoRoot, env });
  if (!found) {
    return {
      available: false,
      command: null,
      args: [],
      mcpArgs: [],
      version: null,
      source: null,
    };
  }
  const cleanArgs = (found.args ?? []).filter((a) => a !== "mcp");
  return {
    available: true,
    command: found.command,
    args: cleanArgs,
    mcpArgs: [...cleanArgs, "mcp"],
    version: found.version ?? versionFromScript(cleanArgs),
    source: "host",
  };
}

/**
 * Install the standalone REA runtime (with its own compatible Node runtime).
 * Only the user can run a live install; agent shells may only inspect `dryRun`.
 */
export function installReaRuntime({
  home = homedir(),
  repoRoot = null,
  env = process.env,
  platform = process.platform,
  dryRun = false,
  force = false,
  runInstall = null,
} = {}) {
  const isWin = platform === "win32";
  const plan = isWin
    ? {
        platform,
        shell: "powershell.exe",
        args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://rea.tools/install.ps1 | iex"],
        displayCommand: 'powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://rea.tools/install.ps1 | iex"',
      }
    : {
        platform,
        shell: "sh",
        args: ["-c", "curl -fsSL https://rea.tools/install.sh | sh"],
        displayCommand: "curl -fsSL https://rea.tools/install.sh | sh",
      };

  const current = resolveReaRuntime({ home, repoRoot, env });
  if (current.available && !force) {
    return {
      ok: true,
      alreadyInstalled: true,
      dryRun: Boolean(dryRun),
      runtime: current,
      plan,
      summary: `REA${current.version ? ` ${current.version}` : ""} is already available via ${current.command}.`,
    };
  }

  if (dryRun) {
    return {
      ok: true,
      alreadyInstalled: false,
      dryRun: true,
      runtime: current,
      plan,
      summary: `Dry run: run \`${plan.displayCommand}\` in your terminal to install the standalone REA engine.`,
    };
  }

  onlyYou("install the REA engine", env);

  if (typeof runInstall === "function") {
    runInstall(plan);
  } else {
    execFileSync(plan.shell, plan.args, {
      stdio: "inherit",
      env,
      windowsHide: false,
    });
  }

  const after = resolveReaRuntime({ home, repoRoot, env });
  return {
    ok: after.available,
    alreadyInstalled: false,
    dryRun: false,
    runtime: after,
    plan,
    summary: after.available
      ? `REA${after.version ? ` ${after.version}` : ""} installed and ready.`
      : "Installer finished, but REA was not detected in the standard runtime folders.",
  };
}

function normalizeCatalogEntry(t) {
  const acts = actsBy(t);
  const family = Object.values(t?._meta ?? {}).find((m) => m?.family)?.family ?? "rea";
  const title = oneLine(t?.title ?? t?.annotations?.title ?? t?.name ?? "", 120) || String(t?.name ?? "");
  const description = oneLine(t?.description ?? "", 320);
  const firstSentence = snippet(/^[\s\S]*?[.!?](?=\s|$)/.exec(String(t?.description ?? "").trim())?.[0] ?? description, 200);
  const inputKeys = Object.keys(t?.inputSchema?.properties ?? {}).slice(0, 20);
  return {
    name: String(t.name),
    title,
    family: String(family),
    acts,
    readOnly: !acts,
    description,
    about: firstSentence,
    inputKeys,
  };
}

/**
 * Load (and cache) REA's tool catalog, syncing `.delegator/supervision/rea-tools.json`
 * so `judgeTool` knows every tool's read-only vs acting classification.
 */
export async function loadReaCatalog(ctx = {}, { where = {}, force = false, now = Date.now(), timeoutMs = 25_000 } = {}) {
  const runtime = resolveReaRuntime({ ...where, repoRoot: ctx?.repoRoot ?? where?.repoRoot ?? null });
  if (!runtime.available) return { runtime, catalog: null };

  const hasState = Boolean(ctx?.repoRoot || ctx?.storageDir);
  const runtimeSig = `${runtime.command}::${runtime.mcpArgs.join(" ")}`;
  if (hasState && !force) {
    const cached = readJson(catalogFile(ctx));
    if (
      cached &&
      Array.isArray(cached.tools) &&
      cached.tools.length > 0 &&
      cached.runtimeSig === runtimeSig &&
      now - Date.parse(cached.at || 0) < CATALOG_TTL_MS
    ) {
      if (!existsSync(labelsFile(ctx))) syncLabelsFromCatalog(ctx, cached);
      return { runtime, catalog: cached };
    }
  }

  const { version, tools } = await listTools(
    { command: runtime.command, args: runtime.mcpArgs },
    { timeoutMs },
  );
  const entries = (tools ?? []).filter((t) => t?.name).map(normalizeCatalogEntry);
  const catalog = {
    version: version ?? runtime.version ?? null,
    at: new Date(now).toISOString(),
    runtimeSig,
    tools: entries,
  };

  if (hasState) {
    writeJson(catalogFile(ctx), catalog);
    syncLabelsFromCatalog(ctx, catalog);
    keepOutOfGit(stateDir(ctx));
    if (ctx.repoRoot) ensureGitExcluded(ctx.repoRoot);
  }
  return { runtime, catalog };
}

function syncEngineSnapshot(ctx, status) {
  if (!ctx?.repoRoot && !ctx?.storageDir) return;
  writeJson(engineStateFile(ctx), {
    available: Boolean(status.available),
    mode: status.mode ?? (status.available ? "engine-active" : "offline-fallback"),
    version: status.version ?? null,
    catalogCount: Number(status.catalogCount ?? 0) || 0,
    readOnlyCount: Number(status.readOnlyCount ?? 0) || 0,
    gatedCount: Number(status.gatedCount ?? 0) || 0,
    setupHint: status.setupHint ?? (status.available ? null : "delegator rea setup"),
    updatedAt: new Date().toISOString(),
  });
}

function syncLabelsFromCatalog(ctx, catalog) {
  const labels = {
    version: catalog.version,
    at: catalog.at,
    tools: Object.fromEntries(
      (catalog.tools ?? []).map((t) => [
        t.name,
        {
          acts: Boolean(t.acts),
          family: t.family || "rea",
          ...(t.acts ? { title: t.title || t.name, about: t.about || "" } : {}),
        },
      ]),
    ),
  };
  writeJson(labelsFile(ctx), labels);
  const list = catalog.tools ?? [];
  const gatedCount = list.filter((t) => t.acts).length;
  syncEngineSnapshot(ctx, {
    available: true,
    mode: "engine-active",
    version: catalog.version ?? null,
    catalogCount: list.length,
    readOnlyCount: list.length - gatedCount,
    gatedCount,
    setupHint: null,
  });
}

/** Fast, non-spawning REA engine status for UI polling (/api/chat) and unit tests. */
export function cachedReaEngineStatus(ctx = {}, { where = {} } = {}) {
  const runtime = resolveReaRuntime({ ...where, repoRoot: ctx?.repoRoot ?? where?.repoRoot ?? null });
  if (!runtime.available) {
    return {
      available: false,
      mode: "offline-fallback",
      version: null,
      runtimeCommand: null,
      runtimeArgs: [],
      source: runtime.source,
      catalogCount: 0,
      readOnlyCount: 0,
      gatedCount: 0,
      setupHint: "delegator rea setup",
    };
  }
  const hasState = Boolean(ctx?.repoRoot || ctx?.storageDir);
  const cached = hasState ? readJson(catalogFile(ctx)) : null;
  const list = Array.isArray(cached?.tools) ? cached.tools : [];
  const gatedCount = list.filter((t) => t.acts).length;
  const snap = !list.length && hasState ? readJson(engineStateFile(ctx)) : null;
  const catalogCount = list.length || (Number(snap?.catalogCount ?? 0) || 0);
  const readOnlyCount = list.length ? list.length - gatedCount : (Number(snap?.readOnlyCount ?? 0) || 0);
  const finalGated = list.length ? gatedCount : (Number(snap?.gatedCount ?? 0) || 0);
  return {
    available: true,
    mode: "engine-active",
    version: cached?.version ?? snap?.version ?? runtime.version ?? null,
    runtimeCommand: runtime.command,
    runtimeArgs: runtime.mcpArgs,
    source: runtime.source,
    catalogCount,
    readOnlyCount,
    gatedCount: finalGated,
    setupHint: null,
  };
}

/**
 * Current status of the built-in REA engine for CLI, MCP, and the :4151 UI.
 */
export async function reaEngineStatus(ctx = {}, { where = {}, refresh = false, now = Date.now(), timeoutMs = 25_000 } = {}) {
  const runtime = resolveReaRuntime({ ...where, repoRoot: ctx?.repoRoot ?? where?.repoRoot ?? null });
  if (!runtime.available) {
    const offline = {
      available: false,
      mode: "offline-fallback",
      version: null,
      runtimeCommand: null,
      runtimeArgs: [],
      source: runtime.source,
      catalogCount: 0,
      readOnlyCount: 0,
      gatedCount: 0,
      setupHint: "delegator rea setup",
    };
    syncEngineSnapshot(ctx, offline);
    return offline;
  }

  try {
    const { catalog } = await loadReaCatalog(ctx, { where, force: refresh, now, timeoutMs });
    const list = catalog?.tools ?? [];
    const gatedCount = list.filter((t) => t.acts).length;
    const readOnlyCount = list.length - gatedCount;
    const status = {
      available: true,
      mode: "engine-active",
      version: catalog?.version ?? runtime.version ?? null,
      runtimeCommand: runtime.command,
      runtimeArgs: runtime.mcpArgs,
      source: runtime.source,
      catalogCount: list.length,
      readOnlyCount,
      gatedCount,
      setupHint: null,
    };
    syncEngineSnapshot(ctx, status);
    return status;
  } catch (err) {
    return {
      available: false,
      mode: "offline-fallback",
      version: runtime.version ?? null,
      runtimeCommand: runtime.command,
      runtimeArgs: runtime.mcpArgs,
      source: runtime.source,
      catalogCount: 0,
      readOnlyCount: 0,
      gatedCount: 0,
      error: err.message,
      setupHint: "delegator rea setup",
    };
  }
}

/**
 * Search REA's tool catalog by keyword, family, or read-only safety without
 * dumping 160+ full JSON schemas into an agent's context window.
 */
export async function searchReaCatalog(
  ctx = {},
  { query = "", family = "", readOnlyOnly = false, limit = 15, where = {}, refresh = false, now = Date.now(), timeoutMs = 25_000 } = {},
) {
  const runtime = resolveReaRuntime({ ...where, repoRoot: ctx?.repoRoot ?? where?.repoRoot ?? null });
  if (!runtime.available) {
    return {
      available: false,
      mode: "offline-fallback",
      version: null,
      totalCatalog: 0,
      families: [],
      matches: [],
      message: "REA is not installed on this PC. Everything else works without it; run `delegator rea setup` in your terminal to enable REA tools.",
    };
  }

  const { catalog } = await loadReaCatalog(ctx, { where, force: refresh, now, timeoutMs });
  const all = catalog?.tools ?? [];
  const wantedFamily = String(family ?? "").trim().toLowerCase();
  const terms = String(query ?? "")
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter(Boolean);
  const cap = Math.max(1, Math.min(100, Number(limit) || 15));

  const scored = [];
  for (const entry of all) {
    if (readOnlyOnly && entry.acts) continue;
    if (wantedFamily && entry.family.toLowerCase() !== wantedFamily) continue;
    if (!terms.length) {
      scored.push({ score: entry.readOnly ? 2 : 1, entry });
      continue;
    }
    const nameLow = entry.name.toLowerCase();
    const titleLow = entry.title.toLowerCase();
    const famLow = entry.family.toLowerCase();
    const descLow = entry.description.toLowerCase();
    const keysLow = entry.inputKeys.join(" ").toLowerCase();
    let score = 0;
    let matchedAll = true;
    for (const term of terms) {
      let termScore = 0;
      if (nameLow === term) termScore += 20;
      else if (nameLow.startsWith(term)) termScore += 12;
      else if (nameLow.includes(term)) termScore += 8;
      if (famLow === term) termScore += 6;
      else if (famLow.includes(term)) termScore += 3;
      if (titleLow.includes(term)) termScore += 4;
      if (keysLow.includes(term)) termScore += 3;
      if (descLow.includes(term)) termScore += 2;
      if (!termScore) matchedAll = false;
      score += termScore;
    }
    if (score > 0) {
      scored.push({ score: score + (matchedAll ? 15 : 0), entry });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));
  const families = [...new Set(all.map((t) => t.family))].sort();

  return {
    available: true,
    mode: "engine-active",
    version: catalog?.version ?? runtime.version ?? null,
    totalCatalog: all.length,
    families,
    matches: scored.slice(0, cap).map(({ entry }) => ({
      name: entry.name,
      title: entry.title,
      family: entry.family,
      readOnly: entry.readOnly,
      acts: entry.acts,
      description: entry.description,
      inputKeys: entry.inputKeys,
    })),
  };
}

/** Execute one JSON-RPC `tools/call` against the REA MCP server over stdio. */
export function callReaMcp(runtime, { tool, args = {}, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(runtime.command, runtime.mcpArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {}
      try {
        child.kill();
      } catch {}
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => finish(new Error(`REA tool "${tool}" timed out after ${timeoutMs}ms.`)), timeoutMs);
    const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);

    const onMessage = (m) => {
      if (m.id === 1) {
        if (m.error) return finish(new Error(m.error.message || "REA initialize failed."));
        send({ method: "notifications/initialized" });
        send({
          id: 2,
          method: "tools/call",
          params: { name: tool, arguments: args ?? {} },
        });
      } else if (m.id === 2) {
        if (m.error) return finish(new Error(m.error.message || `REA tool "${tool}" returned an error.`));
        finish(null, m.result ?? {});
      }
    };

    child.on("error", (err) => finish(err));
    child.on("exit", (code) => {
      if (!settled) {
        const tail = oneLine(stderrBuf, 260);
        finish(new Error(`REA exited (code ${code ?? "unknown"}) before answering "${tool}"${tail ? `: ${tail}` : "."}`));
      }
    });
    child.stdin.on("error", () => {});
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (stderrBuf.length < 2000) stderrBuf += chunk;
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          onMessage(JSON.parse(trimmed));
        } catch {
          // Ignore non-JSON diagnostic lines on stdout.
        }
      }
    });

    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: CLIENT_NAME, version: "1" },
      },
    });
  });
}

function summarizeReaResult(result) {
  const parts = [];
  if (Array.isArray(result?.content)) {
    for (const item of result.content) {
      if (item?.type === "text" && typeof item.text === "string") parts.push(item.text);
      else if (item) parts.push(JSON.stringify(item));
    }
  }
  if (!parts.length && result?.structuredContent) {
    parts.push(JSON.stringify(result.structuredContent));
  }
  const raw = oneLine(parts.join(" ") || JSON.stringify(result ?? {}), 520);
  if (!raw) return "REA tool completed with empty output.";
  if (containsSecret(raw)) {
    return "REA tool completed (output omitted from evidence summary because it matched a secret pattern).";
  }
  return raw;
}

function ensureBus(ctx) {
  if (typeof ctx.bus === "function") return ctx.bus();
  if (ctx.bus) return ctx.bus;
  const storageDir = ctx.storageDir || (ctx.repoRoot ? join(ctx.repoRoot, ".delegator", "messages") : null);
  return new MessageBus({ storageDir, persist: Boolean(storageDir) });
}

/**
 * Invoke a REA tool through TheDelegator's engine gateway:
 *   1. Loads catalog labels so `judgeTool` has exact read-only vs acting flags.
 *   2. Evaluates `judgeTool` (pausing for user permission in `block` mode when a tool acts).
 *   3. Calls REA via JSON-RPC `tools/call`.
 *   4. Automatically records `noteUse` + `saveCheck` (`checked` evidence) for deliveries/reviews.
 */
export async function invokeReaTool(
  ctx = {},
  { agent, tool, args = {}, taskId = null, where = {}, timeoutMs = 60_000, now = Date.now() } = {},
) {
  const manifest = ctx.manifest ?? {};
  const rawAgent = String(agent ?? "").trim();
  const who = rawAgent.toLowerCase() === HUMAN ? HUMAN : findMember(rawAgent, manifest);
  if (!who) throw new ChatError(`Nobody here is called "${agent}".`);
  const toolName = String(tool ?? "").trim();
  if (!toolName) throw new ChatError("Name the REA tool to call.");
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new ChatError("REA tool arguments must be a JSON object.");
  }

  const runtime = resolveReaRuntime({ ...where, repoRoot: ctx.repoRoot ?? where?.repoRoot ?? null });
  if (!runtime.available) {
    return {
      ok: false,
      available: false,
      blocked: false,
      state: "offline",
      tool: toolName,
      text: "REA is not installed on this PC. Run `delegator rea setup` in your terminal to install the standalone REA engine.",
    };
  }

  await loadReaCatalog(ctx, { where, now, timeoutMs: Math.min(timeoutMs, 25_000) });

  const bus = ensureBus(ctx);
  const fullCtx = { ...ctx, manifest, bus };
  const decision = await judgeTool(fullCtx, { agent: who, tool: toolName, args, where, now });
  if (!decision.ok) {
    return {
      ok: false,
      available: true,
      blocked: true,
      acts: Boolean(decision.acts),
      mode: decision.mode,
      state: decision.state ?? "open",
      tool: toolName,
      permission: decision.permission ?? null,
      created: Boolean(decision.created),
      text: decision.text,
    };
  }

  const effectiveTaskId =
    taskId ||
    (who !== HUMAN ? taskNow({ repoRoot: ctx.repoRoot, storageDir: ctx.storageDir ?? null, manifest, bus }, who, now) : null);

  const result = await callReaMcp(runtime, { tool: toolName, args, timeoutMs });
  const isError = Boolean(result?.isError);
  const summary = summarizeReaResult(result);
  const source = decision.source || targetOf(args) || toolName;
  const safeSource = containsSecret(source) ? toolName : source;
  const key = decision.key || useKey(`rea/${toolName}`, args);

  const at = { repoRoot: ctx.repoRoot, storageDir: ctx.storageDir ?? null };
  noteUse(at, {
    by: who,
    tool: `rea:${toolName}`,
    source: safeSource,
    key,
    taskId: effectiveTaskId,
    now,
  });

  const checked = cleanChecked({
    tool: `rea:${toolName}`,
    source: safeSource,
    result: isError ? `ERROR: ${summary}` : summary,
  });
  const evidence = saveCheck(at, {
    by: who,
    checked,
    messageId: null,
    taskId: effectiveTaskId,
    now,
  });

  return {
    ok: !isError,
    available: true,
    blocked: false,
    isError,
    tool: toolName,
    acts: Boolean(decision.acts),
    mode: decision.mode,
    taskId: effectiveTaskId,
    summary,
    result,
    checked,
    evidence,
    ...(decision.text ? { notice: decision.text } : {}),
  };
}
