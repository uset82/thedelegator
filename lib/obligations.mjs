/**
 * Who owes what to whom, by when, and the exact way to do it.
 *
 * Worked out from the messages, the receipts and the team as they are at this
 * moment. Nothing is stored here, so when you choose another delegator its
 * open questions and reviews are the new one's at once.
 */

import { assignmentStates, isOpen, movedOn, taskReviewer } from "./assignments.mjs";
import { integrationCheck } from "./board.mjs";
import { isPaused, listCases, openedSince, stageId } from "./cases.mjs";
import { EVERYONE, chatOf, nextTaskId, secondLeadNow, teamNow } from "./chat.mjs";
import { ownFolder } from "./edit-rules.mjs";
import { loadPlans, plansView } from "./plans.mjs";
import { afterAnswer, readPermission } from "./permissions.mjs";
import { presenceOf, readWindows, seenAt } from "./presence.mjs";
import { readJson, stateDir } from "./store.mjs";
import { HUMAN, PROGRAM, activeLead, displayName, memberNames, readApproved, readProposal, reviewerFor, supervisionOf } from "./team.mjs";
import { readHeartbeats } from "./telemetry.mjs";
import { askFirstFor, askFirstWaits, decides, requestsIn, reviewerHandoffs, taskIdOf } from "./threads.mjs";
import { hasCommit } from "./verifier.mjs";
import { howText, listed, quoted, sentence, snippet, way } from "./words.mjs";
import { basename, join } from "node:path";

const MINUTE = 60_000;
/** Work and questions older than this are history: shown, never chased. */
const FRESH_MS = 7 * 24 * 60 * MINUTE;
/** Questions from before messages said who must answer. Most were settled in passing. */
const OLD_STYLE_MS = 24 * 60 * MINUTE;
/** An answer nothing came of is shown again for this long. */
const USE_MS = 30 * MINUTE;

const clean = (v) => String(v ?? "").trim().toLowerCase();
const time = (iso) => {
  const t = Date.parse(iso ?? "");
  return Number.isFinite(t) ? t : 0;
};

// ── the situation ────────────────────────────────────────────────────────────

/**
 * Everything the chat, the tools and the supervisor need, read once.
 *
 * @param {object} p  { repoRoot, storageDir, manifest, bus, now }
 */
export function situation({ repoRoot, storageDir = null, manifest = {}, bus, now = Date.now() }) {
  const ctx = { repoRoot, storageDir };
  const messages = bus.messages;
  const team = teamNow(manifest, ctx);
  const cases = listCases(ctx);
  const work = assignmentStates({ repoRoot, storageDir, manifest, messages, now });
  const approved = readApproved(ctx);
  const seat = activeLead(manifest, ctx);
  const s = {
    ctx,
    manifest,
    now,
    messages,
    team,
    members: memberNames(manifest),
    lead: team.lead,
    secondLead: team.secondLead ?? secondLeadNow(manifest),
    /** Since when that one leads: you chose it, or it took over. */
    leadSince: Math.max(time(approved?.at), time(seat.since)),
    set: supervisionOf(manifest),
    since: time(approved?.controlSince),
    windows: readWindows(ctx),
    heartbeats: readHeartbeats({ repoRoot, storageDir }),
    cases,
    work,
    requests: requestsIn(messages, team),
    name: (n) => displayName(n, manifest),
  };
  // What was settled another way waits for nobody.
  for (const r of s.requests) if (r.waiting.length && settledCard(s, r.msg)) r.waiting = [];
  s.presence = (agent) => presenceOf(ctx, agent, { now, windows: s.windows });
  s.duties = dutiesIn(s);
  s.outgoingQuestions = (agent) => outgoingQuestions(s, agent);
  return s;
}

/**
 * Questions this caller asked that still wait for somebody else.
 * `next` uses this so "Nothing waits for you" never hides an unanswered question.
 */
export function outgoingQuestions(s, agent) {
  const me = clean(agent);
  const out = [];
  for (const r of s.requests) {
    if (clean(r.msg.sender) !== me || !r.waiting.length) continue;
    const ageMinutes = Math.max(0, Math.round((s.now - time(r.msg.timestamp)) / MINUTE));
    for (const who of r.waiting) {
      out.push({
        messageId: r.msg.id,
        waitingOn: who,
        askedAt: r.msg.timestamp,
        ageMinutes,
        taskId: taskIdOf(r.msg),
        snippet: snippet(r.msg.content, 80),
      });
    }
  }
  return out;
}

// ── duties ───────────────────────────────────────────────────────────────────

/** It said that it can't go on, and why. */
export const isBlocked = (a) => a.state === "needs_intervention" && a.reason === "blocked";

/** A proposal that still waits for your yes or no. A takeover doesn't once the task has moved on by itself. */
export const waitsForYou = (s, p) => p?.state === "open" && !(p.takeover && movedOn(p.takeover, s));

/** A question that was already settled another way: a proposal, a permission, a case, a task that goes on. */
function settledCard(s, msg) {
  const { proposal, permission, case: caseId, blocked, needs } = msg.metadata ?? {};
  const state = (folder, id) => readJson(join(stateDir(s.ctx), ...folder, `${id}.json`))?.state ?? "gone";
  if (proposal) return !waitsForYou(s, readProposal(s.ctx, proposal));
  if (permission) return state(["supervision", "permissions"], permission) !== "open";
  if (caseId) return !s.cases.some((c) => c.id === caseId);
  if (blocked) return !s.work.some((a) => a.assignmentId === blocked && isBlocked(a));
  if (needs) return needs.every((f) => openedSince(s.ctx, clean(msg.sender), f, msg.timestamp));
  return false;
}

/** The newest question of an IDE whether what it changed in somebody else's files may stay. */
const askedToKeep = (s, c) =>
  s.requests.findLast(({ msg, asked }) => clean(msg.sender) === c.agent && msg.timestamp >= c.at && asked.some((n) => n === HUMAN || n === s.lead) && (msg.metadata?.needs ? c.files.every((f) => msg.metadata.needs.includes(f)) : c.files.every((f) => msg.content.includes(basename(f)))));

/** It asked, so until the answer there is nothing more to do about that case. */
export const waitsForAnswer = (s, c) => c.kind === "files" && Boolean(askedToKeep(s, c)?.waiting.length);
const answerAbout = (s, c) => (c.kind === "files" ? Object.values(askedToKeep(s, c)?.answers ?? {}).at(-1) : null);
/** From then on it is its turn again. */
export const answeredAt = (s, c) => time(answerAbout(s, c)?.timestamp);

/** The files a question asks for, and whether they were changed already. Null when it asks for none. */
export function filesAsked(s, m) {
  const c = s.cases.find((x) => x.kind === "files" && x.agent === clean(m?.sender) && askedToKeep(s, x)?.msg.id === m.id);
  const files = m?.metadata?.needs ?? c?.files;
  return files ? { files, changed: Boolean(c) } : null;
}

/**
 * What a blocked IDE asked about its task, and the newest words to it since
 * then from somebody who can help. A real user didn't answer the question but
 * wrote "I committed it for you, go on", and the task stayed blocked.
 */
function helpFor(s, a) {
  const at = a.history.findLast((h) => h.kind === "intervention")?.at ?? a.assignedAt;
  const since = (m) => m.timestamp >= at;
  const question = s.requests.findLast((r) => clean(r.msg.sender) === a.agent && taskIdOf(r.msg) === a.taskId && r.msg.timestamp >= a.assignedAt && (r.waiting.length || since(r.msg) || Object.values(r.answers).some(since))) ?? null;
  const helps = new Set([HUMAN, s.lead, a.assignedBy, ...(question?.asked ?? [])]);
  const reply = s.messages.findLast((m) => {
    if (m.timestamp <= at || !helps.has(clean(m.sender)) || clean(m.sender) === a.agent) return false;
    const on = m.metadata?.replyTo;
    if (question && on === question.msg.id) return true;
    // The answer to something it asked before it was blocked says nothing about that.
    if (on && on !== a.assignmentId && s.messages.some((x) => x.id === on && x.timestamp < at && taskIdOf(x) !== a.taskId)) return false;
    return (clean(m.receiver) === a.agent || (m.metadata?.to ?? []).includes(a.agent)) && [null, a.taskId].includes(taskIdOf(m));
  }) ?? null;
  return { question, reply, waits: !reply && (!question || question.waiting.length > 0) };
}

