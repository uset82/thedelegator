/**
 * What you, your delegator, or the backup while it leads can do about an IDE:
 * watch it, correct it, hold it, let it go on, and open files to it for a
 * while. Nobody does any of this for itself.
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { acknowledgeAssignment, assignmentStates, cancelAssignment, isOpen } from "./assignments.mjs";
import { MessageBus } from "./bus.mjs";
import { allowFiles, closeCase, listCases, openCase, readPauses, setPaused, takeStep, updateCase, wasAllowed } from "./cases.mjs";
import { ChatError, postMessage, senderOf, teamNow } from "./chat.mjs";
import { ownFolder } from "./edit-rules.mjs";
import { findViolations, matches, ownerOf } from "./lanes.mjs";
import { filesAsked, isBlocked, situation, stepsFor } from "./obligations.mjs";
import { touched } from "./presence.mjs";
import { stamp } from "./store.mjs";
import { HUMAN, PROGRAM, TEAM_FILE, activeLead, cleanFiles, displayName, findMember, isLeader, secondLeadOf, supervisionOf, validNames } from "./team.mjs";
import { openRequests, taskIdOf } from "./threads.mjs";
import { uncommittedFiles, verifyAgentWork } from "./verifier.mjs";
import { howText, listed, minutesSay, sentence, snippet, way } from "./words.mjs";

const where = ({ repoRoot, storageDir = null }) => ({ repoRoot, storageDir });

// ── who may ──────────────────────────────────────────────────────────────────

/** You, your delegator, the second leader, or the backup while it leads. A delegator that was silent is back when it speaks. */
export function guides(who, manifest, ctx) {
  if (who === HUMAN) return true;
  const seat = activeLead(manifest, where(ctx));
  if (who === seat.name || (who === seat.lead && seat.reason === "silent")) return true;
  return isLeader(who, manifest, where(ctx));
}

function assertGuides(ctx, by, about = null) {
  const { manifest } = ctx;
  const who = senderOf(by, manifest);
  if (who === PROGRAM || !guides(who, manifest, ctx)) {
    const { name } = activeLead(manifest, where(ctx));
    const second = secondLeadOf(manifest);
    const leaders = [name && displayName(name, manifest), second && second !== name && displayName(second, manifest)].filter(Boolean);
    throw new ChatError(`Only the user${leaders.length ? ` or ${leaders.join(" / ")}` : ""} can do that. Ask with delegator_send.`);
  }
  if (about && [].concat(about).includes(who)) throw new ChatError("Nobody does that for itself. Ask the user.");
  return who;
}

function member(manifest, name) {
  const found = findMember(name, manifest);
  if (!found) throw new ChatError(`Nobody here is called "${String(name ?? "").trim()}". Valid names: ${validNames(manifest)}.`);
  return found;
}

// ── correct, release, allow ──────────────────────────────────────────────────

/** Tell an IDE the right next step. With `hold` it can't edit anything but `files` until it is released. */
export function correct(ctx, { by, agent, text, hold = false, taskId = null, files = [], now = Date.now() }) {
  const { manifest } = ctx;
  const to = member(manifest, agent);
  const who = assertGuides(ctx, by, to);
  const { mode } = supervisionOf(manifest);
  const words = String(text ?? "").trim();
  if (!words) throw new ChatError("Say what the right next step is.");
  const paths = cleanFiles(files);
  const name = displayName(who, manifest);
  const { case: c } = openCase(where(ctx), {
    agent: to,
    key: `told:${randomUUID().slice(0, 8)}`,
    now,
    kind: "guide",
    about: "guide",
    by: who,
    taskId,
    files: paths,
    text: `${who === HUMAN ? "The user" : name} corrects you: ${words}`,
    short: `do what ${who === HUMAN ? "the user" : name} said: ${snippet(words, 60)}`,
    late: `hasn't done what ${who === HUMAN ? "the user" : name} said (${snippet(words, 60)})`,
  });
  // A hold that comes with it is part of the correction, not a step for later.
  const held = Boolean(hold) && mode === "block" && takeStep(where(ctx), c.id, "hold", { by: who }, now);
  // Asked what happens with this IDE now, this is the decision.
  const about = new Set(listCases(where(ctx), { agent: to }).map((x) => x.id));
  const asked = openRequests(ctx.bus.messages, who, teamNow(manifest, where(ctx))).findLast(({ msg }) => about.has(msg.metadata?.case) && msg.sender === PROGRAM);
  const message = postMessage(ctx, { from: who, to: [to], text: words, replyTo: asked?.msg.id, type: who === HUMAN ? null : "question", taskId, metadata: { kind: "correction", case: c.id, ...(held ? { hold: true } : {}) } });
  updateCase(where(ctx), c.id, { messageId: message.id, how: way("delegator_reply", { agent: to, messageId: message.id, text: "…" }, `reply ${message.id} --agent=${to} --text="…"`) });
  const note = hold && !held ? `Nothing is blocked: control is on "${mode}". Only the user can switch it to "block".` : null;
  return { id: message.id, case: c.id, agent: to, held, ...(note ? { note } : {}) };
}

