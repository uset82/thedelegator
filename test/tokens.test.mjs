/**
 * The page with the tokens: what its numbers mean in words, and that it stays
 * as it is under your hands while new numbers come in.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { csv, doubts, find, notices, period, remark, seen, sorted, sourceSay, sum, sure, whenSay } from "../templates/ui/tokens-words.js";
import { hubSays, openPage } from "./page-helpers.mjs";

/** What the hub knows about some tokens. With `null` nobody measured anything. */
const stats = (n, more = {}) => ({ inputTokens: n, outputTokens: n === null ? null : 0, cachedInputTokens: null, reasoningOutputTokens: null, totalTokens: n, coverage: n === null ? "none" : "complete", lastAt: null, sources: [], inferredTokens: 0, estimatedTokens: 0, ...more });
const added = (all) => (all.some((n) => n !== null) ? all.reduce((sum, n) => sum + (n ?? 0), 0) : null);

/** Numbers like the hub gives them, from who used how many for which task. The task "" is no task. */
function numbers(used, more = {}) {
  const names = ["ada", "linus", "grace"];
  const of = (task, name) => used[task][name] ?? null;
  const tasks = Object.keys(used).map((id) => ({ taskId: id || null, ...stats(added(names.map((n) => of(id, n)))), agents: Object.fromEntries(names.map((n) => [n, stats(of(id, n))])) }));
  const agents = names.map((agent) => ({ agent, ...stats(added(Object.keys(used).map((id) => of(id, agent)))) }));
  return {
    project: "demo",
    generatedAt: new Date().toISOString(),
    people: { ada: { show: "Ada", ide: null }, linus: { show: "Linus", ide: null }, grace: { show: "Grace", ide: null } },
    agents,
    tasks,
    totals: stats(added(agents.map((a) => a.totalTokens))),
    ...more,
  };
}
const TWO = { "T-1": { ada: 30, grace: 1 }, "T-2": { linus: 12 } };
/** A Monday in January, wherever this runs. */
const MONDAY = new Date(2026, 0, 5, 12).toISOString();
const names = (page) => page.texts(".task-name");
const total = (page) => page.all(".total .big")[0]?.textContent;

// ── in words ─────────────────────────────────────────────────────────────────

test("a period is whole days of this PC, with today as the last one", () => {
  const now = new Date(2026, 11, 25, 9, 43);
  assert.deepEqual(period(0, now), { say: "The whole project", query: "" });
  assert.equal(period(1, now).say, "Dec 25");
  assert.match(period(7, now).say, /^Dec 19\s–\s25$/);
  const asked = new URLSearchParams(period(7, now).query);
  assert.deepEqual([asked.get("from"), asked.get("to")], [new Date(2026, 11, 19).toISOString(), now.toISOString()]);
  assert.match(whenSay(new Date().toISOString()), /^today at \d/);
  assert.match(whenSay(MONDAY), /^on Monday, January 5 at \d/);
});

test("a number says what isn't sure about it, and nothing when it was measured", () => {
  const cases = [
    [null, "", "No numbers"],
    [stats(null), "", "No numbers"],
    [stats(5), "", "Measured"],
    [stats(5, { coverage: "partial" }), "measured in part", "Measured in part"],
    [stats(5, { estimatedTokens: 5 }), "estimated", "Estimated"],
    [stats(5000, { estimatedTokens: 1200 }), "1,200 estimated", "Measured and estimated"],
    [stats(5000, { estimatedTokens: 1200, coverage: "partial" }), "measured in part, 1,200 estimated", "Measured in part"],
  ];
  for (const [some, next, file] of cases) assert.deepEqual([doubts(some), sure(some)], [next, file]);
  assert.equal(remark({ ...stats(null), archived: true }, 0), "No longer in the team, no numbers yet");
  assert.equal(remark(stats(null), 7), "No numbers in this time");
  assert.equal(remark(stats(null), 1), "No numbers today");
  assert.equal(remark(stats(5), 7), "");
});