/** The task a question is about, when the same IDE says that this task is blocked. Whoever answers has to know both. */
export function alsoBlocked(s, m) {
  if (!m || m.metadata?.blocked) return null;
  const [who, taskId] = [clean(m.sender), taskIdOf(m)];
  return s.work.find((a) => a.agent === who && a.taskId === taskId && !a.superseded && isBlocked(a) && a.reasonDetail) ?? null;
}

/** What an IDE asked for and can't go on without, in sentences. */
export function waitsFor(s, agent) {
  const stuck = s.work.filter((a) => a.agent === agent && !a.superseded && isBlocked(a) && helpFor(s, a).waits);
  const tasks = stuck.filter((a) => !a.unsure).map((a) => a.taskId);
  // Somebody else may have said that, and it would stop for nothing.
  const doubtful = stuck.filter((a) => a.unsure).map((a) => a.taskId);
  const files = s.cases.filter((c) => c.agent === agent && waitsForAnswer(s, c));
  const lines = [
    ...(tasks.length ? [`${listed(tasks)} ${tasks.length > 1 ? "are blocked and wait" : "is blocked and waits"} for an answer.`] : []),
    ...(doubtful.length ? [`Somebody said in your name that you can't go on with ${listed(doubtful)}, and it isn't certain who that was. If that wasn't you, go on and say that you started: delegator_receipt with state "started".`] : []),
    ...files.map((c) => `${sentence(s.name(askedToKeep(s, c).waiting[0]))} decides whether your change in ${listed(c.files, 3)} may stay.`),
  ];
  // `next` says "Nothing waits for you" only together with these, so an
  // unanswered question is never hidden. Other wait lines already say why.
  if (lines.length) return lines;
  return outgoingQuestions(s, agent).map((q) => `Waiting on ${s.name(q.waitingOn)} for your question (${q.ageMinutes}m): ${quoted(q.snippet)}`);
}

/** Two IDEs whose talk was stopped wait for a decision, not for each other. */
const talkStopped = (s, a, b, taskId) => s.cases.some((c) => c.kind === "circle" && c.held && c.members.includes(a) && c.members.includes(b) && (!c.taskId || c.taskId === taskId));

/** Lifting a hold, with the decision in words. */
const releaseWay = (who, c) =>
  c.kind === "circle"
    ? way("delegator_release", { sender: who, case: c.id, text: "…" }, `release --from=${who} --case=${c.id} --text="…"`)
    : way("delegator_release", { sender: who, agent: c.agent, text: "…" }, `release ${c.agent} --from=${who} --text="…"`);

function saidYes(s, msg) {
  const plan = s.messages.find(m => m.id === msg.metadata?.replyTo);
  return `The user said yes to your plan${plan ? `: ${quoted(plan.content, 160)}` : ""}. Do it now, and answer when it is done.`;
}

function answerDuties(s) {
  const out = [];
  for (const r of s.requests) {
    const { msg } = r;
    if (!r.waiting.length || msg.type === "task_assign" && msg.metadata?.receipts) continue;
    const age = s.now - time(msg.timestamp);
    if (age > (msg.metadata?.chat ? FRESH_MS : OLD_STYLE_MS)) continue;
    const about = s.cases.find((c) => c.id === msg.metadata?.case) ?? null;
    for (const who of r.waiting) {
      if (who !== HUMAN && !s.members.includes(who)) continue;
      const from = clean(msg.sender);
      const taskId = taskIdOf(msg);
      if (talkStopped(s, who, from, taskId) || taskFrom(s, r, who)) continue;
      // TheDelegator asks somebody to decide about another member.
      const decide = about && about.agent !== who && from === PROGRAM;
      out.push({
        id: `answer:${msg.id}`,
        kind: "answer",
        who,
        from,
        shownId: msg.id,
        messageId: msg.id,
        taskId,
        caseId: about?.id ?? null,
        decide: Boolean(decide),
        chat: chatOf(msg, s.manifest),
        askedAt: msg.timestamp,
        movedAt: r.movedAt,
        minutes: s.set.answerMinutes,
        text: decide ? msg.content : msg.metadata?.approvedAskFirst ? saidYes(s, msg) : sentence(`${s.name(from)} ${who === HUMAN ? "asks you" : "waits for your answer"}: ${quoted(msg.content, 160)}`),
        short: decide ? "decide what happens now" : `answer ${s.name(from)}`,
        late: decide ? "hasn't decided" : `hasn't answered ${s.name(from)}`,
        how: decide ? releaseWay(who, about) : way("delegator_reply", { agent: who, messageId: msg.id, text: "…" }, `reply ${msg.id} --agent=${who} --text="…"`),
      });
    }
  }
  return out;
}

/** Reviews that were passed on, per delivery: everybody who couldn't be reached. */
function passedOn(s) {
  const passed = new Map();
  for (const m of s.messages) {
    const h = m.metadata?.handover;
    // Explicit reviewer handoffs wait for the replacement to acknowledge.
    if (m.metadata?.kind === "reviewer-handoff") continue;
    if (clean(m.sender) === PROGRAM && h?.delivery) passed.set(h.delivery, { names: [...(passed.get(h.delivery)?.names ?? []), h.from], at: m.timestamp });
  }
  return passed;
}

/** Pending explicit reviewer handoffs, keyed by delivery. */
function pendingReviewerHandoffs(s) {
  const map = new Map();
  for (const h of reviewerHandoffs(s.messages)) map.set(h.delivery, h);
  return map;
}

/** Tier 1 green work waits for the human unless a named LLM review was asked. */
function humanShipOrReview(msg, named = null) {
  const meta = msg?.metadata ?? {};
  if (meta.reviewTier !== "tier1" || meta.tier0?.passed !== true) return false;
  if (meta.humanRequestedReview) return false;
  const asked = clean(named);
  if (asked && asked !== HUMAN && asked !== "all") return false;
  return true;
}

function deliveryMessage(s, deliveryId) {
  return s.messages.find((m) => m.id === deliveryId) ?? null;
}

