/**
 * FS-06 — the evidence matrix and its validator.
 *
 * 11 members × 4 scenarios = 44 target records (docs/skywake-flying.md).
 * Nothing in this file records a real result: it proves that missing, duplicated,
 * blocked, omitted, failed, mocked or simulated evidence never counts toward the
 * 44, that evidence is counted from structured data and never from English
 * prose, that a cancellation is validated on its own, and that the results
 * document only claims what the 44 rows actually say.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { colourOf } from "../lib/skywake/pointer.mjs";
import {
  EVENT_TYPES,
  MEMBERS,
  REQUIRED,
  SCENARIOS,
  blankMatrix,
  ideKeyOf,
  realRecord,
  targetIds,
  validateCancellation,
  validateEvidence,
} from "./fixtures/flying/matrix.mjs";

const RESULTS_DOC = new URL("../docs/skywake-results.md", import.meta.url);
const FLYING_DOC = new URL("../docs/skywake-flying.md", import.meta.url);

/** The roster the contract publishes, so the fixture can never drift from it. */
function contractRoster() {
  const doc = readFileSync(FLYING_DOC, "utf8");
  return JSON.parse(doc.match(/```json\r?\n([^]*?)\r?\n```/)[1]);
}

test("FS-06: the matrix is exactly the roster the contract lists, 11 by 4", () => {
  const { agents, scenarios } = contractRoster();
  assert.deepEqual(MEMBERS, agents);
  assert.deepEqual(SCENARIOS, scenarios);
  const ids = targetIds();
  assert.equal(ids.length, 44);
  assert.equal(new Set(ids).size, 44);
  for (const member of agents) for (const scenario of scenarios) assert.ok(ids.includes(`${member}/${scenario}`), `${member}/${scenario} is one of the 44`);
});

test("FS-06: no evidence at all counts zero and names all 44 as missing", () => {
  const out = validateEvidence([]);
  assert.equal(out.counted, 0);
  assert.deepEqual(out.verified, []);
  assert.equal(out.missing.length, 44);
  assert.deepEqual([...out.missing].sort(), [...targetIds()].sort());
});

test("FS-06: a blank matrix invents nothing", () => {
  const rows = blankMatrix();
  assert.equal(rows.length, 44);
  for (const row of rows) {
    assert.equal(row.status, "pending");
    for (const field of REQUIRED) assert.equal(row[field], undefined, `${row.id} carries no ${field}`);
  }
  const out = validateEvidence(rows);
  assert.equal(out.counted, 0);
  assert.equal(out.verified.length, 0);
  assert.deepEqual(out.problems, []);
});

test("FS-06: blocked, omitted, failed and simulated rows never count", () => {
  for (const status of ["pending", "blocked", "omitted", "failed", "simulated"]) {
    const row = { ...realRecord("codex", "scene"), status };
    const out = validateEvidence([row]);
    assert.equal(out.counted, 0, `${status} does not count`);
    assert.deepEqual(out.problems.map((p) => p.reason), [`status:${status}`]);
  }
});

test("FS-06: a verified row still needs a real run behind it, not a simulation or a mock", () => {
  for (const kind of ["simulated", "mock", "synthetic", "fixture-run", "", undefined]) {
    const out = validateEvidence([{ ...realRecord("codex", "scene"), kind }]);
    assert.equal(out.counted, 0, `kind ${JSON.stringify(kind)} is not real evidence`);
    assert.deepEqual(out.problems.map((p) => p.reason), [`kind:${kind === undefined || kind === "" ? "missing" : kind}`]);
  }
  for (const flag of ["simulated", "synthetic", "mock", "fixture"]) {
    const out = validateEvidence([{ ...realRecord("codex", "scene"), [flag]: true }]);
    assert.equal(out.counted, 0, `${flag}=true is not a real run`);
    assert.deepEqual(out.problems.map((p) => p.reason), ["simulated"]);
  }
});

test("FS-06: a duplicate member and scenario never counts twice", () => {
  const row = realRecord("claude", "arm");
  const out = validateEvidence([row, { ...row, flightId: "flight-claude-arm-2" }]);
  assert.equal(out.counted, 0);
  assert.deepEqual(out.problems.map((p) => p.reason), ["duplicate_target"]);
});

