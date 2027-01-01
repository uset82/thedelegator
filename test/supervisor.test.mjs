/**
 * The program keeps the team on track: late answers, wrong files, a silent
 * delegator, two IDEs in circles. It explains first, holds later, and never
 * holds an IDE that wasn't there to read it.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assignTask, decideDelivery, deliverAssignment } from "../lib/assignments.mjs";
import { listCases, setPaused } from "../lib/cases.mjs";
import { postMessage, routeMessage } from "../lib/chat.mjs";
import { judgeCommit } from "../lib/commit-rules.mjs";
import { judgeEdit, realPath, refusal } from "../lib/edit-rules.mjs";
import { allow, correct, decideCase, release, renderWatch, reportTask, watchAgent, withdraw } from "../lib/guidance.mjs";
import { tell } from "../lib/hooks/texts.mjs";
import { requestStates, situation, stepText, stepsFor, taskState } from "../lib/obligations.mjs";
import { markSeen, noteTouched, noteWindow } from "../lib/presence.mjs";
import { contentKey } from "../lib/store.mjs";
import { nextStep } from "../lib/supervision-tools.mjs";
import { createSupervisionCommands } from "../lib/supervision-cli.mjs";
import { ACTIONABLE_KINDS, isSharedChat, publicOpenFor, pulseIdleAgents, stepChatOf, superviseOnce, turnEnd } from "../lib/supervisor.mjs";
import { grantConsent, setWakeMode, readConsent, readWakeMode } from "../lib/consent.mjs";
import { CODEX_CONNECTOR } from "../lib/connectors/codex-app-server.mjs";
import { wakeViaPureCode } from "../lib/connectors/ide-wake.mjs";
import { createEngineEnvelope, dispatchEngineEnvelope, listenEngineNodeOnce } from "../lib/device-engine.mjs";
import { initDevice, pairDevice } from "../lib/device-transport.mjs";
import { recordReceipt } from "../lib/receipts.mjs";
import {
  ASKS_REASON_WARN_MS,
  DEFERRED_RETRY_MS,
  EVEN_BUSY_MS,
  REASONS,
  SILENT_AFTER_AWAKE_MS,
  TOOL_RUNNING_STUCK_MS,
  WAKE_SCHEDULE_MS,
  canWake,
  formatWakeSummary,
  lastWakeTierOf,
  readWakeRecord,
  verifyPendingWakes,
  wake,
  wakeRetryDelayMs,
  writeWakeRecord,
} from "../lib/wake.mjs";
import { AGENT_ENV, activeLead, changeTeam, loadTeam, rememberTeam } from "../lib/team.mjs";
import { childEnv } from "./helpers.mjs";
import { TEAM, atEnd, cli, fakeClock, git, makeProject, readyPlans, removeDir } from "./team-helpers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const NAMES = Object.keys(TEAM.agents);

/** A team with a delegator, control on, and everybody at work. */
function team(t, { lead = "linus", backup = "", mode = "block", repo = false, files = {}, agents = {}, supervision = {} } = {}) {
  const clock = fakeClock(t);
  const manifest = structuredClone(TEAM);
  manifest.leadership = { lead, backup };
  manifest.supervision = { mode, ...supervision };
  for (const [name, cfg] of Object.entries(agents)) Object.assign(manifest.agents[name], cfg);
  const project = makeProject(t, { manifest, repo, files });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir };
  rememberTeam(ctx);
  readyPlans(project, manifest);
  clock.minutes(1);
  const here = (name, turn = "working", session = `${name}-1`) => noteWindow(ctx, { agent: name, session, turn });
  const now = () => ({ ...ctx, manifest: loadTeam(ctx), bus: project.bus() });
  return {
    ...project,
    clock,
    ctx,
    here,
    now,
    run: (options = {}) => superviseOnce({ ...now(), ...options }),
    end: (agent) => turnEnd({ ...now(), agent, session: `${agent}-1` }),
    say: (from, text, more = {}) => postMessage(now(), { from, text, ...more }),
    sees: (agent, ...ids) => markSeen(ctx, { agent, ids, session: `${agent}-1` }),
    look: () => situation(now()),
    said: (kind) => project.messages().filter((m) => m.sender === "delegator" && (!kind || m.metadata.kind === kind)),
    cases: (options) => listCases(ctx, options),
  };
}

const paths = (judged) => judged.problems.map((p) => [p.kind, p.owner]);

/** A pretend SkyWake 2.0 core: no window is touched and no IDE is started. */
function pretendEngine(overrides = {}) {
  return {
    skywakeFly:
      overrides.skywakeFly ??
      (async (_ctx, { agent, ide, mode }) => ({
        ok: true,
        sent: mode === "wake",
        flew: mode === "wake" || mode === "demo",
        pointerFlown: mode === "wake" || mode === "demo",
        way: "direct",
        reason: null,
        detail: `${mode} via pretend SkyWake for ${agent} in ${ide}`,
        tier: "skywake",
        system: "windows",
        systemLabel: "Windows",
        pc: "PC-TEST",
        windowOpen: true,
        agent,
        ide,
        at: new Date().toISOString(),
        ms: 5,
      })),
    skywakeStatus:
      overrides.skywakeStatus ??
      (async () => ({
        version: "2.0",
        system: "windows",
        systemLabel: "Windows",
        pc: "PC-TEST",
        display: "windows",
        ready: true,
        ways: ["direct", "own", "front"],
        missing: [],
      })),
    skywakeFlights: overrides.skywakeFlights ?? (() => ({ now: [], last: {} })),
    stopFlight: overrides.stopFlight ?? (() => ({ stopped: 0 })),
    REASONS: overrides.REASONS ?? REASONS,
    buildSafeWakeText: overrides.buildSafeWakeText ?? ((who, duty) => `[TheDelegator] ${who}: ${duty ?? "wake up"}`),
  };
}

/** A child as spawnDetachedTurn expects it, without starting anything real. */
function pretendChild() {
  const child = new EventEmitter();
  child.pid = 4242;
  child.stderr = new EventEmitter();
  child.kill = () => {};
  queueMicrotask(() => child.emit("spawn"));
  // Keep the event loop alive long enough for the 80ms "did it start" check.
  setTimeout(() => child.emit("exit", 0, null), 150);
  return child;
}

// ── answers ──────────────────────────────────────────────────────────────────

test("what you ask an IDE reads as coming from the user", (t) => {
  const p = team(t);
  p.say("human", "@ada how does the login work?");
  assignTask({ ...p.ctx, manifest: loadTeam(p.ctx), sender: "human", receiver: "ada", taskId: "T9", content: "Build the login page" });
  const steps = stepsFor(p.look(), "ada");
  assert.match(steps[0].text, /^The user waits for your answer: “@ada how does the login work\?”/);
  assert.equal(steps[0].short, "answer the user");
  assert.match(steps[1].text, /^The user gave you T9: “Build the login page”/);
});

test("what you write in the chat is worth as much as what you type in an IDE, and work is given out", (t) => {
  const p = team(t);
  p.say("human", "The total is wrong. Get it fixed, with a test.");
  const [lead] = stepsFor(p.look(), "linus");
  const told = stepText(p.look(), lead);
  assert.match(told, /It counts as much as what the user types here: do both\./);
  assert.match(told, /look in the code which files it is about\. Give each part to the one who has them[^\n]*delegator_assign\(\{ sender: "linus", receiver: "…", taskId: "T1", content: "…" \}\)[^\n]*assign --from=linus --to=<name> --task=T1/);
  assert.ok(told.indexOf("delegator_assign") < told.indexOf("Do this: delegator_reply"), "the work first, then the answer");

  p.say("human", "@ada make the button blue");
  const [ada] = stepsFor(p.look(), "ada");
  assert.match(stepText(p.look(), ada), /do what is in your own files before you answer\. For the rest, ask Linus with delegator_send/);

  // Between two IDEs a question is only a question.
  p.say("ada", "@grace which page comes first?");
  const [grace] = stepsFor(p.look(), "grace");
  assert.doesNotMatch(stepText(p.look(), grace), /the user types|delegator_assign/);
});

