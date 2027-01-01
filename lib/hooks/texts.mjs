/**
 * What an IDE is told: who it is when it starts, and what is new for it later.
 * Each thing is told once, in one window, with the exact way to act on it.
 */

import { existsSync } from "node:fs";
import { ownFolder } from "../edit-rules.mjs";
import { clip, newsFor, stepText, stepsFor } from "../obligations.mjs";
import { afterAnswer, readPermission } from "../permissions.mjs";
import { seenAt, takeToShow } from "../presence.mjs";
import { planForPrompt } from "../plans.mjs";
import { LEAD_JOB, cliCommand } from "../prompts.mjs";
import { checkGuide } from "../real-tools.mjs";
import { HUMAN, leadershipOf, memberNames, supervisionOf, wrongModel } from "../team.mjs";
import { howText, listed, quoted, sentence } from "../words.mjs";
import { resolveIde, wakeFor } from "./install.mjs";

/** IDEs cut what a hook adds at about 10,000 characters. */
const ROOM = 8000;
/** More than this at once is a list nobody works through. The rest comes next time. */
const MOST = 4;

const clean = (v) => String(v ?? "").trim().toLowerCase();

// ── who you are ──────────────────────────────────────────────────────────────

/** The wake contract of this IDE, said plainly when it can't be woken. */
function pollLines(agent, me, repoRoot) {
  const wake = wakeFor(agent, resolveIde(agent, me));
  if (wake.mode === "poll-only") {
    return [
      `This session is poll-only (${wake.mode}): there is no automatic wake hook for this IDE here.`,
      `Before you finish, after each turn, and after any long-running tool call, check for team messages with: ${cliCommand(repoRoot)} next --agent=${agent} (or delegator_wait through MCP).`,
      "Long-running tool calls defer hook delivery until the turn or tool boundary.",
    ];
  }
  return [
    `Wake mode: ${wake.mode} (automatic wake on). A long-running tool call defers hook delivery until the turn or tool boundary; if unsure, check with ${cliCommand(repoRoot)} next --agent=${agent} or delegator_wait.`,
  ];
}

/** For the start of a session, and after an IDE shortened its memory of one. */
export function introText(s, agent) {
  const { manifest, ctx } = s;
  const me = manifest.agents[agent];
  const { lead, secondLead } = leadershipOf(manifest);
  const model = wrongModel(manifest, agent, ctx);
  const job = String(me.title ?? "").trim();
  const lines = [`You are ${s.name(agent)} in this project's team${job ? `. Your job: ${job}` : ""}. For the team's tools your name is "${agent}".`];

  if (agent === s.lead) lines.push(agent === lead ? "You are its delegator: the user chose you. That means:" : `You lead for now, until ${s.name(lead)} is back. That means:`, ...LEAD_JOB);
  else if (s.lead) lines.push(`${s.name(s.lead)} is the delegator: it gives out the work, answers questions and reviews.`);
  else lines.push("Nobody leads right now: questions and reviews go to the user.");
  if (secondLead === agent) {
    lines.push(`You are the Second Leader. ${lead ? s.name(lead) : "The main delegator"} stays in charge of the Main Plan; you can run a parallel project. Use a parallel \`track\` in \`delegator_plan\` and stay inside your assigned files.`);
  } else if (secondLead) {
    lines.push(`${s.name(secondLead)} is the Second Leader and can run a parallel \`track\` in \`delegator_plan\` while ${lead ? s.name(lead) : "the main delegator"} is busy.`);
  }
  if (model) lines.push(`The user wants ${model.wanted} here, and this is ${model.running}. Tell the user. Until that is right you keep your files, but you don't lead or review.`);

  const owns = me.owns ?? [];
  const shared = manifest.shared?.paths ?? [];
  const sharedMine = manifest.shared?.owner === agent;
  lines.push("", owns.length ? `Your files: ${owns.join(", ")}${sharedMine ? `, and the shared ones: ${shared.join(", ")}` : ""}.` : "You have no files of your own yet: ask for them before you edit.");
  const others = memberNames(manifest).filter((n) => n !== agent && manifest.agents[n].owns?.length);
  const theirs = others.map((n) => `${manifest.agents[n].owns.join(", ")} (${s.name(n)})`);
  if (shared.length && !sharedMine) theirs.push(`${shared.join(", ")} (shared: ${manifest.shared?.owner ? s.name(manifest.shared.owner) : "ask the user"})`);
  lines.push(`Not yours: ${[...theirs, "agents.manifest.json (the user)"].join("; ")}.`);
  const own = ownFolder(agent, manifest, ctx.repoRoot);
  if (own && existsSync(own)) lines.push(`Work in ${own.replaceAll("\\", "/")}${me.branch ? ` on branch ${me.branch}` : ""}, never in the main folder.`);
  else if (memberNames(manifest).length > 1) lines.push("The others work in this same folder. Commit only your own files, by name.");
  const { mode } = supervisionOf(manifest);
  if (mode === "block") lines.push("An edit in somebody else's files is stopped, and you are told what to do instead.");
  if (mode === "guide") lines.push("An edit in somebody else's files goes through for now, and you are told to put it right.");

  const planLines = planForPrompt(ctx, agent, manifest);
  lines.push(
    "",
    "The user and all IDEs share one chat. What is for you arrives here by itself.",
    "What the user writes there counts as much as what the user types here: do both.",
    "Answer with delegator_reply and the message id. Ask with delegator_send and a name. If you don't see these tools, search your tools for \"delegator\".",
    `Only without them: ${cliCommand(ctx.repoRoot)} next --agent=${agent}. Keep the quotes around a command's text, and use no quotes, backticks or $ inside it: the shell cuts it there.`,
    ...pollLines(agent, me, ctx.repoRoot),
    ...(planLines.length ? ["", ...planLines] : []),
    "",
    checkGuide(agent, manifest, ctx),
  );
  return lines.join("\n");
}

