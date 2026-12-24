import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { syncDevice } from "../lib/device-sync.mjs";
import { initDevice, pairDevice, sealEnvelope, MAX_ENVELOPE } from "../lib/device-transport.mjs";
import { reservationCommand } from "../lib/device-reservations.mjs";
import { exportDeviceUsage } from "../lib/device-usage.mjs";
import { projectUsage, recordProjectUsage } from "../lib/project-usage.mjs";
import { noSqlite as skip } from "./helpers.mjs";

const grant = {
  taskId: "T-01", assignmentId: "msg_abc", revision: 1, deviceId: "laptop", agent: "codex",
  authorId: "dev1", branch: "feature/tensor", baseSha: "a".repeat(40),
  paths: ["src/tensor/**"], tests: ["node --test test/tensor.mjs"], prerequisitesConfirmed: true,
};

function fixture(t) {
  const parent = realpathSync(tmpdir());
  const base = mkdtempSync(join(parent, "delegator-test-sync-"));
  t.after(() => {
    assert.equal(dirname(realpathSync(base)), parent);
    rmSync(base, { recursive: true, maxRetries: 5 });
  });
  const project = "omai-engine", manifest = { project, agents: { codex: {} } };
  const ctx = (deviceId, peerId) => {
    const repoRoot = join(base, deviceId);
    return { repoRoot, dir: join(repoRoot, ".delegator", "devices", "identity"),
      deviceId, peerId, project, manifest };
  };
  const a = ctx("pc", "laptop"), b = ctx("laptop", "pc");
  const A = initDevice(a), B = initDevice(b);
  pairDevice({ dir: a.dir, card: B, fingerprint: B.fingerprint });
  pairDevice({ dir: b.dir, card: A, fingerprint: A.fingerprint });
  return { base, a, b };
}

function sample(ctx, n) {
  recordProjectUsage({ ...ctx, sample: {
    sampleId: "private-id" + n, streamId: "private-stream", scope: "call", taskId: "T-01",
    ts: new Date(1700000000000 + n * 1000).toISOString(), agent: "codex", kind: "delta",
    source: "api", inputTokens: 13, outputTokens: 7, cachedInputTokens: 5, reasoningOutputTokens: 2,
  } });
}

async function round(a, b) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const listener = syncDevice(b, "listen", { onListening: resolve });
  listener.catch(reject);
  return Promise.all([syncDevice(a, "sync", { port: await promise }), listener]);
}

test("loopback exchanges signed reservations and paginated usage with ACKs in both directions", { skip }, async t => {
  const { a, b } = fixture(t);
  const { reservationId } = await reservationCommand(a, "propose", grant);
  sample(a, 1); sample(a, 2); sample(b, 3);
  const [left, right] = await round({ ...a, limit: 1 }, b);
  assert.equal(right.importedEvents, 1);
  assert.equal(right.pending, 1);
  assert.equal(left.acknowledged, true);
  assert.equal(left.hasMore, true);
  assert.equal(right.hasMore, true);
  assert.equal(left.ackPending, true);
  assert.equal(right.recordedSamples, 1);
  assert.equal(left.recordedSamples, 1);
  assert.doesNotMatch(JSON.stringify([left, right]), /private|tensor|msg_abc|T-01|delegator/);
  await reservationCommand(b, "confirm", { reservationId });
  const [next, response] = await round(a, b);
  assert.equal(next.importedEvents, 1);
  assert.equal(response.acknowledged, true);
  assert.equal(next.hasMore, false);
  assert.equal(next.ackPending, false);
  assert.equal(response.importedEvents, 0);
  for (const { dir, ...ctx } of [a, b]) {
    assert.equal(projectUsage(ctx).totals.totalTokens, 60);
    assert.equal(exportDeviceUsage(ctx).events.length, 0);
    assert.equal((await reservationCommand(ctx, "status")).reservations[0].state, "confirmed");
  }
});

