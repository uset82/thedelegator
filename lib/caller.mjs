/**
 * Who is calling: which member of the team a connection or a shell belongs to.
 *
 * The name in a call is only a word. Signing as the one who has a task was
 * enough to take it. But an IDE also says which program it is, when it connects
 * and in the shells it opens, and the team file says who works in which IDE. So
 * the name of another IDE is refused. Where it can't be told who is calling,
 * nothing counts as given up by the one who has it.
 *
 * It is no password: a program can claim to be another one. It is for an IDE
 * that mixes the names up, or takes a short cut.
 */

import { isHere, whoIs } from "./hooks/run.mjs";
import { readWindows } from "./presence.mjs";
import { IDES, displayName, findMember, ideOf, memberNames } from "./team.mjs";
import { readZCodeOperator } from "./zcode-operator.mjs";

/** What each IDE calls itself when it connects (MCP), and what it leaves in the environment of a shell or a server that it starts. */
const SIGNS = Object.freeze({
  claude_code: { client: /^claude-code/, marks: ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"] },
  codex: { client: /^codex/, marks: ["CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED"] },
  antigravity: { client: /^antigravity/, marks: ["ANTIGRAVITY_AGENT"] },
  cursor: { client: /^cursor/, marks: ["CURSOR_AGENT"] },
  zcode: { client: /^zcode/, marks: ["ZCODE_AGENT"] },
  // It gives the name that the server has in its settings, and that is ours.
  workbuddy: { client: /^(?:workbuddy|codebuddy|(?:the)?delegator$)/, marks: ["CODEBUDDY_AGENT", "CODEBUDDY_HOST_CAPABILITIES", "CODEBUDDY_SERVICE_PROXY_URL"] },
  opencode: { client: /^opencode/, marks: [] },
  stepcode: { client: /^step-?code/, marks: [] },
  dsh: { client: /^dsh-/, marks: [] },
});
/** The same ids that the hooks of that IDE get. */
const SESSIONS = ["CODEX_THREAD_ID", "CLAUDE_CODE_SESSION_ID"];

const clean = (v) => String(v ?? "").trim().toLowerCase();
const either = (words) => (words.length > 1 ? `${words.slice(0, -1).join(", ")} or ${words.at(-1)}` : words[0]);

/** The IDE a member works in. ZCode can have WorkBuddy's place, and signs as workbuddy then. */
function worksIn(name, { manifest, ctx }) {
  const ide = ideOf(name, manifest.agents?.[name]);
  const { state } = name === "workbuddy" ? readZCodeOperator(ctx.repoRoot) : { state: "absent" };
  return state === "absent" ? ide : state === "active" ? "zcode" : null;
}

/**
 * What can be told about a caller.
 *
 * @param {object} seen
 * @param {string} [seen.agent]      the name in its settings: --agent=, or DELEGATOR_AGENT
 * @param {string[]} [seen.clients]  what its client calls itself
 * @param {object} [seen.env]        the environment it runs this program in
 * @param {string} [seen.cwd]        the folder it runs it in
 * @param {{ manifest: object, ctx: object }} where
 * @returns {{ name: string|null, sure: boolean, set: boolean, ides: string[], inside: string[], other: (name: string) => boolean }}
 *   `name`: the member it is, as far as it can be told. `set`: its settings say so. `ides`: where
 *   it runs, and `inside` who works there. They are more than one when a script claims something,
 *   or one IDE was started from another one's shell. `other`: is that certainly somebody else?
 */
export function whoCalls({ agent = null, clients = [], env = {}, cwd = process.cwd() }, where) {
  const { manifest, ctx } = where;
  const ides = Object.keys(SIGNS).filter((ide) => clients.some((c) => SIGNS[ide].client.test(clean(c))) || SIGNS[ide].marks.some((k) => env[k]));
  const team = memberNames(manifest);
  const inside = ides.map((ide) => team.filter((n) => worksIn(n, where) === ide));
  // An IDE with nobody in the team has no name of its own to use, so then nothing is certain.
  const other = (name) => {
    const ide = worksIn(name, where);
    return Boolean(ide) && ides.length > 0 && !ides.includes(ide) && inside.every((names) => names.length > 0);
  };

  /** One IDE started inside another one's shell has the marks of both. The newer session is its own. */
  const bySession = () => {
    if (!SESSIONS.some((k) => env[k])) return null;
    const mine = readWindows(ctx).filter((w) => SESSIONS.some((k) => env[k] && env[k] === w.session) && team.includes(w.agent) && !other(w.agent));
    return mine.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0]?.agent ?? null;
  };
  const byIde = () => {
    if (ides.length !== 1) return null;
    const [names] = inside;
    if (names.length < 2) return names[0] ?? null;
    // Several in one IDE: the folder tells which. Some IDEs start their servers outside the project, and that tells nothing.
    return isHere(cwd, ctx.repoRoot) ? (whoIs({ ide: ides[0], manifest, ctx, got: { cwd, session: "shell" }, model: () => null }).name ?? null) : null;
  };

  const set = findMember(agent, manifest);
  const name = set ?? bySession() ?? byIde();
  return { name, sure: Boolean(name) && ides.length < 2 && !other(name), set: Boolean(set), ides, inside: inside.flat(), other };
}

/**
 * Is the caller this member? "yes" and "no" are certain, as far as a program
 * can tell. In a terminal of your own (`yours`) you act for any of them.
 */
export function isCaller(name, seen, where) {
  if (seen.yours) return "yes";
  const me = whoCalls(seen, where);
  if (me.name === name) return me.sure ? "yes" : "unsure";
  return me.other(name) || (me.set && me.sure) ? "no" : "unsure";
}

/** What to tell a caller that uses the name of somebody else. `look`: it only wants to know something about that one. */
export function notYou(name, seen, where, { look = false } = {}) {
  const me = whoCalls(seen, where);
  const show = (n) => displayName(n, where.manifest);
  const names = either(me.sure ? [me.name] : me.inside);
  const settings = me.set && me.sure;
  const you = me.sure ? `${settings ? "The settings say that you" : "You"} are ${show(me.name)}` : `You work in ${either(me.ides.map((ide) => IDES[ide].label))}`;
  if (look) return `This is about ${show(name)}. ${you}: use the name ${names}.`;
  const [ide] = me.ides;
  const wrong = settings ? "" : ` If ${name} does work in ${IDES[ide].label}, the user can say so: delegator team add ${name} --ide=${ide}`;
  return `${you}, so you can't sign as ${show(name)}. Nothing changed. Use your own name: ${names}.${wrong}`;
}

/**
 * Refuse the name of somebody else, before anything is read or written.
 *
 * @returns {boolean} whether it is certain that the caller is the one it says it is
 */
export function mustBe(given, seen, where) {
  const name = findMember(given, where.manifest);
  // Whoever needs a name says it when nobody here has that one.
  const is = name ? isCaller(name, seen, where) : "unsure";
  if (is === "no") throw new Error(notYou(name, seen, where));
  return is === "yes";
}