test("FS-06: the same flight id on two members never counts twice", () => {
  const one = realRecord("antigravity", "scene");
  const out = validateEvidence([one, { ...realRecord("zcode", "webots"), flightId: one.flightId }]);
  assert.equal(out.counted, 0);
  assert.deepEqual(out.problems.map((p) => p.reason), ["duplicate_flight"]);
});

test("FS-06: a verified row missing any recorded field does not count", () => {
  const full = realRecord("workbuddy", "blender");
  for (const field of REQUIRED) {
    const row = { ...full };
    delete row[field];
    const out = validateEvidence([row]);
    assert.equal(out.counted, 0, `without ${field} it does not count`);
    assert.deepEqual(out.problems.map((p) => p.reason), [`missing:${field}`]);
  }
  assert.ok(full.flight.length >= 5, "the flight is a sequence of events, not one word");
});

test("FS-06: the reviewer has to be somebody else", () => {
  const row = realRecord("grok", "scene");
  const out = validateEvidence([{ ...row, reviewer: row.member }]);
  assert.equal(out.counted, 0);
  assert.deepEqual(out.problems.map((p) => p.reason), ["reviewer_is_the_member"]);
});

test("FS-06: a product key is not a member and is never evidence", () => {
  for (const key of ["cursor", "claude_code", "dsh", "vscode"]) {
    const out = validateEvidence([{ ...realRecord("grok", "scene"), member: key, id: `${key}/scene` }]);
    assert.equal(out.counted, 0, `${key} is an IDE key, not a member`);
    assert.deepEqual(out.problems.map((p) => p.reason), ["not_a_member"]);
  }
});

test("FS-06: an unknown scenario is refused instead of becoming a 45th record", () => {
  const out = validateEvidence([{ ...realRecord("kavun", "scene"), scenario: "photoshop", id: "kavun/photoshop" }]);
  assert.equal(out.counted, 0);
  assert.deepEqual(out.problems.map((p) => p.reason), ["unknown_scenario"]);
});

test("FS-06: the short SHA of the run must be a commit, not a branch name", () => {
  for (const sha of ["develop", "", "xyz", "HEAD"]) {
    const out = validateEvidence([{ ...realRecord("vsc", "scene"), sha }]);
    assert.equal(out.counted, 0, `sha ${JSON.stringify(sha)} does not count`);
    assert.ok(out.problems.length >= 1);
  }
  assert.equal(validateEvidence([realRecord("vsc", "scene")]).counted, 1, "a real commit SHA does count");
});

test("FS-06: StepCode stays in the 44 as blocked and is never replaced by a substitute", () => {
  const rows = blankMatrix().map((row) => (row.member === "stepcode" ? { ...row, status: "blocked" } : row));
  assert.equal(rows.length, 44);
  assert.deepEqual(rows.map((r) => r.id), targetIds());
  assert.equal(rows.filter((r) => r.member === "stepcode").length, 4);
  const out = validateEvidence(rows);
  assert.equal(out.counted, 0);
  assert.deepEqual(out.byStatus, { pending: 40, blocked: 4 });
  // No other member gains a row to make up for it.
  assert.equal(rows.filter((r) => r.member !== "stepcode").length, 40);
});

test("FS-06: 44 counted results need 44 independent reviews, one per member and scenario", () => {
  const rows = MEMBERS.flatMap((member) => SCENARIOS.map((scenario) => realRecord(member, scenario)));
  assert.equal(rows.length, 44);
  const out = validateEvidence(rows);
  assert.equal(out.counted, 44);
  assert.deepEqual(out.problems, []);
  assert.deepEqual(out.missing, []);
  assert.deepEqual(out.byStatus, { verified: 44 });

  const oneSelfReviewed = rows.map((row, i) => (i === 7 ? { ...row, reviewer: row.member } : row));
  const short = validateEvidence(oneSelfReviewed);
  assert.equal(short.counted, 43);
  assert.equal(short.problems.length, 1);
});

