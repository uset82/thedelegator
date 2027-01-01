/**
 * FS-04A: reproducible local balloon fixture for the flying SkyWake sequence.
 *
 * The fixture is a disposable loopback page with three named buttons. It never
 * clicks anything itself: the page only reports real browser clicks to the
 * local server, per round. Live browser flights stay pending until FS-02,
 * FS-03 and FS-04B are accepted and Codex coordinates a real round.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { startBalloons } from "./fixtures/flying/server.mjs";

const ROOT = new URL("./fixtures/flying/", import.meta.url);
const html = () => readFileSync(new URL("balloons.html", ROOT), "utf8");
const serverSrc = () => readFileSync(new URL("server.mjs", ROOT), "utf8");

const BUTTONS = [
  { button: 1, name: "Globo rojo 1" },
  { button: 2, name: "Globo amarillo 2" },
  { button: 3, name: "Globo azul 3" },
];
const ORDER = [2, 1, 3];

test("FS-04A: the fixture page has only the three approved balloon controls", () => {
  const page = html();
  assert.match(page, /<title>[^<]*Globos[^<]*<\/title>/i);
  for (const { name } of BUTTONS) {
    assert.match(page, new RegExp(`<button\\b[^>]*>\\s*${name}\\s*</button>`), `missing ${name}`);
  }
  assert.equal((page.match(/<button\b/g) ?? []).length, 3, "exactly three controls, no reset or exit button");
  assert.doesNotMatch(page, /https?:\/\//, "no external address on the page");
  assert.doesNotMatch(page, /\.click\(\)|dispatchEvent|MouseEvent/, "the page never generates a click");
  assert.match(page, /"click"/, "the page listens for real clicks");
  assert.match(page, /ORDER\s*=\s*\[2,\s*1,\s*3\]|\[2,\s*1,\s*3\]/, "the expected order is yellow 2, red 1, blue 3");
});

test("FS-04A: the fixture is disposable loopback only", () => {
  const src = serverSrc();
  assert.match(src, /127\.0\.0\.1/);
  assert.doesNotMatch(src, /0\.0\.0\.0|::\s*\)|listen\(\s*\)/);
  assert.match(src, /remoteAddress/, "checks the peer address");
  assert.match(src, /403/, "refuses a non-loopback peer");
});

test("FS-04A: rounds record real events, isolate rounds, and refuse wrong controls", async (t) => {
  const srv = await startBalloons();
  t.after(() => srv.close());
  assert.equal(srv.url.startsWith("http://127.0.0.1:"), true, "serves on loopback only");

  const home = await fetch(srv.origin + "/");
  assert.equal(home.status, 200);
  assert.match(home.headers.get("content-type") ?? "", /text\/html/);
  assert.equal(await home.text(), html());

  const wrong = await fetch(srv.origin + "/other-tab.html");
  assert.equal(wrong.status, 404, "a wrong tab has no approved document");

  const first = await srv.state();
  assert.equal(first.round, 1);
  assert.deepEqual(first.order, []);
  assert.deepEqual(first.expected, ORDER);
  assert.equal(first.done, false);

  for (const [button, name] of ORDER.map((b) => [b, BUTTONS.find((x) => x.button === b).name])) {
    const res = await fetch(srv.origin + "/api/event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ button, name, round: first.round }),
    });
    assert.equal(res.status, 200);
  }
  const done = await srv.state();
  assert.deepEqual(done.order, ORDER);
  assert.equal(done.count, 3);
  assert.equal(done.done, true);
  assert.equal(done.events.length, 3);
  assert.ok(done.events.every((e) => typeof e.at === "string" && e.round === 1));

  const bad = await fetch(srv.origin + "/api/event", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ button: 9, name: "Foreign button", round: first.round }),
  });
  assert.equal(bad.status, 400, "an unnamed control is refused");
  const stale = await fetch(srv.origin + "/api/event", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ button: 2, name: "Globo amarillo 2", round: 99 }),
  });
  assert.equal(stale.status, 400, "an event from another round is refused");

  const reset = await fetch(srv.origin + "/api/reset", { method: "POST" });
  assert.equal(reset.status, 200);
  const second = await srv.state();
  assert.equal(second.round, 2);
  assert.deepEqual(second.order, []);
  assert.equal(second.count, 0);
  assert.equal(second.done, false, "a new round starts clean");
});

test("FS-04A live round: pending FS-02/03/04B and Codex coordination", { skip: "live integration pending acceptance and coordinated real round" }, () => {});
