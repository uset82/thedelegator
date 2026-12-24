import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { MessageBus } from "../lib/bus.mjs";
import { childEnv } from "./helpers.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "delegator.mjs");
const removeDir = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

function createStdioClient(cwd) {
  const child = spawn(process.execPath, [CLI, "mcp"], {
    cwd,
    env: childEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pending = new Map();
  const nonJsonStdout = [];
  let stderr = "";
  let nextId = 1;

  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  const rl = createInterface({ input: child.stdout, terminal: false });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      nonJsonStdout.push(trimmed);
      return;
    }
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve, timer } = pending.get(msg.id);
      clearTimeout(timer);
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  function request(method, params = {}, timeoutMs = 8000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP stdio timeout waiting for ${method} (id=${id}). stderr=${stderr}`));
      }, timeoutMs);
      pending.set(id, { resolve, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async function callTool(name, args = {}, timeoutMs = 8000) {
    const res = await request("tools/call", { name, arguments: args }, timeoutMs);
    assert.ok(res.result, `Expected result for ${name}, got: ${JSON.stringify(res)}`);
    return res.result;
  }

  async function close() {
    rl.close();
    child.stdin.end();
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        resolve();
      }, 2000);
      child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
    });
  }

  return { request, notify, callTool, close, nonJsonStdout, getStderr: () => stderr };
}

test("native MCP stdio server handles handshake, all 9 tools, reactive wait, secrets, and telemetry cleanly", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-mcp-stdio-"));
  const manifest = {
    project: "StdioDemo",
    defaultBranch: "main",
    integrationBranch: "codex/integration",
    shared: { owner: "claude", paths: ["agents.manifest.json"] },
    agents: {
      claude: { role: "architect", title: "Lead Architect", branch: "codex/integration", owns: ["plans/**"] },
      antigravity: { role: "reviewer", title: "Second Leader", branch: "feat/hosted", owns: ["tools/hosted/**"] },
      codex: { role: "builder", title: "Studio Builder", branch: "feat/studio", owns: ["src/studio/**"] },
      deepseek: { role: "builder", title: "Clients Builder", branch: "feat/clients", owns: ["tools/clients/**"] },
    },
  };
  writeFileSync(join(dir, "agents.manifest.json"), JSON.stringify(manifest, null, 2), "utf8");

  const client = createStdioClient(dir);
  t.after(async () => {
    await client.close();
    removeDir(dir);
  });

  // 1. Handshake & protocol compliance (zero non-JSON noise on stdout)
  const initRes = await client.request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "test-ide", version: "1.0.0" },
  });
  assert.equal(initRes.result.serverInfo.name, "thedelegator");
  assert.equal(initRes.result.protocolVersion, "2024-11-05");
  client.notify("notifications/initialized");

  const pingRes = await client.request("ping");
  assert.deepEqual(pingRes.result, {});

  // 2. tools/list exposes all 9 v2.0 tools
  const listRes = await client.request("tools/list");
  const toolNames = listRes.result.tools.map((tool) => tool.name);
  for (const expected of [
    "delegator_whoami",
    "delegator_inbox",
    "delegator_wait",
    "delegator_send",
    "delegator_heartbeat",
    "delegator_board",
    "delegator_task_update",
    "delegator_check_lane",
    "delegator_diff",
  ]) {
    assert.ok(toolNames.includes(expected), `Missing MCP tool: ${expected}`);
  }
  // Codex asks the user before each tool that doesn't say it does no harm.
  const talk = ["next", "reply", "send", "inbox", "wait", "heartbeat", "assign", "receipt", "deliver", "decide", "watch", "correct", "release", "allow", "whoami", "board"];
  for (const name of talk) {
    const { annotations } = listRes.result.tools.find((tool) => tool.name === `delegator_${name}`);
    assert.ok(annotations.readOnlyHint || annotations.destructiveHint === false, `delegator_${name} would need an OK for every call`);
  }

  // 3. delegator_whoami
  const whoami = await client.callTool("delegator_whoami", { agent: "codex" });
  assert.equal(whoami.isError, false);
  assert.equal(whoami.structuredContent.registered, true);
  assert.equal(whoami.structuredContent.architect, "claude");
  assert.deepEqual(whoami.structuredContent.config.owns, ["src/studio/**"]);

  // 4. delegator_send + secret refusal
  const secretAttempt = await client.callTool("delegator_send", {
    sender: "codex",
    receiver: "claude",
    content: "Leaked key sk-proj-abcdefghijklmnopqrstuvwxyz123456",
  });
  assert.equal(secretAttempt.isError, true);
  assert.match(secretAttempt.structuredContent.error, /secret/i);

  const sent = await client.callTool("delegator_send", {
    sender: "claude",
    receiver: "codex",
    type: "task_assign",
    taskId: "C11",
    content: "C11 — Implement reactive MCP wait tests.",
  });
  assert.equal(sent.isError, false);
  assert.equal(sent.structuredContent.sender, "claude");

  // 5. delegator_inbox peek vs cursor advance
  const peeked = await client.callTool("delegator_inbox", { agent: "codex", peek: true });
  assert.equal(peeked.structuredContent.count, 1);
  assert.equal(peeked.structuredContent.messages[0].metadata.taskId, "C11");

  const consumed = await client.callTool("delegator_inbox", { agent: "codex", peek: false });
  assert.equal(consumed.structuredContent.count, 1);

  const emptyAfter = await client.callTool("delegator_inbox", { agent: "codex", peek: false });
  assert.equal(emptyAfter.structuredContent.count, 0);

  // 6. delegator_wait wakes up reactively when another process writes a message file
  const waitStarted = Date.now();
  const waitPromise = client.callTool("delegator_wait", { agent: "codex", timeoutSec: 8 });
  const externalBus = new MessageBus({ storageDir: join(dir, ".delegator", "messages"), persist: true, watch: false });
  setTimeout(() => {
    externalBus.publish({
      sender: "antigravity",
      receiver: "codex",
      type: "spec",
      content: "C11 spec update from external process.",
    });
  }, 150);

  const waited = await waitPromise;
  const elapsedMs = Date.now() - waitStarted;
  assert.equal(waited.isError, false);
  assert.equal(waited.structuredContent.timedOut, false);
  assert.equal(waited.structuredContent.messages.length, 1);
  assert.match(waited.structuredContent.messages[0].content, /C11 spec update/);
  assert.ok(elapsedMs < 4000, `Expected reactive wakeup well under 4s, took ${elapsedMs}ms`);

  // 7. delegator_heartbeat with token telemetry + delegator_task_update + delegator_check_lane
  const hb = await client.callTool("delegator_heartbeat", {
    agent: "codex",
    state: "editing",
    taskId: "C11",
    model: "gpt-5.3-codex",
    summary: "Editing src/studio/panel.ts",
    inputTokens: 1200,
    outputTokens: 300,
    durationMs: 3000,
  });
  assert.equal(hb.isError, false);
  assert.equal(hb.structuredContent.telemetry.tokensPerSec, 100);

  const taskUpdate = await client.callTool("delegator_task_update", {
    id: "C11",
    owner: "codex",
    status: "working",
    title: "Implement reactive MCP wait tests",
  });
  assert.equal(taskUpdate.isError, false);
  assert.equal(taskUpdate.structuredContent.task.status, "working");

  const laneOk = await client.callTool("delegator_check_lane", {
    agent: "codex",
    changedFiles: ["src/studio/panel.ts"],
  });
  assert.equal(laneOk.structuredContent.passed, true);

  const laneBad = await client.callTool("delegator_check_lane", {
    agent: "codex",
    changedFiles: ["tools/hosted/server.ts"],
  });
  assert.equal(laneBad.structuredContent.passed, false);
  assert.equal(laneBad.structuredContent.violations.length, 1);

  // 8. delegator_board aggregates live tasks + telemetry
  const board = await client.callTool("delegator_board", {});
  assert.equal(board.isError, false);
  assert.equal(board.structuredContent.telemetry.agents.codex.totals.outputTokens, 300);
  assert.equal(board.structuredContent.telemetry.agents.codex.presence.state, "editing");
  assert.ok(board.structuredContent.tasks.working.some((task) => task.id === "C11"));

  assert.deepEqual(client.nonJsonStdout, [], "stdout must contain only valid JSON-RPC frames");
});

test("built-in CLI say, inbox, and telemetry report work without per-repo wrapper scripts", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-cli-builtins-"));
  const manifest = {
    project: "BuiltinCLI",
    defaultBranch: "main",
    shared: { owner: "claude", paths: ["agents.manifest.json"] },
    agents: {
      claude: { role: "architect", owns: ["plans/**"] },
      deepseek: { role: "builder", owns: ["tools/**"] },
    },
  };
  writeFileSync(join(dir, "agents.manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  t.after(() => removeDir(dir));

  const sayRes = spawnSync(
    process.execPath,
    [CLI, "say", "--from=claude", "--to=deepseek", "--type=task_assign", "--task=D8", "--text=D8 — Verify builtin CLI"],
    { cwd: dir, env: childEnv(), encoding: "utf8", timeout: 8000 },
  );
  assert.equal(sayRes.status, 0, sayRes.stderr);
  assert.match(sayRes.stdout, /claude -> deepseek/);

  const inboxRes = spawnSync(process.execPath, [CLI, "inbox", "--for=deepseek"], {
    cwd: dir,
    env: childEnv(),
    encoding: "utf8",
    timeout: 8000,
  });
  assert.equal(inboxRes.status, 0, inboxRes.stderr);
  assert.match(inboxRes.stdout, /Verify builtin CLI/);

  const telReport = spawnSync(
    process.execPath,
    [CLI, "telemetry", "report", "--agent=deepseek", "--model=deepseek-reasoner", "--in=800", "--out=240", "--ms=4000", "--state=testing"],
    { cwd: dir, env: childEnv(), encoding: "utf8", timeout: 8000 },
  );
  assert.equal(telReport.status, 0, telReport.stderr);
  assert.match(telReport.stdout, /60 tok\/s/);

  const telSnap = spawnSync(process.execPath, [CLI, "telemetry", "--json", "--no-logs"], {
    cwd: dir,
    env: childEnv(),
    encoding: "utf8",
    timeout: 8000,
  });
  assert.equal(telSnap.status, 0, telSnap.stderr);
  const parsed = JSON.parse(telSnap.stdout);
  assert.equal(parsed.agents.deepseek.liveTokPerSec, 60);
  assert.equal(parsed.agents.deepseek.presence.state, "testing");
  assert.equal(parsed.agents.claude.hasTokenData, false);
});
