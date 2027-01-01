import test from "node:test";
import assert from "node:assert/strict";
import { askingIn, outOf } from "../lib/skywake/says.mjs";
import { TARGETS } from "../lib/skywake/targets.mjs";

const now = Date.parse("2026-12-31T21:40:00Z");
const field = name => ({ role: "field", name, place: [100, 500, 500, 80] });
const text = (name, place = [100, 470, 200, 20]) => ({ role: "text", name, place });
const button = (name, place) => ({ role: "button", name, place });

test("standalone quota notices above or beside the matching composer", () => {
  const say = "No balance available";
  assert.deepEqual(outOf([text(say), field("Message or run a task")], TARGETS.dsh, now), { say, until: null });
  const reset = "resets in 3 days and 22 hours";
  assert.deepEqual(outOf([text(reset), field("Ask anything")], TARGETS.opencode, now),
    { say: reset, until: "2027-01-04T19:40:00.000Z" });
  const grok = "resets in 5 days";
  assert.deepEqual(outOf([field("Prompt"), text(grok, [608, 510, 170, 20])], TARGETS.cursor, () => now),
    { say: grok, until: "2027-01-05T21:40:00.000Z" });
});

const zcodeQuota = "Your Start Plan quota has been used up. Switch to a Coding Plan subscription, or wait for the quota to reset.";
const zcodeSay = "Your Start Plan quota has been used up.";
const zcodeBox = () => ({ role: "field", name: "Ask for follow-up changes", place: [112, 827, 1127, 41] });
const zcodeNotice = (name = zcodeQuota, place = [136, 771, 664, 20]) => text(name, place);
const zcodeUpgrade = (place = [1150, 769, 93, 25]) => button("Upgrade", place);

test("ZCode's quota row as measured gives out, and a chat copy of those words does not", () => {
  const row = [zcodeNotice(), zcodeUpgrade(), zcodeBox()];
  assert.deepEqual(outOf(row, TARGETS.zcode, now), { say: zcodeSay, until: null });
  const otherPlan = "Your Coding Plan quota has been used up. Switch to a Coding Plan subscription, or wait for the quota to reset.";
  assert.deepEqual(outOf([zcodeNotice(otherPlan), zcodeUpgrade(), zcodeBox()], TARGETS.zcode, now),
    { say: "Your Coding Plan quota has been used up.", until: null });
  for (const trap of [
    [zcodeNotice(), zcodeBox()],
    [zcodeNotice(zcodeQuota, [136, 700, 664, 20]), zcodeUpgrade([1150, 698, 93, 25]), zcodeBox()],
    [zcodeNotice("Please note: " + zcodeQuota), zcodeUpgrade(), zcodeBox()],
    [zcodeNotice(zcodeQuota + " Thanks."), zcodeUpgrade(), zcodeBox()],
    [zcodeNotice(), zcodeUpgrade([1150, 700, 93, 25]), zcodeBox()],
    [zcodeNotice(), { ...zcodeUpgrade(), role: "text" }, zcodeBox()],
    [zcodeNotice(), zcodeUpgrade(), zcodeBox(), { role: "list", place: [0, 0, 1400, 820] }],
  ]) assert.equal(outOf(trap, TARGETS.zcode, now), null);
});

const kavunUsed = "The free models are used up for today.";
const kavunOpen = "They open again at 01:00. You can go on with another model.";
const kavunBox = () => ({ role: "field", name: "Message Kavun", place: [277, 730, 398, 58] });
const kavunPair = (first = kavunUsed, second = kavunOpen, firstPlace = [331, 585, 257, 20], secondPlace = [331, 608, 390, 20]) => [
  text("Kavun", [315, 536, 43, 20]), text("kavun-1", [366, 537, 154, 18]),
  text(first, firstPlace), text(second, secondPlace), kavunBox(),
];

