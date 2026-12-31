/**
 * Where each IDE keeps its MCP servers, and which ones are in there.
 *
 * Only names and start commands leave this file. The same settings hold keys
 * and other servers, and those are none of TheDelegator's business.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { contentKey } from "./store.mjs";
import { ideOf, memberNames } from "./team.mjs";

/** [whose folder, file]. The user's own file first, then the project's. */
const FILES = {
  claude_code: [["home", ".claude.json"], ["project", ".mcp.json"]],
  codex: [["home", ".codex/config.toml"], ["project", ".codex/config.toml"]],
  antigravity: [["home", ".gemini/config/mcp_config.json"], ["home", ".gemini/antigravity/mcp_config.json"], ["project", ".agents/mcp_config.json"]],
  cursor: [["home", ".cursor/mcp.json"], ["project", ".cursor/mcp.json"]],
  zcode: [["home", ".zcode/cli/config.json"], ["project", ".zcode/config.json"]],
  workbuddy: [["home", ".workbuddy/mcp.json"], ["project", ".mcp.json"], ["project", ".codebuddy/mcp.json"]],
  dsh: [["home", ".dsh/cordis.patch.yml"]],
  stepcode: [["home", ".stepcode/config.toml"], ["project", ".stepcode/config.toml"]],
  opencode: [
    ["home", ".config/opencode/opencode.json"],
    ["home", ".config/opencode/opencode.jsonc"],
    ["project", "opencode.json"],
    ["project", "opencode.jsonc"],
    ["project", ".opencode/opencode.json"],
  ],
};

const slash = (path) => String(path).replaceAll("\\", "/").replace(/\/$/, "");
const samePath = (a, b) => (process.platform === "win32" ? slash(a).toLowerCase() === slash(b).toLowerCase() : slash(a) === slash(b));

