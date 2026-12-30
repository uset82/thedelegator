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
import { chatView, findMessages, forYou, taskStateFor } from "../lib/chat-view.mjs";
import { cancelRequest, markChatRead, postMessage } from "../lib/chat.mjs";
import { reportTask } from "../lib/guidance.mjs";
import { situation } from "../lib/obligations.mjs";
import { ANSWERS, openPermission } from "../lib/permissions.mjs";
import { markSeen, noteWindow } from "../lib/presence.mjs";
import { recordReceipt } from "../lib/receipts.mjs";
import { writeJson, writeText } from "../lib/store.mjs";
import { head, planTalk, taskList, teamPage } from "../templates/ui/chat-screens.js";
import { TEAM, fakeClock, git, makeProject } from "./team-helpers.mjs";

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
  assert.deepEqual(chats.map((c) => c.id), ["everyone", "linus", "ada", "grace"], "your delegator is the first IDE");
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
  globalThis.document = { createElement: node, createElementNS: (_ns, tag) => node(tag), body: { classList: { contains: () => false } } };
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

test("team members expose wakeMode, wakeTierSay and lastWake from consent and wake records", (t) => {
  const { view, root } = start(t);
  // UP61-03: Auto-Wake is on by default (skywake), even with no consent entry.
  for (const m of view().team.members) {
    assert.equal(m.wakeMode, "skywake");
    assert.equal(m.wakeTierSay, "SkyWake ready");
    assert.equal(m.lastWake, null);
  }

  // Legacy autoStart consent, granted before wake modes existed, stays pure-code wake.
  wakeConsent(root, { ada: { autoStart: true, connector: "codex-app-server", project: root, threadId: "t1", grantedAt: "2026-01-01T00:00:00Z", pausedAt: null, revokedAt: null } });
  let members = Object.fromEntries(view().team.members.map((m) => [m.name, m]));
  assert.deepEqual([members.ada.wakeMode, members.ada.wakeTierSay], ["pure-code", "Pure-code wake"]);
  assert.deepEqual([members.linus.wakeMode, members.linus.wakeTierSay], ["skywake", "SkyWake ready"], "no consent entry keeps the default-on mode");

  // Explicit modes win; an explicit "off" opts out.
  wakeConsent(root, {
    ada: { autoStart: true, connector: "codex-app-server", project: root, threadId: "t1", wakeMode: "skywake" },
    grace: { wakeMode: "pure-code" },
    linus: { autoStart: true, wakeMode: "off" },
  });
  members = Object.fromEntries(view().team.members.map((m) => [m.name, m]));
  assert.deepEqual([members.ada.wakeMode, members.ada.wakeTierSay], ["skywake", "SkyWake ready"]);
  assert.deepEqual([members.grace.wakeMode, members.grace.wakeTierSay], ["pure-code", "Pure-code wake"]);
  assert.deepEqual([members.linus.wakeMode, members.linus.wakeTierSay], ["off", "Poll-only"]);

  // Explicit opt-outs stay off: revoked, paused, autoStart false and "off".
  wakeConsent(root, {
    ada: { autoStart: true, wakeMode: "skywake", revokedAt: "2026-01-01T00:00:00Z" },
    grace: { autoStart: true, wakeMode: "skywake", pausedAt: "2026-01-01T00:00:00Z" },
    linus: { autoStart: false, wakeMode: "skywake" },
  });
  members = Object.fromEntries(view().team.members.map((m) => [m.name, m]));
  for (const name of ["ada", "grace", "linus"]) {
    assert.deepEqual([members[name].wakeMode, members[name].wakeTierSay], ["off", "Poll-only"], name);
  }

  // Back to explicit modes for the wake-record checks.
  wakeConsent(root, {
    ada: { autoStart: true, connector: "codex-app-server", project: root, threadId: "t1", wakeMode: "skywake" },
    grace: { wakeMode: "pure-code" },
    linus: { autoStart: true, wakeMode: "off" },
  });

  // A recorded wake is only "verified awake" when its state says so.
  const wakes = join(root, ".delegator", "supervision", "wakes");
  mkdirSync(wakes, { recursive: true });
  writeJson(join(wakes, "ada.json"), {
    events: [
      { state: "sent", tier: "skywake", at: "2026-01-01T00:00:00Z" },
      { state: "verified_awake", tier: "pure-code", at: "2026-01-01T00:01:00Z" },
    ],
  });
  writeJson(join(wakes, "grace.json"), { state: "sent", tier: "skywake", at: "2026-01-01T00:02:00Z" });
  members = Object.fromEntries(view().team.members.map((m) => [m.name, m]));
  assert.equal(members.ada.lastWake, "Verified awake via pure-code");
  assert.equal(members.grace.lastWake, "Sent via SkyWake (awaiting reply)");
  assert.equal(members.linus.lastWake, null);

  // A status attached by the hub is respected as well.
  const attached = view({ wakeStatus: { linus: { wakeMode: "skywake", lastWake: { state: "deferred", tier: "skywake" } } } });
  const linus = attached.team.members.find((m) => m.name === "linus");
  assert.equal(linus.wakeMode, "skywake");
  assert.equal(linus.wakeTierSay, "SkyWake ready");
  assert.equal(linus.lastWake, "Wake deferred via SkyWake");

  // An unreadable consent file grants nothing: Auto-Wake stays off.
  writeFileSync(join(root, ".delegator", "consent.json"), "{ not json", "utf8");
  for (const m of view().team.members) {
    assert.equal(m.wakeMode, "off", m.name);
    assert.equal(m.wakeTierSay, "Poll-only", m.name);
  }
});

