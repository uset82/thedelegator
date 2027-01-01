/**
 * Keeps the team on track, without AI and without guessing.
 *
 * The hooks, the tools, the hub and `delegator supervise` all call
 * superviseOnce(). For every problem it takes the next step, and only that:
 *
 *   told what to do → reminded → on hold → your delegator is told → you are
 *
 * Each step is taken once, by whoever notices first (see cases.mjs). It writes
 * messages and small notes. It never changes, reverts or deletes work, and a
 * closed IDE isn't one that disobeys: somebody else answers instead.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { MessageBus } from "./bus.mjs";
import { closeCase, firstTime, isPaused, lastEnding, openCase, stageId, takeStep, tidy, updateCase, wasAllowed } from "./cases.mjs";
import { EVERYONE, chatOf, postMessage } from "./chat.mjs";
import { ownFolder } from "./edit-rules.mjs";
import { guides } from "./guidance.mjs";
import { findViolations } from "./lanes.mjs";
import { answeredAt, isWaitedFor, lastSign, situation, stepText, stepsFor, waitsForAnswer } from "./obligations.mjs";
import { dropTouched, markSeen, mineToDo, seenAt, touched } from "./presence.mjs";
import { readConsent, readWakeMode } from "./consent.mjs";
import {
  ASKS_REASON_WARN_MS,
  BLOCKED_REASON_WARN_MS,
  FAILED_TRIES_BEFORE_WARNING,
  REASONS,
  SILENT_AFTER_AWAKE_MS,
  TOOL_RUNNING_STUCK_MS,
  readWakeRecord,
  reasonHelp,
  reasonSay,
  verifyPendingWakes,
  wake,
  wakeEngine,
  wakeRetryDelayMs,
  writeWakeRecord,
} from "./wake.mjs";
import { contentKey } from "./store.mjs";
import { HUMAN, PROGRAM, activeLead, leadershipOf, loadTeam, readApproved, setStandIn, supervisionOf, wrongModel } from "./team.mjs";
import { askFirstFor, taskIdOf } from "./threads.mjs";
import { uncommittedFiles, verifyAgentWork } from "./verifier.mjs";
import { howText, listed, minutesSay, quoted, snippet, way } from "./words.mjs";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** After they were told, each may say one more thing. What comes then stops the talk. */
const LAST_WORDS = 2;
/** A hold stops edits, so it makes no sense for work that needs them. */
const CAN_HOLD = new Set(["answer", "review", "files", "guide"]);
const UNFINISHED = new Set(["assigned", "received", "starting", "working", "changes_requested"]);

const clean = (v) => String(v ?? "").trim().toLowerCase();
/** Shared team rooms (`everyone` and the human's direct room `human`) vs. private 1-on-1 IDE chats. */
export const isSharedChat = (chat) => chat === EVERYONE || chat === HUMAN;
const time = (iso) => {
  const t = Date.parse(iso ?? "");
  return Number.isFinite(t) ? t : 0;
};

/**
 * Look at everything once and take the steps that are due.
 *
 * @param {object} p
 * @param {string[]} [p.check]  members whose changed files are compared with their lanes now
 * @returns {{ ran: boolean, said: object[], s: object|null, look: Function, say: Function }}
 *   what was written, the situation after it, and how to look again or add a word
 */
export function superviseOnce({ repoRoot, storageDir = null, manifest = null, bus = null, now = Date.now(), check = [] } = {}) {
  const ctx = { repoRoot, storageDir };
  verifyPendingWakes(ctx, { now });
  const team = manifest ?? loadTeam(ctx);
  if (!team || supervisionOf(team).mode === "off" || isPaused(ctx)) return { ran: false, said: [], s: null };
  const mail = bus ?? new MessageBus({ storageDir: storageDir ?? join(repoRoot, ".delegator", "messages"), persist: true });
  if (bus) mail.syncFromDisk();

  const said = [];
  const say = ({ to = [], needs = [], text, chat = EVERYONE, ...metadata }) => {
    const args = { from: PROGRAM, to, text, chat, metadata: { ...metadata, to: needs } };
    try {
      return said.push(postMessage({ ...ctx, manifest: team, bus: mail }, args));
    } catch (err) {
      if (chat === HUMAN) return said.push(postMessage({ ...ctx, manifest: team, bus: mail }, { ...args, chat: EVERYONE }));
      throw err;
    }
  };
  const look = () => situation({ ...ctx, manifest: team, bus: mail, now });

  let s = look();
  // One thing moves the next: a new leader gets the questions, a passed-on
  // question is nobody's fault any more.
  for (const part of [checkLead, passOn, lateDuties, circles]) if (part(s, say)) s = look();
  for (const agent of new Set([...check, ...s.cases.filter((c) => c.kind === "files").map((c) => c.agent)])) {
    if (s.members.includes(agent) && !isPaused(ctx, agent) && checkFiles(s, agent, say)) s = look();
  }
  if (moveCases(s, say)) s = look();
  warnings(s, say);
  tidy(ctx, now);
  return { ran: true, said, s, look, say };
}

// ── the delegator is silent ──────────────────────────────────────────────────

/** While it says nothing and work waits, the backup leads, or you do. Its first sign ends that. */
function checkLead(s, say) {
  const { lead } = leadershipOf(s.manifest);
  if (!lead) return false;
  const seat = activeLead(s.manifest, s.ctx);
  const sign = lastSign(s, lead);
  const name = s.name(lead);
  if (seat.reason === "silent") {
    if (sign <= time(seat.since) || !firstTime(s.ctx, `back:${lead}:${seat.since}`, s.now)) return false;
    setStandIn(s.ctx, null);
    say({ kind: "lead", text: `${name} is back and leads again.` });
    return true;
  }
  if (seat.reason || isPaused(s.ctx, lead)) return false;
  const limit = s.set.leadSilentMinutes * MINUTE;
  if (s.now - sign < limit) return false;
  if (!s.duties.some((d) => d.who === lead && isWaitedFor(d) && s.now - d.theirs > limit)) return false;
  if (!firstTime(s.ctx, `silent:${lead}:${sign}:${readApproved(s.ctx)?.at ?? ""}`, s.now)) return false;
  setStandIn(s.ctx, { lead, since: new Date(s.now).toISOString() });
  const { name: backup } = activeLead(s.manifest, s.ctx);
  const silent = `${name} has said nothing for ${minutesSay(s.set.leadSilentMinutes)} and work is waiting`;
  say({ kind: "lead", text: backup ? `${silent}, so ${s.name(backup)} leads until it is back.` : `${silent}. Its questions and reviews go to the user until it is back.` });
  return true;
}

