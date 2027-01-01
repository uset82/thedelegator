import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { MessageBus } from "../lib/bus.mjs";
import { setOwnSkywake } from "../lib/consent.mjs";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { beginFlight, endFlight } from "../lib/skywake/flights.mjs";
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

  function request(method, params = {}, timeoutMs = 20000) {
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

  async function callTool(name, args = {}, timeoutMs = 20000) {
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

test("SW20-08: SkyWake tools are listed, a picture comes back as an image and never in structuredContent, and nobody flies as somebody else", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-skywake-mcp-"));
  t.after(() => removeDir(dir));
  const manifest = {
    project: "SkyDemo",
    defaultBranch: "main",
    agents: {
      claude: { role: "architect", branch: "main", owns: ["**"], ide: "claude_code" },
      codex: { role: "builder", branch: "main", owns: ["src/**"], ide: "codex" },
    },
  };
  writeFileSync(join(dir, "agents.manifest.json"), JSON.stringify(manifest));
  const storageDir = join(dir, ".delegator", "messages");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6]);
  const b64 = png.toString("base64");
  let asked = 0;
  const helper = {
    alive: () => true,
    close: async () => {},
    ask: async (job) => {
      asked++;
      if (job.mode === "windows") {
        return { ok: true, reason: null, detail: "", windows: [{ window: "w:1:2", program: "msedge", title: "Test form - Edge", place: [0, 0, 800, 600], inFront: true, minimised: false, admin: false }] };
      }
      if (job.mode === "look") {
        if (job.picture) writeFileSync(job.picture, png);
        return {
          ok: true,
          reason: null,
          detail: "",
          window: { window: "w:1:2", program: "msedge", title: "Test form - Edge" },
          more: 0,
          picture: job.picture ? { path: job.picture, width: 2, height: 2 } : null,
          controls: [{ n: 1, id: "c1", role: "field", name: "Email", hint: "", key: "email", value: "", place: [10, 10, 100, 20], on: true, focused: false, secret: false, can: ["press", "fill"] }],
        };
      }
      return { ok: false, reason: "failed", detail: "unexpected job" };
    },
  };
  const handler = createMcpStdioHandler({ repoRoot: dir, manifest, storageDir, helper, seen: { env: {} } });

  const listed = await handler.handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const names = listed.result.tools.map((x) => x.name);
  assert.ok(names.includes("delegator_skywake_look"));
  assert.ok(names.includes("delegator_skywake_act"));

  // The connection says it is Codex: it cannot fly as Claude.
  await handler.handleJsonRpc({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2024-11-05", clientInfo: { name: "codex" } } });
  const before = asked;
  const spoof = await handler.handleJsonRpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "delegator_skywake_look", arguments: { agent: "claude", window: "w:1:2" } } });
  assert.equal(spoof.result.isError, true);
  assert.match(spoof.result.content[0].text, /can't sign as Claude Code/i);
  assert.equal(asked, before, "a spoofed name never reaches the SkyWake helper");

  // Its own name works; a picture comes back as an image block, not as text or structured data.
  const res = await handler.handleJsonRpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "delegator_skywake_look", arguments: { agent: "codex", window: "w:1:2", picture: true } } });
  const out = res.result;
  assert.equal(out.isError, false);
  assert.equal(out.content.length, 2, "text + one image block");
  assert.equal(out.content[0].type, "text");
  assert.equal(out.content[1].type, "image");
  assert.equal(out.content[1].mimeType, "image/png");
  assert.equal(out.content[1].data, b64);
  assert.equal(out.structuredContent.picture, "attached");
  assert.equal(String(out.structuredContent.picture).includes(b64), false);
  assert.equal(JSON.stringify(out.structuredContent).includes(b64), false, "the picture is never in structuredContent");
  assert.equal(out.content[0].text.includes(b64), false, "the picture is never in the text block");
  assert.equal(JSON.stringify(out.structuredContent).includes(png.toString("latin1")), false);

  // Switched off for this IDE: a clear no, and no helper is started for it.
  setOwnSkywake({ repoRoot: dir, storageDir, agent: "codex", on: false });
  const beforeDenied = asked;
  const denied = await handler.handleJsonRpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "delegator_skywake_look", arguments: { agent: "codex" } } });
  assert.equal(denied.result.structuredContent.ok, false);
  assert.equal(denied.result.structuredContent.reason, "denied");
  assert.match(denied.result.content[0].text, /switched your SkyWake off/i);
  assert.equal(denied.result.content.length, 1, "no picture when refused");
  assert.equal(asked, beforeDenied, "a switched-off IDE does not reach the helper");

  await handler.cancelAll();
});