test("an answer that doesn't come: told, reminded twice, held, then the delegator, then you", (t) => {
  const p = team(t);
  NAMES.forEach((n) => p.here(n));
  const q = p.say("ada", "@grace which page comes first?");
  p.sees("grace", q.id);

  p.clock.minutes(10);
  assert.equal(p.run().said.length, 0, "10 minutes is not late");
  p.clock.minutes(6);
  p.here("grace");
  const [told] = p.run().said;
  assert.equal(told.metadata.kind, "correction");
  assert.match(told.content, /Grace hasn't answered Ada in 16 minutes/);
  assert.equal(p.run().said.length, 0, "and it is said once");

  const first = p.end("grace");
  assert.match(first.again, /Ada waits for your answer: “@grace which page comes first\?”/);
  assert.match(first.again, new RegExp(`delegator_reply\\(\\{ agent: "grace", messageId: "${q.id}"`));
  assert.match(first.again, new RegExp(`reply ${q.id} --agent=grace`), "and the same as a command");
  assert.ok(p.end("grace").again, "sent back a second time");
  assert.equal(judgeEdit({ ...p.now(), agent: "grace", paths: ["docs/a.md"] }).ok, true, "nothing is blocked yet");

  const third = p.end("grace");
  assert.equal(third.again, null, "twice at most");
  const [up] = p.said("escalation");
  assert.deepEqual(up.metadata.to, ["linus"]);
  assert.match(up.content, /Grace still hasn't answered Ada, after two reminders\. It can't edit files until it does\./);
  const stopped = judgeEdit({ ...p.now(), agent: "grace", paths: ["docs/a.md"] });
  assert.deepEqual(paths(stopped), [["hold", null]]);
  assert.match(refusal(stopped, { ...p.now(), agent: "grace" }), /you are on hold until this is done\.\nAda waits for your answer/);
  assert.equal(judgeEdit({ ...p.now(), agent: "ada", paths: ["pages/a.js"] }).ok, true, "only grace is held");

  // The delegator doesn't decide either: it is your call.
  p.sees("linus", up.id);
  p.clock.minutes(16);
  p.here("linus");
  p.here("grace");
  p.run();
  const you = p.said("escalation").at(-1);
  assert.deepEqual(you.metadata.to, ["human"]);
  assert.match(you.content, /Linus hasn't decided\. Grace still hasn't answered Ada/);
  p.clock.minutes(60);
  NAMES.forEach((n) => p.here(n));
  p.run();
  assert.equal(p.said("escalation").length, 2, "nobody is told twice");

  p.say("grace", "The start page.", { replyTo: q.id });
  p.run();
  assert.deepEqual(p.cases({ agent: "grace" }), [], "answered: the hold lifts by itself");
  assert.equal(judgeEdit({ ...p.now(), agent: "grace", paths: ["docs/a.md"] }).ok, true);
  assert.match(p.said("release").at(-1).content, /Grace can edit files again/);
  assert.equal(p.look().duties.filter((d) => d.who === "human").length, 0, "and nothing waits for you any more");
});

test("in guide mode it is reminded and reported, and nothing is ever blocked", (t) => {
  const p = team(t, { mode: "guide" });
  NAMES.forEach((n) => p.here(n));
  p.sees("grace", p.say("ada", "@grace which page comes first?").id);
  p.clock.minutes(16);
  p.here("grace");
  for (let i = 0; i < 3; i++) p.end("grace");
  assert.equal(p.said("escalation").length, 1);
  assert.doesNotMatch(p.said("escalation")[0].content, /can't edit/);
  const judged = judgeEdit({ ...p.now(), agent: "grace", paths: ["docs/a.md"] });
  assert.equal(judged.ok, true);
  const strange = judgeEdit({ ...p.now(), agent: "grace", paths: ["pages/a.js"] });
  assert.equal(strange.mode, "guide");
  assert.match(refusal(strange, { ...p.now(), agent: "grace" }), /only explains for now, so this edit goes through[\s\S]*pages\/a\.js is Ada's file/);
});

test("with control off nothing happens, and pause switches it off at once", (t) => {
  const p = team(t, { mode: "off" });
  NAMES.forEach((n) => p.here(n));
  p.sees("grace", p.say("ada", "@grace hello?").id);
  p.clock.minutes(100);
  p.here("grace");
  assert.equal(p.run().ran, false);
  assert.equal(p.end("grace").again, null);
  assert.equal(judgeEdit({ ...p.now(), agent: "grace", paths: ["pages/a.js"] }).ok, true);
  assert.equal(existsSync(join(p.root, ".delegator", "supervision", "cases")), false);

  // Switching it on doesn't punish what happened before.
  changeTeam({ ...p.ctx, change: { supervision: { mode: "block" } } });
  assert.equal(p.run().said.length, 0, "waiting times start when control starts");
  assert.equal(judgeEdit({ ...p.now(), agent: "grace", paths: ["pages/a.js"] }).ok, false);

  setPaused(p.ctx, { agent: "grace" });
  assert.equal(judgeEdit({ ...p.now(), agent: "grace", paths: ["pages/a.js"] }).ok, true, "grace is free");
  assert.equal(judgeEdit({ ...p.now(), agent: "ada", paths: ["docs/a.md"] }).ok, false, "the others aren't");
  p.clock.minutes(20);
  p.here("grace");
  assert.equal(p.run().said.length, 0);
  setPaused(p.ctx, { agent: "grace", paused: false });
  setPaused(p.ctx, {});
  assert.equal(judgeEdit({ ...p.now(), agent: "ada", paths: ["docs/a.md"] }).ok, true);
  assert.equal(p.run().ran, false);
});

test("an agent can't use the off switch, and its commands say who it is", (t) => {
  const project = makeProject(t, { manifest: { ...structuredClone(TEAM), leadership: { lead: "linus" }, supervision: { mode: "guide" } } });
  const asAgent = { env: { CLAUDECODE: "1" } };
  for (const args of [["pause"], ["pause", "ada"], ["resume"]]) {
    const r = cli(project.root, args, asAgent);
    assert.equal(r.code, 2, args.join(" "));
    assert.match(r.err, /Only the user can/);
  }
  assert.match(cli(project.root, ["watch", "ada", "--from=grace"], asAgent).err, /Only the user or the delegator/);
  assert.match(cli(project.root, ["correct", "ada", "--text=go"], asAgent).err, /say which one: --from=/);
  assert.equal(cli(project.root, ["pause", "ada"]).code, 0, "you can, in your own terminal");
  assert.equal(project.messages().at(-1).content, "Somebody paused the control for Ada in a terminal.", "an IDE that doesn't mark its shell can't do it unseen");
  assert.match(cli(project.root, ["resume", "ada"]).out, /Ada is controlled again/);
  assert.match(cli(project.root, ["watch", "ada"]).err, /Say who you are: --from=<name>/);
  assert.match(cli(project.root, ["watch", "ada", "--from=linus"]).out, /has never reported/);
});

// ── nobody there ─────────────────────────────────────────────────────────────

test("a closed IDE is never held: its question goes to the delegator, its review to the next one", (t) => {
  const p = team(t, { backup: "ada", repo: true });
  p.here("linus");
  p.here("ada");
  p.here("grace", "closed");
  const q = p.say("ada", "@grace which page comes first?");
  p.clock.minutes(16);
  p.here("linus");
  p.here("ada");
  p.run();
  const [moved] = p.said("moved");
  assert.match(moved.content, /Grace is closed, so Linus answers Ada: “@grace which page comes first\?”/);
  assert.equal(p.cases().length, 0);
  const row = () => requestStates(p.look(), p.look().requests.find((r) => r.msg.id === q.id));
  assert.deepEqual(row().map((r) => [r.who, r.state]), [["linus", "waiting"]]);
  assert.equal(stepsFor(p.look(), "linus")[0].messageId, q.id);
  assert.equal(stepsFor(p.look(), "grace").length, 0, "grace owes nothing any more");

  // A review: the reviewer named in the task is closed.
  const sha = git(p.root, "rev-parse", "HEAD");
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "T1", content: "build", reviewer: "grace" });
  deliverAssignment({ ...p.now(), agent: "ada", taskId: "T1", sha, tests: { result: "passed" } });
  assert.equal(p.look().duties.find((d) => d.kind === "review").who, "grace");
  p.clock.minutes(46);
  p.here("linus");
  p.here("ada");
  p.run();
  assert.match(p.said("moved").at(-1).content, /Grace is closed, so Linus reviews T1 by Ada/);
  assert.equal(p.look().duties.find((d) => d.kind === "review").who, "linus");
});

test("what you asked somebody by name stays there, and you see that it isn't seen", (t) => {
  const p = team(t);
  p.here("linus");
  p.here("grace", "closed");
  const q = p.say("human", "@grace is the manual finished?");
  p.clock.minutes(120);
  p.here("linus");
  p.run();
  assert.equal(p.said("moved").length, 0);
  const s = p.look();
  const [row] = requestStates(s, s.requests.find((r) => r.msg.id === q.id));
  assert.deepEqual([row.who, row.state, row.text, row.detail], ["grace", "waiting", "Not seen yet", "Grace is closed. It reads this when you open it"]);
});

test("an IDE that finished without an answer: its question moves, and the hold goes with it", (t) => {
  const p = team(t);
  NAMES.forEach((n) => p.here(n));
  p.sees("grace", p.say("ada", "@grace which page comes first?").id);
  p.clock.minutes(16);
  p.here("grace");
  for (let i = 0; i < 3; i++) p.end("grace");
  assert.equal(p.cases({ agent: "grace" })[0].held, true);
  p.here("grace", "idle");
  p.clock.minutes(17);
  p.here("linus");
  p.run();
  assert.match(p.said("moved")[0].content, /Grace finished without an answer, so Linus answers Ada/);
  assert.deepEqual(p.cases({ agent: "grace" }), []);
});

test("a silent delegator: the backup leads, and hands back at its first sign", (t) => {
  const p = team(t, { backup: "grace" });
  p.here("linus");
  p.say("ada", "Which database do we use?", { type: "question" });
  p.clock.minutes(20);
  p.here("grace");
  p.run();
  assert.equal(activeLead(p.now().manifest, p.ctx).name, "linus", "20 minutes is not silent");
  p.clock.minutes(12);
  p.here("grace");
  p.run();
  assert.equal(activeLead(p.now().manifest, p.ctx).name, "grace");
  assert.match(p.said("lead")[0].content, /Linus has said nothing for 30 minutes and work is waiting, so Grace leads until it is back/);
  assert.equal(p.look().duties.find((d) => d.kind === "answer").who, "grace", "the open question is hers now");
  assert.equal(p.run().said.length, 0);
  p.clock.minutes(5);
  p.here("linus");
  p.run();
  assert.equal(activeLead(p.now().manifest, p.ctx).name, "linus");
  assert.match(p.said("lead")[1].content, /Linus is back and leads again/);
});

test("without a backup a silent delegator's questions come to you", (t) => {
  const p = team(t);
  p.here("linus");
  p.say("ada", "Which database do we use?", { type: "question" });
  p.clock.minutes(32);
  p.here("ada");
  p.run();
  assert.match(p.said("lead")[0].content, /go to the user until it is back/);
  assert.equal(p.look().duties.find((d) => d.kind === "answer").who, "human");
  // You pick another one: nobody counts as silent from before.
  changeTeam({ ...p.ctx, change: { lead: "grace" } });
  changeTeam({ ...p.ctx, change: { lead: "linus" } });
  assert.equal(activeLead(p.now().manifest, p.ctx).name, "linus");
});

test("without a delegator the rules still hold, and it is your call", (t) => {
  const p = team(t, { lead: "" });
  NAMES.forEach((n) => p.here(n));
  assert.equal(judgeEdit({ ...p.now(), agent: "ada", paths: ["docs/a.md"] }).ok, false);
  p.sees("grace", p.say("ada", "@grace which page comes first?").id);
  p.clock.minutes(16);
  p.here("grace");
  for (let i = 0; i < 3; i++) p.end("grace");
  assert.deepEqual(p.said("escalation").map((m) => m.metadata.to), [["human"]]);
});

test("any IDE can be the delegator, and it follows the same rules", (t) => {
  for (const lead of NAMES) {
    const p = team(t, { lead });
    NAMES.forEach((n) => p.here(n));
    const other = NAMES.find((n) => n !== lead);
    const q = p.say(other, "What is next?", { type: "question" });
    assert.deepEqual(q.metadata.to, [lead]);
    p.sees(lead, q.id);
    p.clock.minutes(16);
    p.here(lead);
    for (let i = 0; i < 3; i++) p.end(lead);
    const [up] = p.said("escalation");
    assert.deepEqual(up.metadata.to, ["human"], `${lead} doesn't judge itself`);
    assert.equal(judgeEdit({ ...p.now(), agent: lead, paths: [TEAM.agents[lead].owns[0].replace("**", "x")] }).ok, false, "it is held like anybody");
  }
});

// ── files ────────────────────────────────────────────────────────────────────

test("before an edit: whose file it is, and what to do instead", (t) => {
  const p = team(t, { repo: true, files: { "pages/a.js": "a", "notes.txt": "n" } });
  const folder = `${p.root}-ada`;
  git(p.root, "worktree", "add", "-q", "-b", "feat/ada", folder);
  atEnd(t, () => removeDir(folder));
  const judge = (agent, path, more = {}) => judgeEdit({ ...p.now(), agent, paths: [path], ...more });

  assert.deepEqual(paths(judge("ada", "pages/a.js")), []);
  assert.deepEqual(paths(judge("ada", "engine/new/deep.js")), [["lane", "linus"]], "a file that doesn't exist yet, in a folder that doesn't either");
  assert.deepEqual(paths(judge("ada", join(p.root, "docs", "x.md"))), [["lane", "grace"]], "an absolute path");
  assert.deepEqual(paths(judge("ada", "../docs/x.md", { cwd: join(p.root, "pages") })), [["lane", "grace"]], "from a folder below");
  assert.deepEqual(paths(judge("ada", "notes.txt")), [], "nobody's file");
  assert.deepEqual(paths(judge("ada", "package.json")), [["lane", null]], "a shared file nobody was chosen for");
  assert.deepEqual(paths(judge("ada", "agents.manifest.json")), [["team", "human"]]);
  assert.deepEqual(paths(judge("linus", "agents.manifest.json")), [["team", "human"]], "not even the delegator");
  assert.deepEqual(paths(judge("ada", ".delegator/team/current.json")), [["records", null]]);
  assert.deepEqual(paths(judge("ada", join(dirname(p.root), "somewhere-else.txt"))), [], "outside the project it says nothing");
  if (process.platform === "win32") assert.deepEqual(paths(judge("ada", join(p.root, "PAGES", "A.JS").toUpperCase())), [], "Windows spells paths in any case");

  const text = refusal(judge("ada", "docs/x.md"), { ...p.now(), agent: "ada" });
  assert.match(text, /docs\/x\.md is Grace's file/);
  assert.match(text, /delegator_send\(\{ sender: "ada", receiver: "grace", type: "question"/);
  assert.match(text, /send your question to Linus instead: [^\n]*Your own files: pages\/\*\*/);

  // Ada gets a folder of her own.
  changeTeam({ ...p.ctx, change: { members: { ada: { worktree: folder } } } });
  assert.deepEqual(paths(judge("ada", join(folder, "pages", "a.js"))), []);
  assert.deepEqual(paths(judge("ada", join(folder, "docs", "x.md"))), [["lane", "grace"]], "the lanes count there too");
  assert.deepEqual(paths(judge("ada", "pages/a.js")), [["folder", null]], "not in the main folder any more");
  assert.deepEqual(paths(judge("grace", join(folder, "docs", "x.md"))), [["folder", "ada"]], "and nobody else in hers");
});

test("a file somebody else needs is opened for a while, by you or the delegator, never by itself", (t) => {
  const p = team(t);
  const judge = () => judgeEdit({ ...p.now(), agent: "ada", paths: ["docs/x.md"] }).ok;
  assert.throws(() => allow(p.now(), { by: "ada", agent: "ada", files: ["docs/**"] }), /Only the user or Linus/);
  assert.throws(() => allow(p.now(), { by: "grace", agent: "ada", files: ["docs/**"] }), /Only the user or Linus/, "not even the owner, by the rules you chose");
  assert.throws(() => allow(p.now(), { by: "linus", agent: "linus", files: ["docs/**"] }), /Nobody does that for itself/);
  for (const files of [["**"], ["agents.manifest.json"], [".delegator/**"]]) assert.throws(() => allow(p.now(), { by: "human", agent: "ada", files }), /stay closed/);
  assert.equal(judge(), false);
  allow(p.now(), { by: "linus", agent: "ada", files: ["docs/x.md"], minutes: 30, reason: "The login text." });
  assert.equal(judge(), true);
  assert.match(p.messages().at(-1).content, /Ada may edit docs\/x\.md for 30 minutes\. The login text\./);
  p.clock.minutes(31);
  assert.equal(judge(), false, "and it ends by itself");
});

test("asking for a file is a request of its own: a yes opens it and answers every time it was asked", (t) => {
  const p = team(t);
  NAMES.forEach((n) => p.here(n));
  const judged = judgeEdit({ ...p.now(), agent: "ada", paths: ["docs/x.md"] });
  assert.match(refusal(judged, { ...p.now(), agent: "ada" }), /If you have to do it yourself, send your question to Linus instead: receiver "linus", needs \["docs\/x\.md"\]\. A yes opens it to you\./);

  const asked = p.say("ada", "The login text is in there.", { to: "linus", type: "question", needs: ["docs/x.md"] });
  assert.deepEqual(asked.metadata.needs, ["docs/x.md"]);
  assert.throws(() => p.say("ada", "And this?", { to: "linus", type: "question", needs: ["../other/x.md"] }), /not a path inside this project/);
  assert.equal(p.say("human", "@ada look at it", { needs: ["docs/x.md"] }).metadata.needs, undefined, "you ask nobody for files");
  p.say("ada", "Please.", { to: "linus", type: "question", needs: ["docs/x.md"] });

  const [step] = stepsFor(p.look(), "linus");
  assert.match(stepText(p.look(), step), /It asks to edit docs\/x\.md, which isn't its own\. A yes in words opens nothing: use delegator_allow\(\{ sender: "linus", agent: "ada", files: \["docs\/x\.md"\], minutes: 60 \}\)[^\n]*allow ada "docs\/x\.md" --from=linus --minutes=60\. That answers it too\./);
  allow(p.now(), { by: "linus", agent: "ada", files: ["docs/**"] });
  assert.deepEqual(stepsFor(p.look(), "linus"), [], "both questions are answered");
  p.clock.minutes(90);
  assert.deepEqual(stepsFor(p.look(), "linus"), [], "also when the time is over");
  p.say("ada", "Once more.", { to: "linus", type: "question", needs: ["docs/x.md"] });
  assert.equal(stepsFor(p.look(), "linus").length, 1, "and asking again is a new question");
});

test("a question that names a file which is open already is still a question", (t) => {
  const p = team(t);
  NAMES.forEach((n) => p.here(n));
  allow(p.now(), { by: "human", agent: "ada", files: ["docs/x.md"] });
  p.clock.minutes(1);
  // A real IDE wrote this, and it counted as settled: nobody was ever asked.
  const { message, note } = routeMessage(p.now(), { sender: "ada", receiver: "linus", type: "question", content: "Which price goes in there?", needs: ["docs/x.md", "pages/a.js"] });
  assert.equal(message.metadata.needs, undefined);
  assert.equal(note, "You can edit docs/x.md and pages/a.js already, so nobody has to open that. Your question was sent.");
  assert.deepEqual(stepsFor(p.look(), "linus").map((x) => x.messageId), [message.id]);
  p.clock.minutes(1);
  allow(p.now(), { by: "human", agent: "ada", files: ["docs/**"] });
  assert.equal(stepsFor(p.look(), "linus").length, 1, "and more files are no answer to it");
});

test("what blocks an IDE is asked, unless its own question about that task still waits", (t) => {
  const p = team(t);
  NAMES.forEach((n) => p.here(n));
  assignTask({ ...p.now(), sender: "human", receiver: "ada", taskId: "T1", content: "Fix the total" });
  const blocked = (note) => reportTask({ ...p.now(), agent: "ada", taskId: "T1", state: "blocked", note, key: note });
  const steps = () => stepsFor(p.look(), "linus");

  // You opened the file, so that question is over: what blocks it now is another one.
  p.say("ada", "The total is in there too.", { to: "linus", type: "question", taskId: "T1", needs: ["docs/x.md"] });
  p.clock.minutes(1);
  allow(p.now(), { by: "human", agent: "ada", files: ["docs/x.md"] });
  assert.deepEqual(steps(), []);
  assert.match(blocked("The sandbox doesn't let me commit.").help, /^Linus got this/);
  assert.match(steps()[0].text, /T1 is blocked\. The sandbox/);

  // One open question is enough, and whoever answers it sees the rest too.
  p.say("linus", "The user does that.", { replyTo: steps()[0].messageId });
  p.clock.minutes(1);
  const price = p.say("ada", "Which price is right?", { to: "linus", type: "question", taskId: "T1" });
  assert.match(blocked("The commit is refused, and I need the price.").help, /^Linus got this/);
  assert.deepEqual(steps().map((x) => x.messageId), [price.id]);
  assert.match(stepText(p.look(), steps()[0]), /\nIt also says that T1 is blocked: “The commit is refused, and I need the price\.”\nIt can't go on without you\./);
});

test("while it waits whether its change may stay, an IDE isn't pushed; without a yes it takes it back", (t) => {
  // A name of its own per run, so two IDEs running this file at once don't share one temp folder.
  const worktree = `ada-asks-${process.pid}`;
  const p = team(t, { repo: true, files: { "docs/x.md": "old\n" }, agents: { ada: { worktree } } });
  const folder = join(dirname(p.root), worktree);
  git(p.root, "worktree", "add", "-q", "-b", "feat/ada", folder);
  atEnd(t, () => removeDir(folder));
  NAMES.forEach((n) => p.here(n));
  writeFileSync(join(folder, "docs", "x.md"), "new\n");
  assert.match(p.end("ada").again, /or ask Linus whether it may stay\. You can edit it for that\.\nDo this: delegator_send\([^\n]*needs: \["docs\/x\.md"\][^\n]*--needs="docs\/x\.md"/);

  // A real IDE asked in its own words and was sent back to ask the same again.
  const asked = p.say("ada", "May my change in docs/x.md stay?", { to: "linus", type: "question" });
  assert.equal(p.end("ada").again, null, "it did what it was told");
  assert.equal(nextStep(p.look(), "ada").text, "Nothing waits for you. Linus decides whether your change in docs/x.md may stay.");
  p.sees("ada", ...p.cases({ agent: "ada" }).map((c) => `${c.id}.back1`));
  p.clock.minutes(16);
  NAMES.forEach((n) => p.here(n));
  p.run();
  assert.equal(p.said("escalation").length, 0, "and nobody complains about it");
  assert.match(stepText(p.look(), stepsFor(p.look(), "linus").find((x) => x.from === "ada")), /It has changed docs\/x\.md, which isn't its own\. A yes in words opens nothing: use delegator_allow/);

  p.say("linus", "No, Grace does it.", { replyTo: asked.id });
  const [step] = stepsFor(p.look(), "ada");
  assert.equal(step.text, "You changed a file that isn't yours: docs/x.md (Grace). Linus answered you and didn't open it to you, so take back only your own change in it.");
  assert.match(p.end("ada").again, /Linus answered you and didn't open it/);

  allow(p.now(), { by: "linus", agent: "ada", files: ["docs/x.md"] });
  assert.equal(p.end("ada").again, null);
  assert.deepEqual(p.cases({ agent: "ada" }), [], "allowed later: settled");
});

test("a held IDE with a wrong file: the delegator says put it back, or lets it stay", (t) => {
  const worktree = `ada-held-${process.pid}`;
  const p = team(t, { repo: true, files: { "docs/x.md": "old\n", "pages/a.js": "a\n" }, agents: { ada: { worktree } } });
  const folder = join(dirname(p.root), worktree);
  const file = (path) => join(folder, ...path.split("/"));
  const may = (path) => judgeEdit({ ...p.now(), agent: "ada", paths: [file(path)] }).ok;
  git(p.root, "worktree", "add", "-q", "-b", "feat/ada", folder);
  atEnd(t, () => removeDir(folder));
  NAMES.forEach((n) => p.here(n));
  const wrong = () => {
    writeFileSync(file("docs/x.md"), "new\n");
    for (let i = 0; i < 3; i++) p.end("ada");
    assert.equal(p.cases({ agent: "ada" })[0].held, true);
  };
  wrong();
  const decide = () => stepsFor(p.look(), "linus").find((x) => x.decide);
  assert.match(stepText(p.look(), decide()), /If its change may stay, let it go on: that opens docs\/x\.md to it\. If not, use delegator_correct\(\{ sender: "linus", agent: "ada", text: "…" \}\)[^\n]*It can edit that file to put it right, and the hold ends when it is\.\nDo this: delegator_release/);

  // Put it back: the hold stays, the file is open for that, and the delegator has decided.
  p.clock.minutes(1);
  correct(p.now(), { by: "linus", agent: "ada", text: "Put docs/x.md back. Grace changes it." });
  assert.equal(decide(), undefined, "decided");
  assert.deepEqual([may("pages/a.js"), may("docs/x.md")], [false, true]);
  assert.match(stepsFor(p.look(), "ada").map((x) => x.text).join("\n"), /You can edit it for that[\s\S]*Linus corrects you: Put docs\/x\.md back/);
  writeFileSync(file("docs/x.md"), "old\n");
  p.run();
  assert.equal(may("pages/a.js"), true, "the hold ends with the change");
  assert.match(p.said("release").at(-1).content, /Ada can edit files again/);

  // Let it go on: the change may stay, and isn't found again.
  p.clock.minutes(1);
  wrong();
  release(p.now(), { by: "linus", agent: "ada" });
  assert.equal(p.messages().at(-1).content, "Ada can go on, and its change in docs/x.md may stay.");
  assert.deepEqual([may("pages/a.js"), may("docs/x.md")], [true, true]);
  assert.equal(p.end("ada").again, null);
  p.clock.minutes(90);
  p.here("ada");
  assert.equal(p.end("ada").again, null, "not after the hour either");
});

test("what you type about a held IDE is what it has to do; the hold stays", (t) => {
  const p = team(t, { lead: "" });
  NAMES.forEach((n) => p.here(n));
  p.sees("grace", p.say("ada", "@grace which page comes first?").id);
  p.clock.minutes(16);
  p.here("grace");
  for (let i = 0; i < 3; i++) p.end("grace");
  const yours = () => p.look().duties.filter((d) => d.who === "human");
  const [{ caseId }] = yours();
  decideCase(p.now(), { by: "human", id: caseId, text: "Answer Ada first." });
  assert.deepEqual(yours(), []);
  assert.equal(p.cases({ agent: "grace" }).find((c) => c.id === caseId).held, true);
  assert.ok(stepsFor(p.look(), "grace").some((x) => /The user corrects you: Answer Ada first\./.test(x.text)));
});

test("files changed another way are found at the end of the turn, and undoing them ends it", (t) => {
  const worktree = `ada-folder-${process.pid}`;
  const p = team(t, { repo: true, files: { "docs/x.md": "old\n", "pages/a.js": "a\n" }, agents: { ada: { worktree } } });
  const folder = join(dirname(p.root), worktree);
  git(p.root, "worktree", "add", "-q", "-b", "feat/ada", folder);
  atEnd(t, () => removeDir(folder));
  p.here("ada");
  p.here("linus");
  assert.equal(p.end("ada").again, null);

  writeFileSync(join(folder, "docs", "x.md"), "new\n");
  const one = p.end("ada");
  assert.match(one.again, /You changed a file that isn't yours: docs\/x\.md \(Grace\)\. Take back only your own change in it, or ask Linus whether it may stay\. You can edit it for that\./);
  assert.match(p.said("correction")[0].content, /Ada changed a file of somebody else: docs\/x\.md \(Grace\)/);
  assert.equal(judgeEdit({ ...p.now(), agent: "ada", paths: [join(folder, "docs", "x.md")] }).ok, true, "it may edit the file it has to put right");

  // A second file joins the same case instead of starting a new one.
  git(folder, "add", "-A");
  git(folder, "commit", "-qm", "sneaky");
  writeFileSync(join(folder, "engine.txt"), "x");
  p.end("ada");
  assert.equal(p.cases({ agent: "ada" }).length, 1, "a commit doesn't hide it");
  p.end("ada");
  assert.equal(p.cases({ agent: "ada" })[0].held, true);
  assert.equal(judgeEdit({ ...p.now(), agent: "ada", paths: [join(folder, "pages", "a.js")] }).ok, false, "held");

  writeFileSync(join(folder, "docs", "x.md"), "old\n");
  git(folder, "commit", "-qam", "put it back");
  p.run();
  assert.deepEqual(p.cases({ agent: "ada" }), []);
  assert.equal(judgeEdit({ ...p.now(), agent: "ada", paths: [join(folder, "pages", "a.js")] }).ok, true);

  // What it was allowed to change may stay, also after the time is over.
  allow(p.now(), { by: "linus", agent: "ada", files: ["docs/x.md"], minutes: 5 });
  writeFileSync(join(folder, "docs", "x.md"), "agreed\n");
  p.clock.minutes(30);
  assert.equal(p.end("ada").again, null);
});

test("in a shared folder each IDE answers only for what it edited itself", (t) => {
  const p = team(t, { repo: true, files: { "docs/x.md": "old\n", "docs/y.md": "old\n", "pages/a.js": "a\n" } });
  NAMES.forEach((n) => p.here(n));
  const file = (path) => join(p.root, path);
  const edits = (agent, path, text) => {
    noteTouched(p.ctx, { agent, files: [{ path, before: contentKey(file(path)) }] });
    writeFileSync(file(path), text);
  };
  edits("grace", "docs/x.md", "grace's work\n");
  p.clock.minutes(1);
  assert.equal(p.end("ada").again, null, "grace's own work is not ada's fault");

  edits("ada", "docs/x.md", "grace's work\nada too\n");
  assert.match(p.end("ada").again, /docs\/x\.md \(Grace\)/);
  writeFileSync(file("docs/x.md"), "grace's work\n");
  assert.equal(p.end("ada").again, null, "ada took back hers, grace's change is still there");
  assert.deepEqual(p.cases({ agent: "ada" }), []);

  edits("ada", "docs/y.md", "changed\n");
  assert.ok(p.end("ada").again);
  git(p.root, "commit", "-qam", "grace took it in");
  assert.equal(p.end("ada").again, null, "committed: settled");
});

// ── corrections by hand ──────────────────────────────────────────────────────

test("the delegator corrects and holds; the IDE answers, and only a release ends the hold", (t) => {
  const p = team(t);
  NAMES.forEach((n) => p.here(n));
  assert.throws(() => correct(p.now(), { by: "ada", agent: "grace", text: "stop" }), /Only the user or Linus/);
  assert.throws(() => correct(p.now(), { by: "linus", agent: "linus", text: "stop" }), /Nobody does that for itself/);

  const soft = correct(p.now(), { by: "linus", agent: "ada", text: "Use the old login, not a new one." });
  assert.equal(soft.held, false);
  const [step] = stepsFor(p.look(), "ada");
  assert.equal(step.kind, "fix");
  assert.match(step.text, /Linus corrects you: Use the old login/);
  assert.equal(stepsFor(p.look(), "ada").length, 1, "the message and the correction are one step");
  p.say("ada", "Understood, the old one.", { replyTo: soft.id });
  p.run();
  assert.deepEqual(p.cases({ agent: "ada" }), [], "answered");

  const hard = correct(p.now(), { by: "human", agent: "ada", text: "Stop. Fix the test first.", hold: true, files: ["pages/a.test.js"] });
  assert.equal(hard.held, true);
  assert.equal(judgeEdit({ ...p.now(), agent: "ada", paths: ["pages/a.js"] }).ok, false);
  assert.equal(judgeEdit({ ...p.now(), agent: "ada", paths: ["pages/a.test.js"] }).ok, true, "the file it has to fix stays open");
  p.say("ada", "Ok.", { replyTo: hard.id });
  p.run();
  assert.equal(p.cases({ agent: "ada" }).length, 1, "a word doesn't end a hold");
  assert.throws(() => release(p.now(), { by: "ada", agent: "ada" }), /Only the user or Linus/);
  release(p.now(), { by: "linus", agent: "ada", text: "Good. Go on." });
  assert.equal(judgeEdit({ ...p.now(), agent: "ada", paths: ["pages/a.js"] }).ok, true);
  assert.throws(() => release(p.now(), { by: "linus", agent: "ada" }), /isn't on hold/);
});

test("what you let go isn't started again", (t) => {
  const p = team(t);
  NAMES.forEach((n) => p.here(n));
  p.sees("grace", p.say("ada", "@grace which page comes first?").id);
  p.clock.minutes(16);
  p.here("grace");
  for (let i = 0; i < 3; i++) p.end("grace");
  release(p.now(), { by: "human", agent: "grace" });
  p.clock.minutes(5);
  p.here("grace");
  const { said } = p.run();
  assert.deepEqual(said, []);
  assert.deepEqual(p.cases({ agent: "grace" }), []);
  assert.equal(judgeEdit({ ...p.now(), agent: "grace", paths: ["docs/a.md"] }).ok, true);
});

// ── two IDEs in circles ──────────────────────────────────────────────────────

test("two IDEs in circles are told once, then stopped until the delegator decides", (t) => {
  const p = team(t);
  NAMES.forEach((n) => p.here(n));
  let turn = 0;
  const chat = (n) => {
    for (let i = 0; i < n; i++) {
      p.clock.minutes(1);
      const [from, to] = turn++ % 2 ? ["ada", "grace"] : ["grace", "ada"];
      p.say(from, `LOGIN-2: no, I think it should be the other way (${turn})`, { to });
    }
  };
  chat(5);
  assert.equal(p.run().said.length, 0);
  chat(1);
  const [told] = p.run().said;
  assert.match(told.content, /Ada and Grace sent each other 6 messages about LOGIN-2, and no commit, delivery or decision came out of it\. One more message each/);
  chat(2);
  assert.equal(p.run().said.length, 0, "their last words");
  chat(1);
  const [up] = p.run().said;
  assert.deepEqual(up.metadata.to, ["linus"]);
  assert.throws(() => p.say("ada", "LOGIN-2: but I still think", { to: "grace" }), /went in circles about LOGIN-2, so this talk is stopped\. Linus decides/);
  assert.ok(p.say("ada", "PAGE-1: another matter", { to: "grace" }), "only this task");
  assert.ok(p.say("ada", "LOGIN-2: please decide", { to: "linus" }), "and everybody else can be asked");

  const s = p.look();
  const step = stepsFor(s, "linus").find((x) => x.decide);
  assert.equal(step.how.tool, "delegator_release");
  assert.throws(() => release(p.now(), { by: "linus", id: step.how.args.case }), /Say what you decided/);
  p.clock.minutes(1);
  release(p.now(), { by: "linus", id: step.how.args.case, text: "Ada builds it, Grace writes the text." });
  p.clock.minutes(1);
  assert.ok(p.say("ada", "LOGIN-2: starting", { to: "grace" }));
  assert.equal(p.run().said.length, 0, "it counts from the decision on");
});

test("messages that lead to something are not circles, and the delegator is no judge of its own talk", (t) => {
  const p = team(t, { repo: true });
  const sha = git(p.root, "rev-parse", "HEAD");
  NAMES.forEach((n) => p.here(n));
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "LOGIN-2", content: "build" });
  const talk = (a, b, n) => {
    for (let i = 0; i < n; i++) {
      p.clock.minutes(1);
      p.say(i % 2 ? a : b, `LOGIN-2: step ${i}`, { to: i % 2 ? b : a });
    }
  };
  talk("ada", "grace", 5);
  deliverAssignment({ ...p.now(), agent: "ada", taskId: "LOGIN-2", sha });
  talk("ada", "grace", 5);
  assert.equal(p.said("correction").length + p.run().said.length, 0, "a delivery in between");
  allow(p.now(), { by: "linus", agent: "ada", files: ["docs/x.md"] });
  for (let i = 0; i < 10; i++) {
    p.clock.minutes(1);
    p.say(i % 2 ? "ada" : "grace", `Another thing ${"x".repeat(i)}`, { to: i % 2 ? "grace" : "ada" });
  }
  assert.equal(p.run().said.length, 0, "without a task nobody knows whether it is one matter, so there is more time");
  p.say("human", "Go on like this.");
  talk("ada", "linus", 9);
  p.run();
  p.clock.minutes(1);
  talk("ada", "linus", 3);
  p.run();
  assert.deepEqual(p.said("escalation").map((m) => m.metadata.to), [["human"]]);
});

// ── things said once ─────────────────────────────────────────────────────────

test("the same task with two IDEs is a warning, once", (t) => {
  const p = team(t);
  NAMES.forEach((n) => p.here(n));
  for (const receiver of ["ada", "grace"]) assignTask({ ...p.now(), sender: "linus", receiver, taskId: "T1", content: "build" });
  p.run();
  p.run();
  const [warning, ...more] = p.said("warning");
  assert.equal(more.length, 0);
  assert.equal(warning.content, "Ada and Grace both have T1. Only one of them should build it, so take it back from the other.");
  assert.match(tell(p.look(), "linus").text, /both have T1[\s\S]*Do this: delegator_withdraw\(\{ sender: "linus", agent: "…", taskId: "T1"[^\n]*withdraw <name> --from=linus --task=T1/, "the delegator gets the way to do it with it");
});

test("a task is taken back by whoever gave it, the delegator or you, and its IDE is told while it works", (t) => {
  const p = team(t, { repo: true });
  const sha = git(p.root, "rev-parse", "HEAD");
  NAMES.forEach((n) => p.here(n));
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "T1", content: "Build the login page" });
  const mine = () => stepsFor(p.look(), "ada").map((x) => x.taskId);
  assert.deepEqual(mine(), ["T1"]);
  assert.throws(() => withdraw(p.now(), { by: "grace", agent: "ada", taskId: "T1" }), /Only the user or Linus can do that/);
  assert.throws(() => withdraw(p.now(), { by: "ada", agent: "ada", taskId: "T1" }), /Only the user or Linus can do that/);
  assert.throws(() => withdraw(p.now(), { by: "linus", agent: "ada", taskId: "T2" }), /Ada has no open task T2/);

  withdraw(p.now(), { by: "linus", agent: "Ada", taskId: "t1", text: "Grace does it now." });
  assert.deepEqual(mine(), [], "nothing waits for it any more");
  assert.match(tell(p.look(), "ada", { which: "urgent" }).text, /Linus wrote to you about T1:\nGrace does it now\./);
  assert.equal(tell(p.look(), "ada", { which: "awaited" }).text, null, "but it isn't worth a new turn");
  assignTask({ ...p.now(), sender: "linus", receiver: "grace", taskId: "T1", content: "Build the login page" });
  p.run();
  assert.equal(p.said("warning").length, 0, "one owner: nothing to warn about");

  // What is delivered is reviewed, not taken back.
  deliverAssignment({ ...p.now(), agent: "grace", taskId: "T1", sha });
  assert.throws(() => withdraw(p.now(), { by: "human", agent: "grace", taskId: "T1" }), /Grace has no open task T1/);
});

test("a blocked IDE asks once, whoever can help owes the answer, and then it goes on", (t) => {
  const p = team(t);
  NAMES.forEach((n) => p.here(n));
  assignTask({ ...p.now(), sender: "human", receiver: "ada", taskId: "T1", content: "Fix the total" });
  const report = (state, note) => reportTask({ ...p.now(), agent: "ada", taskId: "T1", state, note, key: `${state}:${note}` });
  const task = () => taskState(p.look(), p.look().work.find((a) => a.taskId === "T1"));
  report("started");
  p.clock.minutes(1);
  const { help } = report("blocked", "The sandbox doesn't let me commit.");
  assert.equal(help, "Linus got this as a question, so don't ask again. The answer comes with delegator_next.");
  assert.equal(report("blocked", "The sandbox doesn't let me commit.").help, undefined, "said twice, asked once");

  // Your delegator has it in front of it, with what it can do about it.
  const asked = p.messages().filter((m) => m.type === "question");
  assert.deepEqual(asked.map((m) => [m.sender, m.metadata.to, m.content]), [["ada", ["linus"], "T1 is blocked. The sandbox doesn't let me commit."]]);
  const [step] = stepsFor(p.look(), "linus");
  assert.match(stepText(p.look(), step), /^Ada waits for your answer: “T1 is blocked\. [^\n]*”\nIt can't go on without you\.[^\n]*delegator_watch[^\n]*delegator_allow[^\n]*delegator_withdraw[^\n]*\nDo this: delegator_reply/);
  assert.deepEqual([task().state, task().text, task().detail], ["waiting", "Blocked, waits for Linus", "The sandbox doesn't let me commit."]);
  assert.deepEqual(stepsFor(p.look(), "ada"), [], "nothing is late while it waits for help");

  // The answer is its next step, and it says when it goes on.
  p.clock.minutes(1);
  p.say("linus", "The user commits it for you. Deliver that commit.", { replyTo: asked[0].id });
  const [next, ...more] = stepsFor(p.look(), "ada");
  assert.equal(more.length, 0);
  assert.match(stepText(p.look(), next), /^Linus answered about T1: “The user commits it for you\. Deliver that commit\.” Go on with it/);
  assert.equal(tell(p.look(), "ada").text.match(/The user commits it/g).length, 1, "the answer isn't news as well");
  assert.deepEqual([task().state, task().text], ["waiting", "Has an answer, not started again yet"]);
  report("started", "again");
  assert.deepEqual(stepsFor(p.look(), "ada").map((x) => x.kind), ["work"]);
  assert.equal(task().state, "working");
});

test("what the user writes to a blocked IDE counts as help, whoever it had asked", (t) => {
  const p = team(t);
  NAMES.forEach((n) => p.here(n));
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "T1", content: "Fix the total" });
  const report = (state, note) => reportTask({ ...p.now(), agent: "ada", taskId: "T1", state, note, key: `${state}:${note}` });
  const task = () => taskState(p.look(), p.look().work.find((a) => a.taskId === "T1")).text;
  const mine = () => stepsFor(p.look(), "ada").map((x) => x.short);
  report("blocked", "The sandbox doesn't let me commit.");
  assert.equal(nextStep(p.look(), "ada").text, "Nothing waits for you. T1 is blocked and waits for an answer.");

  p.clock.minutes(1);
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "T2", content: "Write the page" });
  p.say("grace", "@ada how is it going?");
  assert.equal(task(), "Blocked, waits for Linus", "another task and a word from somebody else are no help");
  const said = p.say("human", "@ada I committed it for you. Go on.");
  assert.equal(task(), "Has an answer, not started again yet");
  assert.deepEqual(mine().filter((x) => /user|T1/.test(x)), ["answer the user", "go on with T1"]);
  p.say("ada", "Thanks.", { replyTo: said.id });
  const step = stepsFor(p.look(), "ada").find((x) => x.taskId === "T1");
  assert.match(step.text, /^The user wrote to you since T1 was blocked: “@ada I committed it for you\. Go on\.” Go on with it and say that you started, or what still blocks you\.$/);

  // It looks again and still can't: it waits, and nobody is asked twice.
  p.clock.minutes(1);
  assert.match(report("blocked", "The commit isn't on my branch.").help, /^Linus got this/);
  assert.equal(p.messages().filter((m) => m.metadata.blocked).length, 1);
  assert.equal(task(), "Blocked, waits for Linus");
  assert.equal(mine().includes("go on with T1"), false);
});

test("an answer to something it asked before it was blocked is no help with that", (t) => {
  const p = team(t);
  NAMES.forEach((n) => p.here(n));
  const before = p.say("ada", "Which colour do you want?", { to: "human", type: "question" });
  p.clock.minutes(1);
  assignTask({ ...p.now(), sender: "human", receiver: "ada", taskId: "T1", content: "Fix the total" });
  reportTask({ ...p.now(), agent: "ada", taskId: "T1", state: "blocked", note: "Which price is right?" });
  const task = () => taskState(p.look(), p.look().work.find((a) => a.taskId === "T1")).text;
  p.clock.minutes(1);
  p.say("human", "Blue.", { replyTo: before.id });
  assert.equal(task(), "Blocked, waits for Linus");
  assert.deepEqual(stepsFor(p.look(), "ada").map((x) => x.kind), ["answered"]);

  // What it asked afterwards can be about that, so the answer is.
  const after = p.say("ada", "Is it 3 or 4 euros?", { to: "human", type: "question" });
  p.clock.minutes(1);
  p.say("human", "3 euros.", { replyTo: after.id });
  assert.equal(task(), "Has an answer, not started again yet");
});

test("what blocks an IDE comes to you without a delegator, and is settled when it goes on or loses the task", (t) => {
  const p = team(t, { lead: "" });
  NAMES.forEach((n) => p.here(n));
  assignTask({ ...p.now(), sender: "human", receiver: "ada", taskId: "T1", content: "Fix the total" });
  const report = (state, note) => reportTask({ ...p.now(), agent: "ada", taskId: "T1", state, note, key: `${state}:${note}` });
  const yours = () => p.look().duties.filter((d) => d.who === "human").map((d) => d.taskId);
  const task = () => taskState(p.look(), p.look().work.find((a) => a.taskId === "T1"));
  assert.match(report("blocked", "Which price is right?").help, /^The user got this as a question/);
  assert.deepEqual(yours(), ["T1"]);
  assert.deepEqual([task().state, task().text], ["needs-you", "Blocked, needs you"]);
  // It found the answer itself.
  p.clock.minutes(1);
  report("started", "found it");
  assert.deepEqual(yours(), []);
  const asked = () => p.look().requests.findLast((r) => r.msg.metadata.blocked);
  assert.deepEqual(requestStates(p.look(), asked()).map((r) => r.text), ["Settled"]);

  // Blocked again, and asked with a question of its own before that.
  p.clock.minutes(1);
  p.say("ada", "@grace may I change the price list?", { taskId: "T1" });
  assert.match(report("blocked", "The price list isn't mine.").help, /^Grace got this/, "it has asked already");
  assert.deepEqual([task().state, task().text], ["waiting", "Blocked, waits for Grace"]);
  p.clock.minutes(1);
  p.say("grace", "Yes.", { replyTo: p.messages().at(-1).id });
  p.clock.minutes(1);
  assert.match(report("blocked", "The price list is locked.").help, /^The user got this/, "that answer didn't help: a new question");
  assert.deepEqual(yours(), ["T1"]);
  withdraw(p.now(), { by: "human", agent: "ada", taskId: "T1" });
  assert.deepEqual(yours(), [], "without the task there is nothing to help with");
});

test("work of an IDE that left the team isn't forgotten, and ends when somebody else has it", (t) => {
  const p = team(t);
  NAMES.forEach((n) => p.here(n));
  for (const taskId of ["T1", "T2"]) assignTask({ ...p.now(), sender: "linus", receiver: "grace", taskId, content: "Build the menu" });
  changeTeam({ ...p.ctx, change: { members: { grace: { remove: true } } } });
  p.run();
  p.run();
  assert.deepEqual(p.said("warning").map((m) => m.content).sort(), ["T1", "T2"].map((id) => `Grace left the team before it finished ${id}: “Build the menu”. Give it to somebody else.`));
  assert.match(tell(p.look(), "linus").text, /Do this: delegator_assign\(\{ sender: "linus", receiver: "…", taskId: "T[12]"/);
  const open = () => p.look().work.filter((a) => a.agent === "grace" && !a.superseded && a.state !== "cancelled").map((a) => [a.taskId, taskState(p.look(), a).text]);
  assert.deepEqual(open(), [["T2", "Nobody has it now"], ["T1", "Nobody has it now"]]);

  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "T1", content: "Build the menu" });
  p.run();
  assert.equal(p.said("warning").length, 2, "Ada has it, and Grace is gone: that isn't two");
  assert.throws(() => withdraw(p.now(), { by: "human", agent: "grace", taskId: "T1" }), /Grace has no open task T1/, "it was somebody here once");
  assert.throws(() => withdraw(p.now(), { by: "human", agent: "gracie", taskId: "T1" }), /Nobody here is called "gracie"/);
  withdraw(p.now(), { by: "human", agent: "grace", taskId: "T2" });
  assert.deepEqual(open(), []);
});

test("another model than you asked for keeps its files but doesn't lead, and you are told", (t) => {
  const p = team(t, { backup: "grace", agents: { linus: { model: "big" } } });
  noteWindow(p.ctx, { agent: "linus", session: "linus-1", turn: "working", model: "tiny-1" });
  p.run();
  assert.equal(activeLead(p.now().manifest, p.ctx).name, "grace");
  assert.match(p.said("warning")[0].content, /Linus should run big and is running tiny-1\. It keeps its files, but it doesn't lead or review/);
  assert.equal(judgeEdit({ ...p.now(), agent: "linus", paths: ["engine/a.js"] }).ok, true);
  noteWindow(p.ctx, { agent: "linus", session: "linus-1", turn: "working", model: "big-2" });
  assert.equal(activeLead(p.now().manifest, p.ctx).name, "linus");
});

test("ten programs notice the same thing at once, and it is said once", async (t) => {
  const project = makeProject(t, { manifest: { ...structuredClone(TEAM), leadership: { lead: "linus" }, supervision: { mode: "block", answerMinutes: 0.001, reviewMinutes: 0.001 } } });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir };
  rememberTeam(ctx);
  const q = postMessage({ ...ctx, manifest: project.manifest(), bus: project.bus() }, { from: "ada", text: "@grace hello?" });
  noteWindow(ctx, { agent: "grace", session: "g", turn: "working" });
  markSeen(ctx, { agent: "grace", ids: [q.id] });
  await new Promise((r) => setTimeout(r, 300));
  const script = `const { superviseOnce } = await import(${JSON.stringify(pathToFileURL(join(HERE, "..", "lib", "supervisor.mjs")).href)});
    superviseOnce({ repoRoot: ${JSON.stringify(project.root)}, storageDir: ${JSON.stringify(project.storageDir)} });`;
  await Promise.all(
    Array.from({ length: 10 }, () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "pipe"], env: childEnv() });
      let err = "";
      child.stderr.on("data", (d) => (err += d));
      child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(err))));
    })),
  );
  assert.equal(project.messages().filter((m) => m.metadata.kind === "correction").length, 1);
  assert.equal(readdirSync(join(project.root, ".delegator", "supervision", "cases")).filter((f) => f.endsWith(".tmp")).length, 0);
});

