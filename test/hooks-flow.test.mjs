/**
 * What the hooks decide over a whole turn: who hears what, when, and only
 * once. Here run() is called directly; hooks.test.mjs starts the real program.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setPaused } from "../lib/cases.mjs";
import { postMessage } from "../lib/chat.mjs";
import { correct } from "../lib/guidance.mjs";
import { modelInLog, run } from "../lib/hooks/run.mjs";
import { RULES, ruleFiles } from "../lib/hooks/rules.mjs";
import { commandIn, teamLine, youAreThere } from "../lib/hooks/team-line.mjs";
import { listPermissions, openPermission } from "../lib/permissions.mjs";
import { presenceOf, readWindow, seenAt } from "../lib/presence.mjs";
import { situation } from "../lib/obligations.mjs";
import { writePlan } from "../lib/plans.mjs";
import { nextStep } from "../lib/supervision-tools.mjs";
import { logoFile } from "../lib/logos.mjs";
import { changeTeam, leadershipOf, loadTeam, proposeTeamChange, rememberTeam } from "../lib/team.mjs";
import { eventually } from "./helpers.mjs";
import { cli, makeProject, readyPlans } from "./team-helpers.mjs";

const ATTENDED = { CLAUDE_CODE_SESSION_ATTENDED: "1" };
const later = (ms, fn) => new Promise((done) => setTimeout(() => done(fn()), ms));
/** Our answer, wherever an IDE reads it. */
const text = (r) => {
  if (r.stderr) return r.stderr;
  const j = r.stdout ? JSON.parse(r.stdout) : null;
  return j?.hookSpecificOutput?.additionalContext ?? j?.hookSpecificOutput?.permissionDecisionReason ?? j?.injectSteps?.[0]?.systemMessage?.systemMessage ?? j?.additional_context ?? j?.reason ?? j?.followup_message ?? "";
};

function team(t, { mode = "block", ides = { ada: "claude_code", linus: "codex", grace: "cursor" }, agents = {}, supervision = {} } = {}) {
  const manifest = {
    version: 1,
    project: "demo",
    defaultBranch: "main",
    leadership: { lead: "linus", backup: "" },
    supervision: { mode, ...supervision },
    shared: { owner: "", paths: ["package.json"] },
    agents: {
      ada: { role: "builder", branch: "main", owns: ["pages/**"] },
      linus: { role: "builder", branch: "main", owns: ["engine/**"] },
      grace: { role: "builder", branch: "main", owns: ["docs/**"] },
    },
  };
  for (const [name, ide] of Object.entries(ides)) manifest.agents[name].ide = ide;
  for (const [name, cfg] of Object.entries(agents)) manifest.agents[name] = { ...manifest.agents[name], ...cfg };
  const p = makeProject(t, { manifest, files: { "engine/a.js": "1\n" } });
  const ctx = { repoRoot: p.root, storageDir: p.storageDir, manifest };
  rememberTeam(ctx);
  // These turns are about listening and closeout, not about writing the plans.
  readyPlans(p, manifest);
  const inputs = {
    claude_code: (s) => ({ session_id: s, cwd: p.root }),
    codex: (s) => ({ session_id: s, cwd: p.root }),
    zcode: (s) => ({ session_id: s, cwd: p.root }),
    workbuddy: (s) => ({ session_id: s, cwd: p.root }),
    dsh: (s) => ({ session_id: s, cwd: p.root }),
    opencode: (s) => ({ sessionID: s, cwd: p.root }),
    antigravity: (s) => ({ conversationId: s, cwd: p.root }),
    cursor: (s) => ({ conversation_id: s, workspace_roots: [p.root], cursor_version: "3" }),
  };
  return {
    ...p,
    ctx,
    at: () => ({ ...ctx, manifest: loadTeam(ctx), bus: p.bus() }),
    say: (from, words, more = {}) => postMessage({ ...ctx, manifest: loadTeam(ctx), bus: p.bus() }, { from, text: words, ...more }),
    /** One hook call: ide, event, extra input, options. */
    hook: (ide, event, input = {}, { session = `${ide}-1`, env = ATTENDED, ...options } = {}) => run({ ide, event, root: p.root, input: { ...inputs[ide](session), ...input }, env, listenMs: 1500, waitForYou: 1500, ...options }),
    window: (agent, session) => readWindow(ctx, agent, session),
  };
}

// ── while it works ───────────────────────────────────────────────────────────

