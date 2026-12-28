/**
 * The main plan and each IDE's own plan, with phases they mark when done.
 *
 * The delegator writes them. TheDelegator only stores and shows them. A phase
 * on the main plan is marked by whoever leads. A phase on a personal plan is
 * marked only by the IDE that owns it.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ChatError } from "./chat.mjs";
import { lastModel } from "./presence.mjs";
import { ensureGitExcluded, keepOutOfGit, readJson, stateDir, writeJson } from "./store.mjs";
import { HUMAN, activeLead, displayName, findMember, memberNames } from "./team.mjs";
import { syncBlueprintCheckboxes } from "./blueprint.mjs";

const MOST_PHASES = 40;
const MOST_TEXT = 400;
const MOST_TITLE = 120;
const MOST_DETAIL = 4000;
const MOST_PROMPT = 12000;

const clean = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
const plansFile = (ctx) => join(stateDir(ctx), "plans.json");

export function loadPlans(ctx = {}) {
  const raw = existsSync(plansFile(ctx)) ? readJson(plansFile(ctx), {}) : {};
  return {
    main: raw?.main && typeof raw.main === "object" ? raw.main : null,
    members: raw?.members && typeof raw.members === "object" && !Array.isArray(raw.members) ? raw.members : {},
  };
}

function savePlans(ctx, plans) {
  writeJson(plansFile(ctx), { main: plans.main, members: plans.members });
  keepOutOfGit(stateDir(ctx));
  if (ctx.repoRoot) ensureGitExcluded(ctx.repoRoot);
  return plans;
}

function whoLeads(manifest, ctx) {
  return activeLead(manifest, ctx).name;
}

function mustLead(sender, manifest, ctx) {
  const lead = whoLeads(manifest, ctx);
  if (!lead) throw new ChatError("Nobody leads yet, so there is nobody to write the plans. The user chooses a delegator first.");
  if (sender !== lead) throw new ChatError(`Only ${displayName(lead, manifest)} writes the plans. You are ${displayName(sender, manifest)}.`);
  return lead;
}

/** Stable across reorder. Older plans without a uid get one from the phase text. */
export function phaseUid(phase) {
  if (phase?.uid && /^[A-Za-z0-9_-]{4,40}$/.test(String(phase.uid))) return String(phase.uid);
  const text = clean(phase?.text).toLowerCase();
  return `ph_${createHash("sha1").update(text || "phase").digest("hex").slice(0, 12)}`;
}

