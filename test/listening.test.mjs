/**
 * What an IDE gets when it calls TheDelegator: its one next step, the answers
 * to its questions, and a word about what waits, whatever tool it used.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { assignTask, decideDelivery, deliverAssignment } from "../lib/assignments.mjs";
import { postMessage } from "../lib/chat.mjs";
import { allow } from "../lib/guidance.mjs";
import { mailMarks, readUnreadForAgent, waitForNewMessages } from "../lib/mail-state.mjs";
import { closeoutFor, continuePhaseFor, newsFor, plansFor, requestStates, situation, stepsFor, stepText, waitsFor } from "../lib/obligations.mjs";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { loadPlans, markPhase, writePlan } from "../lib/plans.mjs";
import { recordReceipt } from "../lib/receipts.mjs";
import { markSeen, noteWindow, presenceOf, seenAt } from "../lib/presence.mjs";
import { cliCommand } from "../lib/prompts.mjs";
import { createSupervisionCommands } from "../lib/supervision-cli.mjs";
import { rememberTeam } from "../lib/team.mjs";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eventually } from "./helpers.mjs";
import { TEAM, cli, fakeClock, git, makeProject, readyPlans, startHub } from "./team-helpers.mjs";

function setup(t, { mode = "guide", lead = "linus", supervision = {} } = {}) {
  const manifest = { ...structuredClone(TEAM), leadership: { lead }, supervision: { mode, ...supervision } };
  const project = makeProject(t, { manifest, files: { "docs/plan.md": "# plan\n" } });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir };
  rememberTeam(ctx);
  readyPlans(project, manifest);
  const server = () => createMcpStdioHandler({ ...ctx, manifest: project.manifest() });
  const one = server();
  return { ...project, ctx, server, call: one.callTool, handler: one, say: (from, text, more = {}) => postMessage({ ...ctx, manifest: project.manifest(), bus: project.bus() }, { from, text, ...more }) };
}

test("CM-07: a proposal replaces only the answer for that request", (t) => {
  const p = setup(t);
  const ask = p.say("human", "Update the label", { chat: "ada", askFirst: true });
  const peer = p.say("grace", "@ada Which page?");
  const steps = stepsFor(situation({ ...p.ctx, manifest: p.manifest(), bus: p.bus() }), "ada");
  assert.deepEqual(steps.filter(step => step.messageId === ask.id).map(step => step.kind), ["propose"]);
  assert.ok(steps.some(step => step.kind === "answer" && step.messageId === peer.id));
});

test("CM-07: the approval step tells a fresh IDE which plan to execute", (t) => {
  const p = setup(t);
  const ask = p.say("human", "Update the label", { chat: "ada", askFirst: true });
  const plan = p.say("ada", "Rename the checkout button", { replyTo: ask.id });
  const yes = p.say("human", "Yes, go ahead.", { to: ["ada"], replyTo: plan.id, metadata: { approvedAskFirst: ask.id } });
  const s = situation({ ...p.ctx, manifest: p.manifest(), bus: p.bus() });
  const step = stepsFor(s, "ada").find(step => step.kind === "answer" && step.messageId === yes.id);
  assert.match(step.text, /The user said yes to your plan: .*Rename the checkout button.*Do it now, and answer when it is done\./);
  assert.match(stepText(s, step), /Rename the checkout button/);
});

test("CM-02: propose before editing, keep peer questions, and wait on the latest plan", (t) => {
  const p = setup(t);
  const ctx = { ...p.ctx, manifest: p.manifest() };
  const look = () => situation({ ...ctx, bus: p.bus() });
  const { assignmentId } = assignTask({ ...ctx, sender: "human", receiver: "ada", taskId: "T9", content: "Write the page", askFirst: true,
    attachments: [{ kind: "folder", path: "docs", fileCount: 2, files: ["hidden.md"] }, { kind: "file", path: "a.md", content: "private" }] });
  const peer = p.say("grace", "@ada which page?");
  const before = look();
  const [proposal, ...rest] = stepsFor(before, "ada");
  assert.equal(proposal.kind, "propose");
  assert.deepEqual(proposal.ids, [`propose:${assignmentId}`, assignmentId]);
  assert.match(stepText(before, proposal), /docs\/ \(2 files\), a\.md/);
  assert.doesNotMatch(stepText(before, proposal), /hidden.md|private/);
  assert.ok(rest.some(x => x.kind === "answer" && x.messageId === peer.id));
  const blocked = x => ["start", "work", "rework", "fix", "continue", "propose"].includes(x.kind);
  assert.ok(!rest.some(blocked));
  const plan = p.say("ada", "I'll start with the heading.", { replyTo: assignmentId });
  const after = look();
  assert.ok(!stepsFor(after, "ada").some(blocked));
  const approval = after.duties.find(d => d.kind === "ask-first");
  assert.equal(approval.id, `ask-first:${plan.id}`);
  assert.equal(approval.who, "human");
  assert.equal(approval.askFirstId, assignmentId);
  assert.equal(approval.taskId, "T9");
  assert.equal(approval.text, "I'll start with the heading.");
  recordReceipt({ ...p.ctx, assignmentId, kind: "cancelled", by: "human" });
  const stopped = look();
  assert.ok(!stopped.duties.some(d => d.kind === "ask-first"));
  assert.ok(!stepsFor(stopped, "ada").some(x => x.kind === "propose"));
});

test("one next step at a time, whole, and a reply with its id closes it", async (t) => {
  const p = setup(t);
  const long = `@grace please look at the plan. ${"It has many parts. ".repeat(30)}Which page comes first?`;
  const q = p.say("ada", long, { options: ["The start page", "The login"] });
  p.say("linus", "@grace is the manual done?");

  const next = await p.call("delegator_next", { agent: "grace" });
  assert.equal(next.step.kind, "answer");
  assert.equal(next.message.text, long, "all of the question, not the start of it");
  assert.deepEqual(next.message.options, ["The start page", "The login"]);
  assert.match(next.step.do, new RegExp(`delegator_reply\\(\\{ agent: "grace", messageId: "${q.id}"`));
  assert.deepEqual(next.then, ["answer Linus"]);

  await assert.rejects(p.call("delegator_reply", { agent: "grace", messageId: "msg_0_nothere", text: "x" }), /There is no message/);
  await assert.rejects(p.call("delegator_reply", { agent: "human", messageId: q.id, text: "x" }), /Only the user answers as the user/);
  await assert.rejects(p.call("delegator_reply", { agent: "grce", messageId: q.id, text: "x" }), /Nobody here is called "grce"\. Valid names: ada, linus, grace, human/);

  const done = await p.call("delegator_reply", { agent: "grace", messageId: q.id, text: "The start page.", checked: { tool: "read", source: "docs/plan.md", result: "it is the first heading" }, files: ["docs/plan.md"] });
  assert.equal(done.to, "ada");
  assert.match(done.next, /Linus waits for your answer/, "and it hears what comes next");
  const saved = p.messages().find((m) => m.id === done.id);
  assert.deepEqual([saved.metadata.replyTo, saved.metadata.checked.source, saved.metadata.files], [q.id, "docs/plan.md", ["docs/plan.md"]]);

  assert.equal((await p.call("delegator_next", { agent: "grace" })).message.from, "linus");
});

test("whoever asked gets the answer as its next step, until something comes of it", async (t) => {
  const p = setup(t);
  const q = p.say("ada", "@grace which page comes first?");
  assert.equal((await p.call("delegator_next", { agent: "ada" })).step, null);
  await p.call("delegator_reply", { agent: "grace", messageId: q.id, text: "The start page, because of the plan." });
  const next = await p.call("delegator_next", { agent: "ada" });
  assert.equal(next.news, undefined);
  assert.match(next.step.text, /^Grace answered “@grace which page comes first\?”:\nThe start page, because of the plan\.$/);
  assert.match(next.step.before, /^Go on with that now/);
  assert.deepEqual((await p.call("delegator_next", { agent: "ada" })).step, next.step, "asking again shows it again");
  await p.call("delegator_send", { sender: "ada", receiver: "grace", content: "The start page is built." });
  assert.equal((await p.call("delegator_next", { agent: "ada" })).step, null);
});

test("the inbox gives in full what is for the reader, and one line for the rest", async (t) => {
  const p = setup(t);
  const words = "Lots of detail that only matters to whoever works on it. ".repeat(12).trim();
  p.say("ada", `Progress: ${words}`, { to: "all" });
  p.say("ada", `For you: ${words}`, { to: "grace" });
  const q = p.say("ada", `@grace question: ${words}`);
  const { messages, next } = await p.call("delegator_inbox", { agent: "grace" });
  assert.equal(messages.length, 3);
  const [all, direct, asked] = messages;
  assert.equal(all.cut, true);
  assert.ok(all.content.length <= 200);
  assert.equal(direct.content, `For you: ${words}`);
  assert.equal(asked.needs, "answer");
  assert.match(asked.do, new RegExp(q.id));
  assert.equal(next, undefined, "what waits is in the list already");
  const whole = await p.call("delegator_inbox", { agent: "grace", messageId: all.id });
  assert.equal(whole.messages[0].content, `Progress: ${words}`);
});

test("every tool ends with what waits, and shows who is there", async (t) => {
  const p = setup(t);
  assert.equal(presenceOf(p.ctx, "ada").state, "unknown");
  p.say("linus", "@ada how far is the login?");
  const beat = await p.call("delegator_heartbeat", { agent: "ada", state: "editing", summary: "Login page" });
  assert.match(beat.next, /Linus waits for your answer: “@ada how far is the login\?” delegator_reply\(/);
  assert.equal(presenceOf(p.ctx, "ada").state, "working");
  const me = await p.call("delegator_whoami", { agent: "linus" });
  assert.deepEqual([me.name, me.delegator, me.you, me.control], ["Linus", "linus", "delegator", "guide"]);
  assert.equal(me.next, undefined);
  const lead = await p.call("delegator_next", { agent: "linus" });
  assert.deepEqual(lead.team, ["Ada has to answer Linus"], "the delegator sees who it waits for");
  p.handler.cancelAll();
  assert.equal(presenceOf(p.ctx, "ada").state, "closed", "its server was closed, so it left");
});

test("an IDE that was shut by force, or only ran a command long ago, isn't shown as there", (t) => {
  const p = setup(t);
  const clock = fakeClock(t);
  const state = (agent) => presenceOf(p.ctx, agent).state;
  noteWindow(p.ctx, { agent: "ada", session: "one", turn: "listening" });
  clock.minutes(2);
  assert.equal(state("ada"), "listening");
  clock.minutes(2);
  assert.equal(state("ada"), "idle", "who listens says so all the time");

  noteWindow(p.ctx, { agent: "linus", turn: "working" });
  assert.equal(state("linus"), "working", "without hooks, a command is all there is");
  clock.minutes(1);
  noteWindow(p.ctx, { agent: "linus", session: "two", turn: "closed" });
  assert.equal(state("linus"), "closed", "its hooks know better");
});

test("a message says what its author still owes, without what was settled another way", async (t) => {
  const p = setup(t, { mode: "block" });
  const send = async (content) => (await p.call("delegator_send", { sender: "linus", receiver: "all", content })).note;
  assert.equal(await send("Good morning."), undefined);
  p.say("ada", "@linus may I change docs/plan.md?", { needs: ["docs/plan.md"] });
  assert.match(await send("The engine is ready."), /^You still owe an answer to Ada \(msg_\w+\)\. Close each one with delegator_reply/);
  // A real IDE answered a question about a file that had been opened long before.
  allow({ ...p.ctx, manifest: p.manifest(), bus: p.bus() }, { by: "human", agent: "ada", files: ["docs/plan.md"] });
  assert.equal(await send("The engine is tested."), undefined);
});

test("you look at what an IDE is told: it has still to read it, and it isn't there because of you", async (t) => {
  const p = setup(t);
  const q = p.say("ada", "@grace which page comes first?");
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(line));
  const { next } = createSupervisionCommands({ loadManifest: () => ({ root: p.root, manifest: p.manifest() }), yours: () => true });
  await next(["grace"]);
  assert.match(lines.join("\n"), /Ada waits for your answer[\s\S]*You only looked: this is still new for Grace\./);
  assert.equal(seenAt(p.ctx, q.id, "grace"), null);
  assert.equal(presenceOf(p.ctx, "grace").state, "unknown");
});

test("the terminal has the same: every command a prompt names works", (t) => {
  const p = setup(t);
  const shell = (name) => (...args) => cli(p.root, args, { env: { DELEGATOR_AGENT: name } });
  const run = shell("grace");
  const q = p.say("ada", "@grace which page comes first?");
  const next = run("next", "--agent=grace");
  assert.match(next.out, /Ada waits for your answer/);
  assert.match(next.out, new RegExp(`Do this: .*reply ${q.id} --agent=grace`));
  assert.match(run("reply", q.id, "--agent=grace", "--text=The start page.", "--checked=read docs/plan.md").out, /answered msg_/);
  run("assign", "--from=grace", "--to=ada", "--task=T7", "--text=Look at the start page");
  assert.match(run("withdraw", "ada", "--from=grace", "--task=T7").out, /Ada no longer has T7/);
  assert.match(run("withdraw", "ada", "--from=grace", "--task=T7").err, /Ada has no open task T7/);
  p.say("human", "The total is wrong. Get it fixed.");
  assert.match(shell("linus")("next", "--agent=linus").out, /The user waits for your answer[^\n]*\nThe user wrote this in the team's chat\. It counts as much[\s\S]*assign --from=linus --to=<name> --task=T8 [\s\S]*\nDo this: .*reply msg_/, "the user's own words come with what they are worth");
  assert.match(run("next", "--agent=grace").out, /Nothing waits for you/);
  assert.match(cli(p.root, ["next", "--agent=ada"]).out, /Grace answered “@grace which page comes first\?”:\nThe start page\.\nChecked: read docs\/plan\.md\nGo on with that now/);
  assert.match(run("next").out, /Nothing waits for you/, "its own shell says who it is");
  assert.match(cli(p.root, ["next"]).err, /Say who/);

  // Whatever the prompts tell an IDE to run has to exist.
  for (const name of Object.keys(TEAM.agents)) {
    const { out } = cli(p.root, ["prompts", name]);
    const start = cliCommand(p.root).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const commands = new Set([...out.matchAll(new RegExp(`${start} ([a-z-]+)`, "g"))].map((m) => m[1]));
    assert.ok(commands.size >= 4, [...commands].join());
    for (const command of commands) assert.doesNotMatch(cli(p.root, [command, "--agent=nobody"]).err, /Unknown command/, command);
  }
});

test("the hub looks by itself, also while every IDE is quiet", async (t) => {
  const p = setup(t, { supervision: { answerMinutes: 0.001 } });
  const q = p.say("ada", "@grace which page comes first?");
  await p.call("delegator_next", { agent: "grace" });
  const { bus } = await startHub(t, p, { superviseMs: 40 });
  const told = await eventually(() => bus.messages.find((m) => m.metadata.kind === "correction"));
  assert.match(told.content, /Grace hasn't answered Ada/);
  assert.equal(told.metadata.case.startsWith("grace~"), true);
  assert.ok(q.id);
});

test("a delegator that isn't there yet doesn't make a closed one look disobedient", async (t) => {
  const clock = fakeClock(t);
  const p = setup(t, { mode: "block" });
  p.say("ada", "@grace which page comes first?");
  await p.call("delegator_next", { agent: "grace" });
  p.handler.cancelAll();
  clock.minutes(16);
  await p.server().callTool("delegator_next", { agent: "linus" });
  clock.minutes(1);
  await p.server().callTool("delegator_send", { sender: "ada", receiver: "all", content: "still here" });
  const kinds = p.messages().filter((m) => m.sender === "delegator").map((m) => m.metadata.kind);
  assert.deepEqual(kinds, ["moved"], "it moved to Linus, and nobody was held");
});

test("the asker takes a question back, and the asked IDE owes nothing any more", async (t) => {
  const p = setup(t);
  const q = p.say("ada", "@grace which page comes first?", { type: "question" });
  const before = await p.call("delegator_next", { agent: "grace" });
  assert.equal(before.step.kind, "answer");
  p.say("ada", "No answer is needed any more.", { to: "all", asks: false, resolves: [q.id] });
  const after = await p.call("delegator_next", { agent: "grace" });
  assert.notEqual(after.step?.kind, "answer");
  const s = situation({ ...p.ctx, manifest: p.manifest(), bus: p.bus() });
  assert.equal(s.duties.filter((d) => d.kind === "answer" && d.messageId === q.id).length, 0);
});

test("next lists an unanswered outgoing question instead of only saying nothing waits", async (t) => {
  const p = setup(t);
  const q = p.say("ada", "@linus which login do we keep?", { type: "question" });
  const s = situation({ ...p.ctx, manifest: p.manifest(), bus: p.bus() });
  const asked = s.outgoingQuestions("ada");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].messageId, q.id);
  assert.equal(asked[0].waitingOn, "linus");
  assert.match(waitsFor(s, "ada").join(" "), /Waiting on Linus for your question \(\d+m\):/);
  const next = await p.call("delegator_next", { agent: "ada" });
  assert.match(next.text ?? "", /Waiting on Linus for your question/);
});

test("mail-state peek, pagination and wait agree with seen, and reading a question leaves the duty", async (t) => {
  const p = setup(t);
  const a = p.say("linus", "one", { to: "grace" });
  const b = p.say("linus", "two", { to: "grace" });
  const c = p.say("ada", "@grace which page comes first?", { type: "question" });
  const before = mailMarks(p.storageDir, p.root, "grace");

  const peeked = readUnreadForAgent(p.storageDir, p.root, "grace", { peek: true, limit: 1 });
  assert.equal(peeked.length, 1);
  assert.equal(peeked[0].id, a.id);
  assert.deepEqual(mailMarks(p.storageDir, p.root, "grace"), before, "peek writes nothing");

  const first = readUnreadForAgent(p.storageDir, p.root, "grace", { limit: 1 });
  assert.deepEqual(first.map((m) => m.id), [a.id]);
  const rest = readUnreadForAgent(p.storageDir, p.root, "grace", { peek: true, limit: 10 });
  assert.deepEqual(rest.map((m) => m.id), [b.id, c.id], "pagination never drops skipped items");

  const page = readUnreadForAgent(p.storageDir, p.root, "grace", { limit: 10 });
  assert.deepEqual(page.map((m) => m.id), [b.id, c.id]);
  assert.ok(seenAt(p.ctx, c.id, "grace"), "reading marks the mail delivered");
  const s = situation({ ...p.ctx, manifest: p.manifest(), bus: p.bus() });
  assert.ok(s.duties.some((d) => d.kind === "answer" && d.messageId === c.id && d.who === "grace"), "the answer duty stays until it is answered");

  markSeen(p.ctx, { agent: "grace", ids: [c.id] });
  const replay = await waitForNewMessages(p.storageDir, p.root, "grace", { timeoutSec: 1, peek: true });
  assert.equal(replay.timedOut, true);
  assert.deepEqual(replay.messages, []);

  const waiting = waitForNewMessages(p.storageDir, p.root, "grace", { timeoutSec: 5 });
  p.say("linus", "arrived while waiting", { to: "grace" });
  const woke = await waiting;
  assert.equal(woke.timedOut, false);
  assert.equal(woke.messages.length, 1);
  assert.match(woke.messages[0].content, /arrived while waiting/);
});

test("mail-state wait can be cancelled, survives a restart, and keeps two consumers apart", async (t) => {
  const p = setup(t);

  const stop = new AbortController();
  const cancelled = waitForNewMessages(p.storageDir, p.root, "ada", { timeoutSec: 5, peek: true, signal: stop.signal });
  stop.abort();
  const stopped = await cancelled;
  assert.equal(stopped.timedOut, true);
  assert.deepEqual(stopped.messages, []);

  p.say("linus", "for everybody", { to: "all" });
  const graceFirst = readUnreadForAgent(p.storageDir, p.root, "grace");
  assert.equal(graceFirst.length, 1);
  const adaStill = readUnreadForAgent(p.storageDir, p.root, "ada", { peek: true });
  assert.equal(adaStill.length, 1, "one consumer does not hide mail from the other");

  const afterRestart = readUnreadForAgent(p.storageDir, p.root, "grace", { peek: true });
  assert.deepEqual(afterRestart, [], "consumed mail stays consumed after a restart");
  const replay = await waitForNewMessages(p.storageDir, p.root, "grace", { timeoutSec: 1, peek: true });
  assert.equal(replay.timedOut, true);
  assert.deepEqual(replay.messages, []);
});

test("the lead stays on closeout while accepted work is not integrated", async (t) => {
  const manifest = { ...structuredClone(TEAM), leadership: { lead: "linus" } };
  const project = makeProject(t, { manifest, repo: true });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  rememberTeam(ctx);
  git(project.root, "checkout", "-qb", "feat/ada");
  project.write("pages/done.txt", "done\n");
  git(project.root, "add", "pages/done.txt");
  git(project.root, "commit", "-qm", "ada work");
  const sha = git(project.root, "rev-parse", "HEAD");
  assignTask({ ...ctx, sender: "linus", receiver: "ada", taskId: "T9", content: "Finish the page" });
  deliverAssignment({ ...ctx, agent: "ada", taskId: "T9", sha, tests: { command: "npm test", result: "passed" } });
  decideDelivery({ ...ctx, sender: "linus", taskId: "T9", agent: "ada", verdict: "accepted", content: "Looks right." });

  const call = createMcpStdioHandler({ ...ctx }).callTool;
  const lead = await call("delegator_next", { agent: "linus" });
  assert.equal(lead.step?.kind, "closeout");
  assert.match(lead.step.text, /Closeout is still open/);
  assert.match(lead.step.text, /await integration/);
  assert.match(lead.step.text, /Ask the user before any push/);
  assert.match(lead.step.text, /develop branch only/);
  assert.doesNotMatch(lead.text ?? "", /Nothing waits for you/);
  assert.equal(closeoutFor(situation({ ...ctx, bus: project.bus() }), "ada"), null, "builders are not kept on closeout");
  assert.match((await call("delegator_next", { agent: "grace" })).text, /Nothing waits for you/);
});

test("Continue names the next open personal phase and the assigned folder boundary", async (t) => {
  const p = setup(t);
  writePlan({ ...p.ctx, manifest: p.manifest() }, { sender: "linus", for: "grace", title: "Grace", phases: ["Draft the guide", "Edit the guide"], prompt: "Write docs/**." });
  const look = () => situation({ ...p.ctx, manifest: p.manifest(), bus: p.bus() });

  const idle = await p.call("delegator_next", { agent: "ada" });
  assert.equal(idle.step, null, "finished plans keep the idle next step");
  assert.match(idle.text, /Nothing waits for you/);

  const hint = continuePhaseFor(look(), "grace");
  assert.equal(hint.kind, "continue");
  assert.equal(hint.phase, "p1");
  assert.deepEqual(hint.folders, ["docs/**"]);
  assert.match(hint.text, /Continue with your next open phase p1: Draft the guide/);
  assert.match(hint.text, /docs\/\*\*/);

  const next = await p.call("delegator_next", { agent: "grace" });
  assert.equal(next.step.kind, "continue");
  assert.match(next.step.text, /Draft the guide/);
  assert.match(next.step.text, /docs\/\*\*/);
  assert.match(next.step.do, /delegator_phase/);

  mkdirSync(join(p.root, ".delegator", "swarms"), { recursive: true });
  writeFileSync(join(p.root, ".delegator", "swarms", "grace.json"), `${JSON.stringify({ version: 1, agentName: "grace", assignedFolders: ["docs/guide"], workers: [] }, null, 2)}\n`);
  assert.deepEqual(continuePhaseFor(look(), "grace").folders, ["docs/guide"]);

  p.say("ada", "@grace which page comes first?");
  assert.equal((await p.call("delegator_next", { agent: "grace" })).step.kind, "answer", "a question still comes first");
  const asked = p.messages().find((m) => /which page comes first/.test(m.content));
  await p.call("delegator_reply", { agent: "grace", messageId: asked.id, text: "The start page." });

  assignTask({ ...p.ctx, manifest: p.manifest(), bus: p.bus(), sender: "linus", receiver: "grace", taskId: "T3", content: "Write the guide" });
  assert.equal((await p.call("delegator_next", { agent: "grace" })).step.kind, "start", "a tracked task still comes first");

  markPhase({ ...p.ctx, manifest: p.manifest() }, { agent: "grace", plan: "grace", phase: "p1" });
  markPhase({ ...p.ctx, manifest: p.manifest() }, { agent: "grace", plan: "grace", phase: "p2" });
  assert.equal(continuePhaseFor(look(), "grace"), null);
});

