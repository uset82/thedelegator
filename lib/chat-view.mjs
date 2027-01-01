/**
 * What the page shows, in the words it shows it in.
 *
 * Worked out from the messages, the receipts, the hooks' notes and the team as
 * they are at this moment. Nothing is stored here, and the page adds nothing:
 * it only draws this. Text stays plain text all the way.
 */

import { readPauses } from "./cases.mjs";
import { EVERYONE, chatOf, mentionsIn, readMarks } from "./chat.mjs";
import { isOpen, taskReviewer } from "./assignments.mjs";
import { checksByMessage } from "./evidence.mjs";
import { isConnected } from "./hooks/install.mjs";
import { alsoBlocked, dutiesOf, filesAsked, isBlocked, requestStates, situation, taskState, testsSay, waitsForYou } from "./obligations.mjs";
import { ANSWERS, readPermission } from "./permissions.mjs";
import { readConsent } from "./consent.mjs";
import { buildPrompt, cliCommand } from "./prompts.mjs";
import { VERDICTS, normalizeVerdict } from "./receipts.mjs";
import { proposalWords } from "./takeover.mjs";
import { askFirstWaits } from "./threads.mjs";
import { logoUrl } from "./logos.mjs";
import { loadPlans, plansView, planForecast } from "./plans.mjs";
import { HUMAN, IDES, PROGRAM, activeLead, displayName, humanOf, ideOf, leadershipOf, memberNames, openProposals, readProposal, reviewerFor, supervisionOf, teamFileNotice } from "./team.mjs";
import { askedOf, taskIdOf } from "./threads.mjs";
import { VERSION } from "./version.mjs";
import { listed, sentence, snippet } from "./words.mjs";
import { slotDisplay } from "./zcode-operator.mjs";
import { integrationCheck } from "./board.mjs";
import { cachedReaEngineStatus } from "./rea-engine.mjs";
import { connections } from "./real-tools.mjs";
import { readJson, stateDir } from "./store.mjs";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const clean = (v) => String(v ?? "").trim().toLowerCase();
/** Questions longer than this stay in the conversation, and only their start waits above the message box. */
const SHORT_QUESTION = 240;
const MOST_TASKS_DONE = 40;

// A member's handoff prompt is the same text until the team or the plans change.
// plansView asks for every member on every refresh, and building each one reads
// the plans and the team file twice; keep the text under those inputs' stamps.
const promptKept = new Map();
const PROMPT_KEPT_MS = 60_000;
function promptFor(s, name) {
  const state = stateDir(s.ctx);
  const stamps = ["plans.json", "agents.manifest.json", "team/current.json"]
    .map((rel) => {
      try {
        const st = statSync(join(state, rel));
        return `${st.size}:${st.mtimeMs}`;
      } catch {
        return "-";
      }
    })
    .join("|");
  const key = `${name}\u0000${s.ctx.repoRoot ?? ""}\u0000${s.ctx.storageDir ?? ""}\u0000${stamps}\u0000${JSON.stringify(s.manifest)}`;
  const now = Date.now();
  const kept = promptKept.get(key);
  if (kept && now >= kept.at && now - kept.at < PROMPT_KEPT_MS) return kept.value;
  const value = buildPrompt(name, s.manifest, { repoRoot: s.ctx.repoRoot, storageDir: s.ctx.storageDir });
  promptKept.set(key, { at: now, value });
  if (promptKept.size > 64) promptKept.delete(promptKept.keys().next().value);
  return value;
}

// ── project blueprint (SETTINGUP) and REA engine ─────────────────────────────

/** The five documents a SETTINGUP blueprint is made of. */
const BLUEPRINT_DOCS = ["mainidea.md", "agents.md", "skills.md", "rules.md", "MASTER_TASK_PLAN.md"];

/** A heading line is the document's title, the file name is the fallback. */
function titleOf(content) {
  if (typeof content !== "string") return null;
  const line = content.match(/^\s*#\s+(.+?)\s*$/m);
  return line ? line[1].trim() || null : null;
}

/** Reads `.delegator/blueprint/blueprint.json` plus the five documents.
 *  Never throws: without a blueprint the page shows `exists: false`. */
function blueprintState(ctx = {}) {
  const dir = join(stateDir(ctx), "blueprint");
  const data = readJson(join(dir, "blueprint.json"), null);
  if (!data) return { exists: false };
  const files = [];
  for (const name of BLUEPRINT_DOCS) {
    let content = null;
    try {
      content = readFileSync(join(dir, name), "utf8");
    } catch {} // a document the project hasn't written yet
    files.push({ name, title: titleOf(content) ?? name, content });
  }
  return {
    exists: true,
    projectName: typeof data.projectName === "string" ? data.projectName : null,
    trackBlueprint: Boolean(data.trackBlueprint),
    updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : null,
    files,
  };
}

/** Live REA engine status for the page, read from the engine runtime (never
 *  crashes when REA is not installed). Backed by cachedReaEngineStatus so a
 *  warm catalog and a saved snapshot both count. */
function reaEngineState(ctx = {}) {
  const status = cachedReaEngineStatus(ctx);
  return {
    available: status.available,
    version: typeof status.version === "string" ? status.version : null,
    mode: typeof status.mode === "string" ? status.mode : null,
    catalogCount: Number(status.catalogCount ?? 0) || 0,
    readOnlyCount: Number(status.readOnlyCount ?? 0) || 0,
    gatedCount: Number(status.gatedCount ?? 0) || 0,
  };
}

/** Reads every `.delegator/swarms/*.json` record. Never throws. */
function swarmsState(ctx = {}) {
  const dir = join(stateDir(ctx), "swarms");
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith(".json"))
    .map((n) => ({ stem: n.slice(0, -5), ...readJson(join(dir, n)) }))
    .filter(Boolean);
}

/** The swarm record that covers one member: its own file, or one that names it. */
function memberSwarm(swarms, name) {
  return (
    swarms.find((s) => s.stem === name || s.name === name) ||
    swarms.find((s) => (s.members ?? []).includes(name) || s.owner === name) ||
    null
  );
}

function uniq(list) {
  return [...new Set(list.filter(Boolean))];
}

