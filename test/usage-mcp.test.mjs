import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";

const agents = ["codex", "claude", "antigravity", "deepseek", "workbuddy"];

function fixture(t, agent) {
  const repoRoot = mkdtempSync(join(tmpdir(), "delegator-usage-mcp-"));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true, maxRetries: 5 }));
  const manifest = {
    project: "usage-fixture",
    agents: Object.fromEntries(agents.map((name) => [name, { branch: "dev/" + name }])),
  };
  const storageDir = join(repoRoot, "custom", "messages");
  const { handleJsonRpc } = createMcpStdioHandler({ repoRoot, manifest, storageDir, agent });
  let id = 0;
  const rpc = async (method, params) => (await handleJsonRpc({ jsonrpc: "2.0", id: ++id, method, params })).result;
  const call = async (name, args, expectedError = false) => {
    const result = await rpc("tools/call", { name, arguments: args });
    assert.equal(result.isError, expectedError, JSON.stringify(result.structuredContent));
    return result.structuredContent;
  };
  return { rpc, call, repoRoot };
}

const event = {
  agent: "codex", sampleId: "call-1", scope: "call", kind: "delta", taskId: "TEST-01",
  inputTokens: 100, outputTokens: 20, cachedInputTokens: 45, reasoningOutputTokens: 4,
};

test("MCP lists usage tools and measures each registered IDE exactly once on retry", async (t) => {
  const { rpc, call, repoRoot } = fixture(t);
  const { tools } = await rpc("tools/list");
  assert.equal(tools.find((tool) => tool.name === "delegator_usage").annotations.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === "delegator_record_usage").annotations.idempotentHint, true);
  assert.match((await rpc("initialize")).instructions, /delegator_record_usage/);
  const empty = await call("delegator_usage");
  assert.equal(empty.totals.totalTokens, null);
  for (const agent of agents) {
    const sample = { ...event, agent, sampleId: agent + "-1" };
    assert.equal((await call("delegator_record_usage", sample)).recorded, true);
    assert.equal((await call("delegator_record_usage", sample)).duplicate, true);
  }
  const snapshot = await call("delegator_usage");
  assert.equal(snapshot.totals.totalTokens, 600);
  const task = snapshot.tasks.find((row) => row.taskId === event.taskId);
  assert.equal(task.totalTokens, 600);
  for (const agent of agents) assert.equal(task.agents[agent].totalTokens, 120);
  assert.ok(existsSync(join(repoRoot, "custom", "usage")));
  assert.ok(!existsSync(join(repoRoot, ".delegator", "usage")));
});

test("MCP counters support cumulative sessions and exclusive end time", async (t) => {
  const { call } = fixture(t, "deepseek");
  const first = {
    agent: "deepseek", sampleId: "snapshot-1", taskId: "GOV-01", scope: "session",
    kind: "cumulative", streamId: "session-8", newStream: true,
    ts: "2025-12-01T09:00:00Z", inputTokens: 100, outputTokens: 20,
  };
  await call("delegator_record_usage", first);
  const ts = "2025-12-01T10:00:00Z";
  await call("delegator_record_usage", {
    ...first, ts, sampleId: "snapshot-2", inputTokens: 110, outputTokens: 25, newStream: false,
  });
  assert.equal((await call("delegator_usage")).totals.totalTokens, 135);
  assert.equal((await call("delegator_usage", { to: ts })).totals.totalTokens, 120);
  assert.equal((await call("delegator_usage", { from: ts })).totals.totalTokens, 15);
});

test("MCP attributes a known assignment to its task and refuses a contradictory measurement", async (t) => {
  const { call } = fixture(t);
  const { assignmentId } = await call("delegator_assign", {
    sender: "antigravity", receiver: "codex", taskId: "M-1", content: "Exercise assignment attribution.",
  });
  assert.ok(assignmentId);
  const sample = { ...event, assignmentId };
  await call("delegator_record_usage", sample, true);
  delete sample.taskId;
  await call("delegator_record_usage", { ...sample, agent: "claude" }, true);
  await call("delegator_record_usage", sample);
  const { telemetry } = await call("delegator_heartbeat", { agent: "codex", assignmentId, sampleId: "hb-1", inputTokens: 4 });
  assert.equal(telemetry.assignmentId, assignmentId);
  const { tasks, totals } = await call("delegator_usage");
  assert.equal(tasks.find((row) => row.taskId === "M-1").agents.codex.totalTokens, 124);
  assert.equal(totals.totalTokens, 124);
});

test("MCP refuses unknown identities, impersonation, secrets and invalid measurements", async (t) => {
  const { call, repoRoot } = fixture(t, "codex");
  await call("delegator_whoami", { agent: "workbuddy" });
  for (const invalid of [
    { agent: "claude" }, { agent: "unknown" }, { agent: "__proto__" },
    { repoRoot: ".." }, { prompt: "payload" }, { source: "native-claude" },
    { sampleId: "" }, { sampleId: "sk-proj-abcdefghijklmnopqrstuvwxyz123456" },
    { inputTokens: -1 }, { outputTokens: "100" }, { kind: "cumulative" },
    { newStream: "false" }, { previous: { inputTokens: 1, prompt: "payload" } },
  ]) await call("delegator_record_usage", { ...event, ...invalid }, true);
  await call("delegator_heartbeat", { agent: "deepseek", inputTokens: 50 }, true);
  await call("delegator_heartbeat", { agent: "codex", sampleId: "../path", inputTokens: 50 }, true);
  await call("delegator_usage", { storageDir: "other" }, true);
  assert.ok(!existsSync(join(repoRoot, "custom", "usage")));
  assert.ok(!existsSync(join(repoRoot, "custom", "telemetry")));
});

test("legacy MCP heartbeat keeps task and event IDs without writing a second usage event", async (t) => {
  const { call, repoRoot } = fixture(t, "workbuddy");
  const fields = { agent: "workbuddy", taskId: "T-1", sampleId: "turn1", inputTokens: 0, outputTokens: 0 };
  const { telemetry } = await call("delegator_heartbeat", fields);
  assert.equal(telemetry.taskId, "T-1");
  assert.equal(telemetry.id, "turn1");
  assert.equal(telemetry.totalTokens, 0);
  const second = await call("delegator_heartbeat", { ...fields, sampleId: "turn2", outputTokens: 25 });
  assert.equal(second.telemetry.totalTokens, 25);
  assert.ok(!existsSync(join(repoRoot, "custom", "usage")));
  const snapshot = await call("delegator_usage");
  assert.equal(snapshot.tasks.find((task) => task.taskId === "T-1").totalTokens, 25);
  assert.equal(snapshot.totals.totalTokens, 25);
});
