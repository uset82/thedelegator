/**
 * FS-06 — the 44 acceptance targets of docs/skywake-flying.md and the validator
 * that decides which evidence counts.
 *
 * This file records nothing. A row counts only when a real run filled every
 * field with affirmative, ordered evidence and somebody else reviewed it
 * (docs/skywake-flying.md:41). Missing, duplicated, failed, simulated, mocked,
 * blocked, omitted, malformed or self-contradictory evidence never counts, and
 * a product key is never a stand-in for a member.
 */

import { colourOf } from "../../../lib/skywake/pointer.mjs";
import { targetFor } from "../../../lib/skywake/targets.mjs";

/** The roster, in the order the contract publishes it. */
export const MEMBERS = Object.freeze(["antigravity", "claude", "workbuddy", "deepseek", "opencode", "zcode", "grok", "vsc", "stepcode", "codex", "kavun"]);
export const SCENARIOS = Object.freeze(["scene", "blender", "arm", "webots"]);

/** Every state a row may be in. Only `verified` counts toward the 44. */
export const STATUSES = Object.freeze(["pending", "blocked", "omitted", "failed", "simulated", "verified"]);

/** What a verified record has to carry, besides member, scenario and status. */
export const REQUIRED = Object.freeze(["sha", "appVersion", "flightId", "events", "outcome", "interruption", "reviewer"]);

/** The only kind of evidence that can count: a real run, never a mock or a simulation. */
export const REAL_KIND = "real";

/** A flight is a lifecycle: it opens with `takeoff` and closes with `land`. */
export const FLIGHT_FIRST = "takeoff";
export const FLIGHT_LAST = "land";

/** The shortest text that can carry each field; anything shorter says nothing. */
const MIN = Object.freeze({ sha: 7, appVersion: 3, flightId: 4, outcome: 10, interruption: 10, reviewer: 2 });

/** Values that look filled in and say nothing. */
const PLACEHOLDERS = new Set(["n/a", "na", "none", "null", "undefined", "todo", "tbd", "-", "--", "?", "...", "placeholder", "xxx", "nil", "empty", "same as before", "done"]);

/** An affirmative, measured result either states one of these or it is not one. */
const AFFIRMED = /\b(ok|pass|passed|passes|success|successful|succeeded|matched|matches|match|verified|confirmed|expected|unchanged|equal|equals|same|released|works|worked)\b/;

/** Words that contradict `verified` wherever they appear in a counted row. */
const FAILED = /\b(fail|fails|failed|failing|failure|fallo|falló|falla|mismatch|mismatched|error|errors|broken|crash|crashed|refused|denied|timeout|unexpected|wrong|incorrect|missing|absent|no effect|nothing happened|unclear|uncertain|unknown)\b/;

/** The IDE product key a member flies as: the colour table is keyed by IDE, not by member. */
export const ideKeyOf = (member) => targetFor({ agent: member })?.id ?? null;

/** The pointer colour of a member, resolved through its IDE product key. */
export const colourOfMember = (member) => {
  const key = ideKeyOf(member);
  return key ? colourOf(key) : null;
};

/** `member/scenario` for all 44 targets: 11 by 4. */
export const targetIds = () => MEMBERS.flatMap((member) => SCENARIOS.map((scenario) => `${member}/${scenario}`));

/** The 44 rows with nothing filled in: no run, no result, no reviewer. */
export const blankMatrix = () =>
  MEMBERS.flatMap((member) => SCENARIOS.map((scenario) => ({ id: `${member}/${scenario}`, member, scenario, status: "pending" })));

/**
 * A complete record for the validator's own tests. Nothing here is a recorded
 * run: the flight ids say `fixture-` and no document lists them as results.
 */
export function realRecord(member, scenario, more = {}) {
  return {
    id: `${member}/${scenario}`,
    member,
    scenario,
    status: "verified",
    kind: REAL_KIND,
    sha: "c4b9719",
    appVersion: "77.0.3865.120",
    flightId: `fixture-${member}-${scenario}`,
    events: ["takeoff", "approach", "press", "settled", "land"],
    outcome: "ok: before and after compared in the disposable scene, state matched the expected transfer",
    interruption: "ok: Stop mid-gesture, zero presses after the stop, held input released",
    reviewer: member === "codex" ? "antigravity" : "codex",
    ...more,
  };
}

const empty = (v) => v === undefined || v === null || (typeof v === "string" && v.trim() === "") || (Array.isArray(v) && v.length === 0);
const COMMIT = /^[0-9a-f]{7,40}$/i;
const FLIGHT = /^[0-9A-Za-z][0-9A-Za-z._:-]{3,}$/;
const TOKEN = /^[\p{L}\p{N}][\p{L}\p{N} _.-]*$/u;
const flat = (v) => String(v ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/_+/g, " ").toLowerCase();
const isPlaceholder = (v) => PLACEHOLDERS.has(String(v ?? "").trim().toLowerCase());
/** Lowercase letters only, so `take-off` and `takeoff` are the same event. */
const stageOf = (event) => String(event ?? "").toLowerCase().replace(/[^a-z]/g, "");
/** A row that carries a run has something to review, even when it doesn't count. */
const carriesRun = (row) => REQUIRED.some((field) => !empty(row[field]));

/** Why this event list cannot be the ordered record of a real flight, or null. */
function eventsProblem(events) {
  if (!Array.isArray(events)) return "events:malformed";
  if (!events.every((e) => typeof e === "string" && e.trim().length >= 3 && TOKEN.test(e.trim()))) return "events:malformed";
  if (events.length < 3) return "events:too_few";
  if (events.some((e) => FAILED.test(flat(e)))) return "events:contradicts_verified";
  const stages = events.map(stageOf);
  if (stages[0] !== FLIGHT_FIRST || stages[stages.length - 1] !== FLIGHT_LAST) return "events:order";
  // The flight opens once and closes once, so nothing of either repeats inside.
  if (stages.slice(1, -1).some((s) => s === FLIGHT_FIRST || s === FLIGHT_LAST)) return "events:order";
  return null;
}