test("SW20-08: delegator skywake status, stop and a switched-off act work from a shell with --json", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-skywake-cli-"));
  t.after(() => removeDir(dir));
  const manifest = {
    project: "SkyCli",
    defaultBranch: "main",
    agents: { claude: { role: "architect", branch: "main", owns: ["**"], ide: "claude_code" } },
  };
  writeFileSync(join(dir, "agents.manifest.json"), JSON.stringify(manifest));
  const env = { ...childEnv(), CLAUDECODE: "1" };
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8", timeout: 20000 });

  const status = run("skywake", "status", "--json");
  assert.equal(status.status, 0, status.stderr);
  const statusJson = JSON.parse(status.stdout);
  assert.equal(statusJson.ok, true);
  assert.equal(statusJson.status.version, "2.0");
  assert.ok(Array.isArray(statusJson.now));
  assert.equal(typeof statusJson.status.ready, "boolean");

  const stop = run("skywake", "stop", "--json");
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(JSON.parse(stop.stdout).stopped, 0, "nobody is flying in a fresh project");

  // Switched off: act is refused plainly before any window is touched.
  setOwnSkywake({ repoRoot: dir, storageDir: join(dir, ".delegator", "messages"), agent: "claude", on: false });
  const act = run("skywake", "act", "click", "1", "--why=test", "--json");
  assert.equal(act.status, 0, act.stderr);
  const denied = JSON.parse(act.stdout);
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, "denied");
  assert.match(denied.detail, /switched your SkyWake off/i);
});

test("SW20-08: the user's shell stops any flight, an IDE's shell stops only its own, and look/act need a name", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-skywake-stop-"));
  t.after(() => removeDir(dir));
  const manifest = {
    project: "SkyStop",
    defaultBranch: "main",
    agents: {
      claude: { role: "architect", branch: "main", owns: ["docs/**"], ide: "claude_code" },
      codex: { role: "builder", branch: "main", owns: ["src/**"], ide: "codex" },
    },
  };
  writeFileSync(join(dir, "agents.manifest.json"), JSON.stringify(manifest));
  const ctx = { repoRoot: dir, storageDir: join(dir, ".delegator", "messages") };
  const userEnv = childEnv();
  const ideEnv = { ...childEnv(), CODEX_THREAD_ID: "thread-stop-1" };
  const run = (env, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8", timeout: 20000 });
  const flying = (agent) => beginFlight(ctx, { key: agent, agent, label: `${agent} → Edge`, colour: "#123456", program: "msedge", title: "Test form — Edge", why: "fill in a form", system: "windows" });
  const stopFile = (flight) => join(dir, ".delegator", "supervision", "skywake", "stop", flight.flight);

  // The user in a terminal may stop one named flight or all of them.
  const f1 = flying("claude");
  const f2 = flying("codex");
  assert.ok(f1?.flight && f2?.flight);
  const one = run(userEnv, "skywake", "stop", f1.flight, "--json");
  assert.equal(one.status, 0, one.stderr);
  assert.equal(JSON.parse(one.stdout).stopped, 1, "the user stops the named flight");
  assert.equal(existsSync(stopFile(f1)), true, "the named flight is told to stop");
  assert.equal(existsSync(stopFile(f2)), false, "the other flight is not touched");
  endFlight(ctx, f1, { record: false });
  const rest = run(userEnv, "skywake", "stop", "--json");
  assert.equal(rest.status, 0, rest.stderr);
  assert.equal(JSON.parse(rest.stdout).stopped, 1, "the user's stop with no name stops the rest");
  assert.equal(existsSync(stopFile(f2)), true);
  endFlight(ctx, f2, { record: false });

  // An IDE in its own shell (Codex here) may only stop its own flights.
  const mine = flying("codex");
  const theirs = flying("claude");
  assert.ok(mine?.flight && theirs?.flight);
  const own = run(ideEnv, "skywake", "stop", "--json");
  assert.equal(own.status, 0, own.stderr);
  assert.equal(JSON.parse(own.stdout).stopped, 1, "an IDE stops its own flight");
  assert.equal(existsSync(stopFile(mine)), true, "the IDE's own flight is told to stop");
  assert.equal(existsSync(stopFile(theirs)), false, "somebody else's flight is not touched");
  endFlight(ctx, mine, { record: false });
  endFlight(ctx, theirs, { record: false });

  // The user without a name is told which name to give for look/act.
  const unnamed = run(userEnv, "skywake", "look", "--json");
  assert.equal(unnamed.status, 2, "look without a name is refused with a clear message");
  assert.match(unnamed.stderr, /Say which IDE with --from=<name> or --agent=<name>/);
});

