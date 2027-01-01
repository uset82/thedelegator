/**
 * How messages belong together: which task one is about, who has to answer it,
 * and what counts as the answer. Pure functions over messages, shared by the
 * board, the ledger, the chat and the supervisor, so they can't disagree.
 */

const clean = (v) => String(v ?? "").trim().toLowerCase();
const SHA = /^[0-9a-f]{4,40}$/i;

// ── task ids ─────────────────────────────────────────────────────────────────

/** The same rule protocol.mjs applies to an explicit task id. */
const EXPLICIT = /^[A-Z0-9][A-Z0-9_.-]{0,31}$/;
const ID = "[A-Z]{1,12}-?\\d{1,6}[a-z]?";
// "P1 — title", "## PLAN-08: title", "C4 rework", "C4 3a0d64d"
const TITLE = new RegExp(`(?:^|\\b|#\\s*)(${ID})(?:\\s*[—:–-](?!\\d)|\\s+(?:rework|review_request|segunda|tercera|aprob|listo|tomad|hecho|seguimiento|ready|done|accepted|[0-9a-f]{7}))`, "im");
const MENTION = new RegExp(`(?<![\\w-])(${ID})(?![\\w-])`, "g");
/** Written like a task id, and never one: standards, formats and model names. */
const NOT_A_TASK = /^(?:UTF|UCS|SHA|MD|AES|RSA|DES|ISO|IEC|RFC|CVE|CWE|HTTP|HTTPS|GPT|WCAG|ES|ECMA|IPV|TLS|SSL|IEEE|ANSI|CP|WIN|KOI|LATIN|OAUTH|BASE|COVID|EAN)-?\d/i;

const isTask = (id) => !NOT_A_TASK.test(id);
/** Ids with a dash are always capitals in running text; short ones were too. */
const looksWritten = (id) => id === id.toUpperCase() || /^[A-Z]{1,12}-?\d{1,6}[a-z]$/.test(id);

/** Every task a text names, in order, as written in the ledger (capitals). */
export function taskIdsIn(content = "", { chars = 320 } = {}) {
  const head = String(content ?? "").slice(0, chars);
  const found = [];
  for (const m of head.matchAll(MENTION)) {
    const id = m[1];
    if (!isTask(id) || !looksWritten(id)) continue;
    // A bare word of four or more letters with a number is a name, not a task.
    if (!id.includes("-") && /^[A-Z]{4,}/.test(id)) continue;
    if (!found.includes(id.toUpperCase())) found.push(id.toUpperCase());
  }
  return found;
}

/** The task a message is about: what it states first, then what it says. */
export function taskIdOf(msg = {}) {
  const stated = msg.metadata?.taskId;
  if (typeof stated === "string" && stated.trim()) return stated.trim().toUpperCase();
  const head = String(msg.content ?? "").slice(0, 260);
  const title = TITLE.exec(head);
  if (title && isTask(title[1]) && !/^[A-Z]{4,}\d/i.test(title[1])) return title[1].toUpperCase();
  return taskIdsIn(head, { chars: 260 })[0] ?? null;
}

export const isTaskId = (value) => EXPLICIT.test(String(value ?? "").trim().toUpperCase());

/** The reviewer named on the assignment message, or null. */
export const taskReviewer = (messages, assignment) => messages.find((m) => m.id === assignment?.assignmentId)?.metadata?.reviewer ?? null;

// ── commits ──────────────────────────────────────────────────────────────────

export const sameSha = (a, b) => {
  const x = clean(a);
  const y = clean(b);
  return SHA.test(x) && SHA.test(y) && x.length >= 4 && y.length >= 4 && (x.startsWith(y) || y.startsWith(x));
};

// ── who has to answer, and what answers it ───────────────────────────────────

/**
 * Who owes this message an answer. New messages say it (`metadata.to`); in
 * older ones only a question asks for anything, and only from its receiver.
 */
export function askedOf(msg = {}) {
  if (Array.isArray(msg.metadata?.to)) return msg.metadata.to.map(clean).filter(Boolean);
  if (msg.type !== "question") return [];
  const to = clean(msg.receiver);
  return to ? [to === "*" ? "all" : to] : [];
}