// ── nobody there to read it ──────────────────────────────────────────────────

/**
 * Hand one answer or review duty to the lead (or next reviewer / user), once.
 * Shared between `passOn` (closed / silent) and the Pulse Watchdog after three
 * failed wake tries (`includeUnseen: true` also returns lead-asked questions in
 * `#everyone` back to the lead; private-chat questions always stay private).
 */
function passDutyOn(s, d, say, { why, includeUnseen = false } = {}) {
  const seat = activeLead(s.manifest, s.ctx);
  if (d.decide) {
    const c = s.cases.find((x) => x.id === d.caseId);
    return Boolean(c && tellYou(s, c, say, `${why}, so this comes to you. `));
  }
  if (d.kind === "review") {
    const to = typeof d.next === "function" ? d.next() : (s.lead && s.lead !== d.who ? s.lead : HUMAN);
    if (!to || to === d.who || !firstTime(s.ctx, `moved:${d.id}:${d.who}`, s.now)) return false;
    say({
      to: [to],
      kind: "moved",
      taskId: d.taskId,
      handover: { delivery: d.deliveryId, from: d.who, to },
      text: `${why}, so ${to === HUMAN ? "the user reviews" : `${s.name(to)} reviews`} ${d.taskId ?? "the work"} by ${s.name(d.from)}.`,
    });
    return true;
  }
  if (d.kind === "answer") {
    if (d.from === PROGRAM || String(d.id ?? "").startsWith("handoff:")) return false;
    // A private 1-on-1 IDE chat stays private: never leak its words to Everyone or the lead.
    // Shared rooms (`everyone` and the human's room `human`) can hand over to the lead.
    if (!isSharedChat(d.chat)) {
      if (!includeUnseen && d.from !== HUMAN && (d.who !== seat.lead || seat.reason)) {
        if (firstTime(s.ctx, `unseen:${d.id}:${d.who}`, s.now)) {
          say({
            to: [d.from],
            kind: "unseen",
            chat: d.chat,
            text: `${why}, so nobody has answered ${s.name(d.from)} yet: ${questionOf(s, d)} Go on without it, or ask somebody else.`,
          });
        }
      }
      return false;
    }
    if (!includeUnseen) {
      if (d.from === HUMAN) return false;
      // The delegator has more time: until it counts as silent.
      if (d.who === seat.lead && !seat.reason) return false;
      if (d.from === s.lead) {
        if (firstTime(s.ctx, `unseen:${d.id}:${d.who}`, s.now)) {
          say({
            to: [d.from],
            kind: "unseen",
            chat: d.chat,
            text: `${why}, so nobody has answered ${s.name(d.from)} yet: ${questionOf(s, d)} Go on without it, or ask somebody else.`,
          });
        }
        return false;
      }
    }
    const to = s.lead && s.lead !== d.who ? s.lead : HUMAN;
    if (to === d.who || (d.from === HUMAN && to === HUMAN)) return false;
    if (!firstTime(s.ctx, `moved:${d.id}:${d.who}`, s.now)) return false;
    const text =
      to === d.from
        ? `${why}, so this question comes back to ${s.name(to)}: ${questionOf(s, d)} Take it back or ask somebody else.`
        : `${why}, so ${to === HUMAN ? "the user answers" : `${s.name(to)} answers`} ${s.name(d.from)}: ${questionOf(s, d)}`;
    say({
      to: [to],
      kind: "moved",
      chat: d.chat,
      taskId: d.taskId,
      handover: { message: d.messageId, from: d.who, to },
      text,
    });
    return true;
  }
  return false;
}

/**
 * An IDE that is closed, or finished without an answer, isn't chased: its
 * question goes to your delegator and its review to the next reviewer. What
 * you asked somebody by name stays there, and the page says it wasn't seen.
 */
function passOn(s, say) {
  let moved = false;
  for (const d of s.duties) {
    if (d.who === HUMAN || isPaused(s.ctx, d.who)) continue;
    const limit = d.minutes * MINUTE;
    if (s.now - d.theirs < limit) continue;
    const { state } = s.presence(d.who);
    const here = state === "working" || state === "listening";
    if (d.shownAt && (here || s.now - lastSign(s, d.who) < limit)) continue;

    const name = s.name(d.who);
    const why = state === "closed" ? `${name} is closed` : d.shownAt ? `${name} finished without an answer` : `${name} hasn't looked at its messages`;
    if (d.decide || d.kind === "review" || d.kind === "answer") {
      if (passDutyOn(s, d, say, { why, includeUnseen: false })) moved = true;
    } else if (state === "closed" || !d.shownAt) {
      // Work stays where it is. Whoever gave it should know it isn't moving.
      const to = d.from === HUMAN || d.from === d.who ? s.lead : d.from;
      const text = d.kind === "start" ? `${why} and hasn't seen ${d.taskId} yet.` : `${name} was closed before it finished ${d.taskId}.`;
      if (firstTime(s.ctx, `stopped:${d.id}:${s.presence(d.who).at ?? ""}`, s.now)) say({ to: to && to !== d.who ? [to] : [HUMAN], kind: "unseen", taskId: d.taskId, text });
    }
  }
  return moved;
}

const questionOf = (s, d) => quoted(s.messages.find((m) => m.id === d.messageId)?.content, 120);

// ── late answers, reviews and work ───────────────────────────────────────────

