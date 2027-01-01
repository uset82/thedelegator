/**
 * One path for every message: it reaches the right one, once, and what comes
 * back answers exactly what was asked. Each test here failed before the fix.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assignTask, assignmentStates, buildAttention, decideDelivery, deliverAssignment } from "../lib/assignments.mjs";
import { deriveAgentLifecycle, extractTaskId } from "../lib/board.mjs";
import { cancelRequest, chatOf, postMessage, routeMessage } from "../lib/chat.mjs";
import { mentionsIn, partName, whoGets } from "../lib/mentions.mjs";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { extractTaskIdFromMessage, loadPersistedTasks, upsertTask } from "../lib/tasks.mjs";
import { situation, stillOwed } from "../lib/obligations.mjs";
import { askFirstFor, askFirstWaits, requestsIn } from "../lib/threads.mjs";
import { signer } from "../lib/shell.mjs";
import { verifyAgentWork } from "../lib/verifier.mjs";
import { childEnv } from "./helpers.mjs";
import { CLI, TEAM, atEnd, cli, git, makeProject, removeDir, startHub, stop } from "./team-helpers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const led = (extra = {}) => ({ ...structuredClone(TEAM), shared: { owner: "linus", paths: ["package.json"] }, ...extra });
const tools = (project) => createMcpStdioHandler({ repoRoot: project.root, manifest: project.manifest(), storageDir: project.storageDir });

const first = (id, sender, metadata = {}, receiver = "human", type = "progress_report") =>
  ({ id, sender, receiver, type, metadata });
const request = first("ask", "human", { askFirst: true, chat: "ada", to: ["ada"] }, "ada", "human_input");
const assignment = first("work", "human", { askFirst: true, taskId: "UI-1" }, "ada", "task_assign");

test("CM-00: only a human can require approval from a single IDE", () => {
  const history = [first("fake", "ada", { askFirst: true }, "linus"), first("string", "human", { askFirst: "true" }, "ada"), request];
  assert.deepEqual(askFirstFor(history, " ADA "), [
    { askFirstId: "ask", agent: "ada", taskId: null, isTask: false, chat: "ada", msg: request, plan: null, waitingOnUser: false },
  ]);
  assert.deepEqual(askFirstWaits(history), askFirstFor(history, "ada"));
  assert.deepEqual(askFirstFor(history, "linus"), []);
});

test("CM-00: feedback asks for another plan and only explicit human approval releases it", () => {
  const plan = first("plan", "ada", { replyTo: "ask" });
  const history = [request, plan];
  const check = (expected) => {
    const [lock] = askFirstWaits(history);
    assert.equal(lock.plan, expected);
    assert.equal(lock.waitingOnUser, Boolean(expected));
  };
  check(plan);
  history.push(first("feedback", "human", { replyTo: "plan" }, "ada"));
  check(null);
  const revision = first("revision", "ada", { replyTo: "feedback" }, "human", "question");
  history.push(revision, first("noise", "ada", { chat: "ada" }, "human", "system_event"));
  check(revision);
  history.push(first("fake", "ada", { approvedAskFirst: "ask", chat: "ada" }));
  check(revision);
  history.push(first("yes", " HUMAN ", { approvedAskFirst: " ASK " }));
  assert.deepEqual(askFirstWaits(history), []);
});

test("CM-00: a chat lock follows handover, ignores unrelated replies and ends on human cancellation", () => {
  const moved = first("move", "delegator", { handover: { message: "ask", from: "ada", to: "grace" } }, "grace", "system_event");
  const history = [request, first("old", "ada", { chat: "ada" }), moved, first("late", "ada", { replyTo: "ask" }),
    first("other", "grace", { chat: "ada", replyTo: "elsewhere" }), first("fake", "grace", { cancels: "ask" })];
  assert.deepEqual(askFirstFor(history, "ada"), []);
  assert.equal(askFirstFor(history, "grace")[0].plan, null);
  const plan = first("new", "grace", { chat: "ada" });
  history.push(plan);
  assert.equal(askFirstWaits(history)[0].plan, plan);
  history.push(first("stop", "human", { cancels: "ask" }));
  assert.deepEqual(askFirstWaits(history), []);
});

test("CM-00: task locks survive chat cancellation and follow the replacement assignment", () => {
  const history = [assignment, first("stop", "human", { cancels: "work" }),
    first("replace", "linus", { taskId: "ui-1", supersedes: "work" }, "grace", "task_assign"),
    first("old", "human", { taskId: "UI-1" }, "ada", "task_cancel")];
  assert.equal(askFirstWaits(history.slice(0, 2))[0].agent, "ada");
  assert.deepEqual(askFirstFor(history, "ada"), []);
  const plan = first("plan", "grace", { taskId: "UI-1" });
  history.push(plan);
  assert.deepEqual(askFirstFor(history, "grace"), [
    { askFirstId: "work", agent: "grace", taskId: "UI-1", isTask: true, chat: "everyone", msg: assignment, plan, waitingOnUser: true },
  ]);
  history.push(first("withdraw", "human", { taskId: "UI-1" }, "grace", "task_cancel"));
  assert.deepEqual(askFirstWaits(history), []);
});

test("CM-00: preserve message IDs for lookup while matching references without case", () => {
  const ask = { ...request, id: "Ask_1" };
  assert.equal(askFirstWaits([ask])[0].askFirstId, "Ask_1");
  const move = first("move", "delegator", { handover: { message: "ask_1", from: "ada", to: "grace" } });
  const plan = first("plan", "grace", { replyTo: "ASK_1" });
  assert.equal(askFirstWaits([ask, move, plan])[0].plan, plan);
  assert.deepEqual(askFirstWaits([ask, first("yes", "human", { approvedAskFirst: "ASK_1" })]), []);
});

test("CM-00: unlinked IDE-to-IDE messages in everyone are not plans", () => {
  const peer = first("peer", "ada", {}, "grace");
  assert.equal(askFirstWaits([assignment, peer])[0].plan, null);
});

test("CM-00: team work cancellation follows the active assignment only", () => {
  const work = [{ assignmentId: "work", state: "cancelled" }];
  assert.deepEqual(askFirstWaits([assignment], { work }), []);
  const next = first("next", "linus", { taskId: "UI-1" }, "grace", "task_assign");
  assert.equal(askFirstWaits([assignment, next], { work })[0].agent, "grace");
});

test("CM-00: withdrawal and cancelled receipts apply only to the active assignment", () => {
  const receipt = { assignmentId: "work", kind: "cancelled" };
  assert.deepEqual(askFirstWaits([assignment, receipt]), []);
  const replacement = first("next", "linus", { taskId: "UI-1" }, "grace", "task_assign");
  assert.equal(askFirstWaits([assignment, receipt, replacement])[0].agent, "grace");
  assert.equal(askFirstWaits([assignment, replacement, receipt])[0].agent, "grace");
  const withdrawn = first("withdraw", "human", { kind: "withdrawn", taskId: "UI-1", to: [] }, "ada", "human_input");
  assert.deepEqual(askFirstWaits([assignment, withdrawn]), []);
});

test("two IDEs in separate git folders share one mailbox", (t) => {
  const project = makeProject(t, { manifest: led(), repo: true });
  const folder = `${project.root}-wt`;
  git(project.root, "worktree", "add", "-q", "-b", "feat/ada", folder);
  atEnd(t, () => removeDir(folder));

  // The folder has its own copy of the team file: that copy used to win.
  assert.ok(existsSync(join(folder, "agents.manifest.json")));
  const said = cli(folder, ["say", "--from=ada", "--to=linus", "--text=the login page is ready"]);
  assert.equal(said.code, 0, said.err);
  const read = cli(project.root, ["inbox", "--for=linus"]);
  assert.match(read.out, /the login page is ready/);
  assert.equal(existsSync(join(folder, ".delegator")), false, "no private mailbox appeared");
});

test("a program outside any project refuses instead of opening a mailbox of its own", (t) => {
  const nowhere = mkdtempSync(join(tmpdir(), "delegator-nowhere-"));
  atEnd(t, () => removeDir(nowhere));
  const said = cli(nowhere, ["say", "--from=ada", "--text=hello?"]);
  assert.notEqual(said.code, 0);
  assert.match(said.err, /--root=/);
  assert.equal(existsSync(join(nowhere, ".delegator")), false);

  const project = makeProject(t, { manifest: led() });
  const there = cli(nowhere, ["say", "--from=ada", "--to=linus", "--text=hello", `--root=${project.root}`]);
  assert.equal(there.code, 0, there.err);
  const claude = cli(nowhere, ["inbox", "--for=linus"], { env: { CLAUDE_PROJECT_DIR: project.root } });
  assert.match(claude.out, /hello/);
});

test("the installers register Claude Code where it reads, and prompts start with the messages", (t) => {
  for (const file of ["install.ps1", "install.sh"]) {
    const text = readFileSync(join(HERE, "..", file), "utf8");
    assert.doesNotMatch(text, /\.claude[\\/]mcp\.json/, `${file} writes a file Claude Code never reads`);
    assert.match(text, /claude mcp add/, file);
  }
  const project = makeProject(t, { manifest: led() });
  const { out } = cli(project.root, ["prompts", "ada"]);
  const body = out.split("\n").filter((l) => l.trim() && !/^[═A-Z]+$/.test(l));
  assert.match(body[0], /read and answer your messages first/i);
  assert.match(out, /next --agent=ada/);
  const lead = cli(project.root, ["prompts", "linus"]).out;
  assert.match(lead, /When every tracked delivery is accepted/);
});

test("a delivery is reviewed by somebody else than its author", (t) => {
  const project = makeProject(t, { manifest: led({ leadership: { lead: "linus", backup: "grace" } }), repo: true });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  const sha = git(project.root, "rev-parse", "HEAD");
  const deliver = (sender, receiver, taskId, extra = {}) => {
    assignTask({ ...ctx, sender, receiver, taskId, content: "work", ...extra });
    return deliverAssignment({ ...ctx, agent: receiver, taskId, sha, tests: { command: "npm test", result: "passed" } }).receiver;
  };
  assert.equal(deliver("linus", "linus", "T1"), "grace", "the delegator's own work goes to the backup");
  assert.equal(deliver("human", "ada", "T2"), "linus", "a task you gave is reviewed by your delegator");
  assert.equal(deliver("grace", "ada", "T3"), "grace", "whoever gave the task reviews it");
  assert.equal(deliver("ada", "ada", "T4"), "linus");
  assert.equal(deliver("linus", "ada", "T5", { reviewer: "grace" }), "grace", "the reviewer named in the task");

  const chosen = { ...ctx, manifest: led({ leadership: { lead: "linus", reviewer: "grace" } }) };
  assignTask({ ...chosen, sender: "linus", receiver: "ada", taskId: "T6", content: "work" });
  assert.equal(deliverAssignment({ ...chosen, agent: "ada", taskId: "T6", sha }).receiver, "grace", "the reviewer you chose");

  const alone = { ...ctx, manifest: led({ leadership: { lead: "linus" } }) };
  assignTask({ ...alone, sender: "linus", receiver: "linus", taskId: "T7", content: "work" });
  assert.equal(deliverAssignment({ ...alone, agent: "linus", taskId: "T7", sha }).receiver, "human", "with nobody else, you");

  const nobody = { ...ctx, manifest: led({ leadership: { lead: "", backup: "grace" } }) };
  assignTask({ ...nobody, sender: "human", receiver: "ada", taskId: "T8", content: "work" });
  assert.equal(deliverAssignment({ ...nobody, agent: "ada", taskId: "T8", sha }).receiver, "human", "without a delegator there is nobody to back up, so you review");
});

const life = (messages) => deriveAgentLifecycle({ messages, agentNames: ["ada", "linus", "grace"], architectName: "linus" });
let clock = Date.parse("2026-01-01T10:00:00Z");
const msg = (sender, receiver, type, content, metadata = {}, id = `msg_${(clock += 1000)}`) => ({
  id,
  timestamp: new Date((clock += 1000)).toISOString(),
  sender,
  receiver,
  role: "builder",
  type,
  content,
  metadata,
});

test("one decision closes one review", () => {
  const first = msg("ada", "linus", "review_request", "P1 ready", { taskId: "P1", commit: "aaaaaaa" });
  const second = msg("ada", "linus", "review_request", "P2 ready", { taskId: "P2", commit: "bbbbbbb" });
  const open = (...rest) => life([first, second, ...rest]).pendingReviews.map((r) => r.taskId);
  assert.deepEqual(open(msg("linus", "ada", "review_decision", "P1 accepted", { taskId: "P1", verdict: "accepted" })), ["P2"]);
  assert.deepEqual(open(msg("linus", "ada", "review_decision", "good", { deliveryId: second.id, verdict: "accepted" })), ["P1"]);
  assert.deepEqual(open(msg("linus", "ada", "review_decision", "aaaaaaa is good", { verdict: "accepted" })), ["P2"]);
  assert.deepEqual(open(msg("linus", "ada", "review_decision", "looks good to me", { verdict: "accepted" })), ["P1", "P2"], "it says neither, so it closes neither");
  // With a single open review there is nothing to confuse.
  assert.deepEqual(life([first, msg("linus", "ada", "review_decision", "looks good to me", { verdict: "accepted" })]).pendingReviews, []);
  // A verdict on a commit that was replaced doesn't close the newer one.
  const again = msg("ada", "linus", "review_request", "P1 again", { taskId: "P1", commit: "ccccccc" });
  assert.deepEqual(life([again, msg("linus", "ada", "review_decision", "P1 accepted", { taskId: "P1", sha: "aaaaaaa", verdict: "accepted" })]).pendingReviews.length, 1);
});

test("only the one who was asked answers a question", () => {
  const q = msg("ada", "linus", "question", "Which login do we keep?");
  const open = (...rest) => life([q, ...rest]).openQuestions.length;
  assert.equal(open(msg("grace", "all", "progress_report", "docs are done")), 1, "news for everybody isn't an answer");
  assert.equal(open(msg("grace", "ada", "progress_report", "no idea")), 1);
  assert.equal(open(msg("linus", "ada", "progress_report", "the new one")), 0);
  const asked = msg("ada", "linus", "question", "And the old page?", { chat: "everyone", to: ["linus"] });
  const other = msg("linus", "ada", "progress_report", "about something else", { chat: "everyone", replyTo: q.id });
  assert.deepEqual(life([q, asked, other]).openQuestions.map((x) => x.id), [asked.id], "a reply closes the message it replies to");
});

test("approving and assigning from the page is tracked, and signed by you", async (t) => {
  const project = makeProject(t, { manifest: led(), repo: true });
  const hub = await startHub(t, project);
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  const sha = git(project.root, "rev-parse", "HEAD");
  const page = (body) => hub.call("POST", "/api/message", body, { as: "page" });

  const given = await page({ sender: "linus", receiver: "ada", type: "task_assign", taskId: "P7", content: "Build the page" });
  assert.equal(given.status, 200, given.text);
  assert.equal(given.json.message.sender, "human", "the page can't sign as somebody else");
  const mine = () => buildAttention(ctx).assignments.find((a) => a.taskId === "P7");
  assert.equal(mine()?.agent, "ada");
  deliverAssignment({ ...ctx, agent: "ada", taskId: "P7", sha, tests: { command: "npm test", result: "passed" } });
  hub.bus.syncFromDisk?.();

  const said = await page({ sender: "linus", receiver: "ada", type: "review_decision", taskId: "P7", verdict: "accepted", content: "Good" });
  assert.equal(said.status, 200, said.text);
  assert.equal(said.json.message.sender, "human");
  assert.equal(mine().checks.review, "accepted");
});

test("a rework verdict is filed as rework, and no verdict is a comment", async (t) => {
  const project = makeProject(t, { manifest: led() });
  const { callTool } = tools(project);
  const status = () => loadPersistedTasks({ repoRoot: project.root, storageDir: project.storageDir }).P1?.status;
  const say = (args) => callTool("delegator_send", args);
  await say({ sender: "linus", receiver: "ada", type: "task_assign", taskId: "P1", content: "Build it" });
  await say({ sender: "ada", receiver: "linus", type: "review_request", taskId: "P1", content: "Ready", commit: "abcdef1" });
  assert.equal(status(), "needs_review");
  await say({ sender: "linus", receiver: "ada", type: "review_decision", taskId: "P1", content: "Reading it now" });
  assert.equal(status(), "needs_review", "no verdict changes nothing");
  await say({ sender: "linus", receiver: "ada", type: "review_decision", taskId: "P1", verdict: "rework", content: "The button is missing" });
  assert.equal(status(), "rework");
});

test("you mark your own messages as read, never your delegator's", async (t) => {
  const project = makeProject(t, { manifest: led() });
  const hub = await startHub(t, project);
  project.bus().publish({ sender: "ada", receiver: "linus", content: "please review" });
  project.bus().publish({ sender: "ada", receiver: "human", content: "for you" });
  const unread = async () => (await tools(project).callTool("delegator_inbox", { agent: "linus", peek: true })).count;
  const board = async () => (await hub.call("GET", "/api/board", undefined, { as: "page" })).json;
  assert.equal(await unread(), 1);
  assert.equal((await board()).humanInbox.unreadCount, 1);
  assert.equal((await hub.call("POST", "/api/cursors/read", {}, { as: "page" })).json.agent, "human");
  await hub.call("POST", "/api/cursors/read", { agent: "linus" }, { as: "page" });
  assert.equal(await unread(), 1, "the delegator still has it unread");
  const after = await board();
  assert.equal(after.humanInbox.unreadCount, 0, "the page marked yours read");
  assert.equal(after.agents.linus.inbox.unreadCount, 1, "the delegator still has it unread");
  const inbox = cli(project.root, ["inbox"]);
  assert.equal(inbox.code, 2, `${inbox.out}\n${inbox.err}`);
  assert.match(inbox.err, /Say who you are: --for=<name>/, "an unmarked pipe cannot read the human inbox");
  assert.equal(
    signer(undefined, { manifest: project.manifest(), root: project.root, storageDir: project.storageDir }, "for", { env: {}, cwd: project.root, yours: true }),
    "human",
  );
  assert.equal(await unread(), 1);
  const agent = cli(project.root, ["inbox"], { env: { CLAUDECODE: "1" } });
  assert.equal(agent.code, 2);
  assert.match(agent.err, /--for=<your name>/, "an agent has to say whose when nothing else does");
});

test("a typo in a name is refused, never sent as you or to nobody", async (t) => {
  const project = makeProject(t, { manifest: led() });
  const hub = await startHub(t, project);
  const { callTool } = tools(project);
  const typo = await hub.call("POST", "/api/message", { sender: "adda", content: "done" });
  assert.equal(typo.status, 400);
  assert.match(typo.json.error, /adda.*ada, linus, grace/);
  const lost = await hub.call("POST", "/api/message", { sender: "ada", receiver: "linux", content: "done" });
  assert.equal(lost.status, 400);
  await assert.rejects(callTool("delegator_send", { sender: "adda", content: "done" }), /adda.*ada, linus, grace/);
  await assert.rejects(callTool("delegator_send", { sender: "ada", receiver: "linux", content: "done" }), /linux.*ada, linus, grace/);
  assert.throws(() => hub.orchestrator.injectAgentMessage("adda", "done"), /adda/);
  // The same for the type of a message: what exists, and that it isn't needed.
  const odd = await hub.call("POST", "/api/message", { sender: "ada", receiver: "linus", type: "status", content: "done" });
  assert.equal(odd.status, 400);
  for (const say of [odd.json.error, cli(project.root, ["say", "--from=ada", "--to=linus", "--type=status", "done"]).err]) assert.match(say, /no message type "status"\. Valid types: (?!.*human_input).*progress_report.*question.*leave it out/i);
  assert.deepEqual(project.messages(), [], "nothing was recorded");
});

test("task ids with a dash are recognised, and ordinary words are not", () => {
  const both = (content, metadata = {}) => {
    const a = extractTaskIdFromMessage({ content, metadata });
    assert.equal(extractTaskId(content, metadata), a, content);
    return a;
  };
  assert.equal(both("PLAN-08 — write the plan"), "PLAN-08");
  assert.equal(both("Working on AUTH-12 now"), "AUTH-12");
  assert.equal(both("G1: verify"), "G1");
  assert.equal(both("whatever", { taskId: "plan-08" }), "PLAN-08");
  for (const text of ["Saved as UTF-8 with SHA-256", "GPT-5 said so", "the page is HTTP-404", "all good"]) assert.equal(both(text), null, text);
});

test("the lane check reads file names whole and sees every new file", (t) => {
  const project = makeProject(t, { manifest: led(), repo: true, files: { "README.md": "hi\n", "docs/a.md": "a\n", "pages/x.txt": "x\n" } });
  project.write("README.md", "changed\n");
  project.write("engine/new folder/ñandú.txt", "new\n");
  project.write("engine/new folder/second.txt", "new\n");
  git(project.root, "mv", "pages/x.txt", "pages/y.txt");
  const res = verifyAgentWork({ agentName: "ada", manifest: project.manifest(), cwd: project.root, base: "main" });
  assert.deepEqual([...res.changedFiles].sort(), ["README.md", "engine/new folder/second.txt", "engine/new folder/ñandú.txt", "pages/x.txt", "pages/y.txt"]);
  assert.deepEqual(res.violations.map((v) => v.path).sort(), ["engine/new folder/second.txt", "engine/new folder/ñandú.txt"]);
});

test("updating a task without a status keeps the one it has", (t) => {
  const project = makeProject(t);
  const ctx = { repoRoot: project.root, storageDir: project.storageDir };
  assert.equal(upsertTask({ ...ctx, patch: { id: "P1", title: "new" } }).status, "assigned");
  upsertTask({ ...ctx, patch: { id: "P1", status: "needs_review" } });
  const saved = upsertTask({ ...ctx, patch: { id: "P1", notes: "checkpoint" } });
  assert.equal(saved.status, "needs_review");
  assert.equal(saved.reviewRounds, 1);
});

// ── who it is for, and who has to answer ─────────────────────────────────────

const door = (project, manifest = project.manifest()) => {
  const bus = project.bus();
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest, bus };
  return { ctx, bus, post: (input) => postMessage(ctx, input), route: (body, by) => routeMessage(ctx, body, { by }) };
};
const LED = { leadership: { lead: "linus" } };

test("CM-02: Ask me first needs one explicit IDE or a private chat", (t) => {
  const { post } = door(makeProject(t, { manifest: led(LED) }));
  const ask = (extra) => post({ from: "human", text: "Plan this", askFirst: true, ...extra });
  for (const extra of [{}, { chat: "human" }, { to: "all" }, { text: "@all plan" }, { to: "ada", text: "@linus plan" }]) {
    assert.throws(() => ask(extra), { message: "Ask me first works with one IDE. Name one." });
  }
  for (const extra of [{ chat: "ada" }, { to: "ada" }, { text: "@ada plan" }, { text: "@lead plan" }]) {
    assert.equal(ask(extra).metadata.askFirst, true);
  }
  assert.throws(() => post({ from: "human", text: "Plan", metadata: { askFirst: true } }), /one IDE/);
});

test("CM-02: private approval requests cannot target another IDE or everyone", (t) => {
  const { post } = door(makeProject(t, { manifest: led(LED) }));
  for (const text of ["@grace plan", "@all plan"]) {
    assert.throws(() => post({ from: "human", chat: "ada", text, askFirst: true }),
      { message: "Ask me first works with one IDE. Name one." });
  }
});

test("CM-02: a pending plan blocks delivery and delegation through both message paths", (t) => {
  const { route, post, ctx, bus } = door(makeProject(t, { manifest: led(LED), repo: true }));
  route({ type: "task_assign", to: "ada", taskId: "T9", text: "Plan first", askFirst: true }, "page");
  const review = { type: "review_request", from: "ada", to: "linus", taskId: "T9", commit: "abc1234", text: "Ready for review" };
  const delegate = { type: "task_assign", from: "ada", to: "all", taskId: "T10", text: "Take this task" };
  for (const send of [route, post]) {
    assert.throws(() => send(review), { message: "Ask me first is still waiting for the user's yes." });
    assert.throws(() => send(delegate), { message: "You are waiting for the user's yes on Ask me first, so you cannot assign tasks yet." });
  }
  const work = assignmentStates({ ...ctx, messages: bus.messages });
  assert.equal(work.find(a => a.taskId === "T9").state, "assigned");
  assert.equal(bus.messages.length, 1);
});

test("CM-02: only human posts can carry trusted approval and attachment metadata", (t) => {
  const { post, route } = door(makeProject(t, { manifest: led(LED) }));
  const attachments = [{ kind: "folder", path: "src", fileCount: 2 }];
  const metadata = { askFirst: true, approvedAskFirst: "ask", attachments };
  const input = { from: "ada", text: "Plan", ...metadata, metadata };
  for (const msg of [post(input), route(input).message, route(input, "terminal").message]) {
    for (const key of Object.keys(metadata)) assert.equal(Object.hasOwn(msg.metadata, key), false);
  }
  const msg = post({ from: "human", text: "Plan", chat: "ada", attachments, files: ["src"] });
  assert.deepEqual(msg.metadata.attachments, attachments);
  const approval = post({ from: "human", text: "Yes", metadata: { approvedAskFirst: "ask", attachments } });
  assert.equal(approval.metadata.approvedAskFirst, "ask");
  assert.deepEqual(approval.metadata.attachments, attachments);
});

test("CM-02: page task assignments preserve the gate and prepared attachments", (t) => {
  const { route } = door(makeProject(t, { manifest: led(LED), repo: true }));
  const attachments = [{ kind: "file", path: "package.json", sha: "prepared" }];
  const { message } = route({ type: "task_assign", to: "ada", text: "Plan the change", askFirst: true, attachments }, "page");
  assert.equal(message.metadata.askFirst, true);
  assert.deepEqual(message.metadata.attachments, attachments);
});

test("UE-01: an unaddressed human line in Everyone is readable by every IDE, and the delegator owes the answer", (t) => {
  const project = makeProject(t, { manifest: led(LED) });
  const { post } = door(project);
  const open = post({ from: "human", text: "Please look at the login page." });
  assert.equal(open.receiver, "all", "every IDE can read an unaddressed human line");
  assert.deepEqual(open.metadata.to, ["linus"]);
  assert.equal(open.metadata.toLead, true);
  assert.equal(open.metadata.chat, "everyone");
  assert.equal(chatOf({ metadata: { chat: "human" } }, project.manifest()), "everyone");
  assert.equal(chatOf({ metadata: { chat: "Alex Rivera" } }, { ...project.manifest(), human: { name: "Alex Rivera" } }), "everyone");
  const asked = post({ from: "ada", text: "@human Which login?", type: "question" });
  assert.deepEqual(asked.metadata.to, ["human"]);
  const plain = post({ from: "human", text: "Also check the docs." });
  assert.equal(plain.receiver, "all", "an open question does not steal a plain Everyone line");
  assert.deepEqual(plain.metadata.to, ["linus"]);
  assert.equal(plain.metadata.replyTo, undefined);
  const report = post({ from: "ada", text: "Login is on the start page" });
  const back = post({ from: "human", text: "Thanks, I read it.", replyTo: report.id });
  assert.equal(back.receiver, "ada", "an explicit replyTo on a progress report goes back to the IDE");
  const yes = post({ from: "human", text: "@ada yes", replyTo: asked.id });
  assert.deepEqual(yes.metadata.to, [], "answering ada's question with @ada opens no new duty");
  const askedAgain = post({ from: "ada", text: "@human Which login?", type: "question" });
  const tagged = post({ from: "human", text: "@grace please check too", replyTo: askedAgain.id });
  assert.equal(tagged.receiver, "all", "answering ada while tagging grace is readable by every IDE");
  assert.deepEqual(tagged.metadata.to, ["grace"], "asks grace without re-asking ada");
  const named = post({ from: "human", text: "@ada look at this" });
  assert.deepEqual(named.metadata.to, ["ada"]);
  const ideHuman = post({ from: "ada", chat: "human", text: "Need a decision?", type: "question" });
  assert.deepEqual([ideHuman.receiver, ideHuman.metadata.chat, ideHuman.metadata.to], ["human", "everyone", ["human"]]);
  const people = [
    { name: "ada", show: "Ada" },
    { name: "linus", show: "Linus" },
    { name: "grace", show: "Grace" },
  ];
  assert.deepEqual(whoGets({ text: "Hi", people, lead: "linus" }), { names: ["linus"], all: false, room: true, answers: false });
  assert.deepEqual(whoGets({ text: "Yes", people, lead: "linus", asker: "ada" }), { names: ["linus"], all: false, room: true, answers: false }, "an open question does not take a plain Everyone line");
  assert.deepEqual(whoGets({ text: "Yes", people, lead: "linus", chat: "ada", asker: "ada" }), { names: ["ada"], all: false, answers: true }, "a private chat still answers the asker");
  assert.deepEqual(whoGets({ text: "Hi", people }), { names: ["ada", "linus", "grace"], all: true, answers: false }, "nobody leads: everybody hears it");
});

test("naming an IDE with @ asks that one; without a name your delegator answers", (t) => {
  const project = makeProject(t, { manifest: led(LED) });
  project.manifest().agents.ada.label = "Ada Page";
  const { post } = door(project, { ...led(LED), agents: { ...led().agents, "ada-fast": { role: "builder", branch: "b", owns: ["fast/**"], label: "Ada Fast" } } });
  const to = (text, extra = {}) => post({ from: "human", text, ...extra }).metadata.to;
  assert.deepEqual(to("Can you look at the login page?"), ["linus"]);
  assert.deepEqual(to("@Ada, and @grace's docs too"), ["ada", "grace"]);
  assert.deepEqual(to("@Ada Fast please"), ["ada-fast"], "the longest name wins");
  assert.deepEqual(to("@all what are you doing?"), ["ada", "linus", "grace", "ada-fast"]);
  assert.deepEqual(to("mail ada@example.test, install @types/node, run `@grace`"), ["linus"], "those are not names");
  const typo = post({ from: "human", text: "@adda look" });
  assert.deepEqual(typo.metadata.unknown, ["adda"], "the page can say that nobody has that name");

  const nobody = door(project, led({ shared: { owner: "", paths: [] } }));
  assert.deepEqual(nobody.post({ from: "human", text: "hello" }).metadata.to, ["ada", "linus", "grace"], "nobody leads: everybody hears it");
  assert.deepEqual(nobody.post({ from: "ada", text: "Which one?", type: "question" }).metadata.to, ["human"]);
});

test("a question for the delegator follows whoever leads", (t) => {
  const project = makeProject(t, { manifest: led(LED) });
  const { post, bus } = door(project);
  const q = post({ from: "ada", text: "Which login do we keep?", type: "question" });
  assert.deepEqual([q.receiver, q.metadata.to, q.metadata.toLead], ["linus", ["linus"], true]);
  const owes = (lead) => requestsIn(bus.messages, { lead, members: ["ada", "linus", "grace"] }).map((r) => r.waiting);
  assert.deepEqual(owes("linus"), [["linus"]]);
  assert.deepEqual(owes("grace"), [["grace"]]);
  assert.deepEqual(owes(null), [["human"]]);
  post({ from: "grace", text: "The new one", replyTo: q.id });
  assert.deepEqual(owes("grace"), [[]]);
  assert.deepEqual(owes("linus"), [[]], "answered is answered, whoever leads later");
});

test("everybody asked answers for itself, and your word counts for all", (t) => {
  const project = makeProject(t, { manifest: led(LED) });
  const { ctx, post, route, bus } = door(project);
  const waiting = (id) => requestsIn(bus.messages, { lead: "linus", members: ["ada", "linus", "grace"] }).find((r) => r.msg.id === id).waiting;
  const all = post({ from: "human", text: "@all one line each, please" });
  const back = post({ from: "ada", text: "Building the page", replyTo: all.id });
  assert.deepEqual([back.receiver, back.metadata.to], ["human", []], "a reply goes back, and asks nothing");
  assert.deepEqual(waiting(all.id), ["linus", "grace"]);

  // The old tool, straight to the one who asked: there is only one thing it can answer.
  const old = route({ sender: "grace", receiver: "human", content: "Writing the docs", type: "progress_report" });
  assert.equal(old.message.metadata.replyTo, all.id);
  assert.deepEqual(waiting(all.id), ["linus"]);
  // To everybody it may be anything, so it answers nothing and says how to.
  const news = route({ sender: "linus", receiver: "all", content: "Engine is done", type: "progress_report" });
  assert.equal(news.message.metadata.replyTo, undefined);
  assert.match(stillOwed({ ...ctx, bus }, news.message), new RegExp(`the user \\(${all.id}\\).*delegator_reply`));

  const q = post({ from: "ada", text: "@grace is the guide ready?" });
  assert.deepEqual([q.type, q.metadata.to], ["question", ["grace"]]);
  post({ from: "human", text: "It is, I read it", replyTo: q.id });
  assert.deepEqual(waiting(q.id), [], "you answered it, so nobody else has to");
  const late = post({ from: "ada", text: "And the menu?", type: "question" });
  cancelRequest(ctx, { by: "ada", id: late.id });
  assert.deepEqual(waiting(late.id), []);
  assert.throws(() => cancelRequest(ctx, { by: "grace", id: all.id }), /Only the user/);
});

test("only you and your delegator can ask everybody at once", (t) => {
  const project = makeProject(t, { manifest: led(LED) });
  const { post, route } = door(project);
  assert.deepEqual(post({ from: "ada", text: "@all the page is done" }).metadata.to, []);
  assert.deepEqual(route({ sender: "ada", receiver: "all", type: "question", content: "Which colour?" }).message.metadata.to, ["linus"]);
  assert.deepEqual(post({ from: "linus", text: "@all send me your status" }).metadata.to, ["ada", "grace"]);
  assert.deepEqual(route({ sender: "linus", receiver: "all", content: "Release is tomorrow" }).message.metadata.to, [], "news asks nothing");
});

test("whoever wants somebody else's files asks for them, and is told when nobody was asked", (t) => {
  const project = makeProject(t, { manifest: led(LED) });
  const { route } = door(project);
  const send = (more) => route({ sender: "ada", content: "The login text is in there.", needs: ["docs/x.md"], ...more });
  const asked = ({ message, note }) => [message.type, message.metadata.to, message.metadata.needs, note];
  assert.deepEqual(asked(send({ receiver: "human" })), ["question", ["human"], ["docs/x.md"], undefined], "without a question mark too");
  assert.deepEqual(asked(send({})), ["question", ["linus"], ["docs/x.md"], undefined], "without a name the delegator gets it");
  assert.deepEqual(asked(send({ receiver: "all", type: "progress_report" })), ["progress_report", [], undefined, "Nobody was asked for docs/x.md. Send that as a question of its own."]);
  assert.throws(() => send({ needs: Array.from({ length: 21 }, (_, n) => `docs/${n}.md`) }), /more than 20 files\. Ask for a folder/);
});

test("a private chat is between you and one IDE", (t) => {
  const project = makeProject(t, { manifest: led(LED) });
  const { post } = door(project);
  const mine = post({ from: "human", chat: "ada", text: "Between us: is it hard?" });
  assert.deepEqual([mine.receiver, mine.metadata.chat, mine.metadata.to], ["ada", "ada", ["ada"]]);
  const reply = post({ from: "ada", replyTo: mine.id, text: "Not at all" });
  assert.deepEqual([reply.receiver, reply.metadata.chat, reply.metadata.to], ["human", "ada", []]);
  assert.equal(post({ from: "grace", chat: "ada", text: "Me too" }).metadata.chat, "everyone", "nobody else gets in");
  assert.throws(() => post({ from: "human", chat: "adda", text: "?" }), /no chat with "adda"/);
});

test("nobody signs as you, and what a sender adds to a message can't change what it means", async (t) => {
  const project = makeProject(t, { manifest: led(LED) });
  const { route, bus } = door(project);
  assert.throws(() => route({ sender: "human", content: "ship it" }), /Only the user writes as the user/);
  assert.throws(() => route({ content: "ship it" }), /Valid names: ada, linus, grace/);
  assert.throws(() => route({ sender: "delegator", content: "ship it" }), /program's own name/);
  assert.equal(route({ content: "ship it" }, "terminal").message.sender, "human");
  const sent = route({ sender: "ada", receiver: "grace", type: "progress_report", content: "hi", metadata: { decidedAs: "user", to: ["linus"], chat: "grace", receipts: true, commit: "abcdef1" } }).message;
  assert.deepEqual(sent.metadata, { commit: "abcdef1", chat: "everyone", to: [], requiresHuman: false });
  assert.throws(() => route({ sender: "ada", content: "key sk-abcdefghijklmnopqrstuvwxyz123456" }), /secret/);
  const { callTool } = tools(project);
  await assert.rejects(callTool("delegator_decide", { sender: "human", taskId: "P1", agent: "ada", verdict: "accepted" }), /Only the user/);
  await assert.rejects(callTool("delegator_assign", { sender: "human", receiver: "ada", taskId: "P1", content: "x" }), /Only the user/);
  assert.equal(bus.messages.filter((m) => m.sender === "human").length, 1);

  // The same in a shell an agent runs, where no name used to mean you.
  const agent = { env: { CODEX_THREAD_ID: "x" } };
  for (const args of [["say", "--text=ship it"], ["assign", "--to=ada", "--task=P1", "--text=x"], ["decide", "--task=P1", "--agent=ada", "--verdict=accepted"]]) {
    const run = cli(project.root, args, agent);
    assert.equal(run.code, 2, args[0]);
    assert.match(run.err, /--from=/, args[0]);
  }
  assert.match(cli(project.root, ["consent", "grant", "ada", "--thread=t1"], agent).err, /Only the user can/);
  assert.equal(project.messages().filter((m) => m.sender === "human").length, 1);
});

test("a decision stays valid when you change the team", (t) => {
  const project = makeProject(t, { manifest: led({ leadership: { lead: "linus", backup: "grace" } }), repo: true });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir };
  const team = project.manifest();
  const sha = git(project.root, "rev-parse", "HEAD");
  assignTask({ ...ctx, manifest: team, sender: "human", receiver: "ada", taskId: "T1", content: "work" });
  deliverAssignment({ ...ctx, manifest: team, agent: "ada", taskId: "T1", sha });
  assert.throws(() => decideDelivery({ ...ctx, manifest: team, sender: "grace", taskId: "T1", agent: "ada", verdict: "accepted" }), /Only the lead/, "the backup waits its turn");
  decideDelivery({ ...ctx, manifest: team, sender: "linus", taskId: "T1", agent: "ada", verdict: "accepted" });
  const later = led({ leadership: { lead: "grace" } });
  assert.equal(buildAttention({ ...ctx, manifest: later }).assignments[0].checks.review, "accepted");
});

test("a call the IDE gives up on leaves its messages unread", async (t) => {
  const project = makeProject(t, { manifest: led(LED) });
  const mcp = tools(project);
  const call = (id, name, args) => mcp.handleJsonRpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  const waiting = call(7, "delegator_wait", { agent: "ada", timeoutSec: 60 });
  await mcp.handleJsonRpc({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } });
  assert.equal((await waiting).result.structuredContent.timedOut, true);
  project.bus().publish({ sender: "linus", receiver: "ada", content: "still there?" });
  assert.equal((await mcp.callTool("delegator_inbox", { agent: "ada" })).count, 1);
});

test("outside a project the tools say what to do, and find the project through the IDE", async (t) => {
  const nowhere = mkdtempSync(join(tmpdir(), "delegator-nowhere-"));
  atEnd(t, () => removeDir(nowhere));
  const project = makeProject(t, { manifest: led(LED) });
  const child = spawn(process.execPath, [CLI, "mcp"], { cwd: nowhere, env: { ...childEnv(), CLAUDE_PROJECT_DIR: "" }, stdio: ["pipe", "pipe", "ignore"] });
  atEnd(t, () => stop(child));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const next = async () => JSON.parse((await lines.next()).value);
  const say = { name: "delegator_send", arguments: { sender: "ada", receiver: "linus", content: "hello" } };

  send({ id: 1, method: "initialize", params: { capabilities: { roots: {} } } });
  assert.match((await next()).result.instructions, /no team in this folder/);
  send({ id: 2, method: "tools/call", params: say });
  const refused = (await next()).result;
  assert.equal(refused.isError, true);
  assert.match(refused.structuredContent.error, /--root=/);
  assert.deepEqual(existsSync(join(nowhere, ".delegator")), false);

  send({ method: "notifications/initialized" });
  const asked = await next();
  assert.equal(asked.method, "roots/list");
  send({ id: asked.id, result: { roots: [{ uri: "file:///nothing/here" }, { uri: pathToFileURL(project.root).href }] } });
  send({ id: 3, method: "tools/call", params: say });
  assert.equal((await next()).result.structuredContent.receiver, "linus");
  assert.equal(project.messages().length, 1);
});

test("@supervisor, @delegator and @lead reach the chosen delegator, unless a member owns that name", (t) => {
  const project = makeProject(t, { manifest: led(LED) });
  const { post } = door(project);
  const to = (text, extra = {}) => post({ from: "ada", text, type: "question", ...extra }).metadata.to;
  assert.deepEqual(to("@supervisor which login?"), ["linus"]);
  assert.deepEqual(to("need a decision", { to: "delegator" }), ["linus"]);
  assert.deepEqual(to("need a decision", { to: "lead" }), ["linus"]);
  assert.deepEqual(post({ from: "ada", text: "@human please look", type: "question" }).metadata.to, ["human"]);
  assert.deepEqual(post({ from: "ada", text: "for you", to: "human", type: "question" }).metadata.to, ["human"]);

  const named = {
    ...led(LED),
    agents: { ...led().agents, supervisor: { role: "builder", branch: "main", owns: ["notes/**"], title: "Keeps notes" } },
  };
  const other = door(project, named);
  assert.deepEqual(other.post({ from: "ada", text: "@supervisor the notes?", type: "question" }).metadata.to, ["supervisor"]);

  const vacant = door(project, led({ leadership: { lead: "" }, shared: { owner: "", paths: [] } }));
  assert.deepEqual(vacant.post({ from: "ada", text: "@supervisor which login?", type: "question" }).metadata.to, ["human"]);
});

test("the configured human name is a real mention, and chat:human keeps anti-forgery", (t) => {
  const project = makeProject(t, { manifest: led({ ...LED, human: { name: "Alex Rivera" } }) });
  const { post, route } = door(project, project.manifest());
  assert.deepEqual(post({ from: "ada", text: "@Alex Rivera please look", type: "question" }).metadata.to, ["human"]);
  assert.deepEqual(post({ from: "ada", text: "for you", to: "Alex Rivera", type: "question" }).metadata.to, ["human"]);
  assert.deepEqual(post({ from: "ada", text: "@you please look", type: "question" }).metadata.to, ["human"]);
  const asked = post({ from: "ada", chat: "human", text: "Need a decision?", type: "question" });
  assert.deepEqual([asked.receiver, asked.metadata.chat, asked.metadata.to], ["human", "everyone", ["human"]]);
  const reply = post({ from: "human", chat: "human", replyTo: asked.id, text: "Use the blue one." });
  assert.deepEqual([reply.receiver, reply.metadata.chat, reply.metadata.to], ["ada", "everyone", []]);
  const open = post({ from: "human", chat: "human", text: "What next?" });
  assert.deepEqual([open.receiver, open.metadata.chat, open.metadata.to], ["all", "everyone", ["linus"]]);
  const named = post({ from: "human", chat: "human", text: "@grace look at this" });
  assert.deepEqual(named.metadata.to, ["grace"]);
  assert.equal(post({ from: "grace", chat: "ada", text: "Me too" }).metadata.chat, "everyone", "private IDE chats stay closed");
  assert.throws(() => route({ sender: "human", content: "ship it" }), /Only the user writes as the user/);
  assert.throws(() => route({ sender: "Alex Rivera", content: "ship it" }), /Nobody here is called "Alex Rivera"/);
  assert.throws(() => route({ sender: "you", content: "ship it" }), /Nobody here is called "you"/);
  const moved = post({ from: "delegator", chat: "human", to: "linus", text: "This question moved to Linus." });
  assert.deepEqual([moved.receiver, moved.metadata.chat, moved.metadata.to], ["linus", "everyone", []]);
  const people = [
    { name: "ada", show: "Ada" },
    { name: "human", show: "Alex Rivera", kind: "human", aliases: ["alex rivera", "alexrivera"] },
  ];
  const partial = partName("@Al", people);
  assert.equal(partial.hits.filter((h) => h.name === "human").length, 1, "one human autocomplete row");
  assert.equal(partial.hits.find((h) => h.name === "human").show, "Alex Rivera");
  assert.equal(partName("@Alex Rivera", people), null, "a finished human name closes the popup");
  const cjk = [
    { name: "ada", show: "张三" },
    { name: "human", show: "You", kind: "human", aliases: ["李四"] },
  ];
  assert.deepEqual(mentionsIn("@李四 please", cjk).names, ["human"], "a non-Latin human alias is not treated as taken");
  assert.deepEqual(mentionsIn("@张三 please", cjk).names, ["ada"]);
});

test("@second-lead, @second-leader and @segundo-lider reach the Second Leader", (t) => {
  const project = makeProject(t, { manifest: led({ leadership: { lead: "linus", secondLead: "grace" } }) });
  const { post } = door(project);
  const to = (text, extra = {}) => post({ from: "ada", text, type: "question", ...extra }).metadata.to;
  assert.deepEqual(to("@second-lead which login?"), ["grace"]);
  assert.deepEqual(to("@second-leader which login?"), ["grace"]);
  assert.deepEqual(to("@segundo-lider which login?"), ["grace"]);
  assert.deepEqual(to("need a decision", { to: "second-lead" }), ["grace"]);
  assert.deepEqual(to("@supervisor which login?"), ["linus"], "the main delegator still gets @supervisor");
});

test("an unaddressed builder question on the Second Leader's task goes to the Second Leader", (t) => {
  const manifest = led({
    leadership: { lead: "linus", secondLead: "grace" },
    agents: { ...led().agents, nia: { role: "builder", branch: "main", owns: ["review/**"], title: "Idle builder" } },
  });
  const project = makeProject(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  assignTask({ ...ctx, sender: "linus", receiver: "ada", taskId: "TA", content: "main track page", track: "main" });
  assignTask({ ...ctx, sender: "grace", receiver: "nia", taskId: "TB", content: "second track page", track: "second" });
  const { post } = door(project, project.manifest());
  const mainQ = post({ from: "ada", text: "Which login for the main page?", type: "question", taskId: "TA" });
  const secondQ = post({ from: "nia", text: "Which login for the extra page?", type: "question", taskId: "TB" });
  assert.deepEqual([mainQ.receiver, mainQ.metadata.to, mainQ.metadata.toLead], ["linus", ["linus"], true]);
  assert.deepEqual([secondQ.receiver, secondQ.metadata.to, secondQ.metadata.toSecondLead], ["grace", ["grace"], true]);
  assert.equal(secondQ.metadata.toLead, undefined);
});

test("guidance opens no reply duty and closes no open question", (t) => {
  const project = makeProject(t, { manifest: led(LED) });
  const { post, bus } = door(project);
  const first = post({ from: "ada", text: "@linus which login?", type: "question" });
  const second = post({ from: "grace", text: "@linus which page?", type: "question" });
  const waiting = () => requestsIn(bus.messages, { lead: "linus", members: ["ada", "linus", "grace"] }).filter((r) => r.waiting.length).map((r) => r.msg.id);
  assert.deepEqual(waiting(), [first.id, second.id]);

  const none = post({ from: "linus", text: "Use the new login.", type: "guidance", to: "ada" });
  assert.equal(none.metadata.kind, "guidance");
  assert.deepEqual(none.metadata.to, []);
  assert.equal(none.metadata.replyTo, undefined);
  assert.deepEqual(waiting(), [first.id, second.id]);

  post({ from: "linus", text: "Keep both pages for now.", type: "guidance", to: ["ada", "grace"] });
  assert.deepEqual(waiting(), [first.id, second.id]);
  const s = situation({ repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest(), bus });
  assert.equal(s.duties.filter((d) => d.kind === "answer" && d.messageId === none.id).length, 0);
});

test("the asker takes a question back, and a stranger reads why it stays open", (t) => {
  const project = makeProject(t, { manifest: led(LED) });
  const { post, bus } = door(project);
  const team = { lead: "linus", members: ["ada", "linus", "grace"] };
  const of = (id) => requestsIn(bus.messages, team).find((r) => r.msg.id === id);
  const q = post({ from: "ada", text: "@grace which page comes first?", type: "question" });
  assert.deepEqual(of(q.id).waiting, ["grace"]);

  const back = post({ from: "ada", text: "No answer is needed any more.", to: "all", asks: false, resolves: [q.id] });
  assert.equal(of(q.id).cancelled, true);
  assert.deepEqual(of(q.id).waiting, []);
  assert.equal(of(q.id).answers.ada, undefined, "taking it back is not an answer");
  assert.equal(back.metadata.resolves[0], q.id);

  const open = post({ from: "ada", text: "@linus which login?", type: "question" });
  const before = bus.messages.length;
  assert.throws(() => post({ from: "grace", text: "Never mind.", to: "ada", resolves: [open.id] }), /stays open/);
  assert.throws(() => post({ from: "grace", text: "Never mind.", to: "ada", resolves: [open.id] }), /Ada|the user|Linus/);
  assert.throws(() => post({ from: "ada", text: "x", to: "linus", resolves: ["msg_missing"] }), /no question/);
  assert.equal(bus.messages.length, before, "a refused close writes nothing");
  assert.deepEqual(of(open.id).waiting, ["linus"]);

  const byAsked = post({ from: "ada", text: "@grace is the guide ready?", type: "question" });
  post({ from: "grace", text: "Yes.", to: "ada", resolves: [byAsked.id] });
  assert.deepEqual(of(byAsked.id).waiting, []);
  assert.equal(of(byAsked.id).cancelled, false);

  const byLead = post({ from: "ada", text: "@grace which tests?", type: "question" });
  post({ from: "linus", text: "npm test.", to: "ada", resolves: [byLead.id] });
  assert.deepEqual(of(byLead.id).waiting, []);

  const byUser = post({ from: "ada", text: "@grace which colour?", type: "question" });
  post({ from: "human", text: "Blue.", to: "ada", resolves: [byUser.id] });
  assert.deepEqual(of(byUser.id).waiting, []);

  const closed = post({ from: "ada", text: "@grace one more?", type: "question" });
  post({ from: "grace", text: "Done.", to: "ada", resolves: [closed.id] });
  const n = bus.messages.length;
  const silent = post({ from: "linus", text: "Already closed.", to: "ada", resolves: [closed.id] });
  assert.equal(bus.messages.length, n, "already closed stays silent");
  assert.ok(silent.id);
});

test("resolves closes only the named questions, and a repeat writes nothing new", (t) => {
  const project = makeProject(t, { manifest: led(LED) });
  const { post, route, bus } = door(project);
  const q1 = post({ from: "ada", text: "@linus which login for DS-CH2?", type: "question", taskId: "DS-CH2" });
  const q2 = post({ from: "ada", text: "@linus which tests for DS-CH2?", type: "question", taskId: "DS-CH2" });
  const other = post({ from: "grace", text: "@linus is the guide ready?", type: "question" });
  const waiting = () => requestsIn(bus.messages, { lead: "linus", members: ["ada", "linus", "grace"] }).filter((r) => r.waiting.length).map((r) => r.msg.id);

  const answer = post({ from: "linus", text: "Use the new login and npm test.", to: "ada", resolves: [q1.id, q2.id] });
  assert.deepEqual(answer.metadata.resolves, [q1.id, q2.id]);
  assert.deepEqual(waiting(), [other.id]);

  const before = bus.messages.length;
  const again = post({ from: "linus", text: "Use the new login and npm test.", to: "ada", resolves: [q1.id, q2.id] });
  assert.equal(again.id, answer.id);
  assert.equal(bus.messages.length, before);

  const assigned = route({ sender: "linus", receiver: "ada", type: "task_assign", taskId: "DS-CH2", content: "Build the chapter", resolves: [other.id] });
  assert.deepEqual(assigned.message.metadata.resolves, [other.id]);
  assert.deepEqual(waiting(), []);
});

test("the lead prompt and next step keep closeout open after acceptance", async (t) => {
  const project = makeProject(t, { manifest: led({ leadership: { lead: "linus", backup: "grace" } }), repo: true });
  const { out } = cli(project.root, ["prompts", "linus"]);
  assert.match(out, /stay alert/);
  assert.match(out, /Ask the user before any push/);
  assert.match(out, /designated develop branch only/);
  assert.match(out, /Never push\s+main unless the user names main/);
  assert.match(out, /Nothing waits for you as done/);
  assert.match(out, /Do not wait to be told/);
  assert.match(out, /detailed handoff prompt/);
  assert.match(out, /each IDE that will collaborate/);
  assert.match(out, /--prompt/);

  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  git(project.root, "checkout", "-qb", "feat/ada");
  project.write("pages/done.txt", "done\n");
  git(project.root, "add", "pages/done.txt");
  git(project.root, "commit", "-qm", "ada work");
  const sha = git(project.root, "rev-parse", "HEAD");
  assignTask({ ...ctx, sender: "linus", receiver: "ada", taskId: "T20", content: "work" });
  deliverAssignment({ ...ctx, agent: "ada", taskId: "T20", sha, tests: { command: "npm test", result: "passed" } });
  decideDelivery({ ...ctx, sender: "linus", taskId: "T20", agent: "ada", verdict: "accepted", content: "ok" });
  const next = await tools(project).callTool("delegator_next", { agent: "linus" });
  assert.equal(next.step?.kind, "closeout");
  assert.match(next.step.text, /await integration/);
  assert.doesNotMatch(next.text ?? "", /Nothing waits for you/);
});
