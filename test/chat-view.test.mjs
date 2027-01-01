/**
 * What the page shows: who has seen a message and what came of it, what waits
 * for you, and the words for all of it.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { markPhase } from "../lib/plans.mjs";
import { acknowledgeAssignment, assignTask, decideDelivery, deliverAssignment } from "../lib/assignments.mjs";
import { REASON_HELP, REASON_SAY, askFirstCardOf, chatView, findMessages, forYou, pluginsOf, reasonHelpOf, taskStateFor, wakeAnswerOf } from "../lib/chat-view.mjs";
import { cancelRequest, markChatRead, postMessage } from "../lib/chat.mjs";
import { reportTask } from "../lib/guidance.mjs";
import { situation } from "../lib/obligations.mjs";
import { ANSWERS, openPermission } from "../lib/permissions.mjs";
import { markSeen, noteWindow } from "../lib/presence.mjs";
import { recordReceipt } from "../lib/receipts.mjs";
import { writeJson, writeText } from "../lib/store.mjs";
import { askCard, chatList, chips, head, planTalk, talk, taskList, teamPage, toLine } from "../templates/ui/chat-screens.js";
import { homePage } from "../templates/ui/home.js";
import { writeWakeRecord } from "../lib/wake.mjs";
import { TEAM, fakeClock, git, makeProject, startHub } from "./team-helpers.mjs";

const led = { ...structuredClone(TEAM), leadership: { lead: "linus", backup: "grace" } };

/** A project where every message comes one minute after the last one. */
function start(t, { manifest = led } = {}) {
  const project = makeProject(t, { manifest, repo: true });
  const where = { repoRoot: project.root, storageDir: project.storageDir };
  const clock = fakeClock(t);
  const headSha = git(project.root, "rev-parse", "HEAD");
  const now = () => ({ ...where, manifest: project.manifest(), bus: project.bus() });
  const work = () => ({ ...where, manifest: project.manifest() });
  return {
    where,
    clock,
    root: project.root,
    headSha,
    now,
    say(from, text, extra = {}) {
      clock.minutes(1);
      return postMessage(now(), { from, text, ...extra });
    },
    see: (agent, ...messages) => markSeen(where, { agent, ids: messages.map((m) => m.id ?? m), session: `${agent}-1` }),
    view: (what = {}) => chatView(now(), what),
    snap: () => situation({ ...now(), now: clock.now() }),
    give(receiver, taskId, content, sender = "linus") {
      clock.minutes(1);
      return assignTask({ ...work(), sender, receiver, taskId, content });
    },
    begin: (agent, taskId) => (clock.minutes(1), acknowledgeAssignment({ ...work(), agent, taskId, state: "started" })),
    deliver(agent, taskId, sha = headSha, content) {
      clock.minutes(1);
      return deliverAssignment({ ...work(), agent, taskId, sha, branch: `feat/${taskId}`, tests: { command: "npm test", result: "passed", passed: 24 }, ...(content && { content }) });
    },
    decide(sender, agent, taskId, deliveryId, verdict, content) {
      clock.minutes(1);
      return decideDelivery({ ...work(), sender, receiver: agent, agent, taskId, deliveryId, verdict, content });
    },
  };
}

const item = (view, id) => view.items.find((i) => i.id === id);

test("under what you write stands who has seen it and what came of it", (t) => {
  const { say, see, view } = start(t);
  const asked = say("human", "@Ada @Grace is the old page still used?");
  const lines = () => item(view(), asked.id).states.map(({ who, state, say: words }) => [who, state, words]);

  assert.deepEqual(lines(), [["ada", "waiting", "Waiting for Ada to see it"], ["grace", "waiting", "Waiting for Grace to see it"]]);
  see("ada", asked);
  assert.match(lines()[0][2], /^Ada has seen it/);
  assert.equal(lines()[1][2], "Waiting for Grace to see it", "each one has its own line");

  const answer = say("ada", "Yes, by the shop.", { replyTo: asked.id });
  assert.deepEqual(lines()[0], ["ada", "done", "Ada answered"]);
  assert.equal(item(view(), answer.id).quote, undefined, "an answer right under the question needs no quote");
  say("human", "Thanks.");
  const late = say("grace", "And by the old app.", { replyTo: asked.id });
  assert.deepEqual(item(view(), late.id).quote, { id: asked.id, by: "You", text: "@Ada @Grace is the old page still used?" });
});

test("a question waits above the box, not twice on the page, and your answer stands under it", (t) => {
  const { say, view } = start(t);
  const asked = say("linus", "Do we keep the old page online?", { to: "human", type: "question", options: ["Keep both", "Replace it"] });

  let now = view();
  assert.deepEqual(now.asks.map(({ id, kind, title, options }) => [id, kind, title, options.map((o) => o.label)]), [[asked.id, "question", "Linus asks you", ["Keep both", "Replace it"]]]);
  assert.equal(item(now, asked.id), undefined);
  assert.deepEqual(now.chats[0].needs, { say: "Linus asks you", count: 1 });

  const picked = say("human", "Keep both", { replyTo: asked.id });
  now = view();
  assert.deepEqual(now.asks, []);
  assert.equal(item(now, asked.id).answered, "Keep both");
  assert.equal(item(now, picked.id), undefined, "the answer you picked is not a message of its own");
  assert.equal(now.chats[0].needs, null);

  const words = say("human", "But only until Friday.", { replyTo: asked.id });
  assert.equal(item(view(), words.id).text, "But only until Friday.", "what you typed yourself is one");
});

test("a long question stays in the conversation, and only what it asks waits above the box", (t) => {
  const { say, view } = start(t);
  const asked = say("ada", `I looked at both pages.\n\n${"The old one loads three fonts. ".repeat(12)}\n\nMay I take the fonts out? I start after your answer.`, { to: "human", type: "question" });
  const { asks, items } = view();
  assert.equal(asks[0].long, true);
  assert.equal(asks[0].text, "May I take the fonts out?");
  assert.match(items.find((i) => i.id === asked.id).text, /loads three fonts/);
});

test("a blocked task says why, and what an IDE needs from you waits above the box", (t) => {
  const { clock, now, give, view } = start(t);
  const task = give("ada", "T1", "Fix the total", "human");
  const block = (agent, taskId, note) => (clock.minutes(1), reportTask({ ...now(), agent, taskId, state: "blocked", note }));
  const line = () => item(view(), task.assignmentId).states[0];
  block("ada", "T1", "The sandbox doesn't let me commit.");
  assert.deepEqual(view().asks, [], "the delegator helps first");
  assert.deepEqual([line().state, line().say, line().why], ["waiting", "Ada is blocked and waits for Linus", "The sandbox doesn't let me commit."]);

  // The delegator itself can only ask you.
  const own = give("linus", "T2", "Choose the colours", "human");
  block("linus", "T2", "Blue or green?");
  const [ask] = view().asks;
  assert.deepEqual([ask.title, ask.text, ask.show, ask.kind], ["Linus is blocked in T2", "Blue or green?", "Linus", "question"]);
  const st = item(view(), own.assignmentId).states[0];
  assert.deepEqual([st.state, st.say, st.why], ["needs-you", "Linus is blocked and needs you", "Blue or green?"]);
  assert.equal(view().tasks.find((x) => x.id === "T2").group, "you");
});

test("a question about a task that is blocked says that too", (t) => {
  const { now, say, give, view } = start(t);
  give("ada", "T1", "Fix the total");
  say("ada", "Which price is right?", { to: "human", type: "question", taskId: "T1" });
  reportTask({ ...now(), agent: "ada", taskId: "T1", state: "blocked", note: "The commit is refused, and I need the price." });
  const { asks } = view();
  assert.deepEqual(asks.map((a) => [a.title, a.text, a.more]), [["Ada asks you", "Which price is right?", "T1 is blocked: The commit is refused, and I need the price."]]);
});

test("an IDE that asks you for a file gets a yes or a no, not a question to type at", (t) => {
  const { say, view } = start(t);
  const asked = say("ada", "The login text is in there.", { to: "human", type: "question", needs: ["docs/x.md"] });
  const [ask] = view().asks;
  assert.deepEqual([ask.id, ask.kind, ask.title, ask.text], [asked.id, "files", "Ada asks for docs/x.md", "The login text is in there."]);
  assert.deepEqual(ask.options, [{ label: "Allow it for an hour", act: "open" }, { label: "No", act: "answer" }]);
});

test("a permission card says what the tool does, and what you type instead is a no", (t) => {
  const { say, view, where } = start(t);
  const { permission } = openPermission(where, { agent: "ada", key: "k", family: "app", tool: "capture_browser_scenario", title: "start a browser", taskId: null });
  const card = say("ada", "May I use REA for this: start a browser?\n\nIt opens the page once.", { to: "human", type: "question", options: Object.values(ANSWERS).slice(0, 3), metadata: { kind: "permission", permission: permission.id } });
  const [ask] = view().asks;
  assert.deepEqual([ask.kind, ask.title, ask.text, ask.more], ["permission", "Ada asks first", "May it use REA for this: start a browser?", "It opens the page once."]);
  assert.equal(ask.hint, "Or tell it what to do instead");
  say("human", "Use the screenshots in docs/", { replyTo: card.id });
  assert.deepEqual(view().asks, []);
});

test("each chat knows what waits for you and what is new since you were there", (t) => {
  const { say, view, now } = start(t);
  say("ada", "I start with the header.");
  assert.equal(view().chats[0].unread, 0, "before you ever opened the page, everything is history");
  markChatRead(now(), { chat: "everyone", upTo: view().items.at(-1).at });
  say("ada", "The header is done.");
  say("human", "Good.");
  say("grace", "Only for you: the text has a mistake.", { chat: "grace" });
  const { chats } = view();
  assert.deepEqual(chats.map((c) => c.id), ["everyone", "linus", "ada", "grace"], "one Everyone room, and your delegator is the first IDE");
  assert.deepEqual(chats.map((c) => c.unread), [1, 0, 0, 1], "your own words are never new, and what comes in a chat you never opened is");
  assert.deepEqual(chats.map((c) => c.role), ["", "Delegator", "", "Backup"]);
  assert.equal(view({ chat: "grace" }).items.length, 1);
  assert.equal(view({ chat: "nobody" }).chat.id, "everyone", "a chat that isn't there shows the shared one");
});

test("a long conversation comes in parts, and you can go to an old message", (t) => {
  const { say, view } = start(t);
  const all = Array.from({ length: 50 }, (_, n) => say("ada", `Note ${n}`));
  const first = view({ limit: 20 });
  assert.deepEqual([first.items.length, first.items[0].text, first.more], [20, "Note 30", true]);

  const earlier = view({ limit: 20, from: first.from, earlier: true });
  assert.deepEqual([earlier.items.length, earlier.items[0].text, earlier.more], [40, "Note 10", true]);
  say("ada", "Note 50");
  assert.equal(view({ limit: 20, from: earlier.from }).items[0].text, "Note 10", "new messages don't take the old ones away while you read");
  const whole = view({ limit: 20, from: earlier.from, earlier: true });
  assert.deepEqual([whole.items[0].text, whole.more], ["Note 0", false]);

  const there = view({ limit: 20, around: all[15].id });
  assert.ok(there.items.findIndex((i) => i.id === all[15].id) > 0, "with a little of what came before it");
  assert.equal(there.items.at(-1).text, "Note 50", "and everything up to now");
});

test("a delivery is a card: the work, its tests, its commit and what the reviewer said", (t) => {
  const { give, begin, deliver, decide, view, headSha } = start(t);
  give("ada", "PAGE-1", "Build the new page");
  begin("ada", "PAGE-1");
  const one = deliver("ada", "PAGE-1", headSha, "The page is ready.");
  let card = view().items.find((i) => i.delivery);
  assert.equal(card.text, "The page is ready.", "commit and tests have places of their own");
  assert.equal(card.delivery.title, "Build the new page");
  assert.equal(card.delivery.commit, headSha.slice(0, 7));
  assert.deepEqual([card.delivery.tests.ok, card.delivery.tests.command], [true, "npm test"]);
  assert.deepEqual([card.delivery.state, card.delivery.text, card.delivery.yours], ["waiting", "Waits for Linus's review", false]);
  assert.deepEqual(view().tasks.map(({ id, who, group }) => [id, who, group]), [["PAGE-1", "ada", "open"]], "delivered isn't done yet");

  decide("linus", "ada", "PAGE-1", one.deliveryId, "changes_requested", "The title is missing.");
  card = view().items.find((i) => i.id === one.deliveryId);
  assert.deepEqual([card.delivery.state, card.delivery.text], ["needs-you", "Linus asked for changes"]);
  const said = view().items.at(-1);
  assert.deepEqual([said.text, said.verdict.say], ["The title is missing.", "Asked for changes in PAGE-1"]);

  const two = deliver("ada", "PAGE-1", headSha, "Now with the title.");
  decide("linus", "ada", "PAGE-1", two.deliveryId, "accepted", "Approved.");
  assert.equal(item(view(), two.deliveryId).delivery.text, "Linus accepted it");
  assert.equal(view().items.at(-1).text, "", "a bare yes needs no words, the line under it says it");
  assert.deepEqual(view().tasks.map((x) => x.group), ["done"]);
});

test("what an IDE gives out in one breath stands under its message, not in more messages", (t) => {
  const { say, give, view } = start(t);
  const split = say("linus", "@Ada builds the page. @Grace writes the guide.");
  const page = give("ada", "PAGE-1", "Build the page");
  const guide = give("grace", "DOC-1", "Write the guide");
  const { items } = view();
  assert.deepEqual(item({ items }, split.id).states.map((s) => s.taskId), ["PAGE-1", "DOC-1"]);
  assert.equal(items.some((i) => [page.assignmentId, guide.assignmentId].includes(i.id)), false);
  assert.deepEqual(view({ task: "page-1" }).items.map((i) => i.taskId), ["PAGE-1"], "a task's own page has it");
});

test("a statement is only covered by a task that goes with it", (t) => {
  const { say, give, view, clock } = start(t);
  const line = (id) => item(view(), id).states.map((s) => [s.who, s.taskId]);

  // Right before: "I gave you the page" speaks about the task that is there already.
  give("ada", "PAGE-1", "Build the page");
  const after = say("linus", "@Ada you have the page now.");
  assert.deepEqual(line(after.id), [["ada", "PAGE-1"]]);

  // A question is never answered by a task, and neither is what another IDE says.
  const asked = say("linus", "@Ada is the page responsive?");
  assert.deepEqual(line(asked.id), [["ada", null]]);
  const other = say("grace", "@Ada the guide needs a picture of the page.");
  assert.deepEqual(line(other.id), [["ada", null]]);

  // Much later it is about something else.
  clock.minutes(45);
  const later = say("linus", "@Ada leave the footer as it is.");
  assert.deepEqual(line(later.id), [["ada", null]]);
  // And what you write yourself always gets an answer.
  const yours = say("human", "@Ada the page comes first.");
  assert.deepEqual(line(yours.id), [["ada", null]]);
});