/** What you type when it is your call: who does what for two in circles, else what the IDE has to do first. */
export function decideCase(ctx, { by, id, text }) {
  const c = listCases(where(ctx)).find((x) => x.id === id);
  if (!c) throw new ChatError(`There is no open case "${id}".`);
  return c.kind === "circle" ? release(ctx, { by, id, text }) : correct(ctx, { by, agent: c.agent, text });
}

/** Lift a hold, or decide what two IDEs in circles do. `text` is what they are told. A changed file may stay then. */
export function release(ctx, { by, agent = null, id = null, text = "", now = stamp() }) {
  const { manifest } = ctx;
  const all = listCases(where(ctx));
  const to = id ? null : member(manifest, agent);
  const found = id ? all.filter((c) => c.id === id) : all.filter((c) => c.agent === to && (c.held || c.steps.lead || c.steps.you));
  if (!found.length) throw new ChatError(id ? `There is no open case "${id}".` : `${displayName(to, manifest)} isn't on hold.`);
  const about = [...new Set(found.flatMap((c) => c.members ?? [c.agent]))];
  const who = assertGuides(ctx, by, about);
  const words = String(text ?? "").trim();
  if (!words && found.some((c) => c.kind === "circle")) throw new ChatError("Say what you decided, so both know who does what.");
  const closed = found.filter((c) => closeCase(where(ctx), c.id, { how: "released", by: who, now }));
  const names = listed(about.map((n) => displayName(n, manifest)));
  const files = [...new Set(closed.filter((c) => c.kind === "files").flatMap((c) => c.files))];
  if (files.length) allowFiles(where(ctx), { agent: about[0], files, by: who, reason: snippet(words, 200), now });
  const message = postMessage(ctx, { from: who, to: about, asks: false, text: words || `${names} can go on${files.length ? `, and its change in ${listed(files, 3)} may stay` : ""}.`, metadata: { kind: "release", releases: closed.map((c) => c.id) } });
  return { released: closed.map((c) => c.id), agents: about, id: message.id };
}

/**
 * What an IDE says about its task: received, started or blocked. One that is
 * blocked needs somebody, so that becomes a question: to whoever gave it the
 * task, else to the delegator, else to you.
 *
 * @param {object} p  what acknowledgeAssignment takes
 */
export function reportTask(p) {
  const res = acknowledgeAssignment(p);
  if (p.state !== "blocked" || !res.recorded) return res;
  const names = askForHelp(p, res.event.assignmentId).map((n) => (n === HUMAN ? "the user" : displayName(n, p.manifest)));
  return names.length ? { ...res, help: `${sentence(listed(names))} got this as a question, so don't ask again. The answer comes with delegator_next.` } : res;
}

/** @returns {string[]}  who owes the answer now */
function askForHelp({ repoRoot, storageDir = null, manifest = {} }, assignmentId) {
  const bus = new MessageBus({ storageDir: storageDir || join(repoRoot, ".delegator", "messages"), persist: true, watch: false });
  const ctx = { repoRoot, storageDir, manifest, bus };
  const s = situation(ctx);
  const a = s.work.find((x) => x.assignmentId === assignmentId);
  if (!a || !isBlocked(a)) return [];
  // Its own question about that task still waits: whoever answers it is told the rest too.
  const asked = s.requests.findLast((r) => r.waiting.length && r.msg.sender === a.agent && taskIdOf(r.msg) === a.taskId && r.msg.timestamp >= a.assignedAt);
  if (asked) return asked.waiting;
  const giver = findMember(a.assignedBy, manifest);
  const to = giver && ![a.agent, activeLead(manifest, where(ctx)).name].includes(giver) ? [giver] : [];
  try {
    return postMessage(ctx, { from: a.agent, to, type: "question", taskId: a.taskId, text: `${a.taskId} is blocked. ${a.reasonDetail}`, metadata: { blocked: a.assignmentId } }).metadata.to;
  } catch (err) {
    // The receipt stands, and the task says that it needs you.
    if (err instanceof ChatError) return [];
    throw err;
  }
}

