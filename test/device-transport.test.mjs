import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  initDevice, deviceCard, pairDevice, peerCard, sealEnvelope, openEnvelope,
  exchangeOnce, receiveOnce, MAX_ENVELOPE,
} from "../lib/device-transport.mjs";

function fixture(t, pair = true) {
  const parent = realpathSync(tmpdir());
  const base = mkdtempSync(join(parent, "delegator-test-transport-"));
  t.after(() => {
    assert.equal(dirname(realpathSync(base)), parent);
    rmSync(base, { recursive: true, maxRetries: 3 });
  });
  const a = join(base, "desktop"), b = join(base, "laptop"), project = "omai-engine";
  const A = initDevice({ dir: a, project, deviceId: "pc-1" });
  const B = initDevice({ dir: b, project, deviceId: "laptop.2" });
  if (pair) {
    pairDevice({ dir: a, card: B, fingerprint: B.fingerprint });
    pairDevice({ dir: b, card: A, fingerprint: A.fingerprint });
  }
  return { base, a, b, A, B, project };
}

test("two private identities survive restart and pairing requires a matching full operator pin", t => {
  const { a, b, A, B, project } = fixture(t, false);
  assert.deepEqual(Object.keys(A).sort(), ["deviceId", "exchangeKey", "fingerprint", "project", "signKey", "v"]);
  assert.equal(A.fingerprint.length, 64);
  assert.deepEqual(deviceCard({ dir: a }), A);
  assert.deepEqual(initDevice({ dir: a, project, deviceId: A.deviceId }), A);
  assert.throws(() => initDevice({ dir: a, project, deviceId: "other" }), /already initialized/);
  assert.throws(() => initDevice({ dir: a, project, deviceId: "../escape" }), /Invalid/);
  assert.throws(() => peerCard({ dir: a }), /Missing/);
  assert.throws(() => sealEnvelope({ dir: a, payload: {} }), /Missing/);
  for (const pin of [undefined, B.fingerprint.slice(0, 20), A.fingerprint])
    assert.throws(() => pairDevice({ dir: a, card: B, fingerprint: pin }), /fingerprint/);
  assert.throws(() => pairDevice({ dir: a, card: A, fingerprint: A.fingerprint }), /another/);
  assert.throws(() => pairDevice({ dir: a, card: { ...B, project: "other" }, fingerprint: B.fingerprint }), /fingerprint/);
  for (let i = 0; i < 2; i++)
    assert.deepEqual(pairDevice({ dir: a, card: B, fingerprint: B.fingerprint }), B);
  assert.deepEqual(peerCard({ dir: a }), B);
  assert.throws(() => peerCard({ dir: b }), /Missing/);
});

test("pair is specific to project and key, including same-name impostors", t => {
  const { a, b, A, B, base, project } = fixture(t);
  const wrong = initDevice({ dir: join(base, "wrong"), project: "other", deviceId: B.deviceId });
  assert.throws(() => pairDevice({ dir: a, card: wrong, fingerprint: wrong.fingerprint }), /project/);
  const other = join(base, "other");
  const impostor = initDevice({ dir: other, project, deviceId: B.deviceId });
  assert.throws(() => pairDevice({ dir: a, card: impostor, fingerprint: impostor.fingerprint }), /already paired/);
  pairDevice({ dir: other, card: A, fingerprint: A.fingerprint });
  const envelope = sealEnvelope({ dir: other, payload: { unexpected: true } });
  assert.throws(() => openEnvelope({ dir: a, envelope }), /Unexpected/);
  assert.throws(() => openEnvelope({ dir: b, envelope }), /Unexpected/);
  assert.deepEqual(peerCard({ dir: a }), B);
});

