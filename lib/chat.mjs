/**
 * The one door for messages. The page, the tools, the terminal and the hooks
 * all come through here. It checks who sends and who receives, works out who
 * has to answer, and saves that with the message:
 *
 *   metadata.chat     "everyone", or the member whose private chat with you it is. "human" opens Everyone.
 *   metadata.to       who owes an answer (empty: nobody)
 *   metadata.toLead   it was for the delegator, whoever that is by now
 *   metadata.toSecondLead  it was for the Second Leader, whoever that is by now
 *   metadata.replyTo  the message this one answers
 *
 * `receiver` stays one name or "all", so older readers keep working.
 */

import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { assignTask, assignmentStates, decideDelivery, decidesAs, taskReviewer } from "./assignments.mjs";
import { containsSecret } from "./board.mjs";
import { allowedNow, isAllowed, isPaused, stoppedTalk } from "./cases.mjs";
import { cleanChecked, saveCheck } from "./evidence.mjs";
import { ownerOf } from "./lanes.mjs";
import { EVERYONE, LEAD_WORDS, SECOND_LEAD_WORDS, mentionsIn as findMentions } from "./mentions.mjs";
import { settlePermission } from "./permissions.mjs";
import { MESSAGE_TYPES, ROLES } from "./protocol.mjs";
import { VERDICTS, listAssignments, normalizeVerdict, resolveAssignment } from "./receipts.mjs";
import { readJson, stateDir, writeJson } from "./store.mjs";
import { upsertTask, verdictInText } from "./tasks.mjs";
import { HUMAN, PROGRAM, activeLead, cleanFiles, displayName, findMember, humanAliases, humanOf, isHumanAlias, leadershipOf, memberNames, reviewerFor, supervisionOf, validNames } from "./team.mjs";
import { askedOf, askFirstFor, isTaskId, mayResolve, openRequests, requestsIn, taskIdOf, whoMayClose } from "./threads.mjs";
import { listed as listedFiles } from "./words.mjs";

export { EVERYONE };
const MAX_TEXT = 20_000;
const TYPES = new Set([...Object.values(MESSAGE_TYPES), "guidance"]);
/** The last two are made here, not by an IDE. */
const wrongType = (type) => new ChatError(`There is no message type "${type}". Valid types: ${[...TYPES].filter((t) => t !== MESSAGE_TYPES.HUMAN_INPUT && t !== MESSAGE_TYPES.SYSTEM_EVENT).join(", ")}. Most messages need none: leave it out.`);
const ALL_WORDS = ["all", "everyone", "todos", "*"];
const HUMAN_WORDS = [HUMAN, "you", "user", "owner"];
const LEAD_ALIASES = [...LEAD_WORDS, "thedelegator"];
const SECOND_LEAD_ALIASES = [...SECOND_LEAD_WORDS];

const clean = (v) => String(v ?? "").trim().toLowerCase();
const squash = (v) => clean(v).replace(/[^a-z0-9]/g, "");
const uniq = (list) => [...new Set(list)];

/** The team the mention rules see, including the human when the name is free. */
function peopleOf(manifest = {}) {
  const members = memberNames(manifest).map((name) => ({ name, show: displayName(name, manifest) }));
  const human = humanOf(manifest);
  const taken = members.some((p) => squash(p.name) === squash(human.show) || squash(p.show) === squash(human.show));
  members.push({ name: HUMAN, show: taken ? "You" : human.show, kind: "human", aliases: humanAliases(manifest) });
  return members;
}

/** A chat id: everyone, the human, or one member. */
function chatId(raw, manifest = {}) {
  const said = clean(raw);
  if (!said || said === EVERYONE) return EVERYONE;
  if (said === HUMAN || isHumanAlias(said, manifest)) return HUMAN;
  return findMember(said, manifest);
}

/** A problem with what was asked for, worded for whoever asked. */
export class ChatError extends Error {}

// ── names ────────────────────────────────────────────────────────────────────

/** The sender, checked. A typo is an error, never "the user". */
export function senderOf(name, manifest = {}) {
  const id = clean(name);
  if (id === HUMAN || id === PROGRAM) return id;
  // A human alias is never a sender an IDE may sign as.
  if (id && isHumanAlias(name, manifest)) throw new ChatError(`Nobody here is called "${String(name ?? "").trim()}". Valid names: ${validNames(manifest)}.`);
  const found = findMember(id, manifest);
  if (!found) throw new ChatError(`Nobody here is called "${String(name ?? "").trim()}". Valid names: ${validNames(manifest)}.`);
  return found;
}