// ── what is new ──────────────────────────────────────────────────────────────

/** Something that asks for nothing: an answer, a decision, a hold that ended. */
function newsText(s, m) {
  const from = sentence(s.name(clean(m.sender)));
  const asked = s.messages.find((x) => x.id === m.metadata?.replyTo);
  const { taskId, checked, verdict } = m.metadata ?? {};
  const what = verdict ? `${verdict === "accepted" ? "accepted" : "asked for changes in"} ${taskId ?? "your work"}` : asked ? `answered ${quoted(asked.content, 80)}` : `wrote to you${taskId ? ` about ${taskId}` : ""}`;
  const lines = [`${from} ${what}:`, clip(m.content.trim())];
  if (checked) lines.push(`Checked: ${[checked.tool, checked.source, checked.result].filter(Boolean).join(", ")}`);
  const card = clean(m.sender) === HUMAN && asked?.metadata?.permission;
  if (card) lines.push(afterAnswer(readPermission(s.ctx, card)));
  if (m.metadata?.how) lines.push(`Do this: ${howText(m.metadata.how, s.ctx.repoRoot)}`);
  return lines.filter(Boolean).join("\n");
}

/** Said to somebody at work: corrections, what is late, and whatever the user says. */
const urgentStep = (x) => x.kind === "fix" || Boolean(x.about) || x.overdue || x.from === HUMAN;
const urgentNews = (m) => clean(m.sender) === HUMAN || ["release", "withdrawn", "takeover"].includes(m.metadata?.kind);
/** Worth a new turn for somebody who finished: what it asked for, or may do again. Not a task it no longer has. */
const awaited = (s, agent, m) => (urgentNews(m) && m.metadata?.kind !== "withdrawn") || s.messages.some((x) => x.id === m.metadata?.replyTo && clean(x.sender) === agent);

/**
 * What is new for an IDE as text, or null.
 *
 * @param {"all"|"urgent"|"awaited"} which
 * @returns {{ text: string|null, shown: string[] }} `shown` can be given back when the text never arrived
 */
export function tell(s, agent, { session = null, which = "all", head = "TheDelegator, from the team's chat:" } = {}) {
  const at = { agent, session, now: s.now };
  const isNew = (x) => x.ids.some((id) => !seenAt(s.ctx, id, agent));
  const steps = stepsFor(s, agent);
  const fresh = steps.filter((x) => isNew(x) && (which !== "urgent" || urgentStep(x)));
  const news = newsFor(s, agent).filter((m) => which === "all" || (which === "urgent" ? urgentNews(m) : awaited(s, agent, m)));

  const parts = [];
  const shown = [];
  let room = ROOM;
  const add = (ids, make) => {
    if (parts.length >= MOST || room <= 0) return;
    const taken = takeToShow(s.ctx, { ...at, ids });
    if (!taken) return; // another window of this IDE has it
    const text = make();
    room -= text.length;
    shown.push(...taken);
    parts.push(text);
  };
  let left = 0;
  const offer = (ids, make) => {
    const before = parts.length;
    add(ids, make);
    if (parts.length === before && ids.some((id) => !seenAt(s.ctx, id, agent))) left++;
  };
  for (const x of fresh) offer(x.ids, () => stepText(s, x));
  for (const m of news.slice(-MOST)) offer([m.id], () => newsText(s, m));

  const lines = parts.length ? [head, "", parts.length > 1 ? parts.map((p, i) => `${i + 1}. ${p}`).join("\n\n") : parts[0]] : [];
  if (left) lines.push("", `And ${left} more: call delegator_next when you are done with ${parts.length > 1 ? "these" : "this"}.`);
  if (which === "all") {
    const open = steps.filter((x) => !fresh.includes(x) && x.kind !== "work");
    if (open.length) lines.push(...(lines.length ? [""] : []), `${parts.length ? "Still" : "TheDelegator: still"} open for you: ${listed(open.map((x) => x.short), 5)}. delegator_next shows each one.`);
    const wake = wakeFor(agent, resolveIde(agent, s.manifest?.agents?.[agent]));
    if (wake.mode === "poll-only" && lines.length) lines.push("", `This IDE is poll-only here. Keep checking for team messages with ${wake.fallbackCommand}.`);
  }
  return { text: lines.length ? lines.join("\n") : null, shown };
}

// ── what the chat says about an edit ─────────────────────────────────────────

/** One line for everybody when an edit was stopped, or would have been. */
export function editNews(judged, { agent, what, show }) {
  const p = judged.problems.find((x) => x.kind !== "hold");
  if (!p) return null;
  const more = judged.problems.length > 1 ? ` and ${judged.problems.length - 1} more` : "";
  const whose = {
    lane: p.owner ? `which is ${show(p.owner)}'s` : "a shared file nobody was chosen for",
    folder: p.owner ? `in ${show(p.owner)}'s folder` : "in the main folder",
    team: "which only the user changes",
    records: "which holds the team's records",
  }[p.kind];
  const did = what === "commit" ? "commit" : "edit";
  return judged.mode === "block" ? `Stopped: ${show(agent)} tried to ${did} ${p.path}${more}, ${whose}.` : `${show(agent)} is about to ${did} ${p.path}${more}, ${whose}. With control on "block" that would be stopped.`;
}