test("Continue and leftover closeout skip standby and transferred 0-tick plans", (t) => {
  const p = setup(t);
  writePlan({ ...p.ctx, manifest: p.manifest() }, { sender: "linus", for: "main", title: "Ship", phases: ["Pages"] });
  writePlan({ ...p.ctx, manifest: p.manifest() }, { sender: "linus", for: "grace", title: "Grace's part", phases: ["Mark each phase when done"], prompt: "Write docs/**." });
  writePlan({ ...p.ctx, manifest: p.manifest() }, { sender: "linus", for: "ada", title: "Standby", phases: ["Standby until assigned"], prompt: "Standby." });
  const look = () => situation({ ...p.ctx, manifest: p.manifest(), bus: p.bus() });

  assert.equal(continuePhaseFor(look(), "ada"), null, "a standby plan is not a Continue step");
  assert.equal(continuePhaseFor(look(), "grace")?.phase, "p1", "a real working plan still continues");

  const close = closeoutFor(look(), "linus");
  assert.ok(close);
  assert.match(close.text, /Grace p1/);
  assert.doesNotMatch(close.text, /Ada p1/);

  const assigned = assignTask({ ...p.ctx, manifest: p.manifest(), bus: p.bus(), sender: "linus", receiver: "ada", taskId: "T9", content: "Write the page" });
  writePlan({ ...p.ctx, manifest: p.manifest() }, { sender: "linus", for: "ada", title: "Ada's part", phases: ["Write the page"], prompt: "Build pages/**." });
  recordReceipt({ ...p.ctx, assignmentId: assigned.assignmentId, kind: "transferred", by: "linus", source: "recovery", data: { toAgent: "grace" } });
  assert.equal(continuePhaseFor(look(), "ada"), null, "a transferred 0-tick plan is not a Continue step");
  const after = closeoutFor(look(), "linus");
  assert.match(after.text, /Grace p1/);
  assert.doesNotMatch(after.text, /Ada p1/);
});