test("what you take back disappears, and nobody owes an answer any more", (t) => {
  const { say, view, now, clock } = start(t);
  const asked = say("human", "@Ada change the colours.");
  clock.minutes(1);
  cancelRequest(now(), { by: "human", id: asked.id });
  const { items } = view();
  assert.equal(items.length, 1, "taking it back is no message of its own");
  assert.equal(items[0].states.some((s) => s.state === "waiting" || s.state === "needs-you"), false);
});

test("search looks in every chat and shows where the words are", (t) => {
  const { say, now, give } = start(t);
  say("human", "The invoice number is wrong on the last page of the export.", { chat: "ada" });
  give("grace", "DOC-7", "Explain the export");
  const found = (words) => findMessages(now(), words).map((m) => [m.chat, m.show, m.text]);
  assert.deepEqual(found("EXPORT page"), [["ada", "You", "…on the last page of the export."]]);
  assert.equal(found("doc-7").length, 1, "a task is found by its name");
  assert.deepEqual(found("  "), []);
  assert.deepEqual(found("nothing like this"), []);
});

test("the team as it is: who leads now, and nothing preset", (t) => {
  const none = start(t, { manifest: { ...structuredClone(TEAM), leadership: { lead: null } } });
  assert.deepEqual([none.view().team.lead, none.view().team.leads, none.view().team.seat], [null, null, null]);
  assert.deepEqual(none.view().team.members.map((m) => m.role), ["", "", ""]);

  const empty = start(t, { manifest: { ...structuredClone(TEAM), agents: {} } });
  assert.equal(empty.view().chat.sub, "Nobody is in the team yet");

  const { team, people } = start(t).view();
  assert.deepEqual([team.lead, team.backup, team.chosen, team.older], ["linus", "grace", true, null]);
  assert.deepEqual(team.members.map((m) => m.say), ["Not connected yet", "Not connected yet", "Not connected yet"]);
  assert.deepEqual(people.ada, { show: "Ada", ide: null, logo: null });
});

test("how an answer was checked is one line, with the tool as it was named", (t) => {
  const { say, view } = start(t);
  const line = (tool, source) => {
    const { id } = say("ada", "Done.", { checked: { tool, source, result: "2 passed" } });
    return item(view(), id).checked;
  };
  assert.deepEqual(line("node --test my_file.mjs", "my_file.mjs"), {
    say: "Checked my_file.mjs",
    tools: ["node --test my_file.mjs"],
    lines: [{ name: "node --test my_file.mjs", text: "my_file.mjs" }, { name: "Result", text: "2 passed" }],
  });
  assert.equal(line("REA inspect_web_page", "http://localhost:3000/").lines[0].name, "REA, inspect web page");
  assert.equal(line("web_search", "nodejs.org").lines[0].name, "web search");
});

test("an accepted task tells its builder they can stop, and the team it awaits integration", (t) => {
  const { give, begin, deliver, decide, now, snap, view, headSha } = start(t);
  give("ada", "PAGE-1", "Build the new page");
  begin("ada", "PAGE-1");
  const one = deliver("ada", "PAGE-1", headSha, "The page is ready.");
  decide("linus", "ada", "PAGE-1", one.deliveryId, "accepted", "Approved.");
  const a = snap().work.find((x) => x.taskId === "PAGE-1");
  assert.equal(taskStateFor(snap(), a, { viewer: "ada" }).text, "Accepted · you can stop");
  assert.equal(taskStateFor(snap(), a, { viewer: "human" }).text, `Verified on main @ ${headSha.slice(0, 7)}`);
  assert.equal(view().tasks.find((x) => x.id === "PAGE-1").text, `Verified on main @ ${headSha.slice(0, 7)}`);

  // Without a branch named on the delivery it stays the plain words.
  give("ada", "PAGE-2", "Write the notes");
  const plain = deliverAssignment({ ...now(), agent: "ada", taskId: "PAGE-2", sha: headSha, tests: { command: "npm test", result: "passed" } });
  decide("linus", "ada", "PAGE-2", plain.deliveryId, "accepted", "Approved.");
  const b = snap().work.find((x) => x.taskId === "PAGE-2");
  assert.equal(taskStateFor(snap(), b).text, `Verified on main @ ${headSha.slice(0, 7)}`, "the page is the user's view");
});

test("tasks show their reviewer, who acts next, the tests, and the commit", (t) => {
  const { give, begin, deliver, view, headSha } = start(t);
  give("ada", "PAGE-1", "Build the new page");
  begin("ada", "PAGE-1");
  deliver("ada", "PAGE-1", headSha, "The page is ready.");
  const page = view().tasks.find((x) => x.id === "PAGE-1");
  assert.equal(page.reviewer, "linus");
  assert.equal(page.nextActor, "linus");
  assert.equal(page.waitingSince != null, true);
  assert.deepEqual(page.tests, { command: "npm test", result: "passed", untested: null });
  assert.equal(page.commit, headSha.slice(0, 7));
  assert.equal(page.isPreview, true, "delivered but not decided is a preview");
  assert.equal(page.group, "open", "delivered isn't done yet");
});

test("a delivery without tests marks the task Not tested", (t) => {
  const { give, now, view, headSha } = start(t);
  give("ada", "PAGE-1", "Build the page");
  deliverAssignment({ ...now(), agent: "ada", taskId: "PAGE-1", sha: headSha, tests: { command: "npm test", result: "not_run" } });
  const page = view().tasks.find((x) => x.id === "PAGE-1");
  assert.deepEqual(page.caveats, ["Not tested"]);
  assert.equal(page.untested, null);
  assert.equal(page.isPreview, true);
});

test("an untested note becomes a caveat", (t) => {
  const { give, now, view, headSha } = start(t);
  give("ada", "PAGE-1", "Build the page");
  deliverAssignment({ ...now(), agent: "ada", taskId: "PAGE-1", sha: headSha, tests: { command: "npm test", result: "passed", untested: "the flip animation" } });
  const page = view().tasks.find((x) => x.id === "PAGE-1");
  assert.deepEqual(page.caveats, ["Not tested: the flip animation"]);
  assert.equal(page.untested, "the flip animation");
});

test("assignments nobody has started yet are pending requests", (t) => {
  const { give, begin, view } = start(t);
  give("ada", "PAGE-1", "Build the page");
  assert.deepEqual(view().assignmentRequests.map((r) => [r.taskId, r.recipient[0], r.age >= 0]), [["PAGE-1", "Ada", true]]);
  begin("ada", "PAGE-1");
  assert.equal(view().assignmentRequests.length, 0, "started assignments are no longer pending");
});

test("team members show the open questions they sent out", (t) => {
  const { say, view } = start(t);
  say("ada", "@Linus is the footer responsive?", { to: "linus", type: "question" });
  const ada = view().team.members.find((m) => m.name === "ada");
  assert.equal(ada.outgoingQuestions.length, 1);
  assert.equal(ada.outgoingQuestions[0].recipient[0], "Linus");
  assert.equal(ada.outgoingQuestions[0].taskId, null);
  assert.equal(ada.outgoingQuestions[0].age >= 0, true);
  const linus = view().team.members.find((m) => m.name === "linus");
  assert.equal(linus.outgoingQuestions.length, 0);
});