function lateDuties(s, say) {
  let opened = false;
  for (const d of s.duties) {
    if (!d.overdue || d.who === HUMAN || isPaused(s.ctx, d.who)) continue;
    if (d.decide) {
      const c = s.cases.find((x) => x.id === d.caseId);
      if (c && tellYou(s, c, say, `${s.name(d.who)} hasn't decided. `)) opened = true;
      continue;
    }
    // A correction somebody gave by hand has its own case already.
    if (s.cases.some((c) => c.duty === d.id || (d.caseId && c.id === d.caseId))) continue;
    if (lastEnding(s.ctx, d.who, d.id)?.how === "released") continue;
    const { created, case: c } = openCase(s.ctx, { agent: d.who, key: d.id, now: s.now, kind: "duty", about: d.kind, duty: d.id, taskId: d.taskId, chat: d.chat, text: d.text, short: d.short, late: d.late, how: d.how, by: PROGRAM });
    if (!created) continue;
    const waited = Math.round((s.now - Math.max(d.theirs, d.kind === "work" ? lastSign(s, d.who) : 0)) / MINUTE);
    say({ to: [d.who], chat: d.chat, kind: "correction", case: c.id, taskId: d.taskId, text: `${s.name(d.who)} ${d.late} in ${minutesSay(Math.max(1, waited))}. TheDelegator reminded it.` });
    opened = true;
  }
  return opened;
}

// ── what happens to an open case ─────────────────────────────────────────────

function isSolved(s, c) {
  if (c.kind === "duty") return !s.duties.some((d) => d.id === c.duty && d.who === c.agent);
  if (c.kind === "guide") return !c.held && !s.duties.some((d) => d.caseId === c.id && d.who === c.agent);
  return false; // files are compared with git, a talk is somebody's decision
}

function moveCases(s, say) {
  const limit = s.set.answerMinutes * MINUTE;
  let moved = false;
  for (const c of s.cases) {
    if (c.kind === "circle") continue;
    if (isSolved(s, c)) {
      moved = finish(s, c, say) || moved;
      continue;
    }
    if (isPaused(s.ctx, c.agent) || c.steps.lead || c.steps.you || c.steps.hold || waitsForAnswer(s, c)) continue;
    // Told, and at work on something else since. A turn that ended doesn't count against it.
    const seen = time(seenAt(s.ctx, stageId(c), c.agent));
    const from = Math.max(seen, answeredAt(s, c));
    if (!seen || s.now - from < limit || lastSign(s, c.agent) <= from) continue;
    if (!c.steps.back1) moved = takeStep(s.ctx, c.id, "back1", {}, s.now) || moved;
    else moved = giveUp(s, c, say) || moved;
  }
  return moved;
}

function finish(s, c, say, how = "done") {
  if (!closeCase(s.ctx, c.id, { how, now: s.now })) return false;
  if (c.held) say({ to: [c.agent], chat: c.chat ?? EVERYONE, kind: "release", taskId: c.taskId, text: `${s.name(c.agent)} can edit files again.` });
  return true;
}

/** It was told and reminded, and still didn't. In block mode it can't edit until it does. */
function giveUp(s, c, say) {
  const held = s.set.mode === "block" && CAN_HOLD.has(c.about) && takeStep(s.ctx, c.id, "hold", {}, s.now);
  const inPrivate = Boolean(c.chat) && c.chat !== EVERYONE;
  const text = `${s.name(c.agent)} still ${c.late}, after two reminders.${held ? " It can't edit files until it does." : ""}`;
  if (!s.lead || s.lead === c.agent || inPrivate) return tellYou(s, c, say, "", text) || held;
  if (!takeStep(s.ctx, c.id, "lead", {}, s.now)) return held;
  say({ to: [s.lead], needs: [s.lead], kind: "escalation", case: c.id, taskId: c.taskId, text: `${text} ${s.name(s.lead)}, what happens now? Let it go on, tell it what to do, or give the work to somebody else.` });
  return true;
}

/** The last step: it is your call. */
function tellYou(s, c, say, why = "", text = null) {
  if (!takeStep(s.ctx, c.id, "you", {}, s.now)) return false;
  const what = text ?? (c.kind === "circle" ? c.text : `${s.name(c.agent)} still ${c.late}.${c.held ? " It can't edit files until it does." : ""}`);
  say({ to: [HUMAN], needs: [HUMAN], chat: c.chat ?? EVERYONE, kind: "escalation", case: c.id, taskId: c.taskId, text: `${why}${what}` });
  return true;
}

// ── files outside a lane ─────────────────────────────────────────────────────

/**
 * What `agent` changed that isn't its own: [{ path, agent: owner }]. In its own
 * folder git tells. In a shared one git mixes everybody's changes, so only
 * what its own hooks saw it edit counts.
 */
export function strayFiles(s, agent) {
  const { repoRoot } = s.ctx;
  const own = ownFolder(agent, s.manifest, repoRoot);
  const mayStay = (v) => wasAllowed(s.ctx, agent, v.path);
  if (own && existsSync(own)) return verifyAgentWork({ agentName: agent, manifest: s.manifest, cwd: own, base: s.manifest.integrationBranch ?? null }).violations.filter((v) => !mayStay(v));

  const notes = touched(s.ctx);
  const mine = notes.filter((t) => t.agent === agent);
  if (!mine.length) return [];
  const changed = new Set(uncommittedFiles(repoRoot));
  const left = mine.filter((t) => {
    if (changed.has(t.path) && contentKey(join(repoRoot, t.path)) !== t.before) return true;
    dropTouched(s.ctx, agent, t.path); // committed, or taken back
    return false;
  });
  return findViolations(left.map((t) => t.path), agent, s.manifest).violations.filter((v) => {
    if (mayStay(v)) return false;
    // The owner went on in that file since, so it has seen what is in there.
    const at = left.find((t) => t.path === v.path)?.at;
    return !notes.some((t) => t.path === v.path && t.agent === v.agent && t.at > at);
  });
}

const fileList = (s, stray) => listed(stray.map((v) => `${v.path} (${v.agent ? s.name(v.agent) : "shared"})`), 5);