/** Whose turn it is to review, without those that couldn't be reached. */
function reviewDuties(s) {
  const passed = passedOn(s);
  const make = ({ deliveryId, author, taskId, at, sha, tests, reviewer, next, how, ship = false }) => ({
    id: `review:${deliveryId}`,
    kind: "review",
    who: reviewer,
    from: author,
    shownId: deliveryId,
    messageId: deliveryId,
    deliveryId,
    taskId,
    sha,
    chat: EVERYONE,
    askedAt: at,
    movedAt: passed.get(deliveryId)?.at ?? null,
    minutes: s.set.reviewMinutes,
    text: ship
      ? `Ship or review ${taskId ?? "the work"} by ${s.name(author)}${sha ? ` on commit ${String(sha).slice(0, 7)}` : ""}${tests ? ` (${tests})` : ""}. Tier 0 passed. Improve the work, or ship it.`
      : `Review ${taskId ?? "the work"} by ${s.name(author)}${sha ? ` on commit ${String(sha).slice(0, 7)}` : ""}${tests ? ` (${tests})` : ""}. Check it yourself before you accept it.`,
    short: ship ? `ship or review ${taskId ?? "the work"} by ${s.name(author)}` : `review ${taskId ?? "the work"} by ${s.name(author)}`,
    late: `hasn't reviewed ${taskId ?? "the work"} by ${s.name(author)}`,
    how,
    /** Who is next when this one can't be reached. */
    next: () => next([...(passed.get(deliveryId)?.names ?? []), reviewer]),
  });
  const out = [];
  const tracked = new Set();
  for (const a of s.work) {
    for (const d of a.deliveries) tracked.add(d.deliveryId);
    if (a.superseded || a.state !== "delivered" || s.now - time(a.latestDelivery.at) > FRESH_MS) continue;
    const { deliveryId, at, sha, tests } = a.latestDelivery;
    const named = taskReviewer(s.messages, a);
    const ship = humanShipOrReview(deliveryMessage(s, deliveryId), named);
    const next = (skip) => (ship ? HUMAN : reviewerFor({ manifest: s.manifest, ctx: s.ctx, author: a.agent, assignedBy: a.assignedBy, named, skip }));
    const hand = pendingReviewerHandoffs(s).get(deliveryId);
    const reviewer = ship ? HUMAN : hand && !hand.acked ? hand.from : hand?.acked ? hand.to : next(passed.get(deliveryId)?.names);
    const args = { sender: reviewer, taskId: a.taskId, agent: a.agent, verdict: "accepted or changes_requested", checked: "…", content: "…" };
    out.push(make({ deliveryId, author: a.agent, taskId: a.taskId, at, sha, tests: testsSay(tests), reviewer, next, ship, how: way("delegator_decide", args, `decide --from=${reviewer} --task=${a.taskId} --agent=${a.agent} --verdict=accepted|changes_requested --checked="…" --text="…"`) }));
  }
  // Asked for a review with a plain message, without a tracked task.
  const plain = s.messages.filter((m) => m.type === "review_request" && m.metadata?.chat && !tracked.has(m.id) && s.now - time(m.timestamp) < FRESH_MS);
  for (const m of plain) {
    const author = clean(m.sender);
    const taskId = taskIdOf(m);
    const review = { id: m.id, sender: author, taskId, commit: m.metadata?.commit ?? null };
    const later = s.messages.filter((x) => x.type === "review_decision" && x.timestamp > m.timestamp);
    if (later.some((x) => decides(x, review, { alone: plain.filter((p) => clean(p.sender) === author).length === 1 }))) continue;
    if (plain.some((p) => p !== m && clean(p.sender) === author && taskId && taskIdOf(p) === taskId && p.timestamp > m.timestamp)) continue;
    const named = clean(m.receiver);
    const ship = humanShipOrReview(m, named === HUMAN || named === "all" ? HUMAN : named);
    const next = (skip = []) => (ship || named === HUMAN ? HUMAN : reviewerFor({ manifest: s.manifest, ctx: s.ctx, author, named: named === "all" ? null : named, skip }));
    const hand = pendingReviewerHandoffs(s).get(m.id);
    const reviewer = ship ? HUMAN : hand && !hand.acked ? hand.from : hand?.acked ? hand.to : next(passed.get(m.id)?.names);
    const args = { sender: reviewer, receiver: author, type: "review_decision", ...(taskId ? { taskId } : {}), verdict: "accepted or changes_requested", content: "…" };
    out.push(make({ deliveryId: m.id, author, taskId, at: m.timestamp, sha: m.metadata?.commit, reviewer, next, ship, how: way("delegator_send", args, `say --from=${reviewer} --to=${author} --type=review_decision${taskId ? ` --task=${taskId}` : ""} --verdict=accepted|changes_requested --text="…"`) }));
  }
  return out;
}

export const testsSay = (tests) => ({ passed: "tests passed", failed: "tests failed", not_run: "tests not run" })[tests?.result] ?? "";

function taskDuties(s) {
  const out = [];
  for (const a of s.work) {
    if (a.superseded || !s.members.includes(a.agent)) continue;
    const at = a.lastSignal?.at ?? a.assignedAt;
    if (s.now - time(at) > FRESH_MS) continue;
    const base = { who: a.agent, from: a.assignedBy, assignmentId: a.assignmentId, messageId: a.assignmentId, taskId: a.taskId, chat: EVERYONE };
    const started = way("delegator_receipt", { agent: a.agent, taskId: a.taskId, state: "started" }, `receipts ack --agent=${a.agent} --task=${a.taskId} --state=started`);
    const deliver = way("delegator_deliver", { agent: a.agent, taskId: a.taskId, sha: "…", testCommand: "…", testResult: "passed" }, `deliver --agent=${a.agent} --task=${a.taskId} --sha=<commit> --test-cmd="…" --test-result=passed --text="…"`);
    const blocked = `If something blocks you, say it: delegator_receipt with state "blocked" and a note.`;
    if (["assigned", "received"].includes(a.state)) {
      out.push({ ...base, id: `start:${a.assignmentId}`, kind: "start", shownId: a.assignmentId, askedAt: a.assignedAt, minutes: s.set.answerMinutes, text: sentence(`${s.name(a.assignedBy)} gave you ${a.taskId}: ${quoted(a.title, 160)}. Say that you started, or what blocks you.`), short: `start ${a.taskId}`, late: `hasn't started ${a.taskId}`, how: started });
    } else if (a.state === "changes_requested") {
      const by = a.latestDelivery?.decision;
      const id = by?.decisionId ?? a.assignmentId;
      const note = s.messages.find((m) => m.id === id)?.content ?? "";
      out.push({ ...base, id: `rework:${id}`, kind: "rework", from: by?.by ?? a.assignedBy, shownId: id, messageId: id, askedAt: by?.at ?? at, minutes: s.set.reviewMinutes, text: sentence(`${s.name(by?.by ?? a.assignedBy)} asked for changes in ${a.taskId}: ${quoted(note, 200)} Fix them and deliver again. ${blocked}`), short: `finish the changes in ${a.taskId}`, late: `hasn't finished the changes in ${a.taskId}`, how: deliver });
    } else if (isBlocked(a)) {
      // Its question is somebody else's duty. The answer is its next step.
      const { question, reply, waits } = helpFor(s, a);
      if (waits) continue;
      const helper = reply && s.name(clean(reply.sender));
      const said = !reply ? `${a.taskId} waits for you again: ${quoted(a.title, 160)}.` : `${helper} ${question && reply.metadata?.replyTo === question.msg.id ? `answered about ${a.taskId}` : `wrote to you since ${a.taskId} was blocked`}: ${quoted(reply.content, 160)}`;
      out.push({ ...base, id: `start:${a.assignmentId}:${(reply ?? question.msg).id}`, kind: "start", from: clean(reply?.sender ?? a.assignedBy), messageId: reply?.id ?? a.assignmentId, shownId: (reply ?? question.msg).id, askedAt: reply?.timestamp ?? at, minutes: s.set.answerMinutes, text: sentence(`${said} Go on with it and say that you started, or what still blocks you.`), short: `go on with ${a.taskId}`, late: `hasn't gone on with ${a.taskId}`, how: started });
    } else if (a.state === "working") {
      out.push({ ...base, id: `work:${a.assignmentId}`, kind: "work", shownId: a.assignmentId, askedAt: a.turn?.startedAt ?? at, minutes: s.set.reviewMinutes, text: `You are working on ${a.taskId}: ${quoted(a.title, 160)}. Deliver the commit you tested. ${blocked}`, short: `finish ${a.taskId}`, late: `has said nothing about ${a.taskId}`, how: deliver });
    }
  }
  return out;
}

/** The last time an IDE gave any sign: a hook, a tool or a message. */
export function lastSign(s, agent) {
  const said = s.messages.findLast ? s.messages.findLast((m) => clean(m.sender) === agent) : [...s.messages].reverse().find((m) => clean(m.sender) === agent);
  return Math.max(time(s.presence(agent).at), time(said?.timestamp), time(s.heartbeats[agent]?.updatedAt));
}

