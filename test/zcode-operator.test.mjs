import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { assignTask, acknowledgeAssignment, cancelAssignment, decideDelivery, deliverAssignment, releaseAssignment } from "../lib/assignments.mjs";
import { reassignTask, saveTaskCheckpoint, transferSharedLeadership } from "../lib/recovery.mjs";
import { assertSlotOperator, readZCodeOperator } from "../lib/zcode-operator.mjs";

const active = {
  version: 1, active: true, slot: "workbuddy", executor: "zcode",
  activatedAt: "2025-01-01T00:00:00Z",
};
const retired = /WorkBuddy is retired/;
const blocked = /pending or invalid/;

function fixture(t) {
  const tmp = resolve(tmpdir());
  const repoRoot = mkdtempSync(join(tmp, "delegator-slot-"));
  const previous = process.env.OMAI_EXECUTOR;
  delete process.env.OMAI_EXECUTOR;
  t.after(() => {
    if (previous === undefined) delete process.env.OMAI_EXECUTOR;
    else process.env.OMAI_EXECUTOR = previous;
    assert.equal(dirname(repoRoot), tmp);
    assert.ok(lstatSync(repoRoot).isDirectory());
    rmSync(repoRoot, {recursive:true, force:true, maxRetries:5});
  });
  const dir = join(repoRoot, ".delegator");
  mkdirSync(dir);
  const manifest = {
    project: "omai-engine", defaultBranch: "main", leadership: {mode:"collaborative"},
    agents: {
      workbuddy: {title:"WorkBuddy Technical Co-Leader", role:"coleader", branch:"dev/workbuddy", owns:["scripts/**"]},
      codex: {role:"coleader", branch:"dev/codex", owns:["docs/**"]},
    },
  };
  writeFileSync(join(repoRoot, "agents.manifest.json"), JSON.stringify(manifest));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoRoot });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repoRoot });
  execFileSync("git", ["config", "user.name", "t"], { cwd: repoRoot });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repoRoot });
  execFileSync("git", ["add", "agents.manifest.json"], { cwd: repoRoot });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: repoRoot });
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
  const marker = join(dir, "zcode.json");
  const activate = (patch = {}) => writeFileSync(marker, JSON.stringify({...active, ...patch}));
  const { callTool } = createMcpStdioHandler({repoRoot,manifest});
  return { repoRoot, dir, marker, manifest, headSha, activate, callTool };
}

test("the project marker takes effect in an existing client and keeps the assignment identity", async t => {
  const ctx = fixture(t);
  const {repoRoot, manifest, headSha, activate, callTool} = ctx;
  const self = {agent:"workbuddy"};
  const identity = () => callTool("delegator_whoami", self);
  assert.equal((await identity()).config.title, manifest.agents.workbuddy.title);
  const old = await callTool("delegator_assign", {sender:"workbuddy", receiver:"codex", taskId:"OLD-1", content:"old task"});
  activate();
  assert.equal(readZCodeOperator(repoRoot).since, Date.parse(active.activatedAt));
  const who = await identity();
  assert.equal(who.agent, "workbuddy");
  assert.equal(who.executor, "zcode");
  assert.equal(who.config.displayName, "ZCode");
  assert.equal(who.config.branch, "dev/workbuddy");
  assert.equal(who.config.title, "ZCode Technical Co-Leader");
  assert.equal(manifest.agents.workbuddy.title,"WorkBuddy Technical Co-Leader");
  const board = await callTool("delegator_board");
  assert.equal(board.agents.workbuddy.name, "workbuddy");
  assert.equal(board.agents.workbuddy.displayName, "ZCode");
  assert.equal(board.assignments.team.find(a => a.agent==="workbuddy").executor, "zcode");
  assert.equal(board.assignments.assignments.find(a => a.assignmentId===old.assignmentId).assignedBy,"workbuddy");
  const claim = {sender:"workbuddy",receiver:"workbuddy",taskId:"EX-2",content:"ready"};
  await assert.rejects(callTool("delegator_assign", claim), retired);
  process.env.OMAI_EXECUTOR = "zcode";
  const { assignmentId } = await callTool("delegator_assign",claim);
  const {recorded} = await callTool("delegator_receipt",{...self,assignmentId,state:"started"});
  assert.equal(recorded,true);
  const {deliveryId} = await callTool("delegator_deliver", {
    ...self,assignmentId,sha:headSha,testCommand:"node --test",testResult:"passed",untested:"live",
  });
  await assert.rejects(callTool("delegator_decide",{sender:"workbuddy",assignmentId,deliveryId,verdict:"accepted"}), /own delivery/);
});