test("leftover closeout skips a previous-wave 0-tick plan even when older accepted work exists", (t) => {
  const p = setup(t);
  writePlan({ ...p.ctx, manifest: p.manifest() }, { sender: "linus", for: "main", title: "Ship", phases: ["Pages"] });
  writePlan({ ...p.ctx, manifest: p.manifest() }, { sender: "linus", for: "grace", title: "Grace's part", phases: ["Mark each phase when done"], prompt: "Write docs/**." });
  writePlan({ ...p.ctx, manifest: p.manifest() }, { sender: "linus", for: "ada", title: "Ada leftover", phases: ["Old p1", "Old p2", "Old p3"], prompt: "Build pages/**." });
  const plansPath = join(p.root, ".delegator", "plans.json");
  const stored = JSON.parse(readFileSync(plansPath, "utf8"));
  stored.members.ada.writtenAt = "2026-12-01T00:00:00.000Z";
  if (stored.tracks?.main?.members?.ada) stored.tracks.main.members.ada.writtenAt = "2026-12-01T00:00:00.000Z";
  writeFileSync(plansPath, `${JSON.stringify(stored, null, 2)}\n`);
  p.say("linus", "@ada which leftover page is still open?");
  const look = () => situation({ ...p.ctx, manifest: p.manifest(), bus: p.bus() });
  assert.equal(loadPlans(p.ctx).members.ada.writtenAt, "2026-12-01T00:00:00.000Z");
  assert.ok((look().duties ?? []).some((d) => d.who === "ada"), "the previous-wave leftover still has an old answer duty");
  assert.equal(continuePhaseFor(look(), "ada"), null, "a previous-wave 0-tick plan is not a Continue step");
  const close = closeoutFor(look(), "linus");
  assert.ok(close);
  assert.match(close.text, /Grace p1/);
  assert.doesNotMatch(close.text, /Ada p1/);
});