// ── the delegator's own rules ────────────────────────────────────────────────

test("the delegator can't accept work it hasn't checked; you can", (t) => {
  const p = team(t, { repo: true });
  const sha = git(p.root, "rev-parse", "HEAD");
  const shortSha = sha.slice(0, 7);
  const manifest = { ...p.now().manifest, checks: { verify: "npm test" } };
  const deliver = (taskId) => {
    assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId, content: "build" });
    deliverAssignment({ ...p.now(), agent: "ada", taskId, sha, tests: { result: "passed" } });
  };
  deliver("T1");
  const decide = (more) => decideDelivery({ ...p.now(), manifest, sender: "linus", taskId: "T1", agent: "ada", verdict: "accepted", ...more });
  assert.throws(() => decide({}), new RegExp(`Check it before you accept it: run npm test on commit ${shortSha}`));
  assert.throws(() => decide({ checked: "not checked" }), /Check it before/);
  const done = decide({ checked: { tool: "npm test", source: shortSha, result: "24 passed" } });
  assert.deepEqual(p.messages().find((m) => m.id === done.decisionId).metadata.checked, { tool: "npm test", source: shortSha, result: "24 passed" });
  deliver("T2");
  assert.ok(decide({ taskId: "T2", sender: "human" }), "your word is enough");
  deliver("T3");
  assert.ok(decide({ taskId: "T3", verdict: "changes_requested", content: "The title is wrong." }), "asking for changes needs no proof");
});

test("a review names the folder that has the commit, so the tests run on the right code", (t) => {
  const p = team(t, { repo: true, files: { "pages/a.js": "a\n" } });
  const folder = `${p.root}-ada`;
  git(p.root, "worktree", "add", "-q", "-b", "feat/ada", folder);
  atEnd(t, () => removeDir(folder));
  changeTeam({ ...p.ctx, change: { members: { ada: { worktree: folder } } } });
  writeFileSync(join(folder, "pages", "a.js"), "b\n");
  git(folder, "commit", "-qam", "b");
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "T1", content: "Change the page" });
  deliverAssignment({ ...p.now(), agent: "ada", taskId: "T1", sha: git(folder, "rev-parse", "HEAD"), tests: { result: "passed" } });
  const told = () => stepText(p.look(), stepsFor(p.look(), "linus")[0]);
  assert.ok(told().includes(`Your folder doesn't have that commit, so tests there say nothing about it. Run them in ${folder.replaceAll("\\", "/")}, Ada's folder.`), told());
  git(folder, "checkout", "-q", "--detach", "main");
  assert.match(told(), /Neither your folder nor Ada's is on that commit now\. Read it with git show, and ask Ada where to test it\./);
  git(p.root, "merge", "-q", "--ff-only", "feat/ada");
  assert.doesNotMatch(told(), /folder/, "it is in the folder where you are");
});

test("watch shows an IDE's work against its files", (t) => {
  const p = team(t, { repo: true, files: { "docs/x.md": "old\n", "pages/a.js": "a\n" } });
  p.here("ada");
  for (const path of ["docs/x.md", "pages/a.js", "todo.txt"]) {
    noteTouched(p.ctx, { agent: "ada", files: [{ path, before: contentKey(join(p.root, path)) }] });
    writeFileSync(join(p.root, path), "changed\n");
  }
  writeFileSync(join(p.root, "engine.txt"), "not ada's");
  const w = watchAgent(p.look(), "ada");
  assert.deepEqual(w.files, { own: ["pages/a.js"], somebodyElses: [{ path: "docs/x.md", owner: "Grace" }], nobodys: ["todo.txt"] });
  assert.equal(w.branch, "main");
  assert.equal(realPath(w.folder), realPath(p.root));
  allow(p.now(), { by: "linus", agent: "ada", files: ["docs/x.md"] });
  assert.match(renderWatch(watchAgent(p.look(), "ada"), { repoRoot: p.root }), /Not its files: docs\/x\.md \(Grace, allowed\)/);
});

// ── before a commit ──────────────────────────────────────────────────────────

