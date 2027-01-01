/**
 * FS-06 — the 44 acceptance targets of docs/skywake-flying.md and the validator
 * that decides which evidence counts.
 *
 * This file records nothing. A row counts only when a real run filled every
 * field and somebody else reviewed it (docs/skywake-flying.md:41). Missing,
 * duplicated, failed, simulated, blocked or omitted evidence never counts, and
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
    kind: "real",
    sha: "c4b9719",
    appVersion: "77.0.3865.120",
    flightId: `fixture-${member}-${scenario}`,
    events: ["takeoff", "approach", "press", "settled", "land"],
    outcome: "before and after compared in the disposable scene",
    interruption: "Stop mid-gesture: zero presses after the stop, held input released",
    reviewer: member === "codex" ? "antigravity" : "codex",
    ...more,
  };
}

const empty = (v) => v === undefined || v === null || (typeof v === "string" && v.trim() === "") || (Array.isArray(v) && v.length === 0);
const COMMIT = /^[0-9a-f]{7,40}$/i;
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
      if (row.kind === "simulated") {
        problems.push({ id, reason: "simulated" });
        continue;
      }
      const missing = REQUIRED.find((field) => empty(row[field]));
      if (missing) {
        problems.push({ id, reason: `missing:${missing}` });
        continue;
      }
      if (!COMMIT.test(String(row.sha).trim())) {
        problems.push({ id, reason: "bad_sha" });
        continue;
      }
      if (!Array.isArray(row.events) || row.events.length < 3) {
        problems.push({ id, reason: "bad:events" });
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
