import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageBus } from "../lib/bus.mjs";
import { Orchestrator } from "../lib/orchestrator.mjs";
import { createBridgeServer } from "../lib/server.mjs";
import {
  buildTelemetrySnapshot,
  normalizeUsage,
  recordHeartbeat,
  recordTelemetrySample,
} from "../lib/telemetry.mjs";
import { createLocalLogCollector, parseClaudeLogLine, parseCodexLogLine } from "../lib/collectors.mjs";

const removeDir = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

test("normalizeUsage maps Anthropic, OpenAI, Gemini, and Codex usage shapes consistently", () => {
  assert.deepEqual(
    normalizeUsage({ input_tokens: 1000, output_tokens: 250, cache_read_input_tokens: 600 }),
    { inputTokens: 1000, outputTokens: 250, cachedTokens: 600, totalTokens: 1250 },
  );
  assert.deepEqual(
    normalizeUsage({
      prompt_tokens: 900,
      completion_tokens: 300,
      total_tokens: 1200,
      prompt_tokens_details: { cached_tokens: 450 },
    }),
    { inputTokens: 900, outputTokens: 300, cachedTokens: 450, totalTokens: 1200 },
  );
  assert.deepEqual(
    normalizeUsage({
      promptTokenCount: 2000,
      candidatesTokenCount: 400,
      cachedContentTokenCount: 1500,
      totalTokenCount: 2400,
    }),
    { inputTokens: 2000, outputTokens: 400, cachedTokens: 1500, totalTokens: 2400 },
  );
  assert.deepEqual(
    normalizeUsage({ input_tokens: 1500, cached_input_tokens: 1000, output_tokens: 500, total_tokens: 2000 }),
    { inputTokens: 1500, outputTokens: 500, cachedTokens: 1000, totalTokens: 2000 },
  );
});

test("telemetry engine computes live tok/s, tok/min, 30m sparkline, and heartbeat TTL decay honestly", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-tel-"));
  t.after(() => removeDir(dir));

  const now = Date.now();
  recordTelemetrySample({
    repoRoot: dir,
    sample: {
      agent: "claude",
      source: "api",
      model: "claude-opus-4",
      inputTokens: 2000,
      outputTokens: 400,
      cachedTokens: 1200,
      durationMs: 5000,
      ts: new Date(now - 20_000).toISOString(),
    },
  });
  recordTelemetrySample({
    repoRoot: dir,
    sample: {
      agent: "claude",
      source: "api",
      model: "claude-opus-4",
      inputTokens: 1000,
      outputTokens: 200,
      durationMs: 2500,
      ts: new Date(now - 10_000).toISOString(),
    },
  });

  // Fresh heartbeat for claude, stale heartbeat (>90s) for codex, no data for deepseek
  recordHeartbeat({
    repoRoot: dir,
    heartbeat: {
      agent: "claude",
      state: "thinking",
      taskId: "CL5",
      summary: "Reviewing DJ guard",
      updatedAt: new Date(now - 5_000).toISOString(),
    },
  });
  recordHeartbeat({
    repoRoot: dir,
    heartbeat: {
      agent: "codex",
      state: "editing",
      updatedAt: new Date(now - 180_000).toISOString(),
    },
  });

  const snap = buildTelemetrySnapshot({
    repoRoot: dir,
    agentNames: ["claude", "codex", "deepseek"],
    gitByAgent: {
      claude: { dirtyCount: 0 },
      codex: { dirtyCount: 2 },
      deepseek: { dirtyCount: 0 },
    },
    nowMs: now,
  });

  // Claude: (400 + 200) output over 7.5s = 80.0 tok/s; 1m total = 3600 tok; 5m avg = 720 tok/min
  assert.equal(snap.agents.claude.hasTokenData, true);
  assert.equal(snap.agents.claude.liveTokPerSec, 80);
  assert.equal(snap.agents.claude.tokPerMin1m, 3600);
  assert.equal(snap.agents.claude.tokPerMin5m, 720);
  assert.equal(snap.agents.claude.sparkline30m.length, 30);
  assert.equal(snap.agents.claude.sparkline30m.reduce((a, b) => a + b, 0), 3600);
  assert.equal(snap.agents.claude.presence.state, "thinking");
  assert.equal(snap.agents.claude.presence.active, true);

  // Codex: stale heartbeat decays, falls back to git dirty -> editing
  assert.equal(snap.agents.codex.hasTokenData, false);
  assert.equal(snap.agents.codex.liveTokPerSec, 0);
  assert.equal(snap.agents.codex.presence.state, "editing");
  assert.equal(snap.agents.codex.presence.active, true);

  // DeepSeek: honest zero/idle with no fabricated tokens
  assert.equal(snap.agents.deepseek.hasTokenData, false);
  assert.equal(snap.agents.deepseek.totals.totalTokens, 0);
  assert.equal(snap.agents.deepseek.presence.state, "idle");
  assert.equal(snap.agents.deepseek.presence.active, false);

  assert.equal(snap.team.activeAgents, 2);
  assert.equal(snap.team.liveTokPerSec, 80);
});