test("file envelopes reject altered fields and replay; authorized retry uses a fresh envelope", t => {
  const { a, b } = fixture(t);
  const payload = { private: "NEVER_ON_THE_WIRE", events: [{ id: 1, text: "á · ✅" }] };
  const first = sealEnvelope({ dir: a, payload });
  const wire = JSON.stringify(first);
  assert.ok(!wire.includes("NEVER_ON_THE_WIRE"));
  assert.ok(!wire.includes("pc-1"));
  for (const key of Object.keys(first)) {
    const field = first[key];
    const modified = key === "v" ? 2 : (field[0] === "a" ? "b" : "a") + field.slice(1);
    assert.throws(() => openEnvelope({ dir: b, envelope: { ...first, [key]: modified } }));
  }
  assert.throws(() => openEnvelope({ dir: b, envelope: { ...first, path: "../untrusted" } }));
  assert.ok(!existsSync(join(b, "received")));
  assert.deepEqual(openEnvelope({ dir: b, envelope: JSON.parse(wire) }), payload);
  assert.throws(() => openEnvelope({ dir: b, envelope: first }), /replay/);
  const next = sealEnvelope({ dir: a, payload });
  assert.notEqual(next.ciphertext, first.ciphertext);
  assert.deepEqual(openEnvelope({ dir: b, envelope: next }), payload);
  assert.equal(readdirSync(join(b, "received")).length, 2);
});

test("strict types and payload bounds reject malformed records and unsafe keys", t => {
  const { a, b } = fixture(t);
  const send = payload => sealEnvelope({ dir: a, payload });
  for (const data of [Infinity, undefined, 0n, () => {}, JSON.parse('{"nested":{"__proto__":1}}')])
    assert.throws(() => send(data), /Invalid/);
  const cyclic = {};
  cyclic.next = cyclic;
  assert.throws(() => send(cyclic), /too deep/);
  const full = "x".repeat(4 * 1024 * 1024 - 2);
  assert.throws(() => send(full + "x"), /too large/);
  const envelope = send(full);
  assert.ok(Buffer.byteLength(JSON.stringify(envelope)) < MAX_ENVELOPE);
  assert.equal(openEnvelope({ dir: b, envelope }).length, full.length);
  assert.throws(() => openEnvelope({ dir: b, envelope: { ...envelope, ciphertext: "x".repeat(MAX_ENVELOPE) } }), /size/);
});

test("reject state directory links and damaged identity instead of rotating keys silently", t => {
  const { a, b, base, project, A } = fixture(t);
  const redirected = join(base, "link");
  symlinkSync(a, redirected, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => deviceCard({ dir: redirected }), /unsafe/);
  const first = sealEnvelope({ dir: a, payload: {} });
  symlinkSync(a, join(b, "received"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => openEnvelope({ dir: b, envelope: first }), /unsafe/);
  const path = join(a, "identity.json");
  writeFileSync(path, "{");
  assert.throws(() => initDevice({ dir: a, project, deviceId: A.deviceId }), /state/);
  assert.equal(readFileSync(path, "utf8"), "{");
});

test("a concurrent replay is consumed exactly once across independent Node processes", async t => {
  const { a, b } = fixture(t);
  const envelope = sealEnvelope({ dir: a, payload: { counter: 42 } });
  const path = new URL("../lib/device-transport.mjs", import.meta.url).href;
  function run() {
    const script = [
      "import {openEnvelope} from " + JSON.stringify(path) + ";",
      "import {readFileSync} from 'node:fs';",
      "try {const p=openEnvelope(JSON.parse(readFileSync(0,'utf8')));process.stdout.write(String(p.counter));}",
      "catch(e){if(!e.message.includes('replay'))throw e;process.stdout.write('replay')}",
    ].join("\n");
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true });
      let output = "";
      child.stdout.on("data", chunk => { output += chunk; });
      child.once("error", reject);
      child.on("close", code => code === 0 ? resolve(output) : reject(new Error("Child failed")));
      child.stdin.end(JSON.stringify({ dir: b, envelope }));
    });
  }
  assert.deepEqual((await Promise.all([run(), run(), run()])).sort(), ["42", "replay", "replay"]);
  assert.throws(() => openEnvelope({ dir: b, envelope }), /replay/);
});

