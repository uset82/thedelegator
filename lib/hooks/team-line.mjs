/**
 * `team: …` typed in any IDE's own chat goes to the whole team.
 *
 *   team: lead codex             changes the team, like `delegator team lead codex`
 *   team: how far is the login?  a message from you, in the shared chat
 *
 * A line is a command only in its exact form. "team: add a test for the login"
 * is a message, not a new member called "a test for the login".
 */

import { postMessage } from "../chat.mjs";
import { switchControl } from "../guidance.mjs";
import { ensureTeamLogos, rememberLogos } from "../logos.mjs";
import { parseTeamWords } from "../team-cli.mjs";
import { answerProposal } from "../takeover.mjs";
import { CONTROL_MODES, HUMAN, acceptTeamFile, changeTeam, displayName, findMember, ideOf, keepApprovedTeam, loadTeam, undoTeamChange } from "../team.mjs";
import { listed, sentence } from "../words.mjs";

/** Best-effort official logo copy after a human add or an accepted proposal. */
function syncOfficialLogos(at, change = null) {
  try {
    const manifest = loadTeam(at) ?? at.manifest ?? {};
    const ctx = { ...at, manifest };
    const run = typeof ensureTeamLogos === "function"
      ? ensureTeamLogos(ctx, manifest)
      : rememberLogos(ctx, change ?? { members: manifest.agents ?? {} });
    Promise.resolve(run).catch(() => {});
  } catch {
    /* logos never block a team line */
  }
}

export const teamLine = (prompt) => /^\s*team:\s*(\S[\s\S]*)$/i.exec(prompt ?? "")?.[1].trim() ?? null;

// ── did you type it? ─────────────────────────────────────────────────────────

/** What an IDE leaves in the programs its agent starts. */
const MARKS = {
  CLAUDECODE: "claude_code",
  CODEX_SANDBOX: "codex",
  CODEX_SANDBOX_NETWORK_DISABLED: "codex",
  CODEX_THREAD_ID: "codex",
  CURSOR_AGENT: "cursor",
  GEMINI_CLI: "antigravity",
  ANTIGRAVITY_AGENT: "antigravity",
  ZCODE_AGENT: "zcode",
  CODEBUDDY_AGENT: "workbuddy",
};

/**
 * Is a person at this window? An agent can start another IDE with a prompt of
 * its own, and that one must not speak for you or wait ten minutes for news.
 */
export function youAreThere(ide, { session = null } = {}, env = process.env) {
  if (env.DELEGATOR_AGENT) return false;
  if (ide === "claude_code") {
    // It marks its own hooks like an agent's shell. Only this one tells them apart.
    const attended = env.CLAUDE_CODE_SESSION_ATTENDED;
    if (attended === undefined ? /^sdk-/.test(env.CLAUDE_CODE_ENTRYPOINT ?? "") : attended === "0") return false;
  }
  if (ide === "codex" && (env.CODEX_SANDBOX || (env.CODEX_THREAD_ID && session && env.CODEX_THREAD_ID !== session))) return false;
  return !Object.entries(MARKS).some(([mark, of]) => env[mark] && of !== ide);
}

// ── is it a command? ─────────────────────────────────────────────────────────