function checkFiles(s, agent, say) {
  const stray = strayFiles(s, agent);
  const open = s.cases.find((c) => c.agent === agent && c.kind === "files");
  if (!stray.length) return open ? finish(s, open, say) : false;

  const files = stray.map((v) => v.path).sort();
  if (open && JSON.stringify(open.files) === JSON.stringify(files)) return false;
  const boss = s.lead && s.lead !== agent ? s.lead : HUMAN;
  const which = fileList(s, stray);
  const said = `You changed ${files.length === 1 ? "a file that isn't yours" : "files that aren't yours"}: ${which}.`;
  const what = {
    files,
    what: said,
    text: `${said} Take back only your own change in ${files.length === 1 ? "it" : "them"}, or ask ${boss === HUMAN ? "the user" : s.name(boss)} whether it may stay. You can edit ${files.length === 1 ? "it" : "them"} for that.`,
    short: `take back its change in ${listed(files, 3)}`,
    late: `hasn't taken back its change in ${which}`,
    how: way("delegator_send", { sender: agent, receiver: boss, type: "question", needs: files, content: `May my change in ${listed(files, 3)} stay? …` }, `say --from=${agent} --to=${boss} --type=question --needs="${files.join(",")}" --text="May my change in ${listed(files, 3)} stay? …"`),
  };
  if (open) return updateCase(s.ctx, open.id, what), true;
  const { created, case: c } = openCase(s.ctx, { agent, key: "files", now: s.now, kind: "files", about: "files", by: PROGRAM, ...what });
  if (created) say({ to: [agent], kind: "correction", case: c.id, text: `${s.name(agent)} changed ${files.length === 1 ? "a file" : "files"} of somebody else: ${which}. TheDelegator told it to take that back or to ask.` });
  return created;
}

// ── two IDEs in circles ──────────────────────────────────────────────────────

/** The IDE a message is written to, when it is exactly one. */
function partnerOf(s, m, byId) {
  const from = clean(m.sender);
  const named = [clean(m.receiver), ...(m.metadata?.to ?? []).map(clean), clean(byId.get(m.metadata?.replyTo)?.sender)].filter((n) => n !== from && s.members.includes(n));
  const one = [...new Set(named)];
  return one.length === 1 ? one[0] : null;
}

/** Files opened, a hold lifted, a task taken back: that is something decided. */
const DECIDES = new Set(["allow", "release", "withdrawn"]);

/** What each two IDEs said to each other per task since something came out of it. */
function talksIn(s) {
  const talks = new Map();
  const byId = new Map();
  for (const m of s.messages) {
    if (s.now - time(m.timestamp) > DAY || time(m.timestamp) < s.since) continue;
    byId.set(m.id, m);
    const from = clean(m.sender);
    // Your word settles things for everybody in that chat.
    if (from === HUMAN && chatOf(m, s.manifest) === EVERYONE) talks.clear();
    if (!s.members.includes(from)) continue;
    const taskId = taskIdOf(m);
    if (["review_request", "review_decision", "task_assign"].includes(m.type) || DECIDES.has(m.metadata?.kind)) {
      for (const [key, t] of talks) if (t.pair.includes(from) && (!taskId || !t.taskId || t.taskId === taskId)) talks.delete(key);
      continue;
    }
    const other = partnerOf(s, m, byId);
    if (!other) continue;
    const pair = [from, other].sort();
    const key = `${pair.join("+")}|${taskId ?? ""}`;
    if (!talks.has(key)) talks.set(key, { pair, taskId, messages: [] });
    talks.get(key).messages.push(m);
  }
  return [...talks.values()];
}