/**
 * Every open duty. `dueAt` is null until the one who owes it has had it in
 * front of them, and nothing was due before control was switched on. `theirs`
 * is since when it is this one's: a question that was passed on, or came with
 * the lead, is new to whoever has it now.
 */
/** The replacement must accept a reviewer handoff before the previous reviewer is released. */
function handoffDuties(s) {
  const out = [];
  for (const h of reviewerHandoffs(s.messages)) {
    if (h.acked || !s.members.includes(h.to)) continue;
    out.push({
      id: `handoff:${h.id}`,
      kind: "answer",
      who: h.to,
      from: h.from,
      shownId: h.id,
      messageId: h.id,
      taskId: h.taskId,
      caseId: null,
      decide: false,
      chat: EVERYONE,
      askedAt: h.at,
      movedAt: null,
      minutes: s.set.answerMinutes,
      text: sentence(`Accept the review handoff of ${h.taskId ?? "the work"} from ${s.name(h.from)} before they are released.`),
      short: `accept the handoff of ${h.taskId ?? "the work"}`,
      late: `hasn't accepted the handoff of ${h.taskId ?? "the work"}`,
      how: way("delegator_reply", { agent: h.to, messageId: h.id, text: "…" }, `reply ${h.id} --agent=${h.to} --text="…"`),
    });
  }
  return out;
}

export function dutiesIn(s) {
  const all = [...answerDuties(s), ...reviewDuties(s), ...handoffDuties(s), ...taskDuties(s)];
  for (const wait of askFirstWaits(s.messages, { ...s.team, work: s.work })) {
    if (!wait.waitingOnUser || !wait.plan) continue;
    const { plan, agent, askFirstId, taskId, isTask, chat } = wait;
    all.push({
      id: `ask-first:${plan.id}`,
      kind: "ask-first",
      who: HUMAN,
      from: agent,
      shownId: plan.id,
      messageId: plan.id,
      askFirstId, taskId, isTask, chat,
      askedAt: plan.timestamp ?? wait.msg?.timestamp ?? new Date(s.now).toISOString(),
      minutes: s.set.answerMinutes,
      text: plan.content ?? "",
      short: `approve or reply to ${s.name(agent)}'s plan`,
      late: `waiting on your go-ahead for ${s.name(agent)}`,
      how: null,
    });
  }
  for (const d of all) {
    d.shownAt = d.who === HUMAN ? null : seenAt(s.ctx, d.shownId, d.who);
    d.theirs = Math.max(time(d.askedAt), time(d.movedAt), d.who === s.lead ? s.leadSince : 0, s.since);
    // Work in progress is late when nothing moves, not a while after it began.
    const from = d.kind === "work" ? Math.max(time(d.shownAt), lastSign(s, d.who), time(d.askedAt)) : time(d.shownAt);
    d.dueAt = d.shownAt ? Math.max(from, s.since) + d.minutes * MINUTE : null;
    d.overdue = d.dueAt !== null && s.now > d.dueAt;
  }
  return all.sort((a, b) => a.askedAt.localeCompare(b.askedAt));
}

export const dutiesOf = (s, who) => s.duties.filter((d) => d.who === clean(who));

/** What somebody has to answer or review, as opposed to work that needs edits. */
export const isWaitedFor = (d) => d.kind === "answer" || d.kind === "review";

// ── answers it got ───────────────────────────────────────────────────────────

/** An inbox call moves this on: what is before it was read there. */
function readInInbox(s, who) {
  const last = readJson(join(stateDir(s.ctx), "cursors", `${who}.json`))?.last ?? "";
  return (m) => `${m.timestamp.replace(/[:.]/g, "-")}_${m.id}.json` <= last;
}

/** It said, changed or ran something since it saw this answer. */
function didSomething(s, who, m, shownAt) {
  const at = Math.max(time(shownAt), time(m.timestamp));
  return s.messages.some((x) => clean(x.sender) === who && time(x.timestamp) >= at) || s.windows.some((w) => w.agent === who && time(w.did) > at);
}

/**
 * Answers to its questions that nothing came of yet. A real IDE read "approved,
 * make the change" when its session started, asked for its next step, heard
 * that nothing waits for it, and did nothing.
 */
function answered(s, who) {
  // A task it is on already says to go on, and a no from you asks for nothing.
  const tasks = new Set(dutiesOf(s, who).map((d) => d.taskId).filter(Boolean));
  const old = readInInbox(s, who);
  const out = [];
  for (const { msg, answers } of s.requests) {
    if (clean(msg.sender) !== who || tasks.has(taskIdOf(msg))) continue;
    const card = msg.metadata?.permission ? readPermission(s.ctx, msg.metadata.permission) : null;
    if (["denied", "cancelled"].includes(card?.state)) continue;
    for (const m of Object.values(answers)) {
      if (s.now - time(m.timestamp) > OLD_STYLE_MS) continue;
      const shownAt = seenAt(s.ctx, m.id, who);
      if (shownAt ? s.now - time(shownAt) > USE_MS || didSomething(s, who, m, shownAt) : old(m)) continue;
      const name = s.name(clean(m.sender));
      const { tool, source, result } = m.metadata?.checked ?? {};
      const checked = [tool, source, result].filter(Boolean).join(", ");
      out.push({
        id: `answered:${m.id}`,
        kind: "answered",
        who,
        from: clean(m.sender),
        messageId: m.id,
        shownId: m.id,
        taskId: taskIdOf(m),
        askedAt: m.timestamp,
        shownAt,
        overdue: false,
        about: null,
        text: `${sentence(name)} answered ${quoted(msg.content, 80)}:\n${clip(m.content.trim())}${checked ? `\nChecked: ${checked}` : ""}`,
        short: `go on with what ${name} answered`,
        todo: afterAnswer(card) || "Go on with that now, or finish if there is nothing to do.",
        how: null,
        ids: [m.id],
      });
    }
  }
  return out.sort((a, b) => a.askedAt.localeCompare(b.askedAt));
}

/**
 * After a message that didn't say what it answers: which questions of that
 * receiver are still open, and how to close them. Null when none is.
 */
export function stillOwed(ctx, message) {
  const from = clean(message.sender);
  if (from === HUMAN || message.metadata?.replyTo) return null;
  const s = situation(ctx);
  const open = dutiesOf(s, from).filter((d) => d.kind === "answer" && !d.decide && (message.receiver === "all" || d.from === message.receiver));
  if (!open.length) return null;
  const list = open.slice(0, 3).map((d) => `${s.name(d.from)} (${d.messageId})`);
  return `You still owe an answer to ${list.join(", ")}${open.length > 3 ? ` and ${open.length - 3} more` : ""}. Close each one with delegator_reply and its message id.`;
}

// ── the one next step ────────────────────────────────────────────────────────

const ORDER = ["rework", "answer", "review", "start", "work"];
const EDIT_STEPS = new Set(["start", "work", "rework", "fix", "continue"]);

function proposeStep(s, who, { askFirstId, taskId, chat, msg }) {
  const id = `propose:${askFirstId}`;
  const subject = taskId ? ` for ${taskId}` : "";
  return {
    id, kind: "propose", who, from: HUMAN,
    shownId: askFirstId, messageId: askFirstId, taskId, chat,
    askedAt: msg?.timestamp ?? new Date(s.now).toISOString(),
    shownAt: seenAt(s.ctx, id, who),
    overdue: false,
    about: null,
    text: `Ask me first is on${subject}: read what the user asked, write a short clear plan in chat without editing or committing any files, and wait for the user's yes.`,
    short: `propose a plan${subject} before editing`,
    how: way("delegator_reply", { agent: who, messageId: askFirstId, text: "…" }, `reply ${askFirstId} --agent=${who} --text="…"`),
    ids: [id, askFirstId],
  };
}