test("OpenCode with its plugin or a live listening hook is Always-awake", (t) => {
  const manifest = {
    ...structuredClone(TEAM),
    leadership: { lead: "ada" },
    agents: { ...structuredClone(TEAM.agents), opencode: { role: "builder", branch: "main", owns: ["lib/**"], title: "Builds", ide: "opencode" } },
  };
  const { view, root, where } = start(t, { manifest });
  const opencode = () => view().team.members.find((m) => m.name === "opencode");
  assert.equal(opencode().wakeMode, "skywake", "default-on Auto-Wake");
  assert.equal(opencode().wakeTierSay, "SkyWake ready", "no plugin yet");
  assert.equal(opencode().alwaysAwake, false);

  const plugin = join(root, ".opencode", "plugins", "thedelegator.mjs");
  mkdirSync(dirname(plugin), { recursive: true });
  writeFileSync(plugin, "// TheDelegator plugin\n", "utf8");
  assert.equal(opencode().wakeMode, "skywake");
  assert.equal(opencode().wakeTierSay, "Always-awake");
  assert.equal(opencode().alwaysAwake, true);

  noteWindow(where, { agent: "ada", session: "ada-1", turn: "listening" });
  const ada = view().team.members.find((m) => m.name === "ada");
  assert.equal(ada.wakeTierSay, "Always-awake", "a live listening hook is always-awake");
  assert.equal(ada.alwaysAwake, true);
});

