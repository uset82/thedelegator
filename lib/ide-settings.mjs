/**
 * Where each IDE keeps its MCP servers, and which ones are in there.
 *
 * Only names and start commands leave this file. The same settings hold keys
 * and other servers, and those are none of TheDelegator's business.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** [whose folder, file]. The user's own file first, then the project's. */
const FILES = {
  claude_code: [["home", ".claude.json"], ["project", ".mcp.json"]],
  codex: [["home", ".codex/config.toml"], ["project", ".codex/config.toml"]],
  antigravity: [["home", ".gemini/config/mcp_config.json"], ["home", ".gemini/antigravity/mcp_config.json"], ["project", ".agents/mcp_config.json"]],
  cursor: [["home", ".cursor/mcp.json"], ["project", ".cursor/mcp.json"]],
  zcode: [["home", ".zcode/cli/config.json"], ["project", ".zcode/config.json"]],
  workbuddy: [["home", ".workbuddy/mcp.json"], ["project", ".mcp.json"]],
  dsh: [["home", ".dsh/cordis.patch.yml"]],
};

const slash = (path) => String(path).replaceAll("\\", "/").replace(/\/$/, "");
const samePath = (a, b) => (process.platform === "win32" ? slash(a).toLowerCase() === slash(b).toLowerCase() : slash(a) === slash(b));

/** The settings files of an IDE on this PC, whether they exist or not. `project: false` leaves out the ones in the project. */
export function settingsFiles(ide, { home = homedir(), repoRoot = null, env = process.env, project = true } = {}) {
  return (FILES[ide] ?? []).flatMap(([whose, file]) => {
    if (whose === "project") return repoRoot && project ? [join(repoRoot, file)] : [];
    // Two IDEs let the user move their folder.
    if (ide === "claude_code" && env.CLAUDE_CONFIG_DIR) return [join(env.CLAUDE_CONFIG_DIR, file)];
    if (ide === "codex" && env.CODEX_HOME) return [join(env.CODEX_HOME, "config.toml")];
    return [join(home, file)];
  });
}

// ── reading three formats ────────────────────────────────────────────────────

const entry = (s) => ({ command: typeof s?.command === "string" ? s.command : null, args: Array.isArray(s?.args) ? s.args.map(String) : [] });

function fromJson(text, repoRoot) {
  const all = JSON.parse(text.replace(/^\uFEFF/, ""));
  const own = repoRoot ? Object.entries(all.projects ?? {}).find(([path]) => samePath(path, resolve(repoRoot)))?.[1] : null;
  return Object.entries({ ...(all.mcp?.servers ?? {}), ...(all.mcpServers ?? {}), ...(own?.mcpServers ?? {}) }).map(([name, s]) => [name, entry(s)]);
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