test("FS-06: the 11 members resolve to 11 IDE product keys and 11 pointer colours", () => {
  const keys = MEMBERS.map((member) => ideKeyOf(member));
  assert.equal(new Set(keys).size, 11, `product keys: ${keys.join(", ")}`);
  assert.ok(!keys.includes("grok"), "grok flies as its real IDE key, not as the member name");
  const colours = keys.map((key) => colourOf(key));
  assert.equal(new Set(colours).size, 11, `colours: ${colours.join(", ")}`);
  assert.notEqual(colourOf(ideKeyOf("grok")), colourOf(ideKeyOf("kavun")), "grok and kavun never share a colour when the IDE key is used");
});

test("FS-06: the four probes Codex ran (null events, failed outcome, failed interruption, mock kind) all count zero", () => {
  const base = realRecord("codex", "scene");
  const probes = {
    "flight=[null,null,null]": { ...base, flight: [null, null, null] },
    "outcome='failed'": { ...base, outcome: "failed" },
    "cancellation='failed'": { ...base, cancellation: "failed" },
    "kind='mock'": { ...base, kind: "mock" },
  };
  for (const [name, row] of Object.entries(probes)) {
    const out = validateEvidence([row]);
    assert.equal(out.counted, 0, `${name} must not count`);
    assert.equal(out.verified.length, 0, `${name} is not verified`);
    assert.equal(out.problems.length, 1, `${name} names exactly one reason: ${JSON.stringify(out.problems)}`);
  }
  assert.deepEqual(
    Object.fromEntries(Object.entries(probes).map(([name, row]) => [name, validateEvidence([row]).problems[0].reason])),
    {
      "flight=[null,null,null]": "flight:malformed",
      "outcome='failed'": "outcome:unstructured",
      "cancellation='failed'": "cancellation:malformed",
      "kind='mock'": "kind:mock",
    },
  );
});

test("FS-06: the three prose probes Codex ran on 2010a4b count zero now (no keyword reading)", () => {
  const base = realRecord("codex", "scene");
  const probes = {
    "cancellation says 'button was never released'": { ...base, cancellation: "button was never released" },
    "outcome says 'object did not match expected position'": { ...base, outcome: "object did not match expected position" },
    "events are takeoff, cancelled, land": { ...base, flight: ["takeoff", "cancelled", "land"] },
  };
  const got = Object.fromEntries(Object.entries(probes).map(([name, row]) => [name, validateEvidence([row])]));
  for (const [name, out] of Object.entries(got)) {
    assert.equal(out.counted, 0, `${name} must not count`);
    assert.equal(out.problems.length, 1, `${name}: ${JSON.stringify(out.problems)}`);
  }
  assert.deepEqual(
    Object.fromEntries(Object.entries(got).map(([name, out]) => [name, out.problems[0].reason])),
    {
      "cancellation says 'button was never released'": "cancellation:malformed",
      "outcome says 'object did not match expected position'": "outcome:unstructured",
      "events are takeoff, cancelled, land": "flight:malformed",
    },
  );

  // Even a sentence that reads like success is not evidence: only data is.
  const praise = {
    ...base,
    outcome: "ok: everything matched the expected position perfectly",
    cancellation: "ok: button released, no presses after stop",
  };
  assert.equal(validateEvidence([praise]).counted, 0, "prose never counts, however affirmative it reads");
});

test("FS-06: the outcome is compared as data, so a mismatch never counts", () => {
  const base = realRecord("zcode", "arm");
  const cases = [
    [{ expected: { object: "B" }, observed: { object: "A" } }, "outcome:mismatch"],
    [{ expected: { object: "B", rested: true }, observed: { object: "B" } }, "outcome:mismatch"],
    [{ expected: { object: "B", rested: true }, observed: { object: "B", rested: false } }, "outcome:mismatch"],
    [{ expected: { n: 1 }, observed: { n: "1" } }, "outcome:mismatch"],
    [{ expected: {}, observed: {} }, "outcome:empty"],
    [{ expected: { a: 1 } }, "outcome:unstructured"],
    [{ observed: { a: 1 } }, "outcome:unstructured"],
    [[{ expected: { a: 1 }, observed: { a: 1 } }], "outcome:unstructured"],
    [{ expected: "ok", observed: "ok" }, "outcome:unstructured"],
    [{ expected: { a: Number.NaN }, observed: { a: Number.NaN } }, "outcome:unstructured"],
    [null, "missing:outcome"],
  ];
  for (const [outcome, reason] of cases) {
    const out = validateEvidence([{ ...base, outcome }]);
    assert.equal(out.counted, 0, `outcome ${JSON.stringify(outcome)} does not count`);
    assert.deepEqual(out.problems.map((p) => p.reason), [reason], JSON.stringify(outcome));
  }
  // Key order and nesting do not matter, the data does.
  for (const outcome of [
    { expected: { a: 1, b: "x" }, observed: { b: "x", a: 1 } },
    { expected: { cube: { at: [1, 2, 3], rot: 0 } }, observed: { cube: { rot: 0, at: [1, 2, 3] } } },
  ]) {
    assert.equal(validateEvidence([{ ...base, outcome }]).counted, 1, `outcome ${JSON.stringify(outcome)} counts`);
  }
});

