/**
 * Each IDE signs as itself. The name in a call was only a word: an IDE that
 * signed as the one who has a task, or the shared files, had them at once.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { postMessage } from "../lib/chat.mjs";
import { createContractCommands } from "../lib/contract-cli.mjs";
import { createLateHandler } from "../lib/mcp-late.mjs";
import { TOOLS, createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { recordReceipt, reserveStart } from "../lib/receipts.mjs";
import { answerProposal, proposalWords } from "../lib/takeover.mjs";
import { signer } from "../lib/shell.mjs";
import { changeTeam, listProposals } from "../lib/team.mjs";
import { childEnv } from "./helpers.mjs";
import { CLIENTS, Window } from "./ide-helpers.mjs";
import { CLI, TEAM, fakeClock, git, makeProject, readyPlans, records } from "./team-helpers.mjs";

const IDE = { ada: "claude_code", linus: "codex", grace: "cursor" };
/** What each of them leaves in the shells that it opens. */
const SHELL = { ada: { CLAUDECODE: "1" }, linus: { CODEX_SANDBOX_NETWORK_DISABLED: "1" }, grace: { CURSOR_AGENT: "1" } };

/** Ada works in Claude Code, Linus in Codex, Grace in Cursor. `more` changes one of them. */
function team(more = {}) {
  const manifest = { ...structuredClone(TEAM), shared: { owner: "ada", paths: ["package.json"] } };
  for (const [name, cfg] of Object.entries(manifest.agents)) Object.assign(cfg, { ide: IDE[name] }, more[name]);
  return manifest;
}