/** Clean folder prefixes from the lanes an IDE owns: `src/web/**` becomes `src/web`. */
function folderPrefixes(globs) {
  return uniq(
    (globs ?? [])
      .map((g) => {
        const cut = String(g).search(/[*?[]/);
        return cut > 0 ? String(g).slice(0, cut).replace(/\/$/, "") : null;
      })
      .filter(Boolean),
  );
}

/** Assigned folders for one member: swarm record first, then the manifest, then its lanes. */
function assignedFoldersOf(cfg, swarm) {
  if (Array.isArray(swarm?.assignedFolders)) return uniq(swarm.assignedFolders);
  if (Array.isArray(cfg?.assignedFolders)) return uniq(cfg.assignedFolders);
  return folderPrefixes(cfg?.owns);
}

/** Worker role names from the swarm records that cover one member. */
function swarmWorkersOf(swarms, name) {
  const out = [];
  for (const swarm of swarms) {
    if (!(memberSwarm(swarms, name) === swarm)) continue;
    for (const worker of swarm.workers ?? []) {
      const role = typeof worker === "string" ? worker : worker.role ?? worker.name;
      if (role) out.push(role);
    }
  }
  return uniq(out);
}

/** How one member reaches the REA engine: directly, through the engine gateway, or not at all.
 *  `rea` comes from `connections(manifest, { repoRoot })[name]?.rea`: the member's IDE
 *  has REA in its own MCP settings, or it reaches REA through the engine gateway. */
function reaModeOf(reaEngine, rea) {
  if (!reaEngine.available) return "Not installed";
  return rea ? "Direct + engine" : "Engine gateway";
}

/** The program's lines speak about "the user", because IDEs read them too. Here that is you. */
export const forYou = (text) =>
  String(text ?? "")
    .replace(/\b(t)he user's\b/gi, (_, t) => (t === "T" ? "Your" : "your"))
    .replace(/\b(t)he user (review|answer|decide|say|want|keep)s\b/gi, (_, t, verb) => `${t === "T" ? "You" : "you"} ${verb}`)
    .replace(/\b(t)he user\b/gi, (_, t) => (t === "T" ? "You" : "you"));

// ── names ────────────────────────────────────────────────────────────────────

export const isProgram = (name) => name === PROGRAM || !name || name === "system" || name === "orchestrator";

function whoIs(s, name) {
  if (name === HUMAN) {
    const human = humanOf(s.manifest);
    return { show: human.show, name: human.name, role: human.role, ide: HUMAN, logo: s.ctx ? logoUrl(s.ctx, HUMAN) : null, logoSource: human.logoSource, isHuman: true };
  }
  if (isProgram(name)) return { show: "TheDelegator", ide: null };
  // Another program can work in a place of the team, which keeps its name.
  const slot = s.ctx ? slotDisplay(s.ctx.repoRoot, name) : {};
  const cfg = s.manifest.agents?.[name] ?? {};
  const ide = slot.executor ?? ideOf(name, cfg);
  const logo = s.ctx ? logoUrl(s.ctx, name) : null;
  const custom = typeof cfg.label === "string" && cfg.label.trim() && ide && cfg.label.trim().toLowerCase() !== IDES[ide].label.toLowerCase();
  return { show: slot.displayName ?? displayName(name, s.manifest), ide: custom && !logo ? null : ide, logo };
}

const PRESENCE = { listening: "Listening", idle: "Finished its turn", closed: "Closed" };

/** What an IDE is doing, in a few words. */
function presenceSay(s, name, connected) {
  const p = s.presence(name);
  if (p.state === "working") return p.doing?.text ?? "Working";
  return PRESENCE[p.state] ?? (connected ? "Connected, not opened yet" : "Not connected yet");
}

// ── the line under a request ─────────────────────────────────────────────────

/** One request, one IDE: said in a sentence. */
function stateSentence(show, st) {
  if (st.replyId) return `${show} answered`;
  if (/^No answer needed/.test(st.text)) return st.text;
  if (st.text === "Not seen yet") return `Waiting for ${show} to see it`;
  if (/^Has seen it/.test(st.text)) return `${show} has seen it${st.text.slice("Has seen it".length)}`;
  if (/^Has an answer/.test(st.text)) return `${show} has an answer${st.text.slice("Has an answer".length)}`;
  if (/^Blocked, /.test(st.text)) return `${show} is blocked and ${st.text.slice("Blocked, ".length)}`;
  if (st.state === "stopped") return `${show} is stopped`;
  return `${show}: ${st.text}`;
}

function stateView(s, st) {
  const { show } = whoIs(s, st.who);
  const detail = forYou(st.detail ?? "");
  // Why nothing happens yet, and what makes it go on, is there to read. The rest shows when you point at it.
  const why = st.state === "waiting" || st.state === "stopped" || st.stuck ? detail : "";
  return { who: st.who, show, state: st.state, text: st.text, detail, why, say: stateSentence(show, st), at: st.at ?? null, taskId: st.taskId ?? null, open: Boolean(st.open) };
}

// ── the program's own lines ──────────────────────────────────────────────────

/** Icon and meaning of a line. The words are always there too: colour is never the only sign. */
const NOTES = {
  blocked: ["ban", "stopped"],
  "would-block": ["ban", "plain"],
  correction: ["alert-circle", "needs-you"],
  escalation: ["ban", "stopped"],
  warning: ["alert-circle", "needs-you"],
  release: ["circle-check", "done"],
  allow: ["circle-check", "done"],
  lead: ["users", "plain"],
  paused: ["alert-circle", "needs-you"],
  resumed: ["circle-check", "done"],
  team: ["users", "plain"],
  "team-proposal": ["users", "plain"],
  takeover: ["users", "plain"],
  moved: ["clock", "plain"],
  unseen: ["clock", "plain"],
};
const noteOf = (kind) => {
  const [icon, tone] = NOTES[kind] ?? ["info-circle", "plain"];
  return { icon, tone };
};

// ── one message ──────────────────────────────────────────────────────────────

/** "REA inspect_web_page" is a name for programs. A command stays as it is. */
const toolSay = (tool) => {
  const [, set, name] = /^(\S+) (\w*_\w+)$/.exec(tool) ?? [];
  if (name) return `${set}, ${name.replace(/_/g, " ")}`;
  return /^\w+$/.test(tool) ? tool.replace(/_/g, " ") : String(tool);
};

/** "Checked 2 pages", with the tools as a chip and the details behind it. */
function checkedView(checked, record) {
  if (!checked && !record) return null;
  const { tool = "", source = "", result = "" } = checked ?? record;
  const uses = record?.uses ?? [];
  const tools = [...new Set([...uses.map((u) => u.tool.split(" ")[0]), ...(uses.length ? [] : [tool])])].filter(Boolean);
  const looked = [...new Set(uses.map((u) => u.source).filter(Boolean))];
  const say = looked.length > 1 ? `Checked ${looked.length} sources` : looked[0] || source ? `Checked ${snippet(looked[0] || source, 60)}` : "Checked";
  const lines = [
    ...uses.map((u) => ({ name: toolSay(u.tool), text: u.source })),
    ...(source && !looked.includes(source) ? [{ name: tool ? toolSay(tool) : "Source", text: source }] : []),
    ...(result ? [{ name: "Result", text: result }] : []),
  ];
  return { say, tools, lines };
}

const LABELS = /^\S+ @ \S+: (?:review accepted \(not integrated yet\)|changes requested)\s*/;

/**
 * Tracked work carries its commit, tests and verdict in its text too, for the
 * terminal. Here they have places of their own, so only what was said is left.
 */
function saidIn(m, taskId) {
  const text = String(m.content ?? "");
  if (!m.metadata?.assignmentId && !m.metadata?.receipts) return text;
  if (m.type === "review_decision") return text.replace(LABELS, "").replace(/^Approved\.$/, "");
  const body = m.type === "review_request" ? text.replace(/\n+Tested commit: [^\n]*\nTest: [^\n]*\nNot tested: [\s\S]*$/, "") : text;
  const bare = taskId && body.toUpperCase().startsWith(`${taskId} — `) ? body.slice(taskId.length + 3) : body;
  return bare.trim() === `${taskId} delivered for review` ? "" : bare.trim();
}

/** What was delivered: the task, its commit, its tests, and what the reviewer said. */
function deliveryView(s, a, d) {
  const last = d.decisions.at(-1) ?? null;
  const newest = a.latestDelivery?.deliveryId === d.deliveryId;
  const review = newest ? s.duties.find((x) => x.deliveryId === d.deliveryId) : null;
  const verdict = last && { accepted: normalizeVerdict(last.verdict) === VERDICTS.ACCEPTED, by: whoIs(s, clean(last.by)).show };
  const state = verdict
    ? { state: verdict.accepted ? "done" : "needs-you", text: `${verdict.by} ${verdict.accepted ? "accepted it" : "asked for changes"}` }
    : review?.who === HUMAN
      ? { state: "needs-you", text: "Waits for your review" }
      : review
        ? { state: "waiting", text: `Waits for ${whoIs(s, review.who).show}'s review` }
        : { state: "waiting", text: newest ? "Delivered" : "Replaced by a newer delivery" };
  return { id: d.deliveryId, taskId: a.taskId, title: a.title, commit: d.sha?.slice(0, 7) ?? null, branch: d.branch ?? null, tests: d.tests?.result ? { ok: d.tests.result === "passed", say: sentence(testsSay(d.tests)), command: d.tests.command } : null, untested: d.tests?.untested ?? null, yours: review?.who === HUMAN, tier1: tier1Of(s.messages.find((x) => x.id === d.deliveryId)), ...state, /** Delivered and not yet decided: a WIP preview, never shown as approved. */ preview: Boolean(!d.decision && a.state === "delivered") };
}

const SAFE_PREVIEW = /^\/api\/chat\/preview\?/;
const RASTER = /\.(?:png|jpe?g|webp|gif)$/i;
const MAX_PREVIEW = 5 * 1024 * 1024;

/** Built attachments come from the hub; the page never invents a preview for SVG, HTML or big files. */
function safeAttachments(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((a) => a && typeof a === "object" && typeof a.path === "string")
    .map((a) => {
      const ok = typeof a.previewUrl === "string" && SAFE_PREVIEW.test(a.previewUrl) && RASTER.test(a.path) && Number(a.size) <= MAX_PREVIEW;
      return { ...a, previewUrl: ok ? a.previewUrl : null };
    });
}

function itemOf(s, m, { checks, requests, deliveries }) {
  const by = clean(m.sender);
  const meta = m.metadata ?? {};
  const base = { id: m.id, at: m.timestamp, by, taskId: taskIdOf(m) };
  if (isProgram(by)) return { ...base, kind: "note", text: forYou(m.content), note: noteOf(meta.kind) };

  const given = m.type === "task_assign" && Boolean(meta.receipts);
  const request = requests.get(m.id) ?? (given ? { msg: m, asked: [], answers: {} } : null);
  const states = request ? requestStates(s, request) : [];
  const done = deliveries.get(m.id);
  const verdict = m.type === "review_decision" ? normalizeVerdict(meta.verdict) : null;
  const named = mentionsIn(m.content, s.manifest).names;
  // Said only when the text doesn't, and not when it speaks to you: most does.
  const roomLine = by === HUMAN && meta.toLead === true && clean(m.receiver) === "all" && !meta.replyTo;
  const to = (askedOf(m).length ? askedOf(m) : [clean(m.receiver)]).filter((n) => n && n !== HUMAN && !["all", "*"].includes(n) && !named.includes(n) && !roomLine);
  // A question with answers to pick from and what you picked are one thing.
  const answered = by !== HUMAN && meta.options?.length && request?.answers[HUMAN] ? snippet(request.answers[HUMAN].content, 80) : null;
  return {
    ...base,
    kind: by === HUMAN ? "you" : "ide",
    text: saidIn(m, base.taskId),
    to: to.map((n) => whoIs(s, n).show),
    label: given ? `Task ${base.taskId}` : meta.kind === "correction" ? "Correction" : meta.kind === "permission" ? "Asks first" : null,
    replyTo: meta.replyTo ?? null,
    states: states.filter((st) => !(answered && st.who === HUMAN)).map((st) => stateView(s, st)),
    checked: checkedView(meta.checked, checks.get(m.id)),
    files: meta.files ?? [],
    attachments: safeAttachments(meta.attachments),
    delivery: done ? deliveryView(s, done.a, done.d) : null,
    verdict: verdict ? { accepted: verdict === VERDICTS.ACCEPTED, say: `${verdict === VERDICTS.ACCEPTED ? "Accepted" : "Asked for changes in"} ${base.taskId ?? "the work"}` } : null,
    answered,
    /** Shown when you want results only: what you wrote, and what came of it. */
    result: by === HUMAN || Boolean(done || verdict || meta.replyTo) || states.length > 0,
    folded: states.map((st) => st.assignmentId).filter((id) => id && id !== m.id),
  };
}

// ── what waits for you ───────────────────────────────────────────────────────

const REVIEW = [{ label: "Approve", act: "approve" }, { label: "Ask for changes", act: "changes" }];
const TIER1_REVIEW = [
  { label: "Ship as-is", act: "approve" },
  { label: "Ask for a code review", act: "code-review" },
  { label: "Ask for changes", act: "changes" },
];
/** Tier 1 proof on the delivery message: Tier 0 green, no LLM review asked. */
const tier1Of = (msg) => {
  const meta = msg?.metadata ?? {};
  return meta.reviewTier === "tier1" && meta.tier0?.passed === true && !meta.humanRequestedReview;
};
const FILES = [{ label: "Allow it for an hour", act: "open" }, { label: "No", act: "answer" }];
const CHANGED = [{ label: "It may stay", act: "open" }, { label: "No, take it back", act: "answer" }];

/** The question itself, when there is a lot of text around it. */
function coreOf(text) {
  const plain = String(text).replace(/```[\s\S]*?(?:```|$)/g, " ");
  const asks = plain.match(/[^.!?\n]*\?/g)?.map((x) => x.trim()).filter((x) => x.length > 8);
  return snippet(asks?.at(-1) ?? plain, SHORT_QUESTION);
}

const proposalView = (s, p) => Object.fromEntries(Object.entries(proposalWords(p, s.manifest)).map(([key, words]) => [key, forYou(words)]));

/** The approval card hangs on the IDE's plan message, not on the original request. */
export function askFirstCardOf(s, team, d) {
  const m = s.messages.find((x) => x.id === d.messageId);
  const from = d.from;
  const { show, ide, logo } = whoIs(s, from);
  const member = team?.members?.find((x) => x.name === from);
  const hooked = Boolean(member?.connected && !team?.paused && !member?.paused);
  return {
    id: d.messageId,
    askFirstId: d.askFirstId ?? null,
    taskId: d.taskId ?? null,
    kind: "ask-first",
    chat: d.chat,
    from,
    who: show,
    show,
    ide,
    logo: logo ?? null,
    at: d.askedAt,
    title: `${show} waits for your go-ahead`,
    text: m?.content ?? "",
    more: hooked
      ? "It can't edit or commit anything before your yes."
      : "It was told to wait, but it can't be stopped from editing here. Its work can't be handed in before your yes.",
    options: [
      { label: "Yes, go ahead", act: "approve-ask-first" },
      { label: "Stop here", act: d.taskId ? "withdraw-ask-first" : "cancel-ask-first" },
    ],
    hint: null,
    long: false,
  };
}

/** Everything that is your call right now, oldest first. */
function asksOf(s, team) {
  const out = dutiesOf(s, HUMAN).map((d) => {
    if (d.kind === "ask-first") return askFirstCardOf(s, team, d);
    const m = s.messages.find((x) => x.id === d.messageId);
    const from = isProgram(d.from) ? PROGRAM : d.from;
    const { show, ide, logo } = whoIs(s, from);
    const base = { id: d.messageId, chat: d.chat, from, show, ide, logo: logo ?? null, at: d.askedAt, taskId: d.taskId ?? null, long: false };
    if (d.kind === "review") {
      const tier1 = tier1Of(s.messages.find((x) => x.id === d.deliveryId));
      return {
        ...base,
        kind: "review",
        tier: tier1 ? "tier1" : "tier2",
        title: tier1 ? `${show} is tested and working` : `${show} delivered ${d.taskId ?? "its work"}`,
        text: tier1 ? "Tier 0 passed on the delivered SHA. Ship as-is, ask for a code review, or ask for changes." : "Is it good, or should something change?",
        commit: d.sha ? String(d.sha).slice(0, 7) : null,
        more: tier1 && d.sha ? `Commit ${String(d.sha).slice(0, 7)}` : null,
        options: tier1 ? TIER1_REVIEW : REVIEW,
        hint: null,
      };
    }
    const meta = m?.metadata ?? {};
    let text = isProgram(d.from) ? forYou(m?.content) : (m?.content ?? "");
    if (meta.proposal) {
      const p = readProposal(s.ctx, meta.proposal);
      const words = proposalView(s, p);
      return { ...base, taskId: p.takeover?.taskId ?? null, kind: "proposal", title: words.title, text: words.text, proposal: p.id, options: [{ label: words.yes, act: "accept" }, { label: words.no, act: "decline" }], hint: null };
    }
    if (meta.case) {
      const c = s.cases.find((x) => x.id === meta.case);
      const circle = c?.kind === "circle";
      const goOn = { label: c?.kind === "files" ? "Its change may stay" : "Let it go on", act: "go-on" };
      return { ...base, kind: "case", case: meta.case, about: c?.members ?? [c?.agent].filter(Boolean), title: "This is your call", text, options: circle ? [] : [goOn, { label: c?.held ? "Keep it stopped" : "Leave it", act: "keep" }], hint: circle ? "Write who does what" : `Tell ${whoIs(s, c?.agent).show} what to do` };
    }
    if (meta.blocked) text = text.replace(/^\S+ is blocked\.\s+/, "");
    const stuck = alsoBlocked(s, m);
    if (stuck) base.more = `${stuck.taskId} is blocked: ${snippet(stuck.reasonDetail, 280)}`;
    const long = text.length > SHORT_QUESTION || /\n\s*\n/.test(text.trim());
    const card = meta.permission ? readPermission(s.ctx, meta.permission) : null;
    const options = (meta.options ?? []).map((label) => ({ label, act: "answer" }));
    const wants = filesAsked(s, m);
    if (wants) return { ...base, kind: "files", title: `${show} ${wants.changed ? "changed" : "asks for"} ${listed(wants.files, 2)}`, text: long ? coreOf(text) : text, long, options: wants.changed ? CHANGED : FILES, hint: "Or tell it what to do instead" };
    if (card) {
      const reaAsk = /^May I use REA for this:/i.test(text.trim()) && !/skywake/i.test([card.family, card.tool, card.key].filter(Boolean).join(" "));
      if (reaAsk) return { ...base, kind: "permission", title: `${show} asks first`, text: `May it use REA for this: ${card.title}?`, more: text.split("\n\n").slice(1).join("\n\n"), options, hint: "Or tell it what to do instead" };
      // A SkyWake risky step (or another ask whose message already says what it wants): keep its own words.
      const [first, ...rest] = text.trim().split(/\n{2,}/);
      const cardOptions = options.length ? options : [ANSWERS.once, ANSWERS.task, ANSWERS.no].map((label) => ({ label, act: "answer" }));
      return { ...base, kind: "permission", title: `${show} asks first`, text: first, more: rest.join("\n\n"), options: cardOptions, hint: "Or tell it what to do instead" };
    }
    return { ...base, kind: "question", title: meta.blocked ? `${show} is blocked in ${d.taskId}` : `${show} asks you`, text: long ? coreOf(text) : text, long, options, hint: options.length ? "Type another answer, or @ to pick someone else" : "Type your answer, or @ to pick someone else" };
  });
  const seen = new Set(out.map((a) => a.id));
  for (const w of askFirstWaits(s.messages, { ...s.team, work: s.work })) {
    if (!w.waitingOnUser || !w.plan || seen.has(w.plan.id)) continue;
    seen.add(w.plan.id);
    out.push(askFirstCardOf(s, team, {
      kind: "ask-first", messageId: w.plan.id, askFirstId: w.askFirstId, taskId: w.taskId ?? null,
      chat: w.chat, from: w.agent, askedAt: w.plan.timestamp ?? w.msg?.timestamp ?? new Date(s.now).toISOString(),
    }));
  }
  return out;
}

// ── the conversation ─────────────────────────────────────────────────────────

/** A little of what came before a message you go to. */
const BEFORE = 10;

/** Checks are reused for a moment while the evidence folder stays as it was. */
const checksKept = new Map();
const CHECKS_KEPT_MS = 15_000;

/** The checks by message. Reading up to 300 small files is worth keeping like the wake targets. */
function checksFor(s) {
  const dir = join(stateDir(s.ctx), "evidence");
  let stamp;
  try {
    const st = statSync(dir);
    const count = readdirSync(dir).filter((n) => n.endsWith(".json")).length;
    stamp = `${st.mtimeMs}:${st.size}:${count}`;
  } catch {
    checksKept.delete(dir);
    return new Map();
  }
  const now = Date.now();
  const kept = checksKept.get(dir);
  if (kept && kept.stamp === stamp && now >= kept.at && now - kept.at < CHECKS_KEPT_MS) return kept.map;
  const map = checksByMessage(s.ctx, 300);
  checksKept.set(dir, { stamp, at: now, map });
  if (checksKept.size > 16) checksKept.delete(checksKept.keys().next().value);
  return map;
}

function conversation(s, wanted, { limit, from, earlier, around, asks }) {
  const deliveries = new Map(s.work.flatMap((a) => a.deliveries.map((d) => [d.deliveryId, { a, d }])));
  const about = { checks: checksFor(s), requests: new Map(s.requests.map((r) => [r.msg.id, r])), deliveries };
  // A question that waits above the message box isn't written twice. A long one stays, to be read.
  const waiting = new Set(asks.filter((a) => a.kind !== "review" && !a.long).map((a) => a.id));
  const byId = new Map(s.messages.map((m) => [m.id, m]));
  // The answer you picked stands under its question.
  const picked = (m) => clean(m.sender) === HUMAN && byId.get(m.metadata?.replyTo)?.metadata?.options?.includes(m.content.trim());
  const all = s.messages.filter((m) => !m.metadata?.cancels && wanted(m) && !waiting.has(m.id) && !picked(m));
  // The newest ones, and further back when you asked for more or go to an old one.
  const target = all.findIndex((m) => m.id === around);
  const first = from ? all.findIndex((m) => m.timestamp >= from) : -1;
  const start = Math.max(0, Math.min(all.length - limit, ...(first < 0 ? [] : [first - (earlier ? limit : 0)]), ...(target < 0 ? [] : [target - BEFORE])));
  const shown = all.slice(start).map((m) => itemOf(s, m, about));
  // A task that came out of a request stands in its state, not in a message of its own.
  const folded = new Set(shown.flatMap((i) => i.folded ?? []));
  const items = shown.filter((i) => !folded.has(i.id));
  items.forEach((item, n) => {
    delete item.folded;
    const { replyTo } = item;
    if (!replyTo || items[n - 1]?.id === replyTo) return;
    const m = byId.get(replyTo);
    if (m) item.quote = { id: m.id, by: whoIs(s, clean(m.sender)).show, text: snippet(isProgram(clean(m.sender)) ? forYou(m.content) : m.content, 110) };
  });
  return { items, from: all[start]?.timestamp ?? null, more: start > 0 };
}

/** The Second Leader from SL-01's leadershipOf, with the manifest fallback while SL-01 lands. */
export function secondLeadOf(manifest = {}) {
  return leadershipOf(manifest).secondLead ?? manifest?.leadership?.secondLead ?? null;
}

function chatsOf(s, asks) {
  const readUpTo = readMarks(s.ctx);
  const { lead, backup, reviewer } = leadershipOf(s.manifest);
  const secondLead = secondLeadOf(s.manifest);
  const names = [EVERYONE, ...[...s.members].sort((a, b) => Number(b === lead) - Number(a === lead))];
  const byChat = new Map(names.map((n) => [n, { unread: 0, last: null }]));
  for (const m of s.messages) {
    const c = byChat.get(chatOf(m, s.manifest));
    if (!c) continue;
    c.last = m.timestamp;
    const from = clean(m.sender);
    const mark = readUpTo(chatOf(m, s.manifest));
    if (mark && m.timestamp > mark && from !== HUMAN && !isProgram(from)) c.unread++;
  }
  return names.map((id) => {
    const mine = asks.filter((a) => a.chat === id);
    const first = mine[0];
    const person = id === EVERYONE ? null : whoIs(s, id);
    return {
      id,
      show: id === EVERYONE ? "Everyone" : person.show,
      ide: id === EVERYONE ? null : person.ide,
      logo: id === EVERYONE ? null : person.logo,
      role: id === lead ? "Delegator" : id === secondLead ? "Second leader" : id === backup ? "Backup" : id === reviewer ? "Reviewer" : "",
      needs: first ? { say: mine.length > 1 ? `${mine.length} questions for you` : first.title, count: mine.length } : null,
      unread: byChat.get(id).unread,
      last: byChat.get(id).last,
      readUpTo: readUpTo(id),
    };
  });
}

// ── tasks ────────────────────────────────────────────────────────────────────

const GROUP = { "needs-you": "you", done: "done" };

const shortSha = (sha) => (sha ? String(sha).slice(0, 7) : null);

/**
 * "Accepted" means something different to the one who did it and the one who
 * integrates it. `integrated` is one checker shared by the whole view, so a
 * page with many accepted deliveries asks git once instead of once per task.
 */
const integrationKept = new Map();
const INTEGRATION_KEPT_MS = 15_000;
function integrationOf(s, integrated, sha) {
  const ref = s.manifest.integrationBranch || s.manifest.defaultBranch || "main";
  const key = `${s.ctx.repoRoot ?? ""}\u0000${ref}\u0000${String(sha).toLowerCase()}`;
  const now = Date.now();
  const kept = integrationKept.get(key);
  if (kept && now >= kept.at && now - kept.at < INTEGRATION_KEPT_MS) return kept.value;
  const value = integrated(sha);
  integrationKept.set(key, { at: now, value });
  if (integrationKept.size > 512) integrationKept.delete(integrationKept.keys().next().value);
  return value;
}

function acceptedSay(s, a, viewer, integrated = null) {
  if (viewer === a.agent) return "Accepted · you can stop";
  const d = a.latestDelivery;
  const sha = d && d.sha ? String(d.sha) : null;
  const ref = sha ? integrationOf(s, integrated ?? integrationCheck(s.manifest, s.ctx.repoRoot), sha) : null;
  if (ref) return `Verified on ${ref} @ ${shortSha(sha)}`;
  if (d && d.branch) return `Awaiting confirmation on ${d.branch}`;
  return "Accepted · awaiting integration";
}

/** What the page shows about one accepted task, for the given viewer. The page itself is the user's view. */
export function taskStateFor(s, a, { viewer = HUMAN } = {}) {
  const st = taskState(s, a);
  if (a.state === "accepted") st.text = acceptedSay(s, a, viewer);
  return st;
}

/** Who has to act next for this task: its doer, its reviewer, you, or nobody. */
function nextActor(s, a) {
  if (a.state === "accepted" || a.state === "integrated") return null;
  if (a.state === "delivered") {
    const review = s.duties.find((d) => d.deliveryId === a.latestDelivery?.deliveryId);
    return (review && review.who !== HUMAN ? review.who : HUMAN) || a.agent;
  }
  if (isBlocked(a)) {
    const waiting = s.requests
      .filter((r) => clean(r.msg.sender) === a.agent && taskIdOf(r.msg) === a.taskId)
      .flatMap((r) => r.waiting)
      .filter((n) => n !== HUMAN && s.members.includes(n));
    return waiting[0] ?? HUMAN;
  }
  return a.agent;
}

/** The reviewer named for this task, or the one the work would fall to. `memo` is one view's answers. */
function reviewerOf(s, a, memo = null) {
  const msg = s.messages.find((m) => m.id === a.assignmentId);
  const named = msg?.metadata?.reviewer ?? null;
  if (named) return named;
  const key = `${a.agent}\u0000${a.assignedBy ?? ""}`;
  let picked = memo?.get(key);
  if (picked === undefined) {
    picked = reviewerFor({ manifest: s.manifest, ctx: s.ctx, author: a.agent, assignedBy: a.assignedBy, named: taskReviewer(s.messages, a) });
    memo?.set(key, picked);
  }
  return picked === HUMAN ? null : picked;
}

function tasksOf(s, integrated = null) {
  const reviewerMemo = new Map();
  const all = s.work
    .filter((a) => !a.superseded)
    .map((a) => {
      const st = taskState(s, a);
      const d = a.latestDelivery;
      // Delivered isn't done yet: somebody still has to say yes.
      const group = a.state === "delivered" && st.state !== "needs-you" ? "open" : (GROUP[st.state] ?? "open");
      const tests = d?.tests ? { command: d.tests.command, result: d.tests.result, untested: d.tests.untested } : null;
      const caveats = [];
      if (tests?.result === "not_run") caveats.push("Not tested");
      else if (tests?.untested && tests.untested !== "(not stated)") caveats.push(`Not tested: ${tests.untested}`);
      return {
        id: a.taskId,
        assignmentId: a.assignmentId,
        title: snippet(a.title, 120),
        owner: a.agent,
        who: a.agent,
        show: whoIs(s, a.agent).show,
        by: whoIs(s, a.assignedBy).show,
        at: st.at ?? a.assignedAt,
        state: st.state,
        text: a.state === "accepted" ? acceptedSay(s, a, HUMAN, integrated) : st.text,
        detail: forYou(st.detail ?? ""),
        group,
        deliveryId: a.latestDelivery?.deliveryId ?? null,
        branch: d?.branch ?? null,
        commit: d?.sha ? d.sha.slice(0, 7) : null,
        reviewer: reviewerOf(s, a, reviewerMemo),
        nextActor: nextActor(s, a),
        waitingSince: st.at ?? null,
        tests: tests ? { command: tests.command, result: tests.result, untested: tests.untested } : null,
        caveats: caveats.length ? caveats : null,
        untested: tests?.untested ?? null,
        /** Delivered and not yet decided: a WIP preview, never shown as approved. */
        isPreview: Boolean(d && !d.decision && a.state === "delivered"),
      };
    })
    .sort((a, b) => b.at.localeCompare(a.at));
  return [...all.filter((t) => t.group !== "done"), ...all.filter((t) => t.group === "done").slice(0, MOST_TASKS_DONE)];
}

// ── SkyWake 2.0: waking, flights, the switch ─────────────────────────────────

/** How an IDE may be woken: SkyWake writes one line into its chat; code only never touches a window. */
export const WAKE_MODES = Object.freeze(["off", "pure-code", "skywake"]);

/** SkyWake is on by default: it writes one line into the IDE's chat. */
export const DEFAULT_WAKE_MODE = "skywake";

/** Wake tiers the page still names; old receipts read as SkyWake. */
export const WAKE_TIERS = Object.freeze(["pure-code", "skywake", "dry-run"]);

/** How the page names a wake tier. */
export const WAKE_TIER_SAY = Object.freeze({ "pure-code": "Pure code", skywake: "SkyWake", "dry-run": "Dry run" });

/** Plain words for every reason in docs/skywake.md (same wording as lib/wake.mjs). */
export const REASON_SAY = Object.freeze({
  window_closed: "Its window isn't open",
  screen_locked: "The screen is locked",
  not_allowed: "The system won't allow SkyWake to do that",
  user_active: "You are using that window right now",
  changed: "The window changed while it was being woken",
  no_way: "That program can't be driven from outside",
  not_in_front: "The window stayed in the background",
  no_chat_box: "Its chat box wasn't found",
  draft_waiting: "You have a half-written draft in its chat box",
  not_sent: "The wake line stayed in its chat box",
  busy: "It is busy right now",
  asks: "A risky step is waiting for your click",
  denied: "You said no",
  forbidden: "SkyWake never goes there",
  stopped: "You pressed Stop",
  out: "It has reached its limit",
  failed: "Something else went wrong",
});

/** What helps when a wake did not get through, in one sentence. */
export const REASON_HELP = Object.freeze({
  window_closed: "Open its window once, or let SkyWake start it if that is allowed.",
  screen_locked: "Unlock the screen; it will try again on its own.",
  not_allowed: "Check that SkyWake is allowed to control windows on this PC (permissions and the program).",
  user_active: "It will try again when you are not working in that window.",
  changed: "Try again; the window changed while it was being woken.",
  no_way: "This program can't be driven from outside; wake it yourself once.",
  not_in_front: "Keep its window reachable and SkyWake will try again.",
  no_chat_box: "Open its chat box so SkyWake can find it.",
  draft_waiting: "Send or clear the half-written draft in its chat box.",
  not_sent: "Check its chat box; the wake line did not leave the box.",
  busy: "Another wake is using that window; it will try again shortly.",
  asks: "Answer the question card in the chat so it can go on.",
  denied: "You said no; it will not retry that step.",
  forbidden: "SkyWake never goes there; wake it yourself.",
  stopped: "You pressed Stop; it will try again while the task is open.",
  out: null,
  failed: "Check SkyWake on the Team page and try again.",
});

/** Old reason names and spellings, read as the agreement's reason. */
const REASON_ALIAS = Object.freeze({
  window_not_found: "window_closed",
  target_not_found: "window_closed",
  no_window: "window_closed",
  composer_not_found: "no_chat_box",
  no_composer: "no_chat_box",
  missing_privilege: "not_allowed",
  opensky_required: "not_allowed",
  opensky_not_installed: "not_allowed",
  opensky_not_available: "not_allowed",
  unsupported_platform: "not_allowed",
  foreign_process_rejected: "not_allowed",
  user_mouse_active: "user_active",
  user_input_active: "user_active",
  useractive: "user_active",
  deferred: "user_active",
  same_target_failed: "changed",
  enter_not_accepted: "not_sent",
  enter_failed: "not_sent",
  type_failed: "not_sent",
  locked: "screen_locked",
});

/** The agreement's reason for a raw reason from a receipt or the hub. */
export function normalizeReason(reason) {
  const raw = clean(reason);
  if (!raw) return null;
  if (REASON_SAY[raw]) return raw;
  if (REASON_ALIAS[raw]) return REASON_ALIAS[raw];
  return "failed";
}

/** The reason in plain words; a reasonSay from the hub wins when it sends one. */
export function reasonSayOf(reason, given = null) {
  const said = typeof given === "string" ? given.trim() : "";
  if (said) return said;
  const r = normalizeReason(reason);
  return r ? REASON_SAY[r] ?? REASON_SAY.failed : null;
}

/** What helps when a wake did not get through. */
export function reasonHelpOf(reason) {
  const r = normalizeReason(reason);
  return r ? (Object.hasOwn(REASON_HELP, r) ? REASON_HELP[r] : REASON_HELP.failed) : null;
}

const SKYWAKE_SYSTEMS = { win32: "windows", windows: "windows", darwin: "mac", mac: "mac", macos: "mac", linux: "linux" };
const SKYWAKE_SYSTEM_LABELS = { windows: "Windows", mac: "macOS", linux: "Linux" };
const stringsOf = (value) => (Array.isArray(value) ? value.map((v) => String(v ?? "").trim()).filter(Boolean) : []);
/** Text for the page, kept in its own case (clean() is for names and values). */
const trim = (v) => (typeof v === "string" ? v.trim() : "");

function systemOf(platform) {
  const raw = clean(platform);
  return SKYWAKE_SYSTEMS[raw] ?? (raw || null);
}

function systemLabelOf(system, given = "") {
  const said = trim(given);
  if (said) return said;
  return SKYWAKE_SYSTEM_LABELS[clean(system)] ?? (system ? String(system) : "this PC");
}

/** Each missing part from the hub as { id, say, fix } in plain words; junk is skipped. */
function missingOf(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list
    .map((item) => {
      if (typeof item === "string" && item.trim()) return { id: item.trim(), say: item.trim(), fix: null };
      if (!item || typeof item !== "object") return null;
      const say = trim(item.say) || trim(item.text) || trim(item.id);
      if (!say) return null;
      const fix = trim(item.fix) || null;
      return { id: trim(item.id) || say, say, fix };
    })
    .filter(Boolean);
}

/**
 * SkyWake 2.0 on this PC: what skywakeStatus() returns, plus hubIsOld.
 * Missing or old SkyWake 1.0 data reads as an old hub, never as ready.
 */
function skywakeEngineOf(ctx, given = null) {
  const raw = given && typeof given === "object" ? given : {};
  const modern = typeof raw.ready === "boolean" || clean(raw.version) === "2.0";
  const system = systemOf(raw.system ?? raw.platform ?? process.platform);
  const hubIsOld = raw.hubIsOld === true || !modern;
  const missing = hubIsOld ? [] : missingOf(raw.missing);
  const ready = !hubIsOld && raw.ready === true && missing.length === 0;
  return {
    version: "2.0",
    system,
    systemLabel: systemLabelOf(system, raw.systemLabel ?? raw.osLabel),
    pc: trim(raw.pc) || null,
    display: trim(raw.display).toLowerCase() || null,
    ready,
    ways: modern ? stringsOf(raw.ways).map((w) => w.toLowerCase()) : [],
    missing,
    hubIsOld,
  };
}

/** Which wake tier one wake event went through; old receipts read as SkyWake. */
export function wakeTierName(event) {
  if (!event || typeof event !== "object") return null;
  const tier = clean(event.tier ?? event.via ?? event.connector);
  const mode = clean(event.mode);
  const raw = tier || mode;
  if (!raw) return null;
  if (event.dryRun === true || event.dryRunOnly === true || ["dry-run", "dryrun", "dry_run"].includes(tier) || ["dry-run", "dryrun", "dry_run"].includes(mode)) return "dry-run";
  if (clean(event.reason) === "missing_privilege") return "dry-run";
  if (raw === "opensky" || raw.includes("opensky")) return "skywake";
  if (["skywake", "sky-wake", "skywake-win32", "tier-3", "tier3", "win32", "uia"].includes(raw)) return "skywake";
  if (["pure-code", "purecode", "tier-2", "tier2", "ide-wake", "codex-app-server", "codex", "turn-end", "turnend", "hook"].includes(raw) || raw.startsWith("opencode-") || raw.endsWith("-cli") || raw.endsWith("-cjs")) return "pure-code";
  return null;
}

/** The consent record of one member, if the owner granted anything. */
function consentOf(consent, name) {
  const agents = consent?.agents ?? {};
  return agents[clean(name)] ?? agents[name] ?? null;
}

/** A wake mode the owner chose explicitly; null when there is none yet. */
function chosenWakeMode(consent, name) {
  const c = consentOf(consent, name);
  const wakes = consent?.wakes?.[clean(name)] ?? consent?.wakes?.[name];
  const raw = c?.wakeMode ?? c?.wake?.mode ?? consent?.wakeModes?.[clean(name)] ?? consent?.wakeModes?.[name] ?? (typeof wakes === "string" ? wakes : wakes?.mode);
  const mode = typeof raw === "string" ? clean(raw) : "";
  return WAKE_MODES.includes(mode) ? mode : null;
}

/** Legacy auto-start consent (granted before wake modes existed) means pure-code wake. */
function legacyAutoStart(consent, name) {
  const c = consentOf(consent, name);
  return Boolean(c && c.autoStart && !c.pausedAt && !c.revokedAt);
}

/** True when the consent record explicitly turns Auto-Wake off for one member. */
function optedOutOfWake(consent, name) {
  const c = consentOf(consent, name);
  if (!c) return false;
  const mode = clean(c.wakeMode ?? c.wake?.mode);
  return Boolean(c.revokedAt || c.pausedAt || c.autoStart === false || mode === "off");
}

/** The wake mode for one member: an attached status, then explicit consent, then the default-on fallback. */
function wakeModeOf(consent, name, status = null) {
  const statusMode = typeof status?.wakeMode === "string" ? clean(status.wakeMode) : "";
  if (WAKE_MODES.includes(statusMode)) return statusMode;
  // Revoked, paused, autoStart false or an explicit "off" ("Manual only") stays off.
  if (optedOutOfWake(consent, name)) return "off";
  const explicit = chosenWakeMode(consent, name);
  if (explicit) return explicit;
  // An unreadable permission file grants nothing; legacy autoStart consent stays pure-code.
  if (consent?.unreadable) return "off";
  if (legacyAutoStart(consent, name)) return "pure-code";
  return DEFAULT_WAKE_MODE;
}

/** How the page names the way a wake went: old receipts show as SkyWake. */
export function wakeViaName(tier) {
  const t = clean(tier);
  if (!t) return null;
  if (t === "opensky" || t.includes("opensky")) return "SkyWake";
  if (["skywake", "sky-wake", "skywake-win32", "tier-3", "tier3", "win32", "uia"].includes(t)) return "SkyWake";
  if (["pure-code", "purecode", "tier-2", "tier2", "ide-wake"].includes(t)) return "pure-code";
  if (["codex-app-server", "codex"].includes(t)) return "Codex app-server";
  if (["turn-end", "turnend", "hook"].includes(t)) return "turn-end wake";
  if (["always-awake", "tier-1", "tier1", "plugin"].includes(t)) return "always-awake plugin";
  return t;
}

/** An honest one-line summary of a wake event: "sent" never claims "verified awake". */
export function wakeSummary(event) {
  if (!event) return null;
  if (typeof event === "string") return event.trim() || null;
  if (typeof event !== "object") return null;
  const state = clean(event.state ?? event.status);
  const via = wakeViaName(event.tier ?? event.via ?? event.connector);
  const detail = typeof event.detail === "string" ? event.detail.trim() : "";
  if (state === "verified_awake" || state === "verified") return via ? `Verified awake via ${via}` : "Verified awake";
  if (state === "sent" || state === "sending") return via ? `Sent via ${via} (awaiting reply)` : "Wake sent (awaiting reply)";
  if (state === "deferred") return via ? `Wake deferred via ${via}` : "Wake deferred";
  if (state === "failed" || state === "error") return via ? `Wake failed via ${via}${detail ? `: ${detail}` : ""}` : `Wake failed${detail ? `: ${detail}` : ""}`;
  if (typeof event.say === "string" && event.say.trim()) return event.say.trim();
  if (typeof event.summary === "string" && event.summary.trim()) return event.summary.trim();
  return state ? (via ? `Wake ${state} via ${via}` : `Wake ${state}`) : null;
}

/** The wake records kept for one member under `.delegator/supervision/wakes/`. */
function wakeRecordsOf(s, name) {
  const dir = join(stateDir(s.ctx), "supervision", "wakes");
  const data = readJson(join(dir, `${clean(name)}.json`), null);
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.events)) return data.events;
  if (Array.isArray(data.wakes)) return data.wakes;
  if (Array.isArray(data.records)) return data.records;
  if (data.lastWake && typeof data.lastWake === "object") return [data.lastWake];
  if (typeof data.lastWake === "string") return [{ say: data.lastWake }];
  if (data.state || data.tier || data.say) return [data];
  return [];
}