test("a commit takes in only the IDE's own files, whatever the command looks like", (t) => {
  const p = team(t, { repo: true, files: { "pages/a.js": "a\n", "docs/x.md": "x\n", "notes.txt": "n\n" } });
  const write = (path, text) => p.write(path, text);
  write("pages/a.js", "a2\n");
  write("pages/new page.js", "new\n");
  write("docs/x.md", "x2\n");
  const judge = (command, agent = "ada", cwd = p.root) => judgeCommit({ ...p.now(), agent, cwd, command });
  const bad = (command, agent, cwd) => judge(command, agent, cwd)?.problems.map((x) => x.path) ?? null;

  assert.equal(bad("npm test"), null);
  assert.equal(bad("git status"), null);
  assert.equal(bad('echo "git commit -a"'), null, "a text about a commit is no commit");
  assert.deepEqual(bad('git add -A && git commit -m "all of it"'), ["docs/x.md"]);
  assert.deepEqual(bad('git add . ; git commit -m "all"'), ["docs/x.md"]);
  assert.deepEqual(bad('git commit -am "tracked"'), ["docs/x.md"]);
  assert.deepEqual(bad('git commit -a -m "docs and -- things"'), ["docs/x.md"]);
  assert.deepEqual(bad('git add pages && git commit -m "mine"'), []);
  assert.deepEqual(bad('git commit -m "mine" -- "pages/new page.js" pages/a.js'), []);
  assert.deepEqual(bad("git commit -m \"$(cat <<'EOF'\nfix: the \"login\" page -a\n\nit's done\nEOF\n)\" -- pages/a.js"), []);
  assert.deepEqual(bad("cd docs && git commit -am x"), ["docs/x.md"], "from another folder, still the whole project");
  assert.deepEqual(bad("git add x.md && git commit -m x", "ada", join(p.root, "docs")), ["docs/x.md"]);
  assert.deepEqual(bad('git add -A && git commit -m "x"', "grace"), ["pages/a.js", "pages/new page.js"]);

  // Staged by somebody else in the same folder: it would go along unseen.
  git(p.root, "add", "docs/x.md");
  assert.deepEqual(bad('git add pages && git commit -m "mine"'), ["docs/x.md"]);
  const text = refusal(judge('git add pages && git commit -m "mine"'), { ...p.now(), agent: "ada", what: "commit" });
  assert.match(text, /TheDelegator stopped this commit\.\ndocs\/x\.md is Grace's file\.\nCommit only your own files: git commit -m "…" -- pages\/a\.js "pages\/new page\.js"/);

  // Nobody's file, but Grace is working on it.
  git(p.root, "reset", "-q");
  noteTouched(p.ctx, { agent: "grace", files: [{ path: "notes.txt", before: contentKey(join(p.root, "notes.txt")) }] });
  write("notes.txt", "grace writes\n");
  assert.deepEqual(bad("git add notes.txt && git commit -m x"), ["notes.txt"]);
  assert.deepEqual(bad("git add notes.txt && git commit -m x", "grace"), []);

  allow(p.now(), { by: "human", agent: "ada", files: ["docs/x.md", "notes.txt"] });
  assert.deepEqual(bad("git commit -am x"), ["notes.txt"], "allowed in the lane, but still somebody's unfinished work");
});

// ── UP6-01: Multi-tier Pulse & SkyWake engine + Multi-PC node envelope ───────

test("Tier-2 pure-code wake discovers OpenCode HTTP, WorkBuddy JSONL session, and ZCode SQLite session without SSRF", async (t) => {
  const manifest = {
    ...structuredClone(TEAM),
    leadership: { lead: "linus", backup: "grace" },
    agents: {
      ...structuredClone(TEAM.agents),
      opencode: { role: "builder", branch: "feat/opencode", ide: "opencode", owns: ["oc/**"] },
      workbuddy: { role: "builder", branch: "feat/workbuddy", ide: "workbuddy", owns: ["wb/**"] },
      zcode: { role: "builder", branch: "feat/zcode", ide: "zcode", owns: ["zc/**"] },
    },
  };
  const project = makeProject(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest };

  // 1. OpenCode loopback HTTP wake succeeds; non-loopback serverUrl is rejected (no SSRF).
  noteWindow(ctx, { agent: "opencode", session: "ses_oc_123", turn: "idle", serverUrl: "http://127.0.0.1:4096" });
  const httpCalls = [];
  const ocRes = await wakeViaPureCode(ctx, {
    agent: "opencode",
    ide: "opencode",
    text: "Check delegator_next",
    fetchImpl: async (url, init) => {
      httpCalls.push({ url: String(url), body: JSON.parse(init.body) });
      return { ok: true, status: 204 };
    },
  });
  assert.equal(ocRes.ok, true);
  assert.equal(ocRes.connector, "opencode-http");
  assert.equal(httpCalls.length, 1);
  assert.equal(httpCalls[0].url, "http://127.0.0.1:4096/session/ses_oc_123/prompt_async");

  const evilCalls = [];
  const evilRes = await wakeViaPureCode(ctx, {
    agent: "opencode",
    ide: "opencode",
    serverUrl: "http://198.51.100.9:4096",
    text: "Check delegator_next",
    home: join(project.root, ".empty-home"),
    env: { PATH: "" },
    fetchImpl: async (url) => (evilCalls.push(url), { ok: true, status: 200 }),
  });
  assert.equal(evilCalls.length, 0, "never sends HTTP wake to a non-loopback address");
  assert.equal(evilRes.ok, false);

  // 2. WorkBuddy discovers project sessionId from ~/.workbuddy-ai/projects/<slug>/*.jsonl.
  const fakeHome = join(project.root, ".fake-home");
  const slug = project.root.replace(/[\\/:]+/g, "-");
  const wbFolder = join(fakeHome, ".workbuddy-ai", "projects", slug);
  mkdirSync(wbFolder, { recursive: true });
  writeFileSync(
    join(wbFolder, "sess.jsonl"),
    `${JSON.stringify({ cwd: project.root, sessionId: "wb_sess_777", timestamp: new Date().toISOString() })}\n`,
  );
  const fakeBinDir = join(fakeHome, "bin");
  mkdirSync(fakeBinDir, { recursive: true });
  const wbBin = join(fakeBinDir, process.platform === "win32" ? "codebuddy.exe" : "codebuddy");
  writeFileSync(wbBin, "stub");

  const spawned = [];
  const wbDry = await wakeViaPureCode(ctx, {
    agent: "workbuddy",
    ide: "workbuddy",
    text: "Wake WB",
    dryRun: true,
    home: fakeHome,
    env: { PATH: fakeBinDir, PATHEXT: ".exe;.cmd" },
  });
  assert.equal(wbDry.ok, true);
  assert.equal(wbDry.connector, "workbuddy-cli");
  assert.equal(wbDry.sessionId, "wb_sess_777");
  assert.equal(wbDry.sessionSource, "workbuddy-jsonl");

  // 3. ZCode discovers project sessionId from read-only SQLite db.sqlite + embedded zcode.cjs.
  const require = createRequire(import.meta.url);
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch {}
  if (DatabaseSync) {
    const zcDbDir = join(fakeHome, ".zcode", "cli", "db");
    mkdirSync(zcDbDir, { recursive: true });
    const dbPath = join(zcDbDir, "db.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE session (id TEXT, directory TEXT, owner_project_path TEXT)");
    db.prepare("INSERT INTO session (id, directory, owner_project_path) VALUES (?, ?, ?)").run("zc_sess_999", project.root, project.root);
    db.close();

    const zcScriptDir = join(fakeHome, "AppData", "Local", "Programs", "ZCode", "resources", "glm");
    mkdirSync(zcScriptDir, { recursive: true });
    writeFileSync(join(zcScriptDir, "zcode.cjs"), "/* stub */");

    const zcDry = await wakeViaPureCode(ctx, {
      agent: "zcode",
      ide: "zcode",
      text: "Wake ZC",
      dryRun: true,
      home: fakeHome,
      zcodeDb: dbPath,
      env: { PATH: "", LOCALAPPDATA: join(fakeHome, "AppData", "Local") },
    });
    assert.equal(zcDry.ok, true);
    assert.equal(zcDry.connector, "zcode-cjs");
    assert.equal(zcDry.sessionId, "zc_sess_999");
    assert.equal(zcDry.sessionSource, "zcode-sqlite");
    assert.equal(spawned.length, 0);
  }
});

test("SW20-04: SkyWake first; pure code only as the reserve; never a hidden copy while the window is open", async (t) => {
  const manifest = {
    ...structuredClone(TEAM),
    leadership: { lead: "linus", backup: "grace" },
    agents: {
      ...structuredClone(TEAM.agents),
      opencode: { role: "builder", branch: "feat/opencode", ide: "opencode", owns: ["oc/**"] },
      workbuddy: { role: "builder", branch: "feat/workbuddy", ide: "workbuddy", owns: ["wb/**"] },
    },
  };
  const project = makeProject(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest };

  // A fake WorkBuddy install/session so the pure-code reserve can be observed without starting anything.
  const fakeHome = join(project.root, ".sw20-home");
  const slug = project.root.replace(/[\\/:]+/g, "-");
  const wbFolder = join(fakeHome, ".workbuddy-ai", "projects", slug);
  mkdirSync(wbFolder, { recursive: true });
  writeFileSync(join(wbFolder, "sess.jsonl"), `${JSON.stringify({ cwd: project.root, sessionId: "wb_sess_20", timestamp: new Date().toISOString() })}\n`);
  const binDir = join(fakeHome, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, process.platform === "win32" ? "codebuddy.exe" : "codebuddy"), "stub");
  const spawned = [];
  const pureCodeOpts = {
    home: fakeHome,
    env: { PATH: binDir, PATHEXT: ".exe;.cmd", LOCALAPPDATA: join(fakeHome, "no-local"), APPDATA: join(fakeHome, "no-roam"), ProgramFiles: join(fakeHome, "no-prog") },
    spawnImpl: (command, args) => {
      spawned.push({ command, args });
      return pretendChild();
    },
  };

  // 1) SkyWake first for every IDE: success means pure code is never touched.
  const calls = [];
  const okEngine = pretendEngine({
    skywakeFly: async (_c, { agent, ide, mode }) => {
      calls.push({ agent, ide, mode });
      return { ok: true, sent: mode === "wake", flew: true, pointerFlown: true, way: "front", detail: "Wake line left the box", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", agent, ide, at: new Date().toISOString(), ms: 12 };
    },
  });
  const at = 1_900_000_000_000;
  const sent = await wake(ctx, "workbuddy", { engine: okEngine, now: at, dutyKey: "start:W1", taskId: "W1", assignmentId: "asg-1", dutyText: "finish W1", pureCodeOpts });
  assert.equal(sent.ok, true);
  assert.equal(sent.state, "sent");
  assert.equal(sent.tier, "skywake");
  assert.equal(sent.way, "front");
  assert.equal(sent.pointerFlown, true);
  assert.deepEqual(calls[0], { agent: "workbuddy", ide: "workbuddy", mode: "wake" });
  assert.equal(spawned.length, 0, "pure code is the reserve, not the first try");
  let rec = readWakeRecord(ctx, "workbuddy");
  assert.equal(rec.state, "sent");
  assert.equal(rec.ide, "workbuddy");
  assert.equal(rec.pc, "PC-TEST");
  assert.equal(rec.system, "windows");
  assert.equal(rec.way, "front");
  assert.equal(rec.reason, null);
  assert.equal(rec.tier, "skywake");
  assert.equal(rec.nextTryAt, new Date(at + 60_000).toISOString());

  // 2) Reasons that mean the window is open never start a hidden copy.
  for (const reason of ["user_active", "draft_waiting", "busy", "changed", "no_way", "not_in_front", "no_chat_box", "not_sent", "asks", "denied", "forbidden", "stopped", "failed", "screen_locked"]) {
    const engine = pretendEngine({ skywakeFly: async () => ({ ok: false, sent: false, reason, detail: `pretend ${reason}`, way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", flew: false, windowOpen: true }) });
    const res = await wake(ctx, "workbuddy", { engine, now: at + 1, dutyKey: `d:${reason}`, taskId: "W1", pureCodeOpts });
    assert.equal(res.ok, false);
    assert.equal(spawned.length, 0, `${reason} must never start a hidden --resume copy`);
    assert.equal(res.reason, reason);
    assert.equal(res.state, REASONS[reason].counts ? "failed" : "deferred");
  }

  // 3) window_closed -> the pure-code reserve is allowed (and really spawns its CLI).
  const closed = await wake(ctx, "workbuddy", { engine: pretendEngine({ skywakeFly: async () => ({ ok: false, sent: false, reason: "window_closed", detail: "No such window", way: null, tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: false }) }), now: at + 10, dutyKey: "closed:1", taskId: "W1", pureCodeOpts });
  assert.equal(closed.ok, true);
  assert.equal(closed.state, "sent");
  assert.equal(closed.tier, "pure-code");
  assert.equal(spawned.length, 1, "a closed window may fall back to the pure-code reserve");

  // 4) not_allowed with the window still open -> NO pure-code fallback.
  let windowOpen = true;
  const notAllowed = pretendEngine({
    skywakeFly: async () => ({ ok: false, sent: false, reason: "not_allowed", detail: "The system won't allow it", way: null, tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen }),
  });
  const blocked = await wake(ctx, "workbuddy", { engine: notAllowed, now: at + 20, dutyKey: "na:open", taskId: "W1", pureCodeOpts });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "not_allowed");
  assert.equal(spawned.length, 1, "not_allowed with an open window must not start a hidden copy");

  // 5) not_allowed and windowOpen === false -> pure-code reserve allowed.
  windowOpen = false;
  const allowed = await wake(ctx, "workbuddy", { engine: notAllowed, now: at + 30, dutyKey: "na:closed", taskId: "W1", pureCodeOpts });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.tier, "pure-code");
  assert.equal(spawned.length, 2);

  // 6) pure-code mode: no SkyWake wake, and no CLI while the window is open.
  setWakeMode({ ...ctx, agent: "workbuddy", mode: "pure-code" });
  const pureLookOpen = pretendEngine({
    skywakeFly: async (_c, { mode }) =>
      mode === "look"
        ? { ok: true, sent: false, flew: false, way: "direct", detail: "Window is open", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true }
        : { ok: false, sent: false, reason: "not_allowed", detail: "pure-code mode must not wake", way: null, tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true },
  });
  const pureBlocked = await wake(ctx, "workbuddy", { engine: pureLookOpen, now: at + 40, dutyKey: "pc:open", taskId: "W1", pureCodeOpts });
  assert.equal(pureBlocked.ok, false);
  assert.equal(pureBlocked.reason, "not_allowed");
  assert.match(pureBlocked.detail, /window is open|Code only/i);
  assert.equal(spawned.length, 2, "Code only never starts a hidden copy while the window is open");

  // 7) pure-code mode with a closed window does start the reserve.
  const pureLookClosed = pretendEngine({
    skywakeFly: async () => ({ ok: false, sent: false, reason: "window_closed", detail: "No such window", way: null, tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: false }),
  });
  const pureOk = await wake(ctx, "workbuddy", { engine: pureLookClosed, now: at + 50, dutyKey: "pc:closed", taskId: "W1", pureCodeOpts });
  assert.equal(pureOk.ok, true);
  assert.equal(pureOk.tier, "pure-code");
  assert.equal(spawned.length, 3);

  // 8) OpenCode's own local server may take the message directly, reaching the visible window.
  noteWindow(ctx, { agent: "opencode", session: "ses_sw20", turn: "idle", serverUrl: "http://127.0.0.1:4096" });
  const httpCalls = [];
  let opencodeSpawn = 0;
  const ocEngine = pretendEngine({ skywakeFly: async () => ({ ok: false, sent: false, reason: "user_active", detail: "You are using the window", way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true }) });
  const ocPureOpts = {
    home: join(project.root, ".no-home-oc"),
    env: { PATH: "" },
    fetchImpl: async (url, init) => (httpCalls.push({ url: String(url), body: JSON.parse(init.body) }), { ok: true, status: 204 }),
    spawnImpl: () => {
      opencodeSpawn++;
      return pretendChild();
    },
  };
  const ocRes = await wake(ctx, "opencode", { engine: ocEngine, now: at + 60, dutyKey: "oc:1", taskId: "O1", pureCodeOpts: ocPureOpts });
  assert.equal(ocRes.ok, true, "OpenCode local server takes the message directly");
  assert.equal(ocRes.tier, "pure-code");
  assert.match(String(ocRes.way), /opencode-http/);
  assert.equal(httpCalls.length, 1);
  assert.equal(httpCalls[0].url, "http://127.0.0.1:4096/session/ses_sw20/prompt_async");
  assert.equal(opencodeSpawn, 0, "the local server route never falls back to a hidden CLI process");

  // 9) Codex takes the same way as all others: SkyWake first; wakeCodex only as reserve when closed with permission.
  const codexCalls = [];
  const codexManifest = { ...manifest, agents: { ...manifest.agents, codex: { role: "builder", branch: "feat/codex", ide: "codex", owns: ["cx/**"] } } };
  grantConsent({ ...ctx, agent: "codex", connector: CODEX_CONNECTOR, threadId: "thread-codex" });
  const codexStarts = [];
  const fakeConnect = () => Object.assign(new EventEmitter(), { startTurn: async (req) => (codexStarts.push(req), { turnId: "cx-1" }), close: async () => {} });
  const codexOpenEngine = pretendEngine({
    skywakeFly: async (_c, opts) => {
      codexCalls.push(opts.mode);
      return { ok: true, sent: true, flew: true, pointerFlown: true, way: "direct", detail: "Wake line left the box", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true };
    },
  });
  const codexOpenRes = await wake({ ...ctx, manifest: codexManifest }, "codex", { engine: codexOpenEngine, connect: fakeConnect, now: at + 70 });
  assert.equal(codexOpenRes.ok, true);
  assert.equal(codexOpenRes.tier, "skywake");
  assert.deepEqual(codexCalls, ["wake"], "Codex tries SkyWake first when its window is open");
  assert.equal(codexStarts.length, 0, "wakeCodex is not called while Codex's window is open");

  const codexClosedEngine = pretendEngine({
    skywakeFly: async (_c, opts) => {
      codexCalls.push(opts.mode);
      return { ok: false, sent: false, reason: "window_closed", detail: "No Codex window", way: null, tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: false };
    },
  });
  const codexRes = await wake({ ...ctx, manifest: codexManifest }, "codex", { engine: codexClosedEngine, connect: fakeConnect, now: at + 80 });
  assert.equal(codexRes.ok, true);
  assert.equal(codexRes.state, "sent");
  assert.equal(codexRes.turnId, "cx-1");
  assert.equal(codexRes.connector, CODEX_CONNECTOR);
  assert.equal(codexStarts.length, 1, "wakeCodex runs as reserve when windowOpen === false and permission was granted");
});

test("SW20-04: the lock holds only while one try runs and is always released; busy means try again soon", async (t) => {
  const manifest = {
    ...structuredClone(TEAM),
    leadership: { lead: "linus", backup: "grace" },
    agents: { ...structuredClone(TEAM.agents), opencode: { role: "builder", branch: "feat/opencode", ide: "opencode", owns: ["oc/**"] } },
  };
  const project = makeProject(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest };
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let calls = 0;
  const slow = pretendEngine({
    skywakeFly: async (_c, { mode }) => {
      if (mode !== "wake") return { ok: true, sent: false, flew: false, way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST" };
      calls++;
      await gate;
      return { ok: true, sent: true, flew: true, pointerFlown: true, way: "direct", detail: "sent", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST" };
    },
  });
  const first = wake(ctx, "opencode", { engine: slow, now: 1_900_000_000_000 });
  await new Promise((resolve) => setTimeout(resolve, 15));
  const second = await wake(ctx, "opencode", { engine: slow, now: 1_900_000_000_001 });
  assert.equal(second.ok, false);
  assert.equal(second.reason, "busy");
  assert.equal(second.state, "deferred");
  assert.equal(second.busy, true);
  assert.equal(second.nextTryAt, new Date(1_900_000_000_001 + DEFERRED_RETRY_MS.busy).toISOString(), "busy means try again after two minutes");
  assert.equal(calls, 1, "the second call did not start another try");
  assert.equal(readWakeRecord(ctx, "opencode"), null, "busy writes no record while the first try is still running");
  release();
  const done = await first;
  assert.equal(done.ok, true);
  assert.equal(done.state, "sent");
  // The lock is released as soon as the try ends, not after an hour.
  const third = await wake(ctx, "opencode", { engine: pretendEngine(), now: 1_900_000_000_500 });
  assert.equal(third.ok, true);
  assert.equal(third.state, "sent");
  // An engine busy reason is a deferral, not a failed try, and schedules the next look.
  const busyEngine = pretendEngine({ skywakeFly: async () => ({ ok: false, sent: false, reason: "busy", detail: "Another IDE is flying", way: null, tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST" }) });
  const busy = await wake(ctx, "opencode", { engine: busyEngine, now: 1_900_000_100_000, dutyKey: "busy:1", taskId: "T1" });
  assert.equal(busy.ok, false);
  assert.equal(busy.reason, "busy");
  assert.equal(busy.state, "deferred");
  assert.equal(busy.nextTryAt, new Date(1_900_000_100_000 + DEFERRED_RETRY_MS.busy).toISOString(), "busy waits two minutes");
  const rec = readWakeRecord(ctx, "opencode");
  assert.equal(rec.failedTries, 0, "busy does not count as a failed try");
});

test("SW20-04: tries follow 1, 2, 5, 10 then every 15 minutes; one warning after 3 failures; the schedule survives a restart", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" } } });
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "W1", content: "Wake schedule task" });
  const engine = pretendEngine({
    skywakeFly: async () => ({ ok: false, sent: false, reason: "no_chat_box", detail: "Its chat box wasn't found", way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", flew: false, windowOpen: true }),
  });
  const t0 = Date.now() + 60_000;
  const run = (at) => pulseIdleAgents({ ...p.now(), now: at, graceMs: 15_000, engine });

  const first = await run(t0);
  assert.equal(first.woken.length, 1);
  let rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.state, "failed");
  assert.equal(rec.reason, "no_chat_box");
  assert.equal(rec.tries, 1);
  assert.equal(rec.failedTries, 1);
  assert.equal(rec.nextTryAt, new Date(t0 + WAKE_SCHEDULE_MS[0]).toISOString(), "first retry after 1 minute");
  assert.equal(p.said("warning").length, 0, "one failure is not a warning yet");

  // Restart proof: a new call (only the files are shared) waits for nextTryAt.
  const early = await run(t0 + 59_999);
  assert.equal(early.woken.length, 0, "the nextTryAt in the wake record is respected across restart");
  assert.equal(readWakeRecord(p.ctx, "ada").tries, 1);

  // Second try after 2 more minutes (1, 2, ...).
  const second = await run(t0 + WAKE_SCHEDULE_MS[0]);
  assert.equal(second.woken.length, 1);
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.tries, 2);
  assert.equal(rec.failedTries, 2);
  assert.equal(rec.nextTryAt, new Date(t0 + 60_000 + WAKE_SCHEDULE_MS[1]).toISOString(), "second retry after 2 minutes");

  // Third try after 5 more minutes: the third failed try writes ONE warning.
  const thirdAt = t0 + 60_000 + WAKE_SCHEDULE_MS[1];
  const third = await run(thirdAt);
  assert.equal(third.woken.length, 1);
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.tries, 3);
  assert.equal(rec.failedTries, 3);
  assert.equal(rec.nextTryAt, new Date(thirdAt + WAKE_SCHEDULE_MS[2]).toISOString(), "third retry after 5 minutes");
  const warnings = p.said("warning");
  assert.equal(warnings.length, 1, "one warning after 3 failed tries");
  assert.match(warnings[0].content, /ada/i);
  assert.match(warnings[0].content, /Its chat box wasn't found/);
  assert.match(warnings[0].content, /Open its chat/);
  assert.equal(warnings[0].metadata.kind, "warning");

  // Still open: tries continue after 5, 10 and then every 15 minutes; warning stays one.
  const fourthAt = thirdAt + WAKE_SCHEDULE_MS[2];
  assert.equal((await run(fourthAt - 1)).woken.length, 0);
  assert.equal((await run(fourthAt)).woken.length, 1);
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.tries, 4);
  assert.equal(rec.nextTryAt, new Date(fourthAt + WAKE_SCHEDULE_MS[3]).toISOString(), "fourth retry after 10 minutes");
  assert.equal(p.said("warning").length, 1, "no warning per try");
  const fifthAt = fourthAt + WAKE_SCHEDULE_MS[3];
  assert.equal((await run(fifthAt - 1)).woken.length, 0);
  assert.equal((await run(fifthAt)).woken.length, 1);
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.tries, 5);
  assert.equal(rec.nextTryAt, new Date(fifthAt + WAKE_SCHEDULE_MS[4]).toISOString(), "fifth retry every 15 minutes");
  assert.equal(p.said("warning").length, 1);
  const sixthAt = fifthAt + WAKE_SCHEDULE_MS[4];
  assert.equal((await run(sixthAt)).woken.length, 1);
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.tries, 6);
  assert.equal(rec.nextTryAt, new Date(sixthAt + WAKE_SCHEDULE_MS[4]).toISOString(), "and every 15 minutes while the task is open");
  assert.equal(p.said("warning").length, 1, "still one warning for this task");
  assert.equal(wakeRetryDelayMs(1), 60_000);
  assert.equal(wakeRetryDelayMs(2), 120_000);
  assert.equal(wakeRetryDelayMs(3), 300_000);
  assert.equal(wakeRetryDelayMs(4), 600_000);
  assert.equal(wakeRetryDelayMs(5), 900_000);
  assert.equal(wakeRetryDelayMs(99), 900_000);
});

test("SW20-04: non-counting reasons wait (user_active 1m, busy/draft_waiting 2m, screen_locked 5m); off stays off", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" } } });
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "W1", content: "Non-counting reasons task" });
  let result = { ok: false, sent: false, reason: "user_active", detail: "You are using that window", way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true };
  const engine = pretendEngine({ skywakeFly: async () => ({ ...result }) });
  const t0 = Date.now() + 60_000;
  const run = (at) => pulseIdleAgents({ ...p.now(), now: at, graceMs: 15_000, engine });

  // user_active: not a failure and not a try; waits one minute.
  await run(t0);
  let rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.state, "deferred");
  assert.equal(rec.reason, "user_active");
  assert.equal(rec.failedTries, 0);
  assert.equal(rec.tries, 0, "a deferral is no try");
  assert.equal(rec.nextTryAt, new Date(t0 + DEFERRED_RETRY_MS.user_active).toISOString(), "user_active waits one minute");
  assert.equal((await run(t0 + 1_000)).woken.length, 0, "not at the next pulse: one minute");
  assert.equal((await run(t0 + 59_999)).woken.length, 0);
  assert.equal((await run(t0 + 60_000)).woken.length, 1, "looks again after one minute");
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.tries, 0, "still no try counted");
  assert.equal(rec.failedTries, 0);
  assert.equal(rec.nextTryAt, new Date(t0 + 60_000 + DEFERRED_RETRY_MS.user_active).toISOString());

  // draft_waiting and busy: deferred, wait two minutes, no failure count and no try.
  for (const reason of ["draft_waiting", "busy"]) {
    const prevAt = Date.parse(readWakeRecord(p.ctx, "ada").nextTryAt);
    result = { ...result, reason };
    await run(prevAt);
    rec = readWakeRecord(p.ctx, "ada");
    assert.equal(rec.reason, reason);
    assert.equal(rec.state, "deferred");
    assert.equal(rec.failedTries, 0);
    assert.equal(rec.tries, 0, `${reason} is no try`);
    assert.equal(rec.nextTryAt, new Date(prevAt + DEFERRED_RETRY_MS[reason]).toISOString(), `${reason} waits two minutes`);
  }

  // screen_locked: not a failed try, retried after 5 minutes.
  result = { ...result, reason: "screen_locked", detail: "The screen is locked" };
  const lockedAt = Date.parse(readWakeRecord(p.ctx, "ada").nextTryAt);
  await run(lockedAt);
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.state, "deferred");
  assert.equal(rec.reason, "screen_locked");
  assert.equal(rec.failedTries, 0);
  assert.equal(rec.tries, 0);
  assert.equal(rec.nextTryAt, new Date(lockedAt + 5 * 60_000).toISOString());
  assert.equal((await run(lockedAt + 5 * 60_000 - 1)).woken.length, 0, "locked screen waits five minutes");
  assert.equal((await run(lockedAt + 5 * 60_000)).woken.length, 1);
  assert.equal(p.said("warning").length, 0, "non-counting reasons never warn");

  // Explicit Manual only: no automatic wake now matter what.
  setWakeMode({ ...p.ctx, agent: "ada", mode: "off" });
  result = { ...result, reason: "no_chat_box", detail: "Its chat box wasn't found" };
  const offRun = await run(t0 + 30 * 60_000);
  assert.equal(offRun.woken.length, 0, "off stays off for the Pulse Watchdog");
  assert.equal(canWake(p.ctx, "ada"), false);
  await assert.rejects(wake({ ...p.now() }, "ada", { engine }), /haven't allowed/);
  assert.equal((await run(t0 + 60 * 60_000)).woken.length, 0);
});

test("SW20-04: a non-counting reason that blocks one task for half an hour tells the user once, with the try's own sentence and help from REASONS", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" } } });
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "W1", content: "Blocked wake task" });
  let result = { ok: false, sent: false, reason: "draft_waiting", detail: "Half-written text is in its chat box", way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", flew: false, windowOpen: true };
  const engine = pretendEngine({ skywakeFly: async () => ({ ...result }) });
  const t0 = Date.now() + 60_000;
  const run = (at) => pulseIdleAgents({ ...p.now(), now: at, graceMs: 15_000, engine });

  // The first deferral starts the clock; it is not a failure and nobody is told yet.
  await run(t0);
  let rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.state, "deferred");
  assert.equal(rec.reason, "draft_waiting");
  assert.equal(rec.failedTries, 0);
  assert.equal(rec.blockedSince, new Date(t0).toISOString(), "the clock starts with the first deferral for this duty");
  assert.equal(rec.blockedWarnedAt, null);
  assert.equal(p.said("warning").length, 0);

  // The same reason for the same task: the clock lives in the wake record.
  await run(t0 + 10 * 60_000);
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.blockedSince, new Date(t0).toISOString());
  assert.equal(p.said("warning").length, 0);
  await run(t0 + 28 * 60_000);
  assert.equal(p.said("warning").length, 0);
  await run(t0 + 30 * 60_000 - 1);
  assert.equal(p.said("warning").length, 0, "just under half an hour is still quiet");

  // At half an hour: ONE message to the user, with the try's own sentence and what helps.
  await run(t0 + 30 * 60_000);
  let warnings = p.said("warning");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].content, /W1/);
  assert.ok(warnings[0].content.includes("Half-written text is in its chat box"), "the user reads the try's own sentence");
  assert.equal(warnings[0].content.includes(REASONS.draft_waiting.say), false, "not the general words when the try has its own");
  assert.ok(warnings[0].content.includes(REASONS.draft_waiting.help), "and what helps");
  assert.equal(warnings[0].metadata.kind, "warning");
  assert.equal(warnings[0].metadata.agent, "ada");
  assert.equal(warnings[0].metadata.reason, "draft_waiting");
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.blockedWarnedAt, new Date(t0 + 30 * 60_000).toISOString());
  assert.equal(rec.failedTries, 0, "still not counted as a failed try");

  // Still the same reason: never a second message.
  await run(t0 + 35 * 60_000);
  await run(t0 + 50 * 60_000);
  assert.equal(p.said("warning").length, 1, "once per blocked task and reason, not every look");

  // A different non-counting reason starts its own clock and may tell once.
  result = { ...result, reason: "busy", detail: "It is working right now" };
  const busyAt = t0 + 52 * 60_000;
  await run(busyAt);
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.blockedSince, new Date(busyAt).toISOString(), "a new reason starts a new clock");
  assert.equal(rec.blockedWarnedAt, null);
  assert.equal(rec.failedTries, 0, "busy is still not a failure");
  assert.equal(p.said("warning").length, 1);
  await run(busyAt + 30 * 60_000);
  warnings = p.said("warning");
  assert.equal(warnings.length, 2);
  assert.ok(warnings[1].content.includes("It is working right now"));
  assert.equal(warnings[1].content.includes(REASONS.busy.say), false);
  assert.ok(warnings[1].content.includes(REASONS.busy.help));

  // A sent wake ends the block: the clock is cleared and a later block starts fresh.
  result = { ok: true, sent: true, flew: true, pointerFlown: true, reason: null, detail: "Wake line left the box", way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true };
  const sentAt = busyAt + 32 * 60_000;
  await run(sentAt);
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.state, "sent");
  assert.equal(rec.blockedSince, null, "a sent wake clears the block clock");
  assert.equal(rec.blockedWarnedAt, null);
  result = { ...result, ok: false, sent: false, reason: "user_active", detail: "The user is typing in that window; nothing was typed." };
  // The next look waits for the sent wake's own retry time (deferrals were no tries, so this is try 1: one minute).
  const againAt = sentAt + WAKE_SCHEDULE_MS[0];
  await run(againAt);
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.state, "deferred");
  assert.equal(rec.reason, "user_active");
  assert.equal(rec.blockedSince, new Date(againAt).toISOString());
  assert.equal(rec.blockedWarnedAt, null);
  assert.equal(p.said("warning").length, 2);
  await run(againAt + 30 * 60_000);
  warnings = p.said("warning");
  assert.equal(warnings.length, 3);
  assert.ok(warnings[2].content.includes("The user is typing in that window; nothing was typed"));
  assert.equal(warnings[2].content.includes(REASONS.user_active.say), false);
});