function newPhaseUid() {
  return `ph_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function phasesOf(list, previous = []) {
  const wanted = Array.isArray(list) ? list : String(list ?? "").split(/\s*\|\s*|\r?\n/).filter(Boolean);
  if (!wanted.length) throw new ChatError("A plan needs at least one phase.");
  if (wanted.length > MOST_PHASES) throw new ChatError(`A plan has at most ${MOST_PHASES} phases.`);
  const kept = new Map(previous.map((p) => [clean(p.text).toLowerCase(), p]));
  const used = new Set();
  return wanted.map((item, n) => {
    const text = clean(typeof item === "string" ? item : item?.text).slice(0, MOST_TEXT);
    if (!text) throw new ChatError("Every phase needs a few words.");
    const askedUid = typeof item === "object" && item?.uid ? String(item.uid) : null;
    const old = (askedUid && previous.find((p) => phaseUid(p) === askedUid)) || kept.get(text.toLowerCase());
    let uid = old ? phaseUid(old) : askedUid && /^[A-Za-z0-9_-]{4,40}$/.test(askedUid) ? askedUid : newPhaseUid();
    while (used.has(uid)) uid = newPhaseUid();
    used.add(uid);
    return {
      id: `p${n + 1}`,
      uid,
      text,
      done: Boolean(old?.done),
      doneBy: old?.done ? old.doneBy ?? null : null,
      doneModel: old?.done ? old.doneModel ?? null : null,
      doneAt: old?.done ? old.doneAt ?? null : null,
    };
  });
}

function planOf(plans, which) {
  if (which === "main") return plans.main;
  return plans.members[which] ?? null;
}

function findPhase(plan, asked) {
  const word = clean(asked);
  if (!word) throw new ChatError("Name the phase: p1, or the words of the phase.");
  const byId = plan.phases.find((p) => p.id === word.toLowerCase());
  if (byId) return byId;
  const byUid = plan.phases.find((p) => phaseUid(p) === word);
  if (byUid) return byUid;
  const n = Number(word);
  if (Number.isInteger(n) && n >= 1 && n <= plan.phases.length) return plan.phases[n - 1];
  const same = plan.phases.filter((p) => p.text.toLowerCase() === word.toLowerCase());
  if (same.length === 1) return same[0];
  throw new ChatError(`There is no phase "${asked}" on this plan.`);
}

/**
 * The delegator writes the main plan, or one IDE's personal plan.
 * `for` is "main" or a member name.
 */
export function writePlan(ctx, { sender, for: target, title, detail = "", prompt, phases }) {
  const manifest = ctx.manifest ?? {};
  const from = findMember(sender, manifest);
  if (!from) throw new ChatError(`Nobody here is called "${sender}".`);
  mustLead(from, manifest, ctx);
  const which = clean(target).toLowerCase() === "main" ? "main" : findMember(target, manifest);
  if (!which) throw new ChatError(`Write the main plan, or a plan for one of: ${memberNames(manifest).join(", ")}.`);
  const heading = clean(title).slice(0, MOST_TITLE);
  if (!heading) throw new ChatError("A plan needs a title.");
  const plans = loadPlans(ctx);
  const before = planOf(plans, which);
  const customPrompt = prompt === undefined ? String(before?.prompt ?? "") : String(prompt ?? "").trim().slice(0, MOST_PROMPT);
  const next = {
    title: heading,
    detail: String(detail ?? "").trim().slice(0, MOST_DETAIL),
    prompt: customPrompt,
    phases: phasesOf(phases, before?.phases ?? []),
    writtenBy: from,
    writtenAt: new Date().toISOString(),
  };
  if (which === "main") plans.main = next;
  else plans.members[which] = next;
  savePlans(ctx, plans);
  syncBlueprintCheckboxes(ctx, manifest);
  return { for: which, ...next };
}

/** Mark one phase done or reopen it. Main: the lead or user. Personal: that IDE or user. */
export function markPhase(ctx, { agent, plan, phase, done = true, model = null }) {
  const manifest = ctx.manifest ?? {};
  const isHuman = clean(agent).toLowerCase() === HUMAN;
  const who = isHuman ? HUMAN : findMember(agent, manifest);
  if (!who) throw new ChatError(`Nobody here is called "${agent}".`);
  const which = clean(plan).toLowerCase() === "main" ? "main" : findMember(plan, manifest) ?? (isHuman ? null : who);
  if (!which) throw new ChatError(`Pick main or one of: ${memberNames(manifest).join(", ")}.`);
  const plans = loadPlans(ctx);
  const current = planOf(plans, which);
  if (!current) throw new ChatError(which === "main" ? "There is no main plan yet." : `${displayName(which, manifest)} has no plan yet.`);
  if (!isHuman) {
    if (which === "main") mustLead(who, manifest, ctx);
    else if (who !== which) throw new ChatError(`Only ${displayName(which, manifest)} marks its own phases.`);
  }
  const one = findPhase(current, phase);
  const targetDone = Boolean(done);
  if (Boolean(one.done) === targetDone) {
    syncBlueprintCheckboxes(ctx, manifest);
    return { for: which, phase: one, already: true };
  }
  one.done = targetDone;
  if (targetDone) {
    one.doneBy = who;
    one.doneModel = isHuman ? null : (clean(model) || lastModel(ctx, who) || manifest.agents?.[who]?.model || null);
    one.doneAt = new Date().toISOString();
  } else {
    one.doneBy = null;
    one.doneModel = null;
    one.doneAt = null;
  }
  if (which === "main") plans.main = current;
  else plans.members[which] = current;
  savePlans(ctx, plans);
  syncBlueprintCheckboxes(ctx, manifest);
  return { for: which, phase: one, already: false };
}

function viewOf(plan, { id, show, who = null, prompt = null }) {
  const customPrompt = String(plan?.prompt ?? "").trim();
  const fullPrompt = typeof prompt === "string" ? prompt : customPrompt;
  if (!plan) {
    return { id, show, who, title: "", detail: "", customPrompt: "", prompt: fullPrompt, phases: [], done: 0, total: 0, writtenBy: null, writtenAt: null };
  }
  const phases = (plan.phases ?? []).map((p) => ({
    id: p.id,
    uid: phaseUid(p),
    text: p.text,
    done: Boolean(p.done),
    doneBy: p.doneBy ?? null,
    doneModel: p.doneModel ?? null,
    doneAt: p.doneAt ?? null,
  }));
  return {
    id,
    show,
    who,
    title: plan.title ?? "",
    detail: plan.detail ?? "",
    customPrompt,
    prompt: fullPrompt,
    phases,
    done: phases.filter((p) => p.done).length,
    total: phases.length,
    writtenBy: plan.writtenBy ?? null,
    writtenAt: plan.writtenAt ?? null,
  };
}

/** What the page and the tools show. */
export function plansView(ctx, manifest = ctx.manifest ?? {}, { promptFor = null } = {}) {
  const plans = loadPlans(ctx);
  return {
    main: viewOf(plans.main, { id: "main", show: "Main Task" }),
    members: memberNames(manifest).map((name) =>
      viewOf(plans.members[name], {
        id: name,
        show: displayName(name, manifest),
        who: name,
        prompt: promptFor ? promptFor(name) : undefined,
      }),
    ),
  };
}

/** Open phases for this IDE, and for the lead the main plan too. */
export function openPhases(ctx, agent, manifest = ctx.manifest ?? {}) {
  const view = plansView(ctx, manifest);
  const mine = view.members.find((m) => m.who === agent);
  const lead = whoLeads(manifest, ctx);
  const out = [];
  if (agent === lead && view.main.total) {
    const left = view.main.phases.filter((p) => !p.done);
    if (left.length) out.push({ plan: "main", title: view.main.title, left });
  }
  if (mine?.total) {
    const left = mine.phases.filter((p) => !p.done);
    if (left.length) out.push({ plan: agent, title: mine.title, left });
  }
  return out;
}

export function planForPrompt(ctx, agent, manifest = ctx.manifest ?? {}) {
  const view = plansView(ctx, manifest);
  const lines = [];
  const lead = whoLeads(manifest, ctx);
  if (agent === lead && view.main.total) {
    lines.push("MAIN PLAN. Mark a phase with delegator_phase when you have checked it:", `  ${view.main.title}`);
    if (view.main.detail) lines.push(`  ${view.main.detail}`);
    for (const p of view.main.phases) lines.push(`  [${p.done ? "x" : " "}] ${p.id} ${p.text}`);
  }
  const mine = view.members.find((m) => m.who === agent);
  if (mine?.total || mine?.customPrompt) {
    lines.push("YOUR PLAN. Mark a phase with delegator_phase when you have done it:");
    if (mine.title) lines.push(`  ${mine.title}`);
    if (mine.detail) lines.push(`  ${mine.detail}`);
    if (mine.customPrompt) lines.push(`  ${mine.customPrompt}`);
    for (const p of mine.phases) lines.push(`  [${p.done ? "x" : " "}] ${p.id} ${p.text}`);
  }
  return lines;
}