test("where numbers come from, without the names of programs", () => {
  const say = (...sources) => sourceSay({ sources });
  assert.equal(say(), "");
  assert.equal(say("native-codex"), "Its own log");
  assert.equal(say("zcode", "zcode-estimate"), "Its own log and estimate");
  assert.equal(say("mcp"), "Its own report");
  assert.equal(say("connector", "native-claude", "api"), "Its own log and report");
  assert.equal(say("other"), "Another source");
  assert.equal(say("mcp", "other"), "Its own report and another source");
});

test("a total that misses somebody in the team is a part, and who left doesn't count for that", () => {
  const all = numbers(TWO);
  all.agents[0].archived = true;
  let view = seen(all);
  assert.deepEqual(view.agents.map((a) => a.agent), ["linus", "grace", "ada"], "who left is last, with the most tokens too");
  assert.deepEqual([view.counted, view.team, view.totals.coverage], [2, 2, "complete"]);
  view = seen(numbers({ "T-1": { ada: 30 } }));
  assert.deepEqual([view.counted, view.team, view.totals.coverage], [1, 3, "partial"]);
  assert.equal(seen(numbers({ "T-1": {} })).totals.coverage, "none");
});

test("one PC: its own numbers, and only what is wrong with that one", () => {
  const mine = numbers({ "T-1": { ada: 30, linus: 1, grace: 1 } });
  const other = numbers({ "T-2": { linus: 12 } });
  const collector = { pending: true, failures: ["zcode"] };
  const all = numbers(TWO, { collector, devices: [{ ...mine, deviceId: "laptop", local: true }, { ...other, deviceId: "desktop", local: false, lastSync: MONDAY, stale: true, pending: true, mirrored: 1 }] });
  const words = (pc) => notices(seen(all, pc)).map((n) => n.words);
  const [log, old, more, twice, reading] = words("");
  assert.equal(log, "The log of ZCode can't be read completely. Some numbers can be missing.");
  assert.match(old, /^The PC “desktop” sent its last numbers on Monday, January 5 at .+\. Newer ones are missing here\.$/);
  assert.equal(more, "The PC “desktop” has more numbers to send.");
  assert.equal(twice, "The PC “desktop” sent 1 number that was here already. It counts once.");
  assert.equal(reading, "TheDelegator is still reading the logs of the IDEs. The numbers can change.");
  assert.deepEqual(words("laptop"), [log, reading]);
  assert.deepEqual(words("desktop").slice(0, 3), [old, more, twice], "this PC's logs say nothing about the other PC");
  assert.equal(seen(all, "desktop").totals.totalTokens, 12);
  assert.equal(seen(all, "gone").pc, "", "a PC that isn't paired any more: all of them");
  assert.equal(seen({ ...all, devices: all.devices.slice(0, 1) }, "laptop").pc, "", "with one PC there is nothing to choose");
});

test("what to know about the numbers, what needs you first", () => {
  const all = numbers({ ...TWO, "": { ada: 1500 } }, { collector: null });
  all.agents[2] = { ...all.agents[2], ...stats(null) };
  all.agents[1].archived = true;
  Object.assign(all.totals, { estimatedTokens: 12 });
  assert.deepEqual(notices(seen(all), { days: 7, show: (name) => all.people[name].show }), [
    { how: "info", words: "TheDelegator isn't reading the logs of the IDEs. You see the numbers it has saved." },
    { how: "info", words: "12 tokens are an estimate. What you pay is on your provider's bill." },
    { how: "info", words: "Nothing was measured for Grace in this time." },
    { how: "info", words: "1,500 tokens belong to no known task. The total has them too." },
    { how: "info", words: "Linus is no longer in the team. The total has its tokens too." },
  ]);
  assert.deepEqual(notices(seen(numbers({ "T-1": {} }))), [], "without any numbers the page says so itself");
  assert.deepEqual(notices(seen(numbers({ "T-1": { ada: 1, linus: 1, grace: 1 } }))), []);
  const [first] = notices(seen({ ...numbers(TWO), people: undefined }));
  assert.deepEqual(first, { how: "needs-you", words: "TheDelegator was updated while it was running. Stop it and start it again." });
});