test("offline export is exclusive, file replays fail and freshly sealed retries are idempotent", { skip }, async t => {
  const { base, a, b } = fixture(t);
  sample(a, 1);
  await reservationCommand(a, "propose", grant);
  const file = join(base, "sealed"), retry = join(base, "retry"), reply = join(base, "ack");
  const sent = await syncDevice(a, "export", { out: file });
  assert.equal(sent.sentSamples, 1);
  assert.equal(sent.ackPending, true);
  assert.doesNotMatch(readFileSync(file, "utf8"), /private|tensor|msg_abc|T-01/);
  await assert.rejects(syncDevice(a, "export", { out: file }), { code: "EEXIST" });
  await assert.rejects(syncDevice(a, "import", { file }));
  const got = await syncDevice(b, "import", { file });
  assert.equal(got.importedEvents, 1);
  assert.equal(got.recordedSamples, 1);
  assert.equal(got.ackPending, true);
  await assert.rejects(syncDevice(b, "import", { file }), /replay/i);
  await syncDevice(a, "export", { out: retry });
  const again = await syncDevice(b, "import", { file: retry });
  assert.equal(again.duplicateSamples, 1);
  assert.equal(again.importedEvents, 0);
  assert.equal(projectUsage(b).totals.totalTokens, 20);
  await syncDevice(b, "export", { out: reply });
  assert.equal((await syncDevice(a, "import", { file: reply })).acknowledged, true);
  assert.equal(exportDeviceUsage(a).events.length, 0);
});

test("even a pinned peer cannot send another project, reserved fields, invalid usage or bogus ACKs", { skip }, async t => {
  const { base, a, b } = fixture(t);
  await reservationCommand(a, "propose", grant);
  sample(a, 1);
  const payload = {
    format: "thedelegator.device-sync.v1", project: a.project, deviceId: a.deviceId, peerId: b.deviceId,
    reservations: await reservationCommand(a, "export"), usage: exportDeviceUsage({ ...a, dir: undefined }), usageAck: null,
  };
  const file = join(base, "malformed");
  for (const changes of [
    { project: "other" }, { peerId: "other" }, { deviceId: "other" }, { out: "unsafe" },
    { usage: { ...payload.usage, events: [] } }, { usageAck: "a".repeat(64) },
    { reservations: { ...payload.reservations, project: "other" } },
  ]) {
    writeFileSync(file, JSON.stringify(sealEnvelope({ dir: a.dir, payload: { ...payload, ...changes } })));
    await assert.rejects(syncDevice(b, "import", { file }));
  }
  assert.equal((await reservationCommand(b, "status")).reservations.length, 0);
  assert.equal(projectUsage(b).totals.totalTokens, null);
});

test("only a matching, explicitly paired authority is accepted before importing either ledger", { skip }, async t => {
  const { base, a, b } = fixture(t);
  const pc = { ...a, authority: a.deviceId }, laptop = { ...b, authority: a.deviceId };
  const other = { ...b, authority: b.deviceId };
  for (const authority of [null, "", "third", 1])
    await assert.rejects(syncDevice({ ...a, authority }, "export", { out: join(base, "invalid") }), /authority/);
  await reservationCommand(pc, "propose", grant);
  sample(pc, 1);
  for (const [name, from, to] of [
    ["missing", a, laptop], ["unexpected", pc, b], ["different", pc, other],
    ["reverse", other, pc],
  ]) {
    const file = join(base, name);
    await syncDevice(from, "export", { out: file });
    await assert.rejects(syncDevice(to, "import", { file }), /authority mismatch/);
  }
  assert.equal((await reservationCommand(laptop, "status")).reservations.length, 0);
  assert.equal(projectUsage(laptop).totals.totalTokens, null);
  const [client, server] = await round(pc, laptop);
  assert.equal(server.importedEvents, 1);
  assert.equal(server.recordedSamples, 1);
  assert.equal(client.acknowledged, true);
});

test("mismatched contexts, private destinations and oversized or invalid files fail closed", async t => {
  const { base, a } = fixture(t);
  const file = join(base, "file");
  for (const changes of [{ peerId: "unknown" }, { project: "unknown" }, { repoRoot: base }])
    await assert.rejects(syncDevice({ ...a, ...changes }, "export", { out: file }), /paired/);
  await assert.rejects(syncDevice(a, "export", { out: join(a.dir, "export") }), /private/);
  await assert.rejects(syncDevice(a, "import", { file: join(a.dir, "identity.json") }), /private/);
  await assert.rejects(syncDevice(a, "import", { file: base }), /size/);
  writeFileSync(file, Buffer.alloc(MAX_ENVELOPE + 1));
  await assert.rejects(syncDevice(a, "import", { file }), /size/);
  writeFileSync(file, "private garbage");
  await assert.rejects(syncDevice(a, "import", { file }), /^Error: Malformed device envelope file$/);
});
