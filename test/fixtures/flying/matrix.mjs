/**
 * FS-06 — the 44 acceptance targets of docs/skywake-flying.md and the validator
 * that decides which evidence counts.
 *
 * This file records nothing. A row counts only when a real run left structured
 * evidence — a flight with a dispatched action, an observed change, an explicit
 * release and a clean landing, an outcome whose observed state equals the
 * expected one, and a separately recorded cancellation with zero input after
 * Stop — and somebody else reviewed it (docs/skywake-flying.md:41).
 *
 * Nothing here reads English prose. A sentence that sounds like success is not
 * evidence: `outcome: { expected, observed }` is compared field by field, the
 * action and the release are booleans in the event list, and the cancellation
 * is its own record validated by `validateCancellation`.
 */

import { colourOf } from "../../../lib/skywake/pointer.mjs";
import { targetFor } from "../../../lib/skywake/targets.mjs";

/** The roster, in the order the contract publishes it. */
export const MEMBERS = Object.freeze(["antigravity", "claude", "workbuddy", "deepseek", "opencode", "zcode", "grok", "vsc", "stepcode", "codex", "kavun"]);
export const SCENARIOS = Object.freeze(["scene", "blender", "arm", "webots"]);

/** Every state a row may be in. Only `verified` counts toward the 44. */
export const STATUSES = Object.freeze(["pending", "blocked", "omitted", "failed", "simulated", "verified"]);

/** The mouse buttons a flight may hold; a release lets go exactly the one that was pressed. */
export const BUTTONS = Object.freeze(["left", "middle", "right"]);

/** The only kind of evidence that can count: a real run, never a mock or a simulation. */
export const REAL_KIND = "real";

/**
 * The events of a flight that let itself land. A cancelled flight is not one of
 * these: it lives in the row's `cancellation` record, validated on its own.
 */
export const EVENT_TYPES = Object.freeze(["takeoff", "approach", "press", "applied", "release", "land"]);

/** What a verified record has to carry, besides member, scenario and status. */
export const REQUIRED = Object.freeze(["sha", "appVersion", "flightId", "flight", "outcome", "cancellation", "reviewer"]);

/** The minimum text that can carry a field; anything shorter says nothing. */
const MIN = Object.freeze({ sha: 7, appVersion: 3, flightId: 4, reviewer: 2 });

/** Values that look filled in and say nothing. */
const PLACEHOLDERS = new Set(["n/a", "na", "none", "null", "undefined", "todo", "tbd", "-", "--", "?", "...", "placeholder", "xxx", "nil", "empty"]);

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
    flight: [
      { type: "takeoff", at: 0 },
      { type: "approach", at: 320 },
      { type: "press", at: 400, on: 3, button: "left", dispatched: true },
      { type: "applied", at: 480, changed: true, observed: "object moved to B" },
      { type: "release", at: 520, released: true, buttons: ["left"] },
      { type: "land", at: 700 },
    ],
    outcome: {
      expected: { object: "B", gripper: "open", rested: true },
      observed: { object: "B", gripper: "open", rested: true },
    },
    cancellation: {
      cancelled: true,
      stopAt: 1200,
      pressesBeforeStop: 2,
      pressesAfterStop: 0,
      released: true,
      releaseEvidence: "helper ack: left button up before exit",
    },
    reviewer: member === "codex" ? "antigravity" : "codex",
    ...more,
  };
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const empty = (v) => v === undefined || v === null || (typeof v === "string" && v.trim() === "") || (Array.isArray(v) && v.length === 0);
const COMMIT = /^[0-9a-f]{7,40}$/i;
const FLIGHT = /^[0-9A-Za-z][0-9A-Za-z._:-]{3,}$/;
const isPlaceholder = (v) => PLACEHOLDERS.has(String(v ?? "").trim().toLowerCase());