test("plansFor and closeoutFor stay on each leader's own track", (t) => {
  const manifest = { ...structuredClone(TEAM), leadership: { lead: "linus", secondLead: "grace" } };
  const project = makeProject(t, { manifest, repo: true });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  rememberTeam(ctx);
  writePlan(ctx, { sender: "linus", for: "main", title: "Main", phases: ["Ship"] });
  writePlan(ctx, { sender: "linus", for: "ada", title: "Ada", phases: ["Page"], prompt: "Build pages/**." });
  writePlan(ctx, { sender: "linus", for: "linus", title: "Linus", phases: ["Lead"], prompt: "Lead the main track." });
  writePlan(ctx, { sender: "grace", for: "main", title: "Second", phases: ["Extra"], track: "second" });
  writePlan(ctx, { sender: "grace", for: "grace", title: "Grace", phases: ["Lead extra"], prompt: "Lead the second track.", track: "second" });
  const look = () => situation({ ...ctx, manifest: project.manifest(), bus: project.bus() });
  assert.equal(plansFor(look(), "ada"), null, "builders are not asked to write the plans");
  const secondPlans = plansFor(look(), "grace");
  assert.equal(secondPlans, null, "second-track plans already written");
  markPhase(ctx, { agent: "linus", plan: "main", phase: "p1" });
  markPhase(ctx, { agent: "ada", plan: "ada", phase: "p1" });
  markPhase(ctx, { agent: "linus", plan: "linus", phase: "p1" });
  git(project.root, "checkout", "-qb", "feat/ada");
  project.write("pages/done.txt", "done\n");
  git(project.root, "add", "pages/done.txt");
  git(project.root, "commit", "-qm", "ada work");
  const sha = git(project.root, "rev-parse", "HEAD");
  assignTask({ ...ctx, sender: "linus", receiver: "ada", taskId: "TM", content: "Finish the page", track: "main" });
  deliverAssignment({ ...ctx, agent: "ada", taskId: "TM", sha, tests: { command: "npm test", result: "passed" } });
  decideDelivery({ ...ctx, sender: "linus", taskId: "TM", agent: "ada", verdict: "accepted", content: "Looks right." });
  const mainClose = closeoutFor(look(), "linus");
  assert.ok(mainClose);
  assert.match(mainClose.text, /await integration/);
  assert.equal(closeoutFor(look(), "grace")?.text.includes("TM") ?? false, false, "Track A closeout stays with the main delegator");
  assert.equal(closeoutFor(look(), "ada"), null, "builders are not kept on closeout");
});