test("SW20-12: a wake warning uses the try's own detail, and names a correction in plain words instead of its case key", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" }, linus: { label: "Grok" } } });
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
  // A correction with no task: its dutyKey is a case key like ada~told-<hex>.1.
  const { case: caseId } = correct(p.now(), { by: "linus", agent: "ada", text: "Do the header first." });
  const top = stepsFor(p.look(), "ada")[0];
  assert.equal(top.id, caseId, "the correction is what waits");
  assert.equal(top.taskId, null);
  const t0 = Date.now() + 60_000;
  writeWakeRecord(p.ctx, "ada", {
    dutyKey: caseId,
    taskId: null,
    state: "failed",
    reason: "failed",
    detail: "an older try",
    sentAt: new Date(t0 - 120_000).toISOString(),
    nextTryAt: new Date(t0 - 1000).toISOString(),
    tries: 2,
    failedTries: 2,
  });
  const detail = "This program doesn't respond. Close it and open it again.";
  const engine = pretendEngine({
    skywakeFly: async () => ({ ok: false, sent: false, reason: "failed", detail, way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", flew: false, windowOpen: true }),
  });
  const run = await pulseIdleAgents({ ...p.now(), now: t0, graceMs: 15_000, engine });
  assert.equal(run.warned.length, 1);
  const warnings = p.said("warning");
  assert.equal(warnings.length, 1);
  const text = warnings[0].content;
  assert.match(text, /still has a correction from Grok waiting/);
  assert.equal(text.includes(caseId), false, "the case key names nothing to the user");
  assert.ok(text.includes("This program doesn't respond. Close it and open it again"), "the try's own sentence, not the general words");
  assert.equal(text.includes(REASONS.failed.say), false, "the general reason words stay out when the try has a detail");
  assert.ok(text.includes(REASONS.failed.help), "and what helps still follows");
});

test("SW20-12: a wake warning names a question from the one who asked, and prints a multi-sentence detail once", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" }, grace: { label: "Antigravity" } } });
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
  const asked = p.say("grace", "Which colour should the header be?", { to: ["ada"], type: "question" });
  const top = stepsFor(p.look(), "ada")[0];
  assert.equal(top.id, `answer:${asked.id}`, "the question waits for an answer");
  assert.equal(top.taskId, null);
  const t0 = Date.now() + 60_000;
  writeWakeRecord(p.ctx, "ada", {
    dutyKey: top.id,
    taskId: null,
    state: "failed",
    reason: "failed",
    detail: "an older try",
    sentAt: new Date(t0 - 120_000).toISOString(),
    nextTryAt: new Date(t0 - 1000).toISOString(),
    tries: 2,
    failedTries: 2,
  });
  const detail = "ZCode has another project open. Nothing was typed into that chat. Open thedelegator in it.";
  const engine = pretendEngine({
    skywakeFly: async () => ({ ok: false, sent: false, reason: "no_chat_box", detail, way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", flew: false, windowOpen: true }),
  });
  const run = await pulseIdleAgents({ ...p.now(), now: t0, graceMs: 15_000, engine });
  assert.equal(run.warned.length, 1);
  const warning = p.said("warning")[0].content;
  assert.match(warning, /still has a question from Antigravity waiting/);
  assert.equal(warning.includes(`answer:${asked.id}`), false, "no message key in the user's sentence");
  const said = detail.replace(/\.$/, "");
  assert.ok(warning.includes(said), "the try's own multi-sentence detail is there whole");
  assert.ok(warning.includes(`${said}).`), "and closed with one full stop, not two");
  assert.equal(warning.includes(`${said}..`), false, "no doubled full stop after it");
  assert.equal(warning.includes(REASONS.no_chat_box.say), false);
  assert.ok(warning.includes(REASONS.no_chat_box.help));
});

test("SW20-12: a warning for a record without a detail keeps the general words from REASONS", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" } } });
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "W1", content: "No detail task" });
  const top = stepsFor(p.look(), "ada")[0];
  const t0 = Date.now() + 60_000;
  writeWakeRecord(p.ctx, "ada", {
    dutyKey: top.id,
    taskId: "W1",
    state: "failed",
    reason: "failed",
    detail: "",
    sentAt: new Date(t0 - 120_000).toISOString(),
    nextTryAt: new Date(t0 - 1000).toISOString(),
    tries: 3,
    failedTries: 3,
  });
  assert.equal(readWakeRecord(p.ctx, "ada").detail, "", "the seeded record has no detail");
  const failed = await pulseIdleAgents({ ...p.now(), now: t0, graceMs: 15_000, wakeImpl: async () => ({ ok: false, state: "failed", reason: "failed" }) });
  assert.equal(failed.warned.length, 1);
  let warning = p.said("warning")[0];
  assert.match(warning.content, /W1/);
  assert.ok(warning.content.includes(REASONS.failed.say), "without a detail the general words stay");
  assert.ok(warning.content.includes(REASONS.failed.help));

  // The same for a held (deferred) task with no detail: its general reason words stay.
  writeWakeRecord(p.ctx, "ada", {
    dutyKey: top.id,
    taskId: "W1",
    state: "deferred",
    reason: "busy",
    detail: "",
    blockedSince: new Date(t0 - 31 * 60_000).toISOString(),
    blockedWarnedAt: null,
    warnedAt: null,
    sentAt: new Date(t0 - 1000).toISOString(),
    nextTryAt: new Date(t0 - 500).toISOString(),
    tries: 0,
    failedTries: 0,
  });
  const held = await pulseIdleAgents({ ...p.now(), now: t0, graceMs: 15_000, wakeImpl: async () => ({ ok: false, state: "deferred", reason: "busy" }) });
  assert.equal(held.warned.length, 1);
  const all = p.said("warning");
  assert.equal(all.length, 2);
  warning = all[1];
  assert.match(warning.content, /still has W1 waiting: SkyWake hasn't woken it for 31 minutes/);
  assert.ok(warning.content.includes(REASONS.busy.say), "without a detail the general reason words stay");
  assert.ok(warning.content.includes(REASONS.busy.help));
});

test("SW20-04: a deferral is not a try; busy waits two minutes and the first real failure still retries after one minute", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" } } });
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "W1", content: "Deferrals are not tries" });
  let result = { ok: false, sent: false, reason: "busy", detail: "It is working right now", way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true };
  const engine = pretendEngine({ skywakeFly: async () => ({ ...result }) });
  const t0 = Date.now() + 60_000;
  const run = (at) => pulseIdleAgents({ ...p.now(), now: at, graceMs: 15_000, engine });

  // Three busy looks: deferrals do not raise the try count.
  await run(t0);
  await run(t0 + 2 * 60_000);
  await run(t0 + 4 * 60_000);
  let rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.state, "deferred");
  assert.equal(rec.reason, "busy");
  assert.equal(rec.tries, 0, "deferrals are not tries");
  assert.equal(rec.failedTries, 0);
  assert.equal(rec.nextTryAt, new Date(t0 + 6 * 60_000).toISOString(), "each busy look waits two minutes");

  // The first try that counts takes try 1 and retries after one minute, not fifteen.
  result = { ...result, reason: "no_chat_box", detail: "Its chat box wasn't found" };
  const failAt = t0 + 6 * 60_000;
  await run(failAt);
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.state, "failed");
  assert.equal(rec.tries, 1);
  assert.equal(rec.failedTries, 1);
  assert.equal(rec.nextTryAt, new Date(failAt + WAKE_SCHEDULE_MS[0]).toISOString(), "first real retry after one minute");

  // A sent wake is a try too.
  result = { ok: true, sent: true, flew: true, pointerFlown: true, reason: null, detail: "Wake line left the box", way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true };
  const sentAt = failAt + WAKE_SCHEDULE_MS[0];
  await run(sentAt);
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.state, "sent");
  assert.equal(rec.tries, 2, "a sent wake counts as a try");
  assert.equal(rec.nextTryAt, new Date(sentAt + WAKE_SCHEDULE_MS[1]).toISOString(), "second try waits two minutes");

  // Deferrals after that leave the try count where it was.
  result = { ...result, ok: false, sent: false, reason: "busy", detail: "Working again" };
  const laterAt = sentAt + WAKE_SCHEDULE_MS[1];
  await run(laterAt);
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.state, "deferred");
  assert.equal(rec.tries, 2, "a deferral does not raise the try count");
  assert.equal(rec.nextTryAt, new Date(laterAt + DEFERRED_RETRY_MS.busy).toISOString());
});

test("SW20-04: sentAt is when the flight reports the line sent, so nothing before it counts as an answer", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" } } });
  const ctx = { ...p.now() };
  const t0 = 1_900_000_000_000;
  let flightAt = t0 + 30_000;
  const engine = pretendEngine({
    skywakeFly: async () => ({ ok: true, sent: true, flew: true, pointerFlown: true, reason: null, detail: "Wake line left the box", way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", at: new Date(flightAt).toISOString(), windowOpen: true }),
  });

  // 1) The pulse starts at t0; the flight reports the line left 30 seconds later.
  const first = await wake(ctx, "ada", { engine, now: t0, dutyKey: "d:at1", taskId: "W1" });
  assert.equal(first.state, "sent");
  assert.equal(first.at, new Date(flightAt).toISOString());
  let rec = readWakeRecord(ctx, "ada");
  assert.equal(rec.sentAt, new Date(flightAt).toISOString(), "sentAt is the flight's at, not the pulse start");
  assert.equal(rec.nextTryAt, new Date(flightAt + WAKE_SCHEDULE_MS[0]).toISOString(), "the retry schedule starts when the line was sent");

  // A sight of the task between pulse start and the real sent time is no proof.
  markSeen(ctx, { agent: "ada", ids: [rec.dutyKey], now: t0 + 10_000 });
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "working", now: t0 + 15_000 });
  assert.equal(verifyPendingWakes(ctx, { now: t0 + 40_000 }).length, 0, "nothing before the line was sent counts");
  assert.equal(readWakeRecord(ctx, "ada").state, "sent");

  // 2) Seeing the duty after the reported sent time does verify it.
  const secondAt = t0 + 60_000;
  flightAt = secondAt + 30_000;
  const second = await wake(ctx, "ada", { engine, now: secondAt, dutyKey: "d:at2", taskId: "W1" });
  assert.equal(second.state, "sent");
  rec = readWakeRecord(ctx, "ada");
  assert.equal(rec.sentAt, new Date(flightAt).toISOString());
  markSeen(ctx, { agent: "ada", ids: [rec.dutyKey], now: flightAt + 5_000 });
  assert.equal(verifyPendingWakes(ctx, { now: flightAt + 10_000 }).length, 1, "seeing the duty after the reported sent time verifies it");
  assert.equal(readWakeRecord(ctx, "ada").state, "verified_awake");
});

test("SW20-04: wake asks for evenBusy after 15 minutes without a sign of life (pulse, page and command alike)", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" } } });
  const ctx = { ...p.now() };
  const t0 = Date.now() + 60_000;
  const calls = [];
  const engine = pretendEngine({
    skywakeFly: async (_c, opts) => {
      if (opts.mode === "wake") calls.push(opts);
      return { ok: true, sent: true, flew: true, pointerFlown: true, reason: null, detail: "Wake line left the box", way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true };
    },
  });
  // A sign of life 20 minutes ago: its window may only look busy.
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "working", now: t0 - 20 * 60_000 });
  const old = await wake(ctx, "ada", { engine, now: t0, dutyKey: "d:old", taskId: "W1" });
  assert.equal(old.state, "sent");
  assert.equal(calls.at(-1).evenBusy, true, "20 minutes without a sign passes evenBusy");

  // Exactly 15 minutes old is old enough.
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "working", now: t0 + 10 * 60_000 });
  await wake(ctx, "ada", { engine, now: t0 + 10 * 60_000 + EVEN_BUSY_MS, dutyKey: "d:edge", taskId: "W1" });
  assert.equal(calls.at(-1).evenBusy, true, "exactly 15 minutes without a sign passes evenBusy");

  // A recent sign of life: evenBusy is false, the IDE is left in peace.
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "working", now: t0 + 30 * 60_000 });
  await wake(ctx, "ada", { engine, now: t0 + 30 * 60_000 + EVEN_BUSY_MS - 1, dutyKey: "d:new", taskId: "W1" });
  assert.equal(calls.at(-1).evenBusy, false, "a recent sign of life keeps evenBusy off");

  // The Pulse Watchdog goes through the same wake(): its engine call gets evenBusy too.
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "W2", content: "Old sign of life" });
  const pulseAt = t0 + 30 * 60_000 + EVEN_BUSY_MS; // 15 minutes after the last noteWindow
  const run = await pulseIdleAgents({ ...p.now(), now: pulseAt, graceMs: 15_000, engine });
  assert.equal(run.woken.length, 1);
  assert.equal(calls.at(-1).evenBusy, true, "the pulse passes evenBusy through wake()");
});

test("SW20-04: delegator_next showing the woken duty reads it, even when the task was seen before the wake", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" } } });
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "W1", content: "Read the same task again" });
  const ctx = { ...p.now() };
  const first = stepsFor(p.look(), "ada")[0];
  // Ada saw this task before the wake; markSeen keeps the first time only.
  markSeen(p.ctx, { agent: "ada", ids: first.ids, now: 1_000 });
  const engine = pretendEngine({ skywakeFly: async () => ({ ok: true, sent: true, flew: true, pointerFlown: true, reason: null, detail: "Wake line left the box", way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true }) });
  const t0 = Date.now() + 60_000;
  const sent = await wake(ctx, "ada", { engine, now: t0, dutyKey: first.id, taskId: "W1", assignmentId: first.assignmentId ?? null, shownId: first.shownId ?? null });
  assert.equal(sent.state, "sent");
  let rec = readWakeRecord(ctx, "ada");
  assert.equal(rec.dutyKey, first.id);
  assert.equal(rec.readAt, null);
  assert.equal(verifyPendingWakes(ctx, { now: t0 + 5_000 }).length, 0, "the earlier sight before the wake is no proof");

  // At t0+10s it calls delegator_next and is shown the same step: readAt is written.
  const s = situation({ ...p.now(), now: t0 + 10_000 });
  const shown = nextStep(s, "ada");
  assert.ok(shown.step, "delegator_next shows the woken task");
  rec = readWakeRecord(ctx, "ada");
  assert.equal(rec.readAt, new Date(t0 + 10_000).toISOString(), "delegator_next showing the woken duty writes readAt");
  assert.equal(rec.state, "sent", "the wake becomes verified when verifyPendingWakes runs");
  const verified = verifyPendingWakes(ctx, { now: t0 + 20_000 });
  assert.equal(verified.length, 1);
  rec = readWakeRecord(ctx, "ada");
  assert.equal(rec.state, "verified_awake");
  assert.match(rec.detail, /read W1/i);
});

test("SW20-04: awake only when the IDE saw, confirmed or answered that task; silent again for 10 minutes, wake it again", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" } } });
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "W1", content: "Awake honesty task" });
  let sends = 0;
  const engine = pretendEngine({
    skywakeFly: async (_c, { mode }) => {
      if (mode !== "wake") return { ok: true, sent: false, flew: false, way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true };
      sends++;
      return { ok: true, sent: true, flew: true, pointerFlown: true, way: "direct", detail: "Wake line left the box", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true };
    },
  });
  const t0 = Date.now() + 60_000;
  const run = (at) => pulseIdleAgents({ ...p.now(), now: at, graceMs: 15_000, engine });

  const first = await run(t0);
  assert.equal(first.woken.length, 1);
  assert.equal(sends, 1);
  let rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.state, "sent");
  assert.equal(rec.failedTries, 0);
  const dutyKey = rec.dutyKey;
  const assignmentId = rec.assignmentId;
  assert.ok(dutyKey);
  assert.ok(assignmentId);

  // A sign of life (presence advancing) is NOT proof that it saw that task.
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "working", now: t0 + 10_000 });
  let verified = verifyPendingWakes(p.ctx, { now: t0 + 20_000 });
  assert.equal(verified.length, 0, "a mere sign of life never verifies a wake");
  assert.equal(readWakeRecord(p.ctx, "ada").state, "sent");

  // Seeing that duty after sentAt (seenAt for the dutyKey) does verify it.
  markSeen(p.ctx, { agent: "ada", ids: [dutyKey], now: t0 + 25_000 });
  verified = verifyPendingWakes(p.ctx, { now: t0 + 30_000 });
  assert.equal(verified.length, 1);
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.state, "verified_awake");
  assert.equal(rec.verifiedAwakeAt, new Date(t0 + 30_000).toISOString());
  assert.equal(rec.nextTryAt, new Date(t0 + 30_000 + SILENT_AFTER_AWAKE_MS).toISOString());

  // Awake is not the end: task still open and the IDE silent again for 10 minutes -> wake again.
  assert.equal((await run(t0 + 30_000 + SILENT_AFTER_AWAKE_MS - 1)).woken.length, 0, "not woken again before 10 minutes of silence");
  assert.equal(sends, 1);
  const again = await run(t0 + 30_000 + SILENT_AFTER_AWAKE_MS);
  assert.equal(again.woken.length, 1, "woken again after 10 minutes of silence while the task is open");
  assert.equal(sends, 2);
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.state, "sent");
  assert.equal(rec.tries, 1, "a fresh try sequence starts after verified silence");
  assert.equal(rec.failedTries, 0);

  // A receipt for that assignment after sentAt also proves it woke.
  const sentAt2 = Date.parse(rec.sentAt);
  recordReceipt({
    repoRoot: p.root,
    storageDir: p.storageDir,
    assignmentId,
    kind: "received",
    by: "ada",
    source: "mcp",
    at: sentAt2 + 1_000,
  });
  verified = verifyPendingWakes(p.ctx, { now: sentAt2 + 2_000 });
  assert.equal(verified.length, 1, "a receipt for the task verifies the wake");
  assert.equal(readWakeRecord(p.ctx, "ada").state, "verified_awake");

  // An answer about the task after sentAt also proves it woke.
  const thirdAt = sentAt2 + 2_000 + SILENT_AFTER_AWAKE_MS;
  assert.equal((await run(thirdAt)).woken.length, 1);
  rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.state, "sent");
  const sentAt3 = Date.parse(rec.sentAt);
  p.bus().publish(
    {
      sender: "ada",
      receiver: "linus",
      type: "progress_report",
      content: "W1: on it",
      metadata: { taskId: "W1", assignmentId },
      id: `msg_${sentAt3 + 5_000}_abcdef12`,
      timestamp: new Date(sentAt3 + 5_000).toISOString(),
    },
  );
  verified = verifyPendingWakes(p.ctx, { now: sentAt3 + 6_000 });
  assert.equal(verified.length, 1, "an answer about the task verifies the wake");
  assert.equal(readWakeRecord(p.ctx, "ada").state, "verified_awake");
});

test("SW20-04: a page-style wake without dutyKey is tied to the work it woke for and becomes verified_awake when the IDE sees it", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" } } });
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "W1", content: "Page wake task" });
  const ctx = { ...p.now() };
  const engine = pretendEngine({
    skywakeFly: async () => ({ ok: true, sent: true, flew: true, pointerFlown: true, way: "direct", detail: "Wake line left the box", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true }),
  });
  const t0 = Date.now() + 60_000;
  // Exactly what POST /api/chat/wake and `delegator wake ada` pass: no duty, no ids.
  const sent = await wake(ctx, "ada", { engine, now: t0 });
  assert.equal(sent.ok, true);
  assert.equal(sent.state, "sent");
  let rec = readWakeRecord(ctx, "ada");
  assert.ok(rec.dutyKey, "the wake is tied to the duty the IDE owes now");
  const top = stepsFor(p.look(), "ada")[0];
  assert.equal(rec.dutyKey, top.id);
  assert.equal(rec.shownId, top.shownId, "and to what delegator_next shows it");
  assert.equal(rec.taskId, "W1");

  // A sign of life still doesn't verify it; seeing that work with delegator_next does.
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "working", now: t0 + 5_000 });
  assert.equal(verifyPendingWakes(ctx, { now: t0 + 10_000 }).length, 0, "a mere sign of life never verifies a page wake");
  markSeen(ctx, { agent: "ada", ids: [rec.shownId], now: t0 + 15_000 });
  const verified = verifyPendingWakes(ctx, { now: t0 + 20_000 });
  assert.equal(verified.length, 1);
  rec = readWakeRecord(ctx, "ada");
  assert.equal(rec.state, "verified_awake");
  assert.equal(rec.verifiedAwakeAt, new Date(t0 + 20_000).toISOString());
});

test("SW20-04: a wake counts as sent only when the core says sent: true, and a demo may be ok with flew: false", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" } } });
  const ctx = { ...p.now() };
  const t0 = Date.now() + 60_000;
  const base = { way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true };

  // ok: true without a sent field is not a wake.
  const missing = await wake(ctx, "ada", {
    engine: pretendEngine({ skywakeFly: async () => ({ ok: true, flew: true, detail: "It got there without a line", ...base }) }),
    now: t0,
    dutyKey: "d:missing",
    taskId: "W1",
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.sent, false);
  assert.notEqual(missing.state, "sent");
  assert.notEqual(readWakeRecord(ctx, "ada").state, "sent");

  // sent: true with ok: false is not a wake either.
  const refused = await wake(ctx, "ada", {
    engine: pretendEngine({ skywakeFly: async () => ({ ok: false, sent: true, reason: "not_sent", detail: "The line stayed in its chat box", ...base }) }),
    now: t0 + 1,
    dutyKey: "d:refused",
    taskId: "W1",
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.sent, false);
  assert.notEqual(refused.state, "sent");

  // Only ok: true and sent: true is a wake.
  const real = await wake(ctx, "ada", {
    engine: pretendEngine({ skywakeFly: async () => ({ ok: true, sent: true, flew: true, pointerFlown: true, detail: "Wake line left the box", ...base }) }),
    now: t0 + 2,
    dutyKey: "d:real",
    taskId: "W1",
  });
  assert.equal(real.ok, true);
  assert.equal(real.sent, true);
  assert.equal(real.state, "sent");
  assert.equal(readWakeRecord(ctx, "ada").state, "sent");

  // A demo can be ok with flew false (animations off): it stays a demo, with no wake record change.
  const demo = await wake(ctx, "ada", {
    engine: pretendEngine({ skywakeFly: async () => ({ ok: true, sent: false, flew: false, detail: "It got there without a pointer, because animations are switched off on this PC: to its chat box. Nothing was touched.", ...base }) }),
    now: t0 + 3,
    demo: true,
  });
  assert.equal(demo.ok, true);
  assert.equal(demo.demo, true);
  assert.equal(demo.flew, false);
  assert.equal(demo.pointerFlown, false);
  assert.equal(readWakeRecord(ctx, "ada").dutyKey, "d:real", "a demo writes no wake record");
});

test("SW20-04: delegator wake --demo follows flew in its words", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" } } });
  let result = null;
  const commands = createSupervisionCommands({
    loadManifest: () => ({ manifest: loadTeam(p.ctx), root: p.root }),
    yours: () => true,
    wakeImpl: async () => result,
  });
  const said = [];
  const realLog = console.log;
  console.log = (...parts) => said.push(parts.join(" "));
  try {
    // Animations off: the core says ok: true, flew: false. The CLI must not claim a flight.
    result = { ok: true, state: "demo", sent: false, flew: false, pointerFlown: false, reason: null, reasonSay: null, detail: "It got there without a pointer, because animations are switched off on this PC: to its chat box. Nothing was touched." };
    await commands.wake(["ada", "--demo"]);
    assert.match(said.at(-1), /pointer didn't fly \(animations are off\)/);
    assert.doesNotMatch(said.at(-1), /pointer flew/);

    // A real flight: flew true.
    result = { ok: true, state: "demo", sent: false, flew: true, pointerFlown: true, reason: null, reasonSay: null, detail: "The pointer flew to its chat box. Nothing was touched." };
    await commands.wake(["ada", "--demo"]);
    assert.match(said.at(-1), /pointer flew and is back/);
  } finally {
    console.log = realLog;
  }
});

test("SW20-04: an IDE with a running tool is given 15 minutes before the Pulse Watchdog calls it stuck", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" } } });
  const baseNow = Date.now();
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "TOOL-1", content: "Run a long test suite" });
  noteWindow(p.ctx, { agent: "ada", session: "wb-tool", turn: "working", doing: { text: "Running tests", at: new Date(baseNow).toISOString() }, now: baseNow });
  const calls = [];
  const engine = pretendEngine({
    skywakeFly: async (_c, { mode }) => {
      if (mode === "wake") calls.push(mode);
      return { ok: true, sent: mode === "wake", flew: mode === "wake", pointerFlown: mode === "wake", way: "direct", detail: "wake line left the box", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true };
    },
  });
  const run = (at) => pulseIdleAgents({ ...p.now(), now: at, stuckWorkingMs: 3 * 60_000, engine });

  assert.equal((await run(baseNow + 5 * 60_000)).woken.length, 0, "a five minute test run is a running tool, not stuck");
  assert.equal(calls.length, 0);
  assert.equal((await run(baseNow + TOOL_RUNNING_STUCK_MS - 1)).woken.length, 0, "still protected just before 15 minutes");
  assert.equal((await run(baseNow + TOOL_RUNNING_STUCK_MS)).woken.length, 1, "after 15 minutes a running tool no longer hides a stuck IDE");
  assert.equal(calls.length, 1);
});