/**
 * Take a task back: somebody else does it now, or nobody has to. Whoever gave
 * it can do that too. It also ends the work of an IDE that left the team.
 */
export function withdraw(ctx, { by, agent, taskId, text = "" }) {
  const { manifest, bus } = ctx;
  const who = senderOf(by, manifest);
  const id = String(taskId ?? "").trim().toUpperCase();
  const to = findMember(agent, manifest);
  const from = to ?? String(agent ?? "").trim().toLowerCase();
  const all = assignmentStates({ ...where(ctx), manifest, messages: bus.messages }).filter((a) => a.agent === from);
  const task = all.find((a) => a.taskId === id && isOpen(a));
  if (!task) {
    if (!all.length) member(manifest, agent); // says so when it is nobody's name
    throw new ChatError(`${displayName(from, manifest)} has no open task ${id || "with that name"}.`);
  }
  if (task.assignedBy !== who) assertGuides(ctx, who, from);
  cancelAssignment({ ...where(ctx), assignmentId: task.assignmentId, by: who, source: "chat" });
  const words = String(text ?? "").trim();
  const message = to ? postMessage(ctx, { from: who, to: [to], asks: false, taskId: id, text: words || `Leave ${id}: it isn't yours any more.`, metadata: { kind: "withdrawn" } }) : null;
  return { taskId: id, agent: from, name: displayName(from, manifest), ...(message ? { id: message.id } : {}) };
}

/** Files that stay closed whatever anybody allows. */
const KEPT = [TEAM_FILE, ".delegator/messages/x.json", ".delegator/team/current.json"];

/** Open the files an IDE asked for in a message. */
export function allowAsked(ctx, { by, id }) {
  const s = situation({ ...ctx });
  const m = s.messages.find((x) => x.id === id);
  const asked = filesAsked(s, m);
  if (!asked) throw new ChatError("That message asks for no files.");
  return allow(ctx, { by, agent: m.sender, files: asked.files, replyTo: m.id });
}

/** Open files of somebody else's to an IDE for a while. That answers its question for them. */
export function allow(ctx, { by, agent, files, minutes = 60, reason = "", replyTo = null, now = stamp() }) {
  const { manifest, bus } = ctx;
  const to = member(manifest, agent);
  const who = assertGuides(ctx, by, to);
  const paths = cleanFiles(files);
  if (!paths.length) throw new ChatError("Say which files, for example src/login/**.");
  if (KEPT.some((path) => matches(path, paths))) throw new ChatError(`${TEAM_FILE} and .delegator/ stay closed. Name the files it needs.`);
  const time = Math.round(Number(minutes));
  if (!Number.isFinite(time) || time < 1 || time > 1440) throw new ChatError("`minutes` is a number between 1 and 1440.");
  const why = snippet(reason, 200);
  const record = allowFiles(where(ctx), { agent: to, files: paths, minutes: time, by: who, reason: why, now });
  const asked = openRequests(bus.messages, who, teamNow(manifest, where(ctx))).findLast(({ msg }) => msg.sender === to && msg.metadata?.needs?.every((f) => matches(f, paths)));
  const message = postMessage(ctx, { from: who, to: [to], asks: false, replyTo: replyTo ?? asked?.msg.id, text: `${displayName(to, manifest)} may edit ${listed(paths)} for ${minutesSay(time)}.${why ? ` ${why}` : ""}`, metadata: { kind: "allow", allowed: record.id } });
  return { allowed: record.id, agent: to, files: paths, until: record.until, id: message.id };
}

// ── the off switch ───────────────────────────────────────────────────────────

/**
 * Pause the control for one IDE or for everybody, or go on. The callers refuse
 * a shell that says it is an agent's. Not every shell says so, so each use
 * shows in the chat.
 *
 * @param {boolean} [p.sure]  surely the user: the page, a terminal, a line typed in an IDE's chat
 * @param {string} [p.at]     where, when it wasn't the page: "in a terminal"
 */
