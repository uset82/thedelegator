/**
 * The real bin/hook.mjs, called the way each IDE calls it: its own fields in,
 * its own answer out. The inputs follow what each IDE documents (the links are
 * in lib/hooks/dialects.mjs).
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postMessage } from "../lib/chat.mjs";
import { readInput } from "../lib/hooks/dialects.mjs";
import { loadTeam, rememberTeam } from "../lib/team.mjs";
import { SPEAKS, hook } from "./ide-helpers.mjs";

// WorkBuddy continues on decision:block. continue:false stopped the session.
SPEAKS.workbuddy.again = (j) => j?.decision === "block" && j.reason;
import { HOOK, TEAM, atEnd, makeProject, removeDir } from "./team-helpers.mjs";

/** Ada runs in the IDE under test, Linus leads. */
function project(t, ide, { mode = "block" } = {}) {
  const manifest = structuredClone(TEAM);
  manifest.leadership = { lead: "linus", backup: "" };
  manifest.supervision = { mode };
  manifest.agents.ada.ide = ide;
  const p = makeProject(t, { manifest, files: { "engine/a.js": "a\n", "pages/old page.html": "a\n" } });
  const ctx = { repoRoot: p.root, storageDir: p.storageDir };
  rememberTeam(ctx);
  const speaks = SPEAKS[ide];
  return {
    ...p,
    ctx,
    speaks,
    say: (from, text, more = {}) => postMessage({ ...ctx, manifest: loadTeam(ctx), bus: p.bus() }, { from, text, ...more }),
    call: (event, input, env) => hook({ ide, event, root: p.root, input: { ...speaks.base(p.root), ...input }, env }),
    log: () => (existsSync(join(p.root, ".delegator", "supervision", "hook-errors.log")) ? readFileSync(join(p.root, ".delegator", "supervision", "hook-errors.log"), "utf8") : ""),
  };
}

