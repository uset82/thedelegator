/**
 * Taking a task, or the shared files, from an IDE that may still be at work.
 * Only the user allows that, on the page or in a terminal of their own, and
 * each yes is good for one takeover, once.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { judgeCommit } from "../lib/commit-rules.mjs";
import { grantConsent } from "../lib/consent.mjs";
import { createContractCommands } from "../lib/contract-cli.mjs";
import { sendTeamLine } from "../lib/hooks/team-line.mjs";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { situation } from "../lib/obligations.mjs";
import { noteTouched } from "../lib/presence.mjs";
import { readReceipts } from "../lib/receipts.mjs";
import { strayFiles, superviseOnce } from "../lib/supervisor.mjs";
import { closeProposal, readProposal, undoTeamChange } from "../lib/team.mjs";
import { createTeamCommands } from "../lib/team-cli.mjs";
import { TEAM, cli, fakeClock, git, makeProject, startHub } from "./team-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const team = (extra = {}) => ({ ...structuredClone(TEAM), shared: { owner: "ada", paths: ["package.json"] }, ...extra });
const WISH = { taskId: "T1", toAgent: "linus", lanes: ["pages/**"] };

/** Ada works on T1 and hasn't committed all of it, unless she is `quiet`. Linus and Grace have nothing to do. */
async function start(t, { manifest = team(), quiet = false } = {}) {
  const project = makeProject(t, { manifest, repo: true, files: { "pages/login.js": "old\n", "package.json": "{}\n" } });
  const where = { repoRoot: project.root, storageDir: project.storageDir };
  const ide = createMcpStdioHandler({ ...where, manifest });
  const call = (tool, args) => ide.callTool(tool, args);
  await call("delegator_assign", { sender: "grace", receiver: "ada", taskId: "T1", content: "Build the login page" });
  if (!quiet) {
    await call("delegator_receipt", { agent: "ada", taskId: "T1", state: "started" });
    await call("delegator_heartbeat", { agent: "ada", state: "editing", taskId: "T1" });
    project.write("pages/login.js", "new\n");
  }
  return { project, where, call, has: async () => (await call("delegator_assignments", {})).assignments.map((a) => [a.taskId, a.agent, a.state]).sort() };
}

/** The page: what it shows you, what you click there, and the same sent by a program. */
async function openPage(t, project) {
  const { call, bus } = await startHub(t, project);
  return {
    // This hub doesn't watch the folder, where the IDEs write.
    view: async () => (bus.syncFromDisk(), (await call("GET", "/api/chat")).json),
    say: (text) => call("POST", "/api/chat", { text }, { as: "page" }),
    click: (proposal, accept) => call("POST", "/api/team", { proposal, accept }, { as: "page" }),
    program: (proposal, accept) => call("POST", "/api/team", { proposal, accept }),
  };
}

const card = ({ title, text, options }) => ({ title, text, options: options.map((o) => o.label) });

/** All that a takeover can change: the team file, messages, tasks, receipts, checkpoints, questions and start permissions. */
function records({ root }) {
  const out = { "agents.manifest.json": readFileSync(join(root, "agents.manifest.json"), "utf8") };
  const walk = (dir) => {
    for (const name of readdirSync(join(root, dir))) {
      const path = `${dir}/${name}`;
      // Who was there, and what it saw, is noted at every call.
      if (path === ".delegator/supervision") continue;
      if (statSync(join(root, path)).isDirectory()) walk(path);
      else out[path] = readFileSync(join(root, path), "utf8");
    }
  };
  walk(".delegator");
  return out;
}

test("an IDE can't say that the user approved it", async (t) => {
  const { project, call, has } = await start(t);
  const before = records(project);
  const claims = [
    ["delegator_reassign", { taskId: "T1", toAgent: "linus", by: "owner", approvedByOwner: true, lanes: ["pages/**"] }],
    ["delegator_reassign", { taskId: "T1", toAgent: "linus", by: "linus", approvedByOwner: true }],
    ["delegator_reassign", { taskId: "T1", toAgent: "linus", by: "human", approvedByOwner: true }],
    ["delegator_reassign", { taskId: "T1", toAgent: "linus", by: "owner" }],
    ["delegator_transfer_lead", { toAgent: "linus", by: "owner", approvedByOwner: true }],
    ["delegator_transfer_lead", { toAgent: "linus", approvedByOwner: true }],
    ["delegator_transfer_lead", { toAgent: "linus", by: "human" }],
  ];
  for (const [tool, args] of claims) {
    const what = `${tool} ${JSON.stringify(args)}`;
    // It says who decides, and what to do instead.
    await assert.rejects(call(tool, args), (err) => /Only the user/.test(err.message) && /your own name/.test(err.message) && /the user is asked/.test(err.message), what);
    assert.deepEqual(records(project), before, what);
  }
  assert.deepEqual(await has(), [["T1", "ada", "working"]]);
  assert.deepEqual(project.manifest(), team());
});