test("Team member editor has Auto-wake, Test wake and Wake now; chats wake follows wakeMode", (t) => {
  domStub();
  const manifest = {
    ...structuredClone(TEAM),
    leadership: { lead: "ada" },
    agents: { ...structuredClone(TEAM.agents), opencode: { role: "builder", branch: "main", owns: ["lib/**"], title: "Builds", ide: "opencode" } },
  };
  const { view, root } = start(t, { manifest });
  const plugin = join(root, ".opencode", "plugins", "thedelegator.mjs");
  mkdirSync(dirname(plugin), { recursive: true });
  writeFileSync(plugin, "// TheDelegator plugin\n", "utf8");
  wakeConsent(root, { ada: { wakeMode: "skywake" }, grace: { wakeMode: "pure-code" }, linus: { autoStart: false, wakeMode: "off" } });
  const wakes = join(root, ".delegator", "supervision", "wakes");
  mkdirSync(wakes, { recursive: true });
  writeJson(join(wakes, "ada.json"), { events: [{ state: "verified_awake", tier: "skywake", at: "2026-01-01T00:01:00Z" }] });

  const v = view();
  const ui = { editing: "ada", sure: null, wrong: null, dark: false, open: new Set(), shut: new Set(), found: {}, task: null };
  const page = walk(teamPage(ui, v, { ides: [{ id: "opencode", label: "OpenCode" }], tools: {} }));

  // The member rows show the accurate wake badge.
  const badge = (name) => {
    const row = page.find((n) => n.dataset?.act === "edit-member" && n.dataset?.name === name);
    return row.children.find((c) => c.attributes?.class === "member-state")?.textContent;
  };
  assert.equal(badge("opencode"), "Always-awake");
  assert.equal(badge("ada"), "SkyWake ready");
  assert.equal(badge("grace"), "Pure-code wake");
  assert.equal(badge("linus"), "Hooks not active yet");

  // The open member editor has the Auto-wake select with the three modes, plus Test wake and Wake now.
  const selects = page.filter((n) => n.nodeName === "SELECT" && n.attributes?.["data-change"] === "wake-mode");
  assert.equal(selects.length, 1, "the open member editor is the one for Ada");
  const adaSelect = selects.find((n) => n.dataset?.agent === "ada");
  assert.deepEqual(
    adaSelect.children.filter((c) => c.nodeName === "OPTION").map((o) => [o.attributes.value, o.textContent]),
    [["off", "Manual only"], ["pure-code", "Pure code first"], ["skywake", "Pure code + SkyWake window fallback"]],
  );
  assert.equal(adaSelect.children.find((c) => c.nodeName === "OPTION" && "selected" in c.attributes)?.attributes.value, "skywake", "the saved mode is selected");
  const adaForm = page.find((n) => n.nodeName === "FORM" && n.attributes?.["data-submit"] === "save-member" && n.dataset?.name === "ada");
  const formNodes = walk(adaForm);
  assert.ok(formNodes.some((n) => n.dataset?.act === "test-wake" && n.dataset?.agent === "ada" && n.textContent === "Test wake"));
  assert.ok(formNodes.some((n) => n.dataset?.act === "wake" && n.dataset?.agent === "ada" && n.textContent === "Wake now"));
  assert.ok(formNodes.some((n) => n.attributes?.class === "wake-last" && n.textContent === "Verified awake via SkyWake"));
  assert.ok(
    formNodes.some((n) => n.nodeName === "SMALL" && /Auto-wake is on by default/i.test(n.textContent) && /pure code/i.test(n.textContent) && /SkyWake/.test(n.textContent) && /Manual only/.test(n.textContent)),
    "helper copy explains Auto-Wake is on by default and Manual only opts out",
  );

  // Another member's editor shows its own saved mode.
  const gracePage = walk(teamPage({ ...ui, editing: "grace" }, v, { ides: [], tools: {} }));
  const graceSelect = gracePage.find((n) => n.nodeName === "SELECT" && n.attributes?.["data-change"] === "wake-mode");
  assert.equal(graceSelect.dataset?.agent, "grace");
  assert.equal(graceSelect.children.find((c) => c.nodeName === "OPTION" && "selected" in c.attributes)?.attributes.value, "pure-code");

  // A member with no consent entry opens on the default-on mode.
  const opencodePage = walk(teamPage({ ...ui, editing: "opencode" }, v, { ides: [], tools: {} }));
  const opencodeSelect = opencodePage.find((n) => n.nodeName === "SELECT" && n.attributes?.["data-change"] === "wake-mode");
  assert.equal(opencodeSelect.dataset?.agent, "opencode");
  assert.equal(opencodeSelect.children.find((c) => c.nodeName === "OPTION" && "selected" in c.attributes)?.attributes.value, "skywake");

  // The chat header keeps the Wake it button for any wakeMode but off, even without legacy m.wake.
  const uiChat = { section: "chats", chat: "ada", dark: false, task: null };
  const adaHead = walk(head(uiChat, view({ chat: "ada" })));
  assert.ok(adaHead.some((n) => n.dataset?.act === "wake" && n.dataset?.agent === "ada"), "wake button shown for consented SkyWake");
  assert.ok(!walk(head({ ...uiChat, chat: "linus" }, view({ chat: "linus" }))).some((n) => n.dataset?.act === "wake"), "no wake button for manual-only member");
});