test("UE-01: an unaddressed human Everyone line reaches each IDE once as news, and wakes nobody", async (t) => {
  const p = setup(t);
  const line = p.say("human", "Please look at the login page.");
  assert.equal(line.receiver, "all");
  const view = situation({ ...p.ctx, manifest: p.manifest(), bus: p.bus() });
  const news = newsFor(view, "ada");
  assert.equal(news.some((m) => m.id === line.id), true, "ada reads the human line as news");
  assert.match(news.find((m) => m.id === line.id).content, /Answer only if it is about your work/);
  const first = await p.call("delegator_next", { agent: "ada" });
  assert.equal((first.news ?? []).some((m) => m.id === line.id), true);
  const again = newsFor(situation({ ...p.ctx, manifest: p.manifest(), bus: p.bus() }), "ada");
  assert.equal(again.some((m) => m.id === line.id), false, "the same line is not handed over twice");
  const lead = await p.call("delegator_next", { agent: "linus" });
  assert.equal(lead.step?.kind, "answer", "the delegator still owes the answer");
});

function im04Project(t) {
  const manifest = { ...structuredClone(TEAM), leadership: { lead: "linus" } };
  const project = makeProject(t, { manifest, repo: true });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  rememberTeam(ctx);
  git(project.root, "checkout", "-qb", "feat/ada");
  project.write("pages/done.txt", "done\n");
  git(project.root, "add", "pages/done.txt");
  git(project.root, "commit", "-qm", "ada work");
  const sha = git(project.root, "rev-parse", "HEAD");
  return { project, ctx, sha, look: () => situation({ ...ctx, manifest: project.manifest(), bus: project.bus() }) };
}