test("read-only local log collectors extract strictly numeric token counters and never leak prompt text or secrets", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-collectors-"));
  const claudeProj = join(dir, "claude", "project-a");
  const codexSess = join(dir, "codex", "2026", "11");
  mkdirSync(claudeProj, { recursive: true });
  mkdirSync(codexSess, { recursive: true });
  t.after(() => removeDir(dir));

  const now = Date.now();
  const secretSentinel = "sk-never-leak-this-secret-999999999999";
  const promptSentinel = "CONFIDENTIAL_USER_PROMPT_BODY";

  const claudeFile = join(claudeProj, "session-1.jsonl");
  const claudeLines = [
    JSON.stringify({
      type: "user",
      timestamp: new Date(now - 10_000).toISOString(),
      message: { role: "user", content: `${promptSentinel} ${secretSentinel}` },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "u-claude-1a",
      timestamp: new Date(now - 6_000).toISOString(),
      message: {
        id: "msg_claude_1",
        model: "claude-sonnet-4-5",
        content: [{ type: "thinking", text: `Thinking about ${secretSentinel}` }],
        usage: { input_tokens: 3000, cache_read_input_tokens: 1000, output_tokens: 320 },
      },
    }),
    // Duplicate block for same message.id 5ms later must NOT double-count
    JSON.stringify({
      type: "assistant",
      uuid: "u-claude-1b",
      timestamp: new Date(now - 5_995).toISOString(),
      message: {
        id: "msg_claude_1",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: `Reply mentioning ${secretSentinel}` }],
        usage: { input_tokens: 3000, cache_read_input_tokens: 1000, output_tokens: 320 },
      },
    }),
  ];
  writeFileSync(claudeFile, `${claudeLines.join("\n")}\n`, "utf8");

  const codexFile = join(codexSess, "rollout-1.jsonl");
  const codexLines = [
    JSON.stringify({
      timestamp: new Date(now - 8_000).toISOString(),
      type: "event_msg",
      payload: { type: "task_started", model: "gpt-5.3-codex" },
    }),
    // response_item 10ms before token_count must NOT shrink duration to 10ms
    JSON.stringify({
      timestamp: new Date(now - 3_010).toISOString(),
      type: "response_item",
      payload: { content: `${promptSentinel} ${secretSentinel}` },
    }),
    JSON.stringify({
      timestamp: new Date(now - 3_000).toISOString(),
      type: "event_msg",
      payload: {
        type: "token_count",
        model: "gpt-5.3-codex",
        info: {
          total_token_usage: { total_tokens: 2850 },
          last_token_usage: { input_tokens: 2400, cached_input_tokens: 1800, output_tokens: 450, total_tokens: 2850 },
        },
      },
    }),
    // Repeated token_count snapshot with unchanged cumulative total must be skipped
    JSON.stringify({
      timestamp: new Date(now - 2_400).toISOString(),
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { total_tokens: 2850 },
          last_token_usage: { input_tokens: 2400, cached_input_tokens: 1800, output_tokens: 450, total_tokens: 2850 },
        },
      },
    }),
  ];
  writeFileSync(codexFile, `${codexLines.join("\n")}\n`, "utf8");

  // Direct parser checks
  const directClaude = parseClaudeLogLine(claudeLines[1], now - 10_000);
  assert.equal(directClaude.kind, "sample");
  assert.equal(directClaude.sample.tokensPerSec, 80); // 320 / 4s

  const directCodex = parseCodexLogLine(codexLines[2], now - 8_000, {});
  assert.equal(directCodex.kind, "sample");
  assert.equal(directCodex.sample.tokensPerSec, 90); // 450 / 5s

  // Incremental collector scan
  const collector = createLocalLogCollector({
    enabled: true,
    claudeDir: join(dir, "claude"),
    codexDir: join(dir, "codex"),
  });

  const first = collector.collect();
  assert.equal(first.claude.length, 1);
  assert.equal(first.codex.length, 1);
  assert.equal(first.claude[0].source, "ide_log");
  assert.equal(first.claude[0].outputTokens, 320);
  assert.equal(first.claude[0].tokensPerSec, 80);
  assert.equal(first.codex[0].source, "ide_log");
  assert.equal(first.codex[0].outputTokens, 450);
  assert.equal(first.codex[0].tokensPerSec, 90);
  assert.equal(first.codex[0].model, "gpt-5.3-codex");

  // Privacy invariant: prompt text & secrets never appear anywhere in collected data
  const serialized = JSON.stringify(first);
  assert.equal(serialized.includes(secretSentinel), false, "Collector must never expose secret text");
  assert.equal(serialized.includes(promptSentinel), false, "Collector must never expose prompt text");

  // Appending a second turn parses incrementally without duplicating the first
  appendFileSync(
    claudeFile,
    `${JSON.stringify({
      type: "api-request",
      timestamp: new Date(now - 5_000).toISOString(),
    })}\n${JSON.stringify({
      type: "assistant",
      uuid: "u-claude-2",
      timestamp: new Date(now - 1_000).toISOString(),
      message: {
        id: "msg_claude_2",
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 500, output_tokens: 160 },
      },
    })}\n`,
    "utf8",
  );
  const second = collector.collect();
  assert.equal(second.claude.length, 2);
  assert.equal(second.claude[1].outputTokens, 160);
  assert.equal(second.claude[1].tokensPerSec, 40); // 160 / 4s
});