/** It asked whether its change may stay, and the answer didn't open the file. */
function notOpened(s, c) {
  const reply = answerAbout(s, c);
  if (!reply) return {};
  const it = c.files.length > 1 ? "them" : "it";
  return { text: `${c.what} ${sentence(s.name(clean(reply.sender)))} answered you and didn't open ${it} to you, so take back only your own change in ${it}.`, how: null };
}

/**
 * Corrections first, then what is overdue, then what others wait for, then your
 * own work, then what somebody answered you. `ids` is what to mark as seen once a step was shown, `about`
 * the open case it belongs to.
 */
export function stepsFor(s, who) {
  const mine = s.cases.filter((c) => c.agent === who);
  const fixes = isPaused(s.ctx, who) ? [] : mine.filter((c) => c.kind !== "duty" && !waitsForAnswer(s, c)).map((c) => ({ id: c.id, kind: "fix", who, from: c.by ?? PROGRAM, taskId: c.taskId ?? null, messageId: c.messageId ?? null, text: c.text, short: c.short, how: c.how ?? null, about: c, overdue: true, ids: [c.id, stageId(c), ...(c.messageId ? [c.messageId] : [])], ...notOpened(s, c) }));
  const told = new Set(fixes.map((f) => f.id));
  const withCase = (d) => {
    const c = mine.find((x) => x.duty === d.id) ?? null;
    return { ...d, about: c, ids: [d.shownId, ...(c ? [c.id, stageId(c)] : [])] };
  };
  const duties = dutiesOf(s, who).filter((d) => d.decide || !told.has(d.caseId)).map(withCase).sort((a, b) => Number(b.overdue) - Number(a.overdue) || ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.askedAt.localeCompare(b.askedAt));
  const close = closeoutFor(s, who);
  const plans = plansFor(s, who);
  const cont = continuePhaseFor(s, who);
  const steps = [...fixes, ...duties, ...answered(s, clean(who)), ...(close ? [close] : []), ...(plans ? [plans] : []), ...(cont ? [cont] : [])];
  const waits = askFirstFor(s.messages, who, { ...s.team, work: s.work });
  if (!waits.length) return steps;
  const proposals = waits.filter(wait => !wait.waitingOnUser).map(wait => proposeStep(s, who, wait));
  const planFor = new Set(proposals.map(step => step.messageId));
  return [...proposals, ...steps.filter(step => !EDIT_STEPS.has(step.kind)
    && !(step.kind === "answer" && planFor.has(step.messageId)))];
}

/** Assigned folders for Continue: swarm file first, then the team file. */
function assignedBoundary(s, who) {
  const swarm = readJson(join(stateDir(s.ctx), "swarms", `${who}.json`));
  const fromSwarm = Array.isArray(swarm?.assignedFolders) ? swarm.assignedFolders.map((f) => String(f ?? "").trim()).filter(Boolean) : [];
  if (fromSwarm.length) return fromSwarm;
  const owns = s.manifest?.agents?.[who]?.owns;
  return Array.isArray(owns) ? owns.map((f) => String(f ?? "").trim()).filter(Boolean) : [];
}

const trackIdOf = (a) => String(a?.track ?? "main").toLowerCase();
const onSecondTrackWork = (s, a) => Boolean(s.secondLead) && (trackIdOf(a) === "second" || a.assignedBy === s.secondLead);
const GONE = new Set(["transferred", "cancelled"]);
const WAVE_GRACE_MS = 5 * 60_000;

function waveStartMs(s, trackId = "main") {
  const plans = loadPlans(s.ctx);
  const main = trackId === "second" ? plans.tracks?.second?.main : plans.main;
  const ms = Date.parse(main?.writtenAt ?? "");
  return Number.isFinite(ms) ? ms - WAVE_GRACE_MS : null;
}

function inWave(at, startMs) {
  if (startMs === null) return true;
  const ms = Date.parse(at ?? "");
  return Number.isFinite(ms) && ms >= startMs;
}

/**
 * Who is working this wave, from assignments, duties and messages.
 * Inactive: every current-wave assignment was superseded or transferred, or
 * the personal plan was written before this Main Plan wave.
 * A builder with a real personal plan and no assignment stays working.
 */
function waveAgents(s, trackId = "main") {
  const members = (s.members ?? memberNames(s.manifest)).map(clean).filter(Boolean);
  const onTrack = (a) => (trackId === "second" ? onSecondTrackWork(s, a) : !onSecondTrackWork(s, a));
  const start = waveStartMs(s, trackId);
  const work = (s.work ?? []).filter(onTrack);
  const plans = loadPlans(s.ctx);
  const personal = trackId === "second" ? plans.tracks?.second?.members ?? {} : plans.members ?? {};
  const active = new Set();
  const inactive = new Set();
  for (const who of members) {
    const mine = work.filter((a) => clean(a.agent) === who);
    const waveWork = mine.filter((a) => inWave(a.assignedAt, start));
    const live = waveWork.filter((a) => !a.superseded && !GONE.has(a.state));
    const busy = live.some((a) => isOpen(a) || ["delivered", "accepted", "changes_requested", "needs_intervention"].includes(a.state));
    const duty = (s.duties ?? []).some((d) => clean(d.who) === who && inWave(d.askedAt, start));
    const decided = (s.messages ?? []).some((m) => (m.type === "review_decision" || m.metadata?.kind === "review_decision") && clean(m.sender ?? m.from) === who && inWave(m.timestamp, start));
    if (busy || duty || decided) active.add(who);
    else if (waveWork.length && !live.length) inactive.add(who);
    else {
      const writtenMs = Date.parse(personal?.[who]?.writtenAt ?? "");
      if (start !== null && Number.isFinite(writtenMs) && writtenMs < start) inactive.add(who);
    }
  }
  if (trackId === "main" && s.lead) active.add(clean(s.lead));
  if (trackId === "second" && s.secondLead) active.add(clean(s.secondLead));
  return { activeAgents: [...active], inactiveAgents: [...inactive] };
}

function plansForWave(s, trackId = "main") {
  return plansView(s.ctx, s.manifest, waveAgents(s, trackId));
}

function forecastRow(track, member) {
  const rows = track?.forecast?.perIde ?? track?.planForecast?.perIde ?? [];
  return rows.find((r) => r.who === member.who || r.id === member.id) ?? null;
}

function doneCount(member) {
  if (Number.isFinite(member?.done)) return member.done;
  return (member?.phases ?? []).filter((p) => p.done).length;
}

const STANDBY_RE = /\b(?:standby|no (?:thermometer )?build work)\b/i;

function describedStandby(member) {
  if (doneCount(member) > 0) return false;
  const described = [member?.title, member?.detail].map((v) => String(v ?? ""));
  if (described.some((text) => STANDBY_RE.test(text))) return true;
  const texts = (member?.phases ?? []).map((p) => String(p?.text ?? ""));
  return texts.length > 0 && texts.every((text) => STANDBY_RE.test(text));
}

/** Standby, a previous-wave 0-tick plan, or a 0-tick plan whose wave assignments were all taken away. */
function skipIdlePersonal(s, track, member, wave) {
  const row = forecastRow(track, member);
  if (row?.standby === true || describedStandby(member)) return true;
  const start = waveStartMs(s, track?.id ?? "main");
  const writtenMs = Date.parse(member?.writtenAt ?? "");
  if (doneCount(member) === 0 && start !== null && Number.isFinite(writtenMs) && writtenMs < start) return true;
  const gone = (wave?.inactiveAgents ?? []).includes(member.who);
  return gone && doneCount(member) === 0;
}