test("inactive and malformed markers suspend both executors, including existing connections", async t => {
  const {marker,repoRoot,activate,callTool} = fixture(t);
  const actor = "WorkBuddy";
  assertSlotOperator(repoRoot, actor);
  const invalid = () => {
    assert.throws(() => assertSlotOperator(repoRoot, actor), blocked);
    process.env.OMAI_EXECUTOR = "zcode";
    assert.throws(() => assertSlotOperator(repoRoot, actor), blocked);
    assertSlotOperator(repoRoot,"codex");
    delete process.env.OMAI_EXECUTOR;
  };
  writeFileSync(marker, "{");
  invalid();
  for (const patch of [{active:false},{slot:"codex"},{version:2},{executor:"other"},
      {activatedAt:"invalid"},{activatedAt:"2999-01-01T00:00:00Z"}]) {
    activate(patch);
    invalid();
  }
  activate();
  await assert.rejects(callTool("delegator_heartbeat",{agent:"workbuddy",state:"editing"}), retired);
  process.env.OMAI_EXECUTOR = "zcode";
  await callTool("delegator_heartbeat",{agent:"workbuddy",state:"testing"});
  activate({active:false});
  await assert.rejects(callTool("delegator_heartbeat",{agent:"workbuddy",state:"stopped"}), blocked);
});

test("peers can target the handed-off slot but legacy clients cannot consume its inbox or change state", async t => {
  const ctx = fixture(t);
  ctx.activate();
  const request = {sender:"codex",receiver:"workbuddy",taskId:"VRF-01",content:"Review context checks"};
  const {assignmentId} = assignTask({...ctx,...request});
  const agent = "workbuddy";
  const peek = await ctx.callTool("delegator_inbox",{agent,peek:true});
  assert.equal(peek.count,1);
  assert.equal(peek.receipts,0);
  for (const [tool, args] of [
    ["inbox", {agent}], ["wait",{agent}], ["send",{sender:agent,receiver:"codex",content:"status"}],
    ["task_update",{owner:agent,id:"VRF-01",status:"working"}],
  ]) await assert.rejects(ctx.callTool("delegator_"+tool, args), retired);
  const input={...ctx,assignmentId,agent,by:agent,sender:agent,state:"started",taskId:"VRF-01",toAgent:"codex"};
  for (const action of [acknowledgeAssignment,deliverAssignment,decideDelivery,cancelAssignment,
    releaseAssignment,reassignTask,transferSharedLeadership,saveTaskCheckpoint]) {
    assert.throws(()=>action(input),retired);
  }
  assert.equal(existsSync(join(ctx.dir,"tasks.json")),false);
  assert.equal(existsSync(join(ctx.dir,"checkpoints")),false);
  assert.equal(existsSync(join(ctx.dir,"receipts")),false);
  process.env.OMAI_EXECUTOR = "zcode";
  const inbox = await ctx.callTool("delegator_inbox",{agent});
  assert.equal(inbox.count,1);
  assert.equal(inbox.receipts,1);
  assert.equal((await ctx.callTool("delegator_inbox",{agent})).count,0);
});

test("CLI checks the operator before any heartbeat or telemetry write", t => {
  const ctx=fixture(t);
  ctx.activate();
  const cli=fileURLToPath(new URL("../bin/delegator.mjs",import.meta.url));
  const run=()=>spawnSync(process.execPath,[cli,"telemetry","report","--agent=workbuddy","--state=testing"],
    {cwd:ctx.repoRoot,encoding:"utf8",timeout:10000});
  const rejected=run();
  assert.notEqual(rejected.status,0);
  assert.match(rejected.stderr+rejected.stdout,retired);
  assert.equal(existsSync(join(ctx.dir,"telemetry")),false);
  process.env.OMAI_EXECUTOR="zcode";
  const confirmed=run();
  assert.equal(confirmed.status,0,confirmed.stderr);
  assert.equal(readFileSync(join(ctx.repoRoot,"agents.manifest.json"),"utf8"),JSON.stringify(ctx.manifest));
});
