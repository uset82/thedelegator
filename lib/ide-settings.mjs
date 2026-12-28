/**
 * Where each IDE keeps its MCP servers, and which ones are in there.
 *
 * Only names and start commands leave this file. The same settings hold keys
 * and other servers, and those are none of TheDelegator's business.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** [whose folder, file]. The user's own file first, then the project's. */
const FILES = {
  claude_code: [["home", ".claude.json"], ["project", ".mcp.json"]],
  codex: [["home", ".codex/config.toml"], ["project", ".codex/config.toml"]],
  antigravity: [["home", ".gemini/config/mcp_config.json"], ["home", ".gemini/antigravity/mcp_config.json"], ["project", ".agents/mcp_config.json"]],
  cursor: [["home", ".cursor/mcp.json"], ["project", ".cursor/mcp.json"]],
  zcode: [["home", ".zcode/cli/config.json"], ["project", ".zcode/config.json"]],
  workbuddy: [["home", ".workbuddy/mcp.json"], ["project", ".mcp.json"], ["project", ".codebuddy/mcp.json"]],
  dsh: [["home", ".dsh/cordis.patch.yml"]],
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

const usableRea = (server) => Boolean(server?.command) && (!isAbsolute(server.command) || existsSync(server.command));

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
    const node = [join(folder, own, "node.exe"), join(folder, own, "bin", "node")].find((file) => own && existsSync(file));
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