const recordAt = (e) => {
  const ms = Date.parse(e?.at ?? e?.timestamp ?? e?.time ?? "");
  return Number.isFinite(ms) ? ms : 0;
};

/** The newest wake record kept on disk for one member, with the schedule fields from wake-meta. */
function wakeRecordOf(s, name) {
  const meta = readJson(join(stateDir(s.ctx), "supervision", "wake-meta", `${clean(name)}.json`), null);
  const events = wakeRecordsOf(s, name).filter((e) => e && typeof e === "object");
  const newest = events.length ? events.reduce((best, e) => (recordAt(e) >= recordAt(best) ? e : best), events[0]) : null;
  const m = meta && typeof meta === "object" ? meta : null;
  if (!newest && !m) return null;
  return {
    ...(newest ?? {}),
    state: m?.state ?? newest?.state ?? null,
    tier: m?.tier ?? newest?.tier ?? null,
    connector: m?.connector ?? newest?.connector ?? null,
    mode: m?.mode ?? newest?.mode ?? null,
    dryRun: m?.dryRun ?? newest?.dryRun,
    dryRunOnly: m?.dryRunOnly ?? newest?.dryRunOnly,
    reason: m?.reason ?? newest?.reason ?? null,
    reasonSay: m?.reasonSay ?? newest?.reasonSay ?? null,
    way: m?.way ?? newest?.way ?? null,
    pc: m?.pc ?? newest?.pc ?? null,
    system: m?.system ?? newest?.system ?? null,
    pointerFlown: m?.pointerFlown !== undefined ? m.pointerFlown : newest?.pointerFlown,
    at: m?.verifiedAwakeAt ?? m?.sentAt ?? newest?.at ?? m?.at ?? null,
    nextTryAt: m?.nextTryAt ?? newest?.nextTryAt ?? null,
    detail: m?.detail ?? newest?.detail ?? "",
  };
}