function committedSince(s, names, iso) {
  const folders = new Set(names.map((n) => ownFolder(n, s.manifest, s.ctx.repoRoot) ?? s.ctx.repoRoot));
  return [...folders].filter(existsSync).some((cwd) => {
    try {
      const at = execFileSync("git", ["log", "-1", "--format=%cI", "HEAD"], { cwd, encoding: "utf8", windowsHide: true, timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trim();
      return time(at) > time(iso);
    } catch {
      return false;
    }
  });
}

function circles(s, say) {
  let changed = false;
  const going = new Set();
  for (const talk of talksIn(s)) {
    const agent = talk.pair.join("+");
    const key = `talk:${talk.taskId ?? "any"}`;
    const decided = lastEnding(s.ctx, agent, key)?.at ?? "";
    const since = talk.messages.filter((m) => m.timestamp > decided);
    // Without a task nobody can tell whether it was all about one matter.
    if (since.length < s.set.loopMessages * (talk.taskId ? 1 : 2) || talk.pair.some((n) => isPaused(s.ctx, n)) || committedSince(s, talk.pair, since[0].timestamp)) continue;
    const [a, b] = talk.pair.map(s.name);
    const about = talk.taskId ? ` about ${talk.taskId}` : "";
    const { created, case: c } = openCase(s.ctx, {
      agent,
      key,
      // Messages can be stamped a little ahead of the clock, and only later ones are said after this.
      now: Math.max(s.now, time(since.at(-1).timestamp)),
      kind: "circle",
      members: talk.pair,
      taskId: talk.taskId,
      by: PROGRAM,
      short: `${a} and ${b} went in circles${about}`,
      text: `${a} and ${b} sent each other ${since.length} messages${about}, and no commit, delivery or decision came out of it.`,
    });
    going.add(c.id);
    if (created) {
      const judge = s.lead && !talk.pair.includes(s.lead) ? s.name(s.lead) : "the user";
      say({ to: talk.pair, kind: "correction", case: c.id, taskId: talk.taskId, text: `${c.text} One more message each: agree on the next step and who does it, or ask ${judge}.` });
      changed = true;
    } else if (!c.steps.hold && !c.steps.lead && !c.steps.you && since.filter((m) => m.timestamp > c.at).length > LAST_WORDS) {
      changed = stopTalk(s, c, say) || changed;
    }
  }
  for (const c of s.cases) {
    if (c.kind !== "circle" || (going.has(c.id) && !c.steps.lead && !c.steps.you)) continue;
    // Stopped: it waits for the decision. Not stopped: something came out of it.
    const asked = s.requests.filter((r) => r.msg.metadata?.case === c.id && r.msg.metadata.kind === "escalation");
    if (asked.length ? asked.at(-1).waiting.length : c.held) continue;
    changed = closeCase(s.ctx, c.id, { how: asked.length ? "decided" : "done", now: s.now }) || changed;
  }
  return changed;
}

function stopTalk(s, c, say) {
  const held = s.set.mode === "block" && takeStep(s.ctx, c.id, "hold", {}, s.now);
  const stopped = held ? " Their talk about it is stopped." : "";
  if (!s.lead || c.members.includes(s.lead)) return tellYou(s, c, say, "", `${c.text}${stopped} Who does what?`) || held;
  if (!takeStep(s.ctx, c.id, "lead", {}, s.now)) return held;
  say({ to: [s.lead], needs: [s.lead], kind: "escalation", case: c.id, taskId: c.taskId, text: `${c.text}${stopped} ${s.name(s.lead)}, decide who does what.` });
  return true;
}

// ── things worth saying once ─────────────────────────────────────────────────

function warnings(s, say) {
  // The same task with two IDEs, and one whose IDE left the team.
  const holders = new Map();
  const hold = (taskId, agent) => holders.set(taskId, new Set([...(holders.get(taskId) ?? []), agent]));
  const to = [s.lead ?? HUMAN];
  for (const a of s.work) {
    if (a.superseded || !UNFINISHED.has(a.state) || s.now - time(a.assignedAt) >= 7 * DAY) continue;
    if (s.members.includes(a.agent)) hold(a.taskId, a.agent);
    else if (firstTime(s.ctx, `left:${a.assignmentId}`, s.now)) {
      const how = way("delegator_assign", { sender: to[0], receiver: "…", taskId: a.taskId, content: "…" }, `assign --from=${to[0]} --to=<name> --task=${a.taskId} --text="…"`);
      say({ to, kind: "warning", taskId: a.taskId, how, text: `${s.name(a.agent)} left the team before it finished ${a.taskId}: ${quoted(a.title, 120)}. Give it to somebody else.` });
    }
  }
  for (const m of s.messages) {
    const taskId = m.type === "task_claim" && s.now - time(m.timestamp) < DAY ? taskIdOf(m) : null;
    if (taskId && holders.has(taskId) && s.members.includes(clean(m.sender))) hold(taskId, clean(m.sender));
  }
  for (const [taskId, set] of holders) {
    const who = [...set].sort();
    if (who.length < 2 || !firstTime(s.ctx, `same-task:${taskId}:${who.join("+")}`, s.now)) continue;
    const how = way("delegator_withdraw", { sender: to[0], agent: "…", taskId, text: "…" }, `withdraw <name> --from=${to[0]} --task=${taskId} --text="…"`);
    say({ to, kind: "warning", taskId, how, text: `${listed(who.map(s.name))} both have ${taskId}. Only one of them should build it, so take it back from the other.` });
  }

  // Another model than the one you asked for.
  const { lead, backup, reviewer } = leadershipOf(s.manifest);
  for (const name of s.members) {
    const model = wrongModel(s.manifest, name, s.ctx);
    if (!model) continue;
    const session = s.windows.find((w) => w.agent === name && w.model)?.session ?? "";
    if (!firstTime(s.ctx, `model:${name}:${session}:${model.running}`, s.now)) continue;
    const decides = [lead, backup, reviewer].includes(name);
    say({ to: [HUMAN], kind: "warning", text: `${s.name(name)} should run ${model.wanted} and is running ${model.running}. It keeps its files${decides ? ", but it doesn't lead or review until the model is right" : ""}.` });
  }
}

// ── an IDE is about to finish ────────────────────────────────────────────────

/**
 * What an IDE still has to do before its turn ends, as text for it, or null.
 * An open correction sends it back twice at most. Something it has only just
 * got is mentioned once. After that it is somebody else's call.
 */
export function turnEnd({ agent, session = null, ...options }) {
  const run = superviseOnce({ ...options, check: [agent] });
  if (!run.ran || isPaused(run.s.ctx, agent)) return { again: null, said: run.said, s: run.s };
  const { ctx, now } = run.s;
  const mine = (id) => mineToDo(ctx, { id, agent, session, now });

  const back = new Set();
  let gaveUp = false;
  for (const c of run.s.cases) {
    if (c.agent !== agent || c.steps.lead || c.steps.you || c.steps.hold || waitsForAnswer(run.s, c) || !mine(c.id)) continue;
    const step = c.steps.back1 ? (c.steps.back2 ? null : "back2") : "back1";
    if (!step) gaveUp = giveUp(run.s, c, run.say) || gaveUp;
    else if (takeStep(ctx, c.id, step, {}, now)) back.add(c.id);
  }
  const s = back.size || gaveUp ? run.look() : run.s;
  // An answer it saw comes back once, from you or the delegator. What another IDE says is no order.
  const counts = (x) => x.kind !== "answered" || !x.shownAt || guides(x.from, s.manifest, ctx);
  const steps = stepsFor(s, agent).filter((x) => (x.about ? back.has(x.about.id) : counts(x) && mine(x.shownId) && firstTime(ctx, `last-call:${x.id}:${agent}`, now)));
  if (!steps.length) return { again: null, said: run.said, s };
  markSeen(ctx, { agent, session, now, ids: steps.flatMap((x) => x.ids) });
  return { again: beforeYouFinish(s, steps), steps, said: run.said, s };
}

function beforeYouFinish(s, steps) {
  const [first, ...rest] = steps;
  return [
    `Before you finish: ${stepText(s, first)}`,
    // What it saw before needs a reminder. What it never saw comes whole.
    ...rest.slice(0, 4).map((x) => (x.shownAt ? `Then ${snippet(x.short, 80)}${x.how ? `: ${howText(x.how, s.ctx.repoRoot)}` : "."}` : `Then this: ${stepText(s, x)}`)),
    ...(rest.length > 4 ? [`…and ${rest.length - 4} more: delegator_next shows them one by one.`] : []),
  ].join("\n");
}

// ── Pulse Watchdog: SkyWake first, code only as the reserve ──────────────────

// Every kind of owed work (obligations.mjs ORDER: rework, answer, review, start, work), plus a case to fix
// and an answer it got. "guide" and "phase" are never given by stepsFor, so they are not listed.
// "continue", "plans" and "closeout" stay out: a plan phase can wait for somebody else, and a wake every
// 15 minutes for it costs tokens for nothing.
export const ACTIONABLE_KINDS = new Set(["rework", "answer", "review", "start", "work", "fix", "answered", "propose"]);
const DEFAULT_STUCK_WORKING_MS = 3 * MINUTE;

/** What is waiting, in words a person reads: its task, else the duty or case it is (never a key). */
function waitedFor(s, who, rec) {
  const task = String(rec.taskId ?? "").trim();
  if (task) return task;
  const key = String(rec.dutyKey ?? "");
  const c = s.cases?.find((x) => x.id === key) ?? null;
  if (c) {
    if (c.chat && c.chat !== EVERYONE) return "a notice";
    const from = s.name(c.by ?? PROGRAM);
    if (c.kind === "guide") return `a correction from ${from}`;
    if (c.kind === "files") return `a note about files from ${from}`;
    if (c.kind === "circle") return "a note about two IDEs going in circles";
    if (c.kind === "duty") return `a reminder from ${from}`;
    return `a notice from ${from}`;
  }
  if (/~told-/.test(key)) return "a correction";
  if (/~files(?:\.|\b)/.test(key)) return "a note about files";
  if (/~talk-/.test(key)) return "a note about two IDEs going in circles";
  const msg = s.messages?.find((m) => m.id === (rec.messageId ?? rec.shownId));
  const from = msg && chatOf(msg, s.manifest) === EVERYONE ? s.name(msg.sender) : null;
  const kind = key.split(":")[0];
  if (kind === "answer") return from ? `a question from ${from}` : "a question";
  if (kind === "review") return from ? `a delivery from ${from} to review` : "a delivery to review";
  if (kind === "rework") return from ? `changes asked for by ${from}` : "changes to make";
  if (kind === "start") return "its task, to start";
  if (kind === "work") return "its task, to finish";
  if (kind === "answered") return from ? `the answer from ${from}` : "an answer it got";
  if (kind === "handoff") return "a handoff";
  if (kind === "continue") return "the next phase of its plans";
  if (kind === "closeout") return "the closeout";
  if (kind === "propose") return "a plan the user asked for first";
  if (kind === "plans") return "its plans";
  return "its open work";
}

/** A try's own sentence, ready to sit inside parentheses; "" when the record has none. */
const detailOf = (rec) => String(rec?.detail ?? "").replace(/\s+/g, " ").trim().replace(/\.+$/, "");

/** One plain warning after repeated failed tries for one task: name, reason, what helps. */
function wakeWarningText(s, who, rec, reasons = REASONS) {
  const task = waitedFor(s, who, rec);
  const unverified = rec.state === "sent" && !rec.verifiedAwakeAt;
  const reason = rec.reason || (unverified ? "unverified" : "failed");
  // The try's own sentence says what happened better than the general words;
  // only a record without one falls back to the reason, or to "no answer".
  const said = detailOf(rec) || (unverified ? "it didn't answer after being woken" : reasonSay(reason, reasons));
  const help = unverified ? "Check its chat and the Team page; it will keep trying while the task is open." : reasonHelp(reason, reasons);
  return `${s.name(who)} still has ${task} waiting: SkyWake couldn't wake it after ${FAILED_TRIES_BEFORE_WARNING} failed tries (${said}). ${help}`;
}

/** One plain message after a non-counting reason has held one task for half an hour. */
function blockedWakeText(s, who, rec, minutes, reasons = REASONS) {
  const task = waitedFor(s, who, rec);
  const said = detailOf(rec) || reasonSay(rec.reason, reasons);
  return `${s.name(who)} still has ${task} waiting: SkyWake hasn't woken it for ${minutes} minutes (${said}). ${reasonHelp(rec.reason, reasons)}`;
}

/** Which chat a step belongs to, falling back to its message when the step has no `chat` field (e.g. `answered`). */
export function stepChatOf(s, step) {
  const msg = s.messages?.find((m) => m.id === (step?.messageId ?? step?.shownId));
  if (msg && clean(msg.metadata?.chat) === HUMAN) return HUMAN;
  if (step?.chat) return step.chat;
  if (step?.about?.chat) return step.about.chat;
  if (msg) return chatOf(msg, s.manifest);
  return EVERYONE;
}

/** Deduplication key for `out` notices: UTC reset day (`YYYY-MM-DD`) or `"none"`, tolerant of relative-time drift. */
function outDayKey(v) {
  if (!v || v === "none") return "none";
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(v))) return String(v);
  const ms = time(v);
  return ms ? new Date(ms).toISOString().slice(0, 10) : "none";
}

