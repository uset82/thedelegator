/**
 * Taking a task, or the shared files, from an IDE that may still be at work.
 *
 * What is safe by itself happens at once: the other one yielded, or nothing
 * shows that it still works (recovery.mjs looks at that). The rest only the
 * user can allow. It becomes a question in the team's chat, kept like a
 * proposed team change, and nothing changes until the user says yes: with a
 * click on the page, or in a terminal of their own. A yes is good for that one
 * takeover, once.
 *
 * Nothing an IDE sends counts as that yes, whatever it says.
 */

import { join } from "node:path";
import { assignmentStates, movedOn } from "./assignments.mjs";
import { MessageBus } from "./bus.mjs";
import { postMessage } from "./chat.mjs";
import { NEEDS_THE_USER, fileIn, givenUp, leaveAsItIs, reassignTask, transferSharedLeadership } from "./recovery.mjs";
import { HUMAN, NOT_OPEN, PROGRAM, TeamError, changeTeam, closeProposal, displayName, findMember, leadOf, listProposals, loadTeam, memberNames, openProposals, putToUser, readProposal, saveProposal, settleProposal } from "./team.mjs";
import { listed, minutesSay, quoted, sentence } from "./words.mjs";

const HOUR = 60 * 60_000;
const clean = (v) => String(v ?? "").trim().toLowerCase();
const busIn = ({ repoRoot, storageDir }) => new MessageBus({ storageDir: storageDir || join(repoRoot, ".delegator", "messages"), persist: true, watch: false });

// ── what an IDE asks for ─────────────────────────────────────────────────────

const THE_USER = new Set([HUMAN, "owner", "user", "the user", "you"]);

/**
 * The IDE that asks for a takeover, by its name in the team. One that says that
 * the user approved it, or that signs as the user, is refused before anything
 * is read or written.
 *
 * @param {boolean} p.approved  what the caller claims about the user's approval
 * @param {string} p.instead    how to ask the right way, in the caller's terms
 */
export function askerIn(name, manifest, { approved = false, instead }) {
  if (approved || THE_USER.has(clean(name))) throw new Error(`Only the user can approve a takeover, and nothing that an IDE sends counts as that. Nothing changed. ${instead} If it isn't safe by itself, the user is asked in the team's chat.`);
  const who = findMember(name, manifest);
  if (!who) throw new Error(`${clean(name) ? `Nobody here is called "${name}".` : "Say who asks for it."} Use your own name: ${memberNames(manifest).join(", ")}.`);
  return who;
}

/** An IDE wants a task to change hands. `p` is what reassignTask takes, and `by` the one that asks. */
export const requestTask = (p) => doOrAsk(p, "reassigned", reassignTask);

/** The same for the shared files, with what transferSharedLeadership takes. */
export const requestShared = (p) => doOrAsk(p, "transferred", transferSharedLeadership);

function doOrAsk({ reason = null, ...p }, done, run) {
  try {
    return run({ ...p, reason: reason ?? undefined, check: (takeover) => heedNo(p, takeover) });
  } catch (err) {
    if (err.code !== NEEDS_THE_USER) throw err;
    const { summary = "", remainingWork = [], acceptanceCriteria = [] } = p;
    return { [done]: false, ...ask(p, { ...err.takeover, reason, summary, remainingWork, acceptanceCriteria }) };
  }
}

/** The proposals about the same: this task, or the shared files, from this one to that one. */
const alike = (ctx, takeover) => listProposals(ctx).filter((p) => ["what", "taskId", "from", "to"].every((key) => p.takeover?.[key] === takeover[key]));

/** A no holds for an hour, also when the other one goes quiet meanwhile, or until the user writes to the one that asks. */
function heedNo({ repoRoot, storageDir = null, manifest = null, by }, takeover) {
  const ctx = { repoRoot, storageDir };
  const no = alike(ctx, takeover).filter((p) => p.state === "declined").sort((a, b) => a.settledAt.localeCompare(b.settledAt)).at(-1);
  if (!no || Date.now() - Date.parse(no.settledAt) >= HOUR) return;
  if (busIn(ctx).messages.some((m) => m.sender === HUMAN && m.timestamp > no.settledAt && (m.receiver === by || m.metadata?.to?.includes(by)))) return;
  throw new Error(`The user said no to that: ${staysSo(takeover, loadTeam(ctx) ?? manifest ?? {})} Don't do it another way. If something is different now, tell the user with delegator_send.`);
}