/** The settings files of an IDE on this PC, whether they exist or not. `project: false` leaves out the ones in the project. */
export function settingsFiles(ide, { home = homedir(), repoRoot = null, env = process.env, project = true } = {}) {
  return (FILES[ide] ?? []).flatMap(([whose, file]) => {
    if (whose === "project") return repoRoot && project ? [join(repoRoot, file)] : [];
    // Some IDEs let the user move their folder.
    if (ide === "claude_code" && env.CLAUDE_CONFIG_DIR) return [join(env.CLAUDE_CONFIG_DIR, file)];
    if (ide === "codex" && env.CODEX_HOME) return [join(env.CODEX_HOME, "config.toml")];
    if (ide === "opencode" && env.OPENCODE_CONFIG && file.endsWith("opencode.json")) return [env.OPENCODE_CONFIG];
    if (ide === "opencode" && env.XDG_CONFIG_HOME) return [join(env.XDG_CONFIG_HOME, "opencode", file.replace(/^\.config\/opencode\//, ""))];
    return [join(home, file)];
  });
}

// ── reading three formats ────────────────────────────────────────────────────

const entry = (s) => {
  const list = Array.isArray(s?.command) ? s.command.map(String) : typeof s?.command === "string" ? [s.command] : [];
  return {
    command: list[0] ?? null,
    args: [...list.slice(1), ...(Array.isArray(s?.args) ? s.args.map(String) : [])],
  };
};

/** OpenCode also writes JSONC. Comments are dropped only while reading; writes keep the file as it is. */
function parseJson(text) {
  const clean = text.replace(/^\uFEFF/, "");
  try {
    return JSON.parse(clean);
  } catch (err) {
    let out = "";
    let quoted = false;
    let escaped = false;
    for (let i = 0; i < clean.length; i++) {
      const c = clean[i];
      const n = clean[i + 1];
      if (quoted) {
        out += c;
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') quoted = false;
        continue;
      }
      if (c === '"') {
        quoted = true;
        out += c;
        continue;
      }
      if (c === "/" && n === "/") {
        while (i < clean.length && clean[i] !== "\n") i++;
        out += "\n";
        continue;
      }
      if (c === "/" && n === "*") {
        i += 2;
        while (i < clean.length && !(clean[i] === "*" && clean[i + 1] === "/")) {
          if (clean[i] === "\n") out += "\n";
          i++;
        }
        i++;
        continue;
      }
      out += c;
    }
    try {
      return JSON.parse(out.replace(/,\s*([}\]])/g, "$1"));
    } catch {
      throw err;
    }
  }
}

function fromJson(text, repoRoot) {
  const all = parseJson(text);
  const own = repoRoot ? Object.entries(all.projects ?? {}).find(([path]) => samePath(path, resolve(repoRoot)))?.[1] : null;
  // OpenCode keeps local servers directly under `mcp.<name>` with a command array.
  const mcp = all.mcp && typeof all.mcp === "object" && !Array.isArray(all.mcp) ? all.mcp : {};
  const direct = Object.fromEntries(Object.entries(mcp).filter(([name, server]) => name !== "servers" && server && typeof server === "object" && !Array.isArray(server)));
  return Object.entries({ ...direct, ...(mcp.servers ?? {}), ...(all.mcpServers ?? {}), ...(own?.mcpServers ?? {}) }).map(([name, s]) => [name, entry(s)]);
}

const TEXT = `"(?:[^"\\\\\\n]|\\\\.)*"|'[^'\\n]*'`;
const plainText = (raw) => (raw[0] === '"' ? JSON.parse(raw) : raw.slice(1, -1));

function fromToml(text) {
  const out = [];
  for (const m of text.matchAll(/^\[mcp_servers\.(?:"([^"]+)"|([\w-]+))\][ \t]*(?:#.*)?$/gm)) {
    const rest = text.slice(m.index + m[0].length);
    const body = rest.slice(0, /^\s*\[/m.exec(rest)?.index ?? rest.length);
    const command = new RegExp(`^\\s*command\\s*=\\s*(${TEXT})`, "m").exec(body)?.[1];
    const args = new RegExp(`^\\s*args\\s*=\\s*\\[((?:\\s*(?:${TEXT})\\s*,?)*)\\s*\\]`, "m").exec(body)?.[1] ?? "";
    out.push([m[1] ?? m[2], entry({ command: command && plainText(command), args: [...args.matchAll(new RegExp(TEXT, "g"))].map((a) => plainText(a[0])) })]);
  }
  return out;
}

/** DeepSeek Harness writes YAML; only its server entries are read. */
function fromYaml(text) {
  const bare = (v) => String(v ?? "").trim().replace(/^(["'])([\s\S]*)\1$/, "$2");
  return text
    .split(/^\s*- id:/m)
    .slice(1)
    .flatMap((block) => {
      const name = /^\s*serverName:\s*(.+)$/m.exec(block)?.[1];
      if (!name) return [];
      const args = /^(\s*)args:\s*\r?\n((?:\1\s*- .+\r?\n?)*)/m.exec(block)?.[2] ?? "";
      const command = /^\s*command:\s*(.+)$/m.exec(block)?.[1];
      return [[bare(name), entry({ command: command && bare(command), args: [...args.matchAll(/^\s*- (.+)$/gm)].map((a) => bare(a[1])) })]];
    });
}

/**
 * The MCP servers an IDE has: { found, unreadable, servers: Map }. `found` is
 * false when the IDE has no settings here at all, so it says nothing.
 */
export function serversOf(ide, where = {}) {
  const servers = new Map();
  const files = settingsFiles(ide, where).filter(existsSync);
  const unreadable = [];
  for (const file of files) {
    try {
      const text = readFileSync(file, "utf8");
      const list = file.endsWith(".toml") ? fromToml(text) : file.endsWith(".yml") ? fromYaml(text) : fromJson(text, where.repoRoot);
      for (const [name, server] of list) servers.set(name.toLowerCase(), server);
    } catch {
      unreadable.push(file);
    }
  }
  return { found: files.length > 0, unreadable, servers };
}

// ── where REA is, and how an IDE can reach it ────────────────────────────────

export const usableRea = (server) => {
  const command = server?.command;
  if (!command) return false;
  if (isAbsolute(command)) return existsSync(command);
  return !win32.isAbsolute(command); // "C:\…" on Linux or Mac is another computer's path, no program name
};

function reaVersion(args) {
  const script = args.find((a) => /rea\.mjs$/.test(a));
  if (!script) return null;
  try {
    return JSON.parse(readFileSync(join(dirname(dirname(script)), "package.json"), "utf8")).version ?? null;
  } catch {
    return null;
  }
}

/** How to start REA: as some IDE does it, or from the folder its installer uses. */
export function findReaServer({ home = homedir(), repoRoot = null, env = process.env } = {}) {
  for (const ide of Object.keys(FILES)) {
    const server = serversOf(ide, { home, repoRoot, env }).servers.get("rea");
    if (!usableRea(server)) continue;
    const args = server.args.filter((a) => a !== "mcp");
    return { command: server.command, args, version: reaVersion(args) };
  }
  const folders = [env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs", "REA"), join(home, ".local", "lib")].filter(Boolean);
  for (const folder of folders) {
    const script = join(folder, "node_modules", "rea-agents", "scripts", "rea.mjs");
    if (!existsSync(script)) continue;
    // REA brings its own Node where the one on the PC may be too old for it.
    const own = readdirSync(folder).find((n) => /^node-v\d/.test(n)) ?? "";
    const nodeCandidates = process.platform === "win32"
      ? [join(folder, own, "node.exe"), join(folder, own, "bin", "node")]
      : [join(folder, own, "bin", "node"), join(folder, own, "node.exe")];
    const node = nodeCandidates.find((file) => own && existsSync(file));
    return { command: node ?? process.execPath, args: [script], version: reaVersion([script]) };
  }
  return null;
}

/**
 * How an IDE can reach REA:
 *   direct+gateway  its own MCP settings have both rea and thedelegator
 *   gateway         thedelegator's delegator_rea reaches REA found on this PC
 *   offline         neither is available
 */
export function reaModeOf(rea, delegator, hostRea) {
  if (rea === true && delegator === true) return "direct+gateway";
  if (hostRea && delegator === true) return "gateway";
  return "offline";
}

// ── where an IDE can be woken, and with which tier ───────────────────────────

const isFile = (path) => {
  try {
    return Boolean(path) && existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
};
const isDir = (path) => {
  try {
    return Boolean(path) && existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
};
const firstFile = (paths) => paths.filter(Boolean).find(isFile) ?? null;
const firstDir = (paths) => paths.filter(Boolean).find(isDir) ?? null;
const under = (root, ...parts) => (root ? join(root, ...parts) : null);

function platformDirs({ home, env = {}, platform = process.platform }) {
  const win = platform === "win32";
  return {
    local: env.LOCALAPPDATA || (win ? join(home, "AppData", "Local") : join(home, ".local", "share")),
    roaming: env.APPDATA || (win ? join(home, "AppData", "Roaming") : join(home, ".config")),
    programFiles: env.ProgramFiles || env.ProgramW6432 || "",
    binExt: win ? ".exe" : "",
    cmdExt: win ? ".cmd" : "",
  };
}

function pathDirs(env = {}, platform = process.platform) {
  const raw = String(env.PATH ?? env.Path ?? "");
  if (platform === "win32") return raw.split(";").map((d) => d.trim()).filter(Boolean);
  // On Windows test fixtures, POSIX-platform paths still carry a drive colon.
  if (/^[A-Za-z]:[\\/]/.test(raw.trim())) return (raw.match(/[A-Za-z]:[\\/][^:;]*/g) ?? []).map((d) => d.trim()).filter(Boolean);
  return raw.split(":").map((d) => d.trim()).filter(Boolean);
}

function findInDirs(dirs, names, { env = {}, platform = process.platform } = {}) {
  const exts = platform === "win32" ? String(env.PATHEXT || ".exe;.cmd;.bat;.com").split(";").map((e) => e.trim().toLowerCase()).filter(Boolean) : [""];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      for (const ext of exts) {
        const candidate = join(dir, ext && !name.toLowerCase().endsWith(ext) ? `${name}${ext}` : name);
        if (isFile(candidate)) return candidate;
      }
    }
  }
  return null;
}

function findOnPath(names, { env = {}, platform = process.platform } = {}) {
  return findInDirs(pathDirs(env, platform), names, { env, platform });
}

function latestVersionExe(base, names) {
  try {
    const versions = readdirSync(base, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const version of versions) {
      for (const name of names) {
        const file = join(base, version, name);
        if (isFile(file)) return file;
      }
    }
  } catch {}
  return null;
}

const WINDOW_PROCESS_NAMES = Object.freeze({
  opencode: ["OpenCode.exe", "opencode-cli.exe", "opencode.exe"],
  workbuddy: ["WorkBuddyAI.exe", "WorkBuddyAI-app.exe", "workbuddy.exe", "codebuddy.exe"],
  zcode: ["ZCode.exe", "zcode.exe"],
  claude_code: ["claude.exe"],
  codex: ["codex.exe"],
  antigravity: ["Antigravity.exe", "Antigravity IDE.exe"],
  cursor: ["Cursor.exe"],
  dsh: ["DeepSeek Harness.exe"],
});

/** Which tier-1 mechanism each IDE supports when its hook or plugin is installed for the project. */
const TIER1_KINDS = Object.freeze({
  opencode: "plugin",
  workbuddy: "hook",
  zcode: "hook",
  claude_code: "hook",
  codex: "hook",
  antigravity: "hook",
  cursor: "hook",
});

const TIER1_HOOK_FILES = Object.freeze({
  claude_code: [".claude/settings.local.json"],
  codex: [".codex/hooks.json"],
  antigravity: [".agents/hooks.json"],
  cursor: [".cursor/hooks.json"],
  zcode: [".zcode/config.json"],
  workbuddy: [".workbuddy/settings.local.json", ".codebuddy/settings.local.json"],
});

function delegatorHookFile(repoRoot, ide) {
  if (!repoRoot) return null;
  for (const rel of TIER1_HOOK_FILES[ide] ?? []) {
    const file = join(repoRoot, rel);
    try {
      const text = readFileSync(file, "utf8");
      if (text.includes("hook.mjs") && text.includes("--ide=")) return file;
    } catch {}
  }
  return null;
}

function opencodePluginFile(repoRoot, home, env = {}) {
  const configRoot = env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, "opencode") : join(home, ".config", "opencode");
  return firstFile([under(repoRoot, ".opencode", "plugins", "thedelegator.mjs"), join(configRoot, "plugins", "thedelegator.mjs")]);
}

const RUNTIMES = {
  opencode({ home, env, platform }) {
    const { local, roaming, binExt, cmdExt } = platformDirs({ home, env, platform });
    const win = platform === "win32";
    return {
      binary:
        findOnPath(["opencode-cli", "opencode"], { env, platform }) ??
        firstFile([
          join(local, "OpenCode", `opencode-cli${binExt}`),
          join(local, "OpenCode", `OpenCode${binExt}`),
          join(local, "Programs", "opencode", `opencode${binExt}`),
          join(local, "Programs", "@opencode-aidesktop", `OpenCode${binExt}`),
          join(home, ".opencode", "bin", `opencode${binExt}`),
          join(home, ".local", "bin", `opencode${binExt}`),
          join(roaming, "npm", `opencode${cmdExt}`),
          join(home, ".bun", "bin", `opencode${binExt}`),
          win ? null : join(home, "Applications", "OpenCode.app", "Contents", "MacOS", "OpenCode"),
          win ? null : "/Applications/OpenCode.app/Contents/MacOS/OpenCode",
        ]),
      script: null,
    };
  },
  workbuddy({ home, env, platform }) {
    const { local, roaming, binExt, cmdExt } = platformDirs({ home, env, platform });
    const wbBase = join(local, "Programs", "WorkBuddyAI");
    return {
      binary:
        findOnPath(["codebuddy", "workbuddy"], { env, platform }) ??
        firstFile([
          join(wbBase, `WorkBuddyAI${binExt}`),
          latestVersionExe(join(wbBase, "versions"), [`WorkBuddyAI-app${binExt}`, `WorkBuddyAI${binExt}`]),
          join(local, "Programs", "WorkBuddy", `WorkBuddy${binExt}`),
          join(local, "Programs", "WorkBuddy", "resources", "app", "bin", `codebuddy${cmdExt}`),
          join(local, "Programs", "CodeBuddy", `CodeBuddy${binExt}`),
          join(local, "Programs", "CodeBuddy", "resources", "app", "bin", `codebuddy${cmdExt}`),
          join(roaming, "npm", `codebuddy${cmdExt}`),
          join(roaming, "npm", `workbuddy${cmdExt}`),
          join(home, ".local", "bin", `codebuddy${binExt}`),
          join(home, ".local", "bin", `workbuddy${binExt}`),
          platform === "win32" ? null : join(home, "Applications", "WorkBuddy.app", "Contents", "MacOS", "WorkBuddy"),
          platform === "win32" ? null : "/Applications/WorkBuddy.app/Contents/MacOS/WorkBuddy",
        ]),
      script: null,
    };
  },
  zcode({ home, env, platform }) {
    const { local, roaming, programFiles, binExt, cmdExt } = platformDirs({ home, env, platform });
    const win = platform === "win32";
    return {
      binary:
        findOnPath(["zcode", "zc"], { env, platform }) ??
        firstFile([
          join(roaming, "npm", `zcode${cmdExt}`),
          join(home, ".zcode", "bin", `zcode${binExt}`),
          join(home, ".local", "bin", `zcode${binExt}`),
          win ? null : join(home, "Applications", "ZCode.app", "Contents", "MacOS", "ZCode"),
          win ? null : "/Applications/ZCode.app/Contents/MacOS/ZCode",
          under(local, "Programs", "ZCode", `ZCode${binExt}`),
          under(programFiles, "ZCode", `ZCode${binExt}`),
          win ? null : "/opt/ZCode/zcode",
          win ? null : "/usr/local/bin/zcode",
        ]),
      script: firstFile([
        under(programFiles, "ZCode", "resources", "glm", "zcode.cjs"),
        under(local, "Programs", "ZCode", "resources", "glm", "zcode.cjs"),
        win ? null : "/opt/ZCode/resources/glm/zcode.cjs",
        platform === "darwin" ? "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs" : null,
      ]),
    };
  },
  claude_code({ home, env, platform }) {
    const { local, roaming, binExt, cmdExt } = platformDirs({ home, env, platform });
    const win = platform === "win32";
    return {
      binary:
        findOnPath(["claude"], { env, platform }) ??
        firstFile([
          join(home, ".local", "bin", `claude${binExt}`),
          join(roaming, "npm", `claude${cmdExt}`),
          join(local, "Programs", "Claude", `Claude${binExt}`),
          win ? null : join(home, "Applications", "Claude.app", "Contents", "MacOS", "Claude"),
          win ? null : "/Applications/Claude.app/Contents/MacOS/Claude",
        ]),
      script: null,
    };
  },
  codex({ home, env, platform }) {
    const { roaming, binExt, cmdExt } = platformDirs({ home, env, platform });
    const codexHome = env.CODEX_HOME || join(home, ".codex");
    return {
      binary:
        findOnPath(["codex"], { env, platform }) ??
        firstFile([
          join(roaming, "npm", `codex${cmdExt}`),
          join(home, ".local", "bin", `codex${binExt}`),
          join(codexHome, "bin", `codex${binExt}`),
          platform === "win32" ? null : join(home, "Applications", "Codex.app", "Contents", "MacOS", "Codex"),
          platform === "win32" ? null : "/Applications/Codex.app/Contents/MacOS/Codex",
        ]),
      script: firstFile([join(roaming, "npm", "node_modules", "@openai", "codex", "bin", "codex.js")]),
    };
  },
  antigravity({ home, env, platform }) {
    const { local, binExt, programFiles } = platformDirs({ home, env, platform });
    const win = platform === "win32";
    return {
      binary:
        findOnPath(["antigravity", "agy"], { env, platform }) ??
        firstFile([
          join(local, "Programs", "antigravity", `Antigravity${binExt}`),
          join(local, "Programs", "Antigravity IDE", `Antigravity${binExt}`),
          under(programFiles, "Antigravity", `Antigravity${binExt}`),
          join(home, ".local", "bin", `antigravity${binExt}`),
          win ? null : join(home, "Applications", "Antigravity.app", "Contents", "MacOS", "Antigravity"),
          win ? null : "/Applications/Antigravity.app/Contents/MacOS/Antigravity",
          win ? null : join(home, "Applications", "Antigravity IDE.app", "Contents", "MacOS", "Antigravity"),
          win ? null : "/Applications/Antigravity IDE.app/Contents/MacOS/Antigravity",
        ]),
      script: null,
    };
  },
  cursor({ home, env, platform }) {
    const { local, binExt } = platformDirs({ home, env, platform });
    const win = platform === "win32";
    return {
      binary:
        findOnPath(["cursor"], { env, platform }) ??
        firstFile([
          join(local, "Programs", "cursor", `Cursor${binExt}`),
          join(local, "Programs", "Cursor", `Cursor${binExt}`),
          join(home, ".local", "bin", `cursor${binExt}`),
          win ? null : join(home, "Applications", "Cursor.app", "Contents", "MacOS", "Cursor"),
          win ? null : "/Applications/Cursor.app/Contents/MacOS/Cursor",
        ]),
      script: null,
    };
  },
  dsh({ home, env, platform }) {
    const { local, binExt } = platformDirs({ home, env, platform });
    return {
      binary:
        findOnPath(["dsh", "deepseek"], { env, platform }) ??
        firstFile([
          join(local, "Programs", "DeepSeek Harness", `DeepSeek Harness${binExt}`),
          join(home, ".local", "bin", `dsh${binExt}`),
          join(home, ".local", "bin", `deepseek-harness${binExt}`),
          join(home, ".local", "bin", `DeepSeek Harness${binExt}`),
          join(home, "Applications", "DeepSeek Harness.app", "Contents", "MacOS", "DeepSeek Harness"),
          "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness",
        ]),
      script: null,
    };
  },
  stepcode({ home, env, platform }) {
    const { local, programFiles, binExt } = platformDirs({ home, env, platform });
    const win = platform === "win32";
    return {
      binary:
        findOnPath(["stepcode", "StepCode"], { env, platform }) ??
        firstFile([
          under(programFiles, "StepCode", `StepCode${binExt}`),
          join(local, "Programs", "StepCode", `StepCode${binExt}`),
          win ? null : "/Applications/StepCode.app/Contents/MacOS/StepCode",
          win ? null : join(home, "Applications", "StepCode.app", "Contents", "MacOS", "StepCode"),
          win ? null : join(home, ".local", "bin", `stepcode${binExt}`),
          win ? null : join(home, ".local", "bin", `StepCode${binExt}`),
          win ? null : "/opt/StepCode/StepCode",
          win ? null : "/opt/stepcode/stepcode",
          win ? null : "/usr/local/bin/stepcode",
        ]),
      script: null,
    };
  },
};

function sessionStoreOf(ide, { home, env, platform, plugin = null }) {
  if (ide === "opencode") return plugin ?? null;
  if (ide === "workbuddy") {
    const projects = join(home, ".workbuddy-ai", "projects");
    return isDir(projects) ? projects : null;
  }
  if (ide === "zcode") {
    const db = join(home, ".zcode", "cli", "db", "db.sqlite");
    if (isFile(db)) return db;
    const config = join(home, ".zcode", "cli", "config.json");
    return isFile(config) ? config : null;
  }
  if (ide === "claude_code") {
    const projects = join(home, ".claude", "projects");
    return isDir(projects) ? projects : null;
  }
  if (ide === "codex") {
    const sessions = join(env.CODEX_HOME || join(home, ".codex"), "sessions");
    return isDir(sessions) ? sessions : null;
  }
  return null;
}

/**
 * Is Nimwing installed on this PC? Pure read-only checks: no commands run.
 * Returns { available, binary, python, script, home }.
 */
export function detectNimwing({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const { local, binExt, cmdExt } = platformDirs({ home, env, platform });
  const win = platform === "win32";
  const binary =
    findOnPath(["nimwing"], { env, platform }) ??
    firstFile([
      under(local, "Programs", "Nimwing", "bin", `nimwing${cmdExt}`),
      under(local, "Programs", "Nimwing", "bin", `nimwing${binExt}`),
      join(home, ".local", "bin", `nimwing${cmdExt}`),
      join(home, ".local", "bin", `nimwing${binExt}`),
      win ? null : "/usr/local/bin/nimwing",
      win ? null : "/opt/nimwing/bin/nimwing",
    ]);
  const python = firstFile([
    under(local, "Programs", "Nimwing", "runtime", "python", `python${binExt}`),
    join(home, ".nimwing", "runtime", "python", `python${binExt}`),
  ]);
  const script = firstFile([
    under(local, "Programs", "Nimwing", "scripts", "nimwing_clients.py"),
    join(home, ".nimwing", "scripts", "nimwing_clients.py"),
  ]);
  const dataDir = firstDir([join(home, ".nimwing"), under(local, "Nimwing"), under(local, "Programs", "Nimwing")]);
  return { available: Boolean(binary), binary, python, script, home: dataDir };
}

function wakeTargetOf(ide, { repoRoot, home, env, platform, nimwingAvailable }) {
  const base = {
    ide: ide ?? null,
    tier1Available: false,
    tier1Kind: null,
    tier1PluginOrHook: null,
    tier2Binary: null,
    tier2Script: null,
    sessionStorePath: null,
    windowProcessNames: [],
    nimwingAvailable,
  };
  if (!ide) return base;
  const kind = TIER1_KINDS[ide] ?? null;
  const plugin = ide === "opencode" ? opencodePluginFile(repoRoot, home, env) : null;
  const hookFile = kind === "hook" ? delegatorHookFile(repoRoot, ide) : null;
  const tier1PluginOrHook = plugin ?? hookFile;
  const runtime = RUNTIMES[ide]?.({ home, env, platform }) ?? { binary: null, script: null };
  return {
    ...base,
    tier1Available: Boolean(tier1PluginOrHook),
    tier1Kind: kind,
    tier1PluginOrHook,
    tier2Binary: runtime.binary ?? null,
    tier2Script: runtime.script ?? null,
    sessionStorePath: sessionStoreOf(ide, { home, env, platform, plugin }),
    windowProcessNames: [...(WINDOW_PROCESS_NAMES[ide] ?? [])],
  };
}

// ── wake targets: a short kept answer ───────────────────────────────────────

/** How long one answer of discoverWakeTargets is kept for the same input and files. */
export const WAKE_TARGETS_TTL_MS = 60_000;
/** Environment folders the answer depends on, besides the members and the platform. */
const WAKE_ENV_KEYS = Object.freeze(["PATH", "Path", "PATHEXT", "LOCALAPPDATA", "APPDATA", "ProgramFiles", "ProgramW6432", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "OPENCODE_CONFIG"]);
const wakeTargetsKept = new Map();

/** The whole input of one answer, so nobody else's kept answer fits. */
function wakeTargetsKey(manifest, { home, env, platform, root }) {
  const envPart = WAKE_ENV_KEYS.map((name) => `${name}=${String(env?.[name] ?? "")}`).join("\u0001");
  const members = memberNames(manifest)
    .map((name) => `${name}=${ideOf(name, manifest?.agents?.[name]) ?? ""}`)
    .sort()
    .join("\u0001");
  return [String(home ?? ""), String(platform ?? ""), root ?? "", envPart, members].join("\u0000");
}

const fileStamp = (file) => {
  try {
    const s = statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "-";
  }
};

/**
 * What "connecting an IDE" changes: the install-hooks record (rewritten on
 * every install or remove, in this or another process) and the hook/plugin
 * files themselves. When any of them changes, the kept answer is not used.
 */
function wakeTargetsState(manifest, { home, env, root }) {
  if (!root) return "";
  const parts = [contentKey(join(root, ".delegator", "hooks.json"))];
  for (const name of memberNames(manifest)) {
    const ide = ideOf(name, manifest?.agents?.[name]);
    if (!ide) continue;
    for (const rel of TIER1_HOOK_FILES[ide] ?? []) parts.push(fileStamp(join(root, rel)));
    if (ide === "opencode") {
      parts.push(fileStamp(join(root, ".opencode", "plugins", "thedelegator.mjs")));
      const configRoot = env?.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, "opencode") : join(home, ".config", "opencode");
      parts.push(fileStamp(join(configRoot, "plugins", "thedelegator.mjs")));
    }
  }
  return parts.join("|");
}

/** Forget what was kept: the next discoverWakeTargets asks the disk again. */
export function forgetWakeTargets() {
  wakeTargetsKept.clear();
}

function wakeTargetsNow(manifest, { root, home, env, platform }) {
  const nimwingAvailable = detectNimwing({ home, env, platform }).available;
  const byIde = new Map();
  const targetOf = (ide) => {
    if (!byIde.has(ide)) byIde.set(ide, wakeTargetOf(ide, { repoRoot: root, home, env, platform, nimwingAvailable }));
    return byIde.get(ide);
  };
  return Object.fromEntries(memberNames(manifest).map((name) => [name, targetOf(ideOf(name, manifest?.agents?.[name]))]));
}

/**
 * Per member: where its IDE's hook/plugin, CLI/runtime and session store live
 * on this PC, plus the process names SkyWake may target. Read-only.
 *
 * The answer is kept for 60 seconds under the whole input that made it (home,
 * the folders from env and PATH, platform, root, the members with their ides)
 * and the hook/plugin files. A different test home, env or team never gets
 * somebody else's kept answer. `fresh: true` asks the disk now; `now` lets a
 * test move the clock. The kept answer is copied, so a caller cannot change it.
 *
 * Returns { [memberName]: { ide, tier1Available, tier1Kind, tier1PluginOrHook,
 *   tier2Binary, tier2Script, sessionStorePath, windowProcessNames,
 *   nimwingAvailable } }
 */
export function discoverWakeTargets(manifest = {}, { repoRoot = null, home = homedir(), env = process.env, platform = process.platform, now = Date.now(), fresh = false } = {}) {
  const root = repoRoot ? resolve(repoRoot) : null;
  const key = `${wakeTargetsKey(manifest, { home, env, platform, root })}\u0000${wakeTargetsState(manifest, { home, env, root })}`;
  const kept = fresh ? null : wakeTargetsKept.get(key);
  if (kept && now >= kept.at && now - kept.at < WAKE_TARGETS_TTL_MS) return structuredClone(kept.result);
  const result = wakeTargetsNow(manifest, { root, home, env, platform });
  wakeTargetsKept.set(key, { at: now, result });
  if (wakeTargetsKept.size > 64) {
    for (const oldKey of [...wakeTargetsKept.keys()].slice(0, wakeTargetsKept.size - 64)) wakeTargetsKept.delete(oldKey);
  }
  return structuredClone(result);
}