/** One wake record as the page shows it: honest state, the reason in plain words, and what helps. */
function wakeViewOf(event) {
  if (!event || typeof event !== "object") return null;
  const rawState = clean(event.state ?? event.status);
  if (!rawState) return null;
  const state = rawState === "verified" ? "verified_awake" : rawState === "sending" ? "sent" : rawState === "error" ? "failed" : rawState;
  const reason = normalizeReason(event.reason);
  const tier = wakeTierName(event);
  const dryRun = event.dryRun === true || event.dryRunOnly === true || tier === "dry-run";
  const at = typeof event.at === "string" ? event.at : typeof event.timestamp === "string" ? event.timestamp : typeof event.time === "string" ? event.time : typeof event.sentAt === "string" ? event.sentAt : null;
  return {
    state,
    reason,
    reasonSay: reasonSayOf(reason, event.reasonSay),
    help: reasonHelpOf(reason),
    way: clean(event.way) || null,
    tier,
    tierSay: tier ? WAKE_TIER_SAY[tier] ?? null : null,
    pc: trim(event.pc) || null,
    system: clean(event.system) || null,
    pointerFlown: event.pointerFlown === true || (event.flew === true && !dryRun),
    at: at && Number.isFinite(Date.parse(at)) ? at : null,
    nextTryAt: typeof event.nextTryAt === "string" && Number.isFinite(Date.parse(event.nextTryAt)) ? event.nextTryAt : null,
    until: typeof event.until === "string" && Number.isFinite(Date.parse(event.until)) ? event.until : null,
    dryRun,
    detail: typeof event.detail === "string" ? event.detail.trim() : "",
  };
}