/** Ask the user, unless the same question still waits. */
function ask({ repoRoot, storageDir = null, manifest = null, by, sure = false }, { signs, ...takeover }) {
  const ctx = { repoRoot, storageDir };
  const team = loadTeam(ctx) ?? manifest ?? {};
  // Then it isn't said either that the one who has it wants to give it away.
  if (by === takeover.from && !sure) takeover.unsure = true;
  const open = alike(ctx, takeover).find((p) => p.state === "open" && p.by === by);
  const same = open && ["assignmentId", "lanes", "unsure"].every((key) => String(open.takeover[key]) === String(takeover[key]));
  if (open && !same) {
    try {
      closeProposal(ctx, open, { state: "replaced" });
    } catch (err) {
      if (!(err instanceof TeamError)) throw err; // the user is answering it right now
    }
  }
  const why = same ? open.takeover.why : whyNot({ ...takeover, signs }, team);
  const what = { by, takeover: { ...takeover, why } };
  const { title, text } = proposalWords(what, team);
  const asked = same ? open.id : putToUser(ctx, { ...what, said: [`${title}.`, text] }, `${title}. ${text}`, { taskId: takeover.taskId, bus: busIn(ctx) });
  const still = takeover.from ? `${displayName(takeover.from, team)} still has ${thing(takeover)}` : "nobody has them";
  return {
    asked,
    why,
    note: `${same ? "The user was asked that already, and hasn't answered yet" : "That isn't safe by itself, so the user was asked in the team's chat"}. Nothing changed: ${still}. The answer comes with delegator_next. Go on with something else until then.`,
  };
}

// ── the words for it ─────────────────────────────────────────────────────────

const thing = ({ taskId }) => taskId ?? "the shared files";

/** What a no means. */
const staysSo = (t, manifest) => (t.from ? `${displayName(t.from, manifest)} keeps ${thing(t)}.` : `${displayName(t.to, manifest)} doesn't get ${thing(t)}.`);

/** What speaks against it, in sentences. They are read later than they are written, so they say how it was. */
export function whyNot({ from, taskId, signs }, manifest) {
  const who = displayName(from, manifest);
  const say = {
    active: ({ doing }) => `${who} was still ${doing}.`,
    turn: () => `A turn that was started for ${who} from here wasn't finished.`,
    reported: ({ minutes }) => `${who} had reported on ${taskId} less than ${minutesSay(minutes)} before.`,
    uncommitted: ({ files }) => `${files.length === 1 ? "A file" : `${files.length} files`} in the folder where ${who} works ${files.length === 1 ? "wasn't" : "weren't"} committed: ${listed(files.map(fileIn), 3)}.`,
    unsure: ({ blocked }) => (blocked ? `Somebody said in the name of ${who} that ${taskId} is blocked, and it isn't certain who that was.` : `${givenUp(taskId ?? "them", who)}.`),
    nobody: () => "Nobody had them, so only the user decides who gets them.",
  };
  return signs.map((s) => say[s.sign](s));
}

/** The same as one text. What nobody has is not a matter of being safe. */
export const against = ({ from, why }) => `${from ? "That isn't safe by itself: " : ""}${why.join(" ")}`;

const CLAIMS = {
  token_limit: "it ran out of tokens",
  usage_limit: "it reached its usage limit",
  context_exhausted: "its context is full",
  session_terminated: "its session ended",
  provider_failure: "its model can't be reached",
  ide_crash: "it crashed",
  temporary_unavailable: "it isn't there for now",
  voluntary_handoff: "it handed the work over",
};

/** A proposal in the words the user reads, on the page and in a terminal: who wants what, and what a yes and a no do. */
export function proposalWords({ by, takeover: t, said = [], reason = "" }, manifest) {
  const show = (name) => displayName(name, manifest);
  if (!t) return { title: `${show(by)} proposes a team change`, text: `${said.join(" ")}${reason ? ` Why: ${reason}` : ""}`, yes: "Accept", no: "Keep the team as it is" };

  const it = thing(t);
  const taking = t.from ? `wants to take ${it} from ${show(t.from)}` : `wants ${it}`;
  const others = t.from ? `wants ${it} to go from ${show(t.from)} to ${show(t.to)}` : `wants ${show(t.to)} to get ${it}`;
  const does = by === t.to ? taking : by === t.from ? `wants to give ${it} to ${show(t.to)}` : others;
  // While you chose nobody, whoever has the shared files leads.
  const leads = !t.taskId && leadOf({ ...manifest, shared: { ...manifest.shared, owner: t.to } }) !== leadOf(manifest);
  const says = t.reason && (CLAIMS[t.reason] ?? quoted(t.reason, 200));
  const text = [
    // All of them, however many: this is what a yes gives away.
    t.lanes?.length ? `${show(t.to)} gets the files ${listed(t.lanes, t.lanes.length)} too.` : "",
    leads ? `${show(t.to)} would lead the team too, because no delegator was chosen.` : "",
    against(t),
    says ? `${show(by)} says${t.from && by !== t.from ? ` about ${show(t.from)}` : ""}: ${says}.` : "",
  ];
  return { title: `${show(by)}${t.unsure ? ", or somebody in its name," : ""} ${does}`, text: text.filter(Boolean).join(" "), yes: "Allow it once", no: t.from ? `No, ${show(t.from)} keeps ${t.taskId ? "it" : "them"}` : "No" };
}

