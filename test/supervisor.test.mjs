/**
 * The program keeps the team on track: late answers, wrong files, a silent
 * delegator, two IDEs in circles. It explains first, holds later, and never
 * holds an IDE that wasn't there to read it.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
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
import { superviseOnce, turnEnd } from "../lib/supervisor.mjs";
import { activeLead, changeTeam, loadTeam, rememberTeam } from "../lib/team.mjs";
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
  assert.match(cli(project.root, ["watch", "ada"]).out, /has never reported/);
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
  const p = team(t, { repo: true, files: { "docs/x.md": "old\n" }, agents: { ada: { worktree: "ada-asks" } } });
  const folder = join(dirname(p.root), "ada-asks");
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
  const p = team(t, { repo: true, files: { "docs/x.md": "old\n", "pages/a.js": "a\n" }, agents: { ada: { worktree: "ada-held" } } });
  const folder = join(dirname(p.root), "ada-held");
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
  const p = team(t, { repo: true, files: { "docs/x.md": "old\n", "pages/a.js": "a\n" }, agents: { ada: { worktree: "ada-folder" } } });
  const folder = join(dirname(p.root), "ada-folder");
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
