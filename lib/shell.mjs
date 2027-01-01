/**
 * Whose shell a command runs in: yours, or which IDE's.
 *
 * An IDE's shell carries its marks, and often the session its hooks report. So
 * it doesn't have to say its name in every command, and can't use another one's.
 */

import { mustBe, whoCalls } from "./caller.mjs";
import { HUMAN, agentShell, isYourTerminal, memberNames } from "./team.mjs";

/** What there is to see of whoever runs this command, for caller.mjs. */
export const thisShell = ({ env = process.env, cwd = process.cwd() } = {}) => ({ agent: env.DELEGATOR_AGENT, env, cwd, yours: isYourTerminal(env) });

/** The member that runs this shell, or null when that can't be told. */
export const memberHere = ({ ctx, manifest, env, cwd }) => whoCalls(thisShell({ env, cwd }), { manifest, ctx }).name;

/**
 * Who signs a command: the name that was given, the IDE whose shell this is,
 * or you. An IDE never signs as you, or as another IDE: its words were recorded
 * as somebody else's once.
 */
export function signer(given, { manifest, root, storageDir = null }, flag = "from", seen = thisShell()) {
  const where = { manifest, ctx: { repoRoot: root, storageDir } };
  const name = typeof given === "string" ? given.trim() : "";
  const env = seen?.env ?? {};
  const shell = agentShell(env);
  if (name && name.toLowerCase() !== HUMAN) {
    mustBe(name, seen, where);
    return name;
  }
  if (!shell && seen?.yours) return HUMAN;
  if (name) throw new Error("Only the user signs as the user. Leave the name out, or use your own.");
  const me = shell ? memberHere({ ...where, env, cwd: seen?.cwd }) : null;
  if (me) return me;
  if (shell) throw new Error(`An agent runs this shell (${shell}), so say which one: --${flag}=<your name>. The names are: ${memberNames(manifest).join(", ")}.`);
  throw new Error(`Say who you are: --${flag}=<name>. The names are: ${memberNames(manifest).join(", ")}.`);
}