/** Public/shared-room open work, questions and reviews for one IDE (private 1-on-1 IDE chats stay private). */
export function publicOpenFor(s, who) {
  const msgChat = (msg) => (clean(msg?.metadata?.chat) === HUMAN ? HUMAN : chatOf(msg, s.manifest));
  const publicWork = (a) => {
    const msg = s.messages?.find((m) => m.id === a.assignmentId);
    return !msg || isSharedChat(msgChat(msg));
  };
  const publicDuties = s.duties.filter((d) => d.who === who && isSharedChat(d.chat));
  const tasks = [
    ...new Set([
      ...s.work.filter((a) => a.agent === who && !a.superseded && UNFINISHED.has(a.state) && publicWork(a)).map((a) => a.taskId),
      ...publicDuties.filter((d) => ["start", "work", "rework"].includes(d.kind) && d.taskId).map((d) => d.taskId),
    ].filter(Boolean)),
  ];
  const questionDuties = publicDuties.filter((d) => d.kind === "answer");
  const reviewDuties = publicDuties.filter((d) => d.kind === "review");
  return { tasks, questionDuties, reviewDuties };
}

/** One plain notice to the lead when an IDE is out of balance or at its usage limit. */
function outNoticeText(s, who, rec) {
  const name = s.name(who);
  const said = detailOf(rec);
  const when = rec.until
    ? `until ${rec.until}${said ? ` (${said})` : ""}`
    : `(no reset day given${said ? `: ${said}` : ""}; SkyWake will look again in 6 hours)`;
  const { tasks, questionDuties, reviewDuties } = publicOpenFor(s, who);
  const questions = questionDuties.map((d) => `${s.name(d.from)} (${questionOf(s, d)})`);
  const reviews = reviewDuties.map((d) => `${d.taskId ?? "work"} by ${s.name(d.from)}`);
  const parts = [
    tasks.length ? `Open tasks: ${listed(tasks, 8)}.` : null,
    questions.length ? `Open questions: ${listed(questions, 5)}.` : null,
    reviews.length ? `Open reviews: ${listed(reviews, 5)}.` : null,
  ].filter(Boolean);
  return `${name} is out ${when}.${parts.length ? ` ${parts.join(" ")}` : ""} Give its open work or questions to somebody else if they can't wait.`;
}