test("tasks: found by name and title, sorted by any column, and what nobody knows is last", () => {
  const { tasks } = numbers({ "T-10": { ada: 5 }, "T-2": { linus: 7 }, "": { ada: 9 }, "T-3": {} });
  const title = (id) => ({ "T-10": "Draw the map" })[id] ?? null;
  const ids = (some) => some.map((t) => t.taskId);
  assert.deepEqual(ids(find(tasks, "MAP draw", title)), ["T-10"]);
  assert.deepEqual(ids(find(tasks, "no task", title)), [null]);
  assert.deepEqual(find(tasks, "map T-2", title), []);
  assert.deepEqual(ids(sorted(tasks, { by: "task", ide: null, down: false })), [null, "T-2", "T-3", "T-10"], "10 comes after 2");
  assert.deepEqual(ids(sorted(tasks, { by: "total", ide: null, down: true })), [null, "T-2", "T-10", "T-3"]);
  assert.deepEqual(ids(sorted(tasks, { by: "total", ide: null, down: false })), ["T-10", "T-2", null, "T-3"]);
  assert.deepEqual(ids(sorted(tasks, { by: "ide", ide: "ada", down: false })), ["T-10", null, "T-2", "T-3"]);
  assert.deepEqual([sum(tasks).totalTokens, sum(tasks).coverage], [21, "partial"], "a task without a number is a gap");
  assert.deepEqual([sum(tasks, "ada").totalTokens, sum(tasks, "ada").coverage], [14, "complete"], "that somebody else did a task isn't");
  assert.deepEqual([sum(tasks, "grace").totalTokens, sum(tasks, "grace").coverage], [null, "none"]);
});

test("the file: one line per task and IDE, nothing where nobody knows, and no formulas", () => {
  const all = numbers({ '=1+1;"x"': { ada: 1200 } });
  all.agents[2].archived = true;
  Object.assign(all.tasks[0].agents.ada, { sources: ["mcp", "native-codex"], inferredTokens: 200, lastAt: "2026-01-05T12:00:00.000Z" });
  const lines = csv(seen(all), all.tasks).split("\r\n");
  assert.equal(lines[0], '"Project";"PC";"Task";"IDE";"Tokens in";"Tokens out";"From the cache";"For thinking";"Total";"Task worked out (tokens)";"Coverage";"Source";"Last counted";"Team";"Estimated (tokens)"');
  assert.equal(lines[1], `"demo";"All";"'=1+1;""x""";"ada";"1200";"0";"";"";"1200";"200";"Measured";"mcp, native-codex";"2026-01-05T12:00:00.000Z";"In the team";"0"`);
  assert.equal(lines[3], `"demo";"All";"'=1+1;""x""";"grace";"";"";"";"";"";"";"No numbers";"";"";"No longer in the team";""`);
  assert.equal(lines.length, 4);
});

// ── the page ─────────────────────────────────────────────────────────────────

test("new numbers leave the keyboard and your words where they are, also when a line moves", async (t) => {
  let usage = numbers(TWO);
  const page = await openPage(t, "tokens.html", hubSays(() => usage));
  assert.deepEqual(names(page), ["T-1", "T-2"]);
  const second = page.all(".task-name")[1];
  await page.press(second);

  usage = numbers({ ...TWO, "T-2": { linus: 99 } });
  await page.again();
  assert.deepEqual(names(page), ["T-2", "T-1"]);
  assert.equal(total(page), "130");
  assert.equal(page.all(".task-name")[0], second, "the same button, higher up");
  assert.equal(page.keyboard(), second);
  assert.equal(second.getAttribute("aria-expanded"), "true");

  const search = page.$("search");
  page.type(search, "t-1");
  usage = numbers(TWO);
  await page.again();
  assert.equal(page.$("search"), search);
  assert.deepEqual([search.value, page.keyboard()], ["t-1", search]);
  assert.deepEqual(names(page), ["T-1"]);

  // The line you were on can be gone. Then you go on from the numbers, not from the top of the page.
  page.type(search, "");
  page.all(".task-name")[1].focus();
  usage = numbers({ "T-1": { ada: 30 } });
  await page.again();
  assert.equal(page.keyboard(), page.$("report"));
});