test("a command from an IDE's shell, or from a script, can't approve it either", async (t) => {
  const { project } = await start(t);
  const before = records(project);
  const commands = [
    ["reassign", "--task=T1", "--to=linus", "--lanes=pages/**", "--approve-takeover"],
    ["reassign", "--task=T1", "--to=linus", "--by=owner", "--approve-takeover"],
    ["reassign", "--task=T1", "--to=linus", "--by=human"],
    ["transfer-lead", "--to=linus", "--approve-takeover"],
    ["transfer-lead", "--to=linus", "--by=owner"],
  ];
  const shells = [{ CLAUDECODE: "1" }, { CODEX_SANDBOX: "x" }, {}];
  for (const [command, env] of [...commands.map((c) => [c, shells[0]]), ...shells.slice(1).map((shell) => [commands[0], shell])]) {
    const what = `${Object.keys(env)[0] ?? "a pipe"}: ${command.join(" ")}`;
    const res = cli(project.root, command, { env });
    assert.equal(res.code, 2, `${what}\n${res.out}${res.err}`);
    assert.match(res.err, /Only the user/, what);
    assert.match(res.err, /--by=<your name>/, what);
    assert.deepEqual(records(project), before, what);
  }
});

test("what isn't safe by itself becomes a question to you, and changes nothing", async (t) => {
  const { project, call } = await start(t);
  const { view } = await openPage(t, project);
  const before = records(project);
  const wish = { ...WISH, reason: "token_limit" };
  const asked = await call("delegator_reassign", wish);
  assert.equal(asked.reassigned, false);
  assert.match(asked.note, /the user was asked in the team's chat\. Nothing changed: Ada still has T1\. The answer comes with delegator_next/);

  // The question and its line in the chat are all that is new.
  const after = records(project);
  assert.deepEqual(Object.fromEntries(Object.keys(before).map((path) => [path, after[path]])), before);
  assert.deepEqual(Object.keys(after).filter((path) => !(path in before)).map((path) => path.split("/")[1]).sort(), ["messages", "team"]);

  const { asks, team: screen } = await view();
  assert.deepEqual(asks.map((a) => [a.kind, a.taskId, a.proposal]), [["proposal", "T1", asked.asked]]);
  assert.deepEqual(card(asks[0]), {
    title: "Linus wants to take T1 from Ada",
    text: "Linus gets the files pages/** too. That isn't safe by itself: Ada was still editing. A file in the folder where Ada works wasn't committed: pages/login.js. Ada had reported on T1 less than 5 minutes before. Linus says about Ada: it ran out of tokens.",
    options: ["Allow it once", "No, Ada keeps it"],
  });
  assert.deepEqual(screen.proposals.map(({ id, title, text, yes, no }) => ({ id, title, text, options: [yes, no] })), [{ id: asked.asked, ...card(asks[0]) }], "the Team screen says the same");
  const seen = cli(project.root, ["team"]).out;
  for (const words of [asks[0].title, asks[0].text, `delegator team accept ${asked.asked}`]) assert.ok(seen.includes(words), `the terminal too: ${words}`);

  // Asked again it is the same question. Asked for something else, that takes its place.
  const again = await call("delegator_reassign", wish);
  assert.equal(again.asked, asked.asked);
  assert.match(again.note, /was asked that already/);
  assert.deepEqual(records(project), after);
  const other = await call("delegator_reassign", { ...wish, lanes: [] });
  assert.deepEqual((await view()).asks.map((a) => a.proposal), [other.asked]);
});

test("your click on the page allows it: this takeover, once", async (t) => {
  const { project, where, call, has } = await start(t);
  const { view, click, program } = await openPage(t, project);
  const { asked } = await call("delegator_reassign", WISH);
  const before = records(project);
  assert.equal((await program(asked, true)).status, 403, "what a program sends isn't your click");
  assert.deepEqual(records(project), before);

  const yes = await click(asked, true);
  assert.deepEqual([yes.status, yes.json.changed], [200, ["Linus has T1 now, with pages/**."]]);
  assert.deepEqual(await has(), [["T1", "ada", "transferred"], ["T1", "linus", "assigned"]]);
  const { ada, linus } = project.manifest().agents;
  assert.deepEqual([ada.owns, linus.owns], [["lanes/ada/**"], ["engine/**", "pages/**"]]);
  const [{ by, data }] = readReceipts(where).filter((r) => r.kind === "transferred");
  assert.deepEqual([by, data.approvedBy, data.proposal], ["linus", "human", asked], "it is written down who allowed it");
  assert.deepEqual((await view()).asks, []);

  // Both hear of it, and the new one also what it finds there.
  assert.deepEqual((await call("delegator_next", { agent: "ada" })).news.map((n) => n.text), ["The user gave T1 to Linus, with pages/**. Ada doesn't work on it any more."]);
  const next = await call("delegator_next", { agent: "linus" });
  assert.equal(next.step.kind, "start");
  assert.match(next.message.text, /Not committed yet, in .*: pages\/login\.js\. Look at that before you start\./);

  // The same yes a second time does nothing, and neither does a no after it.
  const after = records(project);
  for (const answer of [true, false]) {
    const twice = await click(asked, answer);
    assert.deepEqual([twice.status, twice.json.error], [400, "That proposal is no longer open."]);
  }
  assert.deepEqual(records(project), after);

  // It was for that one takeover. The next one is a new question.
  await call("delegator_receipt", { agent: "linus", taskId: "T1", state: "started", inspectedSha: git(project.root, "rev-parse", "HEAD") });
  for (const toAgent of ["grace", "ada"]) {
    const other = await call("delegator_reassign", { taskId: "T1", toAgent });
    assert.equal(other.reassigned, false, toAgent);
    assert.notEqual(other.asked, asked);
  }
  assert.deepEqual(await has(), [["T1", "ada", "transferred"], ["T1", "linus", "working"]]);
});

test("your no changes nothing, and it holds", async (t) => {
  const clock = fakeClock(t);
  const { project, call, has } = await start(t);
  const { view, say, click } = await openPage(t, project);
  const no = await click((await call("delegator_reassign", WISH)).asked, false);
  assert.deepEqual([no.status, no.json.changed], [200, ["Ada keeps T1."]]);
  assert.deepEqual(await has(), [["T1", "ada", "working"]]);
  assert.deepEqual(project.manifest(), team());
  assert.deepEqual((await call("delegator_next", { agent: "linus" })).news.map((n) => n.text), ["The user said no: Ada keeps T1."]);

  // Not with fewer files either, and not in somebody else's name.
  for (const wish of [WISH, { ...WISH, lanes: [] }, { ...WISH, by: "grace" }]) await assert.rejects(call("delegator_reassign", wish), /The user said no to that: Ada keeps T1\. Don't do it another way\./);
  assert.deepEqual((await view()).asks, []);

  // Not when Ada has gone quiet either, which would be safe by itself.
  git(project.root, "commit", "-qam", "half of the login page");
  clock.minutes(20);
  assert.equal((await call("delegator_recover_inspect", { taskId: "T1" })).reconciliation.ok, true);
  await assert.rejects(call("delegator_reassign", WISH), /The user said no to that/);

  const works = () => call("delegator_heartbeat", { agent: "ada", state: "editing", taskId: "T1" });
  await works();
  await say("@linus ask me again, please");
  const second = await call("delegator_reassign", WISH);
  assert.ok(second.asked, "you wrote to it since");
  clock.minutes(1);
  await click(second.asked, false);
  await assert.rejects(call("delegator_reassign", WISH), /The user said no/);
  clock.minutes(61);
  await works();
  const third = await call("delegator_reassign", WISH);
  assert.ok(third.asked, "an hour later things may be different");

  // What Ada gives up itself is free.
  await click(third.asked, false);
  await call("delegator_checkpoint", { agent: "ada", taskId: "T1", yielded: true, summary: "I can't go on" });
  assert.equal((await call("delegator_reassign", WISH)).reassigned, true);
});

test("your no holds for the shared files too, until the one who has them gives them away", async (t) => {
  const clock = fakeClock(t);
  const { project, call } = await start(t, { quiet: true });
  const { click } = await openPage(t, project);
  await call("delegator_heartbeat", { agent: "ada", state: "editing" });
  const wish = { toAgent: "linus" };
  await click((await call("delegator_transfer_lead", wish)).asked, false);
  clock.minutes(20);
  await assert.rejects(call("delegator_transfer_lead", wish), /The user said no to that: Ada keeps the shared files\./);
  assert.equal(project.manifest().shared.owner, "ada");
  assert.equal((await call("delegator_transfer_lead", { ...wish, by: "ada" })).transferred, true);
});

test("of two answers at the same moment only the first counts", async (t) => {
  const { where, call } = await start(t);
  const { asked } = await call("delegator_reassign", WISH);
  const p = readProposal(where, asked); // both read it while it was open
  closeProposal(where, p, { state: "declined", via: "page" });
  assert.throws(() => closeProposal(where, p, { state: "accepted", via: "terminal" }), /no longer open/);
  assert.equal(readProposal(where, asked).state, "declined");
});

test("a line typed in an IDE's chat can say no, but not yes", async (t) => {
  const { project, where, call, has } = await start(t);
  const typed = (line) => sendTeamLine({ ...where, manifest: project.manifest(), bus: project.bus() }, line, { me: "linus", via: "chat" }).refuse;
  const { asked } = await call("delegator_reassign", WISH);
  const before = records(project);
  assert.match(typed(`accept ${asked}`), new RegExp(`on the page, or in a terminal of your own: delegator team accept ${asked}`));
  for (const env of [{ CLAUDECODE: "1" }, {}]) assert.equal(cli(project.root, ["team", "accept", asked], { env }).code, 2);
  assert.deepEqual(records(project), before);
  assert.match(typed(`decline ${asked}`), /Declined\. Ada keeps T1\./);
  assert.deepEqual(await has(), [["T1", "ada", "working"]]);
});

test("in a terminal of your own you can do it yourself, and allow what isn't safe", async (t) => {
  const { project, where, call, has } = await start(t);
  const said = [];
  t.mock.method(console, "log", (line) => said.push(line));
  t.mock.method(console, "error", (line) => said.push(line));
  t.mock.method(process, "exit", (code) => {
    throw new Error(`exit ${code}`);
  });
  const own = { loadManifest: () => ({ root: project.root, manifest: project.manifest() }), yours: () => true };
  const { reassign, "transfer-lead": transferLead } = createContractCommands(own);
  const { team: teamCommand } = createTeamCommands(own);

  const before = records(project);
  await assert.rejects(reassign(["--task=T1", "--to=linus"]), /exit 2/);
  assert.match(said.at(-1), /^That isn't safe by itself: Ada was still editing\..*Nothing changed\. To do it anyway, run it again with --approve-takeover\.$/);
  assert.deepEqual(records(project), before);
  await reassign(["--task=T1", "--to=linus", "--approve-takeover"]);
  assert.deepEqual(await has(), [["T1", "ada", "transferred"], ["T1", "linus", "assigned"]]);
  const [{ by, data }] = readReceipts(where).filter((r) => r.kind === "transferred");
  assert.deepEqual([by, data.approvedBy], ["human", "human"]);

  await assert.rejects(transferLead(["--to=linus"]), /exit 2/);
  await transferLead(["--to=linus", "--approve-takeover"]);
  assert.equal(project.manifest().shared.owner, "linus");

  // And the questions of the others can be answered there.
  await call("delegator_heartbeat", { agent: "linus", state: "editing" });
  const { asked } = await call("delegator_transfer_lead", { toAgent: "grace" });
  await teamCommand(["accept", asked]);
  assert.match(said.at(-1), /Grace edits the shared files\./);
  assert.equal(project.manifest().shared.owner, "grace");
});

test("a command from an IDE's shell asks you too, and says so", async (t) => {
  const { project } = await start(t);
  const { view } = await openPage(t, project);
  const res = cli(project.root, ["reassign", "--task=T1", "--to=linus", "--by=linus"], { env: { CLAUDECODE: "1" } });
  assert.equal(res.code, 3, res.err);
  assert.match(res.out, /^Asked the user \(p\w+\)\. Ada was still editing\./);
  assert.match(res.out, /Nothing changed: Ada still has T1\./);
  assert.deepEqual((await view()).asks.map((a) => a.title), ["Linus wants to take T1 from Ada"]);
});

test("cancelling somebody's task from an IDE's shell is no way around you", async (t) => {
  const { project, call, has } = await start(t);
  const [{ assignmentId }] = (await call("delegator_assignments", {})).assignments;
  const before = records(project);
  const res = cli(project.root, ["receipts", "cancel", assignmentId], { env: { CLAUDECODE: "1" } });
  assert.equal(res.code, 2);
  assert.match(res.err, /Only the user can cancel a task: on the page, or in a terminal of their own\./);
  assert.deepEqual(records(project), before);
  assert.deepEqual(await has(), [["T1", "ada", "working"]]);
});

test("naming somebody else as the one who has it is no way around you", async (t) => {
  const { project, call } = await start(t);
  // As if it had been Linus's task, and Linus had given it up.
  await call("delegator_checkpoint", { agent: "linus", taskId: "T1", yielded: true, summary: "I give it up" });
  const before = records(project);
  await assert.rejects(call("delegator_reassign", { taskId: "T1", fromAgent: "linus", toAgent: "grace", by: "linus" }), /T1 is with Ada, not with Linus/);
  await assert.rejects(call("delegator_transfer_lead", { fromAgent: "grace", toAgent: "linus", by: "grace" }), /The shared files are with Ada, not with Grace/);
  assert.deepEqual(records(project), before);
  assert.equal((await call("delegator_reassign", { taskId: "T1", toAgent: "linus" })).reassigned, false);
});

test("what the other one gave up changes hands at once, and an older question about it is gone", async (t) => {
  const { project, call, has } = await start(t);
  const { view, click } = await openPage(t, project);
  const { asked } = await call("delegator_reassign", WISH);
  git(project.root, "commit", "-qam", "half of the login page");
  await call("delegator_checkpoint", { agent: "ada", taskId: "T1", yielded: true, summary: "The form is there, the checks are missing." });
  const done = await call("delegator_reassign", WISH);
  assert.deepEqual([done.reassigned, done.reconciliationMode, done.movedLanes], [true, "voluntary_yield", ["pages/**"]]);

  const after = await has();
  assert.deepEqual(after, [["T1", "ada", "transferred"], ["T1", "linus", "assigned"]]);
  const { asks, team: screen } = await view();
  assert.deepEqual([asks, screen.proposals], [[], []]);
  assert.doesNotMatch(cli(project.root, ["team"]).out, /wants to take T1/);
  const late = await click(asked, true);
  assert.deepEqual([late.status, late.json.error], [400, "T1 moved on since Linus asked, so there is nothing to decide any more. Nothing changed."]);
  assert.deepEqual(await has(), after);
});

test("the shared files are yours to give, and you can undo it", async (t) => {
  const { project, where, call } = await start(t, { manifest: team({ shared: { owner: "", paths: ["package.json"] } }) });
  const { view, click } = await openPage(t, project);
  const none = await call("delegator_transfer_lead", { toAgent: "linus", reason: "I need another package" });
  assert.match(none.note, /Nothing changed: nobody has them\./);
  assert.deepEqual(card((await view()).asks[0]), {
    title: "Linus wants the shared files",
    text: "Linus would lead the team too, because no delegator was chosen. Nobody had them, so only you decide who gets them. Linus says: “I need another package”.",
    options: ["Allow it once", "No"],
  });
  await click(none.asked, true);
  assert.equal(project.manifest().shared.owner, "linus");
  assert.match((await call("delegator_next", { agent: "linus" })).news.at(-1).text, /The user said yes: Linus has the shared files now\./);

  // Now Linus has them and is at work.
  await call("delegator_heartbeat", { agent: "linus", state: "testing" });
  const some = await call("delegator_transfer_lead", { toAgent: "grace" });
  assert.equal(some.transferred, false);
  const [ask] = (await view()).asks;
  assert.deepEqual([ask.title, ask.options[1].label], ["Grace wants to take the shared files from Linus", "No, Linus keeps them"]);
  assert.match(ask.text, /That isn't safe by itself: Linus was still testing\./);
  await click(some.asked, true);
  assert.equal(project.manifest().shared.owner, "grace");
  undoTeamChange(where);
  assert.equal(project.manifest().shared.owner, "linus");
});

test("after your yes the old one leaves its unfinished work alone, and the new one goes on with it", async (t) => {
  const { project, where, call } = await start(t, { manifest: team({ supervision: { mode: "block" } }) });
  const { click } = await openPage(t, project);
  noteTouched(where, { agent: "ada", files: [{ path: "pages/login.js", before: "something else" }] });
  await click((await call("delegator_reassign", WISH)).asked, true);
  const manifest = project.manifest();
  superviseOnce({ ...where, manifest, bus: project.bus(), check: ["ada"] });
  assert.equal((await call("delegator_next", { agent: "ada" })).step, null, "nobody tells it to take that back");
  assert.deepEqual(judgeCommit({ ...where, manifest, agent: "linus", command: 'git commit -m "x" -- pages/login.js' }).problems, []);

  // The same in folders of their own, where git shows what is on its branch.
  const apart = team({ worktreeRoot: "trees" });
  for (const name of Object.keys(apart.agents)) Object.assign(apart.agents[name], { worktree: name, branch: `dev/${name}` });
  const two = await start(t, { manifest: apart, quiet: true });
  const folder = join(two.project.root, "trees", "ada");
  git(two.project.root, "worktree", "add", "-q", "-b", "dev/ada", folder);
  two.project.write("trees/ada/pages/login.js", "half of it\n");
  const page = await openPage(t, two.project);
  await page.click((await two.call("delegator_reassign", WISH)).asked, true);
  assert.deepEqual(two.project.manifest().agents.linus.owns, ["engine/**", "pages/**"]);
  assert.deepEqual(strayFiles(situation({ ...two.where, manifest: two.project.manifest(), bus: two.project.bus() }), "ada"), []);
});

test("a hand-over that can't be done is refused before anything changes", async (t) => {
  const { project, where, call } = await start(t, { quiet: true });
  grantConsent({ ...where, agent: "ada", connector: "codex-app-server", threadId: "one" });
  const before = records(project);
  await assert.rejects(call("delegator_reassign", { ...WISH, lanes: ["docs/**"] }), /not currently owned by 'ada'/);
  await assert.rejects(call("delegator_reassign", { ...WISH, summary: `The key is ${"sk-ant-api03-"}${"abcdefghij".repeat(3)}` }), /contains a secret/);
  assert.deepEqual(records(project), before, "and Ada may still be started from here");
});

test("what was signed as the owner long ago still counts, and nobody can sign that way now", async (t) => {
  // Older team files have the name of the person in them, and older decisions were signed with it.
  const { project, call, has } = await start(t, { manifest: team({ leadership: { lead: "grace", owner: "Sam Example" } }), quiet: true });
  for (const [taskId, signed] of [["T2", "owner"], ["T3", "sam"]]) {
    await call("delegator_assign", { sender: "grace", receiver: "ada", taskId, content: "Build it" });
    await call("delegator_receipt", { agent: "ada", taskId, state: "started" });
    const sha = git(project.root, "rev-parse", "HEAD");
    const { deliveryId, assignmentId } = await call("delegator_deliver", { agent: "ada", taskId, sha, branch: "main", testCommand: "npm test", testResult: "passed", content: "Done" });
    for (const sender of ["owner", "sam", "human", "user"]) await assert.rejects(call("delegator_decide", { sender, taskId, agent: "ada", verdict: "accepted" }), sender);
    assert.deepEqual((await has()).find(([id]) => id === taskId), [taskId, "ada", "delivered"]);
    project.bus().publish({ sender: signed, receiver: "ada", type: "review_decision", content: "Good.", metadata: { taskId, assignmentId, deliveryId, verdict: "accepted" } });
  }
  // Accepted, and on the main branch already.
  assert.deepEqual(await has(), [["T1", "ada", "assigned"], ["T2", "ada", "integrated"], ["T3", "ada", "integrated"]]);
});

test("nobody's name is built into the program", () => {
  const { author } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const names = author.replace(/[<(].*/, "").trim().toLowerCase().split(/\s+/);
  assert.ok(names[0]);
  // What git leaves out, like a report of your own, is no part of the program.
  const files = git(ROOT, "ls-files", "-co", "--exclude-standard", "bin", "lib").split(/\r?\n/).filter((f) => f.endsWith(".mjs") && existsSync(join(ROOT, f)));
  assert.ok(files.includes("lib/takeover.mjs"));
  for (const file of files) {
    const words = new Set(readFileSync(join(ROOT, file), "utf8").toLowerCase().split(/[^\p{L}]+/u));
    assert.deepEqual(names.filter((name) => words.has(name)), [], file);
  }
});
