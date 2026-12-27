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
import { serversOf, settingsFiles } from "../ide-settings.mjs";
import { gitHome, rootFlag } from "../project-root.mjs";
import { contentKey, readJson, stateDir, writeJson, writeText } from "../store.mjs";
import { ideOf, memberNames } from "../team.mjs";

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SERVER = "thedelegator";
const slash = (path) => path.replaceAll("\\", "/");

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
  workbuddy: { hooks: ".codebuddy/settings.local.json", tools: ".mcp.json" },
  dsh: { hooks: ".delegator/hooks-dsh.json", tools: null },
});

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

function takeOutServer(ide, data) {
  const holder = ide === "zcode" ? data.mcp?.servers : data.mcpServers;
  if (!holder?.[SERVER] || !JSON.stringify(holder[SERVER]).includes("delegator.mjs")) return;
  delete holder[SERVER];
  if (!isEmpty(holder)) return;
  if (ide !== "zcode") return void delete data.mcpServers;
  delete data.mcp.servers;
  if (isEmpty(data.mcp)) delete data.mcp;
}

const putInServer = (ide, data, root, pkg) => {
  const holder = ide === "zcode" ? ((data.mcp ??= {}).servers ??= {}) : (data.mcpServers ??= {});
  holder[SERVER] = serverEntry(root, pkg);
};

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

/** Codex keeps its servers in TOML. */
function editToml(before, entry) {
  const own = /^\[mcp_servers\.(?:"thedelegator"|thedelegator)\]/m.test((before ?? "").replace(BLOCK, ""));
  const lines = entry && [`[mcp_servers.${SERVER}]`, `command = ${JSON.stringify(entry.command)}`, `args = [${entry.args.map((a) => JSON.stringify(a)).join(", ")}]`];
  // You wrote it yourself, so it stays yours.
  return editBlock(before, 'written by "delegator install-hooks"', own ? null : lines) || null;
}

// ── git ──────────────────────────────────────────────────────────────────────

const gitSays = (args, cwd) => {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 5000 });
  } catch {
    return null;
  }
};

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

/** Which of these paths git tracks. */
const trackedIn = (folder, paths) => new Set((gitSays(["ls-files", "-z", "--", ...paths], folder) ?? "").split("\0"));

/** What keeps each of these paths out of git already: Map(path -> { source, pattern }). */
function leftOutIn(folder, paths) {
  const words = (gitSays(["check-ignore", "-v", "-z", "--", ...paths], folder) ?? "").split("\0");
  const out = new Map();
  for (let i = 0; i + 3 < words.length; i += 4) out.set(words[i + 3], { source: words[i], pattern: words[i + 2] });
  return out;
}

/** Leave exactly these files out of git, on this PC only. What others leave out already needs no second line. */
function leaveOut(ctx, files, folders) {
  const lists = new Map();
  const linesOf = (folder) => {
    const list = existsSync(folder) ? excludeFile(folder) : null;
    if (list && !lists.has(list)) lists.set(list, new Set());
    return lists.get(list);
  };
  folders.forEach(linesOf);
  const all = files.filter((f) => !f.path.startsWith(".delegator/"));
  if (files.length) all.push({ folder: resolve(ctx.repoRoot), path: ".delegator/hooks.json", line: ".delegator/" });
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
    const its = ideOf(name, manifest.agents[name]);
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
export function planHooks({ repoRoot, storageDir = null, manifest, ide = null, agent = null, remove = false, where = {}, pkg = PACKAGE }) {
  const record = readRecord({ repoRoot, storageDir });
  const files = new Map();
  const jobs = places({ repoRoot, manifest, ide, agent });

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

  for (const job of jobs.filter((j) => !j.missing)) {
    const { hooks, tools } = FILES[job.ide];
    // DeepSeek Harness runs its hooks in every project, so they find out where they are.
    const root = job.ide === "dsh" ? null : repoRoot;
    change(job, hooks, "hooks", (data) => (remove ? takeOutHooks(job.ide, data) : putInHooks(job.ide, data, root, pkg)));
    if (!tools || (remove ? stillUsed(job, tools) : hasTools(job.ide, { folder: job.folder, repoRoot, where }))) continue;
    change(job, tools, "tools", (data) => (remove ? takeOutServer(job.ide, data) : putInServer(job.ide, data, repoRoot, pkg)));
  }

  const inGit = new Map([...new Set([...files.values()].map((f) => f.folder))].map((folder) => [folder, trackedIn(folder, [...files.values()].filter((f) => f.folder === folder).map((f) => f.path))]));
  for (const f of files.values()) {
    const edit = f.path.endsWith(".toml") ? (text) => editToml(text, remove ? null : serverEntry(repoRoot, pkg)) : (text) => editJson(text, (data) => f.changes.forEach((fn) => fn(data)));
    const was = record[f.abs];
    f.before = existsSync(f.abs) ? readFileSync(f.abs, "utf8") : null;
    // Nobody touched it since we wrote it, so what was there before comes back as it was.
    f.untouched = Boolean(was && contentKey(f.abs) === was.wrote);
    const original = remove && f.untouched && was.original && existsSync(was.original) ? readFileSync(was.original, "utf8") : null;
    try {
      f.after = original ?? edit(f.before);
      if (f.after === null && f.before !== null && !was?.created) f.after = f.path.endsWith(".toml") ? "" : "{}\n";
      f.state = f.after === f.before ? "same" : f.after === null ? "delete" : "write";
    } catch (err) {
      f.state = "unreadable";
      f.why = err.message;
    }
    if (f.state !== "same" && inGit.get(f.folder).has(f.path)) f.state = "tracked";
    if (!remove && (f.state === "tracked" || f.state === "unreadable")) f.snippet = edit(null);
    delete f.changes;
  }
  return { remove, jobs, files: [...files.values()] };
}

/** Do it: tell git to leave the files out, back up, write, and remember what was there. */
export function applyPlan({ repoRoot, storageDir = null, plan, now = new Date() }) {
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
        };
      }
    } catch (err) {
      f.state = "failed";
      f.why = err.message;
    }
  }
  if (plan.remove) {
    for (const f of plan.files) if (f.state === "same") delete record[f.abs];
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

/** Do an IDE's settings start the hooks? If you also have to allow them there, its first hook shows it. */
export function isConnected({ repoRoot, manifest, name, where = {} }) {
  const ide = ideOf(name, manifest.agents?.[name]);
  if (!FILES[ide]) return false;
  const file = ide === "dsh" ? settingsFiles("dsh", where)[0] : join(ownFolder(name, manifest, repoRoot) ?? repoRoot, FILES[ide].hooks);
  try {
    const text = readFileSync(file, "utf8");
    return ide === "dsh" ? text.includes("hooks-dsh.json") : text.includes("hook.mjs") && text.includes("--ide=");
  } catch {
    return false;
  }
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