export function switchControl(ctx, { agent = null, paused = true, sure = true, at = "", now = Date.now() } = {}) {
  const was = readPauses(where(ctx));
  const already = agent ? Boolean(was.agents[agent]) === paused : paused ? Boolean(was.all) : !was.all && !Object.keys(was.agents).length;
  setPaused(where(ctx), { agent, paused, now });
  if (already) return;
  const who = sure ? "The user" : "Somebody";
  const whom = agent ? displayName(agent, ctx.manifest) : "everybody";
  postMessage(ctx, { from: PROGRAM, asks: false, text: `${who} ${paused ? "paused the control" : "switched the control on again"} for ${whom}${at ? ` ${at}` : ""}.`, metadata: { kind: paused ? "paused" : "resumed", to: [] } });
}

// ── watch ────────────────────────────────────────────────────────────────────

const gitSays = (args, cwd) => {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

/** What an IDE is doing: its folder and branch, its changes against its files, and what it owes. */
export function watchAgent(s, agent) {
  const { repoRoot } = s.ctx;
  const own = ownFolder(agent, s.manifest, repoRoot);
  const apart = Boolean(own && existsSync(own));
  const folder = apart ? own : repoRoot;
  const seen = s.presence(agent);
  // In a shared folder only what its own hooks saw it edit is its work.
  const changed = apart
    ? verifyAgentWork({ agentName: agent, manifest: s.manifest, cwd: own, base: s.manifest.integrationBranch ?? null }).changedFiles
    : (() => {
        const dirty = new Set(uncommittedFiles(repoRoot));
        return touched(s.ctx, agent).map((t) => t.path).filter((p) => dirty.has(p));
      })();
  const { violations, unclaimed } = findViolations(changed, agent, s.manifest);
  const outside = new Map(violations.map((v) => [v.path, v.agent]));
  const steps = stepsFor(s, agent);
  return {
    agent,
    name: s.name(agent),
    state: seen.state,
    doing: seen.doing?.text ?? null,
    lastSign: seen.at,
    model: seen.model,
    folder: folder.replaceAll("\\", "/"),
    sharedFolder: !apart,
    branch: gitSays(["rev-parse", "--abbrev-ref", "HEAD"], folder) || null,
    commit: gitSays(["log", "-1", "--format=%h %s", "HEAD"], folder) || null,
    files: {
      own: changed.filter((p) => !outside.has(p) && !unclaimed.includes(p)),
      somebodyElses: violations.map((v) => ({ path: v.path, owner: v.agent ? s.name(v.agent) : null, ...(wasAllowed(s.ctx, agent, v.path) ? { allowed: true } : {}) })),
      nobodys: unclaimed.filter((p) => !ownerOf(p, s.manifest)),
    },
    onHold: s.cases.some((c) => c.agent === agent && c.held),
    owes: steps.map((x) => ({ what: x.text, short: x.short, late: Boolean(x.overdue), taskId: x.taskId ?? null, messageId: x.messageId ?? null, seen: Boolean(x.shownAt ?? x.about) })),
  };
}

const STATE_WORDS = { working: "is working", listening: "is waiting for messages", idle: "finished its turn", closed: "is closed", unknown: "has never reported: no hooks, no tools" };

/** The same for a person in a terminal. */
export function renderWatch(w, { repoRoot }) {
  const lines = [`${w.name} ${STATE_WORDS[w.state]}${w.doing ? `: ${w.doing}` : ""}${w.model ? ` [${w.model}]` : ""}`];
  lines.push(`Folder: ${w.folder}${w.sharedFolder ? " (shared, so only the files its hooks saw it edit are listed)" : ""}`);
  if (w.branch) lines.push(`Branch: ${w.branch}${w.commit ? `, last commit ${w.commit}` : ""}`);
  const { own, somebodyElses, nobodys } = w.files;
  if (!own.length && !somebodyElses.length && !nobodys.length) lines.push("No changed files.");
  if (own.length) lines.push(`Its own files changed: ${listed(own, 8)}`);
  if (nobodys.length) lines.push(`Files that belong to nobody: ${listed(nobodys, 8)}`);
  if (somebodyElses.length) lines.push(`Not its files: ${listed(somebodyElses.map((v) => `${v.path} (${v.owner ?? "shared"}${v.allowed ? ", allowed" : ""})`), 8)}`);
  if (w.onHold) lines.push(`On hold. Let it go on: ${howText(way(null, {}, `release ${w.agent}`), repoRoot)}`);
  lines.push(...(w.owes.length ? ["", "It still has to:", ...w.owes.map((o) => `  ${o.late ? "late: " : ""}${o.what}`)] : ["", "Nothing waits for it."]));
  return lines.join("\n");
}