/** The last wake for one member: attached by the hub first, then the record on disk. */
function lastWakeOf(s, name, status = null) {
  const attached = status?.lastWake ?? status?.lastEvent ?? null;
  if (attached && typeof attached === "object") {
    const wake = wakeViewOf(attached);
    if (wake) return wake;
  }
  if (status && typeof status === "object" && typeof status.state === "string" && (status.tier || status.detail || status.at || status.reason)) {
    const wake = wakeViewOf(status);
    if (wake) return wake;
  }
  return wakeViewOf(wakeRecordOf(s, name));
}

/**
 * One line for each IDE: can it be woken, and is there something the user can do?
 * Returns { state, say, help }; help is set only when the user really has a step.
 * `detail` is a whole plain sentence from the core: show it as it is, never cut it apart.
 */
export function wakeAnswerOf(wake, wakeMode = DEFAULT_WAKE_MODE, presence = null) {
  const say = (state, line, help = null) => ({ state, say: line, help: help || null });
  if (clean(wakeMode) === "off") return say("manual", "Nobody wakes it. You chose that");
  const w = wake && typeof wake === "object" ? wake : null;
  const state = w ? clean(w.state ?? w.status) : "";
  const reason = w ? normalizeReason(w.reason) : null;
  const at = w && typeof w.at === "string" && Number.isFinite(Date.parse(w.at)) ? w.at : null;
  // A sign of life newer than the last try beats that try: no false alarm on the card.
  const stamp = (v) => (typeof v === "number" ? v : typeof v === "string" && Number.isFinite(Date.parse(v)) ? Date.parse(v) : 0);
  const signAt = presence ? stamp(presence.at) : 0;
  const tryAt = stamp(at);
  if (signAt > tryAt) {
    const signState = clean(presence?.state);
    if (signState === "listening") return say("ready", "Listening. It reads its messages by itself");
    if (signState === "working") return say("working", "At work. It gets the message after that");
    return say("ready", "Can be woken");
  }
  const next = w && typeof w.nextTryAt === "string" && Number.isFinite(Date.parse(w.nextTryAt)) ? w.nextTryAt : null;
  const detail = w && typeof w.detail === "string" ? w.detail.trim() : "";
  const hourOf = (iso) => new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
  const dayOf = (iso) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" }).format(new Date(iso));

  if (state === "out" || reason === "out") {
    // "Out until 3 January" only when the window named a day; without one,
    // nextTryAt is just the next look, never the time of the last try.
    const until = w && typeof w.until === "string" && Number.isFinite(Date.parse(w.until)) ? w.until : null;
    if (until) return say("out", `Out until ${dayOf(until)}`);
    return say("out", next ? `Out. SkyWake looks again at ${hourOf(next)}` : "Out. SkyWake looks again.");
  }
  if (state === "manual") return say("manual", "Nobody wakes it. You chose that");
  if (state === "draft" || reason === "draft_waiting") return say("draft", "Your half-written text stands in its chat box", "Send it or clear it.");
  if (state === "asks" || reason === "asks") return say("asks", "Waits for you: it asks something", detail);
  if (state === "hidden" || reason === "no_chat_box" || reason === "not_in_front") {
    return say("hidden", at ? `Not reached since ${hourOf(at)}: its chat isn't open` : "Not reached: its chat isn't open", "Open its chat once.");
  }
  if (state === "closed" || reason === "window_closed") return say("closed", "Closed. SkyWake opens it when work is waiting");
  if (state === "working" || reason === "user_active" || reason === "busy") return say("working", "At work. It gets the message after that");
  if (state === "ready" || !w || !reason) return say("ready", "Can be woken");
  // Another reason from the core: keep its own sentence and only help when there is a step.
  return say("hidden", detail || reasonSayOf(reason) || "Can be woken", reasonHelpOf(reason));
}

