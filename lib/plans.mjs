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

// ── execution forecast (pure: no disk reads, no clock side effects) ──────────

const STANDBY_RE = /\b(?:standby|no (?:thermometer )?build work)\b/i;

/** A valid timestamp string, as milliseconds. Anything else is ignored. */
function isoMs(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

function countOr(value, fallback) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function planCounts(plan) {
  const phases = Array.isArray(plan?.phases) ? plan.phases.filter((p) => p && typeof p === "object") : [];
  return {
    phases,
    done: countOr(plan?.done, phases.filter((p) => p.done).length),
    total: countOr(plan?.total, phases.length),
  };
}

function activeSetOf(activeAgents) {
  if (activeAgents instanceof Set) return new Set([...activeAgents].map((v) => clean(v)).filter(Boolean));
  if (Array.isArray(activeAgents)) return new Set(activeAgents.map((v) => clean(v)).filter(Boolean));
  if (typeof activeAgents === "string" && activeAgents.trim()) return new Set([clean(activeAgents)]);
  return new Set();
}

function latestDoneAt(phases) {
  let best = null;
  for (const phase of phases ?? []) {
    const ms = isoMs(phase?.doneAt);
    if (ms === null) continue;
    if (!best || ms > best.ms) best = { value: phase.doneAt, ms };
  }
  return best;
}

/**
 * A plan with no phases, or with no work done yet and either no write folders
 * or a standby description, does not move the execution mercury. An explicit
 * activeAgents entry or a single checked phase brings it into the denominator.
 */
function standbyOf({ member, phases, done, total, who, id, manifest, activeSet }) {
  if (done > 0) return false;
  if (activeSet.has(who) || activeSet.has(id)) return false;
  if (total === 0) return true;
  const owns = manifest?.agents?.[who]?.owns ?? manifest?.agents?.[String(who ?? "").toLowerCase()]?.owns;
  if (Array.isArray(owns) && owns.length === 0) return true;
  const described = [member?.title, member?.detail].map((v) => String(v ?? ""));
  if (described.some((text) => STANDBY_RE.test(text))) return true;
  const texts = phases.map((p) => String(p?.text ?? ""));
  return texts.length > 0 && texts.every((text) => STANDBY_RE.test(text));
}

function forecastMembers(plans, manifest, activeSet) {
  const raw = plans?.members;
  const entries = [];
  if (Array.isArray(raw)) {
    raw.forEach((member, index) => {
      if (!member || typeof member !== "object") return;
      entries.push({ member, key: clean(member.id ?? member.who) || `member${index + 1}` });
    });
  } else if (raw && typeof raw === "object") {
    for (const [key, member] of Object.entries(raw)) {
      if (member && typeof member === "object") entries.push({ member, key: clean(key) });
    }
  }
  return entries.map(({ member, key }) => {
    const { phases, done, total } = planCounts(member);
    const who = clean(member.who ?? member.id) || key;
    const id = clean(member.id ?? key) || who;
    const show = clean(member.show) || (who ? displayName(who, manifest ?? {}) : "") || clean(member.title) || id;
    const standby = standbyOf({ member, phases, done, total, who, id, manifest, activeSet });
    const lastDone = latestDoneAt(phases);
    const open = phases.find((p) => !p?.done);
    const row = {
      id,
      show,
      who,
      done,
      total,
      percent: total > 0 ? Math.round((done / total) * 100) : 0,
      currentOpenPhase: open ? { id: open.id ?? null, text: open.text ?? "" } : null,
      lastDoneAt: lastDone ? lastDone.value : null,
      standby,
      complete: total > 0 && done === total,
    };
    return { row, phases, standby, writtenAt: member.writtenAt ?? null };
  });
}

/**
 * Forecast the execution mercury from the IDE phase ticks, the lead-verified
 * Main Plan overlay, elapsed time, a median phase ETA, and token usage.
 *
 * Accepts either `plansView(ctx, manifest)` or `loadPlans(ctx)` as `plans`.
 * Pure: the caller passes `manifest`, `usage` and `now`; nothing is read or written.
 */
export function planForecast({ plans, manifest = null, activeAgents = null, usage = null, now = Date.now() } = {}) {
  const activeSet = activeSetOf(activeAgents);
  const members = forecastMembers(plans, manifest, activeSet);
  const main = planCounts(plans?.main ?? null);
  const verifiedDone = main.done;
  const verifiedTotal = main.total;
  const verifiedPercent = verifiedTotal > 0 ? Math.round((verifiedDone / verifiedTotal) * 100) : 0;

  // Only collaborating (non-standby) IDE personal phases move the mercury.
  let mercuryDone = 0;
  let mercuryTotal = 0;
  for (const member of members) {
    if (member.standby) continue;
    mercuryDone += member.row.done;
    mercuryTotal += member.row.total;
  }
  const mercuryPercent = mercuryTotal > 0 ? Math.round((mercuryDone / mercuryTotal) * 100) : 0;

  // Start: earliest valid main writtenAt, non-standby member writtenAt, or
  // non-standby phase doneAt. Completed phase times also feed the median ETA.
  let started = null;
  const consider = (value) => {
    const ms = isoMs(value);
    if (ms === null) return;
    if (!started || ms < started.ms) started = { value, ms };
  };
  consider(plans?.main?.writtenAt);
  const doneTimes = [];
  for (const member of members) {
    if (member.standby) continue;
    consider(member.writtenAt);
    for (const phase of member.phases) {
      const ms = isoMs(phase?.doneAt);
      if (ms === null) continue;
      consider(phase.doneAt);
      doneTimes.push(ms);
    }
  }
  doneTimes.sort((a, b) => a - b);
  const startedAt = started ? started.value : null;
  const startedMs = started ? started.ms : null;

  const nowMs = typeof now === "number" && Number.isFinite(now) ? now : isoMs(now) ?? Date.now();
  const allMercuryDone = mercuryTotal > 0 && mercuryDone === mercuryTotal;
  const latestDoneMs = doneTimes.length ? doneTimes[doneTimes.length - 1] : null;
  const endMs = allMercuryDone && latestDoneMs !== null ? latestDoneMs : nowMs;
  const elapsedMs = startedMs !== null ? Math.max(0, endMs - startedMs) : null;

  let remainingMs = null;
  if (doneTimes.length >= 2) {
    const remaining = Math.max(0, mercuryTotal - mercuryDone);
    if (remaining === 0) {
      remainingMs = 0;
    } else {
      const durations = [];
      if (startedMs !== null && doneTimes[0] > startedMs) durations.push(doneTimes[0] - startedMs);
      for (let i = 1; i < doneTimes.length; i++) {
        const delta = doneTimes[i] - doneTimes[i - 1];
        if (delta > 0) durations.push(delta);
      }
      let samples = durations;
      if (!samples.length) {
        // Every doneAt landed on the same millisecond: spread the elapsed time across ticks.
        samples = [(elapsedMs ?? 0) / doneTimes.length];
      }
      samples = [...samples].sort((a, b) => a - b);
      const mid = Math.floor(samples.length / 2);
      const medianMs = samples.length % 2 ? samples[mid] : (samples[mid - 1] + samples[mid]) / 2;
      remainingMs = Math.round(medianMs * remaining);
    }
  }

  const rawTokens = usage?.totals?.totalTokens ?? usage?.totalTokens ?? null;
  const tokensSpent =
    typeof rawTokens === "number" && Number.isFinite(rawTokens)
      ? rawTokens
      : typeof rawTokens === "string" && rawTokens.trim() !== "" && Number.isFinite(Number(rawTokens))
        ? Number(rawTokens)
        : null;
  const rawCoverage = usage?.totals?.coverage ?? usage?.coverage ?? "none";
  const coverage = typeof rawCoverage === "string" && rawCoverage.trim() ? rawCoverage : "none";
  const tokensForecast = tokensSpent !== null && mercuryPercent > 0 ? Math.round(tokensSpent / (mercuryPercent / 100)) : null;

  return {
    mercuryDone,
    mercuryTotal,
    mercuryPercent,
    verifiedDone,
    verifiedTotal,
    verifiedPercent,
    reviewPending: mercuryPercent > verifiedPercent,
    diverged: mercuryPercent !== verifiedPercent,
    perIde: members.map((m) => m.row),
    startedAt,
    elapsedMs,
    remainingMs,
    tokensSpent,
    coverage,
    tokensForecast,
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
