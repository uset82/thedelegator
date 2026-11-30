import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexUsageSample } from "../lib/connectors/codex-app-server.mjs";
import { attributeUsage, describeUsage, intervalRate, readUsageSamples, recordUsageSample, REPORTING } from "../lib/usage.mjs";

const T0 = Date.parse("2026-11-30T14:00:00Z");
const at = (s) => new Date(T0 + s * 1000).toISOString();
const cumulative = (out, s, extra = {}) => ({
  agent: "codex",
  streamId: "thread-A",
  turnId: "turn-1",
  scope: "session",
  kind: "cumulative",
  ts: at(s),
  outputTokens: out,
  ...extra,
});

test("a running total 100 → 130 → 130 → 160 with base 100 adds 60, not 120", () => {
  const samples = [cumulative(100, 0), cumulative(130, 10), cumulative(130, 20), cumulative(160, 30)];
  const a = attributeUsage(samples, { bases: { "thread-A": { outputTokens: 100 } } });
  assert.equal(a.totals.outputTokens, 60);
  assert.equal(a.coverage, "complete");
  assert.equal(a.samples, 4);
});

test("a new session starts from its own zero and never inherits the previous balance", () => {
  const samples = [
    cumulative(100, 0),
    cumulative(160, 10),
    cumulative(20, 20, { streamId: "thread-B", newStream: true }),
    cumulative(50, 30, { streamId: "thread-B" }),
  ];
  const a = attributeUsage(samples, { bases: { "thread-A": { outputTokens: 100 } } });
  assert.equal(a.totals.outputTokens, 60 + 50);
  assert.equal(a.streams, 2);
});

test("a counter that goes down starts a new segment instead of going negative", () => {
  const a = attributeUsage([cumulative(100, 0), cumulative(150, 10), cumulative(30, 20), cumulative(45, 30)], { bases: { "thread-A": { outputTokens: 100 } } });
  assert.equal(a.totals.outputTokens, 50 + 30 + 15);
  assert.equal(a.resets, 1);
});

test("history from before the task is not the task's: the base comes from total − last, or the result is partial", () => {
  // Codex reports total 1500/320 with last call 500/120: the thread held 1000/200 before.
  const withHint = codexUsageSample({
    agent: "codex",
    notification: { threadId: "thread-A", turnId: "turn-1", total: { inputTokens: 1500, outputTokens: 320 }, last: { inputTokens: 500, outputTokens: 120 } },
    now: at(0),
  });
  const next = codexUsageSample({
    agent: "codex",
    notification: { threadId: "thread-A", turnId: "turn-1", total: { inputTokens: 2100, outputTokens: 440 }, last: { inputTokens: 600, outputTokens: 120 } },
    now: at(15),
  });
  assert.deepEqual(withHint.previous, { inputTokens: 1000, outputTokens: 200 });
  const known = attributeUsage([withHint, next], { turnId: "turn-1" });
  assert.equal(known.coverage, "complete");
  assert.equal(known.totals.inputTokens, 1100);
  assert.equal(known.totals.outputTokens, 240);

  const { previous, ...noHint } = withHint;
  const partial = attributeUsage([noHint, next], { turnId: "turn-1" });
  assert.equal(partial.coverage, "partial", "without a base the first sample's history cannot be split off");
  assert.equal(partial.totals.outputTokens, 120, "only what was seen to happen counts");
});

test("only samples of the task's own turn are attributed to it", () => {
  const other = cumulative(900, 5, { turnId: "turn-0" });
  const a = attributeUsage([other, cumulative(1000, 10, { previous: { outputTokens: 950 } }), cumulative(1100, 20)], { turnId: "turn-1" });
  assert.equal(a.totals.outputTokens, 150);
});

test("a delta sample delivered twice with the same id adds nothing", () => {
  const d = { agent: "claude", scope: "call", kind: "delta", sampleId: "s1", ts: at(0), inputTokens: 10, outputTokens: 5 };
  const a = attributeUsage([d, { ...d }, { ...d, sampleId: "s2", ts: at(1) }]);
  assert.equal(a.totals.outputTokens, 10);
  assert.equal(a.samples, 2);
});

test("a rate needs two samples of one turn: 120 → 240 output tokens 30 s apart is 240/min over the last 30 s", () => {
  const rate = intervalRate([cumulative(120, 0), cumulative(240, 30)], { turnId: "turn-1" });
  assert.deepEqual({ perMinute: rate.perMinute, windowMs: rate.windowMs }, { perMinute: 240, windowMs: 30_000 });
  const line = describeUsage({ reporting: REPORTING.LIVE, attribution: attributeUsage([cumulative(120, 0, { previous: { outputTokens: 0 } }), cumulative(240, 30)]), rate, connector: "codex-app-server" });
  assert.match(line.detail, /240 output tokens\/min over the last 30 s/);

  assert.equal(intervalRate([cumulative(120, 0), cumulative(240, 0.2)], { turnId: "turn-1" }), null, "200 ms apart is a burst, not a rate");
  assert.equal(intervalRate([cumulative(120, 0)], { turnId: "turn-1" }), null);
  assert.equal(
    intervalRate([cumulative(120, 0, { turnId: "turn-1" }), cumulative(240, 600, { turnId: "turn-2" })], { turnId: "turn-2" }),
    null,
    "samples of different turns are never paired, so a review wait never enters a rate",
  );
});

test("no data is not zero, and an IDE that reports at the end says so while the turn runs", () => {
  const none = describeUsage({ reporting: REPORTING.NONE });
  assert.equal(none.label, "No data");
  assert.doesNotMatch(none.label, /\b0\b/);
  assert.equal(describeUsage({ reporting: REPORTING.FINAL, running: true }).label, "This IDE reports at the end");
  const partial = describeUsage({ reporting: REPORTING.LIVE, attribution: { coverage: "partial", totals: { inputTokens: 10, outputTokens: 4 }, lastAt: at(0) } });
  assert.match(partial.detail, /Partial since connection/);
});

test("a late final total updates the summary and nothing else", () => {
  const early = [cumulative(150, 0, { previous: { outputTokens: 100 } })];
  const late = [...early, cumulative(210, 300, { final: true })];
  assert.equal(attributeUsage(early).totals.outputTokens, 50);
  const after = attributeUsage(late);
  assert.equal(after.totals.outputTokens, 110);
  assert.equal(after.final, true);
});

test("only ids, timestamps, scope, source and counters are stored", () => {
  const root = mkdtempSync(join(tmpdir(), "delegator-usage-"));
  try {
    recordUsageSample({
      repoRoot: root,
      sample: {
        ...cumulative(10, 0),
        prompt: "SECRET PLAN",
        response: "the reply text",
        apiKey: "sk-ant-should-never-land",
        previous: { outputTokens: 0, text: "nope" },
      },
    });
    const raw = readFileSync(join(root, ".delegator", "usage", "codex.jsonl"), "utf8");
    assert.doesNotMatch(raw, /SECRET PLAN|reply text|sk-ant|nope/);
    assert.equal(readUsageSamples({ repoRoot: root, agent: "codex" })[0].outputTokens, 10);
    assert.throws(() => recordUsageSample({ repoRoot: root, sample: { agent: "codex", ts: at(0), outputTokens: 1 } }), /scope/);
    assert.throws(() => recordUsageSample({ repoRoot: root, sample: { agent: "codex", ts: at(0), scope: "session", kind: "cumulative", outputTokens: 1 } }), /stream/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