/** The Second Leader, or null. Reads SL-01's field, with a manifest fallback until that lands. */
export function secondLeadNow(manifest = {}) {
  const info = leadershipOf(manifest);
  const raw = info?.secondLead ?? manifest?.leadership?.secondLead ?? null;
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const name = findMember(raw, manifest) ?? clean(raw);
  return name && name !== info.lead ? name : null;
}

/** What a list of receivers means: names, whether it is everybody, whether it is "the delegator". */
export function readReceivers(value, manifest = {}, ctx = {}) {
  const words = (Array.isArray(value) ? value : [value]).map((v) => String(v ?? "").trim()).filter(Boolean);
  const names = [];
  let all = false;
  let lead = false;
  let second = false;
  for (const raw of words) {
    const word = clean(raw).replace(/^@/, "");
    const found = findMember(word, manifest);
    if (found) names.push(found);
    else if (ALL_WORDS.includes(word)) all = true;
    else if (HUMAN_WORDS.includes(word) || isHumanAlias(word, manifest)) names.push(HUMAN);
    else if (LEAD_ALIASES.includes(word)) lead = true;
    else if (SECOND_LEAD_ALIASES.includes(word)) second = true;
    else throw new ChatError(`Nobody here is called "${raw}". Valid names: ${validNames(manifest)}, all.`);
  }
  if (lead) names.push(activeLead(manifest, ctx).name ?? HUMAN);
  if (second) names.push(secondLeadNow(manifest) ?? HUMAN);
  return { names: uniq(names), all, lead: lead && names.length === 1, second: second && names.length === 1 };
}

/** Who a text names with @, in this team. The page uses the same rules: see mentions.mjs. */
export function mentionsIn(text, manifest = {}, ctx = {}) {
  const found = findMentions(text, peopleOf(manifest), { ...humanOf(manifest), aliases: humanAliases(manifest) });
  const seat = activeLead(manifest, ctx).name ?? HUMAN;
  const second = secondLeadNow(manifest) ?? HUMAN;
  return { ...found, names: uniq(found.names.map((n) => (n === "lead" ? seat : n === "second-lead" ? second : n))) };
}

// ── reading ──────────────────────────────────────────────────────────────────

/** A message by its id, or by the end of it when only one ends that way. */
export function findMessage(messages, id) {
  const wanted = String(id ?? "").trim();
  if (!wanted) return null;
  const exact = messages.find((m) => m.id === wanted);
  if (exact || wanted.length < 6) return exact ?? null;
  const close = messages.filter((m) => String(m.id).endsWith(wanted));
  return close.length === 1 ? close[0] : null;
}

/** The chat a message is in. Messages from before there were chats are in Everyone. */
export function chatOf(msg, manifest = {}) {
  const said = clean(msg?.metadata?.chat);
  if (said === HUMAN || isHumanAlias(said, manifest)) return EVERYONE;
  return said && said !== EVERYONE && findMember(said, manifest) === said ? said : EVERYONE;
}

/** The team as threads.mjs needs it: who leads now, who is Second Leader, and who is in it. */
export const teamNow = (manifest, ctx = {}) => ({ lead: activeLead(manifest, ctx).name, secondLead: secondLeadNow(manifest), members: memberNames(manifest) });

// ── checking what comes in ───────────────────────────────────────────────────

function checkText(text, what = "message") {
  const body = String(text ?? "").replace(/^\uFEFF/, "").trim();
  if (!body) throw new ChatError(`The ${what} is empty.`);
  if (body.length > MAX_TEXT) throw new ChatError(`The ${what} has ${body.length} characters, and ${MAX_TEXT} is the most. Put it in a file and name the file.`);
  if (containsSecret(body)) throw new ChatError(`Refused: the ${what} appears to contain a secret (API key, token or database URL).`);
  return body;
}

