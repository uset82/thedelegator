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
import { HUMAN, activeLead, displayName, findMember, leadershipOf, memberNames } from "./team.mjs";
import { syncBlueprintCheckboxes } from "./blueprint.mjs";

const MOST_PHASES = 40;
const MOST_TEXT = 400;
const MOST_TITLE = 120;
const MOST_DETAIL = 4000;
const MOST_PROMPT = 12000;

const clean = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
const plansFile = (ctx) => join(stateDir(ctx), "plans.json");
const TRACK_ID = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const plainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

function normalizeTrack(track) {
  const id = clean(track).toLowerCase();
  if (!id) return "main";
  if (!TRACK_ID.test(id)) throw new ChatError(`A track id is 1-24 lowercase letters, digits, "_" or "-" (e.g. second).`);
  return id;
}

/**
 * The Second Leader from SL-01's leadershipOf(manifest).secondLead. Falls back
 * to manifest.leadership.secondLead while team.mjs is still being updated, and
 * never returns the primary lead.
 */
function whoSeconds(manifest = {}) {
  const info = leadershipOf(manifest);
  const named = info?.secondLead ?? manifest?.leadership?.secondLead ?? null;
  if (!named || clean(named) === "") return null;
  const key = clean(named).toLowerCase();
  const name = findMember(named, manifest) ?? (manifest?.agents?.[key] ? key : null);
  return name && name !== info.lead ? name : null;
}

/** True when the track's Main Plan still has at least one open phase. */
function mainOpen(plan) {
  const phases = Array.isArray(plan?.phases) ? plan.phases : [];
  return phases.length > 0 && phases.some((p) => !p?.done);
}

function leaderRoles(manifest, ctx) {
  return { lead: whoLeads(manifest, ctx), second: whoSeconds(manifest) };
}

export function loadPlans(ctx = {}) {
  const raw = existsSync(plansFile(ctx)) ? readJson(plansFile(ctx), {}) : {};
  const stored = plainObject(raw?.tracks) ? raw.tracks : {};
  const mainFromTracks = plainObject(stored.main) ? stored.main : null;
  const main = plainObject(raw?.main) ? raw.main : plainObject(mainFromTracks?.main) ? mainFromTracks.main : null;
  const members = plainObject(raw?.members) ? raw.members : plainObject(mainFromTracks?.members) ? mainFromTracks.members : {};
  const tracks = { main: { main, members } };
  for (const [id, t] of Object.entries(stored)) {
    if (id === "main" || !TRACK_ID.test(id) || !plainObject(t)) continue;
    tracks[id] = { main: plainObject(t.main) ? t.main : null, members: plainObject(t.members) ? t.members : {} };
  }
  return { main, members, tracks };
}

function savePlans(ctx, plans) {
  if (!plainObject(plans.tracks)) plans.tracks = {};
  const mainTrack = plainObject(plans.tracks.main) ? plans.tracks.main : { main: plans.main ?? null, members: plans.members ?? {} };
  if (mainTrack.main === undefined) mainTrack.main = plans.main ?? null;
  if (!plainObject(mainTrack.members)) mainTrack.members = plans.members ?? {};
  plans.tracks.main = mainTrack;
  plans.main = mainTrack.main;
  plans.members = mainTrack.members;
  const extra = {};
  for (const [id, t] of Object.entries(plans.tracks)) {
    if (id === "main" || !plainObject(t)) continue;
    extra[id] = { main: t.main ?? null, members: plainObject(t.members) ? t.members : {} };
  }
  const out = { main: plans.main, members: plans.members };
  if (Object.keys(extra).length) out.tracks = extra;
  writeJson(plansFile(ctx), out);
  keepOutOfGit(stateDir(ctx));
  if (ctx.repoRoot) ensureGitExcluded(ctx.repoRoot);
  return plans;
}

/** One track's { main, members } bucket, created on demand. */
function trackOf(plans, trackId) {
  if (!plainObject(plans.tracks)) plans.tracks = {};
  if (!plainObject(plans.tracks[trackId])) plans.tracks[trackId] = { main: null, members: {} };
  const track = plans.tracks[trackId];
  if (!plainObject(track.members)) track.members = {};
  if (track.main === undefined) track.main = null;
  return track;
}

