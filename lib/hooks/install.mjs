/**
 * Connect the IDEs: TheDelegator's hooks, and its tools where they are
 * missing, in each IDE's settings for this project.
 *
 * Only local files that git doesn't see are written, after a backup, and only
 * TheDelegator's own entries in them are ever changed or taken out. A settings
 * file that git tracks belongs to everybody: then nothing is written, and the
 * lines to add are printed.
 */

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, rmdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ownFolder, realPath, samePlace } from "../edit-rules.mjs";
import { findReaServer, reaModeOf, serversOf, settingsFiles } from "../ide-settings.mjs";
import { readWindows, windowState } from "../presence.mjs";
import { gitHome, rootFlag } from "../project-root.mjs";
import { contentKey, readJson, stateDir, writeJson, writeText } from "../store.mjs";
import { IDES, ideOf, memberNames } from "../team.mjs";
import { opencodePluginSource } from "./opencode-plugin.mjs";
import { SHARES_AGENTS, isOurRules, ruleFiles } from "./rules.mjs";
import { LISTENS } from "./run.mjs";

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SERVER = "thedelegator";
const slash = (path) => path.replaceAll("\\", "/");

/**
 * IDEs TheDelegator knows without team.mjs yet knowing them. Antigravity owns
 * team.mjs's IDES table; a member whose settings say `ide: "opencode"` works
 * here even before that entry lands.
 */
export const EXTRA_IDES = Object.freeze({
  opencode: { label: "OpenCode", names: ["opencode"] },
});
export const ideInfo = (ide) => IDES[ide] ?? EXTRA_IDES[ide] ?? null;
export const ideLabel = (ide) => ideInfo(ide)?.label ?? ide;
export const allIdeInfo = () => ({ ...IDES, ...EXTRA_IDES });

/** Which IDE a member or name belongs to, including OpenCode before team.mjs lists it. */
export function resolveIde(name, cfg = {}) {
  if (cfg && typeof cfg === "object") {
    if (Object.hasOwn(EXTRA_IDES, cfg.ide)) return cfg.ide;
    const known = ideOf(name, cfg);
    if (known) return known;
  }
  const clean = String(name ?? "").trim().toLowerCase();
  if (Object.hasOwn(EXTRA_IDES, clean)) return clean;
  const whole = clean.replace(/[-_ .]/g, "");
  const first = clean.split(/[-_ .]/)[0];
  for (const [id, ide] of Object.entries(EXTRA_IDES)) if (ide.names.includes(whole) || ide.names.includes(first)) return id;
  return null;
}

/** The IDE a name in `install-hooks --ide=<name>` means. */
export function resolveIdeName(name) {
  const clean = String(name ?? "").trim().toLowerCase();
  const all = allIdeInfo();
  if (Object.hasOwn(all, clean)) return clean;
  return Object.keys(all).find((id) => all[id].names.includes(clean)) ?? null;
}

/**
 * Where each IDE reads hooks and MCP servers for one project. DeepSeek Harness
 * has settings for the whole PC only, so its file waits in TheDelegator's own
 * folder until you point its bridge there.
 */
export const FILES = Object.freeze({
  claude_code: { hooks: ".claude/settings.local.json", tools: ".mcp.json" },
  codex: { hooks: ".codex/hooks.json", tools: ".codex/config.toml" },
  antigravity: { hooks: ".agents/hooks.json", tools: ".agents/mcp_config.json" },
  cursor: { hooks: ".cursor/hooks.json", tools: ".cursor/mcp.json" },
  zcode: { hooks: ".zcode/config.json", tools: ".zcode/config.json" },
  workbuddy: { hooks: ".codebuddy/settings.local.json", tools: ".mcp.json", toolsFallback: ".codebuddy/mcp.json" },
  dsh: { hooks: ".delegator/hooks-dsh.json", tools: null },
  // OpenCode reads MCP servers from opencode.json `mcp.<name>`. The plugin
  // file is planned separately: it is JavaScript, not a hooks JSON object.
  opencode: { hooks: null, tools: "opencode.json", plugin: ".opencode/plugins/thedelegator.mjs" },
});

const OPENCODE_PLUGIN = ".opencode/plugins/thedelegator.mjs";
const WORKBUDDY_HOOKS = ".codebuddy/settings.local.json";
const WORKBUDDY_MIRROR = ".workbuddy/settings.local.json";
const WORKBUDDY_AI_MIRROR = ".workbuddy-ai/settings.local.json";

/** WorkBuddy still reads CodeBuddy's file; newer installs also read .workbuddy. */
function workbuddyHookFiles(folder) {
  const files = [WORKBUDDY_HOOKS, WORKBUDDY_MIRROR];
  if (existsSync(join(folder, ".workbuddy-ai"))) files.push(WORKBUDDY_AI_MIRROR);
  return files;
}

/** A copy that npx keeps only for a while can't be what the IDEs start every day. */
export const isTemporaryCopy = (pkg = PACKAGE) => /[\\/]_npx[\\/]/.test(pkg);

// ── the hooks, in each IDE's shape ───────────────────────────────────────────

const HOUR = 3600;
const REA = "mcp__(.*_)?rea__.*";
const EDITS = "Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell";