const isPath = (word) => /[/*.]/.test(word) && !/[.!?]$/.test(word);
const isModel = (words) => words.length === 1 || (words.length <= 3 && words.some((w) => /\d/.test(w)));

/** { change } or one of the other things you can do to the team, or null for a message. */
export function commandIn(line, manifest) {
  if (/\n/.test(line)) return null;
  const words = line.split(/\s+/);
  const verb = words[0].toLowerCase();
  const rest = words.slice(1).join(" ");
  const who = findMember(rest, manifest);
  const nobody = /^(?:none|nobody)$/i.test(rest);
  const change = () => ({ change: parseTeamWords(words, manifest) });
  switch (verb) {
    case "lead":
    case "backup":
    case "reviewer":
    case "shared":
      return who || nobody ? change() : null;
    case "second-lead":
    case "second-leader":
    case "segundo-lider":
    case "secondlead":
      return who || nobody ? change() : null;
    case "control":
      return CONTROL_MODES.includes(rest.toLowerCase()) ? change() : null;
    case "files":
    case "job":
    case "model": {
      const asked = change();
      const [name, patch] = Object.entries(asked.change?.members ?? {})[0] ?? [];
      if (!name || !findMember(name, manifest)) return null;
      const fits = { files: () => patch.owns.length > 0 && patch.owns.every(isPath), job: () => Boolean(patch.job), model: () => Boolean(patch.model) && isModel(patch.model.split(" ")) }[verb]();
      return fits ? asked : null;
    }
    case "add":
      return !who && words.length === 2 && ideOf(rest) ? change() : null;
    case "remove":
      return who ? change() : null;
    case "accept":
    case "decline":
      return /^p[a-z0-9]{6,24}$/.test(rest) ? { proposal: rest, accept: verb === "accept" } : null;
    case "undo":
    case "keep":
    case "accept-file":
      return rest ? null : { [verb]: true };
    case "pause":
    case "resume":
      return who || !rest ? { pause: verb === "pause", who } : null;
    default:
      return null;
  }
}

// ── doing it ─────────────────────────────────────────────────────────────────

function obey(ctx, command, { me, via, bus }) {
  const { manifest } = ctx;
  const at = { repoRoot: ctx.repoRoot, storageDir: ctx.storageDir };
  const said = (lines) => (lines.length ? lines.join(" ") : "Nothing to change: it was like that already.");
  if (command.change) {
    const changed = changeTeam({ ...at, change: command.change, via }).changed;
    if (command.change.members) syncOfficialLogos(at, command.change);
    return said(changed);
  }
  if (command.undo) return said(undoTeamChange({ ...at, via }).changed);
  if (command["accept-file"]) return said(acceptTeamFile({ ...at, via }).changed);
  if (command.keep) return keepApprovedTeam(at), "Your team stays, and the file says so again.";
  if (command.proposal) {
    const done = answerProposal({ ...at, id: command.proposal, accept: command.accept, via });
    if (done.accepted) syncOfficialLogos(at, done.change ?? null);
    return done.accepted ? said(done.changed) : `Declined. ${done.changed[0] ?? "The team stays as it is."}`;
  }
  switchControl({ ...ctx, bus }, { agent: command.who, paused: command.pause, at: `in ${displayName(me, manifest)}'s chat` });
  const name = command.who ? displayName(command.who, manifest) : null;
  if (command.pause) return `${name ? `${name} isn't controlled` : "The control is off for everybody"} until you write: team: resume${name ? ` ${command.who}` : ""}`;
  return name ? `${name} is controlled again.` : "The control is on again.";
}

/**
 * Do what the line says.
 *
 * @param {object} ctx  { repoRoot, storageDir, manifest, bus }; `bus` may be a function
 * @param {string} me   the member whose window it was typed in
 * @returns {{ refuse: string } | { mine: object }} `refuse` is what you see instead
 *   of a turn; `mine` is your message when this very IDE is the one to answer it
 */
export function sendTeamLine(ctx, line, { me, via }) {
  const { manifest } = ctx;
  try {
    const command = commandIn(line, manifest);
    const bus = typeof ctx.bus === "function" ? ctx.bus() : ctx.bus;
    if (command) return { refuse: obey(ctx, command, { me, via, bus }) };
    const message = postMessage({ ...ctx, bus }, { from: HUMAN, text: line });
    const asked = message.metadata.to;
    if (asked.includes(me)) return { mine: message };
    return { refuse: asked.length ? `Sent to the team. ${sentence(listed(asked.map((n) => displayName(n, manifest))))} will answer in the chat.` : "Sent to the team's chat." };
  } catch (err) {
    return { refuse: `Not sent: ${err.message}` };
  }
}