/** Why this measured outcome is not an affirmative result, or null. */
function verdictProblem(field, value) {
  const raw = String(value ?? "").trim();
  const text = flat(raw);
  if (FAILED.test(text)) return `${field}:contradicts_verified`;
  if (raw.length < MIN[field]) return `thin:${field}`;
  if (!AFFIRMED.test(text)) return `${field}:not_affirmative`;
  return null;
}

/**
 * Which of the 44 records count.
 *
 * Returns the verified ids, what is still missing, how many rows sit in each
 * state, and one problem per reason a row was refused.
 */
export function validateEvidence(records = []) {
  const rows = (Array.isArray(records) ? records : []).filter((row) => row && typeof row === "object");
  const problems = [];
  const verified = [];
  const byStatus = {};
  const present = new Set();

  // A state only says where a row stands; it never adds a reason by itself.
  for (const row of rows) {
    if (typeof row.status === "string" && STATUSES.includes(row.status)) byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
  }

  // A target recorded twice is not two results, and neither copy counts.
  const perTarget = new Map();
  for (const row of rows) {
    const id = `${row.member}/${row.scenario}`;
    perTarget.set(id, [...(perTarget.get(id) ?? []), row]);
  }
  const doubled = new Set([...perTarget].filter(([, list]) => list.length > 1).map(([id]) => id));
  for (const id of doubled) problems.push({ id, reason: "duplicate_target" });

  // The same flight cannot be the evidence for two different targets.
  const perFlight = new Map();
  for (const row of rows) {
    if (empty(row.flightId)) continue;
    perFlight.set(row.flightId, [...(perFlight.get(row.flightId) ?? []), `${row.member}/${row.scenario}`]);
  }
  for (const [flightId, ids] of perFlight) if (new Set(ids).size > 1) problems.push({ id: ids[0], ids: [...new Set(ids)], flight: flightId, reason: "duplicate_flight" });

  for (const row of rows) {
    const id = `${row.member}/${row.scenario}`;
    const known = MEMBERS.includes(row.member) && SCENARIOS.includes(row.scenario);
    if (known) present.add(id);
    if (doubled.has(id)) continue;
    if (!MEMBERS.includes(row.member)) {
      problems.push({ id, reason: "not_a_member" });
      continue;
    }
    if (!SCENARIOS.includes(row.scenario)) {
      problems.push({ id, reason: "unknown_scenario" });
      continue;
    }
    if (perFlight.get(row.flightId)?.length > 1 && new Set(perFlight.get(row.flightId)).size > 1) continue;

    if (row.status === "verified") {
      // Explicit real evidence: a mock, a simulation or an unstated kind is not a run.
      if (row.kind !== REAL_KIND) {
        problems.push({ id, reason: `kind:${row.kind === undefined || row.kind === null || row.kind === "" ? "missing" : row.kind}` });
        continue;
      }
      if (row.simulated === true || row.synthetic === true || row.mock === true || row.fixture === true) {
        problems.push({ id, reason: "simulated" });
        continue;
      }
      const missing = REQUIRED.find((field) => empty(row[field]));
      if (missing) {
        problems.push({ id, reason: `missing:${missing}` });
        continue;
      }
      const placeholder = REQUIRED.find((field) => field !== "events" && isPlaceholder(row[field]));
      if (placeholder) {
        problems.push({ id, reason: `placeholder:${placeholder}` });
        continue;
      }
      if (!COMMIT.test(String(row.sha).trim())) {
        problems.push({ id, reason: "bad_sha" });
        continue;
      }
      if (!FLIGHT.test(String(row.flightId).trim())) {
        problems.push({ id, reason: "bad_flightId" });
        continue;
      }
      if (!/\d/.test(String(row.appVersion))) {
        problems.push({ id, reason: "bad_appVersion" });
        continue;
      }
      if (String(row.reviewer).trim().length < MIN.reviewer) {
        problems.push({ id, reason: "thin:reviewer" });
        continue;
      }
      // Recorded, malformed or out-of-order flight events are not an event order.
      const events = eventsProblem(row.events);
      if (events) {
        problems.push({ id, reason: events });
        continue;
      }
      // A successful API return is not a result: both claims must be affirmative.
      const outcome = verdictProblem("outcome", row.outcome);
      if (outcome) {
        problems.push({ id, reason: outcome });
        continue;
      }
      const interruption = verdictProblem("interruption", row.interruption);
      if (interruption) {
        problems.push({ id, reason: interruption });
        continue;
      }
      if (String(row.reviewer).trim() === String(row.member).trim()) {
        problems.push({ id, reason: "reviewer_is_the_member" });
        continue;
      }
      if (!MEMBERS.includes(String(row.reviewer).trim())) {
        problems.push({ id, reason: "reviewer_not_a_member" });
        continue;
      }
      verified.push(id);
      continue;
    }

    // Not verified: honest only while it claims nothing. A recorded run that
    // isn't verified is named, so nobody reads it as a pass.
    if (!STATUSES.includes(row.status) || carriesRun(row)) problems.push({ id, reason: `status:${row.status}` });
  }

  return {
    targets: targetIds().length,
    counted: verified.length,
    verified,
    missing: targetIds().filter((id) => !present.has(id)),
    byStatus,
    problems,
  };
}