test("HTTP /api/telemetry and /api/heartbeat enforce same-origin loopback security", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-tel-http-"));
  const bus = new MessageBus({ storageDir: join(dir, ".delegator", "messages"), persist: true, watch: false });
  const orchestrator = new Orchestrator({
    manifest: {
      defaultBranch: "main",
      shared: { owner: "claude", paths: [] },
      agents: { claude: { role: "architect", owns: ["plans/**"] } },
    },
    repoRoot: dir,
    bus,
    architect: "claude",
    autoVerify: false,
  });
  const hub = createBridgeServer({ orchestrator, port: 0 });
  const url = await hub.listen(0);

  t.after(async () => {
    await hub.close();
    bus.close();
    removeDir(dir);
  });

  // Same-origin POST telemetry + heartbeat succeed
  const postTel = await fetch(`${url}/api/telemetry`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: url },
    body: JSON.stringify({ agent: "claude", source: "wrapper", inputTokens: 600, outputTokens: 150, durationMs: 2000 }),
  });
  assert.equal(postTel.status, 200);

  const postHb = await fetch(`${url}/api/heartbeat`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: url },
    body: JSON.stringify({ agent: "claude", state: "testing", summary: "Running vitest" }),
  });
  assert.equal(postHb.status, 200);

  const getTel = await fetch(`${url}/api/telemetry`);
  assert.equal(getTel.status, 200);
  const body = await getTel.json();
  assert.equal(body.agents.claude.liveTokPerSec, 75);
  assert.equal(body.agents.claude.presence.state, "testing");

  // Foreign Origin is refused with 403
  const evilOrigin = await fetch(`${url}/api/telemetry`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://evil.example" },
    body: JSON.stringify({ agent: "claude", outputTokens: 999 }),
  });
  assert.equal(evilOrigin.status, 403);

  const evilHb = await fetch(`${url}/api/heartbeat`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://evil.example" },
    body: JSON.stringify({ agent: "claude", state: "idle" }),
  });
  assert.equal(evilHb.status, 403);
});