// ── SW10-04: SkyWake 1.0 engine status, OS privileges and last-wake tier ─────

test("team view exposes SkyWake 1.0 status: Opensky, OS label, missing privileges and dry-run note", (t) => {
  const { view } = start(t);

  // Without a hub engine payload, the view still reports this PC's OS and a safe default.
  const plain = view().team.skywakeEngine;
  assert.ok(plain, "skywakeEngine is always present on team");
  assert.equal(typeof plain.openskyInstalled, "boolean");
  assert.ok(["Windows", "macOS", "Linux"].includes(plain.osLabel), plain.osLabel);
  assert.equal(plain.platform, process.platform);
  assert.equal(plain.privileges.ok, true);
  assert.equal(plain.note, "");
  assert.equal(plain.dryRun, false);

  // Missing privileges keep wake in dry-run with a plain-language note naming them.
  const mac = view({
    skywakeEngine: {
      openskyInstalled: true,
      platform: "darwin",
      osLabel: "macOS",
      sessionType: "aqua",
      privileges: { ok: false, granted: ["Screen Recording"], missing: ["Accessibility", "Screen Recording"], remediation: "Allow Opensky.app in System Settings, Privacy and Security." },
    },
  }).team.skywakeEngine;
  assert.equal(mac.openskyInstalled, true);
  assert.equal(mac.openskySay, "Opensky ready");
  assert.equal(mac.osLabel, "macOS");
  assert.equal(mac.sessionType, "aqua");
  assert.equal(mac.privileges.ok, false);
  assert.deepEqual(mac.privileges.missing, ["Accessibility", "Screen Recording"]);
  assert.equal(mac.dryRun, true);
  assert.match(mac.note, /dry-run/);
  assert.match(mac.note, /Accessibility/);
  assert.match(mac.note, /System Settings/);

  // An OS label is derived from the platform when the hub omits it; absent Opensky is named plainly.
  const linux = view({ skywakeEngine: { openskyInstalled: false, platform: "linux", privileges: { ok: false, missing: ["xdotool"] } } }).team.skywakeEngine;
  assert.equal(linux.osLabel, "Linux");
  assert.equal(linux.openskySay, "Opensky not installed");
  assert.equal(linux.dryRun, true);
  assert.match(linux.note, /xdotool/);

  // Windows with privileges on: wake may leave dry-run.
  const win = view({ skywakeEngine: { openskyInstalled: true, platform: "win32", privileges: { ok: true, granted: ["UI Automation"], missing: [] } } }).team.skywakeEngine;
  assert.equal(win.osLabel, "Windows");
  assert.equal(win.dryRun, false);
  assert.equal(win.note, "");

  // The hub may hand the engine status over in a status bag instead of the skywakeEngine option.
  const viaStatus = view({ status: { skywakeEngine: { openskyInstalled: true, platform: "linux", privileges: { ok: true, granted: [], missing: [] } } } }).team.skywakeEngine;
  assert.equal(viaStatus.osLabel, "Linux");
  assert.equal(viaStatus.openskyInstalled, true);

  // SW10-02 hub shape: privilege ids from the OS probe are named in plain words, null remediation is fine,
  // and the engine may arrive on wakeStatus._engine.
  const hub = view({
    wakeStatus: {
      _engine: {
        openskyInstalled: false,
        platform: "darwin",
        osLabel: "macOS",
        sessionType: "aqua",
        privileges: { ok: false, granted: [], missing: ["accessibility", "screen_recording"], remediation: null },
      },
    },
  }).team.skywakeEngine;
  assert.deepEqual(hub.privileges.missing, ["Accessibility", "Screen Recording"]);
  assert.equal(hub.privileges.remediation, "");
  assert.equal(hub.dryRun, true);
  assert.match(hub.note, /Accessibility, Screen Recording/);
  assert.equal(hub.openskySay, "Opensky not installed");
});

