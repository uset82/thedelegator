/**
 * Wake an IDE that stopped listening: one turn, because you clicked.
 *
 * Only Codex can be reached from outside, and only in the conversation you
 * allowed with `delegator consent grant`. Nothing here runs by itself.
 */

import { randomUUID } from "node:crypto";
import { CODEX_CONNECTOR, createCodexAppServerConnector } from "./connectors/codex-app-server.mjs";
import { checkStartPermission, readConsent } from "./consent.mjs";
import { displayName, ideOf } from "./team.mjs";

/** A turn that says nothing for this long isn't watched any more. It isn't stopped. */
const LONGEST_MS = 60 * 60_000;

/** Did you allow this one to be started here? */
export function canWake({ repoRoot, storageDir = null, manifest = {} }, agent) {
  if (ideOf(agent, manifest.agents?.[agent]) !== "codex") return false;
  return checkStartPermission({ consent: readConsent({ repoRoot, storageDir }), agent, project: repoRoot, connector: CODEX_CONNECTOR }).ok;
}

const running = new Set();

/**
 * Start one turn that reads the messages and does the next step.
 * Resolves when Codex took it; the connection stays open until that turn ends.
 */
export async function wake(ctx, agent, { connect = createCodexAppServerConnector } = {}) {
  const { repoRoot, storageDir = null, manifest = {} } = ctx;
  const show = displayName(agent, manifest);
  if (ideOf(agent, manifest.agents?.[agent]) !== "codex") throw new Error(`${show} can't be woken from outside. Write one word in its own window.`);
  const allowed = checkStartPermission({ consent: readConsent({ repoRoot, storageDir }), agent, project: repoRoot, connector: CODEX_CONNECTOR });
  if (!allowed.ok) throw new Error(`You haven't allowed ${show} to be started from here (${allowed.detail}). Allow it once: delegator consent grant ${agent} --thread=<conversation id>`);
  const key = `${repoRoot} ${agent}`;
  if (running.has(key)) throw new Error(`${show} was woken already and is still at work.`);
  running.add(key);

  const connector = connect({ cwd: repoRoot });
  let timer = null;
  const end = () => {
    clearTimeout(timer);
    running.delete(key);
    connector.close().catch(() => {});
  };
  try {
    const turn = await connector.startTurn({
      threadId: allowed.threadId,
      text: `[TheDelegator] The user asks you to read the team's messages. Call delegator_next with agent "${agent}", do that step, and answer what waits for you.`,
      clientId: `wake-${randomUUID()}`,
    });
    connector.on("turn_completed", (e) => {
      if (!turn.turnId || !e.turnId || e.turnId === turn.turnId) end();
    });
    connector.on("exit", end);
    timer = setTimeout(end, LONGEST_MS);
    timer.unref?.();
    return { agent, turnId: turn.turnId };
  } catch (err) {
    end();
    throw new Error(`${show} couldn't be woken: ${err.message}`);
  }
}