test("FS-06: the flight needs a real action, an observed change and an explicit release before land", () => {
  const base = realRecord("claude", "scene");
  const press = (at, more = {}) => ({ type: "press", at, dispatched: true, button: "left", ...more });
  const applied = (at, more = {}) => ({ type: "applied", at, changed: true, ...more });
  const release = (at, more = {}) => ({ type: "release", at, released: true, buttons: ["left"], ...more });
  const takeoff = { type: "takeoff", at: 0 };
  const approach = { type: "approach", at: 10 };
  const land = (at = 900) => ({ type: "land", at });
  const cases = [
    [[takeoff], "flight:too_few"],
    ["takeoff,press,land", "flight:malformed"],
    [[takeoff, "press", land()], "flight:malformed"],
    // No action, no change observed, or no release: none of them is a landed flight.
    [[takeoff, approach, { type: "approach", at: 15 }, release(30), land()], "flight:order"],
    [[takeoff, approach, press(20), release(30), land()], "flight:no_observed_change"],
    [[takeoff, approach, press(20, { dispatched: false }), applied(30), release(40), land()], "flight:no_action"],
    [[takeoff, approach, applied(30), release(40), land()], "flight:no_action"],
    [[takeoff, approach, press(20), applied(30, { changed: false }), release(40), land()], "flight:no_observed_change"],
    [[takeoff, approach, press(20), applied(30), land()], "flight:not_released"],
    [[takeoff, approach, press(20), applied(30), release(40, { released: false }), land()], "flight:not_released"],
    // A cancelled flight is not a landed one: that belongs to the cancellation record.
    [[takeoff, { type: "cancelled", at: 10 }, land(50)], "flight:malformed"],
    // Order and clock.
    [[{ type: "approach", at: 0 }, press(10), applied(20), release(30), land(40)], "flight:order"],
    [[takeoff, press(10), applied(20), release(30), { type: "approach", at: 40 }], "flight:order"],
    [[takeoff, press(10), applied(20), release(30), { type: "takeoff", at: 35 }, land(40)], "flight:order"],
    [[takeoff, press(90), applied(20), release(30), land(95)], "flight:order"],
    [[{ type: "takeoff", at: "0" }, press(10), applied(20), release(30), land(40)], "flight:malformed"],
    [[takeoff, press(-1), applied(20), release(30), land(40)], "flight:malformed"],
    // The documented sequence is press -> applied -> release: swapping the last two is not a landed flight,
    // even when the clock still goes forward.
    [[takeoff, approach, press(20), release(30), applied(40), land()], "flight:order"],
    // A press must say which button it holds, and only a real button.
    [[takeoff, { type: "press", at: 20, dispatched: true }, applied(30), release(40), land()], "flight:malformed"],
    [[takeoff, press(20, { button: "pedal" }), applied(30), release(40), land()], "flight:malformed"],
    // The release must let go exactly the button that was pressed.
    [[takeoff, approach, press(20, { button: "left" }), applied(30), release(40, { buttons: ["right"] }), land()], "flight:mismatched_release"],
    [[takeoff, approach, press(20, { button: "left" }), applied(30), release(40, { buttons: ["left", "right"] }), land()], "flight:mismatched_release"],
    [[takeoff, approach, press(20, { button: "left" }), applied(30), release(40, { buttons: [] }), land()], "flight:mismatched_release"],
    [[takeoff, approach, press(20, { button: "left" }), applied(30), { type: "release", at: 40, released: true }, land()], "flight:mismatched_release"],
    [[takeoff, approach, press(20, { button: "right" }), applied(30), release(40), land()], "flight:mismatched_release"],
    // Codex probe 1: a second press after the release, never released, before land.
    [[takeoff, approach, press(400), applied(480), release(520), press(699), land(700)], "flight:not_released"],
    // A press whose pair never closes, then another press: the order is broken.
    [[takeoff, approach, press(20), applied(30), press(40), applied(50), release(60), land()], "flight:order"],
    // A change announced twice for one press is not two changes.
    [[takeoff, approach, press(20), applied(30), applied(35), release(40), land()], "flight:order"],
  ];
  for (const [flight, reason] of cases) {
    const out = validateEvidence([{ ...base, flight }]);
    assert.equal(out.counted, 0, `flight ${JSON.stringify(flight)} does not count`);
    assert.deepEqual(out.problems.map((p) => p.reason), [reason], JSON.stringify(flight));
  }

  // Valid flights still count: a longer one, and repeated click pairs with their own
  // applied and release each time (a double click is two press/release pairs).
  const longer = [takeoff, { type: "approach", at: 300 }, { type: EVENT_TYPES[2], at: 340, dispatched: true, button: "left" }, applied(400), release(450), { type: "land", at: 600 }];
  assert.equal(validateEvidence([{ ...base, flight: longer }]).counted, 1);
  const doubleClick = [
    takeoff,
    approach,
    press(400, { button: "left" }),
    applied(480),
    release(520, { buttons: ["left"] }),
    press(560, { button: "left" }),
    applied(640),
    release(700, { buttons: ["left"] }),
    land(900),
  ];
  assert.equal(validateEvidence([{ ...base, flight: doubleClick }]).counted, 1, "a double click is two complete pairs");
  const rightButton = [takeoff, approach, press(400, { button: "right" }), applied(480), release(520, { buttons: ["right"] }), land(900)];
  assert.equal(validateEvidence([{ ...base, flight: rightButton }]).counted, 1, "the right button is a real button too");
});