/** The tier of the last wake for one member: attached status first, then the record on disk. */
function lastWakeTierOf(s, name, status = null) {
  const attached = wakeTierName({ tier: status?.lastWakeTier });
  if (attached) return attached;
  const attachedWake = status?.lastWake ?? status?.lastEvent;
  if (attachedWake && typeof attachedWake === "object") {
    const tier = wakeTierName(attachedWake);
    if (tier) return tier;
  }
  const fromStatus = wakeTierName(status);
  if (fromStatus) return fromStatus;
  return wakeTierName(wakeRecordOf(s, name));
}

/** One flight in the air now, as the page shows it. */
function flightViewOf(f) {
  if (!f || typeof f !== "object") return null;
  const flight = trim(f.flight ?? f.id);
  if (!flight) return null;
  const agent = trim(f.agent);
  const program = trim(f.program);
  const label = trim(f.label) || [agent, program || trim(f.title)].filter(Boolean).join(" → ");
  return {
    flight,
    agent,
    label,
    colour: trim(f.colour) || trim(f.color),
    program,
    title: trim(f.title),
    why: trim(f.why),
    steps: Number.isFinite(Number(f.steps)) ? Number(f.steps) : 0,
    startedAt: typeof f.startedAt === "string" && Number.isFinite(Date.parse(f.startedAt)) ? f.startedAt : null,
    pc: trim(f.pc) || null,
    system: clean(f.system) || null,
  };
}

/** Flights in the air now: `now` of skywakeFlights(), or a bare list of flights. */
function skywakeFlightsOf(raw) {
  const now = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray(raw.now) ? raw.now : [];
  return now.map(flightViewOf).filter(Boolean);
}

/** The last flight of one member: from `last` of skywakeFlights(), or attached by the hub. */
function lastFlightViewOf(f) {
  if (!f || typeof f !== "object") return null;
  const reason = normalizeReason(f.reason);
  return {
    program: trim(f.program),
    why: trim(f.why),
    ok: f.ok === true,
    reason,
    reasonSay: reasonSayOf(reason, f.reasonSay),
    steps: Number.isFinite(Number(f.steps)) ? Number(f.steps) : 0,
    at: typeof f.at === "string" && Number.isFinite(Date.parse(f.at)) ? f.at : null,
    pc: trim(f.pc) || null,
    system: clean(f.system) || null,
  };
}

/** The IDE's own SkyWake switch: on unless the owner switched it off (separate from the wake mode). */
function skywakeOwnOf(consent, name, status = null) {
  if (typeof status?.skywakeOwn === "boolean") return status.skywakeOwn;
  if (consent?.unreadable) return false;
  const c = consentOf(consent, name);
  const own = consent?.ownSkywake ?? consent?.skywakeOwn ?? null;
  const raw =
    c?.skywakeOwn ??
    c?.ownSkywake ??
    c?.ownSkywakeOn ??
    c?.skywake?.own ??
    (own && typeof own === "object" ? own[clean(name)] ?? own[name] : undefined);
  return !(raw === false || raw === "off" || raw === "false" || raw === 0);
}

// ── the team ─────────────────────────────────────────────────────────────────