test("each member exposes lastWakeTier from attached status or the newest wake record", (t) => {
  const { view, root } = start(t);
  for (const m of view().team.members) assert.equal(m.lastWakeTier, null);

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
  assert.equal(members.ada.lastWakeTier, "opensky");
  assert.equal(members.grace.lastWakeTier, "dry-run");
  assert.equal(members.linus.lastWakeTier, "skywake");

  // Hub records that name the CLI/HTTP wake or a missing-privilege hold map to the page tiers too.
  writeJson(join(wakes, "ada.json"), { state: "sent", tier: "opencode-http", at: "2026-01-01T00:05:00Z" });
  writeJson(join(wakes, "grace.json"), { state: "deferred", tier: "opensky", reason: "missing_privilege", at: "2026-01-01T00:06:00Z" });
  members = Object.fromEntries(view().team.members.map((m) => [m.name, m]));
  assert.equal(members.ada.lastWakeTier, "pure-code");
  assert.equal(members.grace.lastWakeTier, "dry-run");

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
  assert.equal(members.grace.lastWakeTier, "opensky");
  assert.equal(members.linus.lastWakeTier, "dry-run");
});

test("Team screen shows SkyWake 1.0 status, missing privileges and each member's last-wake tier", (t) => {
  domStub();
  const { view, root } = start(t);
  const wakes = join(root, ".delegator", "supervision", "wakes");
  mkdirSync(wakes, { recursive: true });
  writeJson(join(wakes, "ada.json"), { events: [{ state: "sent", tier: "opensky", at: "2026-01-01T00:01:00Z" }] });
  writeJson(join(wakes, "grace.json"), { events: [{ state: "sent", tier: "skywake", dryRun: true, at: "2026-01-01T00:02:00Z" }] });
  writeJson(join(wakes, "linus.json"), { events: [{ state: "sent", tier: "pure-code", at: "2026-01-01T00:03:00Z" }] });

  const engine = {
    openskyInstalled: true,
    platform: "linux",
    sessionType: "wayland",
    privileges: { ok: false, granted: [], missing: ["Remote desktop portal"], remediation: "Allow remote interaction in the desktop portal." },
  };
  const v = view({ skywakeEngine: engine });
  const ui = { editing: "ada", sure: null, wrong: null, dark: false, open: new Set(), shut: new Set(), found: {}, task: null };
  const nodes = walk(teamPage(ui, v, { ides: [], tools: {} }));

  const bar = nodes.find((n) => n.dataset?.what === "skywake-engine");
  assert.ok(bar, "SkyWake 1.0 status card is on #team");
  const barText = walk(bar).map((n) => n.textContent).join(" | ");
  assert.match(barText, /SkyWake 1\.0/);
  assert.match(barText, /Opensky ready/);
  assert.match(barText, /Linux/);
  assert.match(barText, /wayland/);
  assert.match(barText, /Missing privileges/);
  assert.match(barText, /Remote desktop portal/);
  assert.match(barText, /dry-run/);

  // The SkyWake card shows the original SkyWake mark, and keeps the alert icon when privileges are missing.
  const markOf = (root) => walk(root).find((n) => n.nodeName === "IMG" && n.attributes?.src === "/ui/logos/skywake.svg");
  const barMark = markOf(bar);
  assert.ok(barMark, "the SkyWake card shows /ui/logos/skywake.svg");
  assert.equal(barMark.attributes.alt, "", "the mark is decorative; the words say what it is");
  assert.equal(barMark.attributes.class, "wake-mark skywake-mark");
  assert.ok(walk(bar).some((n) => n.nodeName === "USE" && n.attributes?.href === "/ui/icons.svg#alert-circle"), "missing privileges still show alert-circle");
  assert.ok(!walk(bar).some((n) => n.nodeName === "USE" && n.attributes?.href === "/ui/icons.svg#device-desktop"), "the generic monitor icon is gone");

  // The member editor shows the last-wake tier next to Auto-wake / Test wake / Wake now.
  const form = nodes.find((n) => n.nodeName === "FORM" && n.attributes?.["data-submit"] === "save-member" && n.dataset?.name === "ada");
  const formNodes = walk(form);
  const adaChip = formNodes.find((n) => n.attributes?.class === "chip wake-last-tier");
  assert.equal(adaChip?.textContent, "Last wake: Opensky");
  const chipMark = adaChip && markOf(adaChip);
  assert.ok(chipMark, "an Opensky last-wake chip carries the same SkyWake mark");
  assert.equal(chipMark.attributes.class, "wake-mark chip-mark");
  assert.ok(formNodes.some((n) => n.nodeName === "SELECT" && n.attributes?.["data-change"] === "wake-mode" && n.dataset?.agent === "ada"), "Auto-wake select still there");
  assert.ok(formNodes.some((n) => n.dataset?.act === "test-wake" && n.textContent === "Test wake"));
  assert.ok(formNodes.some((n) => n.dataset?.act === "wake" && n.textContent === "Wake now"));

  // A SkyWake last-wake chip carries the mark too; Pure code and Dry run chips stay plain words.
  const chipFor = (name, viewNow = v) => {
    const page = walk(teamPage({ ...ui, editing: name }, viewNow, { ides: [], tools: {} }));
    const memberForm = page.find((n) => n.nodeName === "FORM" && n.attributes?.["data-submit"] === "save-member" && n.dataset?.name === name);
    const nodesOfForm = walk(memberForm);
    return { nodes: nodesOfForm, chip: nodesOfForm.find((n) => n.attributes?.class === "chip wake-last-tier") };
  };
  const graceChip = chipFor("grace");
  assert.equal(graceChip.chip?.textContent, "Last wake: Dry run", "a dry-run SkyWake test wake is named Dry run");
  assert.ok(!markOf(graceChip.chip), "a Dry run chip has no SkyWake mark");
  const linusChip = chipFor("linus");
  assert.equal(linusChip.chip?.textContent, "Last wake: Pure code");
  assert.ok(!markOf(linusChip.chip), "a Pure code chip has no SkyWake mark");

  // A real SkyWake (not dry-run) wake carries the mark.
  writeJson(join(wakes, "grace.json"), { events: [{ state: "sent", tier: "skywake", at: "2026-01-01T00:04:00Z" }] });
  const graceLive = chipFor("grace", view({ skywakeEngine: engine }));
  assert.equal(graceLive.chip?.textContent, "Last wake: SkyWake");
  assert.ok(markOf(graceLive.chip), "a SkyWake last-wake chip carries the same SkyWake mark");

  // Privileges ready shows no dry-run warning, keeps the mark, and drops the alert icon.
  const okV = view({ skywakeEngine: { openskyInstalled: false, platform: "win32", privileges: { ok: true, granted: ["UI Automation"], missing: [] } } });
  const okNodes = walk(teamPage({ ...ui, editing: null }, okV, { ides: [], tools: {} }));
  const okBar = okNodes.find((n) => n.dataset?.what === "skywake-engine");
  const okText = walk(okBar).map((n) => n.textContent).join(" | ");
  assert.match(okText, /Windows/);
  assert.match(okText, /Opensky not installed/);
  assert.match(okText, /OS privileges ready/);
  assert.doesNotMatch(okText, /dry-run/);
  assert.ok(markOf(okBar), "the SkyWake mark stays when privileges are ready");
  assert.ok(!walk(okBar).some((n) => n.nodeName === "USE" && n.attributes?.href === "/ui/icons.svg#alert-circle"), "no alert icon when privileges are ready");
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