test("it asks again by itself, but not while you look at something else", async (t) => {
  const page = await openPage(t, "tokens.html", hubSays(numbers(TWO)));
  const asked = () => page.asked.filter((path) => path.startsWith("/api/usage")).length;
  assert.equal(asked(), 1);
  await page.again();
  assert.equal(asked(), 2);
  await page.see(false);
  await page.again();
  assert.equal(asked(), 2);
  await page.see(true);
  assert.equal(asked(), 3, "right away when you come back");
  await page.press(page.named("Look for new numbers"));
  assert.equal(asked(), 4);
  assert.equal(page.$("toast").textContent, "These are the newest numbers");
});

test("other days: the old numbers are pale until the new ones are there, and never stand for them", async (t) => {
  const more = { reports: [{ href: "./hours.html", name: "Hours" }], devices: ["laptop", "desktop"].map((deviceId, i) => ({ ...numbers(TWO), deviceId, local: !i, lastSync: new Date().toISOString() })) };
  let answer = () => numbers(TWO, more);
  const page = await openPage(t, "tokens.html", hubSays((path) => answer(path)));
  const days = (say) => page.all('[name="days"]').find((el) => el.closest("label").textContent === say);
  assert.equal(page.all(".total dt")[0].textContent, "All tokens");

  let give;
  answer = () => new Promise((ok) => (give = ok));
  days("7 days").click();
  await page.turn();
  assert.match(page.asked.at(-1), /^\/api\/usage\?from=[^&]+&to=[^&]+$/);
  assert.equal(page.$("report").getAttribute("aria-busy"), "true");
  assert.equal(page.all(".total dt")[0].textContent, "All tokens", "what stands there still says what it is");
  give(numbers({ "T-2": { linus: 12 } }));
  await page.settled();
  assert.equal(page.$("report").getAttribute("aria-busy"), "false");
  assert.deepEqual([page.all(".total dt")[0].textContent, total(page)], ["Tokens in 7 days", "12"]);

  // Two choices, one after the other: the last one counts, whatever comes first.
  days("30 days").click();
  await page.turn();
  const late = give;
  answer = () => numbers(TWO, more);
  await page.press(days("All"));
  late(numbers({ "T-9": { ada: 9 } }));
  await page.settled();
  assert.deepEqual([page.all(".total dt")[0].textContent, total(page)], ["All tokens", "43"]);

  answer = () => assert.fail("The records can't be read.");
  await page.press(days("Today"));
  assert.equal(page.$("report").hidden, true, "no numbers are better than those of other days");
  assert.equal(page.$("trouble").textContent, "The numbers didn't come. This page asks again by itself. The records can't be read.");
  assert.doesNotMatch(page.$("head").textContent, /Updated/);
  assert.ok(page.named("Which PC") && page.named("Hours"), "what doesn't depend on the days stays");
});