function teamView(s, { swarms = [], reaEngine = reaEngineState(s.ctx), connections = {}, wakeStatus = {}, skywakeEngine = null, skywakeFlights = null } = {}) {
  const { lead, backup, reviewer, chosen } = leadershipOf(s.manifest);
  const secondLead = secondLeadOf(s.manifest);
  const seat = activeLead(s.manifest, s.ctx);
  const pauses = readPauses(s.ctx);
  const consent = readConsent(s.ctx);
  const flights = skywakeFlightsOf(skywakeFlights);
  const lastFlights = skywakeFlights && typeof skywakeFlights === "object" && !Array.isArray(skywakeFlights) && skywakeFlights.last && typeof skywakeFlights.last === "object" ? skywakeFlights.last : {};
  const busy = new Set(s.work.filter((a) => !a.superseded && isOpen(a)).map((a) => a.agent));
  const show = (n) => (n ? whoIs(s, n).show : null);
  const notice = teamFileNotice(s.manifest);
  // Questions a member sent out that still wait for an answer: who it asked, and how long.
  const outgoing = {};
  for (const r of s.requests) {
    const from = clean(r.msg.sender);
    if (from === HUMAN || !r.waiting.length) continue;
    (outgoing[from] ??= []).push({ recipient: r.waiting.map((n) => whoIs(s, n).show), taskId: taskIdOf(r.msg), at: r.msg.timestamp, age: s.now - Date.parse(r.msg.timestamp) });
  }
  return {
    human: { ...humanOf(s.manifest), logo: logoUrl(s.ctx, HUMAN) },
    lead,
    secondLead,
    backup,
    reviewer,
    chosen,
    reaEngine,
    // Somebody leads, but nobody decided that: say so, so you can.
    older: lead && !chosen ? `${show(lead)} leads because of older settings. You haven't chosen yet: keep it, or pick somebody else below.` : null,
    leads: seat.name,
    seat: !lead ? null : seat.standIn ? `${show(seat.name)} leads for now: ${show(lead)} ${seat.reason === "model" ? `runs ${seat.model.running} instead of ${seat.model.wanted}` : "is silent"}.` : seat.reason ? `${show(lead)} ${seat.reason === "model" ? `runs ${seat.model.running} instead of ${seat.model.wanted}` : "is silent"} and there is no backup, so you decide for now.` : null,
    control: supervisionOf(s.manifest),
    paused: Boolean(pauses.all),
    members: memberNames(s.manifest).map((name) => {
      const cfg = s.manifest.agents[name];
      const connected = isConnected({ repoRoot: s.ctx.repoRoot, manifest: s.manifest, name });
      const p = s.presence(name);
      const hold = s.cases.find((c) => c.agent === name && c.held);
      const status = wakeStatus?.[name] ?? wakeStatus?.[clean(name)] ?? null;
      const wakeMode = wakeModeOf(consent, name, status);
      const skywakeOwn = skywakeOwnOf(consent, name, status);
      const lastWake = lastWakeOf(s, name, status);
      const lastWakeTier = lastWakeTierOf(s, name, status) ?? lastWake?.tier ?? null;
      const lastFlight = lastFlightViewOf(status?.lastFlight ?? lastFlights?.[name] ?? lastFlights?.[clean(name)] ?? null);
      return {
        name,
        ...whoIs(s, name),
        hookIde: ideOf(name, cfg) ?? "",
        logoSource: cfg.logoSource ?? "",
        role: name === lead ? "Delegator" : name === secondLead ? "Second leader" : name === backup ? "Backup" : name === reviewer ? "Reviewer" : "",
        availability: busy.has(name) ? "Busy" : "Available",
        available: !busy.has(name),
        busy: busy.has(name),
        job: cfg.title ?? "",
        files: cfg.owns ?? [],
        folder: cfg.worktree ?? "",
        assignedFolders: assignedFoldersOf(cfg, memberSwarm(swarms, name)),
        swarmWorkers: swarmWorkersOf(swarms, name),
        reaMode: reaModeOf(reaEngine, connections[name]?.rea),
        model: cfg.model ?? "",
        running: p.model,
        connected,
        state: p.state,
        say: hold ? `Stopped: ${hold.short}` : presenceSay(s, name, connected),
        held: hold?.id ?? null,
        paused: Boolean(pauses.agents?.[name]),
        /** How this member is woken: "skywake", "pure-code" or "off". */
        wakeMode,
        /** True when this IDE may work in other programs on its own; false keeps it inside its own window. */
        skywakeOwn,
        /** The last wake with its state, reason in plain words, and what helps; null when none was recorded. */
        lastWake,
        /** The tier of its last wake: "pure-code", "skywake", "dry-run" or null (old receipts read as SkyWake). */
        lastWakeTier,
        /** One line on wakeability: { state, say, help } from the last wake and the wake mode. */
        wakeAnswer: wakeAnswerOf(lastWake, wakeMode, p),
        /** Its last flight: { program, why, ok, reason, reasonSay, steps, at, pc, system } or null. */
        lastFlight,
        /** Open questions this member sent out: who it asked, the task, and how long it has waited. */
        outgoingQuestions: outgoing[name] ?? [],
      };
    }),
    shared: { owner: s.manifest.shared?.owner || null, files: s.manifest.shared?.paths ?? [] },
    /** SkyWake 2.0 on this PC: ready or what is missing, the PC's name, and whether the hub runs older code. */
    skywakeEngine: skywakeEngineOf(s.ctx, skywakeEngine),
    /** Flights in the air now: one line per IDE that is working in another program. */
    skywakeFlights: flights,
    notice: notice && {
      lead: show(notice.says.lead) ?? "nobody",
      changes: listed(
        [
          notice.says.lead !== notice.approved.lead && `${show(notice.says.lead) ?? "nobody"} as the delegator`,
          notice.says.backup !== notice.approved.backup && `${show(notice.says.backup) ?? "nobody"} as the backup`,
          notice.says.reviewer !== notice.approved.reviewer && `${show(notice.says.reviewer) ?? "nobody"} as the reviewer`,
          notice.says.control.mode !== notice.approved.control.mode && `control on "${notice.says.control.mode}"`,
        ].filter(Boolean),
      ) || "other waiting times",
    },
    proposals: openProposals(s.ctx).filter((p) => waitsForYou(s, p)).map((p) => ({ id: p.id, ...proposalView(s, p) })),
  };
}

// ── parallel tracks ──────────────────────────────────────────────────────────

/** Active tracks for Tasks and Home: the main track, plus each Second Leader track. */
function tracksView(s, plans, forecast, secondLead) {
  const { lead } = leadershipOf(s.manifest);
  const given = Array.isArray(plans.tracks) ? plans.tracks : [];
  const primary = given.find((t) => t?.id === "main" || t?.track === "main") ?? {
    id: "main",
    track: "main",
    main: plans.main,
    members: plans.members,
    forecast,
    planForecast: forecast,
    done: Number(plans.main?.done ?? 0),
    total: Number(plans.main?.total ?? 0),
    percent: Number(plans.main?.total ?? 0) > 0 ? Math.round((Number(plans.main.done) / Number(plans.main.total)) * 100) : 0,
    complete: Number(plans.main?.total ?? 0) > 0 && Number(plans.main?.done ?? 0) === Number(plans.main.total),
  };
  const rows = [
    {
      ...primary,
      leader: lead ?? null,
      leaderShow: lead ? whoIs(s, lead).show : null,
      active: Boolean(lead) && (Number(primary.main?.total ?? 0) > 0 || (primary.members ?? []).some((m) => Number(m.total ?? 0) > 0)),
    },
  ];
  if (secondLead) {
    const second = given.find((t) => t?.id === "second" || t?.track === "second") ?? null;
    const secondForecast = second?.forecast ?? null;
    const secondMain = second?.main ?? null;
    const total = Number(secondMain?.total ?? second?.total ?? 0);
    const done = Number(secondMain?.done ?? second?.done ?? 0);
    rows.push({
      id: "second",
      track: "second",
      main: secondMain,
      members: second?.members ?? [],
      forecast: secondForecast,
      planForecast: secondForecast,
      done,
      total,
      percent: Number(second?.percent ?? (total > 0 ? Math.round((done / total) * 100) : 0)),
      complete: Boolean(second?.complete ?? (total > 0 && done === total)),
      leader: secondLead,
      leaderShow: whoIs(s, secondLead).show,
      active: Boolean(secondForecast && (Number(secondForecast.mercuryTotal ?? 0) > 0 || (second?.members ?? []).some((m) => Number(m.total ?? 0) > 0))),
    });
  }
  for (const track of given) {
    if (rows.some((r) => r.id === track?.id || r.track === track?.track)) continue;
    rows.push({
      ...track,
      leader: track?.leader ?? null,
      leaderShow: track?.leader ? whoIs(s, track.leader).show : null,
      active: Boolean(track?.forecast && Number(track.forecast.mercuryTotal ?? 0) > 0),
    });
  }
  return rows;
}

// ── who is working in this wave ──────────────────────────────────────────────

/** Assignments and plans written in the same handoff batch count as one wave. */
const WAVE_GRACE_MS = 5 * 60_000;

function waveStartMs(mainWrittenAt) {
  const ms = Date.parse(mainWrittenAt ?? "");
  return Number.isFinite(ms) ? ms - WAVE_GRACE_MS : null;
}

function inWave(at, startMs) {
  if (startMs === null) return true;
  const ms = Date.parse(at ?? "");
  return Number.isFinite(ms) && ms >= startMs;
}

/** Wave-scoped working and standby IDEs. A read-only reviewer that decided in
 *  this wave counts as working, and so does one with an active review duty; a
 *  transferred or cancelled wave assignment puts a member on standby. */
