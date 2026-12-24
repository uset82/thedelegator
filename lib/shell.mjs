/**
 * Whose shell a command runs in: yours, or which IDE's.
 *
 * An IDE's shell carries its marks, and often the session its hooks report. So
 * it doesn't have to say its name in every command.
 */

import { whoIs } from "./hooks/run.mjs";
import { readWindows } from "./presence.mjs";
import { HUMAN, agentShell, findMember, memberNames } from "./team.mjs";

const MARKS = Object.freeze({
  claude_code: ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"],
  codex: ["CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED"],
  cursor: ["CURSOR_AGENT"],
  antigravity: ["ANTIGRAVITY_AGENT"],
  zcode: ["ZCODE_AGENT"],
  workbuddy: ["CODEBUDDY_AGENT"],
});
/** The same ids that the hooks of that IDE get. */
const SESSIONS = ["CODEX_THREAD_ID", "CLAUDE_CODE_SESSION_ID"];

/** The member that runs this shell, or null when that isn't certain. */
export function memberHere({ ctx, manifest, env = process.env, cwd = process.cwd() }) {
  const named = findMember(env.DELEGATOR_AGENT, manifest);
  if (named) return named;
  if (!agentShell(env)) return null;
  // One IDE started inside another one's shell has the marks of both. The newer session is its own.
  const window = readWindows(ctx)
    .filter((w) => SESSIONS.some((k) => env[k] && env[k] === w.session) && memberNames(manifest).includes(w.agent))
    .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0];
  if (window) return window.agent;
  const ides = Object.keys(MARKS).filter((ide) => MARKS[ide].some((k) => env[k]));
  return ides.length === 1 ? (whoIs({ ide: ides[0], manifest, ctx, got: { cwd, session: "shell" }, model: () => null }).name ?? null) : null;
}

/**
 * Who signs a command: the name that was given, the IDE whose shell this is,
 * or you. An IDE never signs as you: its words were recorded as yours once.
 */
export function signer(given, { manifest, root, storageDir = null }, flag = "from") {
  const name = typeof given === "string" ? given.trim() : "";
  const shell = agentShell();
  if (name && name.toLowerCase() !== HUMAN) return name;
  if (!shell) return HUMAN;
  if (name) throw new Error("Only the user signs as the user. Leave the name out, or use your own.");
  const me = memberHere({ ctx: { repoRoot: root, storageDir }, manifest });
  if (!me) throw new Error(`An agent runs this shell (${shell}), so say which one: --${flag}=<your name>. The names are: ${memberNames(manifest).join(", ")}.`);
  return me;
}