test("in guide mode a wrong edit goes through and is explained once, as soon as the IDE takes text", async (t) => {
  const p = team(t, { mode: "guide", ides: { ada: "antigravity", linus: "claude_code", grace: "cursor" } });
  const said = /only explains for now.*\nengine\/a\.js is Claude Code \(linus\)'s file\./;

  await p.hook("antigravity", "turn", { lastUserInput: "go", invocationNum: 0 });
  const wrong = { toolCall: { name: "edit_file", args: { Path: join(p.root, "engine/a.js") } } };
  assert.equal((await p.hook("antigravity", "before", wrong)).stdout, "{}");
  assert.equal((await p.hook("antigravity", "after", wrong)).stdout, "{}");
  assert.match(text(await p.hook("antigravity", "turn", { lastUserInput: "go", invocationNum: 1 })), said);
  await p.hook("antigravity", "before", wrong);
  assert.equal(text(await p.hook("antigravity", "turn", { lastUserInput: "go", invocationNum: 2 })), "", "once is enough");

  const cursor = { tool_name: "Write", tool_input: { path: join(p.root, "engine/a.js") } };
  assert.equal((await p.hook("cursor", "before", cursor)).stdout, "{}");
  assert.match(text(await p.hook("cursor", "after", cursor)), said);
  // Claude Code takes it at once.
  assert.match(text(await p.hook("claude_code", "before", { tool_name: "Edit", tool_input: { file_path: join(p.root, "docs/a.md") } })), /docs\/a\.md is Cursor \(grace\)'s file/);
  assert.match(p.messages().find((m) => m.metadata.kind === "would-block").content, /is about to edit engine\/a\.js, which is Claude Code \(linus\)'s\. With control on "block" that would be stopped\./);
});

test("a question waits for the end of the turn; you and a correction don't", async (t) => {
  const p = team(t);
  const tool = { tool_name: "Bash", tool_input: { command: "npm test" } };
  await p.hook("claude_code", "prompt", { prompt: "go" });
  const q = p.say("grace", "@ada which page comes first?");
  assert.equal(text(await p.hook("claude_code", "after", tool)), "");
  assert.equal(seenAt(p.ctx, q.id, "ada"), null);
  assert.equal(p.window("ada", "claude_code-1").doing, null);

  p.say("human", "@ada stop, the menu goes first");
  assert.match(text(await p.hook("claude_code", "after", tool)), /came in while you work\. Do it now[\s\S]*The user waits for your answer: “@ada stop, the menu goes first”/);
  correct(p.at(), { by: "linus", agent: "ada", text: "Use the shared button, not a new one" });
  // A helper it started can't pass that on, so it isn't told.
  assert.equal(text(await p.hook("claude_code", "after", { ...tool, agent_id: "helper-1" })), "");
  assert.match(text(await p.hook("claude_code", "after", tool)), /Codex \(linus\) corrects you: Use the shared button/);
  assert.equal(text(await p.hook("claude_code", "after", tool)), "", "and only once");

  const end = text(await p.hook("claude_code", "end"));
  assert.match(end, /which page comes first/);
});

test("Cursor takes no text with a prompt, so it gets everything with its first tool", async (t) => {
  const p = team(t);
  const q = p.say("linus", "@grace is the guide ready?");
  assert.deepEqual(JSON.parse((await p.hook("cursor", "prompt", { prompt: "go" })).stdout), { continue: true });
  assert.equal(seenAt(p.ctx, q.id, "grace"), null, "it wasn't shown, so it isn't seen");
  assert.match(text(await p.hook("cursor", "after", { tool_name: "Read", tool_input: {} })), /is the guide ready\?/);
  assert.ok(seenAt(p.ctx, q.id, "grace"));
});

test("an answer is the next step until something comes of it", async (t) => {
  const p = team(t);
  const next = () => nextStep(situation(p.at()), "ada");
  const start = (session) => p.hook("claude_code", "start", { source: "startup" }, { session });
  const end = (session, more = {}) => p.hook("claude_code", "end", { last_assistant_message: "Hello!", ...more }, { session });
  const asked = (words, answer, from = "linus") => p.say(from, answer, { replyTo: p.say("ada", words).id });

  // A real IDE read this, asked for its next step, heard that nothing waits, and did nothing.
  asked("@linus may I change docs/x.md?", "Approved. Make the change, then report the commit.");
  const told = /Codex \(linus\) answered “@linus may I change docs\/x\.md\?”:\nApproved\. Make the change, then report the commit\.\nGo on with that now, or finish if there is nothing to do\./;
  assert.match(text(await start("one")), told);
  const { step, text: nothing } = next();
  assert.equal(nothing, undefined);
  assert.equal(step.kind, "answered");
  assert.match(`${step.text}\n${step.before}`, told);
  assert.match(text(await end("one")), new RegExp(`before you finish: ${told.source}`));
  assert.equal(text(await end("one")), "", "once is enough");
  assert.match(text(await p.hook("claude_code", "prompt", { prompt: "and now?" }, { session: "one" })), /still open for you: go on with what Codex \(linus\) answered/);

  // Asking TheDelegator what to do isn't doing it. Running the tests is.
  const shell = (command) => p.hook("claude_code", "before", { tool_name: "Bash", tool_input: { command } }, { session: "one" });
  await shell(`node "C:/x/bin/delegator.mjs" next --agent=ada`);
  assert.equal(next().step.kind, "answered");
  await shell("npm test");
  assert.equal(next().text, "Nothing waits for you.");

  // So is saying something. And after half an hour it is history.
  asked("@linus and docs/y.md?", "That too.");
  next();
  assert.equal(next().step.kind, "answered");
  p.say("ada", "Both are done.");
  assert.equal(next().step, null);
  asked("@linus and docs/z.md?", "Yes.");
  next();
  const later = nextStep(situation({ ...p.at(), now: Date.now() + 31 * 60_000 }), "ada");
  assert.equal(later.step, null);

  // Another IDE's answer is no order, so it doesn't come back at the end.
  p.say("ada", "Done.");
  asked("@grace which page comes first?", "The start page.", "grace");
  await p.hook("claude_code", "prompt", { prompt: "go on" }, { session: "one" });
  assert.equal(next().step.kind, "answered");
  assert.equal(text(await end("one")), "");
});

test("an answer comes along with work that waits, and doesn't hide behind it", (t) => {
  const p = team(t);
  p.say("grace", "The start page.", { replyTo: p.say("ada", "@grace which page comes first?").id });
  p.say("linus", "@ada is the menu ready?");
  const first = nextStep(situation(p.at()), "ada");
  assert.equal(first.step.kind, "answer");
  assert.deepEqual(first.news.map((m) => m.text), ["The start page."]);
  assert.equal(first.then, undefined, "it is said already");
  assert.deepEqual(nextStep(situation(p.at()), "ada").then, ["go on with what Cursor (grace) answered"]);
});

test("your yes to a program is the next step too, your no is only news", async (t) => {
  const p = team(t);
  const card = (key, words) => {
    const { permission } = openPermission(p.ctx, { agent: "ada", key, tool: "start_adb_app", title: "Start an app" });
    const q = p.say("ada", `May I start an app (${key})?`, { to: ["human"], type: "question", metadata: { permission: permission.id } });
    p.say("human", words, { replyTo: q.id });
  };
  const next = () => nextStep(situation(p.at()), "ada");
  card("one", "Allow once");
  assert.match(next().step.before, /The user allowed “Start an app” once\. Make exactly the same call again now\./);
  p.say("ada", "Started.");
  card("two", "Deny");
  const { step, news } = next();
  assert.equal(step, null);
  assert.match(news[0].do, /said no to “Start an app”/);
});

test("a long question arrives whole, with the answers to pick from", async (t) => {
  const p = team(t);
  p.say("linus", `@ada ${"Think about the old page. ".repeat(20)}Which one?`, { type: "question", options: ["Keep both", "Replace it"], files: ["engine/a.js"] });
  const told = text(await p.hook("claude_code", "prompt", { prompt: "go" }));
  assert.match(told, /All of it:\n@ada Think about the old page\..*Which one\?/);
  assert.match(told, /Answers to pick from: Keep both \/ Replace it\nWith it: engine\/a\.js/);
});

test("what doesn't fit is announced, not swallowed", async (t) => {
  const p = team(t);
  for (let i = 1; i <= 7; i++) p.say("grace", `@ada question ${i}?`);
  const first = text(await p.hook("claude_code", "prompt", { prompt: "go" }));
  assert.match(first, /4\. .*question 4/s);
  assert.match(first, /And 3 more: call delegator_next/);
  assert.match(text(await p.hook("claude_code", "prompt", { prompt: "next" })), /question 5[\s\S]*question 7[\s\S]*Still open for you: answer Cursor \(grace\)/);
});

// ── arrival and wake contracts ────────────────────────────────────────────────

test("poll-only sessions get an explicit fallback reminder and never enter listening", async (t) => {
  const p = team(t, { ides: { ada: "dsh", linus: "opencode", grace: "claude_code" } });
  const deep = text(await p.hook("dsh", "start", {}, { session: "d1" }));
  assert.match(deep, /poll-only/);
  assert.match(deep, /next --agent=ada/);
  assert.match(deep, /delegator_wait/);
  assert.match(deep, /long-running tool calls? defers? hook delivery/i);
  assert.equal(text(await p.hook("dsh", "end", { last_assistant_message: "Done." }, { session: "d1" })), "");
  assert.notEqual(p.window("ada", "d1")?.turn, "listening");

  const open = text(await p.hook("opencode", "start", {}, { session: "o1" }));
  assert.match(open, /Wake mode: plugin/);
  assert.match(open, /automatic wake on/);
  assert.equal(text(await p.hook("opencode", "end", { last_assistant_message: "Done." }, { session: "o1" })), "");
  assert.equal(p.window("linus", "o1")?.turn, "listening", "the plugin watches after an idle end");

  // Hooked IDEs still hear the deferral boundary and can be woken.
  const claude = text(await p.hook("claude_code", "start", {}, { session: "c1" }));
  assert.match(claude, /Wake mode: beside/);
  assert.match(claude, /long-running tool calls? defers? hook delivery/i);
});

// ── listening ────────────────────────────────────────────────────────────────

test("an IDE that finished listens, and a message for it is its next turn", async (t) => {
  const p = team(t);
  const listenMs = 20000;
  const from = Date.now();
  const heard = p.hook("codex", "end", { last_assistant_message: "Done." }, { listenMs });
  await eventually(() => presenceOf(p.ctx, "linus").state === "listening");
  assert.equal(presenceOf(p.ctx, "linus").state, "listening");
  p.say("grace", "Just so everybody knows: the guide is done");
  await later(700, () => p.say("ada", "@linus may I change the engine?"));
  assert.match(text(await heard), /this came in for you:[\s\S]*may I change the engine\?/);
  assert.ok(Date.now() - from < 12000, "right away, not at the end of the waiting time");
  assert.equal(p.window("linus", "codex-1").turn, "working");

  // Its own question is answered while it listens.
  const q = p.say("linus", "@ada which one?");
  p.say("linus", "Yes", { replyTo: p.messages().find((m) => m.content.includes("may I")).id });
  const waits = p.hook("codex", "end", { last_assistant_message: "Asked." });
  await later(500, () => p.say("ada", "The blue one", { replyTo: q.id, checked: { tool: "npm test", result: "24 passed" } }));
  assert.match(text(await waits), /Claude Code \(ada\) answered “@ada which one\?”:\nThe blue one\nChecked: npm test, 24 passed\nGo on with that now, or finish if there is nothing to do\./);

  const nothing = await p.hook("codex", "end", { last_assistant_message: "Fine." });
  assert.equal(nothing.stdout, "");
  assert.equal(presenceOf(p.ctx, "linus").state, "idle");
});

test("you type while it listens: it stops, and takes nothing with it", async (t) => {
  const p = team(t);
  const listening = p.hook("codex", "end", {});
  await later(300, () => p.hook("codex", "prompt", { prompt: "something else" }));
  assert.equal((await listening).stdout, "");
  const q = p.say("ada", "@linus ready?");
  assert.equal(seenAt(p.ctx, q.id, "linus"), null);
  assert.match(text(await p.hook("codex", "end", {})), /ready\?/);

  // Escape: Codex says so, and nothing sends it back to work.
  await p.hook("codex", "stopped");
  assert.equal(presenceOf(p.ctx, "linus").state, "idle");
  p.say("ada", "@grace ready?");
  assert.equal((await p.hook("cursor", "end", { status: "aborted" })).stdout, "{}");
});

test("Claude Code listens beside its chat, after its own check", async (t) => {
  const p = team(t);
  const input = { prompt_id: "p1", last_assistant_message: "Done." };
  const [check, heard] = await Promise.all([p.hook("claude_code", "end", input), p.hook("claude_code", "listen", input), later(600, () => p.say("linus", "@ada one more thing"))]);
  assert.equal(check.stdout, "", "its chat is free at once");
  assert.deepEqual([heard.code, heard.stdout], [2, ""]);
  assert.match(heard.stderr, /this came in for you:[\s\S]*one more thing/);

  // The check sends it back: then nobody listens.
  p.say("human", "@ada and the menu?");
  const next = { prompt_id: "p2", last_assistant_message: "Done." };
  const [back, quiet] = await Promise.all([p.hook("claude_code", "end", next), p.hook("claude_code", "listen", next)]);
  assert.match(text(back), /and the menu\?/);
  assert.deepEqual([quiet.code, quiet.stderr], [0, ""]);

  // Nobody sits there: a script gets its result, not ten minutes of silence.
  await p.hook("claude_code", "end", { prompt_id: "p3", stop_hook_active: true }, { env: { CLAUDE_CODE_SESSION_ATTENDED: "0" }, session: "script" });
  await p.hook("codex", "end", {}, { env: { DELEGATOR_LISTEN: "0" }, session: "script" });
  assert.equal(p.window("ada", "script").turn, "idle", "nobody listens beside a script");
  assert.equal(p.window("linus", "script").listener, undefined, "nobody listened inside it");
});

test("two windows of one IDE: each message goes to one of them", async (t) => {
  const p = team(t);
  const both = [p.hook("codex", "end", {}, { session: "a" }), p.hook("codex", "end", {}, { session: "b" })];
  await later(300, () => p.say("ada", "@linus who takes this?"));
  const said = (await Promise.all(both)).map(text).filter(Boolean);
  assert.equal(said.length, 1);
  assert.match(said[0], /who takes this\?/);
});

test("an answer that never reached the IDE stays new", async (t) => {
  const p = team(t);
  const q = p.say("ada", "@linus ready?");
  let undo;
  assert.match(text(await p.hook("codex", "prompt", { prompt: "go" }, { taken: (fn) => (undo = fn) })), /ready\?/);
  undo(); // the window was closed before it could read it
  assert.equal(seenAt(p.ctx, q.id, "linus"), null);
  assert.match(text(await p.hook("codex", "prompt", { prompt: "go" })), /ready\?/);
});

// ── who is it? ───────────────────────────────────────────────────────────────

test("two members in one IDE: the model or the folder tells which", async (t) => {
  const p = team(t, { ides: { ada: "claude_code", linus: "claude_code", grace: "cursor" }, agents: { ada: { model: "haiku" }, linus: { model: "opus" } } });
  const log = join(p.root, "log.jsonl");
  const line = (model) => `{"type":"assistant","message":{"model":"${model}","content":[]}}\n`;
  writeFileSync(log, line("claude-haiku-5-5") + line("claude-opus-5-6") + '{"type":"user"}\n');
  assert.equal(modelInLog(log), "claude-opus-5-6");
  const who = async (input, session) => /tools your name is "(\w+)"/.exec(text(await p.hook("claude_code", "start", input, { session })))?.[1] ?? null;
  assert.equal(await who({ transcript_path: log }, "a"), "linus");
  assert.equal(await who({ model: "claude-haiku-5-5" }, "b"), "ada");
  // This time the hook says nothing about the model: it is who it was.
  assert.equal(await who({}, "a"), "linus");
  const lost = await p.hook("claude_code", "start", {}, { session: "c" });
  assert.match(text(lost), /can't tell which member of the team this window is: ada and linus/);

  const manifest = p.manifest();
  manifest.worktreeRoot = ".";
  manifest.agents.ada.worktree = "ada's folder";
  p.write("agents.manifest.json", JSON.stringify(manifest));
  assert.equal(await who({}, "early"), "linus", "ada's folder isn't there yet, and it still isn't ada in the main one");
  mkdirSync(join(p.root, "ada's folder", "src"), { recursive: true });
  assert.equal(await who({ cwd: join(p.root, "ada's folder", "src") }, "d"), "ada");
  assert.equal(await who({}, "e"), "linus", "and the main folder is of the one without a folder");
  manifest.agents.linus.worktree = "linus's folder";
  p.write("agents.manifest.json", JSON.stringify(manifest));
  assert.equal(await who({}, "f"), "linus", "or of the one whose folder isn't there, when the other one's is");
});

test("a change of the team counts at the next step, and strangers are left alone", async (t) => {
  const p = team(t);
  const edit = { tool_name: "Edit", tool_input: { file_path: join(p.root, "docs/a.md") } };
  assert.match(text(await p.hook("claude_code", "before", edit)), /Cursor \(grace\)'s file/);
  changeTeam({ ...p.ctx, change: { members: { grace: { owns: ["help/**"] }, ada: { owns: ["pages/**", "docs/**"] } } } });
  assert.equal((await p.hook("claude_code", "before", edit)).stdout, "");
  changeTeam({ ...p.ctx, change: { members: { ada: { remove: true } } } });
  assert.equal((await p.hook("claude_code", "start")).stdout, "", "it isn't in the team any more");
  // Settings for the whole PC reach every project. This one isn't ours.
  assert.equal((await p.hook("codex", "start", { cwd: tmpdir() }, { session: "elsewhere" })).stdout, "");
});

test("off and paused: messages still arrive with control off, and nothing does while paused", async (t) => {
  const p = team(t, { mode: "off" });
  const edit = { tool_name: "Edit", tool_input: { file_path: join(p.root, "engine/a.js") } };
  p.say("linus", "@ada ready?");
  assert.equal((await p.hook("claude_code", "before", edit)).stdout, "");
  assert.match(text(await p.hook("claude_code", "end")), /ready\?/);
  changeTeam({ ...p.ctx, change: { supervision: { mode: "block" } } });
  assert.match(text(await p.hook("claude_code", "before", edit)), /stopped this edit/);
  setPaused(p.ctx, { agent: "ada" });
  p.say("linus", "@ada and now?");
  assert.equal((await p.hook("claude_code", "before", edit)).stdout, "");
  assert.equal((await p.hook("claude_code", "prompt", { prompt: "go" })).stdout, "");
  assert.equal(presenceOf(p.ctx, "ada").state, "working");
});

// ── real tools ───────────────────────────────────────────────────────────────

const LABELS = { version: "7", at: "2026-01-01T00:00:00Z", tools: { inspect_web_page: { acts: false, family: "web" }, start_frida_session: { acts: true, family: "frida", title: "Start a Frida session", about: "Attaches to a program." } } };

test("REA reads freely, and what starts a program waits for your answer", async (t) => {
  const p = team(t);
  p.write(".delegator/supervision/rea-tools.json", JSON.stringify(LABELS));
  const rea = (tool, args) => ({ tool_name: `mcp__rea__${tool}`, tool_input: args });
  const look = rea("inspect_web_page", { url: "https://example.test/login?token=abc" });
  assert.equal((await p.hook("claude_code", "before", look)).stdout, "");
  await p.hook("claude_code", "after", look);
  p.say("ada", "It sends the password twice", { checked: { tool: "REA", result: "Two requests with the password" } });
  assert.match(text(await p.hook("codex", "before", look)), /Claude Code \(ada\) already checked exactly this today: Two requests with the password/);

  const act = rea("start_frida_session", { target: "demo.exe" });
  const answer = (words) => later(500, () => p.say("human", words, { replyTo: p.messages().findLast((m) => m.metadata.kind === "permission").id }));
  const [yes] = await Promise.all([p.hook("claude_code", "before", act), answer("Allow once")]);
  assert.equal(yes.stdout, "", "you said yes while it waited");
  const [no] = await Promise.all([p.hook("claude_code", "before", act), answer("Deny")]);
  assert.match(text(no), /The user said no to “Start a Frida session”/);
  const nobody = await p.hook("codex", "before", act);
  assert.match(text(nobody), /The user decides about “Start a Frida session” first/);
  assert.equal(listPermissions(p.ctx, "linus").length, 1);
  const waitForYou = 8000;
  const from = Date.now();
  await p.hook("codex", "before", act, { waitForYou });
  assert.ok(Date.now() - from < 4000, "it waits for you once, not at every try");
  assert.doesNotMatch(JSON.stringify(p.messages()), /token=abc/);
});

// ── team: lines ──────────────────────────────────────────────────────────────

test("only the exact form is a command, everything else is a message", (t) => {
  const manifest = team(t).manifest();
  const is = (line) => {
    const c = commandIn(teamLine(line), manifest);
    return c && (c.change ?? c);
  };
  assert.deepEqual(is("team: lead linus"), { lead: "linus" });
  assert.deepEqual(is("TEAM:  lead nobody "), { lead: "" });
  assert.deepEqual(is("team: second-lead grace"), { secondLead: "grace" });
  assert.deepEqual(is("team: second-leader grace"), { secondLead: "grace" });
  assert.deepEqual(is("team: segundo-lider none"), { secondLead: "" });
  assert.equal(is("team: second-lead a test"), null);
  assert.deepEqual(is("team: control guide"), { supervision: { mode: "guide" } });
  assert.deepEqual(is("team: files ada pages/**, menu/**"), { members: { ada: { owns: ["pages/**", "menu/**"] } } });
  assert.deepEqual(is("team: model ada sonnet 5.6"), { members: { ada: { model: "sonnet 5.6" } } });
  assert.deepEqual(is("team: add zcode"), { members: { zcode: {} } });
  assert.deepEqual(is("team: undo"), { undo: true });
  assert.deepEqual(is("team: pause ada"), { pause: true, who: "ada" });
  for (const message of ["team: lead the way", "team: add a test for the login", "team: add tests", "team: review the login page", "team: files ada changed are wrong", "team: model ada uses is slow", "team: remove the old page", "team: pause the build", "team: undo the last commit", "team: control is too strict", "team: lead linus\nand start with the menu"]) assert.equal(is(message), null, message);
  assert.equal(teamLine("the team: lead ada"), null);
  assert.equal(teamLine("team:"), null);
});

test("a person at the window, or an agent that started one", () => {
  // What Claude Code 2.1.332 really gives its hooks: it marks all of them as an agent's.
  const claude = { CLAUDECODE: "1", CLAUDE_CODE_CHILD_SESSION: "1", AI_AGENT: "claude-code_2-1-332_harness", CLAUDE_CODE_ENTRYPOINT: "claude-desktop" };
  assert.equal(youAreThere("claude_code", {}, { ...claude, CLAUDE_CODE_SESSION_ATTENDED: "1" }), true);
  assert.equal(youAreThere("claude_code", {}, { ...claude, CLAUDE_CODE_SESSION_ATTENDED: "0" }), false);
  assert.equal(youAreThere("claude_code", {}, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }), false, "older versions");
  assert.equal(youAreThere("codex", {}, claude), false, "Codex started by Claude Code");
  assert.equal(youAreThere("codex", { session: "a" }, { CODEX_THREAD_ID: "a" }), true);
  assert.equal(youAreThere("codex", { session: "b" }, { CODEX_THREAD_ID: "a" }), false, "Codex started by Codex");
  for (const ide of ["codex", "cursor", "antigravity", "zcode", "workbuddy"]) assert.equal(youAreThere(ide, {}, {}), true);
});

test("a message to the IDE you are typing in stays in that window", async (t) => {
  const p = team(t);
  const asked = await p.hook("codex", "prompt", { prompt: "team: how far is the engine?" });
  const j = JSON.parse(asked.stdout);
  assert.equal(j.decision, undefined, "Linus leads and is asked, so his turn goes on");
  assert.match(j.hookSpecificOutput.additionalContext, /The user waits for your answer: “how far is the engine\?”[\s\S]*delegator_reply/);
  const refused = await p.hook("codex", "prompt", { prompt: "team: the key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" });
  assert.match(text(refused), /Not sent: .*secret/);
});

// ── the whole way with the real program ──────────────────────────────────────

test("what a hook says to do works as it is written", async (t) => {
  const p = team(t, { ides: { ada: "claude_code", linus: "codex", grace: "cursor" } });
  const told = text(await (p.say("grace", "@ada which page?"), p.hook("claude_code", "prompt", { prompt: "go" })));
  const command = /delegator\.mjs"? (reply \S+ --agent=ada --text=")…"/.exec(told)[1];
  const [verb, id, agent] = command.split(" ");
  const done = cli(p.root, [verb, id, agent, "--text=The login page"]);
  assert.equal(done.code, 0, done.err);
  assert.equal((await p.hook("claude_code", "end")).stdout, "");
});

test("the lead stop hook keeps closeout open while a plan phase is still open", async (t) => {
  const p = team(t, { ides: { ada: "claude_code", linus: "antigravity", grace: "cursor" } });
  writePlan({ ...p.ctx, manifest: p.manifest() }, { sender: "linus", for: "main", title: "Ship", phases: ["Pages"] });
  const start = text(await p.hook("antigravity", "start", {}, { session: "ag-lead" }));
  assert.match(start, /stay alert/);
  assert.match(start, /Ask the user before any push/);
  const first = text(await p.hook("antigravity", "end", { last_assistant_message: "Done." }, { session: "ag-lead" }));
  assert.match(first, /Closeout is still open/);
  assert.doesNotMatch(first, /Nothing waits for you/);
  assert.equal(nextStep(situation(p.at()), "linus").step.kind, "closeout");
});

test("team: second-lead changes the team at once, aliases included", async (t) => {
  const p = team(t);
  const line = (prompt) => p.hook("claude_code", "prompt", { prompt }, { env: ATTENDED });
  const sent = await line("team: second-lead grace");
  assert.equal(leadershipOf(p.manifest()).secondLead, "grace");
  assert.match(text(sent), /second leader/i);

  const none = await line("team: segundo-lider none");
  assert.equal(leadershipOf(p.manifest()).secondLead, null);
  assert.ok(text(none));

  await line("team: second-leader ada");
  assert.equal(leadershipOf(p.manifest()).secondLead, "ada");

  // A sentence is still a message, not a command.
  await line("team: second-lead add a test");
  assert.equal(leadershipOf(p.manifest()).secondLead, "ada");
});

test("a human team: add or accepted proposal copies the official IDE logo", async (t) => {
  const p = team(t);
  const line = (prompt) => p.hook("claude_code", "prompt", { prompt }, { env: ATTENDED });

  await line("team: add zcode");
  assert.ok(loadTeam(p.ctx).agents.zcode);

  const proposal = proposeTeamChange({ ...p.ctx, by: "grace", change: { members: { vsc: {} } }, reason: "Need VS Code", bus: p.bus() });
  await line(`team: accept ${proposal.id}`);
  assert.ok(loadTeam(p.ctx).agents.vsc);
  await eventually(() => logoFile(p.ctx, "vsc"));
  assert.equal(existsSync(logoFile(p.ctx, "vsc")), true);
});

test("a human leadership directive applies at once from a person's own IDE and never from an agent shell", async (t) => {
  const p = team(t);
  const lead = (prompt, ide = "claude_code", env = ATTENDED) => p.hook(ide, "prompt", { prompt }, { env });

  const appointed = await lead("You are the second leader");
  assert.equal(leadershipOf(p.manifest()).secondLead, "ada");
  const said = text(appointed);
  assert.match(said, /You are now the Second Leader/);
  assert.match(said, /`track` in `delegator_plan`/);

  await lead("make grace second leader");
  assert.equal(leadershipOf(p.manifest()).secondLead, "grace");

  await lead("you are no longer second leader");
  assert.equal(leadershipOf(p.manifest()).secondLead, null);

  // An agent-started shell never changes leadership, even with the exact phrase.
  const spoof = await lead("You are the second leader", "claude_code", { ...ATTENDED, DELEGATOR_AGENT: "1", CLAUDE_CODE_SESSION_ATTENDED: "0" });
  assert.equal(leadershipOf(p.manifest()).secondLead, null);
  assert.doesNotMatch(text(spoof), /You are now the Second Leader/);
  await lead("make grace second leader", "codex", { CODEX_SANDBOX: "1" });
  assert.equal(leadershipOf(p.manifest()).secondLead, null);
  const teamSpoof = await lead("team: second-lead grace", "claude_code", { ...ATTENDED, CLAUDE_CODE_SESSION_ATTENDED: "0" });
  assert.equal(leadershipOf(p.manifest()).secondLead, null);
  assert.match(text(teamSpoof), /no person typed it/);

  // The human can still change the main delegator from their own window.
  await lead("you are the main delegator now");
  assert.equal(leadershipOf(p.manifest()).lead, "ada");
});

test("session intro shows the Second Leader and parallel track rules", async (t) => {
  const p = team(t);
  changeTeam({ ...p.ctx, change: { secondLead: "grace" } });

  const graceIntro = text(await p.hook("cursor", "start", {}, { session: "g-second" }));
  assert.match(graceIntro, /You are the Second Leader/);
  assert.match(graceIntro, /`track` in `delegator_plan`/);

  const adaIntro = text(await p.hook("claude_code", "start", {}, { session: "a-other" }));
  assert.match(adaIntro, /Cursor \(grace\) is the Second Leader/);
  assert.match(adaIntro, /`track` in `delegator_plan`/);

  const rule = RULES.find((r) => r.id === "second-leader");
  assert.ok(rule, "standing second-leader rule exists");
  assert.match(rule.body, /Second Leader/);
  assert.match(rule.body, /parallel `track` in `delegator_plan`/);
  assert.match(ruleFiles("codex").find((f) => f.path === "AGENTS.md").text, /Second Leader/);
  assert.match(ruleFiles("antigravity").find((f) => f.path === ".agents/rules/second-leader.md").text, /^---\ntrigger: always_on\n/);
});

test("the autonomous-continue rule tells an IDE to resume from its plans inside its assigned folder", () => {
  const rule = RULES.find((r) => r.id === "autonomous-continue");
  assert.ok(rule, "standing rule autonomous-continue exists");
  assert.match(rule.body, /"Continue"/);
  assert.match(rule.body, /delegator_next/);
  assert.match(rule.body, /Master Plan/);
  assert.match(rule.body, /personal plan/);
  assert.match(rule.body, /dependencies are met/);
  assert.match(rule.body, /assigned folder/);
  assert.match(rule.body, /delegator check --staged --agent=<your name>/);
  assert.match(rule.body, /Do not hallucinate/);

  for (const [ide, path, front] of [
    ["antigravity", ".agents/rules/autonomous-continue.md", /^---\ntrigger: always_on\n/],
    ["cursor", ".cursor/rules/autonomous-continue.mdc", /alwaysApply: true/],
    ["workbuddy", ".codebuddy/rules/autonomous-continue.md", /alwaysApply: true/],
    ["claude_code", ".claude/rules/autonomous-continue.md", null],
  ]) {
    const file = ruleFiles(ide).find((f) => f.path === path);
    assert.ok(file, `${ide} emits ${path}`);
    if (front) assert.match(file.text, front);
    assert.match(file.text, /delegator_phase/);
  }
  assert.match(ruleFiles("codex").find((f) => f.path === "AGENTS.md").text, /autonomous-continue|Continue where you stopped/);
  assert.match(ruleFiles("dsh").find((f) => f.path === "AGENTS.local.md").text, /delegator_next/);
});