const oneLine = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** Project files named with a message. They must exist, and be inside. */
export function cleanFileNames(value, repoRoot) {
  const list = (Array.isArray(value) ? value : value ? [value] : []).slice(0, 20);
  return uniq(
    list.map((raw) => {
      const path = String(raw ?? "").trim().replaceAll("\\", "/").replace(/^\.\//, "");
      const inside = path && !path.startsWith("/") && !/^[a-z]:/i.test(path) && !path.split("/").includes("..");
      if (!inside || !existsSync(join(repoRoot, path)) || !statSync(join(repoRoot, path)).isFile()) throw new ChatError(`There is no file "${raw}" in this project.`);
      return path;
    }),
  );
}

/** Short answers to pick from. More than four is a form, not a question. */
function cleanOptions(value) {
  const list = (Array.isArray(value) ? value : []).map((v) => oneLine(v, 80)).filter(Boolean);
  return uniq(list).slice(0, 4);
}

// ── who has to answer ────────────────────────────────────────────────────────

/**
 * Who a message is for (`audience`) and who has to answer it (`asks`).
 *
 * - Naming somebody with @ asks that one. "@all" asks each one, but only from
 *   you and your delegator: from anybody else it is news for everybody.
 * - Without a name, you ask your delegator, and an IDE's question goes there too.
 *   An unaddressed builder question on a task assigned by the Second Leader, or
 *   on the Second Leader's track, goes to the Second Leader instead.
 * - A reply goes back to whoever asked, and asks nothing back.
 */
function onSecondTrack({ from, taskId, second, manifest, ctx, messages }) {
  if (!second || from === second || from === HUMAN || from === PROGRAM) return false;
  const work = assignmentStates({ repoRoot: ctx.repoRoot, storageDir: ctx.storageDir, manifest, messages: messages ?? [] });
  const mine = work.filter((a) => a.agent === from && !a.superseded);
  const named = taskId ? mine.find((a) => a.taskId === taskId) : null;
  const pick = named ?? mine.find((a) => ["assigned", "received", "starting", "working", "changes_requested", "needs_intervention", "unconfirmed"].includes(a.state)) ?? mine[0] ?? null;
  if (!pick) return false;
  const track = String(pick.track ?? "main").toLowerCase();
  return pick.assignedBy === second || track === "second" || track === second;
}

function addressees({ from, chat, type, given, named, original, manifest, ctx, taskId = null, messages = [] }) {
  const members = memberNames(manifest);
  const others = members.filter((n) => n !== from);
  const lead = activeLead(manifest, ctx).name;
  const second = secondLeadNow(manifest);
  const asker = original ? clean(original.sender) : null;
  const answering = Boolean(original) && asker !== from && (askedOf(original).includes(from) || Boolean(original.metadata?.toLead) || Boolean(original.metadata?.toSecondLead));
  const back = asker && asker !== from && asker !== PROGRAM ? [asker] : [];

  if (from === PROGRAM) return { audience: given?.names ?? [], asks: [] };

  if (chat === HUMAN) {
    if (from !== HUMAN) return { audience: [HUMAN], asks: type === "question" || named.names.includes(HUMAN) ? [HUMAN] : [] };
    const said = given ?? named;
    const everybody = said.all || named.all;
    const names = uniq([...(given?.names ?? []), ...named.names]).filter((n) => n !== from && n !== HUMAN);
    if (everybody) return { audience: others, asks: others };
    if (answering) return { audience: uniq([...back, ...names]), asks: names.filter((n) => n !== asker) };
    if (names.length) return { audience: names, asks: names, toLead: Boolean(given?.lead), toSecondLead: Boolean(given?.second) };
    if (back.length) return { audience: back, asks: back };
    return lead ? { audience: others, asks: [lead], toLead: true } : { audience: others, asks: others };
  }

  if (chat !== EVERYONE) {
    if (from === chat) return { audience: [HUMAN], asks: type === "question" || named.names.includes(HUMAN) ? [HUMAN] : [] };
    return { audience: [chat], asks: from === HUMAN && !answering ? [chat] : [] };
  }

  const mayAskAll = from === HUMAN || from === lead;
  const said = given ?? named;
  const everybody = said.all || named.all;
  const names = uniq([...(given?.names ?? []), ...named.names]).filter((n) => n !== from);

  if (from === HUMAN) {
    if (everybody) return { audience: others, asks: others };
    if (answering) return { audience: uniq([...back, ...names]), asks: names.filter((n) => n !== asker) };
    if (names.length) return { audience: names, asks: names, toLead: Boolean(given?.lead), toSecondLead: Boolean(given?.second) };
    if (back.length) return { audience: back, asks: back };
    return lead ? { audience: others, asks: [lead], toLead: true } : { audience: others, asks: others };
  }

  const isQuestion = type === "question";
  if (everybody && mayAskAll && (named.all || isQuestion || type === "task_assign")) return { audience: others, asks: others };
  const asks = uniq([...(isQuestion || type === "task_assign" ? (given?.names ?? []) : []), ...named.names]).filter((n) => n !== from && !(answering && n === asker));
  if (isQuestion && !asks.length && !answering) {
    if (second && second !== from && onSecondTrack({ from, taskId, second, manifest, ctx, messages })) {
      return { audience: [second], asks: [second], toLead: false, toSecondLead: true };
    }
    const who = lead && lead !== from ? lead : HUMAN;
    return { audience: [who], asks: [who], toLead: who !== HUMAN || !lead };
  }
  const audience = uniq([...(answering ? back : []), ...(given?.names ?? []), ...asks]).filter((n) => n !== from);
  return { audience: everybody ? [] : audience, asks, toLead: Boolean(given?.lead) && asks.length === 1, toSecondLead: Boolean(given?.second) && asks.length === 1 };
}

const cleanResolves = (value) => uniq((Array.isArray(value) ? value : value ? [value] : []).map((id) => String(id ?? "").trim()).filter(Boolean)).slice(0, 20);

/** A repeat of the same resolves, after those questions are already closed, writes nothing new. */
function alreadyResolved(bus, { from, resolves, manifest, ctx }) {
  const open = new Set(requestsIn(bus.messages, teamNow(manifest, ctx)).filter((r) => r.waiting.length).map((r) => r.msg.id));
  if (resolves.some((id) => open.has(id))) return null;
  return bus.messages.find((m) => clean(m.sender) === from && Array.isArray(m.metadata?.resolves) && resolves.every((id) => m.metadata.resolves.includes(id))) ?? null;
}

/** Closed already stays silent. A close that would leave a question open says which one, and who may close it. */
function refuseUnresolved(bus, { from, resolves, manifest, ctx }) {
  const team = teamNow(manifest, ctx);
  const byId = new Map(requestsIn(bus.messages, team).map((r) => [r.msg.id, r]));
  for (const id of resolves) {
    const request = byId.get(id);
    if (!request) throw new ChatError(`There is no question "${id}" to close.`);
    if (!request.waiting.length) continue;
    if (mayResolve({ sender: from }, request, team)) continue;
    const who = whoMayClose(request, team).map((n) => (n === HUMAN ? "the user" : displayName(n, manifest))).join(", ");
    throw new ChatError(`Question ${id} stays open. ${who} may close it.`);
  }
}

/** Assignment messages are written by assignTask; stamp the named questions onto that record. */
function stampResolves(ctx, id, resolves) {
  ctx.bus.syncFromDisk?.();
  const msg = ctx.bus.messages.find((m) => m.id === id);
  if (!msg) return;
  msg.metadata = { ...(msg.metadata ?? {}), resolves };
  const file = join(ctx.storageDir ?? join(ctx.repoRoot, ".delegator", "messages"), `${msg.timestamp.replace(/[:.]/g, "-")}_${msg.id}.json`);
  writeJson(file, msg);
}

/** Two IDEs whose talk was stopped can't go on with it until somebody decided. */
// A review request in the message log counts as a delivery, even without deliverAssignment.
function guardAssignmentMessage(from, type, messages, manifest, where) {
  if (from === HUMAN || from === PROGRAM || (type !== "review_request" && type !== "task_assign")) return;
  const work = assignmentStates({ ...where, manifest, messages });
  if (!askFirstFor(messages, from, { ...teamNow(manifest, where), work }).length) return;
  if (type === "review_request") throw new ChatError("Ask me first is still waiting for the user's yes.");
  throw new ChatError("You are waiting for the user's yes on Ask me first, so you cannot assign tasks yet.");
}

function refuseStoppedTalk(from, others, taskId, { manifest, where }) {
  if (from === HUMAN || from === PROGRAM || supervisionOf(manifest).mode !== "block" || isPaused(where)) return;
  for (const other of others) {
    if (!memberNames(manifest).includes(other)) continue;
    const c = stoppedTalk(where, from, other, taskId);
    if (!c) continue;
    const judge = activeLead(manifest, where).name;
    throw new ChatError(`${c.short}, so this talk is stopped. ${judge && !c.members.includes(judge) ? displayName(judge, manifest) : "The user"} decides who does what. Go on with other work until then.`);
  }
}

// ── writing ──────────────────────────────────────────────────────────────────

/**
 * Post one message.
 *
 * @param {object} ctx  { repoRoot, storageDir, manifest, bus }
 * @param {object} input
 * @param {string} input.from
 * @param {string} input.text
 * @param {string|string[]} [input.to]  names, "all" or "lead"; left out: what the text says
 * @param {boolean} [input.asks]        false: nobody has to answer, whatever the text says
 * @param {string} [input.chat]         "everyone" (default) or a member's private chat with you
 * @param {string} [input.replyTo]      id of the message this answers
 * @param {string} [input.type]         see MESSAGE_TYPES
 * @param {boolean} [input.mayAsk]      without a type, a word to one IDE alone asks it
 * @param {string} [input.taskId]
 * @param {object|string} [input.checked]  how the answer was checked
 * @param {string[]} [input.options]    with a question: short answers to pick from
 * @param {string[]} [input.files]
 * @param {object} [input.metadata]     trusted extras; callers from outside go through routeMessage
 */
export function postMessage(ctx, input = {}) {
  const { manifest = {}, bus, repoRoot = process.cwd(), storageDir = null } = ctx;
  const where = { repoRoot, storageDir };
  const from = senderOf(input.from, manifest);
  const text = checkText(input.text);
  let type = input.type ?? null;
  if (type && !TYPES.has(type)) throw wrongType(type);
  guardAssignmentMessage(from, type, bus.messages, manifest, where);
  const guidance = type === "guidance" || input.metadata?.kind === "guidance";
  if (type === "guidance") type = "progress_report";
  const resolves = cleanResolves(input.resolves ?? input.metadata?.resolves);
  if (resolves.length) {
    const again = alreadyResolved(bus, { from, resolves, manifest, ctx: where });
    if (again) return again;
    const stillOpen = requestsIn(bus.messages, teamNow(manifest, where)).some((r) => resolves.includes(r.msg.id) && r.waiting.length);
    if (!stillOpen) {
      const closed = bus.messages.find((m) => Array.isArray(m.metadata?.resolves) && resolves.every((id) => m.metadata.resolves.includes(id)))
        ?? bus.messages.find((m) => resolves.includes(m.id));
      if (closed) return closed;
    }
    refuseUnresolved(bus, { from, resolves, manifest, ctx: where });
  }
  const wanted = from === HUMAN || from === PROGRAM ? [] : cleanFiles(input.needs ?? []);
  if (wanted.length > 20) throw new ChatError("Those are more than 20 files. Ask for a folder, like docs/**.");
  // Whoever wants somebody else's files asks, whatever else the words look like.
  if (wanted.length && !type) type = "question";

  const listed = Array.isArray(input.to) ? input.to : input.to ? [input.to] : [];
  const given = listed.length ? readReceivers(listed, manifest, where) : null;
  const named = from === PROGRAM ? { names: [], all: false, unknown: [] } : mentionsIn(text, manifest);

  let original = null;
  if (input.replyTo) {
    original = findMessage(bus.messages, input.replyTo);
    if (!original) throw new ChatError(`There is no message "${input.replyTo}" to answer.`);
  } else if (!guidance && from !== HUMAN && from !== PROGRAM && type !== "question" && !given?.all && given?.names.length === 1) {
    // Written straight to somebody who is waiting for one answer: this is it.
    const owed = openRequests(bus.messages, from, teamNow(manifest, where)).filter((r) => clean(r.msg.sender) === given.names[0]);
    if (owed.length === 1) original = owed[0].msg;
  }
  // "Please put that file back" to one IDE, without a type, was only news, and nobody did it. You are asked when there is a question.
  const only = given && !given.all && given.names.length === 1 ? given.names[0] : null;
  if (input.mayAsk && !type && !original && only && only !== from && from !== HUMAN && (only !== HUMAN || /\?(?:\s|$)/.test(text))) type = "question";

  let chat = input.chat ? chatId(input.chat, manifest) : original ? chatOf(original, manifest) : EVERYONE;
  if (input.chat && clean(input.chat) !== EVERYONE && !chat) {
    throw new ChatError(`There is no chat with "${input.chat}". Valid names: ${memberNames(manifest).join(", ") || "none yet"}.`);
  }
  if (chat && chat !== EVERYONE && chat !== HUMAN) {
    // A private chat has two sides. Anybody else speaks in Everyone.
    if (from !== HUMAN && from !== PROGRAM && from !== chat) chat = EVERYONE;
  }
  if (!chat) chat = EVERYONE;

  const taskId = input.taskId ? String(input.taskId).trim().toUpperCase() : (original?.metadata?.taskId ?? null);
  if (taskId && !isTaskId(taskId)) throw new ChatError(`"${input.taskId}" is not a task id. Use letters, numbers, dots and dashes, like LOGIN-2.`);
  const who = addressees({ from, chat, type, given, named, original, manifest, ctx: where, taskId, messages: bus.messages });
  const { audience } = who;
  const { asks, toLead, toSecondLead } = guidance || input.asks === false ? { asks: [], toLead: false, toSecondLead: false } : who;
  refuseStoppedTalk(from, uniq([...audience, ...asks]), taskId ?? taskIdOf({ content: text }), { manifest, where });
  const checked = cleanChecked(input.checked);
  const extras = { ...input.metadata };
  const askFirst = from === HUMAN && (input.askFirst === true || extras.askFirst === true);
  if (askFirst) {
    const explicit = uniq([...(given?.names ?? []), ...named.names]).filter(n => n !== HUMAN);
    const target = chat === EVERYONE || chat === HUMAN ? explicit[0] : chat;
    if (given?.all || named.all || !target || explicit.some(n => n !== target) || !asks.includes(target)) {
      throw new ChatError("Ask me first works with one IDE. Name one.");
    }
  }
  if (askFirst) extras.askFirst = true;
  else delete extras.askFirst;
  if (from !== HUMAN) delete extras.approvedAskFirst;

  // The page already prepared these records. Only individual files go through legacy filename checks.
  const prepared = Array.isArray(input.attachments) && input.attachments.length ? input.attachments : extras.attachments;
  const attachments = from === HUMAN && Array.isArray(prepared) ? prepared : [];
  if (attachments.length) extras.attachments = attachments;
  else delete extras.attachments;
  const folders = new Set(attachments.filter(a => a?.kind === "folder").map(a => a.path));
  const paths = Array.isArray(input.files) ? input.files : [input.files].filter(Boolean);
  const files = cleanFileNames(paths.filter(path => !folders.has(path)), repoRoot);
  const options = asks.length ? cleanOptions(input.options) : [];
  // Files of somebody else that an IDE asks for. A yes opens them. What it can edit already needs no yes: then the words are the question.
  const open = wanted.length ? allowedNow(where, from) : [];
  const needs = asks.length ? wanted.filter((f) => ownerOf(f, manifest)?.agent !== from && !isAllowed(open, f)) : [];

  const message = bus.publish({
    sender: from,
    receiver: audience.length === 1 ? audience[0] : "all",
    role: from === HUMAN ? ROLES.SUPERVISOR : from === PROGRAM ? ROLES.SYSTEM : manifest.agents[from]?.role || ROLES.BUILDER,
    type: type && (type !== "human_input" || from === HUMAN) ? type : from === HUMAN ? "human_input" : from === PROGRAM ? "system_event" : asks.length ? "question" : "progress_report",
    content: text,
    metadata: {
      ...extras,
      chat: chat === HUMAN ? EVERYONE : chat,
      to: from === PROGRAM ? (input.metadata?.to ?? []) : asks,
      ...(guidance ? { kind: "guidance" } : {}),
      ...(resolves.length ? { resolves } : {}),
      ...(toLead ? { toLead: true } : {}),
      ...(toSecondLead ? { toSecondLead: true } : {}),
      ...(original && !guidance ? { replyTo: original.id } : {}),
      ...(taskId ? { taskId } : {}),
      ...(checked ? { checked } : {}),
      ...(options.length ? { options } : {}),
      ...(files.length ? { files } : {}),
      ...(needs.length ? { needs } : {}),
      ...(named.unknown.length ? { unknown: named.unknown } : {}),
    },
  });
  saveCheck(where, { by: from, checked, messageId: message.id, taskId });
  // Only your own answer opens anything.
  if (from === HUMAN && original?.metadata?.permission) settlePermission(where, { id: original.metadata.permission, text, answerId: message.id });
  return message;
}

/** You, or whoever asked, no longer need the answer. */
export function cancelRequest(ctx, { by, id } = {}) {
  const from = senderOf(by, ctx.manifest);
  const asked = findMessage(ctx.bus.messages, id);
  if (!asked) throw new ChatError(`There is no message "${id}".`);
  if (from !== HUMAN && from !== clean(asked.sender)) throw new ChatError("Only the user, or whoever asked, can take a question back.");
  if (asked.metadata?.permission) settlePermission({ repoRoot: ctx.repoRoot, storageDir: ctx.storageDir }, { id: asked.metadata.permission, cancelled: true });
  return postMessage(ctx, { from, text: "No answer is needed any more.", type: from === HUMAN ? "human_input" : "progress_report", chat: chatOf(asked, ctx.manifest), to: "all", asks: false, metadata: { cancels: asked.id } });
}

/** The next free T1, T2, … for a task that came without an id. */
export function nextTaskId(messages = []) {
  let top = 0;
  for (const m of messages) top = Math.max(top, Number(/^T(\d{1,6})$/.exec(taskIdOf(m) ?? "")?.[1] ?? 0));
  return `T${top + 1}`;
}

// ── what older senders write ─────────────────────────────────────────────────

/** What a caller may add to a message. The rest is worked out here. */
const PASSED_ON = ["branch", "commit", "sha", "tests", "assignmentId", "revision", "threadId", "kind", "resolves"];

/** Keep the task list in step with a message about a task. */
function fileTask({ repoRoot, storageDir }, msg) {
  const { taskId, verdict, branch, commit } = msg?.metadata ?? {};
  if (!taskId) return;
  const decided = msg.type === "review_decision" ? normalizeVerdict(verdict) : null;
  // Approval is acceptance; only git, or an explicit update, says merged.
  const status = decided ? (decided === VERDICTS.ACCEPTED ? "accepted" : "rework") : { task_assign: "assigned", task_claim: "working", review_request: "needs_review" }[msg.type];
  if (!status) return;
  const patch = { id: taskId, status, branch, commit, verdict: decided ?? undefined };
  if (msg.type === "task_assign") Object.assign(patch, { assignedBy: msg.sender, ...(msg.receiver === "all" ? {} : { owner: msg.receiver }) });
  else if (msg.type !== "review_decision") patch.owner = msg.sender;
  upsertTask({ repoRoot, storageDir, patch });
}

/** What to say when files in `needs` were not asked for: nobody has to open them, or nobody was asked. */
function notAsked(message, wanted) {
  if (clean(message.sender) === HUMAN) return undefined;
  const rest = cleanFiles(wanted ?? []).filter((f) => !message.metadata.needs?.includes(f));
  if (!rest.length) return undefined;
  return message.metadata.to.length ? `You can edit ${listedFiles(rest)} already, so nobody has to open that. Your question was sent.` : `Nobody was asked for ${listedFiles(rest)}. Send that as a question of its own.`;
}

/**
 * A message as the older tools and `/api/message` write it: sender, receiver,
 * type and content. Tasks and verdicts take their tracked path.
 *
 * `by` says who is behind the call as far as we can tell: "page" and
 * "terminal" are the person; "agent" may not sign as the person.
 */
export function routeMessage(ctx, body = {}, { by = "agent" } = {}) {
  const { manifest = {}, bus, repoRoot, storageDir = null } = ctx;
  const act = { repoRoot, storageDir, manifest };
  const said = body.sender ?? body.from;
  // On the page it is always you, whatever name the page sends.
  const from = by === "page" ? HUMAN : senderOf(clean(said) ? said : by === "terminal" ? HUMAN : "", manifest);
  if (from === PROGRAM) throw new ChatError(`"${said}" is the program's own name. Valid names: ${validNames(manifest)}.`);
  if (from === HUMAN && by === "agent") throw new ChatError(`Only the user writes as the user. Sign with your own name: ${memberNames(manifest).join(", ")}.`);

  const text = checkText(body.content ?? body.text);
  const type = body.type || null;
  if (type && !TYPES.has(type)) throw wrongType(type);
  const outside = body.metadata && typeof body.metadata === "object" ? body.metadata : {};
  const metadata = {};
  for (const key of PASSED_ON) {
    const value = body[key] ?? outside[key];
    if (value !== undefined && value !== null && value !== "") metadata[key] = typeof value === "string" ? oneLine(value, 300) : value;
  }
  const rawTask = body.taskId ?? outside.taskId;
  const taskId = clean(rawTask) ? String(rawTask).trim().toUpperCase() : null;
  const target = body.receiver ?? body.target ?? body.to ?? null;
  const read = clean(target) || Array.isArray(target) ? readReceivers(target, manifest, act) : { names: [], all: false, lead: false };
  const one = !read.all && read.names.length === 1 ? read.names[0] : null;

  /** The tracked functions write through a bus of their own. */
  const written = (id) => {
    bus.syncFromDisk?.();
    const message = bus.messages.find((m) => m.id === id) ?? null;
    if (message) fileTask(ctx, message);
    return message;
  };

  if (type === "task_assign" && one && one !== HUMAN) {
    const id = taskId ?? taskIdOf({ content: text }) ?? nextTaskId(bus.messages);
    const assignment = assignTask({
      ...act, sender: from, receiver: one, taskId: id, content: text,
      revision: metadata.revision, threadId: metadata.threadId, reviewer: body.reviewer,
      ...(by === "page" ? { askFirst: Boolean(body.askFirst), attachments: Array.isArray(body.attachments) ? body.attachments : [] } : {}),
    });
    const resolves = cleanResolves(body.resolves ?? outside.resolves);
    if (resolves.length) stampResolves(ctx, assignment.assignmentId, resolves);
    return { message: written(assignment.assignmentId), assignment };
  }

  if (type === "review_decision") {
    const tracked = one || metadata.assignmentId ? resolveAssignment(listAssignments(bus.messages), { assignmentId: metadata.assignmentId ?? null, taskId, agent: one }) : null;
    // Untracked work still takes a verdict in plain words. Tracked work doesn't.
    const verdict = normalizeVerdict(body.verdict ?? outside.verdict) ?? (tracked ? null : normalizeVerdict(verdictInText(text)));
    const author = tracked?.agent ?? one;
    if (verdict && author === from) throw new ChatError("Nobody closes the review of their own work.");
    const asked = !tracked && bus.messages.some((m) => m.type === "review_request" && clean(m.sender) === author && clean(m.receiver) === from);
    if (!verdict || (!asked && !decidesAs({ manifest, ctx: act, sender: from, author, assignment: tracked, messages: bus.messages }))) {
      const message = postMessage(ctx, { from, text, to: target, taskId, type: "progress_report", metadata });
      const why = verdict ? "you are not the one who closes this review" : 'it has no verdict. Add verdict "accepted" or "changes_requested" to close the review';
      return { message, note: `Saved as a comment, because ${why}.` };
    }
    if (tracked) {
      const decision = decideDelivery({ ...act, sender: from, assignmentId: tracked.assignmentId, deliveryId: body.deliveryId ?? outside.deliveryId ?? null, verdict, content: text, checked: body.checked });
      return { message: written(decision.decisionId), decision };
    }
    const deliveryId = body.deliveryId ?? outside.deliveryId;
    const message = postMessage(ctx, { from, text, to: target, taskId, type, checked: body.checked, metadata: { ...metadata, verdict, ...(deliveryId ? { deliveryId: String(deliveryId) } : {}) } });
    fileTask(ctx, message);
    return { message };
  }

  guardAssignmentMessage(from, type, bus.messages, manifest, act);
  let to = target;
  if (type === "review_request" && (!one || one === from)) {
    const work = resolveAssignment(listAssignments(bus.messages), { assignmentId: metadata.assignmentId ?? null, taskId, agent: from });
    to = reviewerFor({ manifest, ctx: act, author: from, assignedBy: work?.assignedBy, named: work ? taskReviewer(bus.messages, work) : null });
  }

  const message = postMessage(ctx, {
    from,
    text,
    to,
    chat: body.chat ?? outside.chat,
    replyTo: body.replyTo ?? outside.replyTo,
    taskId,
    type,
    resolves: body.resolves ?? outside.resolves,
    mayAsk: type !== "guidance" && outside.kind !== "guidance",
    checked: body.checked,
    options: body.options,
    files: body.files,
    ...(by === "page" ? { askFirst: body.askFirst, attachments: body.attachments } : {}),
    needs: body.needs,
    metadata,
  });
  fileTask(ctx, message);
  return { message, note: notAsked(message, body.needs) };
}

// ── what you have read ───────────────────────────────────────────────────────

const readFile = (ctx) => join(stateDir(ctx), "chat", "read.json");

/** When you read something here for the first time. What came before that is history in every chat. */
const SINCE = "*";

/** The time up to which you have read a chat, or null while you have read none. Only opening a chat moves it. */
export function readMarks(ctx = {}) {
  const marks = readJson(readFile(ctx), {}) ?? {};
  return (chat) => marks[chat] ?? marks[SINCE] ?? null;
}

export function markChatRead(ctx, { chat = EVERYONE, upTo = null } = {}) {
  const key = clean(chat) === EVERYONE ? EVERYONE : chatId(chat, ctx.manifest);
  if (!key) throw new ChatError(`There is no chat with "${chat}".`);
  const at = new Date(upTo ?? Date.now());
  if (Number.isNaN(at.getTime())) throw new ChatError("`upTo` must be a time.");
  const marks = readJson(readFile(ctx), {}) ?? {};
  const iso = at.toISOString();
  if (!marks[key] || marks[key] < iso) writeJson(readFile(ctx), { [SINCE]: iso, ...marks, [key]: iso });
  return { chat: key, upTo: marks[key] > iso ? marks[key] : iso };
}