// ── what the user answers ────────────────────────────────────────────────────

/** What waits for the user's yes or no. */
export const questionsIn = (ctx, manifest) => openProposals(ctx).filter((p) => !outdated({ ...ctx, manifest }, p));

/** Nothing is left to decide: the task, or the shared files, went another way since. */
function outdated({ repoRoot, storageDir = null, manifest, bus = null }, { takeover }) {
  if (!takeover) return false;
  const { messages } = bus ?? busIn({ repoRoot, storageDir });
  return movedOn(takeover, { work: assignmentStates({ repoRoot, storageDir, manifest, messages }), manifest });
}

/**
 * Accept or decline a proposal.
 *
 * @param {boolean} p.yours  it comes from the page, or from a terminal of the
 *   user's own. Only then a yes allows a takeover. A line typed in an IDE's chat
 *   can decline one, and answer a proposed team change.
 */
export function answerProposal({ repoRoot, storageDir = null, id, accept, via = "page", yours = false, bus = null } = {}) {
  const ctx = { repoRoot, storageDir };
  const p = readProposal(ctx, id);
  if (!p?.takeover) return settleProposal({ ...ctx, id, accept, via, bus });
  if (p.state !== "open") throw new TeamError(NOT_OPEN);
  if (accept && !yours) throw new TeamError(`A takeover is allowed on the page, or in a terminal of your own: delegator team accept ${p.id}`);

  const chat = { ...ctx, manifest: loadTeam(ctx) ?? {}, bus: bus ?? busIn(ctx) };
  chat.bus.syncFromDisk();
  if (outdated(chat, p)) {
    closeProposal(ctx, p, { state: "outdated", via });
    throw new TeamError(`${sentence(thing(p.takeover))} moved on since ${displayName(p.by, chat.manifest)} asked, so there is nothing to decide any more. Nothing changed.`);
  }
  // It hears it at its next step, and one that is waiting hears it now.
  const tell = (who, kind, text) => findMember(who, chat.manifest) && postMessage(chat, { from: PROGRAM, to: [who], text, taskId: p.takeover.taskId, metadata: { kind } });

  closeProposal(ctx, p, { state: accept ? "accepted" : "declined", via });
  if (!accept) {
    const changed = [staysSo(p.takeover, chat.manifest)];
    tell(p.by, "takeover", `The user said no: ${changed[0]}`);
    return { accepted: false, changed };
  }
  try {
    return { accepted: true, ...carryOut(chat, p, { via, tell }) };
  } catch (err) {
    saveProposal(ctx, { ...readProposal(ctx, p.id), state: "failed", problem: err.message });
    tell(p.by, "takeover", `The user said yes, but it didn't happen: ${err.message}`);
    throw err;
  }
}

function carryOut(chat, { id, by, takeover: t }, { via, tell }) {
  const { repoRoot, storageDir, manifest, bus } = chat;
  const ctx = { repoRoot, storageDir };
  const show = (name) => displayName(name, manifest);
  const it = thing(t);

  if (t.what === "shared") {
    const { changed, manifest: now } = changeTeam({ ...ctx, change: { sharedOwner: t.to }, via, bus });
    if (t.from) leaveAsItIs(ctx, { agent: t.from, files: now.shared.paths ?? [], by: HUMAN });
    if (t.from) tell(t.from, "withdrawn", `The user gave ${it} to ${show(t.to)}. ${show(t.from)} doesn't edit them any more.`);
    for (const who of new Set([by, t.to])) if (who !== t.from) tell(who, "takeover", `The user said yes: ${show(t.to)} has ${it} now.`);
    return { changed, manifest: now };
  }

  const { taskId, lanes, summary, remainingWork, acceptanceCriteria } = t;
  reassignTask({ ...ctx, taskId, fromAgent: t.from, toAgent: t.to, by: findMember(by, manifest), lanes, reason: t.reason ?? undefined, summary, remainingWork, acceptanceCriteria, approved: { proposal: id } });
  bus.syncFromDisk();
  const files = lanes.length ? `, with ${listed(lanes, lanes.length)}` : "";
  tell(t.from, "withdrawn", `The user gave ${it} to ${show(t.to)}${files}. ${show(t.from)} doesn't work on it any more.`);
  // The new one gets it as a task, so that says it already.
  if (![t.from, t.to].includes(by)) tell(by, "takeover", `The user said yes: ${show(t.to)} has ${it} now.`);
  return { changed: [`${show(t.to)} has ${it} now${files}.`], manifest: loadTeam(ctx) };
}