test("Multi-PC EngineEnvelope routes engine.wake over encrypted LAN device-transport and blocks unknown methods", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "delegator-engine-node-"));
  atEnd(t, () => removeDir(base));
  const dirA = join(base, "hub-pc");
  const dirB = join(base, "worker-pc");
  const cardA = initDevice({ dir: dirA, project: "cluster-demo", deviceId: "hub-pc" });
  const cardB = initDevice({ dir: dirB, project: "cluster-demo", deviceId: "worker-pc" });
  pairDevice({ dir: dirA, card: cardB, fingerprint: cardB.fingerprint });
  pairDevice({ dir: dirB, card: cardA, fingerprint: cardA.fingerprint });

  assert.throws(() => createEngineEnvelope({ method: "shell.exec", agent: "opencode" }), /Unsupported engine method/);

  const listener = await listenEngineNodeOnce({
    deviceDir: dirB,
    host: "127.0.0.1",
    handlers: {
      "engine.wake": async ({ agent, params, remote }) => ({
        agent,
        remote,
        dryRun: Boolean(params.dryRun),
        recommendedTier: "pure-code",
      }),
    },
  });

  const env = createEngineEnvelope({
    method: "engine.wake",
    nodeId: "worker-pc",
    project: "cluster-demo",
    agent: "opencode",
    params: { dryRun: true, tier: "pure-code" },
  });
  const reply = await dispatchEngineEnvelope(env, {
    target: { nodeId: "worker-pc", host: "127.0.0.1", port: listener.port },
    deviceDir: dirA,
  });
  await listener.done;
  assert.deepEqual(reply, {
    agent: "opencode",
    remote: true,
    dryRun: true,
    recommendedTier: "pure-code",
  });
});

// ── SW20-12: a member without `ide` is woken by the name SkyWake knows ───────

/** A team file like the real one: vsc and grok have no `ide`; ada has no target at all. */
function realLikeTeam() {
  return {
    ...structuredClone(TEAM),
    leadership: { lead: "claude", backup: "" },
    agents: {
      ada: { role: "builder", branch: "main", owns: ["pages/**"], title: "Builds the pages" },
      vsc: { role: "reviewer", branch: "main", owns: ["review/**"], title: "Reviews the work" },
      grok: { role: "builder", branch: "main", owns: ["tools/**"], title: "Builds the tools" },
      claude: { role: "builder", branch: "main", owns: ["lib/**"], ide: "claude_code" },
      codex: { role: "builder", branch: "main", owns: ["bin/**"], ide: "codex" },
    },
  };
}

test("SW20-12: VSC and Grok are woken by name without `ide`, ada is refused, and new records say skywake", async (t) => {
  const manifest = realLikeTeam();
  const project = makeProject(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest };

  // An old Opensky record sits in the same files: a new record must not inherit it.
  const metaDir = join(project.root, ".delegator", "supervision", "wake-meta");
  const wakesDir = join(project.root, ".delegator", "supervision", "wakes");
  mkdirSync(metaDir, { recursive: true });
  mkdirSync(wakesDir, { recursive: true });
  const oldAt = "2026-12-30T20:00:00.000Z";
  const oldEvent = { wakeId: "wake_old_1", agent: "vsc", taskId: "OLD", assignmentId: null, tier: "opensky", mode: "drive", state: "sent", pointerFlown: false, ide: null, pc: null, system: null, way: null, reason: null, nextTryAt: null, detail: "Flew Opensky", at: oldAt, seq: 1 };
  writeFileSync(join(wakesDir, "vsc.json"), JSON.stringify({ version: 1, agent: "vsc", updatedAt: oldAt, events: [oldEvent] }));
  writeFileSync(join(metaDir, "vsc.json"), JSON.stringify({ agent: "vsc", taskId: "OLD", dutyKey: "review:OLD", tier: "opensky", connector: "opensky", mode: "drive", state: "failed", reason: "failed", detail: "VSC can't be woken from outside. Write one word in its own window.", sentAt: "2026-12-30T20:08:24.398Z", attempts: 3, tries: 3, failedTries: 2, pointerFlown: false, nextTryAt: "2026-12-30T20:13:24.398Z" }));

  const calls = [];
  const engine = pretendEngine({
    skywakeFly: async (_c, { agent, ide, mode }) => {
      calls.push({ agent, ide, mode });
      return { ok: true, sent: mode === "wake", flew: mode === "wake", pointerFlown: mode === "wake", way: "direct", reason: null, detail: "Wake line left the box", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true, agent, ide, at: new Date().toISOString(), ms: 5 };
    },
  });
  const at = 1_900_000_000_000;

  // "Wake now" on the page, `delegator wake` and the supervisor all call these.
  assert.equal(canWake(ctx, "vsc"), true, "VSC can be woken without an `ide` entry");
  assert.equal(canWake(ctx, "grok"), true, "Grok can be woken without an `ide` entry");
  assert.equal(canWake(ctx, "ada"), false, "a name with no SkyWake target is not wakeable");

  const vsc = await wake(ctx, "vsc", { engine, now: at, dutyKey: "review:SW20-05", taskId: "SW20-05" });
  assert.equal(vsc.ok, true);
  assert.equal(vsc.state, "sent");
  assert.equal(vsc.ide, "vscode", "vsc is VS Code");
  assert.equal(vsc.tier, "skywake");
  const grok = await wake(ctx, "grok", { engine, now: at + 1, dutyKey: "work:SW20-12", taskId: "SW20-12" });
  assert.equal(grok.ok, true);
  assert.equal(grok.ide, "cursor", "grok is Cursor");
  assert.equal(grok.tier, "skywake");
  const claude = await wake(ctx, "claude", { engine, now: at + 2, dutyKey: "work:SW20-13", taskId: "SW20-13" });
  assert.equal(claude.ide, "claude_code", "Claude stays as it was");
  assert.deepEqual(calls.map((c) => [c.agent, c.ide]), [["vsc", "vscode"], ["grok", "cursor"], ["claude", "claude_code"]]);

  await assert.rejects(wake(ctx, "ada", { engine, now: at + 3 }), /can't be woken from outside/);
  assert.equal(calls.length, 3, "ada never reached SkyWake");

  const rec = readWakeRecord(ctx, "vsc");
  assert.equal(rec.state, "sent");
  assert.equal(rec.tier, "skywake", "the new record says skywake, not the inherited opensky");
  assert.equal(rec.mode, "skywake", "the old drive mode is replaced too");
  assert.equal(rec.reason, null);
  assert.equal(rec.ide, "vscode");
  const events = JSON.parse(readFileSync(join(wakesDir, "vsc.json"), "utf8")).events;
  assert.equal(events[0].tier, "opensky", "the old event stays readable as it was");
  assert.equal(events.at(-1).tier, "skywake", "the new event says skywake");
  assert.equal(events.at(-1).mode, "skywake");
  assert.equal(readWakeRecord(ctx, "grok").tier, "skywake");
});

test("SW20-12: the supervisor wakes VSC by the same rule; a failed try says skywake and SkyWake's real reason", async (t) => {
  const clock = fakeClock(t);
  const manifest = realLikeTeam();
  const project = makeProject(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir };
  rememberTeam(ctx);
  readyPlans(project, manifest);
  clock.minutes(1);
  const work = { ...ctx, manifest, bus: project.bus() };

  // Old Opensky record for grok: a failed try must not inherit it.
  const metaDir = join(project.root, ".delegator", "supervision", "wake-meta");
  mkdirSync(metaDir, { recursive: true });
  writeFileSync(join(metaDir, "grok.json"), JSON.stringify({ agent: "grok", tier: "opensky", connector: "opensky", mode: "drive", state: "failed", reason: "same_target_failed", detail: "Old Opensky failure", sentAt: "2026-12-30T19:38:55.470Z", attempts: 3, tries: 3, failedTries: 2 }));

  const calls = [];
  const engine = pretendEngine({
    skywakeFly: async (_c, { agent, ide, mode }) => {
      calls.push({ agent, ide, mode });
      if (agent === "grok") return { ok: false, sent: false, reason: "no_chat_box", detail: "Its chat box wasn't found", way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", flew: false, windowOpen: true, agent, ide };
      return { ok: true, sent: mode === "wake", flew: mode === "wake", pointerFlown: mode === "wake", way: "direct", reason: null, detail: "Wake line left the box", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true, agent, ide };
    },
  });

  noteWindow(ctx, { agent: "vsc", session: "vsc-1", turn: "idle" });
  noteWindow(ctx, { agent: "grok", session: "grok-1", turn: "idle" });
  assignTask({ ...work, sender: "claude", receiver: "vsc", taskId: "SW20-05", content: "Review the wake" });
  assignTask({ ...work, sender: "claude", receiver: "grok", taskId: "SW20-12", content: "Check the supervisor" });

  const run = await pulseIdleAgents({ ...work, now: Date.now() + 60_000, graceMs: 15_000, engine });
  assert.deepEqual(run.woken.map((w) => [w.agent, w.state]), [["vsc", "sent"], ["grok", "failed"]]);
  assert.deepEqual(calls.map((c) => [c.agent, c.ide]), [["vsc", "vscode"], ["grok", "cursor"]], "the supervisor uses the same target for both");

  const vscRec = readWakeRecord(ctx, "vsc");
  assert.equal(vscRec.state, "sent");
  assert.equal(vscRec.tier, "skywake");
  assert.equal(vscRec.ide, "vscode");

  const grokRec = readWakeRecord(ctx, "grok");
  assert.equal(grokRec.state, "failed");
  assert.equal(grokRec.tier, "skywake", "a failed try carries skywake");
  assert.equal(grokRec.reason, "no_chat_box", "and the reason SkyWake gave, not a generic one");
  assert.equal(grokRec.mode, "skywake");
  assert.equal(grokRec.detail, "Its chat box wasn't found");
  const events = JSON.parse(readFileSync(join(project.root, ".delegator", "supervision", "wakes", "grok.json"), "utf8")).events;
  assert.equal(events.at(-1).tier, "skywake");
  assert.equal(events.at(-1).mode, "skywake");
  assert.equal(events.at(-1).reason, "no_chat_box");
});

test("SW20-12: when a wake throws before any hand starts, the supervisor's failed record still says skywake", async (t) => {
  const clock = fakeClock(t);
  const manifest = realLikeTeam();
  const project = makeProject(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir };
  rememberTeam(ctx);
  readyPlans(project, manifest);
  clock.minutes(1);
  const work = { ...ctx, manifest, bus: project.bus() };

  const metaDir = join(project.root, ".delegator", "supervision", "wake-meta");
  mkdirSync(metaDir, { recursive: true });
  writeFileSync(join(metaDir, "vsc.json"), JSON.stringify({ agent: "vsc", tier: "opensky", connector: "opensky", mode: "drive", state: "failed", reason: "failed", detail: "VSC can't be woken from outside. Write one word in its own window.", sentAt: "2026-12-30T20:08:24.398Z", attempts: 3, tries: 3, failedTries: 2 }));

  noteWindow(ctx, { agent: "vsc", session: "vsc-1", turn: "idle" });
  assignTask({ ...work, sender: "claude", receiver: "vsc", taskId: "SW20-05", content: "Review the wake" });
  const broken = { ...pretendEngine(), skywakeFly: null };
  const run = await pulseIdleAgents({ ...work, now: Date.now() + 60_000, graceMs: 15_000, engine: broken });
  assert.equal(run.woken.length, 1);
  assert.equal(run.woken[0].state, "failed");

  const rec = readWakeRecord(ctx, "vsc");
  assert.equal(rec.state, "failed");
  assert.equal(rec.tier, "skywake", "the catch writes the current hand, never the inherited opensky");
  assert.equal(rec.connector, "skywake");
  assert.equal(rec.mode, "skywake");
  assert.equal(rec.reason, "failed");
  assert.match(rec.detail, /SkyWake engine must offer/);
  const events = JSON.parse(readFileSync(join(project.root, ".delegator", "supervision", "wakes", "vsc.json"), "utf8")).events;
  assert.equal(events.at(-1).tier, "skywake");
  assert.equal(events.at(-1).mode, "skywake");
});

// ── SW20-19: a builder whose work was sent back for changes is woken too ─────

test("SW20-19: changes requested wake the idle builder once, and its line names the task and says to finish the changes", async (t) => {
  const p = team(t, { repo: true, agents: { ada: { ide: "workbuddy" } } });
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
  const sha = git(p.root, "rev-parse", "HEAD");
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "T1", content: "Build the login page" });
  deliverAssignment({ ...p.now(), agent: "ada", taskId: "T1", sha, tests: { result: "passed" } });
  decideDelivery({ ...p.now(), sender: "linus", taskId: "T1", agent: "ada", verdict: "changes_requested", content: "The title is wrong." });
  const top = stepsFor(p.look(), "ada")[0];
  assert.equal(top.kind, "rework", "the requested changes are what waits for the builder");
  const lines = [];
  const engine = pretendEngine({
    buildSafeWakeText: (who, duty) => {
      lines.push(duty);
      return `[TheDelegator] ${who}: ${duty ?? "wake up"}`;
    },
  });
  const t0 = Date.now() + 60_000;
  const run = await pulseIdleAgents({ ...p.now(), now: t0, graceMs: 15_000, engine });
  assert.equal(run.woken.length, 1, "exactly one wake for the idle builder");
  assert.equal(run.woken[0].agent, "ada");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /T1/, "the wake line names the task");
  assert.match(lines[0], /finish the changes/, "and tells the builder to finish the changes");
  assert.equal(readWakeRecord(p.ctx, "ada").taskId, "T1");
});

test("SW20-19: every kind of owed work wakes an idle IDE; plan kinds and closeout do not", async (t) => {
  const owed = ["rework", "answer", "review", "start", "work", "fix", "answered", "propose"];
  const notYet = ["continue", "plans", "closeout"];
  // A new kind of step in obligations.mjs has to be put here or explained in supervisor.mjs.
  const source = readFileSync(join(HERE, "..", "lib", "obligations.mjs"), "utf8");
  const kinds = [...new Set([...source.matchAll(/\bkind: "([a-z]+)"/g)].map((m) => m[1]))].sort();
  assert.deepEqual(kinds, [...owed, ...notYet].sort(), "a new kind of step must be classified");
  assert.deepEqual([...ACTIONABLE_KINDS].sort(), [...owed].sort());
  for (const kind of notYet) assert.equal(ACTIONABLE_KINDS.has(kind), false, `${kind} waits for its own moment`);
  const scenarios = {
    rework: (p) => {
      const sha = git(p.root, "rev-parse", "HEAD");
      assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "T1", content: "Build the page" });
      deliverAssignment({ ...p.now(), agent: "ada", taskId: "T1", sha, tests: { result: "passed" } });
      decideDelivery({ ...p.now(), sender: "linus", taskId: "T1", agent: "ada", verdict: "changes_requested", content: "Fix the title." });
    },
    answer: (p) => { p.say("grace", "Which colour should the header be?", { to: ["ada"], type: "question" }); },
    review: (p) => {
      const sha = git(p.root, "rev-parse", "HEAD");
      assignTask({ ...p.now(), sender: "linus", receiver: "grace", taskId: "T1", content: "Write the page", reviewer: "ada" });
      deliverAssignment({ ...p.now(), agent: "grace", taskId: "T1", sha, tests: { result: "passed" } });
    },
    start: (p) => { assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "T1", content: "Build the page" }); },
    work: (p) => {
      assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "T1", content: "Build the page" });
      reportTask({ ...p.now(), agent: "ada", taskId: "T1", state: "started", note: "on it", key: "started:on it" });
    },
    fix: (p) => { correct(p.now(), { by: "linus", agent: "ada", text: "Do the header first." }); },
    answered: (p) => {
      const asked = p.say("ada", "Which colour do you want?", { to: "human", type: "question" });
      p.clock.minutes(1);
      assignTask({ ...p.now(), sender: "human", receiver: "ada", taskId: "T1", content: "Fix the total" });
      reportTask({ ...p.now(), agent: "ada", taskId: "T1", state: "blocked", note: "Which price is right?" });
      p.clock.minutes(1);
      p.say("human", "Blue.", { replyTo: asked.id });
    },
    propose: (p) => { p.say("human", "@ada propose a plan first", { askFirst: true }); },
  };
  for (const kind of owed) {
    const p = team(t, { repo: true, agents: { ada: { ide: "workbuddy" } } });
    noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
    scenarios[kind](p);
    const top = stepsFor(p.look(), "ada")[0];
    assert.equal(top?.kind, kind, `the ${kind} scenario gives the builder a ${kind} step`);
    const run = await pulseIdleAgents({ ...p.now(), now: Date.now() + 60_000, graceMs: 15_000, engine: pretendEngine() });
    const mine = run.woken.filter((w) => w.agent === "ada");
    assert.equal(mine.length, 1, `${kind}: the idle IDE that owes it is woken exactly once`);
    assert.equal(mine[0].agent, "ada");
    assert.equal(run.woken.every((w) => stepsFor(p.look(), w.agent).some((x) => ACTIONABLE_KINDS.has(x.kind))), true, `${kind}: every IDE woken has owed work`);
    assert.equal(readWakeRecord(p.ctx, "ada").dutyKey, top.id, `${kind}: the wake is for that step`);
  }
});

test("SW20-19: after the builder delivers again there is no more wake for the old changes", async (t) => {
  const p = team(t, { repo: true, agents: { ada: { ide: "workbuddy" } } });
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
  const sha = git(p.root, "rev-parse", "HEAD");
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "T1", content: "Build the login page" });
  deliverAssignment({ ...p.now(), agent: "ada", taskId: "T1", sha, tests: { result: "passed" } });
  decideDelivery({ ...p.now(), sender: "linus", taskId: "T1", agent: "ada", verdict: "changes_requested", content: "The title is wrong." });
  const t0 = Date.now() + 60_000;
  const first = await pulseIdleAgents({ ...p.now(), now: t0, graceMs: 15_000, engine: pretendEngine() });
  assert.equal(first.woken.length, 1, "the requested changes wake the builder");
  const rec = readWakeRecord(p.ctx, "ada");
  assert.equal(rec.dutyKey, stepsFor(p.look(), "ada")[0].id);
  // The builder delivers the changes: the old rework is gone and only the review waits now.
  deliverAssignment({ ...p.now(), agent: "ada", taskId: "T1", sha, tests: { result: "passed" } });
  assert.equal(stepsFor(p.look(), "ada").length, 0, "nothing waits for the builder now");
  const later = await pulseIdleAgents({ ...p.now(), now: t0 + WAKE_SCHEDULE_MS[0] + 1000, graceMs: 15_000, engine: pretendEngine() });
  assert.equal(later.woken.some((w) => w.agent === "ada"), false, "no more wake for the old changes");
  assert.deepEqual(readWakeRecord(p.ctx, "ada"), rec, "the old wake record is left as it was");
});

// ── SW20-33: Codex via SkyWake first, handover after 3 fails, and `out` ──────