/**
 * SETTINGUP "Continue": when nothing higher is waiting, the next open personal
 * phase and the folder boundary. Existing idle tests keep `step: null` because
 * their plans are already finished, or they have no personal plan.
 */
export function continuePhaseFor(s, agent) {
  const who = clean(agent);
  if (!who || who === HUMAN || isPaused(s.ctx, who)) return null;

  const wave = waveAgents(s, "main");
  const view = plansForWave(s, "main");
  const track = (view.tracks ?? []).find((t) => t.id === "main") ?? { members: view.members, forecast: view.forecast };
  const mine = (view.members ?? []).find((m) => m.who === who);
  if (!mine || skipIdlePersonal(s, track, mine, wave)) return null;
  const next = (mine?.phases ?? []).find((p) => !p.done);
  if (!next) return null;

  const folders = assignedBoundary(s, who);
  const where = folders.length ? ` Stay inside your assigned folders: ${listed(folders, 6)}.` : "";
  const text = `Continue with your next open phase ${next.id}: ${next.text}.${where} Mark it with delegator_phase when it is done.`;

  return {
    id: `continue:${who}:${next.id}`,
    kind: "continue",
    who,
    from: HUMAN,
    shownId: `continue:${next.id}`,
    messageId: null,
    taskId: null,
    askedAt: new Date(s.now).toISOString(),
    shownAt: seenAt(s.ctx, `continue:${next.id}`, who),
    overdue: false,
    about: null,
    text,
    short: `continue with ${next.id}`,
    how: way("delegator_phase", { agent: who, phase: next.id }, `phase ${next.id} --agent=${who}`),
    ids: [`continue:${next.id}`],
    phase: next.id,
    folders,
  };
}

/**
 * The lead stays on closeout after the builders finish. Open main-plan phases,
 * leftover personal phases, or accepted work that git has not integrated yet
 * are still the lead's next step. `Nothing waits for you` would hide that.
 */
function trackView(s, trackId) {
  const view = plansForWave(s, trackId);
  return (view.tracks ?? []).find((t) => t.id === trackId) ?? (trackId === "main" ? { main: view.main, members: view.members, forecast: view.forecast } : { main: null, members: [] });
}

export function closeoutFor(s, agent) {
  const who = clean(agent);
  const second = s.secondLead ? clean(s.secondLead) : null;
  const isMain = Boolean(s.lead) && who === clean(s.lead);
  const isSecond = Boolean(second) && who === second && who !== clean(s.lead);
  if ((!isMain && !isSecond) || isPaused(s.ctx, who)) return null;

  const onBranch = integrationCheck(s.manifest, s.ctx.repoRoot);
  const waiting = s.work.filter((a) => !a.superseded && a.state === "accepted" && a.latestDelivery?.sha && !onBranch(a.latestDelivery.sha) && (isSecond ? onSecondTrackWork(s, a) : !onSecondTrackWork(s, a)));
  const trackId = isSecond ? "second" : "main";
  const wave = waveAgents(s, trackId);
  const track = trackView(s, trackId);
  const mainLeft = (track.main?.phases ?? []).filter((p) => !p.done);
  const leftover = (track.members ?? []).flatMap((m) => {
    if (skipIdlePersonal(s, track, m, wave)) return [];
    return (m.phases ?? []).filter((p) => !p.done).map((p) => ({ who: m.who, show: m.show, id: p.id, text: p.text }));
  });
  if (!waiting.length && !mainLeft.length && !leftover.length) return null;

  const planLabel = isSecond ? "second-track plan" : "main plan";
  const bits = [
    waiting.length ? `${waiting.length} accepted task${waiting.length > 1 ? "s" : ""} still await integration` : null,
    mainLeft.length ? `the ${planLabel} still has ${mainLeft.length} open phase${mainLeft.length > 1 ? "s" : ""}` : null,
    leftover.length ? `${leftover.length} personal phase${leftover.length > 1 ? "s" : ""} still open` : null,
  ].filter(Boolean);
  const text = [
    `Closeout is still open: ${bits.join("; ")}.`,
    "Re-read the tasks, plans, receipts and the exact candidate SHA. Confirm each task was executed and independently reviewed.",
    mainLeft.length ? `Mark remaining ${planLabel} phases with delegator_phase only after that check.` : null,
    leftover.length ? `Leave personal phases to each IDE. Still open: ${listed(leftover.map((p) => `${p.show} ${p.id}`), 6)}. Say so instead of going idle.` : null,
    waiting.length ? "Ask the user before any push. If the user authorizes a push, use delegator integrate to the designated develop branch only. Never push main unless the user names main." : null,
    "Do not treat this as done while cards still say awaiting integration or a plan phase is still open.",
  ].filter(Boolean).join(" ");

  return {
    id: isSecond ? "closeout:second" : "closeout:lead",
    kind: "closeout",
    who,
    from: HUMAN,
    shownId: isSecond ? "closeout:second" : "closeout",
    messageId: null,
    taskId: null,
    askedAt: new Date(s.now).toISOString(),
    shownAt: seenAt(s.ctx, isSecond ? "closeout:second" : "closeout", who),
    overdue: false,
    about: null,
    text,
    short: "close out the accepted work",
    how: null,
    ids: [isSecond ? "closeout:second" : "closeout"],
  };
}

/**
 * The lead writes the plans when they are missing. A finished plan with every
 * phase checked is not missing. New user work is the standing prompt's job.
 */
export function plansFor(s, agent) {
  const who = clean(agent);
  const second = s.secondLead ? clean(s.secondLead) : null;
  const isMain = Boolean(s.lead) && who === clean(s.lead);
  const isSecond = Boolean(second) && who === second && who !== clean(s.lead);
  if ((!isMain && !isSecond) || isPaused(s.ctx, who)) return null;

  const track = trackView(s, isSecond ? "second" : "main");
  const missingMain = !track.main?.total;
  const secondCrew = new Set(
    isMain && second
      ? s.work.filter((a) => !a.superseded && onSecondTrackWork(s, a)).map((a) => a.agent)
      : [],
  );
  const crew = isSecond
    ? new Set([who, ...s.work.filter((a) => !a.superseded && onSecondTrackWork(s, a)).map((a) => a.agent)])
    : null;
  const missing = (track.members ?? []).filter((m) => {
    if (isMain && secondCrew.has(m.who) && m.who !== who) return false;
    if (isSecond && crew && !crew.has(m.who)) return false;
    return !m.total || !String(m.customPrompt ?? "").trim();
  });
  if (!missingMain && !missing.length) return null;

  const bits = [
    missingMain ? (isSecond ? "there is no second-track plan yet" : "there is no main plan yet") : null,
    missing.length ? `${listed(missing.map((m) => m.show), 6)} ${missing.length > 1 ? "need" : "needs"} a personal plan with a handoff prompt` : null,
  ].filter(Boolean);
  const text = [
    `The plans are still open: ${bits.join("; ")}.`,
    isSecond
      ? "Write one detailed second-track plan with markable phases, one personal plan with markable phases for each IDE on your track, and a detailed handoff prompt in each personal plan. Leave the Main Plan to the main delegator."
      : "Write one detailed main plan with markable phases, one personal plan with markable phases for each IDE that will collaborate, and a detailed handoff prompt in each personal plan.",
    "Do not wait to be told.",
  ].join(" ");

  return {
    id: isSecond ? "plans:second" : "plans:lead",
    kind: "plans",
    who,
    from: HUMAN,
    shownId: isSecond ? "plans:second" : "plans",
    messageId: null,
    taskId: null,
    askedAt: new Date(s.now).toISOString(),
    shownAt: seenAt(s.ctx, isSecond ? "plans:second" : "plans", who),
    overdue: false,
    about: null,
    text,
    short: isSecond ? "write the second-track plan, each personal plan, and the handoff prompts" : "write the main plan, each personal plan, and the handoff prompts",
    how: way("delegator_plan", { sender: who, for: "main", title: "…", phases: ["…"], ...(isSecond ? { track: "second" } : {}) }, isSecond ? `plan --from=${who} --for=main --track=second --title="…" --phases="a|b"` : `plan --from=${who} --for=main --title="…" --phases="a|b"`),
    ids: [isSecond ? "plans:second" : "plans"],
  };
}