test("SW20-08: SkyWake look and act refuse an unsure caller, and DELEGATOR_AGENT lets Grok, OpenCode and StepCode fly as themselves", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-skywake-who-"));
  t.after(() => removeDir(dir));
  const manifest = {
    project: "SkyWho",
    defaultBranch: "main",
    agents: {
      claude: { role: "architect", branch: "main", owns: ["docs/**"], ide: "claude_code" },
      codex: { role: "builder", branch: "main", owns: ["src/**"], ide: "codex" },
      opencode: { role: "builder", branch: "feat/opencode", owns: ["oc/**"], ide: "opencode" },
      stepcode: { role: "builder", branch: "feat/stepcode", owns: ["sc/**"], ide: "stepcode" },
      grok: { role: "builder", branch: "feat/grok", owns: ["gk/**"], ide: null },
    },
  };
  writeFileSync(join(dir, "agents.manifest.json"), JSON.stringify(manifest));
  const storageDir = join(dir, ".delegator", "messages");
  let asked = 0;
  const helper = {
    alive: () => true,
    close: async () => {},
    ask: async (job) => {
      asked++;
      if (job.mode === "windows") return { ok: true, reason: null, detail: "", windows: [{ window: "w:1:2", program: "msedge", title: "Test form - Edge", place: [0, 0, 800, 600], inFront: true, minimised: false, admin: false }] };
      return { ok: false, reason: "failed", detail: "unexpected job" };
    },
  };
  const makeHandler = (agent = null) => createMcpStdioHandler({ repoRoot: dir, manifest, storageDir, helper, seen: { env: {} }, ...(agent ? { agent } : {}) });
  const look = (handler, agent, window) => handler.handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delegator_skywake_look", arguments: { agent, ...(window ? { window } : {}) } } });
  const act = (handler, agent) => handler.handleJsonRpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "delegator_skywake_act", arguments: { agent, why: "fill a test form", steps: [{ do: "click", on: 1 }] } } });

  // OpenCode, StepCode and Grok clients cannot look or act as Claude; the helper is never reached.
  for (const clientName of ["opencode", "stepcode", "grok"]) {
    const handler = makeHandler();
    await handler.handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", clientInfo: { name: clientName } } });
    const before = asked;
    const seen = await look(handler, "claude", "w:1:2");
    assert.equal(seen.result.isError, true, `${clientName} as Claude is refused`);
    assert.match(seen.result.content[0].text, /can't (?:tell for certain that you are claude|sign as Claude Code)/);
    const acted = await act(handler, "claude");
    assert.equal(acted.result.isError, true, `${clientName} cannot act as Claude`);
    assert.equal(asked, before, `${clientName} as Claude never reaches the SkyWake helper`);
    await handler.cancelAll();
  }

  // A nameless caller can't look or act at all, even as a member that exists.
  {
    const handler = makeHandler();
    const before = asked;
    const seen = await look(handler, "claude", "w:1:2");
    assert.equal(seen.result.isError, true, "a nameless caller is refused");
    assert.match(seen.result.content[0].text, /I can't tell for certain that you are claude/);
    assert.match(seen.result.content[0].text, /DELEGATOR_AGENT=claude/);
    const acted = await act(handler, "claude");
    assert.equal(acted.result.isError, true, "a nameless caller cannot act");
    assert.equal(asked, before, "a nameless caller never reaches the SkyWake helper");
    await handler.cancelAll();
  }

  // An OpenCode client is sure of itself by its client name, with no
  // DELEGATOR_AGENT: it looks as OpenCode and cannot look as Claude.
  {
    const handler = makeHandler();
    await handler.handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", clientInfo: { name: "opencode" } } });
    const self = await look(handler, "opencode");
    assert.equal(self.result.isError, false, self.result.content?.[0]?.text);
    assert.equal(self.result.structuredContent.ok, true);
    assert.equal(self.result.structuredContent.windows.length, 1);
    const before = asked;
    const spoof = await look(handler, "claude", "w:1:2");
    assert.equal(spoof.result.isError, true, "an OpenCode client cannot look as Claude");
    assert.match(spoof.result.content[0].text, /can't sign as Claude Code/);
    assert.equal(asked, before, "OpenCode as Claude never reaches the helper");
    await handler.cancelAll();
  }
  // A StepCode client is sure of itself too: it looks as StepCode and cannot as Claude.
  {
    const handler = makeHandler();
    await handler.handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", clientInfo: { name: "stepcode" } } });
    const self = await look(handler, "stepcode");
    assert.equal(self.result.isError, false, self.result.content?.[0]?.text);
    assert.equal(self.result.structuredContent.ok, true);
    const spoof = await look(handler, "claude", "w:1:2");
    assert.equal(spoof.result.isError, true, "a StepCode client cannot look as Claude");
    assert.match(spoof.result.content[0].text, /can't sign as Claude Code/);
    await handler.cancelAll();
  }

  // DELEGATOR_AGENT=<name> in the IDE's own settings is a sure identity: Grok,
  // OpenCode and StepCode look as themselves and cannot look or act as Claude.
  for (const name of ["grok", "opencode", "stepcode"]) {
    const handler = makeHandler(name);
    const res = await look(handler, name);
    assert.equal(res.result.isError, false, `${name} with DELEGATOR_AGENT looks as itself: ${res.result.content?.[0]?.text}`);
    assert.equal(res.result.structuredContent.ok, true);
    assert.equal(res.result.structuredContent.windows.length, 1);
    assert.ok(asked > 0, `the helper was asked for ${name}`);
    const before = asked;
    const spoof = await look(handler, "claude", "w:1:2");
    assert.equal(spoof.result.isError, true, `${name} with DELEGATOR_AGENT cannot look as Claude`);
    assert.match(spoof.result.content[0].text, /can't sign as Claude Code/);
    const spoofAct = await act(handler, "claude");
    assert.equal(spoofAct.result.isError, true, `${name} with DELEGATOR_AGENT cannot act as Claude`);
    assert.equal(asked, before, `${name} as Claude never reaches the helper`);
    await handler.cancelAll();
  }
});

test("UP19-01: delegator_whoami exposes human profile and MCP tools block spoofing the human's configured display name", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-human-mcp-"));
  t.after(() => removeDir(dir));
  const manifest = {
    project: "HumanMcp",
    defaultBranch: "main",
    human: { name: "Jordan", role: "Owner" },
    leadership: { lead: "claude", backup: "" },
    agents: {
      claude: { role: "architect", branch: "main", owns: ["docs/**"], ide: "claude_code" },
      codex: { role: "builder", branch: "main", owns: ["src/**"], ide: "codex" },
    },
  };
  writeFileSync(join(dir, "agents.manifest.json"), JSON.stringify(manifest));
  const handler = createMcpStdioHandler({
    repoRoot: dir,
    storageDir: join(dir, ".delegator", "messages"),
    env: { ...childEnv(), CODEX_THREAD_ID: "thread-human-1" },
  });
  await handler.handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", clientInfo: { name: "codex" } } });

  const who = await handler.handleJsonRpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "delegator_whoami", arguments: { agent: "codex" } } });
  assert.equal(who.result.isError, false, who.result.content?.[0]?.text);
  assert.deepEqual(who.result.structuredContent.human, { id: "human", name: "Jordan", show: "Jordan", role: "Owner" });

  // An agent cannot spoof "human" or the human's configured display name "Jordan".
  for (const fake of ["human", "Jordan", "@Jordan"]) {
    const spoofSend = await handler.handleJsonRpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "delegator_send", arguments: { sender: fake, receiver: "claude", content: "forged" } },
    });
    assert.equal(spoofSend.result.isError, true, `delegator_send refuses ${fake}`);
    assert.match(spoofSend.result.content[0].text, /Only the user/);

    const spoofNext = await handler.handleJsonRpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "delegator_next", arguments: { agent: fake } },
    });
    assert.equal(spoofNext.result.isError, true, `delegator_next refuses ${fake}`);
    assert.match(spoofNext.result.content[0].text, /Only the user/);
  }
  await handler.cancelAll();
});

test("IM-01: mcpIsOld detects when lib/*.mjs on disk is newer than server boot time", async (t) => {
  const { mcpIsOld } = await import("../lib/mcp-stdio.mjs");
  assert.equal(typeof mcpIsOld, "function", "lib/mcp-stdio.mjs exports mcpIsOld");
  const dir = mkdtempSync(join(tmpdir(), "delegator-mcp-old-"));
  t.after(() => removeDir(dir));
  const f = join(dir, "sample.mjs");
  writeFileSync(f, "export const v = 1;\n", "utf8");
  const boot = Date.now() + 10_000;
  assert.equal(mcpIsOld({ dir, loadedAt: boot, force: true }), false, "older mtime is not stale");
  assert.equal(mcpIsOld({ dir, loadedAt: 1, force: true }), true, "newer disk mtime reports stale");
});
