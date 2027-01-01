/**
 * FS-06 — the evidence matrix and its validator.
 *
 * 11 members × 4 scenarios = 44 target records (docs/skywake-flying.md).
 * Nothing in this file records a real result: it proves that missing, duplicated,
 * blocked, omitted, failed or simulated evidence never counts toward the 44, and
 * that the results document only claims what the 44 rows actually say.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { colourOf } from "../lib/skywake/pointer.mjs";
import {
  MEMBERS,
  SCENARIOS,
  blankMatrix,
  ideKeyOf,
  realRecord,
  targetIds,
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
    for (const field of ["sha", "appVersion", "flightId", "events", "outcome", "interruption", "reviewer"]) assert.equal(row[field], undefined, `${row.id} carries no ${field}`);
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

test("FS-06: a verified row still needs a real run behind it, not a simulation", () => {
  const out = validateEvidence([{ ...realRecord("codex", "scene"), kind: "simulated" }]);
  assert.equal(out.counted, 0);
  assert.deepEqual(out.problems.map((p) => p.reason), ["simulated"]);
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
  for (const field of ["sha", "appVersion", "flightId", "events", "outcome", "interruption", "reviewer"]) {
    const row = { ...full };
    delete row[field];
    const out = validateEvidence([row]);
    assert.equal(out.counted, 0, `without ${field} it does not count`);
    assert.deepEqual(out.problems.map((p) => p.reason), [`missing:${field}`]);
  }
  assert.ok(full.events.length >= 3, "the event order is a sequence, not one word");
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
    const fields = ["sha", "appVersion", "flightId", "events", "outcome", "interruption", "reviewer"];
    const block = listed.split(`### ${id}`)[1].split(/^###\s/m)[0];
    for (const field of fields) assert.ok(new RegExp(`^\\s*-\\s*${field}:\\s*\\S`, "m").test(block), `${id} lists ${field}`);
    const reviewer = block.match(/^\s*-\s*reviewer:\s*(\S+)/m)[1];
    assert.notEqual(reviewer, member, `${id} was reviewed by somebody else`);
  }
  const tally = doc.match(/Verificados:\s*(\d+)\s*\/\s*44/);
  assert.ok(tally, "the document states the tally");
  assert.equal(Number(tally[1]), verifiedCells.length, "the tally is the number of verified cells");
});