/** Is `reply` what `who` answered to `asked`? */
export function answers(reply, asked, who = clean(reply?.sender)) {
  const from = clean(reply?.sender);
  if (!from || from !== clean(who) || from === clean(asked?.sender)) return false;
  const linked = reply.metadata?.replyTo;
  if (linked) return linked === asked.id;
  // Written through the chat without a link: it answers nothing. Only older
  // messages have to be guessed, and only when the right one speaks to the
  // one who asked.
  // A named chat, including chat:human, answers only through replyTo.
  if (reply.metadata?.chat || asked?.metadata?.chat) return false;
  if (reply.type === "question") return false;
  const wanted = askedOf(asked);
  if (!wanted.includes(from) && !wanted.includes("all")) return false;
  const to = clean(reply.receiver);
  return to === clean(asked.sender) || (wanted.includes(from) && (to === "all" || to === "*"));
}

/**
 * Who owes the answer right now. A question to "the delegator" follows whoever
 * leads, and belongs to the person while nobody does.
 */
export function owedBy(msg, { lead = null, secondLead = null, members = [] } = {}) {
  const from = clean(msg.sender);
  if (msg.metadata?.toLead) return lead && lead !== from ? [lead] : from === "human" ? [] : ["human"];
  if (msg.metadata?.toSecondLead) return secondLead && secondLead !== from ? [secondLead] : from === "human" ? [] : ["human"];
  const asked = askedOf(msg);
  const all = asked.includes("all") ? [...asked.filter((n) => n !== "all"), ...members] : asked;
  return [...new Set(all)].filter((n) => n !== from);
}

/**
 * Every request in a history, with who it still waits for and what came back.
 * One pass, used by the chat, the tools and the supervisor alike.
 *
 *   replyTo    answers it for whoever wrote the reply; the person's word
 *              answers it for everybody
 *   cancels    the one who asked, or the person, no longer needs it
 *   handover   { message, from, to }: somebody else answers instead
 *
 * @returns {{ msg, asked: string[], waiting: string[], answers: Object, cancelled: boolean, movedAt: string|null }[]}
 */
export function requestsIn(messages = [], team = {}) {
  const byId = new Map();
  const older = []; // asked without a link to reply to, so answers are guessed
  for (const msg of messages) {
    const from = clean(msg.sender);
    const meta = msg.metadata ?? {};
    const linked = byId.get(meta.replyTo);
    if (linked && from !== clean(linked.msg.sender)) {
      linked.answers[from] ??= msg;
      if (from === "human" || linked.msg.metadata?.toLead || linked.msg.metadata?.toSecondLead) linked.waiting = [];
      else linked.waiting = linked.waiting.filter((n) => n !== from);
    }
    const dropped = byId.get(meta.cancels);
    if (dropped && (from === "human" || from === clean(dropped.msg.sender))) {
      dropped.cancelled = true;
      dropped.waiting = [];
    }
    if (from === "delegator" && meta.handover?.message) {
      const moved = byId.get(meta.handover.message);
      const { from: was, to } = meta.handover;
      if (moved?.waiting.includes(was)) {
        const swap = (names) => [...new Set(names.map((n) => (n === was ? to : n)))];
        moved.asked = swap(moved.asked);
        moved.waiting = swap(moved.waiting);
        moved.movedAt = msg.timestamp;
      }
    }
    // An authorized reply or assignment may close only the questions it names.
    if (Array.isArray(meta.resolves) && meta.resolves.length) {
      for (const id of meta.resolves) {
        const target = byId.get(id);
        if (!target || !target.waiting.length || !mayResolve(msg, target, team)) continue;
        // Whoever asked takes their own question back: cancelled, like "cancels", not answered.
        if (from === clean(target.msg.sender)) {
          target.cancelled = true;
          target.waiting = [];
          continue;
        }
        target.answers[from] ??= msg;
        if (from === "human" || from === team.lead || from === team.secondLead || target.msg.metadata?.toLead || target.msg.metadata?.toSecondLead) target.waiting = [];
        else target.waiting = target.waiting.filter((n) => n !== from);
      }
    }
    if (!meta.replyTo) {
      for (const r of older) {
        if (!r.waiting.length || !answers(msg, r.msg, from)) continue;
        r.answers[from] ??= msg;
        r.waiting = askedOf(r.msg).includes("all") ? [] : r.waiting.filter((n) => n !== from);
      }
    }
    const asked = owedBy(msg, team);
    if (!asked.length || !msg.id) continue;
    const request = { msg, asked, waiting: [...asked], answers: {}, cancelled: false, movedAt: null, forwardedTo: null };
    byId.set(msg.id, request);
    if (!meta.chat) older.push(request);
  }
  applyReviewerHandoffs([...byId.values()], messages);
  return [...byId.values()];
}