test("one authenticated TCP round-trip, bounded framing and automatic close", async t => {
  const { a, b, A } = fixture(t);
  const request = { events: ["x".repeat(262144)] };
  const response = { events: ["y".repeat(262144)] };
  let count = 0;
  const receiver = await receiveOnce({ dir: b, onPayload: async payload => {
    count++;
    assert.deepEqual(payload, request);
    return response;
  } });
  t.after(() => receiver.close());
  const result = await exchangeOnce({ dir: a, port: receiver.port, payload: request });
  assert.deepEqual(result, response);
  assert.deepEqual(await receiver.done, { deviceId: A.deviceId });
  assert.equal(count, 1);
  await assert.rejects(exchangeOnce({ dir: a, port: receiver.port, payload: request, timeoutMs: 500 }));
});

test("loopback defaults reject wildcard, DNS and public bindings; timeout releases listener", async t => {
  const { a } = fixture(t);
  const opts = { dir: a, onPayload() { return {}; } };
  for (const host of ["0.0.0.0", "::", "localhost", "203.0.113.1", "2001:db8::1", "172.32.0.1"]) {
    await assert.rejects(receiveOnce({ ...opts, host }), /private/);
    await assert.rejects(exchangeOnce({ dir: a, host, port: 3333, payload: {} }), /private/);
  }
  const listener = await receiveOnce({ ...opts, timeoutMs: 25 });
  await assert.rejects(listener.done, /timed out/);
  const next = await receiveOnce({ ...opts, port: listener.port });
  next.close();
  await assert.rejects(next.done, /closed/);
});

test("oversized frames and signed file envelopes cannot trigger a network import", async t => {
  const { a, b } = fixture(t);
  const file = Buffer.from(JSON.stringify(sealEnvelope({ dir: a, payload: { events: [] } })));
  for (const body of [null, file]) {
    let calls = 0;
    const listener = await receiveOnce({ dir: b, timeoutMs: 3_000, onPayload() { calls++; return {}; } });
    const connection = createConnection(listener.port, "127.0.0.1");
    connection.on("error", () => {});
    connection.once("data", () => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(body ? body.length : MAX_ENVELOPE + 1);
      connection.write(body ? Buffer.concat([length, body]) : length);
    });
    await assert.rejects(listener.done, /frame|signature/);
    connection.destroy();
    assert.equal(calls, 0);
  }
});

test("a wrong peer cannot import and a lost acknowledgement permits a freshly sealed retry", async t => {
  const { a, b, project, B, base } = fixture(t);
  const impostor = join(base, "untrusted");
  initDevice({ dir: impostor, project, deviceId: "pc-1" });
  pairDevice({ dir: impostor, card: B, fingerprint: B.fingerprint });
  const received = new Set();
  const payload = { id: "attempt-1" };
  const unknown = await receiveOnce({ dir: b, onPayload(p) { received.add(p.id); return {}; } });
  await Promise.all([
    assert.rejects(unknown.done, /Unexpected/),
    assert.rejects(exchangeOnce({ dir: impostor, port: unknown.port, payload }), /interrupted/),
  ]);
  assert.equal(received.size, 0);
  const lost = await receiveOnce({ dir: b, onPayload(p) {
    received.add(p.id);
    throw new Error("Lost reply");
  } });
  await Promise.all([
    assert.rejects(lost.done, /Lost reply/),
    assert.rejects(exchangeOnce({ dir: a, port: lost.port, payload }), /interrupted/),
  ]);
  // Transport re-seals retries. The application uses stable event IDs when
  // importing a freshly authenticated payload after a lost acknowledgement.
  const retried = await receiveOnce({ dir: b, onPayload(p) {
    const prior = received.has(p.id);
    received.add(p.id);
    return { prior };
  } });
  assert.deepEqual(await exchangeOnce({ dir: a, port: retried.port, payload }), { prior: true });
  await retried.done;
  assert.equal(received.size, 1);
});