function im04Deliver(project, { assignmentId, taskId, sha, receiver = "human", extra = {} }) {
  return project.bus().publish({
    sender: "ada",
    receiver,
    type: "review_request",
    content: `${taskId} ready`,
    metadata: {
      taskId,
      assignmentId,
      sha,
      commit: sha,
      tests: { command: "npm test", result: "passed" },
      receipts: true,
      ...extra,
    },
  });
}

test("IM-04: a Tier 1 green delivery waits for human Ship-or-Review and wakes no LLM reviewer", (t) => {
  const { project, ctx, sha, look } = im04Project(t);
  const { assignmentId } = assignTask({ ...ctx, sender: "linus", receiver: "ada", taskId: "T1", content: "Finish the page" });
  im04Deliver(project, { assignmentId, taskId: "T1", sha, extra: { reviewTier: "tier1", tier0: { passed: true } } });
  const s = look();
  const review = s.duties.find((d) => d.kind === "review" && d.taskId === "T1");
  assert.equal(review?.who, "human");
  assert.match(review.text, /Ship or review/i);
  assert.equal(stepsFor(s, "linus").some((step) => step.kind === "review" && step.taskId === "T1"), false);
  assert.equal(stepsFor(s, "grace").some((step) => step.kind === "review" && step.taskId === "T1"), false);
});