/** IDEs cut what a hook adds at about 10,000 characters, so one long message can't fill all of it. */
const LONG = 3500;
export const clip = (text) => (text.length > LONG ? `${text.slice(0, LONG).trimEnd()}…\n(It goes on. delegator_next shows all of it.)` : text);

/** What to know or do before the call that closes a step. */
export function beforeAnswer(s, x) {
  if (x.kind === "answered") return x.todo;
  if (x.kind === "review") return whereToTest(s, x);
  if (x.kind !== "answer") return "";
  if (x.decide) return otherDecision(s, x);
  if (x.from === HUMAN) return fromTheUser(s, x);
  const m = s.messages.find((msg) => msg.id === x.messageId);
  const wants = filesAsked(s, m);
  const stuck = alsoBlocked(s, m);
  const lines = [
    stuck && `It also says that ${stuck.taskId} is blocked: ${quoted(stuck.reasonDetail, 280)}`,
    wants ? fromFiles(s, x, wants) : (stuck || m?.metadata?.blocked) && fromBlocked(s, x),
  ];
  return lines.filter(Boolean).join("\n");
}

/** Letting it go on is one decision. A real delegator wrote "first put it back" into that, and the hold was gone. */
function otherDecision(s, x) {
  const c = s.cases.find((y) => y.id === x.caseId);
  if (!c || c.kind === "circle") return "";
  const correct = howText(way("delegator_correct", { sender: x.who, agent: c.agent, text: "…" }, `correct ${c.agent} --from=${x.who} --text="…"`), s.ctx.repoRoot);
  if (c.kind !== "files") return `If it should do something first, use ${correct}.${c.held ? " The hold stays until it is done." : ""}`;
  const those = c.files.length > 1 ? "those files" : "that file";
  return `If its change may stay, let it go on: that opens ${listed(c.files, 3)} to it. If not, use ${correct}. It can edit ${those} to put ${c.files.length > 1 ? "them" : "it"} right${c.held ? `, and the hold ends when ${c.files.length > 1 ? "they are" : "it is"}` : ""}.`;
}

/** "Yes, you may" used to open nothing, and the IDE was stopped again. */
function fromFiles(s, x, { files, changed }) {
  const [it, isnt] = files.length > 1 ? ["them", "aren't"] : ["it", "isn't"];
  const what = `It ${changed ? "has changed" : "asks to edit"} ${listed(files)}, which ${isnt} its own.`;
  if (x.who !== s.lead) return `${what} Only the user${s.lead ? ` or ${s.name(s.lead)}` : ""} can open ${it} to somebody. If ${files.length > 1 ? "they are" : "it is"} yours, you can make the change yourself.`;
  const open = way("delegator_allow", { sender: x.who, agent: x.from, files, minutes: 60 }, `allow ${x.from} ${files.map((f) => `"${f}"`).join(" ")} --from=${x.who} --minutes=60`);
  return `${what} A yes in words opens nothing: use ${howText(open, s.ctx.repoRoot)}. That answers it too. If the answer is no, say what it should do instead.`;
}

/** A real delegator ran the tests in its own folder, which didn't have the commit, and accepted it. */
function whereToTest(s, x) {
  const folder = (name) => ownFolder(name, s.manifest, s.ctx.repoRoot) ?? s.ctx.repoRoot;
  const [yours, theirs] = [folder(x.who), folder(x.from)];
  if (!x.sha || yours === theirs || hasCommit(yours, x.sha) !== false) return "";
  const name = s.name(x.from);
  if (hasCommit(theirs, x.sha)) return `Your folder doesn't have that commit, so tests there say nothing about it. Run them in ${theirs.replaceAll("\\", "/")}, ${name}'s folder.`;
  return `Neither your folder nor ${name}'s is on that commit now. Read it with git show, and ask ${name} where to test it.`;
}

/** An IDE can't go on: what the one it asked can do about it. */
function fromBlocked(s, x) {
  const back = `take ${x.taskId} back with delegator_withdraw`;
  if (x.who !== s.lead) return `It can't go on without you. Answer with what it should do, or ${back}.`;
  return `It can't go on without you. Look what is wrong first (delegator_watch shows its work), then answer with what it should do. You can open somebody else's files for it with delegator_allow, or ${back} and give it to another one. What only the user can do, ask the user with delegator_send.`;
}

/**
 * What goes with a message from the user. A real IDE left one aside as "not
 * part of this request", and answered work instead of handing it out. So this
 * says what it is worth, and what to do before the answer.
 */
function fromTheUser(s, x) {
  const who = s.name(HUMAN);
  const label = who === "the user" ? "The user" : who;
  const lines = [`${label} wrote this in the team's chat. It counts as much as what ${who} types here: do both. Your answer closes it, so look things up first and answer once.`];
  if (x.who === s.lead) {
    const id = nextTaskId(s.messages);
    const give = way("delegator_assign", { sender: x.who, receiver: "…", taskId: id, content: "…" }, `assign --from=${x.who} --to=<name> --task=${id} --text="…"`);
    lines.push(`If it is work, look in the code which files it is about. Give each part to the one who has them, and do only what is in your own: ${howText(give, s.ctx.repoRoot)}`, "Then answer, and say who does what.");
  } else {
    lines.push(`If it is work, do what is in your own files before you answer.${s.lead ? ` For the rest, ask ${s.name(s.lead)} with delegator_send, and say so in your answer.` : " Say in your answer what is left in other files."}`);
  }
  return lines.join("\n");
}

/** A step for the IDE that has to do it: what, the whole message when only its start was quoted, and how. */
export function stepText(s, x) {
  const m = ["fix", "work"].includes(x.kind) ? null : s.messages.find((msg) => msg.id === x.messageId);
  const lines = [x.text];
  if (m && !x.decide && x.kind !== "answered" && snippet(m.content, 150) !== m.content.trim()) lines.push("All of it:", clip(m.content.trim()));
  if (m?.metadata?.options?.length) lines.push(`Answers to pick from: ${m.metadata.options.join(" / ")}`);
  const attachments = m?.metadata?.attachments;
  if (Array.isArray(attachments) && attachments.length) {
    const names = attachments.map(a => a.kind === "folder" ? `${a.path}/ (${a.fileCount} files)` : a.path);
    lines.push(`With it: ${names.join(", ")}`);
  } else if (m?.metadata?.files?.length) lines.push(`With it: ${m.metadata.files.join(", ")}`);
  if (x.about?.held) lines.push("Your edits are stopped until this is done.");
  const first = beforeAnswer(s, x);
  if (first) lines.push(first);
  if (x.how) lines.push(`Do this: ${howText(x.how, s.ctx.repoRoot)}`);
  return lines.join("\n");
}

/**
 * What was written to `who` that asks for nothing: an accepted delivery, a hold
 * that ended, a second word on something. It has to see these once too.
 */