test("FS-06: the cancellation record is validated on its own", () => {
  const good = realRecord("kavun", "scene").cancellation;
  assert.deepEqual(validateCancellation(good), []);

  const cases = [
    [null, ["cancellation:malformed"]],
    ["button was never released", ["cancellation:malformed"]],
    [{ ...good, cancelled: false }, ["cancellation:not_cancelled"]],
    [{ ...good, cancelled: undefined }, ["cancellation:not_cancelled"]],
    [{ ...good, stopAt: 0 }, ["cancellation:no_stop_time"]],
    [{ ...good, stopAt: "1200" }, ["cancellation:no_stop_time"]],
    [{ ...good, pressesBeforeStop: -1 }, ["cancellation:bad_presses_before"]],
    [{ ...good, pressesBeforeStop: 1.5 }, ["cancellation:bad_presses_before"]],
    [{ ...good, pressesAfterStop: 1 }, ["cancellation:input_after_stop"]],
    [{ ...good, pressesAfterStop: "0" }, ["cancellation:input_after_stop"]],
    [{ ...good, released: false }, ["cancellation:not_released"]],
    [{ ...good, released: "yes" }, ["cancellation:not_released"]],
    [{ ...good, releaseEvidence: "" }, ["cancellation:no_release_evidence"]],
    [{ ...good, releaseEvidence: "up" }, ["cancellation:no_release_evidence"]],
    [{ ...good, releaseEvidence: { ack: true } }, ["cancellation:no_release_evidence"]],
  ];
  for (const [cancellation, problems] of cases) {
    assert.deepEqual(validateCancellation(cancellation), problems, JSON.stringify(cancellation));
  }

  // A cancellation never stands in for the outcome: a verified row needs both.
  const base = realRecord("kavun", "scene");
  for (const [patch, reason] of [
    [{ pressesAfterStop: 2 }, "cancellation:input_after_stop"],
    [{ released: false }, "cancellation:not_released"],
    [{ releaseEvidence: "" }, "cancellation:no_release_evidence"],
    [{ cancelled: false }, "cancellation:not_cancelled"],
  ]) {
    const out = validateEvidence([{ ...base, cancellation: { ...base.cancellation, ...patch } }]);
    assert.equal(out.counted, 0, `cancellation ${JSON.stringify(patch)} does not count`);
    assert.deepEqual(out.problems.map((p) => p.reason), [reason], JSON.stringify(patch));
  }
});

