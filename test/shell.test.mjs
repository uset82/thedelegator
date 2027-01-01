/**
 * Commands from an IDE's own shell. A real one needed four tries to look at
 * another IDE, wrote `send` for `say`, and its request reached nobody.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { postMessage } from "../lib/chat.mjs";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { noteWindow } from "../lib/presence.mjs";
import { memberHere, signer } from "../lib/shell.mjs";
import { rememberTeam } from "../lib/team.mjs";
import { TEAM, cli, makeProject, readyPlans } from "./team-helpers.mjs";

/** ada is Claude Code, linus leads in Codex, grace is a second Codex with a folder of its own. */
function team(t) {
  const manifest = structuredClone(TEAM);
  manifest.leadership = { lead: "linus" };
  Object.assign(manifest.agents.ada, { ide: "claude_code" });
  Object.assign(manifest.agents.linus, { ide: "codex" });
  Object.assign(manifest.agents.grace, { ide: "codex", worktree: "grace-tree" });
  manifest.worktreeRoot = ".";
  const p = makeProject(t, { manifest });
  mkdirSync(join(p.root, "grace-tree"), { recursive: true });
  const ctx = { repoRoot: p.root, storageDir: p.storageDir };
  rememberTeam(ctx);
  readyPlans(p, manifest);
  const here = (env, cwd = p.root) => memberHere({ ctx, manifest, env, cwd });
  return { ...p, ctx, here, tree: join(p.root, "grace-tree"), last: () => p.messages().at(-1) };
}

test("an IDE's shell says which member it is", (t) => {
  const p = team(t);
  assert.equal(p.here({ DELEGATOR_AGENT: "Ada" }), "ada");
  assert.equal(p.here({ CLAUDECODE: "1" }), "ada", "the only one in Claude Code");
  assert.equal(p.here({ CODEX_SANDBOX_NETWORK_DISABLED: "1" }), "linus", "two in Codex: the one without a folder of its own");
  assert.equal(p.here({ CODEX_SANDBOX_NETWORK_DISABLED: "1" }, p.tree), "grace");
  assert.equal(p.here({ CLAUDECODE: "1", CODEX_SANDBOX: "x" }), null, "started inside another one's shell: not certain");
  assert.equal(p.here({ AI_AGENT: "1" }), null);

  // Its hooks reported the same session.
  noteWindow(p.ctx, { agent: "grace", session: "thread-7", turn: "working" });
  assert.equal(p.here({ CODEX_THREAD_ID: "thread-7", CLAUDECODE: "1" }), "grace");
  noteWindow(p.ctx, { agent: "gone", session: "thread-8", turn: "working" });
  assert.equal(p.here({ CODEX_THREAD_ID: "thread-8" }), "linus", "somebody who left is nobody");
});

test("a command needs no name in that shell, and a tool's name works as a command", (t) => {
  const p = team(t);
  const env = { CODEX_SANDBOX_NETWORK_DISABLED: "1" };
  const run = (...args) => cli(p.root, args, { env });
  assert.match(run("watch", "ada").out, /^Claude Code \(ada\) has never reported/);
  assert.match(run("next").out, /Nothing waits for you/);
  assert.match(run("correct", "ada", "--text=Use the shared button").out, /Claude Code \(ada\) was told/);
  assert.equal(p.last().sender, "linus");

  assert.match(run("send", "ada", "--text=Please put docs/x.md back.").out, /linus -> ada {2}\(question\)/);
  assert.deepEqual([p.last().sender, p.last().receiver, p.last().metadata.to], ["linus", "ada", ["ada"]]);
  run("say", "@ada", "and tell me when it is done");
  assert.deepEqual([p.last().content, p.last().metadata.to], ["and tell me when it is done", ["ada"]]);
  run("say", "--agent=linus", "--to=grace,ada", "--type=progress_report", "--text=The engine is ready");
  assert.deepEqual([p.last().sender, p.last().metadata.to], ["linus", []]);
  assert.match(run("say", "bob", "--text=hello").err, /Nobody here is called "bob"\. Valid names: ada, linus, grace, human, all/);
  assert.match(run("say", "--from=human", "--to=ada", "--text=hello").err, /Only the user signs as the user/);
  assert.match(cli(p.root, ["watch", "ada"], { env: { AI_AGENT: "1" } }).err, /so say which one: --from=<your name>\. The names are: ada, linus, grace\./);

  assert.match(run("receipt", "--task=T1", "--state=started").err, /No assignment of T1 to linus/);
  assert.match(run("delegator_next", "--agent=linus").out, /Nothing waits for you/);

  // A pipe has no terminal, so an unmarked shell cannot sign as human; a real terminal can.
  const unmarked = cli(p.root, ["say", "ada", "--text=How is it going?"]);
  assert.equal(unmarked.code, 2, `${unmarked.out}\n${unmarked.err}`);
  assert.match(unmarked.err, /Say who you are: --from=<name>/);
  assert.equal(signer(undefined, { manifest: p.manifest(), root: p.root, storageDir: p.ctx.storageDir }, "from", { env: {}, cwd: p.root, yours: true }), "human");
});

test("a word to one IDE alone wants something from it; said as a report it is news", async (t) => {
  const p = team(t);
  const { callTool } = createMcpStdioHandler({ ...p.ctx, manifest: p.manifest() });
  const send = async (receiver, content, more = {}) => (await callTool("delegator_send", { sender: "ada", receiver, content, ...more }), [p.last().type, p.last().metadata.to]);
  assert.deepEqual(await send("grace", "Please put docs/x.md back."), ["question", ["grace"]]);
  assert.deepEqual(await send("grace", "The menu is done.", { type: "progress_report" }), ["progress_report", []]);
  assert.deepEqual(await send("all", "The menu is done."), ["progress_report", []]);
  assert.deepEqual(await send("human", "The menu is done."), ["progress_report", []], "you aren't asked for nothing");
  assert.deepEqual(await send("human", "Does the old menu stay?"), ["question", ["human"]]);
  assert.deepEqual(await send("ada", "A note to myself."), ["progress_report", []]);

  // Whoever is waiting for one answer gets it, and isn't asked back.
  const q = postMessage({ ...p.ctx, manifest: p.manifest(), bus: p.bus() }, { from: "linus", text: "@ada is the page ready?" });
  assert.deepEqual(await send("linus", "It is."), ["progress_report", []]);
  assert.equal(p.last().metadata.replyTo, q.id);
});