export function newsFor(s, who) {
  const me = clean(who);
  // A step says it already, and a task that was taken back is nothing to look at.
  const known = new Set([...stepsFor(s, me).map((x) => x.messageId), ...s.work.filter((a) => a.state === "cancelled").map((a) => a.assignmentId)]);
  const old = readInInbox(s, me);
  const mine = new Set(s.messages.filter((m) => clean(m.sender) === me).map((m) => m.id));
  const forwarded = new Set(s.requests.filter((r) => r.forwardedTo === me && r.waiting.length).map((r) => r.msg.id));
  return s.messages.filter((m) => {
    if (clean(m.sender) === me || known.has(m.id) || s.now - time(m.timestamp) > OLD_STYLE_MS) return false;
    const room = clean(m.sender) === HUMAN && ["all", "*"].includes(clean(m.receiver));
    if (!room && clean(m.receiver) !== me && !mine.has(m.metadata?.replyTo) && !forwarded.has(m.id)) return false;
    // Corrections and passed-on questions come as a step, with what to do.
    if (clean(m.sender) === PROGRAM && (m.metadata?.case || m.metadata?.handover)) return false;
    return !old(m) && !seenAt(s.ctx, m.id, me);
  }).map((m) => {
    if (clean(m.sender) !== HUMAN || !["all", "*"].includes(clean(m.receiver))) return m;
    if (String(m.content).includes("Answer only if it is about your work.")) return m;
    return { ...m, content: `${m.content}\n\nAnswer only if it is about your work.` };
  });
}

// ── the state under each request ─────────────────────────────────────────────

const STATES = Object.freeze({ waiting: "waiting", working: "working", done: "done", needsYou: "needs-you", stopped: "stopped" });

const said = (state, text, detail = "", at = null) => ({ state, text, detail, at });

/** How a tracked task stands, in words for you. */
export function taskState(s, a) {
  const tests = testsSay(a.latestDelivery?.tests);
  const commit = a.latestDelivery?.sha ? `commit ${a.latestDelivery.sha.slice(0, 7)}` : "";
  const hold = s.cases.find((c) => c.agent === a.agent && c.held);
  if (isOpen(a) && !s.members.includes(a.agent)) return said(STATES.waiting, "Nobody has it now", `${s.name(a.agent)} left the team`);
  const detail = (...parts) => parts.filter(Boolean).join(", ");
  switch (a.state) {
    case "delivered": {
      const review = s.duties.find((d) => d.deliveryId === a.latestDelivery.deliveryId);
      if (review?.who === HUMAN) return said(STATES.needsYou, "Delivered, waits for your review", detail(tests, commit), a.latestDelivery.at);
      return said(STATES.done, `Delivered${tests ? `, ${tests}` : ""}`, detail(commit, review ? `${s.name(review.who)} reviews it` : ""), a.latestDelivery.at);
    }
    case "accepted":
    case "integrated":
      return said(STATES.done, a.state === "integrated" ? "Done and on the main branch" : "Accepted", detail(tests, commit), a.latestDelivery?.decision?.at ?? a.latestDelivery?.at);
    case "cancelled":
      return said(STATES.done, "Cancelled", "", a.lastSignal?.at);
    case "needs_intervention":
    case "unconfirmed": {
      const why = snippet(a.reasonDetail ?? a.nextStep, 280);
      if (!isBlocked(a)) return said(STATES.needsYou, "Couldn't start", why, a.lastSignal?.at);
      const { question, waits } = helpFor(s, a);
      if (!waits) return said(STATES.waiting, "Has an answer, not started again yet", "", a.lastSignal?.at);
      const helper = question?.waiting.find((n) => n !== HUMAN);
      return helper ? said(STATES.waiting, `Blocked, waits for ${s.name(helper)}`, why, a.lastSignal?.at) : said(STATES.needsYou, "Blocked, needs you", why, a.lastSignal?.at);
    }
    default:
  }
  if (hold) return said(STATES.stopped, "Stopped", hold.short, hold.steps.hold);
  if (a.state === "assigned" && !seenAt(s.ctx, a.assignmentId, a.agent)) return notSeen(s, a.agent);
  if (a.state === "assigned" || a.state === "received" || a.state === "starting") return said(STATES.waiting, "Has seen it, not started yet", "", a.receivedAt);
  const rework = a.state === "changes_requested";
  return working(s, a.agent, rework ? "Working on the changes" : "Working on it");
}

function notSeen(s, who) {
  const p = s.presence(who);
  const why = p.state === "closed" ? `${s.name(who)} is closed. It reads this when you open it` : p.state === "idle" ? `${s.name(who)} finished its turn. It reads this in the Delegator chat` : "";
  return said(STATES.waiting, "Not seen yet", why);
}

/** What it is doing: its own words when it gave some, else what its hooks saw. */
function working(s, who, text) {
  const p = s.presence(who);
  const beat = s.heartbeats[who];
  const own = beat?.summary && s.now - time(beat.updatedAt) < 30 * MINUTE ? beat : null;
  if (p.state === "closed") return said(STATES.waiting, "Stopped halfway", `${s.name(who)} was closed before it finished`, p.at);
  const doing = own?.summary ?? p.doing?.text ?? "";
  if (p.state === "idle") return said(STATES.waiting, "Has seen it", `${s.name(who)} finished its turn without an answer`, p.at);
  return said(STATES.working, doing || text, doing ? text : "", own?.updatedAt ?? p.doing?.at ?? p.at);
}

const stateOfTask = (s, who, a) => ({ who, taskId: a.taskId, assignmentId: a.assignmentId, open: isOpen(a), stuck: a.state === "needs_intervention" || a.state === "unconfirmed", ...taskState(s, a) });

/** The state of one request for each member it asks. */
export function requestStates(s, r) {
  const { msg } = r;
  if (msg.metadata?.receipts && msg.type === "task_assign") {
    const a = s.work.find((x) => x.assignmentId === msg.id);
    return a ? [stateOfTask(s, a.agent, a)] : [];
  }
  return r.asked.map((who) => {
    if (r.cancelled) return { who, ...said(STATES.done, "No answer needed any more") };
    // Work that came out of it says more than "answered".
    const task = taskFrom(s, r, who);
    if (task) return stateOfTask(s, who, task);
    const reply = r.answers[who];
    if (reply) return { who, ...said(STATES.done, who === HUMAN ? "You answered" : "Answered", "", reply.timestamp), replyId: reply.id };
    if (!r.waiting.includes(who)) return { who, ...said(STATES.done, "Settled", "", null) };
    if (who === HUMAN) return { who, ...said(STATES.needsYou, "Waits for you") };
    const hold = s.cases.find((c) => c.agent === who && c.held);
    if (hold) return { who, ...said(STATES.stopped, "Stopped", hold.short, hold.steps.hold) };
    if (!seenAt(s.ctx, msg.id, who)) return { who, ...notSeen(s, who) };
    return { who, ...working(s, who, "Has seen it and is working on it") };
  });
}

const asksSomething = (text) => /[?¿]/.test(String(text ?? "").replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|https?:\/\/\S+/g, " "));
/** "I gave @Cursor the page" comes after the task it speaks about. */
const SAID_AFTER_MS = 10 * MINUTE;

/**
 * The task that goes with a message like "@Cursor builds the new page": the
 * one `who` got from the same IDE after it and before its next message, or
 * just before it. That task has its own steps, so nobody owes an answer too.
 * A question is never covered by a task, and neither is anything you wrote.
 */
function taskFrom(s, r, who) {
  const from = clean(r.msg.sender);
  if (from === HUMAN || who === HUMAN || asksSomething(r.msg.content)) return null;
  const at = r.msg.timestamp;
  const next = s.requests.find((x) => x !== r && x.msg.timestamp > at && clean(x.msg.sender) === from && x.asked.includes(who) && x.msg.type !== "task_assign");
  const mine = s.work.filter((a) => a.agent === who && !a.superseded && a.assignedBy === from); // newest first
  const after = mine.filter((a) => a.assignedAt >= at && (!next || a.assignedAt < next.msg.timestamp)).at(-1);
  return after ?? mine.find((a) => a.assignedAt < at && time(at) - time(a.assignedAt) < SAID_AFTER_MS) ?? null;
}
