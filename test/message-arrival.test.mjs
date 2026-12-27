/**
 * TD-09 / TD-15: OpenCode as a first-class IDE, the git-tracked .mcp.json
 * fallback, honest three-tier connection diagnostics, and @all delivery across
 * every member profile (including missed events and a restart).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MessageBus } from "../lib/bus.mjs";
import { postMessage } from "../lib/chat.mjs";
import { applyPlan, connectionDiagnostics, isConnected, planHooks, wakeFor } from "../lib/hooks/install.mjs";
import { run } from "../lib/hooks/run.mjs";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { noteWindow } from "../lib/presence.mjs";
import { loadTeam, rememberTeam } from "../lib/team.mjs";

const BASE = { role: "builder", branch: "main", owns: [] };
const team = (agents) => ({
  version: 1,
  project: "demo",
  defaultBranch: "main",
  leadership: { lead: "", backup: "" },
  supervision: { mode: "off" },
  shared: { owner: "", paths: ["package.json"] },
  agents: Object.fromEntries(Object.entries(agents).map(([name, cfg]) => [name, { ...BASE, ...cfg }])),
});

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "core.autocrlf=false", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.test",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.test",
      GIT_CONFIG_GLOBAL: join(cwd, ".none"),
      GIT_CONFIG_SYSTEM: join(cwd, ".none"),
    },
  }).trim();

function scratch(t, { manifest, files = {}, repo = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "delegator-arrival-"));
  const storageDir = join(root, ".delegator", "messages");
  const home = join(root, ".home");
  mkdirSync(storageDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  const write = (path, text) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write("agents.manifest.json", `${JSON.stringify(manifest, null, 2)}\n`);
  for (const [path, text] of Object.entries(files)) write(path, text);
  if (repo) {
    write(".gitignore", ".delegator/\n");
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "start");
  }
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return {
    root,
    storageDir,
    home,
    where: { home, env: {} },
    ctx: { repoRoot: root, storageDir },
    manifest: () => JSON.parse(readFileSync(join(root, "agents.manifest.json"), "utf8")),
    read: (path) => readFileSync(join(root, path), "utf8"),
    write,
    json: (path) => JSON.parse(readFileSync(join(root, path), "utf8")),
    status: () => git(root, "status", "--porcelain", "--untracked-files=all"),
  };
}

const hookText = (r) => {
  if (r.stderr) return r.stderr;
  if (!r.stdout) return "";
  const j = JSON.parse(r.stdout);
  return j?.hookSpecificOutput?.additionalContext ?? j?.hookSpecificOutput?.permissionDecisionReason ?? j?.injectSteps?.[0]?.systemMessage?.systemMessage ?? j?.additional_context ?? j?.reason ?? "";
};

test("opencode: native opencode.json MCP install, repeat, remove and unrelated keys", (t) => {
  const p = scratch(t, { manifest: team({ opencode: { ide: "opencode", owns: ["open/**"] } }), repo: true });
  const original = `${JSON.stringify(
    {
      $schema: "https://opencode.ai/config.json",
      theme: "dark",
      mcp: { pencil: { type: "local", command: ["pencil", "--agent", "openCodeCLI"], enabled: true } },
    },
    null,
    2,
  )}\n`;
  p.write("opencode.json", original);
  const before = p.status();
  const ctx = p.ctx;
  const where = p.where;

  const first = planHooks({ ...ctx, manifest: p.manifest(), where });
  const job = first.jobs.find((j) => j.ide === "opencode");
  assert.equal(job?.ide, "opencode", "opencode is planned even before team.mjs lists it");
  assert.ok(!first.files.some((f) => f.what.includes("hooks")), "no declarative OpenCode hook file is claimed");
  const opencodeFile = first.files.find((f) => f.path === "opencode.json");
  assert.equal(opencodeFile?.state, "write");
  applyPlan({ ...ctx, plan: first });

  const merged = p.json("opencode.json");
  assert.equal(merged.$schema, "https://opencode.ai/config.json");
  assert.equal(merged.theme, "dark");
  assert.deepEqual(merged.mcp.pencil, { type: "local", command: ["pencil", "--agent", "openCodeCLI"], enabled: true });
  assert.equal(merged.mcp.thedelegator.type, "local");
  assert.equal(merged.mcp.thedelegator.enabled, true);
  assert.ok(Array.isArray(merged.mcp.thedelegator.command));
  assert.equal(merged.mcp.thedelegator.command[0], "node");
  assert.ok(merged.mcp.thedelegator.command.some((a) => /delegator\.mjs$/.test(a)));
  assert.ok(merged.mcp.thedelegator.command.includes("mcp"));
  assert.ok(merged.mcp.thedelegator.command.some((a) => a.startsWith("--root=")));
  assert.equal(isConnected({ repoRoot: p.root, manifest: p.manifest(), name: "opencode", where }), true);
  assert.equal(p.status(), "", "git sees none of the local OpenCode config");
  assert.match(p.read(".git/info/exclude"), /\/opencode\.json/i);

  const diag = connectionDiagnostics(p.manifest(), { repoRoot: p.root, where, storageDir: p.storageDir });
  assert.equal(diag.opencode.installed.hooksOnDisk, false);
  assert.equal(diag.opencode.installed.toolsOnDisk, true);
  assert.equal(diag.opencode.wake.mode, "poll-only");
  assert.equal(diag.opencode.wake.canAutoWake, false);
  assert.match(diag.opencode.wake.fallbackCommand, /delegator next --agent=opencode/);
  assert.match(diag.opencode.wake.fallbackCommand, /delegator_wait/);

  const second = planHooks({ ...ctx, manifest: p.manifest(), where });
  for (const f of second.files) assert.equal(f.state, "same", `${f.path}: ${f.state}`);
  applyPlan({ ...ctx, plan: second });

  const removed = planHooks({ ...ctx, manifest: p.manifest(), remove: true, where });
  applyPlan({ ...ctx, plan: removed });
  assert.equal(p.read("opencode.json"), original, "unrelated keys come back byte for byte");
  assert.equal(p.status(), before, "and git sees what it saw before install");
  assert.equal(isConnected({ repoRoot: p.root, manifest: p.manifest(), name: "opencode", where }), false);
});

test("workbuddy: git-tracked .mcp.json reports tracked-missing and installs a local fallback", (t) => {
  const tracked = `${JSON.stringify({ mcpServers: { other: { command: "other" } } }, null, 2)}\n`;
  const p = scratch(t, {
    manifest: team({ workbuddy: { ide: "workbuddy", owns: ["wb/**"] } }),
    files: { ".mcp.json": tracked },
    repo: true,
  });
  const ctx = p.ctx;
  const where = p.where;

  const plan = planHooks({ ...ctx, manifest: p.manifest(), where });
  const job = plan.jobs.find((j) => j.ide === "workbuddy");
  assert.equal(job.toolsState, "tracked-missing");
  assert.equal(job.trackedTools, ".mcp.json");
  assert.equal(job.toolsFallback, ".codebuddy/mcp.json");
  assert.match(job.remediation, /\.mcp\.json[\s\S]*\.codebuddy\/mcp\.json[\s\S]*install-hooks --ide=workbuddy/);
  assert.equal(plan.files.find((f) => f.path === ".mcp.json").state, "tracked");
  assert.equal(plan.files.find((f) => f.path === ".codebuddy/mcp.json").state, "write");
  assert.equal(plan.files.find((f) => f.path === ".delegator/mcp-snippet.json").state, "write");
  applyPlan({ ...ctx, plan });

  assert.equal(p.read(".mcp.json"), tracked, "the tracked file is never touched");
  const fallback = p.json(".codebuddy/mcp.json");
  assert.equal(fallback.mcpServers.thedelegator.command, "node");
  assert.ok(fallback.mcpServers.thedelegator.args.includes("mcp"));
  const snippet = p.json(".delegator/mcp-snippet.json");
  assert.deepEqual(snippet.mcpServers.thedelegator, fallback.mcpServers.thedelegator);
  assert.equal(p.status(), "", "fallback and snippet are excluded locally");

  const diag = connectionDiagnostics(p.manifest(), { repoRoot: p.root, where, storageDir: p.storageDir });
  const d = diag.workbuddy;
  assert.equal(d.toolsState, "tracked-missing");
  assert.equal(d.installed.toolsState, "tracked-missing");
  assert.equal(d.installed.trackedBlocker, ".mcp.json");
  assert.equal(d.installed.toolsOnDisk, true, "fallback supplies the tools despite the blocker");
  assert.equal(d.installed.fallbackOnDisk, true);
  assert.match(d.remediation, /tracked in Git[\s\S]*\.codebuddy\/mcp\.json[\s\S]*install-hooks --ide=workbuddy/);

  const removed = planHooks({ ...ctx, manifest: p.manifest(), remove: true, where });
  applyPlan({ ...ctx, plan: removed });
  assert.equal(p.read(".mcp.json"), tracked);
  assert.equal(existsSync(join(p.root, ".codebuddy", "mcp.json")), false);
  assert.equal(existsSync(join(p.root, ".delegator", "mcp-snippet.json")), false);
  assert.equal(p.status(), "");
});

test("zcode: config on disk without a hook session is configured, not active yet", (t) => {
  const p = scratch(t, { manifest: team({ zcode: { ide: "zcode", owns: ["z/**"] } }) });
  const ctx = p.ctx;
  const where = p.where;
  applyPlan({ ...ctx, manifest: p.manifest(), plan: planHooks({ ...ctx, manifest: p.manifest(), where }) });
  assert.equal(isConnected({ repoRoot: p.root, manifest: p.manifest(), name: "zcode", where }), true);

  let diag = connectionDiagnostics(p.manifest(), { repoRoot: p.root, where, storageDir: p.storageDir });
  assert.equal(diag.zcode.installed.hooksOnDisk, true);
  assert.equal(diag.zcode.runtime.activeHookSession, false);
  assert.equal(diag.zcode.status, "configured, not active yet");

  // A tool-only note (no session) is not a live hook session.
  noteWindow(ctx, { agent: "zcode", session: null, turn: "working" });
  diag = connectionDiagnostics(p.manifest(), { repoRoot: p.root, where, storageDir: p.storageDir });
  assert.equal(diag.zcode.runtime.activeHookSession, false);
  assert.equal(diag.zcode.status, "configured, not active yet");

  const now = Date.now();
  noteWindow(ctx, { agent: "zcode", session: "zcode-1", turn: "working", ide: "zcode", model: "zcode-model", now });
  diag = connectionDiagnostics(p.manifest(), { repoRoot: p.root, where, storageDir: p.storageDir, now });
  assert.equal(diag.zcode.runtime.activeHookSession, true);
  assert.equal(diag.zcode.runtime.model, "zcode-model");
  assert.ok(diag.zcode.runtime.lastSeenAt);
  assert.equal(diag.zcode.status, "active");

  noteWindow(ctx, { agent: "zcode", session: "zcode-1", turn: "closed", now: now + 1000 });
  diag = connectionDiagnostics(p.manifest(), { repoRoot: p.root, where, storageDir: p.storageDir, now: now + 1000 });
  assert.equal(diag.zcode.runtime.activeHookSession, false);
  assert.equal(diag.zcode.status, "configured, not active yet");
});

test("deepseek dsh: labeled poll-only with an explicit fallback reminder", async (t) => {
  const p = scratch(t, { manifest: team({ deepseek: { ide: "dsh", owns: ["d/**"] } }) });
  const ctx = p.ctx;
  const where = p.where;
  rememberTeam(ctx);
  applyPlan({ ...ctx, manifest: p.manifest(), plan: planHooks({ ...ctx, manifest: p.manifest(), where }) });

  const wake = wakeFor("deepseek", "dsh");
  assert.equal(wake.mode, "poll-only");
  assert.equal(wake.canAutoWake, false);
  assert.match(wake.fallbackCommand, /delegator next --agent=deepseek/);
  assert.match(wake.fallbackCommand, /delegator_wait/);
  assert.match(wake.deferral, /Long-running tool calls defer hook delivery/);

  const diag = connectionDiagnostics(p.manifest(), { repoRoot: p.root, where, storageDir: p.storageDir });
  assert.equal(diag.deepseek.ide, "dsh");
  assert.equal(diag.deepseek.installed.hooksOnDisk, true);
  assert.equal(diag.deepseek.runtime.activeHookSession, false);
  assert.equal(diag.deepseek.status, "configured, not active yet");
  assert.equal(diag.deepseek.wake.mode, "poll-only");
  assert.equal(diag.deepseek.wake.canAutoWake, false);
  assert.match(diag.deepseek.wake.fallbackCommand, /delegator next --agent=deepseek/);
  assert.match(diag.deepseek.wake.fallbackCommand, /delegator_wait/);

  const r = await run({
    ide: "dsh",
    event: "start",
    root: p.root,
    input: { session_id: "dsh-1", cwd: p.root },
    env: {},
    now: Date.now(),
  });
  const text = hookText(r);
  assert.match(text, /poll-only/i);
  assert.match(text, /next --agent=deepseek/);
  assert.match(text, /delegator_wait/);
});

test("@all is delivered across all six member profiles and diagnosed honestly", async (t) => {
  const manifest = team({
    antigravity: { ide: "antigravity", role: "architect", owns: ["a/**"] },
    claude: { ide: "claude_code", owns: ["c/**"] },
    workbuddy: { ide: "workbuddy", owns: ["w/**"] },
    zcode: { ide: "zcode", owns: ["z/**"] },
    deepseek: { ide: "dsh", owns: ["d/**"] },
    opencode: { ide: "opencode", owns: ["o/**"] },
  });
  const p = scratch(t, { manifest });
  rememberTeam(p.ctx);
  const bus = new MessageBus({ storageDir: p.storageDir, persist: true });
  const sent = postMessage(
    { ...p.ctx, manifest: loadTeam(p.ctx), bus },
    { from: "human", text: "@all deployment check: reply ready", to: "all" },
  );
  const has = (text) => text.includes(sent.id) || text.includes("deployment check");

  const hooked = [
    ["claude_code", "claude", { session_id: "s-claude", cwd: p.root }],
    ["workbuddy", "workbuddy", { session_id: "s-wb", cwd: p.root }],
    ["zcode", "zcode", { session_id: "s-zc", cwd: p.root }],
    ["antigravity", "antigravity", { conversationId: "s-ag", workspacePaths: [p.root], cwd: p.root }],
  ];
  for (const [ide, agent, input] of hooked) {
    const first = hookText(await run({ ide, event: "start", root: p.root, input, env: {}, now: Date.now() }));
    assert.ok(has(first), `${ide} / ${agent} received @all: ${first.slice(0, 300)}`);
    const again = hookText(await run({ ide, event: "start", root: p.root, input, env: {}, now: Date.now() }));
    assert.ok(!has(again), `${ide} / ${agent} did not replay an already-seen message`);
  }

  for (const agent of ["deepseek", "opencode"]) {
    const handler = createMcpStdioHandler({ ...p.ctx, manifest: loadTeam(p.ctx) });
    const res = await handler.callTool("delegator_next", { agent });
    assert.ok(JSON.stringify(res).includes("deployment check"), `${agent} next() received @all`);
  }

  const diag = connectionDiagnostics(loadTeam(p.ctx), { repoRoot: p.root, where: p.where, storageDir: p.storageDir });
  assert.deepEqual(Object.keys(diag).sort(), ["antigravity", "claude", "deepseek", "opencode", "workbuddy", "zcode"]);
  assert.equal(diag.claude.wake.mode, "beside");
  assert.equal(diag.antigravity.wake.mode, "turn-end");
  assert.equal(diag.workbuddy.wake.mode, "turn-end");
  assert.equal(diag.zcode.wake.mode, "turn-end");
  assert.equal(diag.deepseek.wake.mode, "poll-only");
  assert.equal(diag.opencode.wake.mode, "poll-only");
  for (const d of Object.values(diag)) {
    for (const key of ["mode", "canAutoWake", "fallbackCommand"]) assert.ok(key in d.wake, `${d.name} wake.${key}`);
    for (const key of ["activeHookSession", "lastSeenAt", "model", "ide"]) assert.ok(key in d.runtime, `${d.name} runtime.${key}`);
    for (const key of ["hooksOnDisk", "toolsOnDisk", "trackedBlocker"]) assert.ok(key in d.installed, `${d.name} installed.${key}`);
  }
});

test("missed events survive a restart for both hook and poll-only members", async (t) => {
  const manifest = team({
    claude: { ide: "claude_code", owns: ["c/**"] },
    opencode: { ide: "opencode", owns: ["o/**"] },
  });
  const p = scratch(t, { manifest });
  rememberTeam(p.ctx);
  const publish = (text) =>
    postMessage(
      { ...p.ctx, manifest: loadTeam(p.ctx), bus: new MessageBus({ storageDir: p.storageDir, persist: true }) },
      { from: "human", text: `@all ${text}`, to: "all" },
    );

  // Arrived while no IDE was watching (missed event).
  const first = publish("missed while offline");
  const claude = hookText(
    await run({
      ide: "claude_code",
      event: "start",
      root: p.root,
      input: { session_id: "c-1", cwd: p.root },
      env: {},
      now: Date.now(),
    }),
  );
  assert.ok(claude.includes("missed while offline"), "Claude Code sees the missed event after restart");
  assert.ok(claude.includes(first.id));
  const claudeAgain = hookText(
    await run({
      ide: "claude_code",
      event: "start",
      root: p.root,
      input: { session_id: "c-1", cwd: p.root },
      env: {},
      now: Date.now(),
    }),
  );
  assert.ok(!claudeAgain.includes("missed while offline"), "seen state survives the restart");

  // Poll-only member starts a fresh MCP process after the event.
  const fresh = createMcpStdioHandler({ ...p.ctx, manifest: loadTeam(p.ctx) });
  const next = await fresh.callTool("delegator_next", { agent: "opencode" });
  assert.ok(JSON.stringify(next).includes(first.id), "OpenCode receives the missed event through next()");
  assert.ok(JSON.stringify(next).includes("missed while offline"));
  await fresh.callTool("delegator_reply", { agent: "opencode", messageId: first.id, text: "Ready." });

  // Its fallback wait tool wakes on a later arrival without a hook.
  const waiting = fresh.callTool("delegator_wait", { agent: "opencode", timeoutSec: 2, types: ["progress_report"] });
  setTimeout(
    () =>
      postMessage(
        { ...p.ctx, manifest: loadTeam(p.ctx), bus: new MessageBus({ storageDir: p.storageDir, persist: true }) },
        { from: "claude", to: "opencode", type: "progress_report", text: "arrived while waiting" },
      ),
    100,
  );
  const woke = await waiting;
  assert.match(JSON.stringify(woke), /arrived while waiting/);
  fresh.cancelAll();
});