function whoLeads(manifest, ctx) {
  return activeLead(manifest, ctx).name;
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
 *
 * `track` names a parallel project. "main" is the primary delegator's track;
 * "second" belongs to the Second Leader. Without `track`, a Second Leader's
 * write while the primary Main Plan still has open phases auto-routes to the
 * "second" track so the active Main Plan is never overwritten.
 */
export function writePlan(ctx, { sender, for: target, title, detail = "", prompt, phases, track = null }) {
  const manifest = ctx.manifest ?? {};
  const from = findMember(sender, manifest);
  if (!from) throw new ChatError(`Nobody here is called "${sender}".`);
  const { lead, second } = leaderRoles(manifest, ctx);
  const isPrimary = Boolean(lead) && from === lead;
  const isSecond = Boolean(second) && from === second;
  if (!isPrimary && !isSecond) {
    const leaders = [lead, second].filter(Boolean).map((name) => displayName(name, manifest));
    if (!leaders.length) throw new ChatError("Nobody leads yet, so there is nobody to write the plans. The user chooses a delegator first.");
    throw new ChatError(`Only ${leaders.join(" or ")} writes the plans. You are ${displayName(from, manifest)}.`);
  }
  const which = clean(target).toLowerCase() === "main" ? "main" : findMember(target, manifest);
  if (!which) throw new ChatError(`Write the main plan, or a plan for one of: ${memberNames(manifest).join(", ")}.`);
  const heading = clean(title).slice(0, MOST_TITLE);
  if (!heading) throw new ChatError("A plan needs a title.");
  const plans = loadPlans(ctx);
  const primary = plans.tracks.main ?? { main: plans.main, members: plans.members };
  const activePrimary = mainOpen(primary.main);
  const secondAuthoredMain = clean(primary.main?.writtenBy) === from;
  const explicit = clean(track) ? normalizeTrack(track) : null;
  let trackId = explicit ?? "main";
  if (!explicit && isSecond && activePrimary && !secondAuthoredMain) trackId = "second";
  if (trackId === "main") {
    if (isSecond && !isPrimary && activePrimary && !secondAuthoredMain) {
      throw new ChatError(`The Main Plan is still active. Write the parallel track with track "second" instead of overwriting it.`);
    }
  } else if (!isSecond) {
    throw new ChatError(`Only ${second ? displayName(second, manifest) : "the Second Leader"} writes track "${trackId}".`);
  }
  const trackBucket = trackOf(plans, trackId);
  const before = which === "main" ? trackBucket.main : trackBucket.members[which];
  // Starting a brand-new Main Plan wave after the previous Main Plan finished:
  // do not carry the old wave's personal plans into the new wave.
  const newMainWave =
    which === "main" &&
    before?.phases?.length > 0 &&
    before.phases.every((p) => Boolean(p?.done)) &&
    clean(before.title).toLowerCase() !== heading.toLowerCase();
  const customPrompt = prompt === undefined ? String(before?.prompt ?? "") : String(prompt ?? "").trim().slice(0, MOST_PROMPT);
  const next = {
    title: heading,
    detail: String(detail ?? "").trim().slice(0, MOST_DETAIL),
    prompt: customPrompt,
    phases: phasesOf(phases, before?.phases ?? []),
    writtenBy: from,
    writtenAt: new Date().toISOString(),
  };
  if (which === "main") trackBucket.main = next;
  else trackBucket.members[which] = next;
  if (newMainWave) trackBucket.members = {};
  savePlans(ctx, plans);
  syncBlueprintCheckboxes(ctx, manifest);
  return { for: which, track: trackId, ...next };
}

/**
 * Mark one phase done or reopen it. Each track's Main Plan is marked by that
 * track's leader (or its author); a personal plan only by that IDE (or the user).
 * `track` defaults to "main"; a Second Leader without `track` operates on their
 * "second" track while the primary Main Plan is active.
 */
export function markPhase(ctx, { agent, plan, phase, done = true, model = null, track = null }) {
  const manifest = ctx.manifest ?? {};
  const isHuman = clean(agent).toLowerCase() === HUMAN;
  const who = isHuman ? HUMAN : findMember(agent, manifest);
  if (!who) throw new ChatError(`Nobody here is called "${agent}".`);
  const which = clean(plan).toLowerCase() === "main" ? "main" : findMember(plan, manifest) ?? (isHuman ? null : who);
  if (!which) throw new ChatError(`Pick main or one of: ${memberNames(manifest).join(", ")}.`);
  const plans = loadPlans(ctx);
  const { lead, second } = leaderRoles(manifest, ctx);
  const explicit = clean(track) ? normalizeTrack(track) : null;
  const primaryMain = plans.tracks.main?.main ?? plans.main;
  const activePrimary = mainOpen(primaryMain);
  const secondAuthoredMain = clean(primaryMain?.writtenBy) === who;
  let trackId = explicit ?? "main";
  if (!explicit && !isHuman && second && who === second) {
    const secondTrack = plainObject(plans.tracks?.second) ? plans.tracks.second : null;
    if (activePrimary && !secondAuthoredMain) trackId = "second";
    else if (which === "main") {
      if (secondAuthoredMain) trackId = "main";
      else if (secondTrack?.main) trackId = "second";
    } else if (secondTrack?.members?.[which] && !plans.members?.[which]) {
      trackId = "second";
    }
  }
  const trackBucket = trackOf(plans, trackId);
  const current = which === "main" ? trackBucket.main : trackBucket.members[which];
  if (!current) {
    throw new ChatError(
      which === "main"
        ? trackId === "main"
          ? "There is no main plan yet."
          : `There is no "${trackId}" track Main Plan yet.`
        : `${displayName(which, manifest)} has no plan yet${trackId === "main" ? "" : ` on track "${trackId}"`}.`,
    );
  }
  if (!isHuman) {
    if (which === "main") {
      const owner = trackId === "main" ? lead : second;
      const authored = clean(current.writtenBy) === who;
      if (!(owner && who === owner) && !authored) {
        const label = trackId === "main" ? "Main Plan" : `"${trackId}" track Main Plan`;
        throw new ChatError(
          owner
            ? `Only ${displayName(owner, manifest)} marks the ${label} phases. You are ${displayName(who, manifest)}.`
            : `Only the author marks the ${label} phases.`,
        );
      }
    } else if (who !== which) throw new ChatError(`Only ${displayName(which, manifest)} marks its own phases.`);
  }
  const one = findPhase(current, phase);
  const targetDone = Boolean(done);
  if (Boolean(one.done) === targetDone) {
    syncBlueprintCheckboxes(ctx, manifest);
    return { for: which, track: trackId, phase: one, already: true };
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
  if (which === "main") trackBucket.main = current;
  else trackBucket.members[which] = current;
  savePlans(ctx, plans);
  syncBlueprintCheckboxes(ctx, manifest);
  return { for: which, track: trackId, phase: one, already: false };
}

function viewOf(plan, { id, show, who = null, prompt = null, track = "main" }) {
  const customPrompt = String(plan?.prompt ?? "").trim();
  const fullPrompt = typeof prompt === "string" ? prompt : customPrompt;
  if (!plan) {
    return { id, show, who, track, title: "", detail: "", customPrompt: "", prompt: fullPrompt, phases: [], done: 0, total: 0, complete: false, writtenBy: null, writtenAt: null };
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
    track,
    title: plan.title ?? "",
    detail: plan.detail ?? "",
    customPrompt,
    prompt: fullPrompt,
    phases,
    done: phases.filter((p) => p.done).length,
    total: phases.length,
    complete: phases.length > 0 && phases.every((p) => p.done),
    writtenBy: plan.writtenBy ?? null,
    writtenAt: plan.writtenAt ?? null,
  };
}

/**
 * What the page and the tools show. `main` and `members` are the primary
 * track, kept for older callers; `tracks` lists the primary track first and
 * every parallel track after it. Each track carries its own `main` plan, its
 * `members`, its `forecast` (a planForecast result with per-IDE `complete`
 * flags), its `planForecast` alias, and `complete` for its Main Plan.
 */
export function plansView(ctx, manifest = ctx.manifest ?? {}, { promptFor = null, usage = null, now = Date.now(), activeAgents = null, inactiveAgents = null } = {}) {
  const plans = loadPlans(ctx);
  const ids = ["main", ...Object.keys(plans.tracks ?? {}).filter((id) => id !== "main").sort()];
  const buildTrack = (id) => {
    const raw = plans.tracks?.[id] ?? { main: null, members: {} };
    const main = viewOf(raw.main, { id: "main", show: "Main Task", track: id });
    const members = memberNames(manifest).map((name) =>
      viewOf(raw.members?.[name], {
        id: name,
        show: displayName(name, manifest),
        who: name,
        prompt: promptFor ? promptFor(name) : undefined,
        track: id,
      }),
    );
    const forecast = planForecast({ plans: { main, members }, manifest, usage, now, activeAgents, inactiveAgents });
    const { id: _memberId, track: _track, ...mainFields } = main;
    return {
      id,
      track: id,
      ...mainFields,
      percent: main.total > 0 ? Math.round((main.done / main.total) * 100) : 0,
      complete: main.total > 0 && main.done === main.total,
      main,
      members,
      forecast,
      planForecast: forecast,
    };
  };
  const tracks = ids.map(buildTrack);
  const primary = tracks[0];
  return {
    main: primary.main,
    members: primary.members,
    tracks,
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
 * or a standby description, does not move the execution mercury. A checked
 * phase keeps its ticks even if the member is later inactive. A 0-tick plan in
 * inactiveAgents (transferred, superseded, or from an earlier wave) is standby;
 * an activeAgents member with phases is working even when read-only (owns: []).
 */
function standbyOf({ member, phases, done, total, who, id, manifest, activeSet, inactiveSet }) {
  if (done > 0) return false;
  if ((inactiveSet.has(who) || inactiveSet.has(id)) && !activeSet.has(who) && !activeSet.has(id)) return true;
  if ((activeSet.has(who) || activeSet.has(id)) && total > 0) return false;
  if (total === 0) return true;
  const owns = manifest?.agents?.[who]?.owns ?? manifest?.agents?.[String(who ?? "").toLowerCase()]?.owns;
  if (Array.isArray(owns) && owns.length === 0) return true;
  const described = [member?.title, member?.detail].map((v) => String(v ?? ""));
  if (described.some((text) => STANDBY_RE.test(text))) return true;
  const texts = phases.map((p) => String(p?.text ?? ""));
  return texts.length > 0 && texts.every((text) => STANDBY_RE.test(text));
}

/** True for an IDE that should appear as working: not standby and with at least one phase. */
export function isWorkingIdeRow(row) {
  return Boolean(row && !row.standby && Number(row.total) > 0);
}

function forecastMembers(plans, manifest, activeSet, inactiveSet) {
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
    const standby = standbyOf({ member, phases, done, total, who, id, manifest, activeSet, inactiveSet });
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
export function planForecast({ plans, manifest = null, activeAgents = null, inactiveAgents = null, usage = null, now = Date.now() } = {}) {
  const activeSet = activeSetOf(activeAgents);
  const inactiveSet = activeSetOf(inactiveAgents);
  const members = forecastMembers(plans, manifest, activeSet, inactiveSet);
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

/** Open phases for this IDE, plus the Main Plan of the track it leads. */
export function openPhases(ctx, agent, manifest = ctx.manifest ?? {}) {
  const view = plansView(ctx, manifest);
  const { lead, second } = leaderRoles(manifest, ctx);
  const out = [];
  const tracks = view.tracks ?? [];
  const ledTrack = agent === lead ? "main" : second && agent === second ? "second" : null;
  if (ledTrack) {
    const t = tracks.find((x) => x.id === ledTrack);
    if (t?.main?.total) {
      const left = t.main.phases.filter((p) => !p.done);
      if (left.length) out.push({ plan: "main", track: ledTrack, title: t.main.title, left });
    }
  }
  for (const t of tracks) {
    const mine = t.members.find((m) => m.who === agent);
    if (mine?.total) {
      const left = mine.phases.filter((p) => !p.done);
      if (left.length) out.push({ plan: agent, track: t.id, title: mine.title, left });
    }
  }
  return out;
}

export function planForPrompt(ctx, agent, manifest = ctx.manifest ?? {}) {
  const view = plansView(ctx, manifest);
  const lines = [];
  const { lead, second } = leaderRoles(manifest, ctx);
  const tracks = view.tracks ?? [];
  const ledTrack = agent === lead ? "main" : second && agent === second ? "second" : null;
  if (ledTrack) {
    const t = tracks.find((x) => x.id === ledTrack);
    if (t?.main?.total) {
      lines.push("MAIN PLAN. Mark a phase with delegator_phase when you have checked it:", `  ${t.main.title}`);
      if (t.main.detail) lines.push(`  ${t.main.detail}`);
      for (const p of t.main.phases) lines.push(`  [${p.done ? "x" : " "}] ${p.id} ${p.text}`);
    }
  }
  for (const t of tracks) {
    const mine = t.members.find((m) => m.who === agent);
    if (mine?.total || mine?.customPrompt) {
      lines.push("YOUR PLAN. Mark a phase with delegator_phase when you have done it:");
      if (t.id !== "main") lines.push(`  Track: ${t.id}`);
      if (mine.title) lines.push(`  ${mine.title}`);
      if (mine.detail) lines.push(`  ${mine.detail}`);
      if (mine.customPrompt) lines.push(`  ${mine.customPrompt}`);
      for (const p of mine.phases) lines.push(`  [${p.done ? "x" : " "}] ${p.id} ${p.text}`);
    }
  }
  return lines;
}
