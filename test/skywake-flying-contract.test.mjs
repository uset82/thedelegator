import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeOff, skywakeFlights, stopFlight } from "../lib/skywake/engine.mjs";
import { TARGETS } from "../lib/skywake/targets.mjs";
import { neverWindow } from "../lib/skywake/rules.mjs";

function fixture(t) {
  const repoRoot = mkdtempSync(join(tmpdir(), "skywake-fleet-"));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const ctx = { repoRoot };
  const jobs = [];
  const hands = { async ask(job) {
    jobs.push(job);
    return { ok: true, flew: true, did: true, at: [100, 100] };
  } };
  function start(ide, window = ide) {
    return takeOff(ctx, hands, { key: ide, agent: ide, ide, label: TARGETS[ide].label,
      win: { window, program: "fixture", title: "Test scene" }, why: "Verify pointer routing" });
  }
  return { ctx, jobs, start };
}

test("FS-01: independent pointers, leases and Stop on the simulated desktop", async t => {
  const { ctx, start, jobs } = fixture(t);
  const ids = Object.keys(TARGETS);
  const flights = ids.map(ide => start(ide));
  assert.equal(skywakeFlights(ctx).now.length, ids.length);
  assert.ok(start(ids[0], "different").busy);
  for (const f of flights) await f.step({ do: "click" });
  assert.equal(new Set(jobs.map(j => j.pointer.fill)).size, ids.length);
  for (const [i, job] of jobs.entries()) {
    assert.equal(job.window, ids[i]);
    assert.equal(job.pointer.label, TARGETS[ids[i]].label);
    assert.equal(job.pointer.fill, flights[i].flight.colour);
    assert.ok(job.pointer.tail.dots && job.pointer.ripple.ms);
  }
  assert.equal(stopFlight(ctx, { flight: flights[0].flight.flight }).stopped, 1);
  assert.equal((await flights[0].step({ do: "click" })).reason, "stopped");
  assert.equal(jobs.length, ids.length);
  assert.equal((await flights[1].step({ do: "click" })).ok, true);
  flights[0].land({ ok: false, reason: "stopped" });
  assert.ok(start(ids[0], ids[1]).busy);
  assert.equal(stopFlight(ctx, { all: true }).stopped, ids.length - 1);
  for (const f of flights.slice(1)) {
    assert.equal((await f.step({ do: "click" })).reason, "stopped");
    f.land({ ok: false, reason: "stopped" });
  }
  assert.equal(jobs.length, ids.length + 1);
  assert.deepEqual(skywakeFlights(ctx).now, []);
});

test("FS-01: a matching tab title never grants access to the IDE window", () => {
  assert.ok(neverWindow({ program: "ChatGPT", title: "SkyWake · Vuelo visible" }));
});

test("FS-01: every declared IDE has four distinct acceptance cases", () => {
  const doc = readFileSync(new URL("../docs/skywake-flying.md", import.meta.url), "utf8");
  const { agents, scenarios } = JSON.parse(doc.match(/\x60{3}json\r?\n([^]*?)\r?\n\x60{3}/)[1]);
  assert.equal(agents.length, 11);
  assert.deepEqual(scenarios, ["scene", "blender", "arm", "webots"]);
  assert.equal(new Set(agents.flatMap(a => scenarios.map(s => a + "/" + s))).size, 44);
});