for (const [ide, speaks] of Object.entries(SPEAKS)) {
  test(`${ide}: a whole session in its own words`, async (t) => {
    const p = project(t, ide);
    const quiet = speaks.quiet ?? null;
    const q = p.say("linus", "@ada which page comes first?");

    const start = await p.call("start", { source: "startup" });
    assert.match(speaks.text(start.json), /For the team's tools your name is "ada"/);
    assert.match(speaks.text(start.json), /Linus is the delegator/);
    assert.match(speaks.text(start.json), /Your files: pages\/\*\*/);
    assert.match(speaks.text(start.json), new RegExp(`delegator_reply\\(\\{ agent: "ada", messageId: "${q.id}"`));

    // Somebody else's file, spelled the way this PC spells it.
    const wrong = await p.call("before", speaks.edit(join(p.root, "engine", "a.js")));
    assert.equal(wrong.code, 0);
    assert.match(speaks.denied(wrong.json), /TheDelegator stopped this edit\.\nengine\/a\.js is Linus's file\./);
    // Its own file, from the project's folder, and one outside the project.
    for (const path of ["pages/old page.html", join(tmpdir(), "somewhere-else.txt")]) {
      const fine = await p.call("before", speaks.edit(path));
      assert.deepEqual([fine.code, fine.json], [0, quiet], "no opinion: the IDE decides as it always does");
    }

    const again = await p.call("end", speaks.end);
    assert.match(speaks.again(again.json), /before you finish: Linus waits for your answer/);
    p.say("ada", "The login page", { replyTo: q.id });
    const over = await p.call("end", { ...speaks.end, last_assistant_message: "Answered." });
    assert.equal(Boolean(speaks.again(over.json)), false, "nothing is open, so it may finish");

    const told = p.messages().filter((m) => m.metadata.kind === "blocked");
    assert.equal(told.length, 1);
    assert.match(told[0].content, /^Stopped: .*ada.* tried to edit engine\/a\.js, which is Linus's\.$/i);
    assert.equal(p.log(), "");
  });

  test(`${ide}: what you type after "team:" goes to the team`, async (t) => {
    const p = project(t, ide);
    const event = speaks.promptEvent ?? "prompt";
    const you = { CLAUDE_CODE_SESSION_ATTENDED: "1" };
    const lead = await p.call(event, speaks.prompt("team: lead grace"), you);
    assert.match(speaks.refused(lead.json), /Grace is the delegator now\./);
    assert.equal(p.manifest().leadership.lead, "grace");

    const sent = await p.call(event, speaks.prompt("team: is the engine ready?"), you);
    assert.match(speaks.refused(sent.json), /Sent to the team\. Grace will answer/);
    const [question] = p.messages().filter((m) => m.sender === "human");
    assert.deepEqual([question.content, question.metadata.to], ["is the engine ready?", ["grace"]]);

    // An agent can start an IDE with a prompt of its own. That isn't you.
    const agent = await p.call(event, speaks.prompt("team: lead ada"), { DELEGATOR_AGENT: "ada" });
    assert.equal(Boolean(speaks.refused(agent.json)), false);
    assert.equal(p.manifest().leadership.lead, "grace");
  });
}

test("a commit takes in only its own files, whichever shell tool runs it", async (t) => {
  const { git } = await import("./team-helpers.mjs");
  const manifest = structuredClone(TEAM);
  manifest.supervision = { mode: "block" };
  Object.assign(manifest.agents.ada, { ide: "antigravity" });
  const p = makeProject(t, { manifest, repo: true, files: { "pages/a.html": "1\n", "engine/a.js": "1\n" } });
  p.write("pages/a.html", "2\n");
  p.write("engine/a.js", "2\n");
  git(p.root, "add", "-A");
  const commit = (command) => hook({ ide: "antigravity", event: "before", root: p.root, input: { conversationId: "s1", cwd: p.root, toolCall: { name: "run_command", args: { CommandLine: command } } } });
  const all = await commit('git commit -m "everything"');
  assert.equal(all.json.decision, "deny");
  assert.match(all.json.reason, /engine\/a\.js is Linus's file[\s\S]*git commit -m "…" -- pages\/a\.html/);
  assert.deepEqual((await commit('git commit -m "mine" -- pages/a.html')).json, {});
  assert.deepEqual((await commit("npm test")).json, {});
});

test("every shape of a tool call is read the same", () => {
  const paths = (ide, d) => readInput(ide, d).tool.paths;
  const patch = "*** Begin Patch\r\n*** Add File: pages/new.html\r\n+x\r\n*** Update File: pages/a b.html\r\n*** Move to: pages/c.html\r\n*** Delete File: old.txt\r\n*** End Patch";
  assert.deepEqual(paths("codex", { tool_name: "apply_patch", tool_input: { command: patch } }), ["pages/new.html", "pages/a b.html", "pages/c.html", "old.txt"]);
  assert.deepEqual(paths("codex", { tool_name: "Bash", tool_input: { command: ["bash", "-lc", `apply_patch <<'EOF'\n${patch}\nEOF`] } }).length, 4);
  assert.deepEqual(paths("antigravity", { toolCall: { name: "replace_file_content", args: '{"TargetFile":"C:/x/a.js"}' } }), ["C:/x/a.js"], "arguments as text, and an older name");
  assert.deepEqual(paths("claude_code", { tool_name: "NotebookEdit", tool_input: { notebook_path: "/w/a.ipynb" } }), ["/w/a.ipynb"]);
  // What a file holds isn't a list of files.
  assert.deepEqual(paths("claude_code", { tool_name: "Write", tool_input: { file_path: "notes.md", content: patch } }), ["notes.md"]);
  assert.equal(readInput("cursor", { workspace_roots: ["/c:/Users/x"] }).cwd, "c:/Users/x");

  const mcp = (ide, d) => (({ kind, server, name, args }) => [kind, server, name, args.url])(readInput(ide, d).tool);
  const want = ["mcp", "rea", "inspect_web_page", "https://example.test"];
  const args = { url: "https://example.test" };
  assert.deepEqual(mcp("claude_code", { tool_name: "mcp__rea__inspect_web_page", tool_input: args }), want);
  assert.deepEqual(mcp("antigravity", { toolCall: { name: "call_mcp_tool", args: { ServerName: "rea", ToolName: "inspect_web_page", Arguments: JSON.stringify(args) } } }), want);
  assert.deepEqual(mcp("antigravity", { toolCall: { name: "mcp_rea_inspect_web_page", args } }), want);
  assert.deepEqual(mcp("cursor", { tool_name: "MCP:inspect_web_page", tool_input: args }), ["mcp", null, ...want.slice(2)]);
});

test("a hook that breaks, or gets nonsense, never stops the IDE", async (t) => {
  const p = project(t, "claude_code");
  const edit = JSON.stringify({ ...SPEAKS.claude_code.base(p.root), ...SPEAKS.claude_code.edit(join(p.root, "engine", "a.js")) });
  for (const input of ["", "not json", "[]", "null", '{"tool_name":5,"tool_input":"{"}']) {
    const r = await hook({ ide: "claude_code", event: "before", root: p.root, input });
    assert.deepEqual([r.code, r.out], [0, ""], JSON.stringify(input));
  }
  assert.equal(p.log(), "");
  // PowerShell puts an invisible mark in front, and everything still counts.
  const marked = await hook({ ide: "claude_code", event: "before", root: p.root, input: `\uFEFF${edit}` });
  assert.ok(SPEAKS.claude_code.denied(marked.json));

  // Half saved: the start file is there, the rest can't be loaded.
  const broken = mkdtempSync(join(tmpdir(), "delegator-broken-"));
  atEnd(t, () => removeDir(broken));
  mkdirSync(join(broken, "bin"));
  mkdirSync(join(broken, "lib", "hooks"), { recursive: true });
  writeFileSync(join(broken, "package.json"), '{"type":"module"}');
  cpSync(HOOK, join(broken, "bin", "hook.mjs"));
  writeFileSync(join(broken, "lib", "hooks", "run.mjs"), "export async function run( {");
  const answers = { claude_code: "", codex: "", zcode: "", workbuddy: "", antigravity: "{}", cursor: "{}" };
  for (const [ide, nothing] of Object.entries(answers)) {
    const r = await hook({ ide, event: "before", root: p.root, input: edit, file: join(broken, "bin", "hook.mjs") });
    assert.deepEqual([r.code, r.out, r.err], [0, nothing, ""], ide);
  }
  assert.equal(p.log().trim().split("\n").length, 6, "and each time the reason is written down");
  assert.match(p.log(), /claude_code before SyntaxError/);
});

test("Cursor can load Claude Code's hooks too, and then they stay quiet", async (t) => {
  const p = project(t, "claude_code");
  const input = { ...SPEAKS.cursor.base(p.root), ...SPEAKS.cursor.edit(join(p.root, "engine", "a.js")), hook_event_name: "PreToolUse", session_id: "s1" };
  const r = await hook({ ide: "claude_code", event: "before", root: p.root, input });
  assert.deepEqual([r.code, r.out], [0, ""]);
});

test("the answer survives a shell that breaks accents", async (t) => {
  const p = project(t, "cursor");
  p.say("human", "@ada ¿cuál página va primero? “ésta”");
  const r = await p.call("end", SPEAKS.cursor.end);
  assert.match(r.out, /^[\x00-\x7e]*$/, "plain ASCII on the way");
  assert.match(r.json.followup_message, /¿cuál página va primero\? “ésta”/);
});

test("before an edit it takes less than 300 ms", async (t) => {
  const p = project(t, "claude_code");
  for (let i = 0; i < 40; i++) p.say("linus", `Note ${i} for everybody`);
  const edit = SPEAKS.claude_code.edit(join(p.root, "pages", "a.html"));
  const bare = () => new Promise((done) => spawn(process.execPath, ["-e", "0"], { windowsHide: true }).on("close", done));
  const took = async (fn) => {
    const from = performance.now();
    await fn();
    return performance.now() - from;
  };
  const node = [];
  const ours = [];
  for (let i = 0; i < 6; i++) {
    node.push(await took(bare));
    ours.push(await took(() => p.call("before", edit)));
  }
  // The rest of the tests runs at the same time and slows everything down.
  // How long Node itself needs to start right now says by how much.
  const limit = Math.max(300, 5 * Math.min(...node));
  assert.ok(Math.min(...ours) < limit, `took ${ours.map(Math.round).join(", ")} ms, and Node alone ${node.map(Math.round).join(", ")} ms`);
});