/** One line that means the same in cmd.exe, PowerShell and a Unix shell. */
function shellLine(words) {
  return words
    .map((word) => {
      if (/["$`%!]/.test(word)) throw new Error(`Shells read a character of this path in their own way: ${word}. Move the project, or TheDelegator, to a path without it.`);
      return /^[\w./:=@+-]+$/.test(word) ? word : `"${word}"`;
    })
    .join(" ");
}

/** { eventName: [entries] } as an IDE wants them. Times are seconds, except in ZCode. */
function hooksFor(ide, root, pkg) {
  const words = (event) => [slash(join(pkg, "bin", "hook.mjs")), `--ide=${ide}`, `--event=${event}`, ...(root ? [`--root=${slash(resolve(root))}`] : [])];
  const h = (event, timeout, more = {}) => ({ type: "command", command: shellLine(["node", ...words(event)]), timeout, ...more });

  if (ide === "antigravity") {
    const edits = "write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|run_command";
    return {
      SessionStart: [h("start", 30)],
      PreInvocation: [h("turn", 30)],
      PreToolUse: [{ matcher: `^(${edits})$`, hooks: [h("before", 15)] }, { matcher: "^(call_mcp_tool|mcp_rea_.*)$", hooks: [h("before", 60)] }],
      PostToolUse: [{ matcher: `^(${edits}|call_mcp_tool|mcp_rea_.*)$`, hooks: [h("after", 15)] }],
      Stop: [h("end", HOUR)],
    };
  }
  if (ide === "cursor") {
    return {
      sessionStart: [h("start", 30)],
      beforeSubmitPrompt: [h("prompt", 30)],
      preToolUse: [h("before", 15, { matcher: "^(Shell|Write|Delete)$" }), h("before", 60, { matcher: "^MCP:" })],
      // It takes text only after a tool, so this one follows every tool.
      postToolUse: [h("after", 15)],
      stop: [h("end", HOUR, { loop_limit: 20 })],
      sessionEnd: [h("close", 5)],
    };
  }

  // The others share Claude Code's shape: { matcher, hooks: [...] } per event.
  const shared = (hook, edits, rest = {}) => ({
    SessionStart: [{ hooks: [hook("start", 30)] }],
    UserPromptSubmit: [{ hooks: [hook("prompt", 30)] }],
    PreToolUse: [{ matcher: edits, hooks: [hook("before", 15)] }, { matcher: `^${REA}$`, hooks: [hook("before", 60)] }],
    PostToolUse: [{ matcher: `^(${edits.replace(/^\^\(|\)\$$/g, "")}|${REA})$`, hooks: [hook("after", 15)] }],
    ...rest,
  });
  switch (ide) {
    case "claude_code": {
      const direct = (event, timeout, more = {}) => ({ type: "command", command: "node", args: words(event), timeout, ...more });
      return shared(direct, EDITS, {
        // The second one waits beside the chat, and wakes it when a message comes.
        Stop: [{ hooks: [direct("end", 60), direct("listen", HOUR, { asyncRewake: true })] }],
        SessionEnd: [{ hooks: [direct("close", 5)] }],
      });
    }
    case "codex":
      return shared(h, "^(Bash|apply_patch|Edit|Write)$", {
        Stop: [{ hooks: [h("end", HOUR, { statusMessage: "Listening to the team" })] }],
        Interrupt: [{ hooks: [h("stopped", 2)] }],
        SessionEnd: [{ hooks: [h("close", 3)] }],
      });
    case "zcode": {
      const direct = (event, seconds) => ({ type: "process", command: "node", args: words(event), enabled: true, timeoutMs: seconds * 1000 });
      return shared(direct, "Bash|Edit|Write|ApplyPatch|NotebookEdit", { Stop: [{ hooks: [direct("end", HOUR)] }] });
    }
    case "dsh": {
      const { SessionStart, UserPromptSubmit } = shared(h, EDITS);
      // Its tool names aren't documented, so these two look at every tool.
      return { SessionStart, UserPromptSubmit, PreToolUse: [{ hooks: [h("before", 60)] }], PostToolUse: [{ hooks: [h("after", 15)] }], Stop: [{ hooks: [h("end", 60)] }] };
    }
    default:
      return shared(h, EDITS, { Stop: [{ hooks: [h("end", HOUR)] }], SessionEnd: [{ hooks: [h("close", 5)] }] });
  }
}

const serverEntry = (root, pkg) => ({ command: "node", args: [slash(join(pkg, "bin", "delegator.mjs")), "mcp", `--root=${slash(resolve(root))}`] });

/** OpenCode's local MCP server shape: one command array and `enabled`. */
const serverEntryFor = (ide, root, pkg) => {
  const base = serverEntry(root, pkg);
  return ide === "opencode" ? { type: "local", command: [base.command, ...base.args], enabled: true } : base;
};

const REA_SERVER = "rea";

/** REA's own entry, next to TheDelegator's, in each IDE's shape. */
const reaPayload = (rea) => ({ command: rea.command, args: [...(rea.args ?? []), "mcp"] });
const reaEntryFor = (ide, rea) => {
  const base = reaPayload(rea);
  return ide === "opencode" ? { type: "local", command: [base.command, ...base.args], enabled: true } : base;
};
const serverHolderOf = (ide, data) => (ide === "zcode" ? data.mcp?.servers : ide === "opencode" ? data.mcp : data.mcpServers);
const serverWords = (server) => {
  const list = Array.isArray(server?.command) ? server.command.map(String) : typeof server?.command === "string" ? [server.command] : [];
  return [list[0] ?? null, [...list.slice(1), ...(Array.isArray(server?.args) ? server.args.map(String) : [])]];
};
const sameServer = (a, b) => Boolean(a && b) && JSON.stringify(serverWords(a)) === JSON.stringify(serverWords(b));

const textAt = (file) => {
  try {
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
};

function rawJsonObject(file) {
  try {
    const text = (textAt(file) ?? "").replace(/^\uFEFF/, "");
    const data = text.trim() ? JSON.parse(text) : {};
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

/** "none" when no rea server is there, "ours" when it is the one we recorded, "foreign" otherwise. */
function reaState(ide, abs, record) {
  const data = rawJsonObject(abs);
  if (!data) return "none";
  const holder = serverHolderOf(ide, data);
  if (!holder || !Object.hasOwn(holder, REA_SERVER)) return "none";
  const ours = record[abs]?.rea;
  return ours && sameServer(holder[REA_SERVER], ours) ? "ours" : "foreign";
}

/** Settings for the whole PC are enough when they surely lead to this project. */
function hasTools(ide, { folder, repoRoot, where }) {
  const { servers } = serversOf(ide, { ...where, repoRoot: folder, project: false });
  const args = (servers.get(SERVER) ?? servers.get("delegator"))?.args ?? [];
  if (!args.includes("mcp")) return false;
  const root = rootFlag(args);
  // Claude Code tells its servers which project is open. The others don't.
  return root ? samePlace(realPath(root), realPath(repoRoot)) : ide === "claude_code";
}

// ── changing one file ────────────────────────────────────────────────────────

const isOurs = (hook) => {
  const text = JSON.stringify(hook) ?? "";
  return text.includes("hook.mjs") && text.includes("--ide=");
};
const isEmpty = (o) => o === undefined || (typeof o === "object" && o !== null && Object.keys(o).length === 0);

/** A list of hooks without ours. Whatever else shares a group with one of them stays. */
const withoutOurs = (list) =>
  list.flatMap((entry) => {
    if (!Array.isArray(entry?.hooks)) return isOurs(entry) ? [] : [entry];
    const left = entry.hooks.filter((h) => !isOurs(h));
    return left.length === entry.hooks.length ? [entry] : left.length ? [{ ...entry, hooks: left }] : [];
  });

const hooksHolder = (ide, data) => (ide === "zcode" ? data.hooks?.events : data.hooks);

function dropOurs(ide, data) {
  const holder = hooksHolder(ide, data);
  if (isEmpty(holder) || typeof holder !== "object") return;
  for (const [event, list] of Object.entries(holder)) {
    if (!Array.isArray(list)) continue;
    const left = withoutOurs(list);
    if (left.length) holder[event] = left;
    else if (list.length) delete holder[event];
  }
}

function takeOutHooks(ide, data) {
  if (ide === "antigravity") return void delete data[SERVER];
  if (isEmpty(hooksHolder(ide, data))) return;
  dropOurs(ide, data);
  if (!isEmpty(hooksHolder(ide, data))) return;
  if (ide === "zcode") delete data.hooks.events;
  // What only stood there for our hooks goes with them.
  if (Object.keys(data.hooks).every((k) => ide === "zcode" && k === "enabled" && data.hooks[k] === true)) delete data.hooks;
  if (ide === "cursor" && Object.keys(data).join() === "version") delete data.version;
}

function putInHooks(ide, data, root, pkg) {
  const events = hooksFor(ide, root, pkg);
  if (ide === "antigravity") return void (data[SERVER] = events);
  dropOurs(ide, data);
  if (ide === "cursor") data.version ??= 1;
  data.hooks ??= {};
  if (ide === "zcode") {
    if (data.hooks.enabled === false) throw new Error('hooks are switched off in there ("enabled": false). Switching them on would also start your other hooks, so that is up to you');
    data.hooks.enabled = true;
    data.hooks.events ??= {};
  }
  const holder = hooksHolder(ide, data);
  for (const [event, entries] of Object.entries(events)) holder[event] = [...(holder[event] ?? []), ...entries];
}

function takeOutServer(ide, data, rea = null) {
  const holder = serverHolderOf(ide, data);
  if (!holder) return;
  let changed = false;
  if (holder[SERVER] && JSON.stringify(holder[SERVER]).includes("delegator.mjs")) {
    delete holder[SERVER];
    changed = true;
  }
  // Only rea entries TheDelegator itself installed (tracked in .delegator/hooks.json) come out.
  if (rea && holder[REA_SERVER] && sameServer(holder[REA_SERVER], rea)) {
    delete holder[REA_SERVER];
    changed = true;
  }
  if (!changed || !isEmpty(holder)) return;
  if (ide === "zcode") {
    delete data.mcp.servers;
    if (isEmpty(data.mcp)) delete data.mcp;
    return;
  }
  if (ide === "opencode") return void delete data.mcp;
  delete data.mcpServers;
}

const putServerIn = (ide, data, name, entry) => {
  const holder = ide === "zcode" ? ((data.mcp ??= {}).servers ??= {}) : ide === "opencode" ? (data.mcp ??= {}) : (data.mcpServers ??= {});
  holder[name] = entry;
};

const putInServer = (ide, data, root, pkg) => putServerIn(ide, data, SERVER, serverEntryFor(ide, root, pkg));
const putInRea = (ide, data, rea) => putServerIn(ide, data, REA_SERVER, reaEntryFor(ide, rea));

const lineEnd = (text) => (/\r\n/.test(text) ? "\r\n" : "\n");

/** Change JSON and keep how the file is written: indentation, line ends, last line. */
function editJson(before, change) {
  const text = (before ?? "").replace(/^\uFEFF/, "");
  const data = text.trim() ? JSON.parse(text) : {};
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("it isn't a list of settings");
  change(data);
  if (isEmpty(data)) return null;
  const out = JSON.stringify(data, null, /^([ \t]+)"/m.exec(text)?.[1] ?? "  ") + (text && !/\n$/.test(text) ? "" : "\n");
  return out.replaceAll("\n", lineEnd(text));
}

const BLOCK = /(?:\r?\n)?^# >>> thedelegator(?::|\s|$)[\s\S]*?^# <<< thedelegator(?:\s|$)[^\n]*(?:\r?\n|$)/m;

/** Text files get one block between two marks. Nothing outside it is read or touched. */
function editBlock(before, title, lines) {
  const rest = (before ?? "").replace(BLOCK, "");
  if (!lines?.length) return rest;
  const block = [`# >>> thedelegator: ${title}`, ...lines, "# <<< thedelegator", ""];
  return [...(rest.trim() ? [rest.trimEnd(), ""] : []), ...block].join(lineEnd(rest));
}

const tomlServer = (text, name) => new RegExp(`^\\[mcp_servers\\.(?:"${name}"|${name})\\]`, "m").test((text ?? "").replace(BLOCK, ""));

/** Codex keeps its servers in TOML, each in its own table inside our block. */
function editToml(before, servers) {
  const rest = (before ?? "").replace(BLOCK, "");
  const lines = [];
  for (const [name, entry] of Object.entries(servers ?? {})) {
    if (!entry || tomlServer(rest, name)) continue; // You wrote it yourself, so it stays yours.
    lines.push(`[mcp_servers.${name}]`, `command = ${JSON.stringify(entry.command)}`, `args = [${entry.args.map((a) => JSON.stringify(a)).join(", ")}]`);
  }
  return editBlock(before, 'written by "delegator install-hooks"', lines.length ? lines : null) || null;
}

// ── git ──────────────────────────────────────────────────────────────────────

const GIT_KEEP_MS = 30_000;
const keptGit = new Map();
const runGit = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 5000 });
let gitRunner = runGit;

/** Tests count git calls through this. Pass null to put the real git back. */
export function setGitRunner(fn) {
  gitRunner = typeof fn === "function" ? fn : runGit;
}

const gitSays = (args, cwd) => {
  try {
    return gitRunner(args, cwd);
  } catch {
    return null;
  }
};

const gitKey = (folder, path) => `${resolve(folder)}\0${path}`;

/** Drop kept git answers. After a connect, the next look must ask git again. */
export function forgetGitAnswers(folder = null) {
  if (folder == null) {
    keptGit.clear();
    return;
  }
  const prefix = `${resolve(folder)}\0`;
  for (const key of [...keptGit.keys()]) if (key.startsWith(prefix)) keptGit.delete(key);
}

/** Git's own list of files to leave out on this PC. All checkouts of a project share it. */
function excludeFile(folder) {
  const git = gitHome(folder);
  return git ? join(git.linked ? dirname(dirname(git.gitDir)) : git.gitDir, "info", "exclude") : null;
}

/** Git reads these lines from the top of a checkout. */
function excludeLine({ folder, path }) {
  const inside = slash(relative(realPath(gitHome(folder).top), realPath(folder)));
  return `/${inside ? `${inside}/` : ""}${path}`;
}

/** Which of these paths git tracks. Kept for 30 seconds, by folder and file. */
function trackedIn(folder, paths) {
  const now = Date.now();
  const want = [...new Set((paths ?? []).filter(Boolean))];
  const tracked = new Set();
  const ask = [];
  for (const path of want) {
    const hit = keptGit.get(gitKey(folder, path));
    if (hit && now - hit.at < GIT_KEEP_MS) {
      if (hit.tracked) tracked.add(path);
    } else ask.push(path);
  }
  if (!ask.length) return tracked;
  const found = new Set((gitSays(["ls-files", "-z", "--", ...ask], folder) ?? "").split("\0"));
  for (const path of ask) {
    const isTracked = found.has(path);
    keptGit.set(gitKey(folder, path), { at: now, tracked: isTracked });
    if (isTracked) tracked.add(path);
  }
  return tracked;
}

/** What keeps each of these paths out of git already: Map(path -> { source, pattern }). */
function leftOutIn(folder, paths) {
  const words = (gitSays(["check-ignore", "-v", "-z", "--", ...paths], folder) ?? "").split("\0");
  const out = new Map();
  for (let i = 0; i + 3 < words.length; i += 4) out.set(words[i + 3], { source: words[i], pattern: words[i + 2] });
  return out;
}

/** Leave exactly these files out of git, on this PC only. What others leave out already needs no second line. */
export function leaveOut(ctx, files, folders) {
  const lists = new Map();
  const linesOf = (folder) => {
    const list = existsSync(folder) ? excludeFile(folder) : null;
    if (list && !lists.has(list)) lists.set(list, new Set());
    return lists.get(list);
  };
  // Swarm files installed beside the hooks stay out too, even when only hooks are reinstalled.
  const swarm = Object.values(readJson(join(stateDir(ctx), "swarm-files.json"))?.files ?? {}).map((f) => ({ folder: f.folder, path: f.path }));
  const merged = [...files, ...swarm];
  for (const folder of new Set([...(folders ?? []), ...swarm.map((f) => f.folder)])) linesOf(folder);
  const all = merged.filter((f) => !f.path.startsWith(".delegator/"));
  if (merged.length) all.push({ folder: resolve(ctx.repoRoot), path: ".delegator/hooks.json", line: ".delegator/" });
  for (const folder of new Set(all.map((f) => f.folder))) {
    const lines = linesOf(folder);
    if (!lines) continue;
    const here = all.filter((f) => f.folder === folder);
    const already = leftOutIn(folder, here.map((f) => f.path));
    for (const f of here) {
      const line = f.line ?? excludeLine(f);
      const by = already.get(f.path);
      const byOthers = by && !by.pattern.startsWith("!") && !(by.pattern === line && /info[\\/]exclude$/.test(by.source));
      if (!byOthers) lines.add(line);
    }
  }
  for (const [list, lines] of lists) {
    const text = existsSync(list) ? readFileSync(list, "utf8") : "";
    const next = editBlock(text, "settings of the IDEs on this PC", [...lines].sort());
    if (next !== text) writeText(list, next);
  }
}

// ── the plan ─────────────────────────────────────────────────────────────────

const recordFile = (ctx) => join(stateDir(ctx), "hooks.json");
const readRecord = (ctx) => readJson(recordFile(ctx))?.files ?? {};

/** Which folder each IDE of the team works in: [{ ide, folder, members, missing }]. */
function places({ repoRoot, manifest, ide, agent }) {
  const out = new Map();
  for (const name of memberNames(manifest)) {
    const its = resolveIde(name, manifest.agents[name]);
    if (!its || (ide && ide !== its) || (agent && agent !== name)) continue;
    const folder = its === "dsh" ? resolve(repoRoot) : (ownFolder(name, manifest, repoRoot) ?? resolve(repoRoot));
    const key = `${its} ${folder}`;
    if (!out.has(key)) out.set(key, { ide: its, folder, members: [], missing: !existsSync(folder), files: [] });
    out.get(key).members.push(name);
  }
  return [...out.values()];
}

/**
 * What would change, without changing it.
 *
 * @param {object} p  { repoRoot, storageDir, manifest, ide, agent, remove, where, pkg }
 * @returns {{ jobs: object[], files: object[] }} a job per IDE and folder, and the
 *   files with their `state`: "write", "same", "delete", "tracked" or "unreadable"
 */
export function planHooks({ repoRoot, storageDir = null, manifest, ide = null, agent = null, remove = false, where = {}, pkg = PACKAGE, rea = undefined }) {
  const record = readRecord({ repoRoot, storageDir });
  const files = new Map();
  const jobs = places({ repoRoot, manifest, ide, agent });
  const foundRea = rea === false || rea === null ? null : rea && typeof rea === "object" && rea.command ? rea : findReaServer({ ...where, repoRoot });

  /** Several IDEs can share one file, and one IDE can need two changes in it. */
  const change = (job, path, what, fn) => {
    const abs = join(job.folder, path);
    if (!files.has(abs)) files.set(abs, { abs, folder: job.folder, path, what: [], changes: [] });
    files.get(abs).what.push(what);
    files.get(abs).changes.push(fn);
    if (!job.files.includes(abs)) job.files.push(abs);
  };
  /** Claude Code and WorkBuddy read their tools from one file. It stays while one of them is connected. */
  const stillUsed = (job, path) => Object.keys(FILES).some((i) => FILES[i].tools === path && !jobs.some((j) => j.ide === i && j.folder === job.folder) && record[join(job.folder, FILES[i].hooks)]);

  const recorded = (folder, path) => Object.values(record).some((r) => samePlace(r.folder, folder) && r.path === path);
  const others = places({ repoRoot, manifest });
  const rulesStillUsed = (job, path) => {
    if (path !== "AGENTS.md") return false;
    return others.some((other) => other.ide !== job.ide && SHARES_AGENTS.has(other.ide) && samePlace(other.folder, job.folder) && !jobs.some((j) => j.ide === other.ide && samePlace(j.folder, other.folder)) && (recorded(other.folder, FILES[other.ide]?.hooks) || recorded(other.folder, "AGENTS.md") || recorded(other.folder, FILES[other.ide]?.tools)));
  };
  const snippetFor = (job) => (["claude_code", "workbuddy", "opencode"].includes(job.ide) ? ".delegator/mcp-snippet.json" : null);
  const snippetJson = (job, root, pkg, reaEntry = null) =>
    job.ide === "opencode"
      ? { mcp: { [SERVER]: serverEntryFor("opencode", root, pkg), ...(reaEntry ? { [REA_SERVER]: reaEntry } : {}) } }
      : { mcpServers: { [SERVER]: serverEntry(root, pkg), ...(reaEntry ? { [REA_SERVER]: reaEntry } : {}) } };

  for (const job of jobs.filter((j) => !j.missing)) {
    const { hooks, tools, toolsFallback } = FILES[job.ide];
    // DeepSeek Harness runs its hooks in every project, so they find out where they are.
    const root = job.ide === "dsh" ? null : repoRoot;
    if (hooks) change(job, hooks, "hooks", (data) => (remove ? takeOutHooks(job.ide, data) : putInHooks(job.ide, data, root, pkg)));
    if (job.ide === "workbuddy") {
      for (const extra of workbuddyHookFiles(job.folder).filter((path) => path !== hooks)) {
        change(job, extra, "hooks", (data) => (remove ? takeOutHooks(job.ide, data) : putInHooks(job.ide, data, root, pkg)));
      }
    }
    if (job.ide === "opencode") {
      const path = FILES.opencode.plugin ?? OPENCODE_PLUGIN;
      const abs = join(job.folder, path);
      if (!files.has(abs)) files.set(abs, { abs, folder: job.folder, path, what: [], changes: [], kind: "plugin", text: opencodePluginSource({ pkg, root: repoRoot }) });
      files.get(abs).what.push("hooks");
      files.get(abs).kind = "plugin";
      files.get(abs).text = opencodePluginSource({ pkg, root: repoRoot });
      if (!job.files.includes(abs)) job.files.push(abs);
    }
    for (const rule of ruleFiles(job.ide)) {
      if (remove && rulesStillUsed(job, rule.path)) continue;
      const abs = join(job.folder, rule.path);
      if (!files.has(abs)) files.set(abs, { abs, folder: job.folder, path: rule.path, what: [], changes: [], kind: "text", text: rule.text });
      files.get(abs).what.push("rules");
      files.get(abs).kind = "text";
      files.get(abs).text = rule.text;
      if (!job.files.includes(abs)) job.files.push(abs);
    }
    if (!tools) continue;
    const abs = join(job.folder, tools);
    const isToml = tools.endsWith(".toml");
    const skipTools = remove ? stillUsed(job, tools) : hasTools(job.ide, { folder: job.folder, repoRoot, where });
    const alreadyRea = !remove && Boolean(foundRea) && serversOf(job.ide, { ...where, repoRoot: job.folder, project: false }).servers.has(REA_SERVER);
    // "none": no rea server there; "ours": the entry we installed; "foreign": someone else's, never touched.
    const hereRea = remove || !foundRea || alreadyRea ? "none" : isToml ? (tomlServer(textAt(abs), REA_SERVER) ? "foreign" : "none") : reaState(job.ide, abs, record);
    const wantRea = !remove && Boolean(foundRea) && !alreadyRea && hereRea !== "foreign";
    if (remove ? !skipTools : !skipTools || wantRea) {
      if (isToml) change(job, tools, "tools", () => {});
      else change(job, tools, "tools", (data) => {
        if (remove) return takeOutServer(job.ide, data, record[abs]?.rea);
        if (!skipTools) putInServer(job.ide, data, repoRoot, pkg);
        if (wantRea) putInRea(job.ide, data, foundRea);
      });
      const f = files.get(abs);
      if (isToml) {
        f.tomlRea = wantRea;
        f.tomlTools = !skipTools;
      }
      if (wantRea) f.reaEntry = isToml ? reaPayload(foundRea) : reaEntryFor(job.ide, foundRea);
      else if (hereRea === "foreign") f.reaEntry = null;
    }
    const primaryTracked = !remove && !skipTools && trackedIn(job.folder, [tools]).has(tools);
    if (!remove && primaryTracked) {
      // A tracked tools file belongs to everybody. Leave it alone, and give this
      // IDE a local fallback it can actually read.
      job.trackedTools = tools;
      job.toolsState = "tracked-missing";
      const fallback = toolsFallback ?? null;
      if (fallback) {
        job.toolsFallback = fallback;
        const fabs = join(job.folder, fallback);
        const fallbackRea = Boolean(foundRea) && !alreadyRea && reaState(job.ide, fabs, record) !== "foreign";
        change(job, fallback, "tools", (data) => {
          putInServer(job.ide, data, repoRoot, pkg);
          if (fallbackRea) putInRea(job.ide, data, foundRea);
        });
        if (fallbackRea) files.get(fabs).reaEntry = reaEntryFor(job.ide, foundRea);
      }
      const snippet = snippetFor(job);
      if (snippet) {
        job.snippetFile = snippet;
        const snippetRea = Boolean(foundRea) && !alreadyRea ? reaEntryFor(job.ide, foundRea) : null;
        change(job, snippet, "tools", (data) => Object.assign(data, snippetJson(job, repoRoot, pkg, snippetRea)));
        if (snippetRea) files.get(join(job.folder, snippet)).reaEntry = snippetRea;
      }
      const setup = `node "${slash(join(PACKAGE, "bin", "delegator.mjs"))}" install-hooks --ide=${job.ide}`;
      job.remediation = fallback
        ? `${tools} is tracked in Git, so it was not changed. ${ideLabel(job.ide)} reads ${fallback} instead (local, excluded from Git); copyable snippet: ${snippet ?? ".delegator/mcp-snippet.json"}. To fix the tracked path: remove ${tools} from Git tracking, then run: ${setup}`
        : `${tools} is tracked in Git, so it was not changed. Copy .delegator/mcp-snippet.json into the user-scoped project settings, or remove ${tools} from Git tracking and run: ${setup}`;
    } else if (remove) {
      for (const extra of [toolsFallback, snippetFor(job)].filter(Boolean)) {
        const eabs = join(job.folder, extra);
        if (recorded(job.folder, extra) || existsSync(eabs)) {
          change(job, extra, "tools", (data) => takeOutServer(job.ide, data, record[eabs]?.rea));
        }
      }
    }
  }

  const inGit = new Map([...new Set([...files.values()].map((f) => f.folder))].map((folder) => [folder, trackedIn(folder, [...files.values()].filter((f) => f.folder === folder).map((f) => f.path))]));
  for (const f of files.values()) {
    const tomlRea = f.path.endsWith(".toml") && !remove && f.tomlRea && foundRea ? { [REA_SERVER]: reaPayload(foundRea) } : {};
    const tomlServers = f.path.endsWith(".toml") && f.tomlTools === false ? {} : { [SERVER]: serverEntry(repoRoot, pkg) };
    const edit = f.kind === "plugin"
      ? (text) => planPluginText(f, text, { remove, record })
      : f.kind === "text"
      ? (text) => planRuleText(f, text, { remove, record })
      : f.path.endsWith(".toml")
        ? (text) => editToml(text, remove ? null : { ...tomlServers, ...tomlRea })
        : (text) => editJson(text, (data) => f.changes.forEach((fn) => fn(data)));
    const was = record[f.abs];
    f.before = existsSync(f.abs) ? readFileSync(f.abs, "utf8") : null;
    // Nobody touched it since we wrote it, so what was there before comes back as it was.
    f.untouched = Boolean(was && contentKey(f.abs) === was.wrote);
    const original = remove && f.untouched && was.original && existsSync(was.original) ? readFileSync(was.original, "utf8") : null;
    try {
      f.after = original ?? edit(f.before);
      if (f.after === null && f.before !== null && !was?.created) f.after = f.kind === "text" || f.kind === "plugin" ? f.before : f.path.endsWith(".toml") ? "" : "{}\n";
      f.state = f.after === f.before ? "same" : f.after === null ? "delete" : "write";
    } catch (err) {
      f.state = "unreadable";
      f.why = err.message;
    }
    if (inGit.get(f.folder).has(f.path) && (f.kind === "text" || f.kind === "plugin") && f.after === f.before) {
      f.state = "tracked";
      delete f.why;
    } else if (f.kept) {
      f.state = "tracked";
      f.why = "this instruction file is already here and wasn't written by TheDelegator";
    } else if (f.state !== "same" && inGit.get(f.folder).has(f.path)) f.state = "tracked";
    if (!remove && (f.state === "tracked" || f.state === "unreadable")) f.snippet = f.kind === "text" || f.kind === "plugin" ? f.text : edit(null);
    delete f.changes;
  }
  return { remove, jobs, files: [...files.values()] };
}

/** Write, keep, or take out one local rule file. A tracked or foreign file stays. */
function planRuleText(f, before, { remove, record }) {
  const was = record[f.abs];
  const ours = Boolean(was) || isOurRules(before);
  if (remove) {
    if (!ours) return before;
    if (was?.created || before === null) return null;
    return before;
  }
  if (before !== null && !ours && before !== f.text) {
    f.kept = true;
    return before;
  }
  return f.text;
}

const isOurPlugin = (text) => Boolean(text && text.includes("hook.mjs") && text.includes("--ide=opencode"));

/** Write, keep, or take out the OpenCode plugin. A tracked or foreign file stays. */
function planPluginText(f, before, { remove, record }) {
  const was = record[f.abs];
  const ours = Boolean(was) || isOurPlugin(before);
  if (remove) {
    if (!ours) return before;
    if (was?.created || before === null) return null;
    return before;
  }
  if (before !== null && !ours && before !== f.text) {
    f.kept = true;
    return before;
  }
  return f.text;
}

/** Plan and apply in one step: hooks, tools, rules (and REA when found on this PC). */
export function installHooks({ repoRoot, storageDir = null, manifest, ide = null, agent = null, remove = false, where = {}, pkg = PACKAGE, rea = undefined, now = new Date() } = {}) {
  const plan = planHooks({ repoRoot, storageDir, manifest, ide, agent, remove, where, pkg, rea });
  applyPlan({ repoRoot, storageDir, plan, now });
  return plan;
}

/** Do it: tell git to leave the files out, back up, write, and remember what was there. */
export function applyPlan({ repoRoot, storageDir = null, plan, now = new Date() }) {
  forgetGitAnswers();
  const ctx = { repoRoot, storageDir };
  const record = readRecord(ctx);
  const folders = [...new Set([repoRoot, ...Object.values(record).map((r) => r.folder), ...plan.files.map((f) => f.folder)])];
  const at = new Date(now).toISOString();
  const todo = plan.files.filter((f) => f.state === "write" || f.state === "delete");
  // First, so there is no moment in which somebody's "git add ." takes them along.
  if (!plan.remove) leaveOut(ctx, [...Object.values(record), ...plan.files.filter((f) => f.state === "write" || f.state === "same")], folders);

  const made = new Set(todo.map((f) => dirname(f.abs)).filter((folder) => !existsSync(folder)));
  const emptied = new Set(todo.filter((f) => record[f.abs]?.madeFolder).map((f) => dirname(f.abs)));
  for (const f of todo) {
    const was = record[f.abs];
    try {
      let backup = null;
      if (f.before !== null) {
        const place = slash(relative(dirname(resolve(repoRoot)), f.abs)).replace(/^([a-z]):/i, "$1").replaceAll("../", "");
        backup = join(stateDir(ctx), "backups", at.replace(/[:.]/g, "-"), place);
        mkdirSync(dirname(backup), { recursive: true });
        copyFileSync(f.abs, backup);
      }
      if (f.state === "delete") rmSync(f.abs, { force: true });
      else writeText(f.abs, f.after);
      if (plan.remove) delete record[f.abs];
      else {
        record[f.abs] = {
          folder: f.folder, path: f.path, at,
          madeFolder: was?.madeFolder ?? made.has(dirname(f.abs)),
          created: was?.created ?? f.before === null,
          // After somebody else's change there is no "as it was" any more: then only our entries come out.
          original: f.untouched ? was.original : was ? null : backup,
          wrote: contentKey(f.abs),
          ...(f.reaEntry === undefined ? (was?.rea ? { rea: was.rea } : {}) : f.reaEntry ? { rea: f.reaEntry } : {}),
        };
      }
    } catch (err) {
      f.state = "failed";
      f.why = err.message;
    }
  }
  if (plan.remove) {
    for (const f of plan.files) if (f.state === "same") delete record[f.abs];
    for (const f of plan.files.filter((x) => x.state === "delete")) {
      const stop = resolve(f.folder);
      let dir = dirname(f.abs);
      while (dir && dir !== stop) {
        removeIfEmpty(dir);
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
    for (const folder of emptied) removeIfEmpty(folder);
  }
  writeJson(recordFile(ctx), { version: 1, files: record });
  if (plan.remove) leaveOut(ctx, Object.values(record), folders);
  return plan;
}

function removeIfEmpty(folder) {
  try {
    rmdirSync(folder);
  } catch {} // something else is in there
}

/**
 * Are this IDE's hooks or tools on disk for this project? This says what was
 * installed, not whether the IDE is running a hook session now: use
 * connectionDiagnostics for runtime and wake status.
 */
export function isConnected({ repoRoot, manifest, name, where = {} }) {
  const ide = resolveIde(name, manifest.agents?.[name]);
  const files = FILES[ide];
  if (!files) return false;
  const folder = ownFolder(name, manifest, repoRoot) ?? repoRoot;
  if (ide === "dsh") {
    const home = settingsFiles("dsh", where)[0];
    try {
      if (home && readFileSync(home, "utf8").includes("hooks-dsh.json")) return true;
    } catch {}
    const local = join(folder, files.hooks);
    try {
      return readFileSync(local, "utf8").includes("hook.mjs");
    } catch {
      return false;
    }
  }
  if (files.hooks) {
    try {
      const text = readFileSync(join(folder, files.hooks), "utf8");
      if (text.includes("hook.mjs") && text.includes("--ide=")) return true;
    } catch {}
  }
  if (ide === "workbuddy") {
    for (const path of workbuddyHookFiles(folder)) {
      try {
        const text = readFileSync(join(folder, path), "utf8");
        if (text.includes("hook.mjs") && text.includes("--ide=")) return true;
      } catch {}
    }
  }
  if (ide === "opencode") {
    try {
      const text = readFileSync(join(folder, files.plugin ?? OPENCODE_PLUGIN), "utf8");
      if (isOurPlugin(text)) return true;
    } catch {}
  }
  if (files.tools) {
    const { servers } = serversOf(ide, { ...where, repoRoot: folder });
    const server = servers.get(SERVER) ?? servers.get("delegator");
    if (server?.args?.includes("mcp")) {
      const root = rootFlag(server.args);
      if (root ? samePlace(realPath(root), realPath(repoRoot)) : ide === "claude_code") return true;
    }
    if (fileHasDelegator(join(folder, files.tools))) return true;
    if (files.toolsFallback && fileHasDelegator(join(folder, files.toolsFallback))) return true;
  }
  return false;
}

const fileHasDelegator = (file) => {
  try {
    const text = readFileSync(file, "utf8");
    return text.includes("delegator.mjs") && text.includes(SERVER);
  } catch {
    return false;
  }
};

// ── diagnostics: what is installed, what is running, and how it wakes ────────

const WAKE_NOTES = "Long-running tool calls defer hook delivery until the next turn or tool boundary.";

/** How a member's IDE can be woken, and the poll step that always works. */
export function wakeFor(name, ide) {
  const listens = ide ? LISTENS[ide] : null;
  const mode = listens === "beside" ? "beside" : listens === "plugin" ? "plugin" : listens ? "turn-end" : "poll-only";
  const fallbackCommand = `delegator next --agent=${name} (or delegator_wait)`;
  return {
    mode,
    canAutoWake: mode !== "poll-only",
    fallbackCommand,
    fallback: `Poll with ${fallbackCommand} after each turn and after long-running commands.`,
    deferral: WAKE_NOTES,
  };
}

function windowsFor({ repoRoot, storageDir = null, name, presence, now }) {
  const ctx = { repoRoot, storageDir: storageDir ?? join(repoRoot, ".delegator", "messages") };
  let raw = null;
  if (typeof presence === "function") raw = presence(name, ctx);
  else if (Array.isArray(presence)) raw = presence;
  else if (presence instanceof Map) raw = presence.get(name) ?? null;
  else if (presence && typeof presence === "object" && Object.hasOwn(presence, name)) raw = presence[name];
  let direct = null;
  if (raw && !Array.isArray(raw) && typeof raw === "object") {
    if (Array.isArray(raw.windows)) {
      direct = raw;
      raw = raw.windows;
    } else if ("at" in raw || "lastSeenAt" in raw || "state" in raw || "model" in raw || "activeHookSession" in raw) {
      direct = raw;
      raw = null;
    }
  }
  const clean = String(name).toLowerCase();
  const fromPresence = Array.isArray(raw) ? raw.filter((w) => !w.agent || String(w.agent).toLowerCase() === clean) : [];
  const windows = (Array.isArray(raw) ? fromPresence : readWindows(ctx, name)).filter(Boolean).sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
  const hookWindow = windows.find((w) => w.session && windowState(w, now) !== "closed");
  const directActive = direct && typeof direct.activeHookSession === "boolean" ? direct.activeHookSession : null;
  const inferred = direct ? direct.state === "working" || direct.state === "listening" : false;
  const activeHookSession = directActive ?? (hookWindow ? true : inferred);
  return {
    activeHookSession,
    lastSeenAt: direct?.at ?? direct?.lastSeenAt ?? windows[0]?.at ?? null,
    model: direct?.model ?? windows.find((w) => w.model)?.model ?? null,
  };
}

function installedFor({ repoRoot, manifest, name, ide, where }) {
  const files = FILES[ide] ?? {};
  const folder = ownFolder(name, manifest, repoRoot) ?? resolve(repoRoot);
  let hooksOnDisk = false;
  let hooksFile = files.hooks ?? null;
  if (ide === "dsh") {
    const applied = settingsFiles("dsh", where)[0];
    const projectHooks = join(folder, files.hooks);
    try {
      hooksOnDisk = Boolean(applied && readFileSync(applied, "utf8").includes("hooks-dsh.json"));
    } catch {}
    try {
      if (readFileSync(projectHooks, "utf8").includes("hook.mjs")) hooksOnDisk = true;
    } catch {}
  } else if (files.hooks) {
    try {
      const text = readFileSync(join(folder, files.hooks), "utf8");
      hooksOnDisk = text.includes("hook.mjs") && text.includes("--ide=");
    } catch {}
  }
  if (ide === "workbuddy") {
    for (const path of workbuddyHookFiles(folder)) {
      try {
        const text = readFileSync(join(folder, path), "utf8");
        if (text.includes("hook.mjs") && text.includes("--ide=")) {
          hooksOnDisk = true;
          hooksFile ??= path;
        }
      } catch {}
    }
  }
  if (ide === "opencode") {
    hooksFile = files.plugin ?? OPENCODE_PLUGIN;
    try {
      hooksOnDisk = isOurPlugin(readFileSync(join(folder, hooksFile), "utf8"));
    } catch {}
  }

  const toolsFile = files.tools ?? null;
  const fallbackFile = files.toolsFallback ?? null;
  const servers = ide ? serversOf(ide, { ...where, repoRoot: folder }).servers : new Map();
  const server = servers.get(SERVER) ?? servers.get("delegator");
  let toolsConfigured = false;
  if (server?.args?.includes("mcp")) {
    const root = rootFlag(server.args);
    toolsConfigured = root ? samePlace(realPath(root), realPath(repoRoot)) : ide === "claude_code";
  }
  const primaryFileConfigured = toolsFile ? fileHasDelegator(join(folder, toolsFile)) : false;
  const fallbackConfigured = fallbackFile ? fileHasDelegator(join(folder, fallbackFile)) : false;
  if (!toolsConfigured && (primaryFileConfigured || fallbackConfigured)) toolsConfigured = true;
  const primaryTracked = Boolean(toolsFile && trackedIn(folder, [toolsFile]).has(toolsFile));
  const trackedBlocker = primaryTracked && !primaryFileConfigured ? toolsFile : null;
  const toolsState = trackedBlocker ? "tracked-missing" : toolsConfigured ? "ok" : "missing";
  const snippetFile = trackedBlocker && ["claude_code", "workbuddy", "opencode"].includes(ide) ? ".delegator/mcp-snippet.json" : null;
  const setup = `node "${slash(join(PACKAGE, "bin", "delegator.mjs"))}" install-hooks --ide=${ide}`;
  let remediation = null;
  if (trackedBlocker) {
    const fallback = fallbackFile ? ` ${ideLabel(ide)} reads ${fallbackFile} instead (local, excluded from Git); copyable snippet: ${snippetFile ?? ".delegator/mcp-snippet.json"}.` : "";
    remediation = `${trackedBlocker} is tracked in Git, so it was not changed.${fallback} Remove ${trackedBlocker} from Git tracking, then run: ${setup}. Or copy ${snippetFile ?? ".delegator/mcp-snippet.json"} into the user-scoped project settings.`;
  }
  return {
    hooksOnDisk,
    toolsOnDisk: toolsConfigured,
    reaOnDisk: servers.has(REA_SERVER),
    trackedBlocker,
    toolsState,
    hooksFile,
    toolsFile,
    toolsFallback: fallbackFile,
    fallbackOnDisk: fallbackConfigured,
    snippetFile,
    remediation,
  };
}

/**
 * Three honest tiers for every member:
 *   installed  hooksOnDisk, toolsOnDisk, trackedBlocker, toolsState
 *   runtime    activeHookSession, lastSeenAt, model, ide
 *   wake       mode beside | turn-end | poll-only, canAutoWake, fallbackCommand
 *
 * `presence` may be omitted (windows are read from disk), an array of windows,
 * a map keyed by member, or a function.
 */
export function connectionDiagnostics(manifest, { repoRoot, storageDir = null, where = {}, presence = null, now = Date.now() } = {}) {
  const root = resolve(repoRoot ?? where.repoRoot ?? process.cwd());
  const state = storageDir ?? where.storageDir ?? null;
  const w = { ...where, repoRoot: root };
  const hostRea = Boolean(findReaServer({ ...w, repoRoot: root }));
  const askByFolder = new Map();
  for (const name of memberNames(manifest)) {
    const ide = resolveIde(name, manifest.agents?.[name]);
    const tools = ide ? FILES[ide]?.tools : null;
    if (!tools) continue;
    const folder = ownFolder(name, manifest, root) ?? root;
    if (!askByFolder.has(folder)) askByFolder.set(folder, []);
    askByFolder.get(folder).push(tools);
  }
  for (const [folder, paths] of askByFolder) trackedIn(folder, paths);
  const out = {};
  for (const name of memberNames(manifest)) {
    const ide = resolveIde(name, manifest.agents?.[name]);
    const installed = ide
      ? installedFor({ repoRoot: root, manifest, name, ide, where: w })
      : { hooksOnDisk: false, toolsOnDisk: false, reaOnDisk: false, trackedBlocker: null, toolsState: "missing", hooksFile: null, toolsFile: null, toolsFallback: null, fallbackOnDisk: false, snippetFile: null, remediation: null };
    const runtime = { ...windowsFor({ repoRoot: root, storageDir: state, name, presence, now }), ide: ide ?? null, member: name };
    const wake = wakeFor(name, ide);
    const status = runtime.activeHookSession
      ? "active"
      : installed.hooksOnDisk
        ? "configured, not active yet"
        : installed.toolsOnDisk
          ? "configured (MCP only), not active yet"
          : "not configured";
    out[name] = {
      name,
      ide,
      installed,
      runtime,
      wake,
      status,
      reaMode: reaModeOf(installed.reaOnDisk, installed.toolsOnDisk, hostRea),
      toolsState: installed.toolsState,
      trackedBlocker: installed.trackedBlocker,
      remediation: installed.remediation,
    };
  }
  return out;
}

/** The two rows you add for DeepSeek Harness. Its settings are for the whole PC, so no program writes there. */
export function dshRows(repoRoot, pkg = PACKAGE) {
  const { args } = serverEntry(repoRoot, pkg);
  return [
    "- insert:",
    "  - id: thedelegator-hooks",
    "    name: '@deepseek-ai/dsh-hooks-claude-code'",
    "    config:",
    `      configPath: '${slash(resolve(repoRoot, FILES.dsh.hooks))}'`,
    "- insert:",
    "  - id: thedelegator-mcp",
    "    name: '@deepseek-ai/dsh-mcp-client'",
    "    config:",
    `      serverName: ${SERVER}`,
    "      transport: stdio",
    "      command: node",
    "      args:",
    ...args.map((a) => `      - '${a}'`),
  ].join("\n");
}