/**
 * Automatically wake idle or stuck-working IDEs that still owe actionable work
 * and are not explicitly opted out (`mode !== "off"`). Tries happen after 1, 2,
 * 5 and 10 minutes and then every 15 while the task is open. The schedule lives
 * in the wake record, so a hub restart continues where it stopped. After 3
 * failed tries in a row one warning is written for that task. A running tool
 * gets 15 minutes before the IDE looks stuck. `engine` lets tests pass a
 * pretend SkyWake.
 */
export async function pulseIdleAgents({
  repoRoot,
  storageDir = null,
  manifest = null,
  bus = null,
  now = Date.now(),
  graceMs = 15_000,
  stuckWorkingMs = DEFAULT_STUCK_WORKING_MS,
  wakeImpl = wake,
  engine = null,
  reasons = null,
} = {}) {
  const ctx = { repoRoot, storageDir };
  const verified = verifyPendingWakes(ctx, { now });
  const team = manifest ?? loadTeam(ctx);
  if (!team || isPaused(ctx)) return { verified, woken: [], warned: [] };

  const consent = readConsent(ctx);
  const hasAnyConsented = Object.keys(team.agents ?? {}).some((name) => readWakeMode(consent, name) !== "off");
  if (!hasAnyConsented) return { verified, woken: [], warned: [] };

  const mail = bus ?? new MessageBus({ storageDir: storageDir ?? join(repoRoot, ".delegator", "messages"), persist: true, watch: false });
  if (bus) mail.syncFromDisk();
  const s = situation({ ...ctx, manifest: team, bus: mail, now });
  const say = ({ to = [], needs = [], text, chat = EVERYONE, ...metadata }) => {
    const args = { from: PROGRAM, to, text, chat, metadata: { ...metadata, to: needs } };
    try {
      return postMessage({ ...ctx, manifest: team, bus: mail }, args);
    } catch (err) {
      if (chat === HUMAN) return postMessage({ ...ctx, manifest: team, bus: mail }, { ...args, chat: EVERYONE });
      throw err;
    }
  };
  let wakeReasons = reasons;
  if (!wakeReasons && engine) {
    try {
      wakeReasons = (await wakeEngine(engine)).REASONS ?? REASONS;
    } catch {}
  }
  wakeReasons ??= REASONS;
  const woken = [];
  const warned = [];

  for (const who of s.members) {
    if (isPaused(ctx, who)) continue;
    const mode = readWakeMode(consent, who);
    if (mode === "off") continue;
    const p = s.presence(who);
    if (p.state === "listening") continue;
    // Hooks speak only before and after a tool: a running tool is not stuck
    // before 15 minutes, even though the last sign of life is older than 3.
    const runningTool = p.state === "working" && Boolean(p.doing);
    const stuckThreshold = runningTool ? Math.max(stuckWorkingMs, TOOL_RUNNING_STUCK_MS) : stuckWorkingMs;
    const lastAct = Math.max(time(p.at), lastSign(s, who));
    // Skip an IDE that is genuinely active right now; DO wake one that stuck in "working" silently past the threshold.
    if (p.state === "working" && lastAct && now - lastAct < stuckThreshold) continue;

    const askWaits = askFirstFor(mail.messages, who, { ...s.team, work: s.work });
    let rawSteps = stepsFor(s, who);
    if (askWaits.length) {
      rawSteps = rawSteps.filter((st) => !["start", "work", "rework", "fix", "continue"].includes(st.kind));
      const needsPlan = askWaits.find((w) => !w.waitingOnUser);
      if (needsPlan && !rawSteps.some((st) => st.kind === "propose")) {
        rawSteps.unshift({
          id: `propose:${needsPlan.askFirstId}`,
          kind: "propose",
          who,
          from: HUMAN,
          shownId: needsPlan.askFirstId,
          messageId: needsPlan.askFirstId,
          taskId: needsPlan.taskId,
          chat: needsPlan.chat,
          askedAt: needsPlan.msg?.timestamp ?? new Date(now).toISOString(),
        });
      }
    }
    const steps = rawSteps.filter((st) => ACTIONABLE_KINDS.has(st.kind));
    if (!steps.length) continue;
    const top = steps[0];
    const askedMs = time(top.askedAt);
    const stuckWorking = p.state === "working" && lastAct > 0 && now - lastAct >= stuckThreshold;
    if (!stuckWorking && askedMs && now - askedMs < graceMs) continue;

    const dutyKey = top.id;
    const topChat = stepChatOf(s, top);
    const prev = readWakeRecord(ctx, who);
    // An IDE that is out stays in peace across all duties until its reset time
    // (or 6 hours), unless it shows a sign of life later than the try that found
    // it out (for example after its account was topped up).
    const wasOut = Boolean(prev && prev.state === "deferred" && prev.reason === "out");
    const outTryMs = wasOut ? time(prev.sentAt) || time(prev.at) : 0;
    const outSignedSince = Boolean(wasOut && lastAct && outTryMs && lastAct > outTryMs);
    if (wasOut && !outSignedSince) {
      const outReady = time(prev.nextTryAt);
      if (outReady && now < outReady) continue;
    }
    const sameDuty = Boolean(prev && prev.dutyKey === dutyKey);
    let resetCycle = outSignedSince;
    if (sameDuty && !outSignedSince) {
      if (prev.state === "verified_awake") {
        // Awake isn't the end: while the task is open, an IDE that is silent
        // again for 10 minutes is woken again (a fresh try sequence for the task).
        const awakeMs = time(prev.verifiedAwakeAt ?? prev.sentAt);
        const silentSince = Math.max(awakeMs, lastAct);
        if (now - silentSince < SILENT_AFTER_AWAKE_MS) continue;
        resetCycle = true;
      } else {
        // Nobody waits for an "answered" step: after 3 failed tries it rests until
        // that IDE shows a new sign of life (lastAct later than the last try).
        const lastTryMs = time(prev.sentAt);
        if (top.kind === "answered" && Number(prev.failedTries ?? 0) >= FAILED_TRIES_BEFORE_WARNING) {
          if (!lastAct || lastAct <= lastTryMs) continue;
          resetCycle = true;
        } else {
          // The schedule is kept in the wake record: nextTryAt survives a hub restart.
          const ready = time(prev.nextTryAt) || lastTryMs + wakeRetryDelayMs(Number(prev.tries ?? prev.attempts ?? 1));
          if (ready && now < ready) continue;
        }
      }
    }

    const dutyLabel = top.taskId ? `${top.taskId} (${top.short || "owed work"})` : top.short || "owed work";
    const dutyText = `[TheDelegator] Wake up ${who}: resume ${dutyLabel}. Call delegator_next with agent "${who}" and handle your next step.`;

    try {
      const res = await wakeImpl(
        { repoRoot, storageDir, manifest: team },
        who,
        {
          dutyKey,
          taskId: top.taskId ?? null,
          assignmentId: top.assignmentId ?? null,
          shownId: top.shownId ?? null,
          messageId: top.messageId ?? null,
          dutyText,
          now,
          resetCycle,
          ...(engine ? { engine } : {}),
        },
      );
      woken.push({ agent: who, ...res });
    } catch (err) {
      woken.push({ agent: who, state: "failed", reason: err.reason ?? "failed", error: err.message });
      // A refused wake is still a failed try for the schedule and the warning.
      try {
        const p0 = sameDuty && !resetCycle ? prev : null;
        const tries = Number(p0?.tries ?? p0?.attempts ?? 0) + 1;
        const failedTries = Number(p0?.failedTries ?? 0) + 1;
        writeWakeRecord(ctx, who, {
          dutyKey,
          taskId: top.taskId ?? null,
          assignmentId: top.assignmentId ?? null,
          shownId: top.shownId ?? null,
          messageId: top.messageId ?? null,
          state: "failed",
          reason: err.reason ?? "failed",
          detail: err.message,
          mode,
          tier: mode === "pure-code" ? "pure-code" : "skywake",
          connector: mode === "pure-code" ? "pure-code" : "skywake",
          sentAt: new Date(now).toISOString(),
          readAt: null,
          verifiedAwakeAt: null,
          pointerFlown: false,
          attempts: tries,
          tries,
          failedTries,
          warnedAt: sameDuty ? prev.warnedAt ?? null : null,
          nextTryAt: new Date(now + wakeRetryDelayMs(tries)).toISOString(),
          baselinePresenceAt: p.at ?? null,
        });
      } catch {}
    }

    // After 3 failed tries in a row: hand over an owed answer or review to the
    // lead (once) so this IDE isn't called for that duty again, and warn the
    // user ONCE (never per try). Assigned work stays with the IDE.
    const rec = readWakeRecord(ctx, who);
    const reachedFailedLimit = Boolean(rec && rec.dutyKey === dutyKey && Number(rec.failedTries ?? 0) >= FAILED_TRIES_BEFORE_WARNING);
    if (reachedFailedLimit && (top.kind === "answer" || top.kind === "review")) {
      try {
        const why = `${s.name(who)} couldn't be woken after ${FAILED_TRIES_BEFORE_WARNING} failed tries`;
        passDutyOn(s, top, say, { why, includeUnseen: true });
      } catch {}
    }
    if (reachedFailedLimit && top.kind !== "answered" && !rec.warnedAt) {
      try {
        say({
          to: [HUMAN],
          chat: topChat,
          text: wakeWarningText(s, who, rec, wakeReasons),
          kind: "warning",
          agent: who,
          taskId: rec.taskId ?? null,
          dutyKey: rec.dutyKey ?? null,
        });
        writeWakeRecord(ctx, who, { warnedAt: new Date(now).toISOString() });
        warned.push(who);
      } catch {}
    }

    // An IDE that is out of balance or at its usage limit: tell the lead ONCE
    // per reset day who is out, until when, and which public open questions and tasks it has.
    const outKey = outDayKey(rec?.until);
    const prevOutKey = rec?.outNotifiedKey ? outDayKey(rec.outNotifiedKey) : null;
    if (rec && rec.state === "deferred" && rec.reason === "out" && (!rec.outNotifiedAt || (prevOutKey && prevOutKey !== outKey))) {
      try {
        const lead = s.lead && s.lead !== who ? s.lead : (s.secondLead && s.secondLead !== who ? s.secondLead : HUMAN);
        const { tasks: openTasks, questionDuties } = publicOpenFor(s, who);
        const openQuestions = questionDuties.map((d) => d.messageId).filter(Boolean);
        postMessage(
          { ...ctx, manifest: team, bus: mail },
          {
            from: PROGRAM,
            to: [lead],
            chat: EVERYONE,
            text: outNoticeText(s, who, rec),
            metadata: {
              kind: "warning",
              agent: who,
              reason: "out",
              until: rec.until ?? null,
              taskId: openTasks[0] ?? (isSharedChat(topChat) ? rec.taskId ?? null : null),
              tasks: openTasks,
              questions: openQuestions,
              out: true,
            },
          },
        );
        writeWakeRecord(ctx, who, { outNotifiedAt: new Date(now).toISOString(), outNotifiedKey: outKey });
        warned.push(who);
      } catch {}
    }

    // A non-counting reason never fails a try, so nobody hears about busy,
    // draft_waiting, user_active or a locked screen. If the same one holds the
    // same task for about half an hour (or 5 minutes for "asks", which only the
    // user can answer), tell the user once, with what helps.
    const warnAfter = rec?.reason === "asks" ? ASKS_REASON_WARN_MS : BLOCKED_REASON_WARN_MS;
    if (
      rec &&
      top.kind !== "answered" &&
      rec.dutyKey === dutyKey &&
      rec.state === "deferred" &&
      rec.reason &&
      rec.reason !== "out" &&
      rec.blockedSince &&
      !rec.blockedWarnedAt &&
      now - time(rec.blockedSince) >= warnAfter
    ) {
      try {
        const minutes = Math.max(1, Math.round((now - time(rec.blockedSince)) / MINUTE));
        say({
          to: [HUMAN],
          chat: topChat,
          text: blockedWakeText(s, who, rec, minutes, wakeReasons),
          kind: "warning",
          agent: who,
          taskId: rec.taskId ?? null,
          dutyKey: rec.dutyKey ?? null,
          reason: rec.reason,
          blocked: true,
        });
        writeWakeRecord(ctx, who, { blockedWarnedAt: new Date(now).toISOString() });
        warned.push(who);
      } catch {}
    }
  }

  return { verified, woken, warned };
}