/** A connection to the team's tools. An IDE says who it is once, when it connects, or since MCP 2026-07-28 with every call. */
function connect(where, { client = null, meta = null, ...options } = {}) {
  const { handleJsonRpc } = options.handler ?? createMcpStdioHandler({ ...where, ...options });
  let id = 0;
  const ask = (method, params) => handleJsonRpc({ jsonrpc: "2.0", id: ++id, method, params });
  const ready = client && ask("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: client, version: "1.0.0" } });
  return async (name, args) => {
    await ready;
    const { result, error } = await ask("tools/call", { name, arguments: args, ...(meta ? { _meta: { "io.modelcontextprotocol/clientInfo": { name: meta, version: "1.0.0" } } } : {}) });
    if (error || result.isError) throw new Error(error?.message ?? result.structuredContent.error);
    return result.structuredContent;
  };
}

/** Ada has the shared files and is at work on T1. Everything of hers is committed. `real`: each of them starts the real program. */
async function start(t, manifest = team(), { real = false } = {}) {
  const project = makeProject(t, { manifest, repo: true, files: { "pages/login.js": "old\n", "package.json": "{}\n" } });
  readyPlans(project, manifest);
  const where = { repoRoot: project.root, storageDir: project.storageDir, manifest };
  const windows = {};
  const as = (name) => (real ? (...call) => (windows[name] ??= new Window(t, { ide: IDE[name], name, root: project.root })).tool(...call) : connect(where, { client: CLIENTS[IDE[name]] }));
  await as("grace")("delegator_assign", { sender: "grace", receiver: "ada", taskId: "T1", content: "Build the login page" });
  await as("ada")("delegator_receipt", { agent: "ada", taskId: "T1", state: "started" });
  await as("ada")("delegator_heartbeat", { agent: "ada", state: "editing", taskId: "T1" });
  const all = () => records(project, { all: true });
  /** Who has T1, and who the shared files. */
  const held = async () => [(await as("ada")("delegator_assignments", { agent: undefined })).assignments.find((a) => a.taskId === "T1" && a.state !== "transferred").agent, project.manifest().shared.owner];
  const questions = () => listProposals(where).filter((p) => p.state === "open");
  return { project, where, as, all, held, questions };
}

const bare = (text) => text.replace(/\x1b\[\d+m/g, "");
/** Commands in somebody's shell, all at the same time. */
const commands = (root, lines, env) =>
  Promise.all(lines.map((args) => new Promise((done) => {
    const child = execFile(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", env: { ...childEnv(), NO_COLOR: "1", ...env }, timeout: 30_000, windowsHide: true }, (err, out, wrong) => done({ args, code: err?.code ?? 0, out: bare(out), err: bare(wrong) }));
    child.stdin.end();
  })));

const YIELD = { agent: "ada", taskId: "T1", yielded: true, summary: "I give it up" };
const NOT_ADA = /^(?:Error: )?You are Codex \(linus\), so you can't sign as Claude Code \(ada\)\. Nothing changed\. Use your own name: linus\. If ada does work in Codex, the user can say so: delegator team add ada --ide=codex$/;

/** Every tool that signs, with arguments that were good enough for anybody. */
const SIGNED = (messageId) => ({
  delegator_transfer_lead: { by: "ada", toAgent: "linus" },
  delegator_checkpoint: YIELD,
  delegator_reassign: { by: "ada", taskId: "T1", toAgent: "linus" },
  delegator_next: { agent: "ada" },
  delegator_reply: { agent: "ada", messageId, text: "Yes" },
  delegator_inbox: { agent: "ada" },
  delegator_wait: { agent: "ada", timeoutSec: 1 },
  delegator_heartbeat: { agent: "ada", state: "idle" },
  delegator_receipt: { agent: "ada", taskId: "T1", state: "blocked", note: "I can't go on" },
  delegator_deliver: { agent: "ada", taskId: "T1", sha: "HEAD", testCommand: "npm test", testResult: "passed", untested: "nothing" },
  delegator_record_usage: { agent: "ada", sampleId: "one", scope: "call", kind: "delta", inputTokens: 1, outputTokens: 1 },
  delegator_send: { sender: "ada", receiver: "grace", content: "Take docs/plan.md back." },
  delegator_assign: { sender: "ada", receiver: "grace", taskId: "T2", content: "Write the help page" },
  delegator_decide: { sender: "ada", taskId: "T1", agent: "ada", verdict: "accepted" },
  delegator_watch: { sender: "ada", agent: "grace" },
  delegator_correct: { sender: "ada", agent: "grace", text: "Stop", hold: true },
  delegator_withdraw: { sender: "ada", agent: "ada", taskId: "T1" },
  delegator_release: { sender: "ada", agent: "grace" },
  delegator_allow: { sender: "ada", agent: "linus", files: ["pages/**"] },
  delegator_plan: { sender: "ada", for: "main", title: "The work", phases: ["Start", "Finish"] },
  delegator_phase: { agent: "ada", phase: "p1" },
  delegator_stage_lane: { agent: "ada" },
  delegator_integrate: { sender: "ada", action: "status" },
  delegator_request_assignment: { agent: "ada", proposedTaskId: "T2" },
  delegator_resolve_request: { sender: "ada", requestIds: ["req_1"], action: "decline", reason: "nope" },
  delegator_preview: { agent: "ada", taskId: "T1" },
  delegator_rea: { agent: "ada", action: "status" },
  delegator_bootstrap: { sender: "ada", projectName: "Demo", idea: "Test app", members: { ada: { folders: ["pages"] } } },
  delegator_swarm: { sender: "ada", action: "inspect" },
  delegator_skywake_look: { agent: "ada" },
  delegator_skywake_act: { agent: "ada", why: "fill in the test form", steps: [{ do: "click", on: 1 }] },
});
/** These sign nothing. A name in them says who the question is about. */
const ABOUT = ["delegator_whoami", "delegator_board", "delegator_assignments", "delegator_check_lane", "delegator_diff", "delegator_usage", "delegator_recover_inspect", "delegator_task_update", "delegator_plans"];

test("no tool takes the name of another IDE, and nothing is noted for that one", async (t) => {
  const { project, where, as, all, held } = await start(t);
  const question = postMessage({ ...where, bus: project.bus() }, { from: "human", text: "@ada does the old page stay?" });
  const signed = SIGNED(question.id);
  assert.deepEqual([...Object.keys(signed), ...ABOUT].sort(), TOOLS.map((tool) => tool.name).sort(), "a new tool belongs in one of the two lists");

  const linus = as("linus");
  const before = all();
  for (const [tool, args] of Object.entries(signed)) {
    await assert.rejects(linus(tool, args), NOT_ADA, tool);
    assert.deepEqual(all(), before, tool);
  }
  // Another way to write it is the same name.
  for (const agent of ["ADA", " Ada ", "@ada", "Claude Code (ada)"]) await assert.rejects(linus("delegator_checkpoint", { ...YIELD, agent }), NOT_ADA, agent);
  assert.deepEqual(all(), before);
  assert.deepEqual(await held(), ["ada", "ada"]);
});

test("no command in an IDE's shell does either", async (t) => {
  const { project, where, all, held } = await start(t);
  const question = postMessage({ ...where, bus: project.bus() }, { from: "human", text: "@ada does the old page stay?" });
  const before = all();
  const lines = [
    ["transfer-lead", "--to=linus", "--by=ada"],
    ["checkpoint", "--agent=ada", "--task=T1", "--yield"],
    ["checkpoint", "--from=ada", "--task=T1", "--yield"],
    ["reassign", "--task=T1", "--to=linus", "--by=ada"],
    ["next", "--agent=ada"],
    ["next", "ada"],
    ["reply", question.id, "--agent=ada", "--text=Yes"],
    ["inbox", "--for=ada"],
    ["wait", "--for=ada", "--timeout=1"],
    ["say", "--from=ada", "--to=grace", "--text=Take it back."],
    ["assign", "--from=ada", "--to=grace", "--task=T2", "--text=Write the help page"],
    ["receipt", "--agent=ada", "--task=T1", "--state=blocked"],
    ["deliver", "--agent=ada", "--task=T1", "--sha=HEAD"],
    ["decide", "--from=ada", "--task=T1", "--agent=ada", "--verdict=accepted"],
    ["watch", "grace", "--from=ada"],
    ["correct", "grace", "--from=ada", "--text=Stop"],
    ["withdraw", "ada", "--from=ada", "--task=T1"],
    ["allow", "linus", "pages/**", "--from=ada"],
    ["skywake", "look", "--from=ada"],
  ];
  for (const { args, code, out, err } of await commands(project.root, lines, SHELL.linus)) {
    assert.equal(code, 2, `${args.join(" ")}\n${out}${err}`);
    assert.match(err.trim(), NOT_ADA, args.join(" "));
  }
  assert.deepEqual(all(), before);
  assert.deepEqual(await held(), ["ada", "ada"]);
});

test("looking at another one is fine, and leaves no trace in its name", async (t) => {
  const { project, where, as, all } = await start(t);
  const { id } = postMessage({ ...where, bus: project.bus() }, { from: "human", text: "@ada does the old page stay?" });
  const linus = as("linus");
  const before = all();
  const about = await linus("delegator_whoami", { agent: "ada" });
  assert.deepEqual([about.agent, about.config.owns, about.next, about.you], ["ada", ["pages/**"], undefined, undefined]);
  assert.equal(about.note, "This is about Claude Code (ada). You are Codex (linus): use the name linus.");
  const box = await linus("delegator_inbox", { agent: "ada", peek: true });
  assert.ok(box.messages.some((m) => m.id === id));
  assert.equal(box.receipts, 0, "it isn't Ada who read them");
  assert.equal((await linus("delegator_inbox", { agent: "ada", messageId: id })).messages[0].id, id);
  assert.equal((await linus("delegator_wait", { agent: "ada", peek: true, timeoutSec: 1 })).timedOut, false);
  for (const { args, code, err } of await commands(project.root, [["inbox", "--for=ada", "--peek"], ["inbox", "--for=ada", `--id=${id}`], ["wait", "--for=ada", "--peek"]], SHELL.linus)) assert.equal(code, 0, `${args.join(" ")}\n${err}`);
  assert.deepEqual(all(), before);
});

test("an IDE that gives up its own task and files does so without a question", async (t) => {
  const { as, held, questions } = await start(t);
  const [ada, linus] = [as("ada"), as("linus")];
  const gone = await ada("delegator_checkpoint", YIELD);
  assert.deepEqual([gone.yielded, gone.sure, gone.note], [true, true, undefined]);
  // Linus doesn't say his name in the first one, and it is his all the same.
  const taken = await linus("delegator_reassign", { taskId: "T1", toAgent: "grace" });
  assert.deepEqual([taken.reassigned, taken.reconciliationMode, taken.toAgent], [true, "voluntary_yield", "grace"]);
  assert.equal((await ada("delegator_transfer_lead", { toAgent: "linus" })).transferred, true);
  assert.equal((await linus("delegator_transfer_lead", { toAgent: "grace", by: "linus" })).transferred, true);
  assert.deepEqual([await held(), questions()], [["grace", "grace"], []]);
});

test("an IDE that goes on with what it gave up has it again", async (t) => {
  const clock = fakeClock(t);
  const { as, held } = await start(t);
  const [ada, linus] = [as("ada"), as("linus")];
  clock.minutes(1);
  await ada("delegator_checkpoint", YIELD);
  clock.minutes(6);
  await ada("delegator_receipt", { agent: "ada", taskId: "T1", state: "started" });
  const { reassigned, why } = await linus("delegator_reassign", { taskId: "T1", toAgent: "linus" });
  assert.deepEqual([reassigned, why], [false, ["Claude Code (ada) had reported on T1 less than 5 minutes before."]]);
  assert.deepEqual(await held(), ["ada", "ada"]);
});

test("the same with commands in its own shell, or by you in your terminal", async (t) => {
  // A test before this one may have moved the clock of this process, and commands have their own.
  const { project, held, questions } = await start(t, team(), { real: true });
  const commit = () => git(project.root, "commit", "-qam", "the team file says who has what");
  const steps = [
    ["ada", ["checkpoint", "--task=T1", "--yield", "--text=I give it up"]],
    ["linus", ["reassign", "--task=T1", "--to=linus"]],
    ["ada", ["transfer-lead", "--to=linus"]],
  ];
  for (const [who, args] of steps) {
    const [{ code, out, err }] = await commands(project.root, [args], SHELL[who]);
    assert.equal(code, 0, `${args.join(" ")}\n${out}${err}`);
  }
  assert.deepEqual([await held(), questions()], [["linus", "linus"], []]);

  // In a terminal of your own you act for any of them.
  commit();
  t.mock.method(console, "log", () => {});
  const yours = createContractCommands({ loadManifest: () => ({ root: project.root, manifest: project.manifest() }), yours: () => true });
  await yours.checkpoint(["--agent=linus", "--task=T1", "--yield"]);
  await yours.reassign(["--task=T1", "--to=grace"]);
  await yours["transfer-lead"](["--to=grace", "--by=linus"]);
  assert.deepEqual(await held(), ["grace", "grace"]);
});

test("who can't be recognised gives nothing away: you are asked", async (t) => {
  const { project, where, held, questions } = await start(t);
  const before = project.manifest();
  const other = connect(where, { client: "some-editor" });
  const gone = await other("delegator_checkpoint", YIELD);
  assert.deepEqual([gone.yielded, gone.sure], [true, false]);
  assert.match(gone.note, /^It isn't certain that you are Claude Code \(ada\), so this doesn't free T1 by itself: .* the user is asked\.$/);
  const task = await other("delegator_reassign", { taskId: "T1", toAgent: "linus", by: "linus" });
  assert.equal(task.reassigned, false);
  assert.ok(task.why.includes("Somebody gave T1 up in the name of Claude Code (ada), and it isn't certain who that was."), task.why.join(" "));
  const files = await other("delegator_transfer_lead", { toAgent: "linus", by: "ada" });
  assert.equal(files.transferred, false);
  assert.ok(files.why.includes("Somebody gave them up in the name of Claude Code (ada), and it isn't certain who that was."), files.why.join(" "));
  assert.deepEqual([await held(), project.manifest()], [["ada", "ada"], before]);
  assert.deepEqual(questions().map((p) => p.id).sort(), [task.asked, files.asked].sort());

  // Nothing that you read about it claims that it was Ada.
  const title = (id) => proposalWords(questions().find((p) => p.id === id), before).title;
  assert.deepEqual([task.asked, files.asked].map(title), ["Codex (linus) wants to take T1 from Claude Code (ada)", "Claude Code (ada), or somebody in its name, wants to give the shared files to Codex (linus)"]);
  const { content } = project.bus().messages.findLast((m) => m.metadata?.yielded);
  assert.match(content, /^T1 — Checkpoint saved @ [0-9a-f]{7}\. Somebody gave T1 up in the name of Claude Code \(ada\), and it isn't certain who that was\.\nSummary: I give it up$/);
  assert.match((await other("delegator_assignments", {})).assignments[0].nextStep, /^Ada is blocked: Somebody gave T1 up in the name of Claude Code \(ada\), and it isn't certain who that was\.$/);

  // A script without a sign of whose it is, and one from the shell of an agent nobody knows.
  for (const env of [{}, { AI_AGENT: "1" }]) {
    const [yielded, taken, given] = [await commands(project.root, [["checkpoint", "--agent=ada", "--task=T1", "--yield"]], env), await commands(project.root, [["reassign", "--task=T1", "--to=grace", "--by=grace"]], env), await commands(project.root, [["transfer-lead", "--to=grace", "--by=ada"]], env)].flat();
    assert.match(yielded.out, /isn't certain that you are Claude Code \(ada\)/);
    for (const { code, out } of [taken, given]) assert.deepEqual([code, /^Asked the user/.test(out)], [3, true], out);
  }
  assert.deepEqual([await held(), project.manifest()], [["ada", "ada"], before]);

  // Your yes is what counts.
  assert.equal(answerProposal({ ...where, id: files.asked, accept: true, yours: true }).accepted, true);
  assert.deepEqual(await held(), ["ada", "linus"]);
});

test("a yield that isn't certain is worth no more than silence", async (t) => {
  const clock = fakeClock(t);
  const { where, as, held } = await start(t);
  await connect(where, { client: "some-editor" })("delegator_checkpoint", YIELD);
  clock.minutes(4);
  assert.equal((await as("linus")("delegator_reassign", { taskId: "T1", toAgent: "linus" })).reassigned, false);
  assert.deepEqual(await held(), ["ada", "ada"]);
  // Nobody heard from Ada for a while: that is safe by itself, with a yield or without.
  clock.minutes(2);
  const { reassigned, reconciliationMode } = await as("linus")("delegator_reassign", { taskId: "T1", toAgent: "linus" });
  assert.deepEqual([reassigned, reconciliationMode], [true, "reconciled_inactive"]);
});

test("it doesn't hide what the other one is doing either", async (t) => {
  const words = [
    ["given up", "delegator_checkpoint", YIELD, "Somebody gave T1 up in the name of Claude Code (ada), and it isn't certain who that was."],
    ["blocked", "delegator_receipt", { agent: "ada", taskId: "T1", state: "blocked", note: "I can't go on" }, "Somebody said in the name of Claude Code (ada) that T1 is blocked, and it isn't certain who that was."],
  ];
  for (const [what, tool, args, doubt] of words) {
    await t.test(what, async (t) => {
      const clock = fakeClock(t);
      const { where, as, held } = await start(t);
      const { assignmentId } = (await as("ada")("delegator_assignments", {})).assignments[0];
      const turn = { ...where, assignmentId, by: "ada", source: "connector" };
      reserveStart({ ...turn, attempt: 1, instanceId: "i1" });
      recordReceipt({ ...turn, kind: "started", suffix: "a1", data: { attempt: 1, turnId: "turn-1" } });
      const take = () => as("linus")("delegator_reassign", { taskId: "T1", toAgent: "linus" });
      const other = connect(where, { client: "some-editor" });
      clock.minutes(1);
      await other(tool, args);
      const { reassigned, why } = await take();
      assert.deepEqual([reassigned, why], [false, [doubt, "Claude Code (ada) was still editing.", "A turn that was started for Claude Code (ada) from here wasn't finished."]]);
      // Ada isn't told to wait for an answer that nobody owes her.
      assert.equal((await as("ada")("delegator_next", { agent: "ada" })).text, `Nothing waits for you. Somebody said in your name that you can't go on with T1, and it isn't certain who that was. If that wasn't you, go on and say that you started: delegator_receipt with state "started".`);
      // The doubt is old then, and the turn still runs.
      clock.minutes(6);
      assert.equal((await take()).reassigned, false);
      assert.deepEqual(await held(), ["ada", "ada"]);
      // Her own word counts at once.
      await as("ada")(tool, args);
      assert.equal((await take()).reassigned, true);
    });
  }
  await t.test("and nothing said after it makes it certain", async (t) => {
    const { where, as } = await start(t);
    await as("ada")("delegator_heartbeat", { agent: "ada", state: "idle" });
    const other = connect(where, { client: "some-editor" });
    await other("delegator_checkpoint", YIELD);
    await other("delegator_checkpoint", { ...YIELD, yielded: false });
    assert.equal((await as("linus")("delegator_reassign", { taskId: "T1", toAgent: "linus" })).reassigned, false);
  });
});

test("the question says whether it was the one who has it that asked", async (t) => {
  const { where, as, questions } = await start(t);
  const give = { taskId: "T1", toAgent: "linus", by: "ada" };
  const titles = () => questions().map((p) => proposalWords(p, where.manifest).title);
  await connect(where, { client: "some-editor" })("delegator_reassign", give);
  assert.deepEqual(titles(), ["Claude Code (ada), or somebody in its name, wants to give T1 to Codex (linus)"]);
  await as("ada")("delegator_reassign", give);
  assert.deepEqual(titles(), ["Claude Code (ada) wants to give T1 to Codex (linus)"]);
});

test("each IDE is recognised by what it says when it connects", async (t) => {
  const agents = Object.fromEntries(["claude", "codex", "antigravity", "cursor", "zcode", "workbuddy", "deepseek", "opencode", "stepcode"].map((name) => [name, { role: "builder", branch: "main", owns: [`${name}/**`] }]));
  const { root: repoRoot, storageDir } = makeProject(t, { manifest: { version: 1, agents } });
  const where = { repoRoot, storageDir, manifest: { version: 1, agents } };
  const says = {
    claude: ["claude-code"],
    codex: ["codex-mcp-client"],
    antigravity: ["antigravity-client"],
    cursor: ["cursor-vscode", "cursor", "Cursor"],
    zcode: ["zcode"],
    // It gives the name that the server has in its settings.
    workbuddy: ["thedelegator", "codebuddy"],
    deepseek: ["dsh-mcp-client"],
    opencode: ["opencode"],
    stepcode: ["stepcode", "step-code"],
  };
  const others = Object.keys(agents);
  for (const [name, clients] of Object.entries(says)) {
    for (const client of clients) for (const call of [connect(where, { client }), connect(where, { meta: client })]) {
      assert.equal((await call("delegator_next", { agent: name })).agent, name, client);
      for (const other of others) if (other !== name) await assert.rejects(call("delegator_next", { agent: other }), new RegExp(`Use your own name: ${name}\\.`), `${client} as ${other}`);
    }
  }
  // WorkBuddy also leaves its marks where it starts the server.
  await assert.rejects(connect(where, { seen: { env: { CODEBUDDY_HOST_CAPABILITIES: "{}" } } })("delegator_next", { agent: "codex" }), /You are WorkBuddy/);
  // The settings can say it for an IDE that nobody knows.
  const set = connect(where, { client: "some-editor", agent: "deepseek" });
  assert.equal((await set("delegator_checkpoint", { agent: "deepseek", taskId: "T1", yielded: true })).sure, true);
  await assert.rejects(set("delegator_next", { agent: "codex" }), /The settings say that you are DeepSeek, so you can't sign as Codex\. Nothing changed\. Use your own name: deepseek\.$/);
});

test("it is known too when the server started before there was a team", async (t) => {
  const { where, held } = await start(t);
  const late = createLateHandler({ tools: TOOLS, serverInfo: {}, advice: () => "", send: () => {}, open: () => createMcpStdioHandler(where) });
  const linus = connect(where, { client: CLIENTS.codex, handler: { handleJsonRpc: late } });
  await assert.rejects(linus("delegator_transfer_lead", { toAgent: "linus", by: "ada" }), NOT_ADA);
  assert.deepEqual(await held(), ["ada", "ada"]);
});

test("the real program, connected as the real IDEs do it", async (t) => {
  const { as, held, questions } = await start(t, team(), { real: true });
  const [ada, linus] = [as("ada"), as("linus")];
  for (const [tool, args] of [["delegator_transfer_lead", { toAgent: "linus", by: "ada" }], ["delegator_checkpoint", YIELD]]) await assert.rejects(linus(tool, args), /You are Codex \(linus\), so you can't sign as Claude Code \(ada\)/, tool);
  assert.deepEqual(await held(), ["ada", "ada"]);
  await ada("delegator_checkpoint", { taskId: "T1", yielded: true });
  assert.equal((await linus("delegator_reassign", { taskId: "T1", toAgent: "linus" })).reassigned, true);
  assert.deepEqual([await held(), questions()], [["linus", "ada"], []]);
});

test("signs that don't fit together count as not certain", async (t) => {
  const { project, where, held } = await start(t);
  // A script in Codex's shell that says it is Claude Code, and Claude Code started from Codex's shell, look the same.
  const both = connect(where, { client: CLIENTS.claude_code, seen: { env: SHELL.linus } });
  assert.equal((await both("delegator_checkpoint", YIELD)).sure, false);
  await assert.rejects(both("delegator_next", { agent: "grace" }), /You work in Claude Code or Codex, so you can't sign as Cursor \(grace\)\. Nothing changed\. Use your own name: ada or linus\./);
  // A name put in front of the command doesn't make it Ada's.
  for (const env of [{ ...SHELL.linus, DELEGATOR_AGENT: "ada" }, { ...SHELL.linus, ...SHELL.ada }]) {
    const [{ out }] = await commands(project.root, [["transfer-lead", "--to=linus", "--by=ada"]], env);
    assert.match(out, /^Asked the user/);
  }
  assert.deepEqual(await held(), ["ada", "ada"]);
});

test("two members in one IDE are told apart by their folder, and never refused", async (t) => {
  const { project, where, held } = await start(t, { ...team({ linus: { ide: "claude_code", worktree: "linus" } }), worktreeRoot: "." });
  mkdirSync(join(project.root, "linus"));
  const from = (cwd) => connect(where, { client: CLIENTS.claude_code, seen: { cwd } });
  assert.equal((await from(project.root)("delegator_checkpoint", YIELD)).sure, true);
  assert.equal((await from(join(project.root, "linus"))("delegator_checkpoint", YIELD)).sure, false, "that is the folder of Linus");
  assert.equal((await from(join(project.root, ".."))("delegator_checkpoint", YIELD)).sure, false, "some IDEs start their servers elsewhere");
  assert.equal((await from(join(project.root, "linus"))("delegator_transfer_lead", { toAgent: "linus", by: "ada" })).transferred, false);
  await assert.rejects(from(join(project.root, ".."))("delegator_next", { agent: "grace" }), /You work in Claude Code, so you can't sign as Cursor \(grace\)\. Nothing changed\. Use your own name: ada or linus\./);
  assert.deepEqual(await held(), ["ada", "ada"]);
});

test("where the team file can't tell, nobody is refused and nothing is certain", async (t) => {
  // Nobody said which IDE Ada works in, and Claude Code has nobody in this team.
  const manifest = team({ ada: { ide: undefined }, grace: { ide: "zcode" } });
  const { where, held } = await start(t, manifest);
  for (const client of [CLIENTS.codex, CLIENTS.claude_code]) {
    const call = connect(where, { client });
    assert.equal((await call("delegator_next", { agent: "ada" })).agent, "ada", client);
    assert.equal((await call("delegator_checkpoint", YIELD)).sure, false, client);
    assert.equal((await call("delegator_transfer_lead", { toAgent: "linus", by: "ada" })).transferred, false, client);
  }
  assert.equal((await connect(where, { client: CLIENTS.claude_code })("delegator_next", { agent: "linus" })).agent, "linus");
  assert.deepEqual(await held(), ["ada", "ada"]);

  // You say it once, and from then on it is known.
  const said = changeTeam({ ...where, change: { members: { ada: { ide: "claude_code" } } } });
  assert.deepEqual(said.changed, ["ada works in Claude Code now."]);
  await assert.rejects(connect(where, { client: CLIENTS.codex })("delegator_next", { agent: "ada" }), NOT_ADA);
  assert.equal((await connect(where, { client: CLIENTS.claude_code })("delegator_transfer_lead", { toAgent: "linus" })).transferred, true);
});

test("an IDE that was refused because the team file is wrong can ask you to put it right", async (t) => {
  const { project, where, as, questions } = await start(t);
  const line = /delegator (team add ada --ide=codex)$/.exec(await as("linus")("delegator_next", { agent: "ada" }).catch((err) => err.message))[1];
  const [{ code, out }] = await commands(project.root, [line.split(" ")], SHELL.linus);
  assert.equal(code, 3, out);
  assert.match(out, /ada works in Codex now\.\nOnly the user changes the team\. Nothing changed yet\./);
  assert.equal(project.manifest().agents.ada.ide, "claude_code");
  answerProposal({ ...where, id: questions()[0].id, accept: true });
  assert.equal((await as("linus")("delegator_next", { agent: "ada" })).agent, "ada");
});

test("ZCode signs as workbuddy when it has that place", async (t) => {
  const was = process.env.OMAI_EXECUTOR;
  process.env.OMAI_EXECUTOR = "zcode";
  t.after(() => (was === undefined ? delete process.env.OMAI_EXECUTOR : (process.env.OMAI_EXECUTOR = was)));
  const agents = { workbuddy: { branch: "main", owns: ["a/**"] }, codex: { branch: "main", owns: ["b/**"] } };
  const project = makeProject(t, { manifest: { version: 1, agents }, repo: true });
  project.write(".delegator/zcode.json", JSON.stringify({ version: 1, active: true, slot: "workbuddy", executor: "zcode", activatedAt: "2025-01-01T00:00:00Z" }));
  const where = { repoRoot: project.root, storageDir: project.storageDir, manifest: { version: 1, agents } };
  const zcode = connect(where, { client: "zcode" });
  assert.equal((await zcode("delegator_checkpoint", { agent: "workbuddy", taskId: "T1", yielded: true })).sure, true);
  await assert.rejects(zcode("delegator_next", { agent: "codex" }), /Use your own name: workbuddy\./);
  await assert.rejects(connect(where, { client: "codex-mcp-client" })("delegator_checkpoint", { agent: "workbuddy", taskId: "T1", yielded: true }), /You are Codex, so you can't sign as WorkBuddy/);
  const usage = { sampleId: "one", scope: "call", kind: "delta", inputTokens: 1, outputTokens: 1 };
  await assert.rejects(connect(where, { client: "codex-mcp-client" })("delegator_record_usage", { ...usage, agent: "zcode" }), /You are Codex, so you can't sign as WorkBuddy/);
});

test("the author of the work can't review it in the name of another one", async (t) => {
  const { project, as } = await start(t);
  const sha = git(project.root, "rev-parse", "HEAD");
  await as("ada")("delegator_deliver", { agent: "ada", taskId: "T1", sha, branch: "main", testCommand: "npm test", testResult: "passed", content: "Done" });
  await assert.rejects(as("ada")("delegator_decide", { sender: "grace", taskId: "T1", agent: "ada", verdict: "accepted" }), /You are Claude Code \(ada\), so you can't sign as Cursor \(grace\)/);
  assert.equal((await as("grace")("delegator_decide", { sender: "grace", taskId: "T1", agent: "ada", verdict: "accepted" })).verdict, "accepted");
});

test("security: signer() and CLI commands refuse unmarked non-TTY shells without an explicit name", async (t) => {
  const { project, where } = await start(t);
  const signCtx = { manifest: project.manifest(), root: project.root, storageDir: where.storageDir };

  assert.throws(() => signer(undefined, signCtx, "from", { env: {}, cwd: project.root, yours: false }), /Say who you are: --from=<name>/);
  assert.throws(() => signer("human", signCtx, "from", { env: {}, cwd: project.root, yours: false }), /Only the user signs as the user/);
  assert.equal(signer(undefined, signCtx, "from", { env: {}, cwd: project.root, yours: true }), "human");
  assert.equal(signer("human", signCtx, "from", { env: {}, cwd: project.root, yours: true }), "human");
  assert.equal(signer("grace", signCtx, "from", { env: {}, cwd: project.root, yours: false }), "grace");

  const before = records(project);
  const unmarked = [
    ["decide", "--task=T1", "--agent=ada", "--verdict=accepted"],
    ["assign", "--to=ada", "--task=T3", "--text=Do something"],
    ["allow", "linus", "pages/**"],
    ["withdraw", "ada", "--task=T1"],
    ["correct", "ada", "--text=Hold on"],
    ["plan", "--for=main", "--title=Hijacked", "--phases=One|Two"],
    ["say", "--to=ada", "--text=Hello as nobody"],
  ];
  for (const { args, code, out, err } of await commands(project.root, unmarked, {})) {
    assert.equal(code, 2, `${args.join(" ")}\n${out}${err}`);
    assert.match(err, /Say who you are: --from=<name>/, args.join(" "));
  }
  assert.deepEqual(records(project), before);
  assert.equal(project.messages().filter((m) => m.sender === "human").length, 0);
});