/** Stable text of a value, so two objects are equal by their data and not by key order. */
function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (isPlainObject(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`;
  if (typeof v === "number") return Number.isFinite(v) ? JSON.stringify(v) : "null";
  if (v === undefined) return "null";
  return JSON.stringify(v);
}

/** Leaf values of a state: strings, finite numbers, booleans and null only. */
function leavesAreData(v, depth = 0) {
  if (depth > 4) return false;
  if (v === null || typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) return v.every((item) => leavesAreData(item, depth + 1));
  if (isPlainObject(v)) return Object.values(v).every((item) => leavesAreData(item, depth + 1));
  return false;
}

/**
 * The outcome of the run: an expected state and an observed one, compared as
 * data. A sentence that says it worked is not an outcome.
 */
function outcomeProblem(outcome) {
  if (!isPlainObject(outcome) || !isPlainObject(outcome.expected) || !isPlainObject(outcome.observed)) return "outcome:unstructured";
  if (Object.keys(outcome.expected).length === 0 || Object.keys(outcome.observed).length === 0) return "outcome:empty";
  if (!leavesAreData(outcome.expected) || !leavesAreData(outcome.observed)) return "outcome:unstructured";
  if (canon(outcome.expected) !== canon(outcome.observed)) return "outcome:mismatch";
  return null;
}

/**
 * The events of the flight that let itself land.
 *
 * The sequence is a grammar, not a set: `takeoff`, any number of `approach`,
 * then one or more action pairs `press` → `applied` → `release`, then `land`.
 * Every press declares the button it holds (`left`, `middle` or `right`) and
 * must be dispatched; the release that follows must let that same button go and
 * nothing else; nothing may still be held when the flight lands. A cancelled
 * flight is not one of these: it lives in the row's `cancellation` record.
 */
function flightProblem(flight) {
  if (!Array.isArray(flight)) return "flight:malformed";
  for (const event of flight) {
    if (!isPlainObject(event) || typeof event.type !== "string" || !EVENT_TYPES.includes(event.type)) return "flight:malformed";
    if (typeof event.at !== "number" || !Number.isFinite(event.at) || event.at < 0) return "flight:malformed";
  }
  if (flight.length < 5) return "flight:too_few";
  for (let i = 1; i < flight.length; i++) if (flight[i].at < flight[i - 1].at) return "flight:order";
  const types = flight.map((event) => event.type);
  if (types[0] !== "takeoff" || types[types.length - 1] !== "land") return "flight:order";

  let actions = 0;
  let held = null; // the button this press holds until its own release lets it go
  let awaiting = null; // "applied" or "release": what the last press still needs
  const inner = flight.slice(1, -1);
  for (const [i, event] of inner.entries()) {
    if (event.type === "takeoff" || event.type === "land") return "flight:order";
    if (event.type === "approach") {
      if (actions > 0 || awaiting) return "flight:order";
      continue;
    }
    if (event.type === "press") {
      if (awaiting) return "flight:order"; // the previous press has not finished its pair
      if (event.dispatched !== true) return "flight:no_action"; // a press that never went out is not an action
      if (!BUTTONS.includes(event.button)) return "flight:malformed";
      held = event.button;
      awaiting = "applied";
      actions += 1;
      continue;
    }
    if (event.type === "applied") {
      if (awaiting === "release") return "flight:order"; // applied after its release: the sequence is press, applied, release
      if (awaiting !== "applied") return "flight:no_action"; // a change with no press to cause it
      if (event.changed !== true) return "flight:no_observed_change";
      awaiting = "release";
      continue;
    }
    if (event.type === "release") {
      if (awaiting === "applied") {
        // Released before the change was ever observed.
        const appliedLater = inner.slice(i + 1).some((later) => later.type === "applied" && later.changed === true);
        return appliedLater ? "flight:order" : "flight:no_observed_change";
      }
      if (awaiting !== "release") return "flight:order"; // a release with nothing held
      if (event.released !== true) return "flight:not_released";
      const said = Array.isArray(event.buttons) ? [...new Set(event.buttons)].sort().join(",") : null;
      if (said === null || said !== held) return "flight:mismatched_release"; // lets go another button, or none
      held = null;
      awaiting = null;
      continue;
    }
  }

  if (actions === 0) return "flight:no_action";
  // Landing with a button still held, or a pair that never closed, leaves a key down.
  if (awaiting || held) return "flight:not_released";
  return null;
}

/**
 * The cancellation record, validated on its own so a stop result and a landed
 * result are never confused. A cancellation counts only when the flight really
 * was stopped, nothing was pressed after Stop, and the held input was released
 * with evidence of it.
 */
export function validateCancellation(cancellation) {
  if (!isPlainObject(cancellation)) return ["cancellation:malformed"];
  const problems = [];
  if (cancellation.cancelled !== true) problems.push("cancellation:not_cancelled");
  if (typeof cancellation.stopAt !== "number" || !Number.isFinite(cancellation.stopAt) || cancellation.stopAt <= 0) problems.push("cancellation:no_stop_time");
  if (!Number.isInteger(cancellation.pressesBeforeStop) || cancellation.pressesBeforeStop < 0) problems.push("cancellation:bad_presses_before");
  if (cancellation.pressesAfterStop !== 0) problems.push("cancellation:input_after_stop");
  if (cancellation.released !== true) problems.push("cancellation:not_released");
  if (typeof cancellation.releaseEvidence !== "string" || cancellation.releaseEvidence.trim().length < 6) problems.push("cancellation:no_release_evidence");
  return problems;
}

/** A row that carries a run has something to review, even when it doesn't count. */
const carriesRun = (row) => REQUIRED.some((field) => !empty(row[field]));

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
  for (const [flightId, ids] of perFlight) {
    if (new Set(ids).size > 1) problems.push({ id: ids[0], ids: [...new Set(ids)], flight: flightId, reason: "duplicate_flight" });
  }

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
        problems.push({ id, reason: `kind:${empty(row.kind) ? "missing" : row.kind}` });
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
      const placeholder = REQUIRED.find((field) => field !== "flight" && field !== "outcome" && field !== "cancellation" && isPlaceholder(row[field]));
      if (placeholder) {
        problems.push({ id, reason: `placeholder:${placeholder}` });
        continue;
      }
      const thin = ["sha", "appVersion", "flightId", "reviewer"].find((field) => String(row[field]).trim().length < MIN[field]);
      if (thin) {
        problems.push({ id, reason: `thin:${thin}` });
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

      // Each part of the evidence is checked by its own rule; the first refusal wins.
      const flight = flightProblem(row.flight);
      if (flight) {
        problems.push({ id, reason: flight });
        continue;
      }
      const outcome = outcomeProblem(row.outcome);
      if (outcome) {
        problems.push({ id, reason: outcome });
        continue;
      }
      const cancellation = validateCancellation(row.cancellation)[0];
      if (cancellation) {
        problems.push({ id, reason: cancellation });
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