function waveAgents(s, mainWrittenAt, personalPlans = {}) {
  const start = waveStartMs(mainWrittenAt);
  const active = new Set();
  const inactive = new Set();
  for (const name of s.members) {
    const waveWork = s.work.filter((a) => a.agent === name && inWave(a.assignedAt, start));
    const dead = (a) => Boolean(a.superseded) || ["cancelled", "transferred"].includes(a.state);
    const liveWork = waveWork.some((a) => !dead(a));
    const reviewDuty = s.duties.some((d) => d.who === name && d.kind === "review");
    const decided = s.messages.some((m) => m.type === "review_decision" && clean(m.sender) === name && inWave(m.timestamp, start));
    const working = s.presence(name).state === "working";
    if (liveWork || reviewDuty || decided || working) active.add(name);
    else if (waveWork.length && waveWork.every(dead)) inactive.add(name);
    else {
      const writtenMs = Date.parse(personalPlans?.[name]?.writtenAt ?? "");
      if (start !== null && Number.isFinite(writtenMs) && writtenMs < start) inactive.add(name);
    }
  }
  return { activeAgents: [...active], inactiveAgents: [...inactive] };
}

/** Mark personal plan rows as working or standby from the forecast row. */
function annotateWorking(members = [], forecast = null) {
  const perIde = Array.isArray(forecast?.perIde) ? forecast.perIde : [];
  for (const m of members) {
    const key = String(m.who ?? m.id ?? "").trim().toLowerCase();
    const row = key ? perIde.find((p) => String(p?.who ?? p?.id ?? "").trim().toLowerCase() === key) : null;
    m.working = Boolean(!row?.standby && Number(m.total ?? 0) > 0);
    m.standby = Boolean(row?.standby || Number(m.total ?? 0) === 0);
  }
}

// ── all of it ────────────────────────────────────────────────────────────────

/**
 * @param {object} ctx  { repoRoot, storageDir, manifest, bus }
 * @param {object} [p]  { chat, task, limit, from, earlier, around, now }
 *   `from`: go back at least to this time, and with `earlier` one step more. `around`: to this message
 */
/** Read-only connected capabilities in Part 1; never an empty panel entry. */
export function pluginsOf(team, conns = {}, reaEngine = null) {
  const out = [];
  for (const m of team.members ?? []) {
    const c = conns[m.name] ?? {};
    const caps = [];
    if (m.connected || c.delegator) caps.push("Hooks/MCP");
    if (c.rea || Boolean(reaEngine?.available || reaEngine?.ready)) caps.push("REA");
    if (c.wakeCapabilities?.tier3?.available || c.wakeCapabilities?.tier3?.skywake || Boolean(team?.skywakeEngine?.ready && m.wakeMode === "skywake")) caps.push("SkyWake");
    if (caps.length) out.push({ name: m.name, show: m.show ?? m.name, caps: [...new Set(caps)] });
  }
  return out;
}

export function chatView(
  ctx,
  {
    chat = EVERYONE,
    task = null,
    limit = 60,
    from = null,
    earlier = false,
    around = null,
    now = Date.now(),
    // Optional context the hub already has; without it the page reads
    // `.delegator/blueprint/blueprint.json` and `.delegator/swarms/*.json`
    // itself, and never crashes when they are absent.
    blueprint: blueprintGiven = null,
    reaEngine: reaEngineGiven = null,
    swarms: swarmsGiven = null,
    usage = null,
    // Wake status per member attached by the hub (page.mjs): { [name]: { wakeMode, skywakeOwn, lastWake, lastWakeTier, lastFlight } }.
    wakeStatus = null,
    // Connections already worked out by the hub for this request: connections(manifest, { repoRoot }).
    // Without it the view asks connections() itself.
    connections: connectionsGiven = null,
    // SkyWake 2.0 status from the hub (page.mjs): { version, system, systemLabel, pc, display, ready, ways, missing, hubIsOld }.
    skywakeEngine = null,
    // Flights from skywakeFlights() (page.mjs): { now: [...], last: { [agent]: {...} } }, or a bare list of flights.
    skywakeFlights = null,
    // A status bag from the hub, either { skywakeEngine } or the engine status itself.
    status = null,
  } = {},
) {
  const s = situation({ ...ctx, now });
  const blueprint = blueprintGiven ?? blueprintState(ctx);
  const swarms = swarmsGiven ?? swarmsState(ctx);
  const reaEngine = reaEngineGiven ?? reaEngineState(ctx);
  const conns = connectionsGiven ?? connections(s.manifest, { repoRoot: s.ctx.repoRoot });
  const statusEngine = status && typeof status === "object" ? (status.skywakeEngine ?? (status.openskyInstalled !== undefined || status.platform || status.privileges ? status : null)) : null;
  const engine = skywakeEngine ?? statusEngine ?? wakeStatus?._engine ?? ctx?.skywakeEngine ?? ctx?.status?.skywakeEngine ?? null;
  const flights = skywakeFlights ?? status?.skywakeFlights ?? ctx?.skywakeFlights ?? null;
  const team = teamView(s, { swarms, reaEngine, connections: conns, wakeStatus: wakeStatus ?? {}, skywakeEngine: engine, skywakeFlights: flights });
  const asks = asksOf(s, team);
  const chats = chatsOf(s, asks);
  const here = chats.find((c) => c.id === clean(chat)) ?? chats[0];
  const taskId = task ? String(task).trim().toUpperCase() : null;
  const wanted = taskId ? (m) => taskIdOf(m) === taskId : (m) => chatOf(m, s.manifest) === here.id;
  // One checker for all accepted deliveries in this view: git is asked once.
  const integrated = integrationCheck(s.manifest, s.ctx.repoRoot);
  const member = team.members.find((m) => m.name === here.id);
  const n = s.members.length;
  const people = {};
  for (const name of new Set([HUMAN, ...s.members, ...s.messages.map((m) => clean(m.sender))])) people[name] = whoIs(s, name);
  const rawPlans = loadPlans(s.ctx);
  const personalPlans = { ...(rawPlans.members ?? {}) };
  for (const track of Object.values(rawPlans.tracks ?? {})) {
    for (const [name, plan] of Object.entries(track?.members ?? {})) {
      if (!personalPlans[name] || Date.parse(plan?.writtenAt ?? "") > Date.parse(personalPlans[name]?.writtenAt ?? "")) personalPlans[name] = plan;
    }
  }
  const { activeAgents, inactiveAgents } = waveAgents(s, rawPlans.main?.writtenAt, personalPlans);
  const plans = plansView(s.ctx, s.manifest, { promptFor: (name) => promptFor(s, name), activeAgents, inactiveAgents });
  const forecast = planForecast({ plans, manifest: s.manifest, usage, now, activeAgents, inactiveAgents });
  annotateWorking(plans.members, forecast);
  for (const track of plans.tracks ?? []) annotateWorking(track.members, track.forecast ?? forecast);
  plans.activeAgents = activeAgents;
  plans.inactiveAgents = inactiveAgents;
  plans.forecast = forecast;
  plans.tracks = tracksView(s, plans, forecast, team.secondLead);
  // Track-aware plan addresses: `#tasks/plan/<ide>` on main, `#tasks/plan/<track>/<ide>` elsewhere.
  const planHref = (id, track = "main") => (track && track !== "main" ? `#tasks/plan/${track}/${id}` : `#tasks/plan/${id}`);
  plans.href = planHref("main");
  for (const p of plans.members ?? []) p.href = planHref(p.id ?? p.who);
  for (const t of plans.tracks ?? []) {
    const track = t.id ?? t.track;
    t.href = planHref("main", track);
    if (t.main) t.main.href = planHref("main", track);
    for (const p of t.members ?? []) p.href = planHref(p.id ?? p.who, track);
  }
  return {
    at: new Date(now).toISOString(),
    version: VERSION,
    project: ctx.manifest?.project ?? null,
    /** How this copy of the program is started in a terminal, for the commands on the page. */
    command: cliCommand(ctx.repoRoot),
    people,
    human: team.human,
    team,
    /** Capabilities this hub really has: an older hub keeps today's two + items only. */
    can: ["attachments", "askFirst"],
    /** Read-only connected capabilities per IDE; empty IDEs are omitted. */
    plugins: pluginsOf(team, conns, reaEngine),
    reaEngine,
    blueprint,
    chats,
    chat: {
      id: here.id,
      show: here.show,
      ide: here.ide,
      logo: here.logo ?? null,
      sub: here.isHuman
        ? team.human.role || "Your chat with the team"
        : member
          ? (member.role ? `${member.role}, ${member.say[0].toLowerCase()}${member.say.slice(1)}` : member.say)
          : n
            ? `${team.human.show} and ${n} ${n === 1 ? "IDE" : "IDEs"}`
            : "Nobody is in the team yet",
    },
    asks,
    tasks: tasksOf(s, integrated),
    /** Assignments given out that nobody has started yet: who has them, and how long they have waited. */
    assignmentRequests: s.work
      .filter((a) => !a.superseded && (a.state === "assigned" || a.state === "received"))
      .map((a) => ({
        id: a.assignmentId,
        taskId: a.taskId,
        recipient: [whoIs(s, a.agent).show],
        at: a.assignedAt,
        age: s.now - Date.parse(a.assignedAt),
        text: snippet(a.title, 100),
      })),
    plans,
    task: taskId,
    ...conversation(s, wanted, { limit, from, earlier, around, asks: taskId ? [] : asks }),
  };
}

/** Messages that say all these words, newest first, whatever chat they are in. */
export function findMessages({ manifest, bus }, words, most = 40) {
  const wanted = String(words ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!wanted.length) return [];
  const out = [];
  for (let n = bus.messages.length - 1; n >= 0 && out.length < most; n--) {
    const m = bus.messages[n];
    const by = clean(m.sender);
    const taskId = taskIdOf(m);
    const text = isProgram(by) ? forYou(m.content) : saidIn(m, taskId) || String(m.content ?? "");
    const all = `${text} ${taskId ?? ""} ${whoIs({ manifest }, by).show}`.toLowerCase();
    if (m.metadata?.cancels || !wanted.every((w) => all.includes(w))) continue;
    // From a few words before the first one, so you see why it was found.
    const hit = text.toLowerCase().indexOf(wanted[0]);
    const at = hit > 30 ? Math.min(hit, text.indexOf(" ", hit - 30) + 1 || hit) : 0;
    out.push({ id: m.id, chat: chatOf(m, manifest), by, show: whoIs({ manifest }, by).show, at: m.timestamp, text: `${at ? "…" : ""}${snippet(text.slice(at), 120)}` });
  }
  return out;
}