/** Who may close named questions: whoever asked, the person, the delegator, or whoever was asked. */
export function mayResolve(msg, request, team = {}) {
  const from = clean(msg.sender);
  if (!from) return false;
  if (from === clean(request.msg.sender)) return true;
  if (from === "human" || (team.lead && from === team.lead)) return true;
  return request.asked.includes(from) || request.waiting.includes(from);
}

/** Names that may close this question, for a refusal that says who. */
export function whoMayClose(request, team = {}) {
  const names = [];
  const asker = clean(request.msg.sender);
  if (asker) names.push(asker);
  names.push("human");
  if (team.lead) names.push(clean(team.lead));
  for (const n of [...(request.asked ?? []), ...(request.waiting ?? [])]) names.push(clean(n));
  return [...new Set(names.filter(Boolean))];
}

/**
 * Explicit reviewer handoffs. The previous reviewer stays accountable until
 * the replacement acknowledges. Automatic `kind: "moved"` pass-ons stay as
 * they were: those are not this handshake.
 */
export function reviewerHandoffs(messages = []) {
  const out = [];
  for (const msg of messages) {
    const h = msg.metadata?.handover;
    if (!h?.from || !h?.to || !h.delivery) continue;
    if (msg.metadata?.kind !== "reviewer-handoff") continue;
    const from = clean(h.from);
    const to = clean(h.to);
    const acked = messages.some((m) => {
      if (clean(m.sender) !== to) return false;
      const ack = m.metadata?.handoverAck;
      return ack === msg.id || ack === h.delivery || m.metadata?.replyTo === msg.id;
    });
    out.push({
      id: msg.id,
      from,
      to,
      delivery: h.delivery,
      taskId: h.taskId ? String(h.taskId).toUpperCase() : taskIdOf(msg),
      at: msg.timestamp,
      acked,
      ackedAt: acked ? messages.find((m) => clean(m.sender) === to && (m.metadata?.handoverAck === msg.id || m.metadata?.handoverAck === h.delivery || m.metadata?.replyTo === msg.id))?.timestamp ?? null : null,
    });
  }
  return out;
}

function applyReviewerHandoffs(requests, messages) {
  const hands = reviewerHandoffs(messages);
  if (!hands.length) return;
  for (const r of requests) {
    const task = taskIdOf(r.msg);
    const hit = [...hands].reverse().find((h) => h.taskId && h.taskId === task);
    if (!hit) continue;
    if (!hit.acked) {
      r.forwardedTo = hit.to;
      continue;
    }
    if (!r.waiting.includes(hit.from) && !r.asked.includes(hit.from)) continue;
    const swap = (names) => [...new Set(names.map((n) => (n === hit.from ? hit.to : n)))];
    r.asked = swap(r.asked);
    r.waiting = swap(r.waiting);
    r.movedAt = hit.ackedAt;
    r.forwardedTo = hit.to;
  }
}

/** What `who` still has to answer, oldest first. */
export const openRequests = (messages, who, team = {}) => requestsIn(messages, team).filter((r) => r.waiting.includes(clean(who)));

/**
 * Does this decision close this review? By delivery, then commit, then task.
 * `alone` says it is the author's only open review, so a decision that names
 * nothing can only mean that one.
 */
export function decides(decision, review, { alone = false } = {}) {
  const author = clean(review.sender);
  if (clean(decision.sender) === author) return false;
  const meta = decision.metadata ?? {};
  if (meta.deliveryId) return meta.deliveryId === review.id;

  const text = String(decision.content ?? "");
  const stated = SHA.test(clean(meta.sha)) ? meta.sha : SHA.test(clean(meta.commit)) ? meta.commit : null;
  if (stated && review.commit) return sameSha(stated, review.commit);
  if (review.commit && new RegExp(`(?<![0-9a-f])${clean(review.commit)}`, "i").test(text)) return true;

  const tasks = meta.taskId ? [String(meta.taskId).trim().toUpperCase()] : taskIdsIn(text, { chars: 2000 });
  if (tasks.length && review.taskId) return tasks.includes(String(review.taskId).toUpperCase());
  return alone && clean(decision.receiver) === author;
}

// Keep room lookup local: chat.mjs depends on this module.
function askRoom(msg) {
  const room = clean(msg.metadata?.chat);
  return room && room !== "human" ? room : "everyone";
}