test("a delegator from older settings says the choice is still yours", (t) => {
  const older = start(t, { manifest: { ...structuredClone(TEAM), leadership: {}, agents: { ...TEAM.agents, ada: { ...TEAM.agents.ada, role: "architect" } } } });
  assert.equal(older.view().team.chosen, false);
  assert.match(older.view().team.older, /haven't chosen yet/);
  assert.equal(older.view().team.lead, "ada");
});

test("lines for IDEs speak to you on the page", () => {
  for (const [before, after] of [
    ["The user changed the team.", "You changed the team."],
    ["Ask the user, it is the user's call.", "Ask you, it is your call."],
    ["The user decides.", "You decide."],
    ["Then the user reviews it.", "Then you review it."],
    ["The user's answer counts.", "Your answer counts."],
    ["Users of the shop", "Users of the shop"],
  ]) assert.equal(forYou(before), after);
});

test("live REA engine and blueprint show on the page", (t) => {
  const project = makeProject(t, { manifest: TEAM, repo: true });
  const root = project.root;
  const prev = process.env.DELEGATOR_REA_CMD;
  const mockPath = join(root, ".delegator", "mock-rea.mjs");
  writeFileSync(mockPath, "# mock rea runtime\n");
  process.env.DELEGATOR_REA_CMD = mockPath;
  t.after(() => {
    if (prev === undefined) delete process.env.DELEGATOR_REA_CMD;
    else process.env.DELEGATOR_REA_CMD = prev;
  });

  const dir = join(root, ".delegator", "blueprint");
  writeJson(join(dir, "blueprint.json"), { projectName: "Demo", trackBlueprint: true, updatedAt: "2026-01-01T00:00:00Z" });
  writeText(join(dir, "mainidea.md"), "# The demo\n\nA tiny project.");
  writeText(join(dir, "agents.md"), "# Agents\n\n ada and linus.");
  writeText(join(dir, "skills.md"), "# Skills\n\n none yet.");
  writeText(join(dir, "rules.md"), "# Rules\n\n be kind.");
  writeText(join(dir, "MASTER_TASK_PLAN.md"), "# Plan\n\n do it.");

  const where = { repoRoot: root, storageDir: join(root, ".delegator", "messages"), manifest: project.manifest(), bus: project.bus() };
  const view = chatView(where);

  assert.equal(view.team.reaEngine.available, true, "a live engine reports available");
  assert.ok(typeof view.team.reaEngine.version === "string", `version is ${String(view.team.reaEngine.version)}`);
  for (const m of view.team.members) {
    assert.ok(
      ["Engine gateway", "Direct + engine"].includes(m.reaMode),
      `${m.name} reaMode is ${m.reaMode} while the engine is live`,
    );
  }
  assert.equal(view.blueprint.exists, true, "blueprint folder is read from disk");
  assert.equal(view.blueprint.projectName, "Demo");
  assert.equal(view.blueprint.trackBlueprint, true);
  assert.equal(view.blueprint.files.length, 5);
  assert.deepEqual(view.blueprint.files.map((f) => f.name), [
    "mainidea.md",
    "agents.md",
    "skills.md",
    "rules.md",
    "MASTER_TASK_PLAN.md",
  ]);
  assert.equal(view.blueprint.files[0].title, "The demo");
  assert.ok(typeof view.blueprint.files[0].content === "string", "document content is live markdown");
});

function writePlans(root, plans) {
  writeJson(join(root, ".delegator", "plans.json"), plans);
}

test("plans.forecast shows execution mercury from IDE phase ticks", (t) => {
  const { view, now } = start(t);
  const root = now().repoRoot;
  writePlans(root, {
    main: { title: "Main", phases: [{ id: "p1", uid: "ph_1", text: "Main phase", done: false }], done: 0, total: 1, writtenAt: "2026-01-01T00:00:00Z" },
    members: { ada: { title: "Ada", who: "ada", show: "Ada", phases: [{ id: "p2", uid: "ph_2", text: "Ada phase", done: false }], done: 0, total: 1, writtenAt: "2026-01-01T00:00:00Z" } },
  });
  const v = view();
  assert.equal(v.plans.forecast.mercuryTotal, 1, "one collaborating IDE phase");
  assert.equal(v.plans.forecast.mercuryDone, 0, "none done yet");
  assert.equal(v.plans.forecast.mercuryPercent, 0, "mercury starts at zero");
  assert.equal(v.plans.forecast.verifiedPercent, 0, "Main Plan not yet verified");
});

test("mercury rises when an IDE marks a phase done", (t) => {
  const { view, now } = start(t);
  const root = now().repoRoot;
  writePlans(root, {
    main: { title: "Main", phases: [], done: 0, total: 0, writtenAt: "2026-01-01T00:00:00Z" },
    members: { ada: { title: "Ada", who: "ada", show: "Ada", phases: [{ id: "p1", uid: "ph_a", text: "Ada phase", done: false, doneAt: null }], done: 0, total: 1, writtenAt: "2026-01-01T00:00:00Z" } },
  });
  let v = view();
  assert.equal(v.plans.forecast.mercuryPercent, 0);

  writePlans(root, {
    main: { title: "Main", phases: [], done: 0, total: 0, writtenAt: "2026-01-01T00:00:00Z" },
    members: { ada: { title: "Ada", who: "ada", show: "Ada", phases: [{ id: "p1", uid: "ph_a", text: "Ada phase", done: true, doneAt: "2026-01-01T01:00:00Z" }], done: 1, total: 1, writtenAt: "2026-01-01T00:00:00Z" } },
  });
  v = view();
  assert.equal(v.plans.forecast.mercuryPercent, 100, "mercury rises to 100%");
  assert.equal(v.plans.forecast.mercuryDone, 1);
});

test("reopening a phase lowers mercury", (t) => {
  const { view, now } = start(t);
  const root = now().repoRoot;
  const plans = {
    main: { title: "Main", phases: [], done: 0, total: 0, writtenAt: "2026-01-01T00:00:00Z" },
    members: { ada: { title: "Ada", who: "ada", show: "Ada", phases: [{ id: "p1", uid: "ph_a", text: "Ada phase", done: true, doneAt: "2026-01-01T01:00:00Z" }], done: 1, total: 1, writtenAt: "2026-01-01T00:00:00Z" } },
  };
  writePlans(root, plans);
  let v = view();
  assert.equal(v.plans.forecast.mercuryPercent, 100);

  plans.members.ada.phases[0].done = false;
  plans.members.ada.phases[0].doneAt = null;
  plans.members.ada.done = 0;
  writePlans(root, plans);
  v = view();
  assert.equal(v.plans.forecast.mercuryPercent, 0, "reopening lowers mercury");
});

test("standby plans are excluded from mercury denominator", (t) => {
  const { view, now } = start(t);
  const root = now().repoRoot;
  writePlans(root, {
    main: { title: "Main", phases: [], done: 0, total: 0, writtenAt: "2026-01-01T00:00:00Z" },
    members: {
      ada: { title: "Ada", who: "ada", show: "Ada", phases: [{ id: "p1", uid: "ph_a", text: "Ada phase", done: true, doneAt: "2026-01-01T01:00:00Z" }], done: 1, total: 1, writtenAt: "2026-01-01T00:00:00Z" },
    },
  });
  const v = view();
  assert.equal(v.plans.forecast.mercuryTotal, 1, "standby excluded from total");
  assert.equal(v.plans.forecast.mercuryDone, 1);
  assert.equal(v.plans.forecast.mercuryPercent, 100);
  const grace = v.plans.forecast.perIde.find((p) => p.who === "grace");
  assert.ok(grace, "grace row present (manifest member with no plan)");
  assert.ok(grace.standby, "grace is standby");
});

test("forecast reports divergence when execution exceeds verified Main Plan", (t) => {
  const { view, now } = start(t);
  const root = now().repoRoot;
  writePlans(root, {
    main: { title: "Main", phases: [{ id: "m1", uid: "ph_m", text: "Main phase", done: false }], done: 0, total: 1, writtenAt: "2026-01-01T00:00:00Z" },
    members: { ada: { title: "Ada", who: "ada", show: "Ada", phases: [{ id: "p1", uid: "ph_a", text: "Ada phase", done: true, doneAt: "2026-01-01T01:00:00Z" }], done: 1, total: 1, writtenAt: "2026-01-01T00:00:00Z" } },
  });
  const v = view();
  assert.equal(v.plans.forecast.mercuryPercent, 100, "execution at 100%");
  assert.equal(v.plans.forecast.verifiedPercent, 0, "Main Plan at 0%");
  assert.ok(v.plans.forecast.diverged, "diverged when execution != verified");
  assert.ok(v.plans.forecast.reviewPending, "review pending when execution ahead of verified");
});

test("ETA appears after 2 completed phase timestamps", (t) => {
  const { view, now } = start(t);
  const root = now().repoRoot;
  writePlans(root, {
    main: { title: "Main", phases: [], done: 0, total: 0, writtenAt: "2026-01-01T00:00:00Z" },
    members: { ada: { title: "Ada", who: "ada", show: "Ada", phases: [
      { id: "p1", uid: "ph_a1", text: "Phase 1", done: true, doneAt: "2026-01-01T00:00:00Z" },
      { id: "p2", uid: "ph_a2", text: "Phase 2", done: true, doneAt: "2026-01-01T00:10:00Z" },
      { id: "p3", uid: "ph_a3", text: "Phase 3", done: false, doneAt: null },
    ], done: 2, total: 3, writtenAt: "2026-01-01T00:00:00Z" } },
  });
  const v = view();
  assert.equal(v.plans.forecast.mercuryPercent, 67, "2 of 3 phases done");
  assert.ok(v.plans.forecast.elapsedMs != null, "elapsedMs set");
  assert.ok(v.plans.forecast.remainingMs != null, "remainingMs set after 2 timestamps");
});

test("token forecast shows spent and estimate", (t) => {
  const { view, now } = start(t);
  const root = now().repoRoot;
  writePlans(root, {
    main: { title: "Main", phases: [], done: 0, total: 0, writtenAt: "2026-01-01T00:00:00Z" },
    members: { ada: { title: "Ada", who: "ada", show: "Ada", phases: [{ id: "p1", uid: "ph_a", text: "Ada phase", done: true, doneAt: "2026-01-01T01:00:00Z" }], done: 1, total: 1, writtenAt: "2026-01-01T00:00:00Z" } },
  });
  const v = view({ usage: { totals: { totalTokens: 1000, coverage: "full" } } });
  assert.equal(v.plans.forecast.tokensSpent, 1000);
  assert.equal(v.plans.forecast.coverage, "full");
  assert.equal(v.plans.forecast.tokensForecast, 1000, "1000 spent at 100% = 1000 forecast");
});

test("no usage data shows no token forecast", (t) => {
  const { view, now } = start(t);
  const root = now().repoRoot;
  writePlans(root, {
    main: { title: "Main", phases: [], done: 0, total: 0, writtenAt: "2026-01-01T00:00:00Z" },
    members: { ada: { title: "Ada", who: "ada", show: "Ada", phases: [], done: 0, total: 0, writtenAt: "2026-01-01T00:00:00Z" } },
  });
  const v = view({ usage: { totals: { totalTokens: 0, coverage: "none" } } });
  assert.equal(v.plans.forecast.coverage, "none");
  assert.equal(v.plans.forecast.tokensForecast, null, "no forecast without coverage");
  assert.equal(v.plans.forecast.tokensSpent, 0);
});

test("secondLead, member availability and active parallel tracks reach the page", (t) => {
  const manifest = { ...structuredClone(TEAM), leadership: { lead: "linus", secondLead: "grace", backup: "ada" } };
  const { view, now, give } = start(t, { manifest });
  give("ada", "SL-T1", "Ada is busy on the main track");
  const root = now().repoRoot;
  writePlans(root, {
    main: { title: "Main", phases: [{ id: "m1", uid: "ph_m", text: "Main phase", done: true }], done: 1, total: 1, writtenAt: "2026-01-01T00:00:00Z" },
    members: { ada: { title: "Ada", who: "ada", show: "Ada", phases: [{ id: "p1", uid: "ph_a", text: "Ada phase", done: true }], done: 1, total: 1, writtenAt: "2026-01-01T00:00:00Z" } },
    tracks: {
      second: {
        main: { title: "Parallel main", phases: [{ id: "s1", uid: "ph_s", text: "Second phase", done: false }], done: 0, total: 1, writtenAt: "2026-01-01T00:00:00Z" },
        members: { grace: { title: "Grace", who: "grace", show: "Grace", phases: [{ id: "g1", uid: "ph_g", text: "Grace phase", done: true }], done: 1, total: 1, writtenAt: "2026-01-01T00:00:00Z" } },
      },
    },
  });

  const v = view();
  assert.equal(v.team.secondLead, "grace");
  const grace = v.team.members.find((m) => m.name === "grace");
  const ada = v.team.members.find((m) => m.name === "ada");
  assert.equal(grace.role, "Second leader");
  assert.equal(grace.availability, "Available");
  assert.equal(ada.availability, "Busy");
  assert.equal(v.chats.find((c) => c.id === "grace").role, "Second leader");

  assert.ok(Array.isArray(v.plans.tracks));
  const main = v.plans.tracks.find((t) => t.id === "main");
  const second = v.plans.tracks.find((t) => t.id === "second");
  assert.equal(main.leader, "linus");
  assert.equal(main.active, true);
  assert.equal(main.complete, true);
  assert.equal(second.leader, "grace");
  assert.equal(second.leaderShow, "Grace");
  assert.equal(second.active, true);
  assert.equal(second.complete, false);
  assert.equal(second.forecast.mercuryPercent, 100);
  assert.equal(second.forecast.verifiedPercent, 0);
});

test("plans.forecast mercury percent is available for Home summary", (t) => {
  const { view, now } = start(t);
  const root = now().repoRoot;
  writePlans(root, {
    main: { title: "Main", phases: [], done: 0, total: 0, writtenAt: "2026-01-01T00:00:00Z" },
    members: { ada: { title: "Ada", who: "ada", show: "Ada", phases: [{ id: "p1", uid: "ph_a", text: "Ada phase", done: true, doneAt: "2026-01-01T01:00:00Z" }], done: 1, total: 1, writtenAt: "2026-01-01T00:00:00Z" } },
  });
  const v = view();
  assert.equal(v.plans.forecast.mercuryPercent, 100, "Home can read Execution: 100%");
});

// ── UP5-03: working IDEs only ────────────────────────────────────────────────

const manifestForWave = {
  ...structuredClone(TEAM),
  leadership: { lead: "linus" },
  agents: {
    ...structuredClone(TEAM.agents),
    vsc: { role: "reviewer", branch: "main", owns: [], title: "Reviews code" },
  },
};

/** A wave where Ada has live work, VSC only decided a review, Linus was
 *  transferred away, and Grace kept a plan from an earlier wave. */
function waveScenario(t) {
  const { say, view, now, clock, give, root, where } = start(t, { manifest: manifestForWave });
  const given = give("ada", "UP5-T1", "Ada works in this wave", "linus");
  const moved = say("vsc", "Accepted.", { type: "review_decision", metadata: { verdict: "accepted", taskId: "UP5-T1" } });
  const linusTask = give("linus", "UP5-T2", "Transferred away", "grace");
  recordReceipt({ ...where, assignmentId: linusTask.assignmentId, kind: "transferred", by: "linus", data: { toAgent: "ada" } });
  const iso = (minutesAgo) => new Date(clock.now() - minutesAgo * 60_000).toISOString();
  const phase = (id, text) => [{ id, uid: `ph_${id}`, text, done: false }];
  writePlans(now().repoRoot, {
    main: { title: "Wave", phases: phase("m1", "Main phase"), done: 0, total: 1, writtenAt: iso(0) },
    members: {
      ada: { title: "Ada", who: "ada", show: "Ada", phases: phase("a1", "Ada phase"), done: 0, total: 1, writtenAt: iso(3) },
      vsc: { title: "VSC", who: "vsc", show: "VSC", phases: phase("v1", "Review phase"), done: 0, total: 1, writtenAt: iso(20) },
      linus: { title: "Linus", who: "linus", show: "Linus", phases: phase("l1", "Linus phase"), done: 0, total: 1, writtenAt: iso(3) },
      grace: { title: "Grace", who: "grace", show: "Grace", phases: phase("g1", "Grace phase"), done: 0, total: 1, writtenAt: iso(20) },
    },
  });
  return { view, now, root, given, moved };
}

test("wave-scoped activeAgents and inactiveAgents mark working and standby plan rows", (t) => {
  const { view } = waveScenario(t);
  const v = view();
  assert.deepEqual([...v.plans.activeAgents].sort(), ["ada", "vsc"], "live assignment and wave review decision count as working");
  assert.deepEqual([...v.plans.inactiveAgents].sort(), ["grace", "linus"], "transferred and stale plans are standby");
  const row = (who) => v.plans.members.find((m) => m.who === who);
  assert.equal(row("ada").working, true, "assignment within the 5-minute grace window is this wave");
  assert.equal(row("ada").standby, false);
  assert.equal(row("vsc").working, true, "read-only reviewer with a review decision works");
  assert.equal(row("vsc").standby, false);
  assert.equal(row("linus").standby, true, "transferred wave assignment is standby");
  assert.equal(row("linus").working, false);
  assert.equal(row("grace").standby, true, "plan older than main.writtenAt - 5 min is standby");
  for (const track of v.plans.tracks) {
    for (const m of track.members) assert.equal(typeof m.working, "boolean");
  }
  const perIde = Object.fromEntries(v.plans.forecast.perIde.map((p) => [p.who, p]));
  assert.equal(perIde.vsc.standby, false, "active read-only agent with phases moves the mercury");
  assert.equal(perIde.grace.standby, true);
  assert.equal(v.plans.forecast.mercuryTotal, 2, "only the two working IDEs count");
});

/** Minimal DOM so page builders can be exercised without a browser. */
function domStub() {
  const node = (tag) => ({
    nodeType: 1,
    nodeName: String(tag).toUpperCase(),
    dataset: {},
    attributes: {},
    children: [],
    setAttribute(k, v) { this.attributes[k] = v; },
    append(...items) { this.children.push(...items); },
    get textContent() { return this.children.map((c) => (typeof c === "string" ? c : c.textContent ?? "")).join(""); },
  });
  globalThis.document = { createElement: node, createElementNS: (_ns, tag) => node(tag), getElementById: () => null, body: { classList: { contains: () => false } } };
}

function walk(node, out = []) {
  if (Array.isArray(node)) {
    for (const c of node) walk(c, out);
  } else if (node && typeof node === "object" && node.nodeType === 1) {
    out.push(node);
    for (const c of node.children ?? []) walk(c, out);
  }
  return out;
}

test("Tasks folder, overview and Per IDE show working IDEs only, with a standby toggle", (t) => {
  domStub();
  const { view } = waveScenario(t);
  const v = view();
  const ui = { found: {}, open: new Set(), shut: new Set(), task: null };
  const ideRows = (nodes) => nodes.filter((n) => String(n.dataset?.key ?? "").startsWith("plan:") && n.dataset.key !== "plan:main").map((n) => n.dataset.key);

  const list = walk(taskList(ui, v));
  assert.deepEqual(ideRows(list), ["plan:ada", "plan:vsc"], "IDE / Model Tasks shows only working IDEs");
  const toggle = list.find((n) => n.dataset?.act === "toggle" && n.dataset?.what === "plans:standby");
  assert.ok(toggle, "the standby toggle exists");
  assert.equal(toggle.textContent, "Show standby IDEs (2)");
  assert.equal(toggle.attributes.class, "quiet");

  const overview = walk(planTalk(ui, v, { overview: true }));
  assert.ok(overview.some((n) => n.dataset?.key === "ada"), "working plan shown in overview");
  assert.ok(overview.some((n) => n.dataset?.key === "vsc"));
  assert.ok(!overview.some((n) => n.dataset?.key === "grace"), "standby plan hidden in overview");
  assert.equal(overview.find((n) => n.dataset?.what === "plans:standby")?.textContent, "Show standby IDEs (2)");
  const perIdeLists = overview.filter((n) => n.attributes?.class === "per-ide-thermometers");
  assert.ok(perIdeLists.length >= 2, "both the thermometer card and parallel tracks render Per IDE rows");
  const perIde = perIdeLists.flatMap((list) => walk(list).filter((n) => n.attributes?.class === "per-ide-row"));
  assert.equal(perIde.length, 2 * perIdeLists.length, "Per IDE lists only working IDEs, no Standby or 0/0 rows");
  assert.ok(perIde.every((n) => !n.textContent.includes("Standby")));

  ui.open.add("plans:standby");
  assert.equal(ideRows(walk(taskList(ui, v))).length, 4, "toggle reveals all IDEs in the folder");
  assert.equal(walk(planTalk(ui, v, { overview: true })).find((n) => n.dataset?.what === "plans:standby")?.textContent, "Hide standby IDEs");

  ui.open.clear();
  ui.found = { words: "grace" };
  const searched = walk(taskList(ui, v));
  assert.ok(ideRows(searched).includes("plan:grace"), "search finds a standby IDE by name");
  assert.ok(!searched.some((n) => n.dataset?.what === "plans:standby"), "no standby toggle while searching");
  ui.found = {};
  ui.task = "plan:grace";
  assert.ok(walk(planTalk(ui, v)).some((n) => n.dataset?.key === "grace"), "a direct #tasks/plan/<id> link still works");
});

// ── UP6-04: auto-wake modes, wake tiers and honest last-wake ─────────────────

function wakeConsent(root, agents) {
  writeJson(join(root, ".delegator", "consent.json"), { version: 1, agents });
}

test("team members expose wakeMode, skywakeOwn and lastWake from consent and wake records", (t) => {
  const { view, root } = start(t);
  // Auto-Wake is on by default (SkyWake), Own SkyWake is on, and nothing was recorded yet.
  for (const m of view().team.members) {
    assert.equal(m.wakeMode, "skywake");
    assert.equal(m.skywakeOwn, true);
    assert.equal(m.lastWake, null);
    assert.equal(m.lastFlight, null);
  }

  // Legacy autoStart consent, granted before wake modes existed, stays code-only wake.
  wakeConsent(root, { ada: { autoStart: true, connector: "codex-app-server", project: root, threadId: "t1", grantedAt: "2026-01-01T00:00:00Z", pausedAt: null, revokedAt: null } });
  let members = Object.fromEntries(view().team.members.map((m) => [m.name, m]));
  assert.equal(members.ada.wakeMode, "pure-code");
  assert.equal(members.linus.wakeMode, "skywake", "no consent entry keeps the default-on mode");

  // Explicit modes win; an explicit "off" opts out.
  wakeConsent(root, {
    ada: { autoStart: true, connector: "codex-app-server", project: root, threadId: "t1", wakeMode: "skywake" },
    grace: { wakeMode: "pure-code" },
    linus: { autoStart: true, wakeMode: "off" },
  });
  members = Object.fromEntries(view().team.members.map((m) => [m.name, m]));
  assert.equal(members.ada.wakeMode, "skywake");
  assert.equal(members.grace.wakeMode, "pure-code");
  assert.equal(members.linus.wakeMode, "off");

  // Explicit opt-outs stay off: revoked, paused, autoStart false and "off".
  wakeConsent(root, {
    ada: { autoStart: true, wakeMode: "skywake", revokedAt: "2026-01-01T00:00:00Z" },
    grace: { autoStart: true, wakeMode: "skywake", pausedAt: "2026-01-01T00:00:00Z" },
    linus: { autoStart: false, wakeMode: "skywake" },
  });
  members = Object.fromEntries(view().team.members.map((m) => [m.name, m]));
  for (const name of ["ada", "grace", "linus"]) assert.equal(members[name].wakeMode, "off", name);

  // Own SkyWake is separate from the wake-up choice: off only when the owner switched it off.
  wakeConsent(root, {
    ada: { wakeMode: "skywake", skywakeOwn: false },
    grace: { wakeMode: "off" },
  });
  members = Object.fromEntries(view().team.members.map((m) => [m.name, m]));
  assert.equal(members.ada.skywakeOwn, false);
  assert.equal(members.ada.wakeMode, "skywake", "Manual only and Own SkyWake are separate switches");
  assert.equal(members.grace.skywakeOwn, true);
  assert.equal(members.grace.wakeMode, "off");
  // Hub status wins for the switch too.
  assert.equal(view({ wakeStatus: { ada: { skywakeOwn: true } } }).team.members.find((m) => m.name === "ada").skywakeOwn, true);

  // Back to explicit modes for the wake-record checks.
  wakeConsent(root, {
    ada: { autoStart: true, connector: "codex-app-server", project: root, threadId: "t1", wakeMode: "skywake" },
    grace: { wakeMode: "pure-code" },
    linus: { autoStart: true, wakeMode: "off" },
  });

  // A recorded wake is only "verified awake" when its state says so; the newest record wins.
  const wakes = join(root, ".delegator", "supervision", "wakes");
  mkdirSync(wakes, { recursive: true });
  const at = (m) => `2026-01-01T00:${String(m).padStart(2, "0")}:00Z`;
  writeJson(join(wakes, "ada.json"), {
    events: [
      { state: "sent", tier: "skywake", at: at(0) },
      { state: "verified_awake", tier: "pure-code", at: at(1) },
    ],
  });
  writeJson(join(wakes, "grace.json"), { state: "sent", tier: "skywake", at: at(2) });
  members = Object.fromEntries(view().team.members.map((m) => [m.name, m]));
  assert.deepEqual([members.ada.lastWake.state, members.ada.lastWake.tier, members.ada.lastWakeTier], ["verified_awake", "pure-code", "pure-code"]);
  assert.equal(members.ada.lastWake.at, at(1));
  assert.deepEqual([members.grace.lastWake.state, members.grace.lastWake.tier], ["sent", "skywake"]);
  assert.equal(members.linus.lastWake, null);

  // A status attached by the hub is respected as well: every state, its reason in plain words and what helps.
  const attached = (lastWake) => view({ wakeStatus: { linus: { wakeMode: "skywake", lastWake } } }).team.members.find((m) => m.name === "linus");
  const verified = attached({ state: "verified", tier: "skywake", pointerFlown: true, pc: "DESKTOP-2", at: at(3) }).lastWake;
  assert.deepEqual([verified.state, verified.pointerFlown, verified.pc, verified.at], ["verified_awake", true, "DESKTOP-2", at(3)]);
  const sent = attached({ state: "sending", tier: "opensky", at: at(4) }).lastWake;
  assert.deepEqual([sent.state, sent.tier, sent.tierSay, sent.reason], ["sent", "skywake", "SkyWake", null], "an old Opensky receipt shows as SkyWake");
  const failed = attached({ state: "error", reason: "no_chat_box", at: at(5), nextTryAt: at(6), pointerFlown: false }).lastWake;
  assert.deepEqual([failed.state, failed.reason, failed.reasonSay, failed.help, failed.nextTryAt], ["failed", "no_chat_box", "Its chat box wasn't found", "Open its chat box so SkyWake can find it.", at(6)]);
  const deferred = attached({ state: "deferred", reason: "user_active", reasonSay: "You are in that window", pointerFlown: false }).lastWake;
  assert.deepEqual([deferred.state, deferred.reasonSay, deferred.help], ["deferred", "You are in that window", "It will try again when you are not working in that window."]);
  // A reason the page doesn't know never breaks it.
  assert.equal(attached({ state: "failed", reason: "something_new" }).lastWake.reasonSay, "Something else went wrong");

  // wake-meta and the event ledger together give the schedule fields too.
  const metaDir = join(root, ".delegator", "supervision", "wake-meta");
  mkdirSync(metaDir, { recursive: true });
  writeJson(join(metaDir, "grace.json"), { state: "failed", tier: "skywake-win32", reason: "no_chat_box", pointerFlown: true, pc: "DESKTOP-2", sentAt: at(7), nextTryAt: at(8) });
  const fromDisk = view().team.members.find((m) => m.name === "grace");
  assert.deepEqual([fromDisk.lastWake.state, fromDisk.lastWake.reason, fromDisk.lastWake.pointerFlown, fromDisk.lastWake.pc, fromDisk.lastWake.nextTryAt], ["failed", "no_chat_box", true, "DESKTOP-2", at(8)]);
  assert.equal(fromDisk.lastWakeTier, "skywake", "an old skywake-win32 receipt shows as SkyWake");

  // An unreadable consent file grants nothing: Auto-Wake stays off and Own SkyWake is off.
  writeFileSync(join(root, ".delegator", "consent.json"), "{ not json", "utf8");
  for (const m of view().team.members) {
    assert.equal(m.wakeMode, "off", m.name);
    assert.equal(m.skywakeOwn, false, m.name);
  }
});

test("team view exposes SkyWake 2.0 status: ready, missing parts, and an old hub", (t) => {
  const { view } = start(t);

  // Without a hub engine payload the page reads as an old hub, never as ready.
  const plain = view().team.skywakeEngine;
  assert.ok(plain, "skywakeEngine is always present on team");
  assert.equal(plain.version, "2.0");
  assert.equal(plain.hubIsOld, true);
  assert.equal(plain.ready, false);
  assert.deepEqual(plain.missing, []);
  assert.deepEqual(plain.ways, []);
  assert.equal(plain.pc, null);

  // Ready on this PC: Windows, the PC's name, the ways it may fly and no missing parts.
  const win = view({
    skywakeEngine: { version: "2.0", system: "windows", systemLabel: "Windows", pc: "DESKTOP-1", display: "windows", ready: true, ways: ["direct", "own", "front"], missing: [] },
  }).team.skywakeEngine;
  assert.deepEqual([win.ready, win.hubIsOld, win.system, win.systemLabel, win.pc, win.display], [true, false, "windows", "Windows", "DESKTOP-1", "windows"]);
  assert.deepEqual(win.ways, ["direct", "own", "front"]);
  assert.deepEqual(win.missing, []);

  // Something missing: not ready, each part in plain words with how to fix it.
  const mac = view({
    skywakeEngine: {
      version: "2.0",
      system: "darwin",
      systemLabel: "macOS",
      pc: "MacBook",
      ready: false,
      ways: [],
      missing: [
        { id: "accessibility", say: "Accessibility is off", fix: "System Settings > Privacy & Security > Accessibility" },
        { id: "helper", say: "The helper is missing", fix: null },
      ],
    },
  }).team.skywakeEngine;
  assert.equal(mac.ready, false);
  assert.equal(mac.hubIsOld, false);
  assert.equal(mac.systemLabel, "macOS");
  assert.deepEqual(mac.missing, [
    { id: "accessibility", say: "Accessibility is off", fix: "System Settings > Privacy & Security > Accessibility" },
    { id: "helper", say: "The helper is missing", fix: null },
  ]);
  // A ready flag with a missing part is still not ready.
  assert.equal(view({ skywakeEngine: { version: "2.0", ready: true, missing: [{ id: "x", say: "X is off", fix: "do x" }] } }).team.skywakeEngine.ready, false);

  // An old hub, or old SkyWake 1.0 data, reads as an old hub and never as ready.
  for (const old of [
    { version: "2.0", ready: true, hubIsOld: true, missing: [] },
    { openskyInstalled: true, platform: "win32", osLabel: "Windows", privileges: { ok: true, granted: ["UI Automation"], missing: [] } },
  ]) {
    const engine = view({ skywakeEngine: old }).team.skywakeEngine;
    assert.equal(engine.hubIsOld, true);
    assert.equal(engine.ready, false);
    assert.deepEqual(engine.missing, [], "old privilege data is not read as the new missing parts");
  }

  // The system label is derived from the platform when the hub omits it; junk ways are skipped.
  const linux = view({ skywakeEngine: { version: "2.0", platform: "linux", ready: true, ways: ["own", null, "", "front"], missing: [] } }).team.skywakeEngine;
  assert.deepEqual([linux.system, linux.systemLabel, linux.ready], ["linux", "Linux", true]);
  assert.deepEqual(linux.ways, ["own", "front"]);

  // The hub may hand the engine status over in a status bag or on wakeStatus._engine.
  const viaStatus = view({ status: { skywakeEngine: { version: "2.0", system: "windows", ready: true, missing: [] } } }).team.skywakeEngine;
  assert.equal(viaStatus.ready, true);
  const viaWake = view({ wakeStatus: { _engine: { version: "2.0", system: "windows", pc: "PC-2", ready: true, missing: [] } } }).team.skywakeEngine;
  assert.deepEqual([viaWake.ready, viaWake.pc], [true, "PC-2"]);
});

test("Team member editor has Own SkyWake, Wake-up, last wake and last flight, with Wake now and Show me", (t) => {
  domStub();
  const { view, root } = start(t);
  wakeConsent(root, { ada: { wakeMode: "skywake" }, grace: { wakeMode: "pure-code" }, linus: { autoStart: false, wakeMode: "off" } });
  const wakes = join(root, ".delegator", "supervision", "wakes");
  mkdirSync(wakes, { recursive: true });
  writeJson(join(wakes, "ada.json"), { events: [{ state: "verified_awake", tier: "skywake", pointerFlown: true, pc: "DESKTOP-1", at: "2026-01-01T00:01:00Z" }] });

  const engine = { version: "2.0", system: "windows", systemLabel: "Windows", pc: "DESKTOP-1", ready: true, ways: ["direct"], missing: [] };
  const v = view({ skywakeEngine: engine });
  const ui = { editing: "ada", sure: null, wrong: null, dark: false, open: new Set(), shut: new Set(), found: {}, task: null };
  const page = walk(teamPage(ui, v, { ides: [], tools: {} }));

  // The member rows say how each IDE is woken.
  const badge = (name) => {
    const row = page.find((n) => n.dataset?.act === "edit-member" && n.dataset?.name === name);
    return row.children.find((c) => c.attributes?.class === "member-state")?.textContent;
  };
  assert.equal(badge("ada"), "SkyWake");
  assert.equal(badge("grace"), "Code only");
  assert.equal(badge("linus"), "Manual only");

  const formOf = (name, viewNow = v, uiNow = ui) => {
    const pageNow = walk(teamPage({ ...uiNow, editing: name }, viewNow, { ides: [], tools: {} }));
    const form = pageNow.find((n) => n.nodeName === "FORM" && n.attributes?.["data-submit"] === "save-member" && n.dataset?.name === name);
    return { form, nodes: walk(form) };
  };

  // Own SkyWake: a switch, on by default, with what it means and where what it sees goes.
  const ada = formOf("ada");
  const ownSwitch = ada.nodes.find((n) => n.nodeName === "INPUT" && n.attributes?.["data-change"] === "skywake-own");
  assert.ok(ownSwitch, "Own SkyWake switch is in the editor");
  assert.equal(ownSwitch.dataset.agent, "ada");
  assert.equal(ownSwitch.attributes.type, "checkbox");
  assert.equal(ownSwitch.attributes.role, "switch");
  assert.ok("checked" in ownSwitch.attributes, "on by default");
  assert.match(ada.form.textContent, /May work in other programs on its own\. Risky steps ask you first\./);
  assert.match(ada.form.textContent, /What it sees goes to this IDE's AI provider\./);
  // Off says it stays inside its own window.
  const offV = view({ skywakeEngine: engine, wakeStatus: { ada: { skywakeOwn: false } } });
  const adaOff = formOf("ada", offV);
  const offSwitch = adaOff.nodes.find((n) => n.attributes?.["data-change"] === "skywake-own");
  assert.ok(!("checked" in offSwitch.attributes), "off when the owner switched it off");
  assert.match(adaOff.form.textContent, /Stays inside its own window\./);
  assert.doesNotMatch(adaOff.form.textContent, /May work in other programs on its own/);

  // Wake-up: three plain choices with the stored values kept.
  const wakeSelect = ada.nodes.find((n) => n.nodeName === "SELECT" && n.attributes?.["data-change"] === "wake-mode");
  assert.deepEqual(
    wakeSelect.children.filter((c) => c.nodeName === "OPTION").map((o) => [o.attributes.value, o.textContent]),
    [["skywake", "SkyWake"], ["pure-code", "Code only"], ["off", "Manual only"]],
  );
  assert.equal(wakeSelect.children.find((c) => c.nodeName === "OPTION" && "selected" in c.attributes)?.attributes.value, "skywake");
  assert.ok(ada.nodes.some((n) => n.nodeName === "SMALL" && n.textContent === "SkyWake writes one line into its chat. Code only never touches a window. Manual only: nobody wakes it."));
  assert.equal(formOf("grace").nodes.find((n) => n.attributes?.["data-change"] === "wake-mode").children.find((c) => "selected" in c.attributes)?.attributes.value, "pure-code");
  assert.equal(formOf("linus").nodes.find((n) => n.attributes?.["data-change"] === "wake-mode").children.find((c) => "selected" in c.attributes)?.attributes.value, "off");

  // Last wake: one line with the time, and the SkyWake mark only when the pointer flew.
  const hhmm = (iso) => new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
  const lastWake = ada.nodes.find((n) => n.attributes?.class === "wake-last");
  assert.equal(lastWake?.textContent, `Woken at ${hhmm("2026-01-01T00:01:00Z")}`);
  const mark = ada.nodes.find((n) => n.nodeName === "IMG" && n.attributes?.src === "/ui/logos/skywake.svg");
  assert.ok(mark, "the SkyWake mark stands beside the last wake when the pointer flew");
  assert.equal(mark.attributes.alt, "");
  assert.equal(mark.attributes.class, "wake-mark wake-last-mark");

  // Wake now and Show me: two buttons; Manual only keeps Show me and hides Wake now.
  const acts = (nodes) => nodes.filter((n) => n.dataset?.act === "wake" || n.dataset?.act === "demo").map((n) => [n.dataset.act, n.dataset.agent, n.textContent]);
  assert.deepEqual(acts(ada.nodes), [["wake", "ada", "Wake now"], ["demo", "ada", "Show me"]]);
  assert.deepEqual(acts(formOf("linus").nodes), [["demo", "linus", "Show me"]], "Manual only hides Wake now");
  // While one runs, that button says Flying... and neither can be pressed again.
  const flying = formOf("ada", v, { ...ui, flying: { agent: "ada", act: "wake" } });
  const buttons = flying.nodes.filter((n) => n.dataset?.act === "wake" || n.dataset?.act === "demo");
  assert.deepEqual(buttons.map((n) => [n.dataset.act, n.textContent]), [["wake", "Flying..."], ["demo", "Show me"]]);
  assert.ok(buttons.every((n) => "disabled" in n.attributes), "both buttons are disabled while it runs");
  const flyingDemo = formOf("ada", v, { ...ui, flying: { agent: "ada", act: "demo" } });
  assert.deepEqual(flyingDemo.nodes.filter((n) => n.dataset?.act === "demo").map((n) => n.textContent), ["Flying..."]);

  // The chat header keeps Wake it for any wake-up choice but Manual only, and never for your own chat.
  const uiChat = { section: "chats", chat: "ada", dark: false, task: null };
  assert.ok(walk(head(uiChat, view({ chat: "ada" }))).some((n) => n.dataset?.act === "wake" && n.dataset?.agent === "ada"));
  assert.ok(!walk(head({ ...uiChat, chat: "linus" }, view({ chat: "linus" }))).some((n) => n.dataset?.act === "wake"), "no wake button for Manual only");
  assert.ok(!walk(head({ ...uiChat, chat: "everyone" }, view({ chat: "everyone" }))).some((n) => n.dataset?.act === "wake"), "no wake button for your own chat");
});

// ── SW20-05: SkyWake 2.0 on the Team page ────────────────────────────────────

test("skywakeFlights exposes the flights in the air now and each member's last flight", (t) => {
  const { view } = start(t);

  // Nobody flying: an empty list, never a crash, even with junk or an old hub.
  for (const raw of [null, {}, [], { now: null }, "old", { now: [{}, null, { label: "no flight id" }] }]) {
    const v = view({ skywakeFlights: raw });
    assert.deepEqual(v.team.skywakeFlights, [], JSON.stringify(raw));
    for (const m of v.team.members) assert.equal(m.lastFlight, null);
  }

  const flight = (n, extra = {}) => ({
    flight: `f${n}`,
    agent: "opencode",
    label: `OpenCode → Edge ${n}`,
    colour: "#15803D",
    program: "Edge",
    title: `Window ${n}`,
    why: `fill in the test form ${n}`,
    steps: n,
    startedAt: `2026-01-01T00:0${n}:00Z`,
    pc: "DESKTOP-1",
    system: "windows",
    ...extra,
  });

  // One flight, then three flights, each kept with its colour, why and start time.
  const one = view({ skywakeFlights: { now: [flight(1)], last: {} } }).team;
  assert.equal(one.skywakeFlights.length, 1);
  assert.deepEqual(
    { ...one.skywakeFlights[0], startedAt: one.skywakeFlights[0].startedAt },
    { flight: "f1", agent: "opencode", label: "OpenCode → Edge 1", colour: "#15803D", program: "Edge", title: "Window 1", why: "fill in the test form 1", steps: 1, startedAt: "2026-01-01T00:01:00Z", pc: "DESKTOP-1", system: "windows" },
  );
  const three = view({ skywakeFlights: { now: [flight(1), flight(2, { flight: "f2", label: "Grok → Notepad" }), flight(3, { flight: "f3", colour: "" })], last: {} } }).team.skywakeFlights;
  assert.deepEqual(three.map((f) => [f.flight, f.label, f.colour]), [["f1", "OpenCode → Edge 1", "#15803D"], ["f2", "Grok → Notepad", "#15803D"], ["f3", "OpenCode → Edge 3", ""]]);
  // A bare list works too, and a missing label falls back to "Agent → program".
  const bare = view({ skywakeFlights: [{ flight: "f9", agent: "grok", program: "Edge", why: "open the test page" }] }).team.skywakeFlights;
  assert.deepEqual([bare.length, bare[0].label, bare[0].why, bare[0].colour, bare[0].steps], [1, "grok → Edge", "open the test page", "", 0]);

  // Last flight per member: from skywakeFlights.last, or attached by the hub; an unknown reason never breaks it.
  const last = {
    ada: { program: "Edge", why: "fill in the test form", ok: true, reason: null, reasonSay: null, steps: 3, at: "2026-01-01T00:40:00Z", pc: "DESKTOP-1", system: "windows" },
    grace: { program: "Edge", why: "fill in the test form", ok: false, reason: "stopped", reasonSay: "It was stopped", steps: 1, at: "2026-01-01T00:41:00Z" },
  };
  const v = view({ skywakeFlights: { now: [], last } });
  const byName = Object.fromEntries(v.team.members.map((m) => [m.name, m]));
  assert.deepEqual(byName.ada.lastFlight, { program: "Edge", why: "fill in the test form", ok: true, reason: null, reasonSay: null, steps: 3, at: "2026-01-01T00:40:00Z", pc: "DESKTOP-1", system: "windows" });
  assert.deepEqual([byName.grace.lastFlight.program, byName.grace.lastFlight.ok, byName.grace.lastFlight.reason, byName.grace.lastFlight.reasonSay], ["Edge", false, "stopped", "It was stopped"]);
  const unknown = view({ skywakeFlights: { now: [], last: { ada: { program: "Edge", ok: false, reason: "meteor", at: "bad date" } } } }).team.members.find((m) => m.name === "ada").lastFlight;
  assert.deepEqual([unknown.reason, unknown.reasonSay, unknown.at, unknown.steps, unknown.why], ["failed", "Something else went wrong", null, 0, ""]);
  // Hub status attached to the member wins over the list.
  const attached = view({ wakeStatus: { ada: { lastFlight: { program: "Notepad", why: "write a note", ok: true, steps: 1, at: "2026-01-01T00:50:00Z" } } }, skywakeFlights: { now: [], last } }).team.members.find((m) => m.name === "ada").lastFlight;
  assert.deepEqual([attached.program, attached.why], ["Notepad", "write a note"]);
});

test("an old Opensky or Win32 receipt shows as SkyWake, and each member's tier comes from status or the newest record", (t) => {
  const { view, root } = start(t);
  for (const m of view().team.members) {
    assert.equal(m.lastWakeTier, null);
    assert.equal(m.lastWake, null);
  }

  const wakes = join(root, ".delegator", "supervision", "wakes");
  mkdirSync(wakes, { recursive: true });
  writeJson(join(wakes, "ada.json"), {
    events: [
      { state: "sent", tier: "pure-code", at: "2026-01-01T00:00:00Z" },
      { state: "sent", tier: "opensky", at: "2026-01-01T00:02:00Z" },
    ],
  });
  writeJson(join(wakes, "grace.json"), { state: "sent", tier: "skywake", dryRun: true, at: "2026-01-01T00:03:00Z" });
  writeJson(join(wakes, "linus.json"), { events: [{ state: "sent", tier: "skywake-win32", at: "2026-01-01T00:04:00Z" }] });

  let members = Object.fromEntries(view().team.members.map((m) => [m.name, m]));
  assert.equal(members.ada.lastWakeTier, "skywake", "an old opensky receipt shows as SkyWake");
  assert.equal(members.ada.lastWake.tier, "skywake");
  assert.equal(members.ada.lastWake.tierSay, "SkyWake");
  assert.equal(members.grace.lastWakeTier, "dry-run");
  assert.equal(members.linus.lastWakeTier, "skywake", "an old skywake-win32 receipt shows as SkyWake");

  // Hub records that name the CLI/HTTP wake or a missing-privilege hold map to the page tiers too.
  writeJson(join(wakes, "ada.json"), { state: "sent", tier: "opencode-http", at: "2026-01-01T00:05:00Z" });
  writeJson(join(wakes, "grace.json"), { state: "deferred", tier: "opensky", reason: "missing_privilege", at: "2026-01-01T00:06:00Z" });
  members = Object.fromEntries(view().team.members.map((m) => [m.name, m]));
  assert.equal(members.ada.lastWakeTier, "pure-code");
  assert.equal(members.grace.lastWakeTier, "dry-run");
  assert.equal(members.grace.lastWake.reason, "not_allowed", "old missing_privilege reads as not_allowed");

  // Hub status wins over the file, and a dry-run test wake is named dry-run.
  members = Object.fromEntries(
    view({
      wakeStatus: {
        ada: { lastWakeTier: "pure-code" },
        grace: { lastWakeTier: "opensky" },
        linus: { lastWake: { state: "sent", tier: "pure-code", dryRun: true } },
      },
    }).team.members.map((m) => [m.name, m]),
  );
  assert.equal(members.ada.lastWakeTier, "pure-code");
  assert.equal(members.grace.lastWakeTier, "skywake", "an old opensky tier from the hub shows as SkyWake");
  assert.equal(members.linus.lastWakeTier, "dry-run");
});

test("Team screen shows SkyWake 2.0: ready, can't fly yet with what helps, or an old hub", (t) => {
  domStub();
  const { view } = start(t);
  const ui = { editing: null, sure: null, wrong: null, dark: false, open: new Set(), shut: new Set(), found: {}, task: null };
  const engine = (what) => ({ version: "2.0", system: "windows", systemLabel: "Windows", pc: "DESKTOP-1", display: "windows", ready: true, ways: ["direct", "own", "front"], missing: [], ...what });
  const barOf = (v) => {
    const nodes = walk(teamPage(ui, v, { ides: [], tools: {} }));
    return nodes.find((n) => n.dataset?.what === "skywake-engine");
  };
  const markOf = (root) => walk(root).find((n) => n.nodeName === "IMG" && n.attributes?.src === "/ui/logos/skywake.svg");

  // Ready: the SkyWake 2.0 card, the mark, and what it means in plain sentences.
  const ready = barOf({ ...view({ skywakeEngine: engine() }), port: "4151" });
  assert.ok(ready, "SkyWake 2.0 card is on #team");
  const readyText = walk(ready).map((n) => n.textContent).join(" | ");
  assert.match(readyText, /SkyWake 2\.0/);
  assert.match(readyText, /Ready on Windows/);
  assert.match(readyText, /Every IDE has its own pointer for jobs outside its window\. Your mouse and keyboard stay yours\./);
  assert.doesNotMatch(readyText, /Opensky/i, "the word Opensky is gone from every text");
  assert.doesNotMatch(readyText, /SkyWake 1\.0/);
  assert.ok(markOf(ready), "the card shows /ui/logos/skywake.svg");
  assert.equal(markOf(ready).attributes.alt, "", "the mark is decorative; the words say what it is");
  assert.ok(!walk(ready).some((n) => n.nodeName === "USE" && n.attributes?.href === "/ui/icons.svg#alert-circle"), "no alert icon when ready");
  assert.equal(walk(ready).some((n) => n.dataset?.what === "skywake-flights"), false, "no flight list when nobody flies");

  // Something missing: Can't fly yet, each part in plain words, and its fix as code with a Copy button.
  const missing = barOf(
    view({
      skywakeEngine: engine({
        system: "darwin",
        systemLabel: "macOS",
        pc: "MacBook",
        ready: false,
        ways: [],
        missing: [
          { id: "accessibility", say: "Accessibility is off", fix: "open System Settings and allow SkyWake" },
          { id: "helper", say: "The helper is missing", fix: null },
        ],
      }),
    }),
  );
  const missingText = walk(missing).map((n) => n.textContent).join(" | ");
  assert.match(missingText, /Can't fly yet/);
  assert.match(missingText, /Accessibility is off/);
  assert.match(missingText, /The helper is missing/);
  assert.ok(walk(missing).some((n) => n.nodeName === "USE" && n.attributes?.href === "/ui/icons.svg#alert-circle"), "missing parts show the alert icon");
  const fixes = walk(missing).filter((n) => n.attributes?.class === "command");
  assert.equal(fixes.length, 1, "a missing part without a fix shows no command");
  assert.match(fixes[0].textContent, /open System Settings and allow SkyWake/);
  assert.equal(walk(fixes[0]).find((n) => n.dataset?.act === "copy")?.dataset.text, "open System Settings and allow SkyWake", "the Copy button copies the fix");

  // Old hub: say so plainly, with the restart command for this page's port and a Copy button.
  const old = barOf({ ...view({ skywakeEngine: engine({ hubIsOld: true, ready: false }) }), port: "4199" });
  const oldText = walk(old).map((n) => n.textContent).join(" | ");
  assert.match(oldText, /This page runs older code than the project folder\. Restart it to use the new SkyWake\./);
  const restart = walk(old).find((n) => n.attributes?.class === "command");
  assert.ok(restart);
  assert.match(restart.textContent, /chat --port=4199 --replace/);
  assert.equal(walk(restart).find((n) => n.dataset?.act === "copy")?.dataset.text, walk(restart).find((n) => n.nodeName === "CODE")?.textContent);
  assert.doesNotMatch(oldText, /Ready on|Can't fly yet/);
  assert.doesNotMatch(oldText, /Opensky/i);
});

test("In the air now shows one line per flight with Stop, and Stop all only with two or more", (t) => {
  domStub();
  const { view } = start(t);
  const ui = { editing: null, sure: null, wrong: null, dark: false, open: new Set(), shut: new Set(), found: {}, task: null };
  const engine = { version: "2.0", system: "windows", systemLabel: "Windows", pc: "DESKTOP-1", ready: true, ways: ["direct"], missing: [] };
  const flight = (n, extra = {}) => ({
    flight: `f${n}`,
    agent: n === 2 ? "grok" : "opencode",
    label: n === 2 ? "Grok → Notepad" : `OpenCode → Edge ${n}`,
    colour: n === 2 ? "#334155" : "#15803D",
    program: "Edge",
    title: "Test form",
    why: n === 3 ? "fill in the very long test form that keeps going and going across lines" : `fill in the test form ${n}`,
    steps: n,
    startedAt: `2026-01-01T00:0${n}:00Z`,
    pc: "DESKTOP-1",
    system: "windows",
    ...extra,
  });
  const barOf = (flights) => {
    const nodes = walk(teamPage(ui, view({ skywakeEngine: engine, skywakeFlights: { now: flights, last: {} } }), { ides: [], tools: {} }));
    return nodes.find((n) => n.dataset?.what === "skywake-engine");
  };
  const hhmm = (iso) => new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

  // One flight: a line with its arrow in the flight's colour, who and where, why, since when, and Stop.
  const one = barOf([flight(1)]);
  const list = walk(one).find((n) => n.dataset?.what === "skywake-flights");
  assert.ok(list, "In the air now is on the same card");
  assert.match(list.textContent, /In the air now/);
  const rows = walk(list).filter((n) => n.attributes?.class === "flight");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].children[0].textContent, "OpenCode → Edge 1");
  assert.equal(rows[0].children[0].children[0].nodeName, "SVG");
  assert.equal(rows[0].children[0].children[0].children[0].attributes.fill, "#15803D", "the arrow is drawn in the flight's colour");
  assert.equal(rows[0].children[1].textContent, "fill in the test form 1");
  assert.match(rows[0].children[2].textContent, new RegExp(`since ${hhmm("2026-01-01T00:01:00Z")}`));
  const stop = walk(rows[0]).find((n) => n.dataset?.act === "stop-flight");
  assert.equal(stop?.dataset.flight, "f1");
  assert.equal(stop?.textContent, "Stop");
  assert.equal(walk(list).some((n) => n.dataset?.act === "stop-all-flights"), false, "no Stop all with one flight");

  // Three flights: one Stop each, and Stop all once.
  const three = barOf([flight(1), flight(2), flight(3)]);
  const list3 = walk(three).find((n) => n.dataset?.what === "skywake-flights");
  const stops = walk(list3).filter((n) => n.dataset?.act === "stop-flight");
  assert.deepEqual(stops.map((n) => n.dataset.flight), ["f1", "f2", "f3"]);
  assert.equal(walk(list3).filter((n) => n.dataset?.act === "stop-all-flights").length, 1);
  assert.equal(walk(list3).find((n) => n.dataset?.act === "stop-all-flights").textContent, "Stop all");
  const rows3 = walk(list3).filter((n) => n.attributes?.class === "flight");
  assert.equal(rows3.length, 3);
  assert.match(rows3[2].textContent, /fill in the very long test form that keeps going and going across lines/, "a long reason stays whole; the line wraps");
  assert.equal(rows3[1].children[0].children[0].children[0].attributes.fill, "#334155");

  // Nobody flying: no In the air now at all.
  const none = barOf([]);
  assert.equal(walk(none).some((n) => n.dataset?.what === "skywake-flights"), false);
});

test("Each IDE's last wake and last flight read in plain words, with the PC name and the SkyWake mark only when they apply", (t) => {
  domStub();
  const { view } = start(t);
  const engine = { version: "2.0", system: "windows", systemLabel: "Windows", pc: "DESKTOP-1", ready: true, ways: ["direct"], missing: [] };
  const hhmm = (iso) => new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
  const at = "2026-01-01T14:32:00Z";
  const next = "2026-01-01T14:37:00Z";
  const form = (extra = {}) => {
    const v = view({ skywakeEngine: engine, wakeStatus: { ada: { wakeMode: "skywake", skywakeOwn: true, ...extra } } });
    const nodes = walk(teamPage({ editing: "ada", sure: null, wrong: null, dark: false, open: new Set(), shut: new Set(), found: {}, task: null }, v, { ides: [], tools: {} }));
    return walk(nodes.find((n) => n.nodeName === "FORM" && n.attributes?.["data-submit"] === "save-member" && n.dataset?.name === "ada"));
  };
  const line = (extra, cls = "wake-last") => {
    const nodes = form(extra);
    const el = nodes.find((n) => n.attributes?.class === cls);
    return { nodes, el, text: el?.textContent ?? "" };
  };

  // verified_awake: Woken at 14:32; the mark stands beside it only when the pointer flew.
  const verified = line({ lastWake: { state: "verified_awake", reasonSay: null, pointerFlown: true, pc: "DESKTOP-1", at } });
  assert.equal(verified.text, `Woken at ${hhmm(at)}`);
  assert.ok(verified.nodes.some((n) => n.nodeName === "IMG" && n.attributes?.src === "/ui/logos/skywake.svg" && n.attributes?.class === "wake-mark wake-last-mark"));
  const noPointer = line({ lastWake: { state: "verified_awake", pointerFlown: false, pc: "DESKTOP-1", at } });
  assert.equal(noPointer.text, `Woken at ${hhmm(at)}`);
  assert.equal(noPointer.nodes.some((n) => n.nodeName === "IMG" && n.attributes?.src === "/ui/logos/skywake.svg"), false, "no SkyWake mark when the pointer did not fly");

  // sent: Called at 14:32, no answer yet.
  assert.equal(line({ lastWake: { state: "sent", pointerFlown: false, at } }).text, `Called at ${hhmm(at)}, no answer yet`);

  // failed: the reason from the server and when it tries next, plus what helps in a small line.
  const failed = line({ lastWake: { state: "failed", reason: "no_chat_box", reasonSay: "Its chat box wasn't found", pointerFlown: false, at, nextTryAt: next } });
  assert.equal(failed.text, `Not reached at ${hhmm(at)}: its chat box wasn't found. Next try ${hhmm(next)}`);
  assert.equal(failed.nodes.find((n) => n.attributes?.class === "wake-help")?.textContent, "Open its chat once.");

  // deferred: Waiting: you are in that window.
  assert.equal(line({ lastWake: { state: "deferred", reason: "user_active", reasonSay: "You are in that window", pointerFlown: false } }).text, "Waiting: you are in that window");

  // The PC's name only when it isn't this one.
  assert.equal(line({ lastWake: { state: "verified_awake", pointerFlown: true, pc: "DESKTOP-2", at } }).text, `Woken at ${hhmm(at)} on DESKTOP-2`);

  // lastFlight: what it did and how many steps, or that you stopped it.
  assert.equal(line({ lastFlight: { program: "Edge", why: "filled in the test form", ok: true, reason: null, reasonSay: null, steps: 3, at } }, "wake-flight").text, `Edge, ${hhmm(at)}: filled in the test form, 3 steps`);
  assert.equal(line({ lastFlight: { program: "Edge", why: "filled in the test form", ok: false, reason: "stopped", reasonSay: "It was stopped", steps: 2, at } }, "wake-flight").text, `Edge, ${hhmm(at)}: stopped by you`);
  assert.equal(line({ lastFlight: { program: "Edge", why: "fill in the test form", ok: false, reason: "no_chat_box", reasonSay: "Its chat box wasn't found", steps: 0, at } }, "wake-flight").text, `Edge, ${hhmm(at)}: its chat box wasn't found`);
});

test("A risky SkyWake step asks in its own words with Allow once, Allow for this task and Deny", (t) => {
  domStub();
  const { view, say, where } = start(t);
  const { permission } = openPermission(where, { agent: "ada", key: "skywake-send", family: "skywake", tool: "skywake_act", title: "press 'Send' in Edge (Test form)", taskId: null });
  say("ada", "Ada wants to press 'Send' in Edge (Test form). It counts as risky because it sends something.", {
    to: "human",
    type: "question",
    options: [ANSWERS.once, ANSWERS.task, ANSWERS.no],
    metadata: { kind: "permission", permission: permission.id },
  });
  const v = view();
  const ask = v.asks.find((a) => a.kind === "permission");
  assert.ok(ask, "the risky step waits for you");
  assert.deepEqual([ask.title, ask.text, ask.more], ["Ada asks first", "Ada wants to press 'Send' in Edge (Test form). It counts as risky because it sends something.", ""]);
  assert.deepEqual(ask.options.map((o) => o.label), ["Allow once", "Allow for this task", "Deny"]);
  const card = walk(askCard({ task: null }, v, v.asks, v.asks.indexOf(ask)));
  const cardText = card.map((n) => n.textContent).join(" | ");
  assert.match(cardText, /press 'Send' in Edge \(Test form\)/);
  assert.doesNotMatch(cardText, /REA/, "no REA words leak into a SkyWake question");
  assert.deepEqual(card.filter((n) => n.dataset?.act === "choose").map((n) => n.textContent), ["Allow once", "Allow for this task", "Deny"]);

  // A risky step whose message has no options still offers the three answers.
  const second = openPermission(where, { agent: "ada", key: "skywake-delete", family: "skywake", tool: "skywake_act", title: "delete the draft", taskId: null });
  say("ada", "Ada wants to delete the draft in Notepad (Draft). It counts as risky because it deletes something.", { to: "human", type: "question", metadata: { kind: "permission", permission: second.permission.id } });
  const secondAsk = view().asks.find((a) => a.kind === "permission" && /delete the draft/.test(a.text));
  assert.ok(secondAsk, "the second risky step waits too");
  assert.deepEqual(secondAsk.options.map((o) => o.label), ["Allow once", "Allow for this task", "Deny"]);
});

// ── SW20-05 p2: the plans page draws the parallel track too ──────────────────

test("Tasks overview draws each parallel track: main plan, IDE plans with phases and Copy prompt, open active first", (t) => {
  domStub();
  const manifest = { ...structuredClone(TEAM), leadership: { lead: "linus", secondLead: "grace" } };
  const { view, now, where } = start(t, { manifest });
  const root = now().repoRoot;
  const iso = "2026-01-01T00:00:00Z";
  writePlans(root, {
    main: { title: "Main", phases: [{ id: "m1", uid: "ph_m", text: "Main phase", done: false }], done: 0, total: 1, writtenAt: iso },
    members: { ada: { title: "Ada", who: "ada", show: "Ada", phases: [{ id: "a1", uid: "ph_a", text: "Ada phase", done: false }], done: 0, total: 1, writtenAt: iso } },
    tracks: {
      second: {
        main: { title: "SkyWake 2.0", detail: "Every IDE gets its own wings", phases: [{ id: "s1", uid: "ph_s", text: "Second phase", done: true }], done: 1, total: 1, writtenAt: iso },
        members: { grace: { title: "Grace track", who: "grace", show: "Grace", phases: [{ id: "g1", uid: "ph_g", text: "Grace phase", done: true }], done: 1, total: 1, writtenAt: iso } },
      },
      third: {
        main: { title: "Third main", phases: [{ id: "t1", uid: "ph_t", text: "Third phase", done: false }], done: 0, total: 1, writtenAt: iso },
        members: { ada: { title: "Ada on third", who: "ada", show: "Ada", phases: [{ id: "t2", uid: "ph_t2", text: "Ada third phase", done: false }], done: 0, total: 1, writtenAt: iso } },
      },
    },
  });

  const v = view();
  const ui = { found: {}, open: new Set(), shut: new Set(), task: null };
  const nodes = walk(planTalk(ui, v, { overview: true }));

  // The primary main plan and IDE plans are still there.
  assert.ok(nodes.some((n) => n.attributes?.class === "plan-card" && n.children.some((c) => c.textContent === "Main Task")));
  assert.ok(nodes.some((n) => n.attributes?.class === "plans-each" && n.textContent === "IDE / Model Tasks"));
  assert.ok(nodes.some((n) => n.attributes?.class === "parallel-tracks"), "the small parallel-track summary card stays");

  // Each parallel track is drawn as a section with its main plan, then each IDE's plan.
  const sections = nodes.filter((n) => n.attributes?.class === "track-plans");
  assert.deepEqual(sections.map((s) => s.dataset.track), ["third", "second"], "an active track whose main plan is still open comes before a finished one");

  const second = sections.find((s) => s.dataset.track === "second");
  const secondNodes = walk(second);
  assert.ok(secondNodes.some((n) => n.attributes?.class === "plans-each" && n.textContent === "Parallel track"));
  assert.ok(secondNodes.some((n) => n.attributes?.class === "badge" && n.textContent === "Leader: Grace"));
  assert.ok(secondNodes.some((n) => n.attributes?.class === "badge done-badge" && n.textContent === "Done"), "a finished track says Done");
  assert.ok(secondNodes.some((n) => n.attributes?.class === "plan-title" && n.textContent === "SkyWake 2.0"), "the track's main plan is drawn");
  assert.ok(secondNodes.some((n) => n.textContent === "Track main plan"));
  assert.ok(secondNodes.some((n) => n.attributes?.class === "plan-title" && n.textContent === "Grace track"), "each IDE plan of the track is drawn");

  const s1 = secondNodes.find((n) => n.dataset?.act === "toggle-phase" && n.dataset?.phase === "s1");
  assert.ok(s1, "the track main plan has tickable phases");
  assert.deepEqual([s1.dataset.plan, s1.dataset.track, s1.dataset.done], ["main", "second", "false"]);
  const g1 = secondNodes.find((n) => n.dataset?.act === "toggle-phase" && n.dataset?.phase === "g1");
  assert.deepEqual([g1.dataset.plan, g1.dataset.track, g1.attributes["aria-checked"]], ["grace", "second", "true"]);

  // Copy prompt works for the track's plans, and its Personal Prompt toggle does not collide with the primary track.
  const copies = secondNodes.filter((n) => n.dataset?.act === "copy");
  assert.ok(copies.length >= 2, "the track main plan and the IDE plan both have Copy prompt");
  assert.ok(copies.some((n) => n.dataset.text && n.dataset.text.length > 20), "Copy prompt carries the full prompt text");
  assert.ok(copies.some((n) => n.textContent === "Copy prompt"));
  assert.ok(secondNodes.some((n) => n.dataset?.act === "toggle" && n.dataset?.what === "prompt:second:grace"));
  assert.ok(secondNodes.some((n) => n.dataset?.act === "toggle" && n.dataset?.what === "prompt:second:main"));

  // The primary main plan's tick has no track, so it keeps marking the main track.
  const m1 = nodes.find((n) => n.dataset?.act === "toggle-phase" && n.dataset?.phase === "m1");
  assert.equal(m1.dataset.track, undefined);
  assert.equal(m1.dataset.plan, "main");

  // Ticking with the track reaches the second track (the hub forwards body.track to markPhase).
  const ctx = { ...where, manifest: now().manifest };
  const ticked = markPhase(ctx, { agent: "human", plan: "main", phase: "s1", done: false, track: "second" });
  assert.deepEqual([ticked.for, ticked.track, ticked.phase.done], ["main", "second", false]);
  const graceTick = markPhase(ctx, { agent: "human", plan: "grace", phase: "g1", done: false, track: "second" });
  assert.deepEqual([graceTick.for, graceTick.track], ["grace", "second"]);
  const saved = JSON.parse(readFileSync(join(root, ".delegator", "plans.json"), "utf8"));
  assert.equal(saved.tracks.second.main.phases[0].done, false, "the second-track main phase was ticked");
  assert.equal(saved.tracks.second.members.grace.phases[0].done, false, "the second-track IDE phase was ticked");
  assert.equal(saved.main.phases[0].done, false, "the primary main plan was untouched");
  assert.equal(saved.tracks.third.main.phases[0].done, false, "the other track was untouched");
});

test("one line says whether an IDE can be woken, one test for each state", () => {
  const hhmm = (iso) => new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
  const at = "2026-12-31T13:12:00Z";
  const next = "2027-01-03T10:00:00Z";
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" }).format(new Date(next));
  const cases = [
    ["ready", null, { state: "ready", say: "Can be woken", help: null }],
    ["ready", { state: "verified_awake" }, { state: "ready", say: "Can be woken", help: null }],
    ["working", { state: "deferred", reason: "user_active" }, { state: "working", say: "At work. It gets the message after that", help: null }],
    ["working", { state: "deferred", reason: "busy" }, { state: "working", say: "At work. It gets the message after that", help: null }],
    ["closed", { state: "failed", reason: "window_closed" }, { state: "closed", say: "Closed. SkyWake opens it when work is waiting", help: null }],
    ["hidden", { state: "failed", reason: "no_chat_box", at }, { state: "hidden", say: `Not reached since ${hhmm(at)}: its chat isn't open`, help: "Open its chat once." }],
    ["asks", { state: "deferred", reason: "asks", detail: "Press Delete note in Edge, because it can't be taken back." }, { state: "asks", say: "Waits for you: it asks something", help: "Press Delete note in Edge, because it can't be taken back." }],
    ["out", { state: "deferred", reason: "out", until: next, nextTryAt: next }, { state: "out", say: `Out until ${day}`, help: null }],
    ["out", { state: "deferred", reason: "out", at, nextTryAt: next }, { state: "out", say: `Out. SkyWake looks again at ${hhmm(next)}`, help: null }],
    ["out", { state: "out", at }, { state: "out", say: "Out. SkyWake looks again.", help: null }],
    ["draft", { state: "deferred", reason: "draft_waiting" }, { state: "draft", say: "Your half-written text stands in its chat box", help: "Send it or clear it." }],
    ["manual", { state: "failed", reason: "no_chat_box" }, { state: "manual", say: "Nobody wakes it. You chose that", help: null }],
  ];
  for (const [name, wake, want] of cases) {
    const mode = name === "manual" ? "off" : "skywake";
    assert.deepEqual(wakeAnswerOf(wake, mode), want, name);
  }
  assert.deepEqual(wakeAnswerOf(null), { state: "ready", say: "Can be woken", help: null }, "no wake yet");
  assert.equal(wakeAnswerOf({ state: "deferred", reason: "asks", detail: "A whole sentence from the core, with: a colon and 'quotes'." }).help, "A whole sentence from the core, with: a colon and 'quotes'.", "detail is shown whole, never cut apart");
  assert.equal(wakeAnswerOf({ state: "failed", reason: "out" }).help, null, "out asks nothing of the user");
  const question = "It asks “Send message?” with “Send message”, “Clear queue” and “Close”, so nothing was typed. Answer it in its window.";
  assert.deepEqual(wakeAnswerOf({ state: "deferred", reason: "asks", detail: question }, "skywake"), {
    state: "asks",
    say: "Waits for you: it asks something",
    help: question,
  }, "the core's whole question sentence is the help");
});

test("the Team card shows the wake line under the name, with its help when the user is needed", (t) => {
  domStub();
  const { view } = start(t);
  const engine = { version: "2.0", system: "windows", systemLabel: "Windows", pc: "DESKTOP-1", ready: true, ways: ["direct"], missing: [] };
  const v = view({
    skywakeEngine: engine,
    wakeStatus: {
      ada: { wakeMode: "skywake", lastWake: { state: "failed", reason: "no_chat_box", at: "2026-12-31T13:12:00Z" } },
      grace: { wakeMode: "skywake", lastWake: { state: "verified_awake", pointerFlown: true, at: "2026-12-31T13:12:00Z" } },
    },
  });
  const ui = { editing: null, sure: null, wrong: null, dark: false, open: new Set(), shut: new Set(), found: {}, task: null };
  const nodes = walk(teamPage(ui, v, { ides: [], tools: {} }));
  const answer = nodes.find((n) => n.attributes?.class === "wake-answer is-needs-you");
  assert.ok(answer, "the IDE that needs the user stands out quietly");
  assert.match(answer.textContent, /Not reached since .*: its chat isn't open/);
  assert.ok(answer.textContent.includes("Open its chat once."), "its help stands with it");
  assert.ok(nodes.some((n) => n.attributes?.class === "wake-answer" && n.textContent === "Can be woken"), "the others stay calm");
  const form = formOf(v, "ada");
  const line = form.find((n) => n.attributes?.class === "wake-control-answer is-needs-you");
  assert.ok(line, "the expanded card shows the same line");
  assert.match(line.textContent, /Not reached since .*: its chat isn't open/);
  assert.ok(line.textContent.includes("Open its chat once."), "with the hub's help");
  assert.ok(form.some((n) => n.attributes?.class === "wake-help" && line.children.includes(n)), "the help comes with the answer line, not from a second copy");
});

function formOf(v, name) {
  const ui = { editing: name, sure: null, wrong: null, dark: false, open: new Set(), shut: new Set(), found: {}, task: null };
  return walk(walk(teamPage(ui, v, { ides: [], tools: {} })).find((n) => n.nodeName === "FORM" && n.attributes?.["data-submit"] === "save-member" && n.dataset?.name === name));
}

test("one place for the help sentences, and busy and out say what they mean", () => {
  assert.equal(REASON_SAY.busy, "It is busy right now");
  assert.equal(REASON_SAY.out, "It has reached its limit");
  assert.equal(REASON_HELP.out, null);
  assert.equal(reasonHelpOf("out"), null);
  const src = readFileSync(new URL("../templates/ui/chat-screens.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /WAKE_REASON_HELP|Open its chat box so SkyWake can find it\./, "the page keeps no second copy of the help sentences");
});

test("a sentence from the core and the day an IDE is out reach the page", async (t) => {
  const project = makeProject(t, { manifest: led, repo: true });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  const question = "It asks “Send message?” with “Send message”, “Clear queue” and “Close”, so nothing was typed. Answer it in its window.";
  const until = "2027-01-03T10:00:00.000Z";
  writeWakeRecord(ctx, "ada", { state: "deferred", reason: "asks", detail: question, until, tier: "skywake", mode: "skywake", sentAt: "2026-12-31T21:00:00.000Z", nextTryAt: "2026-12-31T21:05:00.000Z" });
  const hub = await startHub(t, project);
  const res = await hub.call("GET", "/api/chat");
  const ada = res.json.team.members.find((m) => m.name === "ada");
  assert.equal(ada.lastWake.detail, question, "the whole sentence from the core reaches the page");
  assert.equal(ada.lastWake.until, until, "the day the window names reaches the page");
  assert.equal(ada.wakeAnswer.help, question, "the asks help is that whole sentence");
  assert.equal(wakeAnswerOf({ ...ada.lastWake, reason: "out" }, ada.wakeMode).say, "Out until 3 January", "out uses the day from until");
});

test("a full stop stands between the wake line and its help", (t) => {
  domStub();
  const { view } = start(t);
  const v = view({ wakeStatus: { ada: { wakeMode: "skywake", lastWake: { state: "deferred", reason: "draft_waiting", at: "2026-12-31T13:12:00Z" } } } });
  const ui = { editing: null, sure: null, wrong: null, dark: false, open: new Set(), shut: new Set(), found: {}, task: null };
  const nodes = walk(teamPage(ui, v, { ides: [], tools: {} }));
  const line = nodes.find((n) => n.attributes?.class === "wake-answer is-needs-you");
  assert.equal(line.children[0], "Your half-written text stands in its chat box.");
  assert.equal(line.children[1].textContent, "Send it or clear it.");
  const open = formOf(v, "ada");
  const expanded = open.find((n) => n.attributes?.class === "wake-control-answer is-needs-you");
  assert.equal(expanded.children[0].children[0], "Your half-written text stands in its chat box.");
  assert.equal(open.find((n) => n.attributes?.class === "wake-help")?.textContent, "Send it or clear it.");
});

test("a sign of life newer than the last try beats that try", () => {
  const cases = [
    ["antigravity", { state: "deferred", reason: "no_chat_box", at: "2026-12-31T20:03:35Z" }, { state: "listening", at: "2026-12-31T21:19:36Z" }, { state: "ready", say: "Listening. It reads its messages by itself", help: null }],
    ["zcode", { state: "deferred", reason: "busy", at: "2026-12-31T21:13:55Z" }, { state: "working", at: "2026-12-31T21:16:50Z" }, { state: "working", say: "At work. It gets the message after that", help: null }],
    ["workbuddy", { state: "sent", at: "2026-12-31T20:21:07Z" }, { state: "idle", at: "2026-12-31T21:12:08Z" }, { state: "ready", say: "Can be woken", help: null }],
    ["vsc", { state: "failed", reason: "no_chat_box", at: "2026-12-31T21:18:03Z" }, { state: "idle", at: "2026-12-31T20:46:12Z" }, null],
    ["opencode", { state: "failed", reason: "no_chat_box", at: "2027-01-01T00:25:39Z" }, { state: "closed", at: "2027-01-01T00:07:05Z" }, null],
    ["out-back", { state: "deferred", reason: "out", until: "2027-01-04T10:00:00Z", at: "2026-12-31T20:00:00Z" }, { state: "idle", at: "2026-12-31T21:00:00Z" }, { state: "ready", say: "Can be woken", help: null }],
  ];
  for (const [name, wake, sign, want] of cases) {
    const answer = wakeAnswerOf(wake, "skywake", sign);
    if (want) assert.deepEqual(answer, want, name);
    else assert.deepEqual(answer, wakeAnswerOf(wake, "skywake"), `${name} stays as today`);
  }
  assert.deepEqual(wakeAnswerOf({ state: "failed", reason: "no_chat_box", at: "2026-12-31T20:00:00Z" }, "off", { state: "listening", at: "2026-12-31T21:00:00Z" }), { state: "manual", say: "Nobody wakes it. You chose that", help: null }, "manual still comes first");
});

test("the Team card uses the member's sign of life against its last try", async (t) => {
  const project = makeProject(t, { manifest: led, repo: true });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  const tryAt = new Date(Date.now() - 60 * 60_000).toISOString();
  writeWakeRecord(ctx, "ada", { state: "failed", reason: "no_chat_box", detail: "No chat box.", at: tryAt, sentAt: tryAt, tier: "skywake", mode: "skywake", nextTryAt: new Date(Date.now() - 30 * 60_000).toISOString() });
  noteWindow(ctx, { agent: "ada", turn: "listening", now: Date.now() - 60_000 });
  const hub = await startHub(t, project);
  const res = await hub.call("GET", "/api/chat");
  const ada = res.json.team.members.find((m) => m.name === "ada");
  assert.deepEqual(ada.wakeAnswer, { state: "ready", say: "Listening. It reads its messages by itself", help: null });
});

test("UP19-03 / UE-02: the human has a named identity, face, profile card, and one Everyone room", (t) => {
  domStub();
  const named = { ...structuredClone(led), human: { name: "Alex", role: "Owner" } };
  const { view, say } = start(t, { manifest: named });
  const v = view();

  assert.deepEqual(v.human, { id: "human", name: "Alex", show: "Alex", role: "Owner", logoSource: "", configured: true, logo: null });
  assert.deepEqual(v.team.human, v.human);
  assert.deepEqual(v.people.human, { show: "Alex", name: "Alex", role: "Owner", ide: "human", logo: null, logoSource: "", isHuman: true });
  assert.equal(v.team.members.some((m) => m.name === "human"), false, "the human is never an IDE member");
  assert.equal(v.chats[0].show, "Everyone");
  assert.equal(v.chat.sub, "Alex and 3 IDEs", "the Everyone header names the human");
  assert.deepEqual(v.chats.map((c) => c.id), ["everyone", "linus", "ada", "grace"], "one Everyone room, no second You room");

  const ui = { section: "chats", chat: "everyone", task: null, dark: false, found: null, open: new Set(), shut: new Set() };
  const rows = walk(chatList(ui, v));
  assert.equal(rows.some((n) => n.dataset?.key === "human"), false, "no second You row in the chat list");
  assert.ok(walk(rows.find((n) => n.dataset?.key === "everyone")).some((n) => n.attributes?.href === "/ui/icons.svg#users"), "Everyone keeps its room icon");

  const mine = say("human", "Yes, keep it.", { chat: "human", to: "ada" });
  const talkNodes = walk(talk({ ...ui, activity: "all", find: () => [], newFrom: null }, view({ chat: "everyone" })));
  const yours = talkNodes.find((n) => n.attributes?.id === mine.id);
  assert.ok(yours, "your message is drawn in Everyone");
  assert.ok(walk(yours).some((n) => n.attributes?.href === "/ui/icons.svg#user"), "your face stands beside your words");
  assert.ok(walk(yours).some((n) => n.nodeName === "B" && n.textContent === "Alex"), "your name stands beside your words");

  const teamNodes = walk(teamPage({ ...ui, editing: "human" }, v, { ides: [], tools: {} }));
  const card = teamNodes.find((n) => n.attributes?.class === "card human-card");
  assert.ok(card, "Team has a page-only Human profile card");
  assert.ok(walk(card).some((n) => n.attributes?.href === "/ui/icons.svg#user"));
  const form = walk(card).find((n) => n.nodeName === "FORM" && n.attributes?.["data-submit"] === "save-human");
  assert.ok(form, "the Human profile card has its own save form");
  assert.deepEqual(walk(form).filter((n) => n.nodeName === "INPUT").map((n) => [n.attributes.name, n.attributes.value]), [["name", "Alex"], ["role", "Owner"], ["logoSource", ""]]);

  const homeNodes = walk(homePage(ui, v));
  assert.ok(homeNodes.some((n) => n.nodeName === "B" && n.textContent === "Alex"), "#home flow names the human");
  assert.ok(homeNodes.some((n) => n.attributes?.href === "/ui/icons.svg#user"), "#home flow shows the human face");

  const plain = start(t, { manifest: led }).view();
  assert.deepEqual([plain.human.show, plain.chat.sub], ["You", "You and 3 IDEs"], "without a human profile the default name stays You");
  assert.deepEqual(plain.people.human, { show: "You", name: "", role: "", ide: "human", logo: null, logoSource: "", isHuman: true });
});

test("UE-02: an unaddressed human Everyone line has no delegator overline", (t) => {
  const { say, view } = start(t);
  const plain = say("human", "Let's ship the header now.");
  const mine = item(view(), plain.id);
  assert.deepEqual(mine.to, [], "no 'for Linus' overline on a plain Everyone line");
  const named = say("human", "Ada, check the header.", { to: "ada" });
  assert.deepEqual(item(view(), named.id).to, ["Ada"], "a named line still shows who it is for");
});

test("UE-02: the Everyone footer names Everyone, and empty Everyone and Team copy stay room-first", (t) => {
  domStub();
  const { view } = start(t);
  const v = view();
  const ui = { section: "chats", chat: "everyone", task: null, dark: false, found: null, open: new Set(), shut: new Set() };

  const footer = walk(toLine(v, { how: "say", names: ["linus"], all: false, room: true, answers: false }));
  assert.ok(footer.some((n) => n.textContent === "Everyone"), "the room footer says Everyone");
  assert.doesNotMatch(footer.map((n) => n.textContent).join(" "), /each one answers|Linus/, "never 'each one answers' and never the delegator name");

  const empty = walk(talk({ ...ui, activity: "all", find: () => [], newFrom: null }, { ...v, items: [] }));
  assert.doesNotMatch(empty.map((n) => n.textContent).join(" "), /With no name, Linus answers/, "empty Everyone copy does not name the delegator");
  assert.ok(empty.some((n) => n.textContent === "Write to your team"), "empty Everyone still invites you to write");

  const team = walk(teamPage(ui, v, { ides: [], tools: {} }));
  assert.ok(team.some((n) => n.textContent === "Sees to it that a line without a name gets an answer."), "Delegator setting copy says what the role does");
});

test("UE-02: an open question or case card with no ready options offers an explicit Reply", (t) => {
  domStub();
  const { say, view } = start(t);
  const asked = say("ada", "Can I change the header?", { to: "human", type: "question" });
  const v = view();
  const ask = v.asks.find((a) => a.id === asked.id);
  assert.ok(ask && ask.options.length === 0, "an open question with no ready options");
  const nodes = walk(askCard({ task: null }, v, [ask], 0));
  assert.ok(nodes.some((n) => n.dataset?.act === "reply-ask" && n.dataset?.ask === asked.id), "the card has an explicit Reply button");
  assert.equal(nodes.some((n) => n.dataset?.act === "choose"), false, "no ready option buttons to click");
  const circle = { ...ask, kind: "case", case: "circle-1", about: ["ada", "linus"] };
  assert.ok(walk(askCard({ task: null }, v, [circle], 0)).some((n) => n.dataset?.act === "reply-ask"));
  const mode = { how: "case", ask: circle, names: circle.about };
  const active = walk(chips({ mode, files: [] }, v));
  assert.ok(active.some((n) => n.textContent === "Your call"));
  assert.ok(active.some((n) => n.dataset?.act === "drop-mode"), "cancel a case without answering it");
  assert.ok(!walk(chips({ mode: null, files: [] }, v)).some((n) => n.dataset?.act === "drop-mode"));
});

test("CM-03: the view declares its capabilities and lists only connected plugins", (t) => {
  const { view } = start(t);
  const v = view();
  assert.ok(Array.isArray(v.can) && v.can.includes("attachments") && v.can.includes("askFirst"), "the hub advertises both new capabilities");
  assert.ok(Array.isArray(v.plugins), "plugins are a connected-only list");
  for (const p of v.plugins) {
    assert.ok(v.team.members.some((m) => m.name === p.name), `${p.name} is a real IDE member`);
    assert.ok(Array.isArray(p.caps) && p.caps.length > 0, `${p.name} has no empty plugin entry`);
  }
});

test("CM-03: structured attachments keep safe previews and drop SVG, HTML, oversized and foreign previews", (t) => {
  domStub();
  const { say, view } = start(t);
  const attachments = [
    { id: "repo_a", name: "cat.png", path: "docs/cat.png", kind: "image", source: "repo", size: 1024, hash: "aa", previewUrl: "/api/chat/preview?path=docs%2Fcat.png" },
    { id: "repo_b", name: "logo.svg", path: "docs/logo.svg", kind: "image", source: "repo", size: 512, hash: "bb", previewUrl: "/api/chat/preview?path=docs%2Flogo.svg" },
    { id: "repo_c", name: "page.html", path: "docs/page.html", kind: "file", source: "repo", size: 512, hash: "cc", previewUrl: "/api/chat/preview?path=docs%2Fpage.html" },
    { id: "repo_d", name: "big.png", path: "docs/big.png", kind: "image", source: "repo", size: 5 * 1024 * 1024 + 1, hash: "dd", previewUrl: "/api/chat/preview?path=docs%2Fbig.png" },
    { id: "repo_e", name: "forged.png", path: "docs/forged.png", kind: "image", source: "repo", size: 100, hash: "ee", previewUrl: "https://example.test/docs/forged.png" },
    { id: "repo_f", name: "docs", path: "docs", kind: "folder", source: "repo", size: 4096, fileCount: 7, hash: "ff", previewUrl: null },
  ];
  const sent = say("human", "Look at these", { metadata: { attachments } });
  const got = item(view(), sent.id).attachments;
  assert.deepEqual(got.map((a) => [a.id, a.name, a.path, a.kind, a.size, a.fileCount ?? null, a.previewUrl]), [
    ["repo_a", "cat.png", "docs/cat.png", "image", 1024, null, "/api/chat/preview?path=docs%2Fcat.png"],
    ["repo_b", "logo.svg", "docs/logo.svg", "image", 512, null, null],
    ["repo_c", "page.html", "docs/page.html", "file", 512, null, null],
    ["repo_d", "big.png", "docs/big.png", "image", 5 * 1024 * 1024 + 1, null, null],
    ["repo_e", "forged.png", "docs/forged.png", "image", 100, null, null],
    ["repo_f", "docs", "docs", "folder", 4096, 7, null],
  ], "only safe same-origin raster previews up to 5 MB survive");

  const legacy = say("human", "Old way", { metadata: { files: ["lib/chat-view.mjs"] } });
  assert.deepEqual(item(view(), legacy.id).files, ["lib/chat-view.mjs"], "legacy metadata.files still works");
});

test("CM-03: the ask-first card hangs on the plan, stops with withdraw for tasks and cancel for messages, and tells the truth about hooks", (t) => {
  domStub();
  const { say, view, snap } = start(t);
  const ask = say("human", "@ada read the router before editing it", { metadata: { askFirst: true } });
  const plan = say("ada", "Plan: I'll read lib/router.mjs first and report back.", { replyTo: ask.id });
  const s = snap();
  const teamWithHook = { paused: false, members: [{ name: "ada", connected: true, paused: false }] };
  const duty = { kind: "ask-first", messageId: plan.id, askFirstId: ask.id, taskId: null, chat: "ada", from: "ada", askedAt: plan.timestamp };
  const card = askFirstCardOf(s, teamWithHook, duty);
  assert.equal(card.id, plan.id, "the card id is the IDE's plan message");
  assert.equal(card.askFirstId, ask.id, "approval still points at the original ask");
  assert.equal(card.taskId, null);
  assert.equal(card.title, "Ada waits for your go-ahead");
  assert.equal(card.text, plan.content);
  assert.deepEqual(card.options, [
    { label: "Yes, go ahead", act: "approve-ask-first" },
    { label: "Stop here", act: "cancel-ask-first" },
  ], "a message ask stops with cancel");
  assert.equal(card.more, "It can't edit or commit anything before your yes.", "a connected unpaused hook really stops edits and commits");

  const taskDuty = { ...duty, taskId: "CM-09" };
  const taskCard = askFirstCardOf(s, teamWithHook, taskDuty);
  assert.equal(taskCard.options[1].act, "withdraw-ask-first", "a task ask stops with withdraw");
  assert.equal(taskCard.taskId, "CM-09");

  const hookless = askFirstCardOf(s, { paused: false, members: [{ name: "ada", connected: false, paused: false }] }, duty);
  assert.equal(hookless.more, "It was told to wait, but it can't be stopped from editing here. Its work can't be handed in before your yes.", "hookless IDEs are told the truth");
  const paused = askFirstCardOf(s, { paused: true, members: teamWithHook.members }, duty);
  assert.equal(paused.more, "It was told to wait, but it can't be stopped from editing here. Its work can't be handed in before your yes.", "paused control does not claim a live hook stop");

  const nodes = walk(askCard({ task: null }, view(), [card], 0));
  assert.ok(nodes.some((n) => n.dataset?.act === "choose" && n.dataset?.ask === plan.id && n.dataset?.option === 0), "Yes acts on the plan id");
  assert.ok(nodes.some((n) => n.dataset?.act === "choose" && n.dataset?.ask === plan.id && n.dataset?.option === 1), "Stop here is on the same card");
  assert.ok(nodes.some((n) => n.dataset?.act === "reply-ask" && n.dataset?.ask === plan.id), "Reply goes to the plan, not the original ask");
});

test("CM-03: a real ask-first plan appears as the approval card in the view", (t) => {
  domStub();
  const { say, view } = start(t);
  const ask = say("human", "@ada read the router before editing it", { askFirst: true });
  const plan = say("ada", "Plan: I'll read lib/router.mjs and report back.", { replyTo: ask.id });
  const v = view();
  const card = v.asks.find((a) => a.kind === "ask-first");
  assert.ok(card, "the view turns the ask-first duty into a card");
  assert.equal(card.id, plan.id, "the card hangs on the plan message");
  assert.equal(card.askFirstId, ask.id, "approval still names the original ask");
  assert.equal(card.text, plan.content);
  assert.deepEqual(card.options.map((o) => o.act), ["approve-ask-first", "cancel-ask-first"]);
  const nodes = walk(askCard({ task: null }, v, [card], 0));
  assert.match(nodes.map((n) => n.textContent ?? "").join(" "), /Ada waits for your go-ahead/);
  assert.ok(nodes.some((n) => n.dataset?.act === "choose" && n.dataset?.ask === plan.id));
});

test("CM-03: an attached file named in metadata.files too renders once in the bubble", (t) => {
  domStub();
  const { say, view } = start(t);
  const sent = say("human", "Look at this", { metadata: {
    files: ["docs/cat.png", "lib/old.mjs"],
    attachments: [{ id: "repo_a", name: "cat.png", path: "docs/cat.png", kind: "image", source: "repo", size: 1024, hash: "aa", previewUrl: "/api/chat/preview?path=docs%2Fcat.png" }],
  } });
  const ui = { section: "chats", chat: "everyone", activity: "all", find: () => [], newFrom: null, open: new Set(), shut: new Set() };
  const article = walk(talk(ui, view())).find((n) => n.attributes?.id === sent.id);
  assert.ok(article, "the message is drawn");
  const labels = walk(article).filter((n) => /^chip(?: |$)/.test(String(n.attributes?.class ?? ""))).map((n) => n.textContent.trim());
  assert.equal(labels.filter((x) => x === "cat.png").length, 1, "the attached image renders once, not twice");
  assert.ok(labels.includes("lib/old.mjs"), "a legacy files-only path still renders");
});

test("CM-03: pluginsOf reads reaEngine.available and skywakeEngine.ready with wakeMode", () => {
  const team = {
    skywakeEngine: { ready: true },
    members: [
      { name: "ada", show: "Ada", connected: false, wakeMode: "skywake" },
      { name: "linus", show: "Linus", connected: false, wakeMode: "off" },
      { name: "grace", show: "Grace", connected: true, wakeMode: "off" },
    ],
  };
  const conns = { ada: { ide: "ada", rea: null, delegator: null }, linus: { ide: "linus", rea: true, delegator: null }, grace: { ide: "grace", rea: null, delegator: true } };
  assert.deepEqual(pluginsOf(team, conns, { available: true }), [
    { name: "ada", show: "Ada", caps: ["REA", "SkyWake"] },
    { name: "linus", show: "Linus", caps: ["REA"] },
    { name: "grace", show: "Grace", caps: ["Hooks/MCP", "REA"] },
  ]);
  const quiet = { skywakeEngine: { ready: false }, members: [...team.members, { name: "nobody", show: "Nobody", connected: false, wakeMode: "off" }] };
  const quietConns = { ada: { ide: "ada", rea: null, delegator: null }, linus: { ide: "linus", rea: null, delegator: null }, grace: { ide: "grace", rea: null, delegator: null } };
  assert.deepEqual(pluginsOf(quiet, quietConns, null), [
    { name: "grace", show: "Grace", caps: ["Hooks/MCP"] },
  ], "members with no active connection are omitted");
});

// ── IM-03: BUG-05 second-track plan routing ──────────────────────────────────

test("IM-03 BUG-05: #tasks/plan/<track>/<ide> opens that track's plan, main-track links stay", (t) => {
  domStub();
  const manifest = { ...structuredClone(TEAM), leadership: { lead: "linus", secondLead: "grace" } };
  const { view, now } = start(t, { manifest });
  const root = now().repoRoot;
  const iso = "2026-01-01T00:00:00Z";
  writePlans(root, {
    main: { title: "Main", phases: [{ id: "m1", uid: "ph_m", text: "Main phase", done: false }], done: 0, total: 1, writtenAt: iso },
    members: { ada: { title: "Ada main", who: "ada", show: "Ada", phases: [{ id: "a1", uid: "ph_a", text: "Ada phase", done: false }], done: 0, total: 1, writtenAt: iso } },
    tracks: {
      second: {
        main: { title: "SkyWake 2.0", phases: [{ id: "s1", uid: "ph_s", text: "Second phase", done: true }], done: 1, total: 1, writtenAt: iso },
        members: { grace: { title: "Grace track", who: "grace", show: "Grace", phases: [{ id: "g1", uid: "ph_g", text: "Grace phase", done: true }], done: 1, total: 1, writtenAt: iso } },
      },
    },
  });

  const v = view();
  assert.equal(v.plans.href, "#tasks/plan/main");
  assert.equal(v.plans.members.find((p) => p.id === "ada").href, "#tasks/plan/ada");
  const second = v.plans.tracks.find((x) => x.id === "second");
  assert.equal(second.href, "#tasks/plan/second/main");
  assert.equal(second.members.find((p) => p.id === "grace").href, "#tasks/plan/second/grace");

  const ui = { found: {}, open: new Set(), shut: new Set(), section: "tasks", task: null };
  const overview = walk(planTalk(ui, v, { overview: true }));
  assert.ok(overview.some((n) => n.attributes?.href === "#tasks/plan/second/grace"), "the overview links to the second-track IDE plan");
  assert.ok(overview.some((n) => n.attributes?.href === "#tasks/plan/second/main"), "the overview links to the second-track main plan");

  const grace = walk(planTalk({ ...ui, task: "plan:second/grace" }, v));
  assert.ok(grace.some((n) => n.textContent === "Grace track"), "the second-track IDE plan is shown");
  assert.ok(grace.some((n) => n.textContent === "Grace phase"));
  assert.equal(grace.some((n) => n.textContent === "There is no such plan"), false);
  assert.ok(walk(head({ ...ui, task: "plan:second/grace" }, v)).some((n) => n.nodeName === "H1" && n.textContent === "Grace"));

  const trackMain = walk(planTalk({ ...ui, task: "plan:second/main" }, v));
  assert.ok(trackMain.some((n) => n.textContent === "SkyWake 2.0"));
  assert.equal(trackMain.some((n) => n.textContent === "There is no such plan"), false);

  const ada = walk(planTalk({ ...ui, task: "plan:ada" }, v));
  assert.ok(ada.some((n) => n.textContent === "Ada main"), "legacy #tasks/plan/<ide> still opens the main-track plan");
  const missing = walk(planTalk({ ...ui, task: "plan:second" }, v));
  assert.ok(missing.some((n) => n.textContent === "There is no such plan"), "a bare track name does not silently fall back to the main track");
});

// ── IM-03 p3: Tier 1 human Ship-or-Review card ───────────────────────────────

test("IM-03 p3: Tier 1 green delivery shows Tested & working Ship-or-Review buttons; Tier 2 keeps Approve", (t) => {
  domStub();
  const { give, begin, say, deliver, view, headSha } = start(t);
  const a = give("ada", "TIER-1", "Build the page");
  begin("ada", "TIER-1");
  say("ada", "TIER-1 delivered for review", {
    type: "review_request",
    receiver: "human",
    metadata: { taskId: "TIER-1", assignmentId: a.assignmentId, sha: headSha, commit: headSha, tests: { command: "node --test", result: "passed" }, receipts: true, reviewTier: "tier1", tier0: { passed: true } },
  });
  const card = view().asks.find((x) => x.kind === "review" && x.taskId === "TIER-1");
  assert.ok(card, "the human gets the Tier 1 review duty");
  assert.match(card.title, /tested and working/i);
  assert.match(card.text, /Tier 0 passed/i);
  assert.deepEqual(card.options.map((o) => [o.label, o.act]), [
    ["Ship as-is", "approve"],
    ["Ask for a code review", "code-review"],
    ["Ask for changes", "changes"],
  ]);

  give("ada", "TIER-2", "Another page");
  begin("ada", "TIER-2");
  deliver("ada", "TIER-2", headSha, "The second page is ready.");
  assert.equal(view().asks.some((x) => x.kind === "review" && x.taskId === "TIER-2"), false, "Tier 2 stays with the independent IDE reviewer, not the human Ship-or-Review card");
});
