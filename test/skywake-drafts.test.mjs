/**
 * The promise that matters most: SkyWake never deletes what the user wrote (docs/skywake.md, "Nobody types over
 * the user"). Here chance plays the user. They write, delete, go on behind our line or begin like it, while the hands
 * are refused, cut off or stopped at any letter. The same number gives the same story again, so a red one can be
 * repeated. No real window is touched.
 */

import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { buildSafeWakeText, skywakeFly } from "../lib/skywake/engine.mjs";
import { cleanUp, control, desktop, team, windowWith } from "./skywake-desktop.mjs";

after(cleanUp);

const LINES = [buildSafeWakeText("opencode"), '[TheDelegator] Wake up opencode: resume SW20-07. Call delegator_next with agent "opencode" and handle your next step.', "[TheDelegator] SW20-01 waits."];

/** Numbers between 0 and 1, always the same ones for the same seed (mulberry32). */
function dice(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** So much of our line holds no word of theirs, whoever left it there. A shorter beginning may be the start of their own text. */
const isNobodys = (text) => text.trim().length >= 16 && LINES.some((line) => line.startsWith(text));

/** Six wakes of one IDE. Gives back what went wrong, and how much happened. */
async function story(seed) {
  const roll = dice(seed);
  const chance = (p) => roll() < p;
  const pick = (list) => list[Math.floor(roll() * list.length)];
  const box = control("field", "Ask anything...");
  const win = windowWith("OpenCode", "OpenCode", [box, control("button", "Send", { place: [745, 605, 30, 30] })]);
  const told = [];
  const wrong = [];
  const count = { sent: 0, cleared: 0, drafts: 0 };
  let theirs = false; // the text in the box is the user's
  let touched = false; // they did something since our last letters
  let ours = ""; // what the last look showed of us: the very same text could be anybody's
  let looks = 1; // since the last step
  let moved = false; // they did something since the last look
  let bitten = false; // the hands took a few letters of ours away

  const user = () => {
    const line = pick(LINES);
    const begun = line.slice(0, 1 + Math.floor(roll() * (line.length - 1)));
    box.value = pick(["", "my own words", "[", "[Th", "[TheD", begun, begun, `${box.value} and my own words`, box.value.slice(0, Math.floor(roll() * box.value.length))]);
    theirs = box.value !== "" && !isNobodys(box.value);
    touched = moved = true;
    told.push(`the user: “${box.value}”`);
  };
  const answer = (job) => {
    if (job.mode === "look") {
      moved = false;
      // Right after a step nobody can delete a line and write another one: that look comes within milliseconds.
      if (looks++ > 0 && chance(0.15)) (user(), (moved = false));
      if (!theirs) ours = box.value;
      return null;
    }
    if (job.mode !== "step") return null;
    looks = 0;
    const no = (reason, more = {}) => (told.push(`${job.do}: ${reason}`), { ok: false, reason, detail: "", way: pick([null, "own", "direct", "front"]), frontStayed: true, gaveBack: pick([undefined, true]), ...more });
    // The hands ask for a pause that is longer than the last look is old, so whoever wrote since then stops them.
    if (chance(0.12)) user();
    if (moved) return no("user_active", { letters: 0 });
    if (job.do === "click") {
      if (box.value && !LINES.includes(box.value)) wrong.push(`Send was pressed on “${box.value}”`);
      return chance(0.1) ? no("no_way") : null;
    }
    if (chance(0.25)) {
      // On 1 January the hands took six letters of our line away and gave up. They never get that far with a text of the user.
      if (!theirs && box.value && chance(0.5)) (bitten = true), (box.value = box.value.slice(0, -6)), told.push("six letters are gone");
      return no(pick(["no_way", "changed", "not_in_front", "user_active", "stopped", "failed"]), { letters: pick([0, undefined]) });
    }
    // Now the hands empty the box. That is the moment that counts.
    if (box.value) count.cleared++;
    if (theirs && box.value !== ours && !LINES.includes(box.value)) wrong.push(`their text is gone: “${box.value}”`);
    const letters = !job.text ? 0 : chance(0.5) ? job.text.length : 1 + Math.floor(roll() * job.text.length);
    box.value = job.text.slice(0, letters);
    theirs = touched = bitten = false;
    told.push(job.text ? `typed ${letters} of ${job.text.length}` : "taken back");
    if (letters < job.text.length) return no(pick(["user_active", "stopped", "no_way", "failed", "window_closed"]), { letters, way: job.ways[0] });
    const left = Boolean(job.text) && chance(0.6);
    if (left) (count.sent++, (box.value = ""));
    return { ok: true, did: true, left, way: job.ways[0], letters, frontStayed: true };
  };

  const world = desktop([win], { answer });
  world.helper.status = { ways: pick([["own"], ["own", "direct", "front"], ["front"]]) };
  const ctx = team(world);
  for (let i = 0; i < 6; i++) {
    if (chance(0.35)) user();
    const works = chance(0.1);
    if (works) win.controls.push(control("button", "Stop", { place: [745, 605, 30, 30] }));
    const r = await skywakeFly(ctx, { agent: "opencode", ide: "opencode", text: pick(LINES) });
    if (works) win.controls.pop();
    told.push(`wake ${i + 1}: ${r.reason ?? "sent"}`);
    if (r.reason === "draft_waiting") count.drafts++;
    if (r.reason === "draft_waiting" && !theirs && !touched && !(bitten && box.value.trim().length < 16)) wrong.push("our own rest counts as a draft, so nobody can wake it any more");
  }
  return { wrong: wrong.map((what) => ({ seed, what, told })), count };
}

test("whatever the user does meanwhile, no text of theirs is deleted, and no rest of ours stays in the way", async () => {
  const all = [];
  let next = 0;
  await Promise.all(Array.from({ length: 30 }, async () => { while (next < 150) all.push(await story(++next)); }));
  assert.deepEqual(all.flatMap((s) => s.wrong), []);
  const sum = (what) => all.reduce((n, s) => n + s.count[what], 0);
  assert.ok(sum("sent") > 40 && sum("cleared") > 40 && sum("drafts") > 200, `enough happened: ${sum("sent")} sent, ${sum("cleared")} times emptied, ${sum("drafts")} drafts left alone`);
});

// DeepSeek's box on 1 January 2027: four wakes were cut short while the user worked, and the second line went into the
// middle of the first, where the narrow box broke it. Four letters were lost. Nobody could wake DeepSeek any more.
const FIRST = '[TheDelegator] Wake up opencode: resume IM-02 (start IM-02). Call delegator_next with agent "opencode" and handle your next step.';
const upTo = (words) => FIRST.slice(0, FIRST.indexOf(words));
const MIXED = `${upTo('"opencode"')}${upTo("ent ")}${FIRST.slice(FIRST.indexOf('"opencode"'))}${FIRST.slice(FIRST.indexOf('"opencode"'))}`;

/** A wake that is cut off by the user's pause and leaves `mess` in the box, and a second one that nobody disturbs. */
async function twoWakes(mess, { later = mess } = {}) {
  const box = control("field", "Ask anything...");
  const win = windowWith("OpenCode", "OpenCode", [box, control("button", "Send", { place: [745, 605, 30, 30] })]);
  let typed = 0;
  let busy = true;
  const answer = (job) => {
    if (job.mode !== "step" || job.do !== "type" || !busy) return null;
    if (job.text && !typed++) box.value = mess;
    return { ok: false, reason: "user_active", detail: "", letters: job.text.length, way: null };
  };
  const world = desktop([win], { answer });
  const ctx = team(world);
  const first = await skywakeFly(ctx, { agent: "opencode", ide: "opencode", text: FIRST });
  assert.equal(first.reason, "user_active");
  [busy, box.value] = [false, later];
  return { second: await skywakeFly(ctx, { agent: "opencode", ide: "opencode", text: FIRST }), world, box };
}

// Codex's box on the same evening: a whole line stood there, a covered window showed it late, and the helper that emptied
// the box only took its last six letters away. What was left counted as the user's text.
const CUT = FIRST.slice(0, -6);

test("nothing but long pieces of our own lines is ours: one clean line takes their place", async () => {
  for (const [mess, later] of [[MIXED, MIXED], ["", CUT], [CUT, CUT], ["", FIRST.slice(0, 40)], [MIXED, `${MIXED} ${FIRST.slice(0, 40)}`]]) {
    const { second, world, box } = await twoWakes(mess, { later });
    assert.equal(second.reason ?? null, null, `${later}: ${second.detail}`);
    assert.deepEqual(world.sent, [FIRST]);
    assert.equal(box.value, "");
    assert.ok(!later.includes(FIRST));
  }
});

test("one word of the user beside them, or only a short beginning of our line, and the box is theirs", async () => {
  const theirs = [`${MIXED} please`, `please ${MIXED}`, MIXED.replace("IM-02 (start", "IM-03 (start"), MIXED.replace(" and handle", " and don't handle"), `${upTo('"opencode"')}${FIRST.slice(0, 9)}`, FIRST.slice(0, 15), `${CUT}?`, `${CUT} or not`, `${FIRST.slice(0, 40)} ${FIRST.slice(60, 70)}`, FIRST.slice(FIRST.indexOf("Call"))];
  for (const mess of ["", MIXED]) {
    for (const later of theirs) {
      const { second, world, box } = await twoWakes(mess, { later });
      assert.equal(second.reason, "draft_waiting", later);
      assert.deepEqual(world.sent, []);
      assert.equal(box.value, later, "nobody touched it");
    }
  }
});