function singleTarget(msg, team) {
  const owed = owedBy(msg, team);
  if (owed.length) return owed.length === 1 ? clean(owed[0]) : "";
  const mentions = msg.metadata?.mentions;
  if (Array.isArray(mentions) && mentions.length) return mentions.length === 1 ? clean(mentions[0]) : "";
  const receiver = clean(msg.receiver);
  return receiver && receiver !== "all" && receiver !== "*" ? receiver : askRoom(msg);
}

const planTypes = new Set(["", "chat", "message", "reply", "progress_report", "question", "answer"]);

/** Replay approval gates separately from ordinary requests: a plan answers the
 * request but only the person can approve it. Keep withdrawn gates around for
 * replacement assignments, which can arrive after the cancellation receipt. */
export function askFirstWaits(messages = [], team = {}) {
  const gates = new Map();
  for (const msg of messages) {
    const meta = msg.metadata ?? {};
    const id = clean(msg.id);
    const sender = clean(msg.sender);
    const human = sender === "human";
    const taskId = clean(meta.taskId);
    const reply = clean(meta.replyTo);
    if (human) {
      gates.delete(clean(meta.approvedAskFirst));
      for (const key of [meta.cancels, ...(Array.isArray(meta.resolves) ? meta.resolves : [])]) {
        const gate = gates.get(clean(key));
        if (gate && !gate.entry.isTask) gates.delete(clean(key));
      }
    }

    for (const gate of gates.values()) {
      const entry = gate.entry;
      const sameTask = taskId && taskId.toUpperCase() === entry.taskId;
      const move = meta.handover;
      const moved = !entry.isTask && sender === "delegator" && clean(move?.message) === clean(entry.askFirstId)
        && clean(move.from) === entry.agent;
      if (moved || (sameTask && msg.type === "task_assign")) {
        const target = moved ? clean(move.to) : singleTarget(msg, team);
        if (target) {
          entry.agent = target;
          entry.plan = null;
          gate.withdrawn = false;
          gate.assignment = id;
          gate.thread = new Set([clean(entry.askFirstId), id]);
          gate.plans.clear();
        }
        continue;
      }
      if (entry.isTask) {
        const assignment = clean(msg.assignmentId ?? meta.assignmentId);
        const target = clean(meta.agent ?? msg.receiver);
        const cancel = msg.type === "task_cancel" || meta.kind === "withdrawn";
        if ((msg.kind === "cancelled" && assignment && assignment === gate.assignment)
          || (cancel && sameTask && (!assignment || assignment === gate.assignment)
            && (!target || target === "all" || target === "*" || target === entry.agent))) {
          gate.withdrawn = true;
        }
      }
      if (gate.withdrawn) continue;
      if (human && gate.plans.has(reply)) {
        entry.plan = null;
        gate.thread.add(id);
      }
      if (sender !== entry.agent || !planTypes.has(clean(msg.type)) || meta.cancels || meta.approvedAskFirst) continue;
      if (!sameTask) {
        if (reply) {
          if (!gate.thread.has(reply)) continue;
        } else if (taskId || askRoom(msg) !== entry.chat || !["", "human", "all", "*"].includes(clean(msg.receiver))) {
          continue;
        }
      }
      entry.plan = msg;
      gate.plans.add(id);
      gate.thread.add(id);
    }

    if (!human || meta.askFirst !== true || !id) continue;
    const agent = singleTarget(msg, team);
    if (!agent || ["all", "*", "everyone", "human", "delegator"].includes(agent)) continue;
    const isTask = msg.type === "task_assign" || Boolean(meta.taskId);
    const entry = {
      askFirstId: String(msg.id).trim(), agent,
      taskId: isTask ? (taskId.toUpperCase() || taskIdOf(msg)) : null,
      isTask, chat: askRoom(msg), msg, plan: null,
    };
    gates.set(id, { entry, assignment: id, withdrawn: false, thread: new Set([id]), plans: new Set() });
  }
  // Apply receipts after replay so a superseded assignment cannot cancel its replacement.
  if (Array.isArray(team.work)) {
    const cancelled = new Set(team.work.filter(a => a.state === "cancelled").map(a => clean(a.assignmentId)));
    for (const gate of gates.values()) {
      if (gate.entry.isTask && cancelled.has(gate.assignment)) gate.withdrawn = true;
    }
  }
  return [...gates.values()].filter(gate => !gate.withdrawn)
    .map(({ entry }) => ({ ...entry, waitingOnUser: Boolean(entry.plan) }));
}

export function askFirstFor(messages = [], agent, team = {}) {
  const who = clean(agent);
  return askFirstWaits(messages, team).filter(entry => entry.agent === who);
}