test("FS-06: malformed identifiers and placeholders never count, even verified", () => {
  const cases = [
    [{ sha: "c4b971" }, "thin:sha"],
    [{ sha: "not a sha" }, "bad_sha"],
    [{ sha: "HEAD~1" }, "thin:sha"],
    [{ flightId: "a" }, "thin:flightId"],
    [{ flightId: "flight with spaces" }, "bad_flightId"],
    [{ flightId: "n/a" }, "placeholder:flightId"],
    [{ appVersion: "unknown" }, "bad_appVersion"],
    [{ appVersion: "n/a" }, "placeholder:appVersion"],
    [{ reviewer: "n/a" }, "placeholder:reviewer"],
    [{ reviewer: "" }, "missing:reviewer"],
    [{ reviewer: "cursor" }, "reviewer_not_a_member"],
    [{ outcome: null }, "missing:outcome"],
    [{ cancellation: undefined }, "missing:cancellation"],
    [{ flight: undefined }, "missing:flight"],
    [{ member: "codex", scenario: "scene", reviewer: "codex" }, "reviewer_is_the_member"],
  ];
  for (const [patch, reason] of cases) {
    const out = validateEvidence([{ ...realRecord("codex", "scene"), ...patch }]);
    assert.equal(out.counted, 0, `${JSON.stringify(patch)} does not count`);
    assert.deepEqual(out.problems.map((p) => p.reason), [reason], JSON.stringify(patch));
  }
});

test("FS-06: the results document lists the 44 rows and claims only what they say", () => {
  const doc = readFileSync(RESULTS_DOC, "utf8");
  const rows = doc
    .split(/\r?\n/)
    .filter((line) => /^\|\s*\d+\s*\|/.test(line))
    .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
  assert.equal(rows.length, 11, "one table row per member");
  const seen = [];
  for (const cells of rows) {
    const member = cells[1].replace(/`/g, "");
    assert.ok(MEMBERS.includes(member), `${member} is one of the 11 members`);
    assert.equal(cells.length, 8, "number, member, IDE key, colour and the four scenarios");
    for (const [i, scenario] of SCENARIOS.entries()) {
      const cell = cells[4 + i];
      const token = cell.split(/\s+/)[0];
      assert.ok([":white_check_mark:", "❌", "⛔", "⏭️", "◌", "·"].includes(token) || /pendiente|bloqueado|omitido|fallo|simulado|verificado/i.test(cell), `cell ${member}/${scenario} has a known state: ${cell}`);
      seen.push({ id: `${member}/${scenario}`, cell });
    }
  }
  assert.deepEqual(seen.map((s) => s.id), targetIds(), "the document lists the same 44 targets, in order");

  // A verified cell must be backed by a full record in the verified section.
  const verifiedCells = seen.filter((s) => /verificado/i.test(s.cell));
  const listed = doc.split(/^##\s+Resultados verificados\s*$/m)[1] ?? "";
  const records = [...listed.matchAll(/^###\s+([a-z]+\/[a-z]+)\s*$/gm)].map((m) => m[1]);
  assert.deepEqual(records.sort(), verifiedCells.map((c) => c.id).sort(), "every verified cell has its record and nothing else");
  for (const id of records) {
    const member = id.split("/")[0];
    const block = listed.split(`### ${id}`)[1].split(/^###\s/m)[0];
    for (const field of REQUIRED) assert.ok(new RegExp(`^\\s*-\\s*${field}:\\s*\\S`, "m").test(block), `${id} lists ${field}`);
    const reviewer = block.match(/^\s*-\s*reviewer:\s*(\S+)/m)[1];
    assert.notEqual(reviewer, member, `${id} was reviewed by somebody else`);
  }
  const tally = doc.match(/Verificados:\s*(\d+)\s*\/\s*44/);
  assert.ok(tally, "the document states the tally");
  assert.equal(Number(tally[1]), verifiedCells.length, "the tally is the number of verified cells");
});