test("SW20-33 p2: Codex goes through SkyWake first; wakeCodex is reserve only when windowOpen === false with start permission; dryRun, demo, canWake and off match all others", async (t) => {
  const manifest = realLikeTeam();
  const project = makeProject(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest };
  const t0 = 1_900_000_000_000;

  // Without start permission: Codex is still wakeable by SkyWake (like all other IDEs).
  assert.equal(canWake(ctx, "codex"), true, "canWake follows Auto-Wake for Codex without special start permission");

  const calls = [];
  let flyAnswer = { ok: true, sent: true, flew: true, pointerFlown: true, way: "direct", detail: "Wake line left the box", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true };
  const engine = pretendEngine({
    skywakeFly: async (_c, opts) => {
      calls.push({ agent: opts.agent, ide: opts.ide, mode: opts.mode });
      return { ...flyAnswer, sent: opts.mode === "wake" ? flyAnswer.sent : false, flew: opts.mode === "look" ? false : flyAnswer.flew };
    },
  });
  let connectCount = 0;
  const fakeConnect = () => Object.assign(new EventEmitter(), {
    startTurn: async (req) => (connectCount++, { turnId: `cx-${connectCount}`, threadId: req.threadId }),
    close: async () => {},
  });

  // dryRun and demo go through SkyWake, not wakeCodex.
  const dry = await wake(ctx, "codex", { engine, dryRun: true, connect: fakeConnect, now: t0 });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.tier, "skywake");
  const demo = await wake(ctx, "codex", { engine, demo: true, connect: fakeConnect, now: t0 + 1 });
  assert.equal(demo.ok, true);
  assert.equal(demo.demo, true);
  assert.equal(demo.flew, true);
  assert.deepEqual(calls.map((c) => c.mode), ["look", "demo"]);
  assert.equal(connectCount, 0);

  // Live wake with open window uses SkyWake first.
  const sent = await wake(ctx, "codex", { engine, connect: fakeConnect, now: t0 + 2, dutyKey: "d:cx1", taskId: "C1" });
  assert.equal(sent.ok, true);
  assert.equal(sent.state, "sent");
  assert.equal(sent.tier, "skywake");
  assert.equal(calls.at(-1).mode, "wake");
  assert.equal(connectCount, 0);

  // Closed window WITHOUT start permission: returns window_closed, never throws "You haven't allowed Codex".
  flyAnswer = { ok: false, sent: false, flew: false, pointerFlown: false, reason: "window_closed", detail: "No Codex window", way: null, tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: false };
  const noPerm = await wake(ctx, "codex", { engine, connect: fakeConnect, now: t0 + 3, dutyKey: "d:cx2", taskId: "C1" });
  assert.equal(noPerm.ok, false);
  assert.equal(noPerm.state, "failed");
  assert.equal(noPerm.reason, "window_closed");
  assert.doesNotMatch(noPerm.detail, /haven't allowed/i);
  assert.equal(connectCount, 0);

  // With start permission granted: open window failure does NOT invoke wakeCodex; closed window DOES.
  grantConsent({ ...ctx, agent: "codex", connector: CODEX_CONNECTOR, threadId: "thread-cx-2" });
  flyAnswer = { ok: false, sent: false, flew: false, pointerFlown: false, reason: "no_chat_box", detail: "Its chat box wasn't found", way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true };
  const stillOpen = await wake(ctx, "codex", { engine, connect: fakeConnect, now: t0 + 4, dutyKey: "d:cx3", taskId: "C1" });
  assert.equal(stillOpen.ok, false);
  assert.equal(stillOpen.reason, "no_chat_box");
  assert.equal(connectCount, 0, "wakeCodex never runs when windowOpen !== false");

  flyAnswer = { ok: false, sent: false, flew: false, pointerFlown: false, reason: "window_closed", detail: "No Codex window", way: null, tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: false };
  const reserve = await wake(ctx, "codex", { engine, connect: fakeConnect, now: t0 + 5, dutyKey: "d:cx4", taskId: "C1" });
  assert.equal(reserve.ok, true);
  assert.equal(reserve.state, "sent");
  assert.equal(reserve.tier, "pure-code");
  assert.equal(reserve.connector, CODEX_CONNECTOR);
  assert.equal(reserve.turnId, "cx-1");
  assert.equal(connectCount, 1);

  // "Manual only" stays as it is.
  setWakeMode({ ...ctx, agent: "codex", mode: "off" });
  assert.equal(canWake(ctx, "codex"), false);
  await assert.rejects(wake(ctx, "codex", { engine, connect: fakeConnect, now: t0 + 6 }), /haven't allowed/i);
});

test("SW20-33 p3: after three failed tries an owed answer in Everyone (including lead-asked) or review moves to the lead once, private chats stay private, an unmovable lead question keeps retrying, and assigned work stays", async (t) => {
  const failEngine = pretendEngine({
    skywakeFly: async () => ({ ok: false, sent: false, reason: "no_chat_box", detail: "Its chat box wasn't found", way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", flew: false, windowOpen: true }),
  });
  const failThreeTimes = async (p, startAt) => {
    const run = (at) => pulseIdleAgents({ ...p.now(), now: at, graceMs: 15_000, engine: failEngine });
    await run(startAt);
    await run(startAt + WAKE_SCHEDULE_MS[0]);
    const thirdAt = startAt + WAKE_SCHEDULE_MS[0] + WAKE_SCHEDULE_MS[1];
    await run(thirdAt);
    return { run, thirdAt };
  };

  // 1) Builder asks another builder: after 3 failed tries, moves to the lead once; no further wakes.
  {
    const p = team(t, { agents: { ada: { ide: "workbuddy" }, linus: { ide: "claude_code" } } });
    noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
    noteWindow(p.ctx, { agent: "linus", session: "cl-1", turn: "working" });
    const q = p.say("grace", "Which page comes first?", { to: ["ada"], type: "question" });
    const t0 = Date.now() + 60_000;
    const { run, thirdAt } = await failThreeTimes(p, t0);

    const moved = p.said("moved");
    assert.equal(moved.length, 1, "question is handed over once");
    assert.deepEqual(moved[0].metadata.handover, { message: q.id, from: "ada", to: "linus" });
    assert.equal(p.said("warning").length, 1, "user gets one warning, not one per try");
    assert.equal(stepsFor(p.look(), "ada").some((s) => s.messageId === q.id), false, "ada no longer owes the answer");
    assert.equal(stepsFor(p.look(), "linus").some((s) => s.messageId === q.id), true, "the lead owes the answer now");

    // Later pulses never wake ada for that duty again and never add another warning.
    const fourth = await run(thirdAt + WAKE_SCHEDULE_MS[2] + 60_000);
    const fifth = await run(thirdAt + WAKE_SCHEDULE_MS[2] + 30 * 60_000);
    assert.equal(fourth.woken.some((w) => w.agent === "ada"), false);
    assert.equal(fifth.woken.some((w) => w.agent === "ada"), false);
    assert.equal(p.said("moved").length, 1);
    assert.equal(p.said("warning").length, 1);
  }

  // 2) Lead asks a builder (the case where passOn line 154 only wrote "unseen"): still hands over and stops calling.
  {
    const p = team(t, { agents: { ada: { ide: "workbuddy" }, linus: { ide: "claude_code" } } });
    noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
    noteWindow(p.ctx, { agent: "linus", session: "cl-1", turn: "working" });
    const q = p.say("linus", "@ada is the fix ready?", { to: ["ada"], type: "question" });
    const t0 = Date.now() + 60_000;
    const { run, thirdAt } = await failThreeTimes(p, t0);

    const moved = p.said("moved");
    assert.equal(moved.length, 1, "lead-asked question is handed over instead of stuck in unseen");
    assert.deepEqual(moved[0].metadata.handover, { message: q.id, from: "ada", to: "linus" });
    assert.equal(stepsFor(p.look(), "ada").some((s) => s.messageId === q.id), false, "ada no longer owes the lead's question");
    const later = await run(thirdAt + 30 * 60_000);
    assert.equal(later.woken.some((w) => w.agent === "ada"), false, "ada is not called again");
    assert.equal(p.said("warning").length, 1);
  }

  // 3) Private-chat question stays private: no handover, no word of it in Everyone, and the IDE keeps being called.
  {
    const p = team(t, { agents: { ada: { ide: "workbuddy" }, linus: { ide: "claude_code" } } });
    noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
    noteWindow(p.ctx, { agent: "linus", session: "cl-1", turn: "working" });
    const secretText = "My private words: the log is broken";
    const q = p.say("human", secretText, { to: ["ada"], type: "question", chat: "ada" });
    const t0 = Date.now() + 60_000;
    const { run, thirdAt } = await failThreeTimes(p, t0);

    assert.equal(p.said("moved").length, 0, "private-chat question is never handed over");
    assert.equal(
      p.messages().some((m) => (m.metadata?.chat ?? "everyone") === "everyone" && String(m.content ?? "").includes("My private words")),
      false,
      "no word of a private-chat question ever leaks into Everyone",
    );
    assert.equal(stepsFor(p.look(), "ada").some((s) => s.messageId === q.id), true, "ada still owes its private-chat question");
    assert.equal(stepsFor(p.look(), "linus").some((s) => s.messageId === q.id), false, "the lead does not get the private question");
    const later = await run(thirdAt + WAKE_SCHEDULE_MS[2]);
    assert.equal(later.woken.some((w) => w.agent === "ada"), true, "ada is still called later on schedule");
    assert.equal(p.said("warning").length, 1, "still only one warning");
  }

  // 4) User asks the lead directly and 3 tries fail: nobody else to hand it to, so the lead is still called later when new work arrives.
  {
    const p = team(t, { agents: { ada: { ide: "workbuddy" }, linus: { ide: "claude_code" } } });
    noteWindow(p.ctx, { agent: "linus", session: "cl-1", turn: "idle" });
    noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "working" });
    const q = p.say("human", "@linus check the build?", { to: ["linus"], type: "question" });
    const t0 = Date.now() + 60_000;
    const { run, thirdAt } = await failThreeTimes(p, t0);

    assert.equal(p.said("moved").length, 0, "user's question to the lead cannot be handed to nobody");
    assert.equal(p.said("warning").length, 1);
    assert.equal(stepsFor(p.look(), "linus").some((s) => s.messageId === q.id), true);

    // A new question from another IDE arrives later; the lead is NOT silenced permanently.
    p.say("ada", "@linus which port do we use?", { to: ["linus"], type: "question" });
    const fourth = await run(thirdAt + WAKE_SCHEDULE_MS[2]);
    assert.equal(fourth.woken.some((w) => w.agent === "linus"), true, "lead is called again on schedule");
    const fifth = await run(thirdAt + WAKE_SCHEDULE_MS[2] + WAKE_SCHEDULE_MS[3]);
    assert.equal(fifth.woken.some((w) => w.agent === "linus"), true, "lead keeps retrying on schedule");
    assert.equal(p.said("warning").length, 1, "still only one warning for the first question");
  }

  // 5) Owed review moves to the lead after 3 failed tries; original reviewer is not called again.
  {
    const p = team(t, { repo: true, agents: { ada: { ide: "workbuddy" }, linus: { ide: "claude_code" } } });
    noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
    noteWindow(p.ctx, { agent: "linus", session: "cl-1", turn: "working" });
    const sha = git(p.root, "rev-parse", "HEAD");
    assignTask({ ...p.now(), sender: "linus", receiver: "grace", taskId: "R1", content: "Write docs", reviewer: "ada" });
    const { deliveryId } = deliverAssignment({ ...p.now(), agent: "grace", taskId: "R1", sha, tests: { result: "passed" } });
    const t0 = Date.now() + 60_000;
    const { run, thirdAt } = await failThreeTimes(p, t0);

    const moved = p.said("moved");
    assert.equal(moved.length, 1, "review moves to the lead once");
    assert.deepEqual(moved[0].metadata.handover, { delivery: deliveryId, from: "ada", to: "linus" });
    assert.equal(p.said("warning").length, 1);
    assert.equal(stepsFor(p.look(), "ada").some((s) => s.kind === "review"), false, "ada no longer owes the review");
    assert.equal(stepsFor(p.look(), "linus").some((s) => s.kind === "review" && s.deliveryId === deliveryId), true, "the lead owes the review now");
    assert.equal((await run(thirdAt + 30 * 60_000)).woken.some((w) => w.agent === "ada"), false);
  }

  // 5) Assigned work stays with the IDE as today (never auto-handed-over, retries continue).
  {
    const p = team(t, { agents: { ada: { ide: "workbuddy" }, linus: { ide: "claude_code" } } });
    noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
    noteWindow(p.ctx, { agent: "linus", session: "cl-1", turn: "working" });
    assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "W9", content: "Stay with Ada" });
    const t0 = Date.now() + 60_000;
    const { run, thirdAt } = await failThreeTimes(p, t0);

    assert.equal(p.said("moved").length, 0, "assigned work is not handed over");
    assert.equal(p.said("warning").length, 1);
    assert.equal(stepsFor(p.look(), "ada")[0]?.taskId, "W9");
    const fourth = await run(thirdAt + WAKE_SCHEDULE_MS[2]);
    assert.equal(fourth.woken.some((w) => w.agent === "ada"), true, "assigned work still retries on schedule");
    assert.equal(p.said("warning").length, 1, "still only one warning");
  }
});

test("SW20-33 p4: reason 'out' does not count as a failed try, keeps until beside nextTryAt (or 6h without a day), notifies the lead once with open tasks and questions, and 'asks' keeps its detail", async (t) => {
  assert.equal(DEFERRED_RETRY_MS.out, 6 * 60 * 60_000, "without a reset day, out looks again every six hours");

  // 1) Out WITH an explicit reset ISO timestamp (`until`).
  {
    const p = team(t, { agents: { ada: { ide: "workbuddy" }, linus: { ide: "claude_code" } } });
    noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
    noteWindow(p.ctx, { agent: "linus", session: "cl-1", turn: "working" });
    assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "W1", content: "Build feature" });
    p.say("grace", "Which icon goes on top?", { to: ["ada"], type: "question" });

    const t0 = Date.now() + 60_000;
    const resetAt = new Date(t0 + 3 * 24 * 60 * 60_000 + 2 * 60 * 60_000).toISOString();
    let calls = 0;
    const engine = pretendEngine({
      skywakeFly: async () => {
        calls++;
        return { ok: false, sent: false, reason: "out", detail: "resets in 3 days and 2 hours", until: resetAt, way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", flew: false, windowOpen: true };
      },
    });
    const run = (at) => pulseIdleAgents({ ...p.now(), now: at, graceMs: 15_000, engine });

    const first = await run(t0);
    assert.equal(first.woken.length, 1);
    assert.equal(first.woken[0].state, "deferred");
    assert.equal(first.woken[0].reason, "out");
    assert.equal(first.woken[0].until, resetAt);
    assert.equal(first.woken[0].failedTries, 0, "out never counts as a failed try");
    assert.equal(first.woken[0].tries, 0);
    assert.equal(first.woken[0].nextTryAt, resetAt, "next try is scheduled at until");

    const rec = readWakeRecord(p.ctx, "ada");
    assert.equal(rec.state, "deferred");
    assert.equal(rec.reason, "out");
    assert.equal(rec.until, resetAt, "until is kept on the wake record beside nextTryAt");
    assert.equal(rec.nextTryAt, resetAt);
    assert.equal(rec.failedTries, 0);

    // Lead hears it once: who is out, until when, and which open tasks & questions it has.
    const notices = p.said("warning");
    assert.equal(notices.length, 1);
    assert.equal(notices[0].receiver, "linus", "sent to the lead");
    assert.equal(notices[0].metadata.reason, "out");
    assert.equal(notices[0].metadata.until, resetAt);
    assert.match(notices[0].content, /ada.*is out until /i);
    assert.ok(notices[0].content.includes(resetAt));
    assert.match(notices[0].content, /W1/);
    assert.match(notices[0].content, /Grace/);

    // Not called again before `until`, even if another task is assigned.
    assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "W2", content: "Another task" });
    assert.equal((await run(t0 + 60 * 60_000)).woken.length, 0);
    assert.equal((await run(Date.parse(resetAt) - 1)).woken.length, 0);
    assert.equal(calls, 1);
    assert.equal(p.said("warning").length, 1, "lead hears it once");

    // At `until`, SkyWake looks again (and still does not spam the lead a second time if still out).
    assert.equal((await run(Date.parse(resetAt))).woken.length, 1);
    assert.equal(calls, 2);
    assert.equal(p.said("warning").length, 1, "still only one out notice to the lead");
  }

  // 2) Out WITHOUT a reset day (`until: null`): looks again every 6 hours, lead notified once, no 30m blocked spam.
  {
    const p = team(t, { agents: { ada: { ide: "workbuddy" }, linus: { ide: "claude_code" } } });
    noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
    noteWindow(p.ctx, { agent: "linus", session: "cl-1", turn: "working" });
    assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "B1", content: "Check balance" });

    const t0 = Date.now() + 60_000;
    let modeOut = true;
    let calls = 0;
    const engine = pretendEngine({
      skywakeFly: async () => {
        calls++;
        if (modeOut) {
          return { ok: false, sent: false, reason: "out", detail: "No balance available", until: null, way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", flew: false, windowOpen: true };
        }
        return { ok: true, sent: true, flew: true, pointerFlown: true, way: "direct", detail: "Wake line left the box", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true };
      },
    });
    const run = (at) => pulseIdleAgents({ ...p.now(), now: at, graceMs: 15_000, engine });

    await run(t0);
    const rec = readWakeRecord(p.ctx, "ada");
    assert.equal(rec.until, null);
    assert.equal(rec.failedTries, 0);
    assert.equal(rec.nextTryAt, new Date(t0 + DEFERRED_RETRY_MS.out).toISOString(), "without until, next try is 6 hours later");
    assert.equal(p.said("warning").length, 1);
    assert.equal(p.said("warning")[0].receiver, "linus");
    assert.match(p.said("warning")[0].content, /ada.*is out.*No balance available.*6 hours/i);
    assert.match(p.said("warning")[0].content, /B1/);

    assert.equal((await run(t0 + 35 * 60_000)).woken.length, 0);
    assert.equal((await run(t0 + DEFERRED_RETRY_MS.out - 1)).woken.length, 0);
    assert.equal(calls, 1);

    // At 6 hours, it looks again; still out -> no second notice, no 30m blocked warning.
    await run(t0 + DEFERRED_RETRY_MS.out);
    assert.equal(calls, 2);
    assert.equal(p.said("warning").length, 1, "still only one notice to the lead");

    // Once topped up and woken successfully, until is cleared.
    modeOut = false;
    await run(t0 + 2 * DEFERRED_RETRY_MS.out);
    assert.equal(readWakeRecord(p.ctx, "ada").state, "sent");
    assert.equal(readWakeRecord(p.ctx, "ada").until, null);
  }

  // 3) Reason 'asks' stays non-counting, preserves the core's question detail, and tells the user after 5 minutes (not 30).
  {
    assert.equal(ASKS_REASON_WARN_MS, 5 * 60_000);
    const p = team(t, { agents: { ada: { ide: "workbuddy" }, linus: { ide: "claude_code" } } });
    noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle" });
    noteWindow(p.ctx, { agent: "linus", session: "cl-1", turn: "working" });
    assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "A1", content: "Waiting on user dialog" });
    const detail = 'It asks "Send message?" ("Send message", "Clear queue", "Close"). Answer it in its window.';
    const engine = pretendEngine({
      skywakeFly: async () => ({ ok: false, sent: false, reason: "asks", detail, way: "direct", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", flew: false, windowOpen: true }),
    });
    const t0 = Date.now() + 60_000;
    const run = (at) => pulseIdleAgents({ ...p.now(), now: at, graceMs: 15_000, engine });

    const first = await run(t0);
    assert.equal(first.woken[0].state, "deferred");
    assert.equal(first.woken[0].reason, "asks");
    assert.equal(first.woken[0].failedTries, 0);
    assert.equal(readWakeRecord(p.ctx, "ada").detail, detail);
    assert.equal(p.said("warning").length, 0, "no warning immediately");

    // Retries at 2m and just before 5m stay quiet; the next retry after 5m tells the user once (well before 30m).
    await run(t0 + 2 * 60_000);
    assert.equal(p.said("warning").length, 0, "no warning at 2 minutes");

    await run(t0 + ASKS_REASON_WARN_MS - 1);
    assert.equal(p.said("warning").length, 0, "quiet even on a wake just before 5 minutes");

    await run(t0 + ASKS_REASON_WARN_MS + 2 * 60_000);
    const warnings = p.said("warning");
    assert.equal(warnings.length, 1, "user is told once after 5 minutes for asks");
    assert.equal(warnings[0].receiver, "human");
    assert.ok(warnings[0].content.includes('It asks "Send message?"'));

    await run(t0 + 30 * 60_000);
    assert.equal(p.said("warning").length, 1, "no second warning at 30 minutes");
  }
});

test("SW20-33 answered: after three failed tries an 'answered' step rests with no user warning until a new sign of life", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" }, grace: { ide: "opencode" }, linus: { ide: "claude_code" } } });
  const t0 = Date.now() + 60_000;
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle", now: t0 - 30_000 });
  noteWindow(p.ctx, { agent: "grace", session: "oc-1", turn: "working", now: t0 });
  noteWindow(p.ctx, { agent: "linus", session: "cl-1", turn: "working", now: t0 });

  // Ada asked Grace a question, and Grace answered it -> Ada has only an "answered" step.
  const q = p.say("ada", "Which port does the page use?", { to: ["grace"], type: "question" });
  p.say("grace", "Port 4151.", { to: ["ada"], replyTo: q.id });
  assert.equal(stepsFor(p.look(), "ada")[0]?.kind, "answered", "setup puts an answered step on top");

  let calls = 0;
  const engine = pretendEngine({
    skywakeFly: async () => {
      calls += 1;
      return { ok: false, sent: false, reason: "no_chat_box", detail: "Nothing in its window looks like its chat box.", way: null, tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", flew: false, windowOpen: true };
    },
  });
  const run = (at) => pulseIdleAgents({ ...p.now(), now: at, graceMs: 0, engine });

  // Three failed tries on schedule (0m, +2m, +7m).
  await run(t0);
  await run(t0 + WAKE_SCHEDULE_MS[0]);
  const thirdAt = t0 + WAKE_SCHEDULE_MS[0] + WAKE_SCHEDULE_MS[1];
  await run(thirdAt);
  assert.equal(calls, 3, "three failed tries ran");
  assert.equal(p.said("warning").length, 0, "user gets no warning for an answered step");

  // Past 15m, 1h, and 4h with no new sign of life: rests completely, still zero warnings.
  await run(thirdAt + WAKE_SCHEDULE_MS[2] + 60_000);
  await run(thirdAt + 60 * 60_000);
  await run(thirdAt + 4 * 3_600_000);
  assert.equal(calls, 3, "answered step rests after three failed tries while IDE stays silent");
  assert.equal(p.said("warning").length, 0, "still zero user warnings while resting");

  // Once Ada shows a newer sign of life (lastAct > last try), it wakes again with a fresh cycle.
  const aliveAt = thirdAt + 4 * 3_600_000 + 60_000;
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle", now: aliveAt });
  await run(aliveAt + 60_000);
  assert.equal(calls, 4, "wakes again once IDE shows a sign of life later than the last try");
  assert.equal(readWakeRecord(p.ctx, "ada").failedTries, 1, "fresh retry cycle started after sign of life");
  assert.equal(p.said("warning").length, 0, "still no user warning");

  // Real work arriving while resting on an answered step still wakes the IDE right away.
  await run(aliveAt + 60_000 + WAKE_SCHEDULE_MS[0]);
  const secondThirdAt = aliveAt + 60_000 + WAKE_SCHEDULE_MS[0] + WAKE_SCHEDULE_MS[1];
  await run(secondThirdAt);
  await run(secondThirdAt + 60 * 60_000);
  assert.equal(calls, 6, "rests again after a second cycle of three failed tries");
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "REAL-1", content: "Real work arrives" });
  await run(secondThirdAt + 61 * 60_000);
  assert.equal(calls, 7, "new real duty wakes the resting IDE immediately");
});