test("Kavun's two texts above the box give out, and 01:00 is the next local clock", () => {
  const late = new Date(2026, 11, 31, 23, 35).getTime();
  const early = new Date(2027, 0, 1, 0, 30).getTime();
  const until = new Date(2027, 0, 1, 1, 0, 0, 0).toISOString();
  assert.deepEqual(outOf(kavunPair(), TARGETS.kavun, late), { say: kavunUsed, until });
  assert.deepEqual(outOf(kavunPair(), TARGETS.kavun, () => early), { say: kavunUsed, until });
  for (const trap of [
    [text(kavunUsed, [331, 585, 257, 20]), kavunBox()],
    [text(kavunOpen, [331, 608, 390, 20]), kavunBox()],
    kavunPair(kavunUsed + " Please wait."),
    kavunPair(kavunUsed, "Note: " + kavunOpen),
    kavunPair(kavunUsed, kavunOpen, [331, 400, 257, 20], [331, 423, 390, 20]).concat(text("later chat", [331, 500, 200, 20])),
    kavunPair().concat([{ role: "list", place: [0, 0, 800, 720] }]),
    [text(kavunUsed + " " + kavunOpen, [331, 585, 500, 20]), kavunBox()],
  ]) assert.equal(outOf(trap, TARGETS.kavun, late), null);
});

test("transcript, quoted limits, drafts, unknown location and ambiguous notices are ignored", () => {
  const say = "No balance available";
  const box = { ...field("Message or run a task"), value: say };
  for (const others of [
    [], [text(say, [100, 200, 200, 20])], [text("Claude: " + say)], [text(say, null)],
    [text(say), { role: "list", place: [0, 0, 800, 499] }],
    [text(say), text("resets in 5 days")], [{ ...text(say), secret: true }],
    [{ ...text(say), role: "item" }], [text("resets in 5 days\nplease wait")],
  ]) assert.equal(outOf([box, ...others], TARGETS.dsh, now), null);
  assert.equal(outOf([text(say)], TARGETS.dsh, now), null);
});

test("Cursor's command approval row is a question even with Stop beside Prompt", () => {
  const transcript = { role: "group", name: "Chat transcript", place: [229, 70, 321, 394] };
  const view = [transcript, { ...field("Prompt"), place: [256, 500, 267, 24] }, button("Stop", [503, 537, 20, 20])];
  const mode = button("Autorun mode: Auto-review", [265, 186, 97, 20]);
  const skip = button("Skip", [433, 186, 38, 20]);
  const run = button("Run", [474, 186, 38, 20]);
  const row = [mode, skip, run];
  const ask = (items, target = TARGETS.cursor) => askingIn([...view, ...items], target);
  assert.deepEqual(ask(row), { title: "Run a command?", buttons: ["Skip", "Run"] });
  assert.equal(ask(row, TARGETS.zcode), null);
  for (const trap of [
    row.map(c => text(c.name, c.place)), [run], [skip, run], [mode, run], [mode, skip],
    [mode, skip, { ...run, role: "menu" }], [mode, skip, { ...run, on: false }],
    [mode, skip, button("Run", [474, 210, 38, 20])],
    [button(mode.name, [265, 162, 97, 20]), skip, run],
    [mode, button("Skip", [372, 186, 38, 20]), run],
  ]) assert.equal(ask(trap), null);
});

test("ZCode exposes just the question and its three buttons, with or without the composer", () => {
  const controls = [
    { role: "group", name: "Send message?", place: [53, 301, 549, 203] },
    text("Send message?", [77, 325, 470, 27]), text("private chat", [77, 364, 436, 19]),
    button("Send message", [77, 407, 501, 32]), button("Clear queue", [77, 449, 501, 31]),
    button("Close", [558, 317, 27, 28]), button("Unrelated", [800, 100, 80, 20]),
  ];
  const expected = { title: "Send message?", buttons: ["Send message", "Clear queue", "Close"] };
  for (const view of [controls, [...controls, field("Ask ZCode anything")], controls.slice(1)]) {
    assert.deepEqual(askingIn(view, TARGETS.zcode), expected);
  }
});

test("generic questions require a dialog and two distinct actions", () => {
  const title = "Continue working?";
  const dialog = { role: "group", name: title, place: [0, 350, 500, 130] };
  const yes = button("Yes", [100, 410, 90, 20]);
  const no = button("No", [200, 410, 90, 20]);
  assert.equal(askingIn([text(title), yes, no], TARGETS.cursor), null);
  assert.equal(askingIn([dialog, yes, yes], TARGETS.cursor), null);
  assert.deepEqual(askingIn([dialog, yes, no], TARGETS.cursor), { title, buttons: ["Yes", "No"] });
});