test("IM-04: a Tier 2 delivery still wakes an independent reviewer", (t) => {
  const { project, ctx, sha, look } = im04Project(t);
  const { assignmentId } = assignTask({ ...ctx, sender: "linus", receiver: "ada", taskId: "T2", content: "Finish the page" });
  im04Deliver(project, { assignmentId, taskId: "T2", sha, receiver: "linus", extra: { reviewTier: "tier2", tier0: { passed: true } } });
  const s = look();
  const review = s.duties.find((d) => d.kind === "review" && d.taskId === "T2");
  assert.equal(review?.who, "linus");
  assert.equal(stepsFor(s, "linus").some((step) => step.kind === "review" && step.taskId === "T2"), true);
});

test("IM-04: a human-requested LLM review still wakes that reviewer on a Tier 1 delivery", (t) => {
  const { project, ctx, sha, look } = im04Project(t);
  const { assignmentId } = assignTask({ ...ctx, sender: "human", receiver: "ada", taskId: "T3", content: "Finish the page", reviewer: "grace" });
  im04Deliver(project, { assignmentId, taskId: "T3", sha, receiver: "grace", extra: { reviewTier: "tier1", tier0: { passed: true } } });
  const s = look();
  const review = s.duties.find((d) => d.kind === "review" && d.taskId === "T3");
  assert.equal(review?.who, "grace");
  assert.equal(stepsFor(s, "grace").some((step) => step.kind === "review" && step.taskId === "T3"), true);
});

test("chat:human reaches the IDE, and an idle IDE is told to read the Delegator chat", (t) => {
  const p = setup(t);
  const asked = p.say("human", "@ada look at the login", { chat: "human" });
  assert.deepEqual([asked.receiver, asked.metadata.chat, asked.metadata.to], ["ada", "everyone", ["ada"]]);
  const unread = readUnreadForAgent(p.storageDir, p.root, "ada", { peek: true });
  assert.equal(unread.some((m) => m.id === asked.id), true, "the IDE sees the human chat");
  const clock = fakeClock(t);
  const q = p.say("human", "@ada is the login done?");
  noteWindow(p.ctx, { agent: "ada", session: "one", turn: "listening" });
  clock.minutes(4);
  assert.equal(presenceOf(p.ctx, "ada").state, "idle");
  const view = situation({ ...p.ctx, manifest: p.manifest(), bus: p.bus() });
  const [row] = requestStates(view, view.requests.find((r) => r.msg.id === q.id));
  assert.deepEqual([row.who, row.state, row.text, row.detail], ["ada", "waiting", "Not seen yet", "Ada finished its turn. It reads this in the Delegator chat"]);
});