test("SW20-45 private: out notice in Everyone names only room questions and never leaks private words, sender or id", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" }, grace: { ide: "opencode" }, linus: { ide: "claude_code" } } });
  const t0 = Date.now() + 60_000;
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle", now: t0 - 30_000 });
  noteWindow(p.ctx, { agent: "grace", session: "oc-1", turn: "working", now: t0 });
  noteWindow(p.ctx, { agent: "linus", session: "cl-1", turn: "working", now: t0 });

  // Private question from the user (older, so it is even top of Ada's list) + public question in Everyone.
  const privWords = "Private salary spreadsheet note";
  const qPriv = p.say("human", privWords, { to: ["ada"], type: "question", chat: "ada" });
  const qPub = p.say("grace", "Which port should we check?", { to: ["ada"], type: "question" });

  const untilIso = new Date(t0 + 3 * 24 * 3_600_000).toISOString();
  const engine = pretendEngine({
    skywakeFly: async () => ({
      ok: false,
      sent: false,
      reason: "out",
      detail: "WorkBuddy has reached its limit: “resets in 3 days”.",
      until: untilIso,
      way: null,
      tier: "skywake",
      system: "windows",
      systemLabel: "Windows",
      pc: "PC-TEST",
      flew: false,
      windowOpen: true,
    }),
  });

  await pulseIdleAgents({ ...p.now(), now: t0, graceMs: 0, engine });

  const notices = p.said("warning").filter((m) => m.metadata?.out === true);
  assert.equal(notices.length, 1, "one out notice posted to the room");
  const notice = notices[0];
  assert.equal(notice.metadata?.chat ?? "everyone", "everyone");
  assert.ok(notice.content.includes("Which port should we check?"), "room question words are included");
  assert.ok(notice.content.includes("OpenCode (grace)"), "room question sender is included");
  assert.deepEqual(notice.metadata.questions, [qPub.id], "only room question id is in metadata.questions");

  const fullText = notice.content;
  const fullMeta = JSON.stringify(notice.metadata);
  assert.equal(fullText.includes(privWords), false, "private words never appear in out notice text");
  assert.equal(fullText.includes("Private salary"), false, "no snippet of private words appears");
  assert.equal(fullText.includes("the user"), false, "private sender never appears in out notice text");
  assert.equal(fullText.includes(qPriv.id), false, "private message id never appears in out notice text");
  assert.equal(fullMeta.includes(qPriv.id), false, "private message id never appears in out notice metadata");
  assert.equal(fullMeta.includes("human"), false, "private sender never appears in out notice metadata");
  assert.equal(notice.metadata.taskId, null, "no private taskId leaked");

  // Also check that a 3-failed-tries warning on a private-chat question stays in that private chat, never in Everyone.
  const p2 = team(t, { agents: { ada: { ide: "workbuddy" }, linus: { ide: "claude_code" } } });
  const t1 = Date.now() + 60_000;
  noteWindow(p2.ctx, { agent: "ada", session: "wb-1", turn: "idle", now: t1 - 30_000 });
  noteWindow(p2.ctx, { agent: "linus", session: "cl-1", turn: "working", now: t1 });
  const qPriv2 = p2.say("human", "Private diary entry", { to: ["ada"], type: "question", chat: "ada" });
  const failEng = pretendEngine({
    skywakeFly: async () => ({ ok: false, sent: false, reason: "no_chat_box", detail: "No chat box", way: null, tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", flew: false, windowOpen: true }),
  });
  const run2 = (at) => pulseIdleAgents({ ...p2.now(), now: at, graceMs: 0, engine: failEng });
  await run2(t1);
  await run2(t1 + WAKE_SCHEDULE_MS[0]);
  await run2(t1 + WAKE_SCHEDULE_MS[0] + WAKE_SCHEDULE_MS[1]);
  const everyoneWarn = p2.messages().filter((m) => (m.metadata?.chat ?? "everyone") === "everyone" && (String(m.content).includes(qPriv2.id) || String(m.content).includes("Private diary") || JSON.stringify(m.metadata ?? {}).includes(qPriv2.id)));
  assert.equal(everyoneWarn.length, 0, "private-chat wake warning never leaks its id or words into Everyone");
  const privWarn = p2.said("warning");
  assert.equal(privWarn.length, 1);
  assert.equal(privWarn[0].metadata?.chat, "ada", "private-chat wake warning stays in the private chat");

  // Private "answered" step (obligations.mjs:438 omits .chat) mentioning a task id must not leak taskId into out notice.
  const p3 = team(t, { agents: { ada: { ide: "workbuddy" }, linus: { ide: "claude_code" } } });
  const t2 = Date.now() + 60_000;
  noteWindow(p3.ctx, { agent: "ada", session: "wb-1", turn: "idle", now: t2 - 30_000 });
  noteWindow(p3.ctx, { agent: "linus", session: "cl-1", turn: "working", now: t2 });
  const qAns = p3.say("ada", "Private question about PRIV-99", { to: ["human"], type: "question", chat: "ada" });
  const rAns = p3.say("human", "Private reply for PRIV-99", { to: ["ada"], replyTo: qAns.id, chat: "ada" });
  assert.equal(stepsFor(p3.look(), "ada")[0]?.kind, "answered");
  assert.equal(stepsFor(p3.look(), "ada")[0]?.chat, undefined, "answered step itself has no chat field");
  assert.equal(stepsFor(p3.look(), "ada")[0]?.taskId, "PRIV-99");
  await pulseIdleAgents({ ...p3.now(), now: t2, graceMs: 0, engine });
  const ansNotices = p3.said("warning").filter((m) => m.metadata?.out === true);
  assert.equal(ansNotices.length, 1);
  assert.equal(ansNotices[0].metadata.taskId, null, "private answered step taskId never leaks into Everyone out notice");
  assert.equal(JSON.stringify(ansNotices[0]).includes("PRIV-99"), false, "no private task id anywhere in out notice");
  assert.equal(JSON.stringify(ansNotices[0]).includes(rAns.id), false, "no private reply id anywhere in out notice");
});

test("SW20-45 out: rests until reset day while silent, looks again once on a newer sign of life without re-notifying on same-day drift, notifies on a different day, and wakes once topped up", async (t) => {
  const p = team(t, { agents: { ada: { ide: "workbuddy" }, linus: { ide: "claude_code" } } });
  const t0 = Date.now() + 60_000;
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle", now: t0 - 30_000 });
  noteWindow(p.ctx, { agent: "linus", session: "cl-1", turn: "working", now: t0 });
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "OUT-SIGN-1", content: "Finish the report" });

  // Mid-day UTC reset date 3 days ahead so +1s drift stays on the same UTC day.
  const d0 = new Date(t0);
  const untilBase = Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), d0.getUTCDate() + 3, 12, 0, 0);
  const untilIso = new Date(untilBase).toISOString();
  const nextDayIso = new Date(untilBase + 2 * 24 * 3_600_000).toISOString();
  let mode = "day1";
  let calls = 0;
  const engine = pretendEngine({
    skywakeFly: async () => {
      calls += 1;
      if (mode === "day1" || mode === "day2") {
        const until = mode === "day1" ? new Date(Date.parse(untilIso) + (calls - 1) * 1000).toISOString() : nextDayIso;
        return {
          ok: false,
          sent: false,
          reason: "out",
          detail: mode === "day1" ? "WorkBuddy has reached its limit: “resets in 3 days”." : "WorkBuddy has reached its limit: “resets in 5 days”.",
          until,
          way: null,
          tier: "skywake",
          system: "windows",
          systemLabel: "Windows",
          pc: "PC-TEST",
          flew: false,
          windowOpen: true,
        };
      }
      return {
        ok: true,
        sent: true,
        reason: null,
        detail: "The line left its chat box.",
        way: "own",
        tier: "skywake",
        system: "windows",
        systemLabel: "Windows",
        pc: "PC-TEST",
        flew: true,
        windowOpen: true,
      };
    },
  });
  const run = (at) => pulseIdleAgents({ ...p.now(), now: at, graceMs: 0, engine });

  // First try finds Ada out for 3 days and notifies the lead once.
  await run(t0);
  assert.equal(calls, 1);
  assert.equal(p.said("warning").filter((m) => m.metadata?.out).length, 1, "lead told once");
  assert.equal(readWakeRecord(p.ctx, "ada").nextTryAt, untilIso, "precise retry time kept");

  // No sign of life since t0: stays at rest for hours and days before until.
  await run(t0 + 10 * 60_000);
  await run(t0 + 6 * 3_600_000);
  await run(t0 + 24 * 3_600_000);
  assert.equal(calls, 1, "not called while silent before the reset day");

  // Newer sign of life after t0 while still out (with +1s relative-deadline drift on the same day):
  // looked at again ONCE, precise nextTryAt updated, and lead is NOT told a second time for the same reset day.
  const sign1 = t0 + 25 * 3_600_000;
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle", now: sign1 });
  await run(sign1 + 60_000);
  assert.equal(calls, 2, "looked at again right away after a newer sign of life (same duty included)");
  assert.equal(readWakeRecord(p.ctx, "ada").nextTryAt, new Date(Date.parse(untilIso) + 1000).toISOString(), "precise drifted retry time preserved");
  assert.equal(p.said("warning").filter((m) => m.metadata?.out).length, 1, "lead is not told a second time for same-day drift");

  // One minute and one hour later without another sign of life: NOT called again.
  await run(sign1 + 2 * 60_000);
  await run(sign1 + 60 * 60_000);
  assert.equal(calls, 2, "looked at once per sign of life, not every minute");

  // A newer sign of life where the window now names a DIFFERENT reset day: notifies the lead once for the new day.
  mode = "day2";
  const sign2 = sign1 + 2 * 3_600_000;
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle", now: sign2 });
  await run(sign2 + 60_000);
  assert.equal(calls, 3, "looked at once after second sign of life");
  assert.equal(readWakeRecord(p.ctx, "ada").nextTryAt, nextDayIso, "precise retry time updated to new reset day");
  assert.equal(p.said("warning").filter((m) => m.metadata?.out).length, 2, "lead is notified once when the reset day changes");

  // Account topped up and Ada shows a newer sign of life: wakes immediately and clears out state.
  mode = "ok";
  const sign3 = sign2 + 2 * 3_600_000;
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle", now: sign3 });
  await run(sign3 + 60_000);
  assert.equal(calls, 4, "topped-up IDE wakes immediately after a newer sign of life");
  assert.equal(readWakeRecord(p.ctx, "ada").state, "sent");
  assert.equal(readWakeRecord(p.ctx, "ada").until, null);
});

test("UP19-01: chat:'human' messages directed to an IDE remain wake-eligible and share handover/out visibility while private IDE chats stay private", async (t) => {
  assert.equal(isSharedChat("everyone"), true);
  assert.equal(isSharedChat("human"), true, "human room is treated as a shared room, not a private 1-on-1 IDE chat");
  assert.equal(isSharedChat("ada"), false, "private IDE chat remains private");

  const p = team(t, { agents: { ada: { ide: "workbuddy" }, linus: { ide: "claude_code" } } });
  const t0 = Date.now() + 60_000;
  noteWindow(p.ctx, { agent: "ada", session: "wb-1", turn: "idle", now: t0 - 30_000 });
  noteWindow(p.ctx, { agent: "linus", session: "cl-1", turn: "working", now: t0 });

  // A direct question from the human in the human room (`chat: "human"`) directed to Ada.
  const humanMsg = p.bus().publish({
    sender: "human",
    receiver: "ada",
    role: "supervisor",
    type: "human_input",
    content: "@ada please summarize the status in the human room",
    metadata: { chat: "human", to: ["ada"] },
  });
  // Plus a truly private 1-on-1 question in Ada's private chat that must never leak to Everyone.
  p.say("human", "secret private token discussion", { chat: "ada", to: ["ada"] });

  // Direct supervisor helper assertions (strictly fail on predecessor e4a98a5):
  const snap = p.look();
  assert.equal(stepChatOf(snap, { messageId: humanMsg.id, chat: "everyone" }), "human", "stepChatOf preserves chat:'human' from the message");
  const synthetic = {
    ...snap,
    duties: [
      { who: "ada", kind: "answer", chat: "human", messageId: humanMsg.id, from: "human" },
      { who: "ada", kind: "answer", chat: "ada", messageId: "priv_1", from: "human" },
    ],
  };
  const shared = publicOpenFor(synthetic, "ada");
  assert.deepEqual(shared.questionDuties.map((d) => d.messageId), [humanMsg.id], "publicOpenFor includes chat:'human' duties and excludes private IDE chats");

  let failMode = "fail";
  const engine = pretendEngine({
    skywakeFly: async () =>
      failMode === "fail"
        ? { ok: false, sent: false, reason: "no_chat_box", detail: "Its chat box wasn't found", way: null, tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", flew: false, windowOpen: true }
        : { ok: false, sent: false, reason: "out", detail: "No balance available", until: null, way: null, tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", flew: false, windowOpen: true },
  });

  // Three failed tries on the chat:"human" question wake Ada, warn in chat:"human", and hand over to Linus without leaking the private IDE chat.
  await pulseIdleAgents({ ...p.now(), now: t0, graceMs: 0, engine });
  await pulseIdleAgents({ ...p.now(), now: t0 + 2 * 60_000, graceMs: 0, engine });
  const third = await pulseIdleAgents({ ...p.now(), now: t0 + 5 * 60_000, graceMs: 0, engine });
  assert.equal(third.warned.includes("ada"), true);

  const warnings = p.said("warning");
  assert.equal(warnings.length, 1);
  assert.ok(["human", "everyone"].includes(warnings[0].metadata.chat), "warning posts in human room (or everyone until UP19-02 enables chat:'human' in chat.mjs)");
  assert.doesNotMatch(warnings[0].content, /secret private token discussion/);

  const moved = p.said("moved");
  assert.equal(moved.length, 1, "owed answer in chat:'human' is handed over to the lead after 3 failed tries");
  assert.equal(moved[0].receiver, "linus");
  assert.ok(["human", "everyone"].includes(moved[0].metadata.chat));
  assert.match(moved[0].content, /summarize the status in the human room/);
  assert.doesNotMatch(moved[0].content, /secret private token discussion/);

  // And when Ada goes out on a second chat:'human' question, out notice in Everyone includes it while still hiding the private IDE chat.
  p.bus().publish({
    sender: "human",
    receiver: "ada",
    role: "supervisor",
    type: "human_input",
    content: "@ada second human-room check",
    metadata: { chat: "human", to: ["ada"] },
  });
  failMode = "out";
  await pulseIdleAgents({ ...p.now(), now: t0 + 20 * 60_000, graceMs: 0, engine });
  const outMsg = p.said("warning").find((m) => m.metadata?.out);
  assert.ok(outMsg, "lead receives out notice");
  assert.match(outMsg.content, /second human-room check/);
  assert.doesNotMatch(outMsg.content, /secret private token discussion/, "private 1-on-1 IDE chat still never leaks");
});

test("CM-01: askFirst locks judgeEdit, judgeCommit, and checkAgentScope even when supervision is off or paused, and unlocks upon human approval", async (t) => {
  const { judgeEdit } = await import("../lib/edit-rules.mjs");
  const { judgeCommit } = await import("../lib/commit-rules.mjs");
  const { checkAgentScope } = await import("../lib/verifier.mjs");
  const { switchControl } = await import("../lib/guidance.mjs");

  const p = team(t, {
    repo: true,
    supervision: { mode: "off" },
    agents: {
      ada: { ide: "workbuddy", owns: ["src/**"] },
      linus: { ide: "claude_code", owns: ["docs/**"] },
    },
  });
  p.write("src/feature.mjs", "export const v = 1;\n");
  git(p.root, "add", "src/feature.mjs");

  const askMsg = p.bus().publish({
    sender: "human",
    receiver: "ada",
    role: "supervisor",
    type: "human_input",
    content: "@ada plan src/feature.mjs changes first",
    metadata: { chat: "everyone", to: ["ada"], askFirst: true },
  });

  // Pause control too: askFirst is a direct user hold and must still block!
  switchControl({ ...p.ctx, manifest: p.manifest(), bus: p.bus() }, { agent: "ada", paused: true });

  const editLocked = judgeEdit({ ...p.ctx, manifest: p.manifest(), agent: "ada", cwd: p.root, paths: ["src/feature.mjs"] });
  assert.equal(editLocked.ok, false, "judgeEdit blocks while askFirst is unapproved");
  assert.equal(editLocked.mode, "block", "judgeEdit forces mode:'block' even when supervision.mode is off");

  const commitLocked = judgeCommit({
    ...p.ctx,
    manifest: p.manifest(),
    agent: "ada",
    cwd: p.root,
    command: 'git commit -m "sneak" -- src/feature.mjs',
  });
  assert.ok(commitLocked, "judgeCommit returns a refusal object");
  assert.equal(commitLocked.ok, false, "judgeCommit blocks while askFirst is unapproved");
  assert.equal(commitLocked.mode, "block");

  const scopeLocked = checkAgentScope({
    agentName: "ada",
    manifest: p.manifest(),
    cwd: p.root,
    repoRoot: p.root,
    storageDir: p.ctx.storageDir,
    mode: "staged",
  });
  assert.equal(scopeLocked.passed, false, "checkAgentScope --staged fails while askFirst is unapproved");
  assert.match(scopeLocked.summary, /Ask me first/i);

  // Another IDE without askFirst is unaffected.
  p.write("docs/notes.md", "# ok\n");
  const linusEdit = judgeEdit({ ...p.ctx, manifest: p.manifest(), agent: "linus", cwd: p.root, paths: ["docs/notes.md"] });
  assert.equal(linusEdit.ok, true);

  // Once the human approves askFirst, all three gates unlock immediately.
  p.bus().publish({
    sender: "human",
    receiver: "ada",
    role: "supervisor",
    type: "human_input",
    content: "Yes, go ahead.",
    metadata: { chat: "everyone", to: ["ada"], approvedAskFirst: askMsg.id },
  });

  assert.equal(judgeEdit({ ...p.ctx, manifest: p.manifest(), agent: "ada", cwd: p.root, paths: ["src/feature.mjs"] }).ok, true);
  assert.equal(
    judgeCommit({ ...p.ctx, manifest: p.manifest(), agent: "ada", cwd: p.root, command: 'git commit -m "ok" -- src/feature.mjs' }),
    null,
  );
  const scopeUnlocked = checkAgentScope({
    agentName: "ada",
    manifest: p.manifest(),
    cwd: p.root,
    repoRoot: p.root,
    storageDir: p.ctx.storageDir,
    mode: "staged",
  });
  assert.equal(scopeUnlocked.passed, true, scopeUnlocked.summary);
});

test("CM-01: pulseIdleAgents treats 'propose' as actionable once to write the plan and never wakes while waitingOnUser is true", async (t) => {
  const { ACTIONABLE_KINDS } = await import("../lib/supervisor.mjs");
  assert.equal(ACTIONABLE_KINDS.has("propose"), true, "ACTIONABLE_KINDS includes propose");

  const p = team(t, { agents: { ada: { ide: "workbuddy" }, linus: { ide: "claude_code" } } });
  const t0 = Date.now() + 60_000;
  noteWindow(p.ctx, { agent: "ada", session: "wb-ask", turn: "idle", now: t0 - 30_000 });

  const askMsg = p.bus().publish({
    sender: "human",
    receiver: "ada",
    role: "supervisor",
    type: "human_input",
    content: "@ada propose a plan before touching files",
    metadata: { chat: "everyone", to: ["ada"], askFirst: true },
  });

  let wakeCalls = 0;
  const wakeImpl = async () => {
    wakeCalls += 1;
    return { ok: true, state: "sent", tier: "skywake", way: "own", pointerFlown: true, detail: "sent" };
  };

  // Before Ada posts a plan, pulseIdleAgents wakes Ada once so she writes her plan.
  const first = await pulseIdleAgents({ ...p.now(), now: t0, graceMs: 0, wakeImpl });
  assert.deepEqual(first.woken.map((w) => w.agent), ["ada"]);
  assert.equal(wakeCalls, 1);

  // Once Ada posts her plan (waitingOnUser === true), pulseIdleAgents must NOT wake Ada while waiting for the human's yes!
  p.bus().publish({
    sender: "ada",
    receiver: "human",
    role: "builder",
    type: "progress_report",
    content: "Here is my plan: 1) add helper, 2) add tests.",
    metadata: { chat: "everyone", replyTo: askMsg.id },
  });
  noteWindow(p.ctx, { agent: "ada", session: "wb-ask", turn: "idle", now: t0 + 10 * 60_000 });

  const whileWaiting = await pulseIdleAgents({ ...p.now(), now: t0 + 25 * 60_000, graceMs: 0, wakeImpl });
  assert.deepEqual(whileWaiting.woken, [], "never wakes an IDE while waitingOnUser is true");
  assert.equal(wakeCalls, 1);
});

test("IM-01: wakeEvidence rejects conflicting explicit assignmentId on same taskId", async (t) => {
  const { writeWakeRecord, verifyPendingWakes, readWakeRecord } = await import("../lib/wake.mjs");
  const p = team(t, { agents: { ada: { ide: "workbuddy" }, linus: { ide: "claude_code" } } });
  const t0 = Date.now() - 10_000;
  const sentIso = new Date(t0).toISOString();
  writeWakeRecord(p.ctx, "ada", {
    dutyKey: "work:msg_new_assign",
    taskId: "T9",
    assignmentId: "msg_new_assign",
    state: "sent",
    sentAt: sentIso,
    tier: "skywake",
    tries: 1,
    failedTries: 0,
  });

  // Message posted after sentAt for the SAME taskId "T9", but explicitly tagged with an OLD assignmentId.
  p.bus().publish({
    sender: "ada",
    receiver: "linus",
    role: "builder",
    type: "progress_report",
    timestamp: new Date(t0 + 2000).toISOString(),
    content: "Late note about superseded revision",
    metadata: { taskId: "T9", assignmentId: "msg_old_assign" },
  });

  const verified1 = verifyPendingWakes(p.ctx, { now: t0 + 3000, messages: p.bus().messages });
  assert.equal(verified1.length, 0, "conflicting explicit assignmentId must not verify the new wake");
  assert.equal(readWakeRecord(p.ctx, "ada").state, "sent");

  // Message with the matching assignmentId DOES verify it.
  p.bus().publish({
    sender: "ada",
    receiver: "linus",
    role: "builder",
    type: "progress_report",
    timestamp: new Date(t0 + 4000).toISOString(),
    content: "Working on new revision",
    metadata: { taskId: "T9", assignmentId: "msg_new_assign" },
  });
  const verified2 = verifyPendingWakes(p.ctx, { now: t0 + 5000, messages: p.bus().messages });
  assert.equal(verified2.length, 1, "matching assignmentId verifies the wake");
  assert.equal(readWakeRecord(p.ctx, "ada").state, "verified_awake");
});

test("IM-01: supervision-cli phase uses sign(flags), plans --track=<missing> stays honest, plans --for=main works, decide validates args, and edit-rules blocks .DELEGATOR case-insensitively", async (t) => {
  const { createSupervisionCommands } = await import("../lib/supervision-cli.mjs");
  const { createMcpStdioHandler } = await import("../lib/mcp-stdio.mjs");
  const { createContractCommands } = await import("../lib/contract-cli.mjs");
  const { judgeEdit } = await import("../lib/edit-rules.mjs");
  const { buildCmdShellInvocation } = await import("../lib/connectors/ide-wake.mjs");

  const savedAgentEnv = Object.fromEntries(AGENT_ENV.map((k) => [k, process.env[k]]));
  for (const k of AGENT_ENV) delete process.env[k];
  t.after(() => {
    for (const [k, v] of Object.entries(savedAgentEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const p = team(t, { agents: { ada: { ide: "workbuddy" }, linus: { ide: "claude_code" } } });
  const mcp = createMcpStdioHandler({ repoRoot: p.root, storageDir: p.ctx.storageDir, manifest: p.manifest, caller: "agent", seen: { env: {} } });
  t.after(() => mcp.cancelAll());
  await mcp.callTool("delegator_plan", { sender: "linus", for: "main", title: "Main wave", phases: ["First main phase"] });
  await mcp.callTool("delegator_plan", { sender: "linus", for: "ada", title: "Ada plan", phases: ["Ada p1"] });

  // 1) Unknown --track must NOT silently fall back to the main track.
  const missing = await mcp.callTool("delegator_plans", { track: "does-not-exist" });
  assert.equal(missing.missingTrack, "does-not-exist");
  assert.equal(missing.main.total, 0);
  assert.deepEqual(missing.members, []);

  // 2) plans --for=main must return main plan cleanly instead of throwing "Nobody here is called main".
  const mainOnly = await mcp.callTool("delegator_plans", { agent: "main" });
  assert.equal(mainOnly.main.title, "Main wave");
  assert.deepEqual(mainOnly.members, []);

  // 3) CLI `phase` passes the whole `flags` object to sign(flags), NOT flags.from (prevents TypeError and spoofing).
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  const prevCode = process.exitCode;
  try {
    console.log = (s) => logs.push(String(s));
    console.error = (s) => logs.push(String(s));
    const cmds = createSupervisionCommands({
      loadManifest: () => ({ manifest: p.manifest, root: p.root }),
      yours: () => false,
    });
    // Running `phase p1 --from=ada` must mark Ada's phase (not throw TypeError or spoof HUMAN).
    await cmds.phase(["p1", "--from=ada"]);
    assert.notEqual(process.exitCode, 2, `phase --from=ada should succeed, got: ${logs.join("\n")}`);
    assert.match(logs.join("\n"), /Marked p1 done: Ada p1/);
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = prevCode;
  }

  // 4) decide CLI validates missing --verdict / --agent cleanly (no literal "?").
  const errs = [];
  const origExit = process.exit;
  try {
    console.error = (s) => errs.push(String(s));
    process.exit = (code) => { throw Object.assign(new Error(`exit:${code}`), { code }); };
    const contractCmds = createContractCommands({ loadManifest: () => ({ manifest: p.manifest, root: p.root }), yours: () => false });
    await assert.rejects(() => contractCmds.decide(["--from=linus", "--task=X1", "--accept"]), /exit:2/);
    assert.match(errs.join("\n"), /--verdict=accepted/);
    errs.length = 0;
    await assert.rejects(() => contractCmds.decide(["--from=linus", "--task=X1", "--verdict=accepted"]), /exit:2/);
    assert.match(errs.join("\n"), /--agent=<assignee>/);
  } finally {
    console.error = origErr;
    process.exit = origExit;
  }

  // 5) edit-rules keptFile blocks uppercase .DELEGATOR/ and AGENTS.MANIFEST.JSON paths too.
  const blockManifest = { ...p.manifest, supervision: { mode: "block" } };
  const badDel = judgeEdit({ repoRoot: p.root, storageDir: p.ctx.storageDir, manifest: blockManifest, agent: "ada", paths: [".DELEGATOR/messages/x.json"] });
  assert.equal(badDel.ok, false, ".DELEGATOR uppercase path must be blocked");
  const badTeam = judgeEdit({ repoRoot: p.root, storageDir: p.ctx.storageDir, manifest: blockManifest, agent: "ada", paths: ["AGENTS.MANIFEST.JSON"] });
  assert.equal(badTeam.ok, false, "AGENTS.MANIFEST.JSON uppercase path must be blocked");

  // 6) ide-wake win32 .cmd invocation helper avoids shell:true and neutralizes cmd metacharacters.
  assert.equal(typeof buildCmdShellInvocation, "function", "ide-wake exports buildCmdShellInvocation");
  const inv = buildCmdShellInvocation("C:\\tools\\ide.cmd", ["--prompt", "hi & calc | %PATH% > out.txt"]);
  assert.equal(inv.shell, false);
  assert.match(inv.command, /cmd\.exe$/i);
  assert.ok(inv.args.includes("/d") && inv.args.includes("/s") && inv.args.includes("/c"));
});