test("when TheDelegator stops, the numbers stay and say from when they are", async (t) => {
  let here = true;
  const page = await openPage(t, "tokens.html", (path) => {
    if (!here) throw new TypeError("fetch failed");
    return hubSays(numbers(TWO))(path);
  });
  here = false;
  await page.again();
  assert.equal(page.$("offline").hidden, false);
  assert.equal(total(page), "43");
  assert.match(page.$("trouble").textContent, /^These numbers are from today at .+, newer ones didn't come\.$/);
  assert.equal(page.$("trouble").hidden, false);
  here = true;
  await page.again();
  assert.deepEqual([page.$("offline").hidden, page.$("trouble").hidden], [true, true]);
});

test("without numbers it says why, and shows the way back", async (t) => {
  const page = await openPage(t, "tokens.html", hubSays((path) => numbers(path.includes("from=") ? { "T-1": {} } : TWO)));
  const [today, week] = page.all('[name="days"]');
  await page.press(today);
  assert.match(page.$("report").textContent, /^No tokens todayNothing was measured so far\./);
  await page.press(week);
  assert.match(page.$("report").textContent, /^No tokens in this timeNothing was measured on these days\./);
  await page.press(page.named("Show the whole project"));
  assert.equal(total(page), "43");
  assert.equal(page.all('[name="days"]').find((el) => el.checked).getAttribute("value"), "0");
});

test("the first look at a new project", async (t) => {
  let usage = numbers({});
  const page = await openPage(t, "tokens.html", hubSays(() => usage));
  assert.match(page.$("report").textContent, /^No tokens counted yet.+They show up here by themselves\.$/);
  assert.equal(page.named("Show the whole project"), undefined);
  assert.equal(page.$("counting").hidden, true);
  usage = numbers({}, { collector: null });
  await page.again();
  assert.match(page.$("report").textContent, /^No tokens counted yetTheDelegator isn't reading the logs/, "then nothing shows up by itself");
});

test("a task shows what it is made of, and the file has what you see", async (t) => {
  const usage = numbers({ "T-1": { ada: 30, linus: 5 }, "T-2": { linus: 12 }, "T-3": { grace: 20 } });
  Object.assign(usage.tasks[0], { inferredTokens: 5, lastAt: new Date().toISOString() });
  Object.assign(usage.tasks[0].agents.ada, { cachedInputTokens: 1234, sources: ["native-claude"] });
  const page = await openPage(t, "tokens.html", hubSays(usage, { tasks: [{ id: "T-2", title: "Draw the map", column: "active" }] }));

  await page.press(page.all(".task-name")[0]);
  const open = page.lines("tbody.open");
  assert.deepEqual(open[2], ["From the cache", "–not known", "1,234", "", "–not known"], "Grace did nothing here, so there is nothing to know");
  assert.deepEqual(open[5], ["Source", "", "Its own log", "", ""]);
  assert.match(open[6][0], /^The IDE didn't name this task for 5 of the tokens\. TheDelegator worked it out from the time\. Last counted today at .+\.$/);
  await page.press(page.all(".task-name")[0]);
  assert.deepEqual(page.all("tbody.open"), []);

  const heads = () => page.all(".matrix th").filter((th) => th.hasAttribute("aria-sort")).map((th) => [th.textContent, th.getAttribute("aria-sort")]);
  const column = (say) => page.all(".sort").find((el) => el.textContent.endsWith(say));
  assert.deepEqual(heads(), [["Total", "descending"]]);
  const linus = column("Linus");
  await page.press(linus);
  assert.deepEqual(names(page), ["T-2Draw the map", "T-1", "T-3"]);
  assert.deepEqual(heads(), [["LLinus", "descending"]]);
  assert.equal(page.keyboard(), linus);
  await page.press(linus);
  assert.deepEqual(names(page), ["T-1", "T-2Draw the map", "T-3"], "turned around, and who has no number stays last");

  page.type(page.$("search"), "map");
  assert.deepEqual(names(page), ["T-2Draw the map"]);
  assert.match(page.$("tasks").textContent, /1 of 3$/);
  await page.press(page.named("Export CSV"));
  assert.deepEqual((await page.files[0].file.text()).split("\r\n").slice(1).map((line) => line.split(";")[2]), ['"T-2"', '"T-2"', '"T-2"']);
  page.type(page.$("search"), "nothing like it");
  assert.match(page.$("report").textContent, /No task says “nothing like it”\.$/);
  assert.equal(page.named("Export CSV").hasAttribute("disabled"), true);
});

test("two tasks that differ only in how sure they are say so in words", async (t) => {
  const usage = numbers({ "T-1": { ada: 30 }, "T-2": { ada: 30 } });
  Object.assign(usage.tasks[1], { coverage: "partial", estimatedTokens: 10 });
  const page = await openPage(t, "tokens.html", hubSays(usage));
  const [sure, unsure] = page.all(".matrix tbody").map((task) => task.querySelectorAll("td")[0]);
  assert.deepEqual([sure.textContent, sure.getAttribute("title")], ["30", null]);
  assert.deepEqual([unsure.textContent, unsure.getAttribute("title")], ["≈30*, measured in part, 10 estimated", "Measured in part, 10 estimated"]);
});
