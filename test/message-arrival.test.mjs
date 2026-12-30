/**
 * TD-09 / TD-15: OpenCode as a first-class IDE, the git-tracked .mcp.json
 * fallback, honest three-tier connection diagnostics, and @all delivery across
 * every member profile (including missed events and a restart).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { MessageBus } from "../lib/bus.mjs";
import { postMessage } from "../lib/chat.mjs";
import { applyPlan, connectionDiagnostics, isConnected, planHooks, wakeFor } from "../lib/hooks/install.mjs";
import { run } from "../lib/hooks/run.mjs";
import { installSwarmFiles, planSwarmFiles } from "../lib/hooks/swarms-dialect.mjs";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { noteWindow } from "../lib/presence.mjs";
import { connectionDiagnostics as toolsDiagnostics, connections, renderTools } from "../lib/real-tools.mjs";
import { loadTeam, rememberTeam } from "../lib/team.mjs";
import { startHub } from "./team-helpers.mjs";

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
  const pluginFile = first.files.find((f) => f.path === ".opencode/plugins/thedelegator.mjs");
  assert.equal(pluginFile?.kind, "plugin", "OpenCode gets its pure-JS session.idle plugin, not declarative hooks in opencode.json");
  assert.ok(pluginFile.what.includes("hooks"));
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
  assert.match(p.read(".opencode/plugins/thedelegator.mjs"), /--ide=opencode/);

  const diag = connectionDiagnostics(p.manifest(), { repoRoot: p.root, where, storageDir: p.storageDir });
  assert.equal(diag.opencode.installed.hooksOnDisk, true, "the session.idle plugin is on disk");
  assert.equal(diag.opencode.installed.toolsOnDisk, true);
  assert.equal(diag.opencode.wake.mode, "plugin");
  assert.equal(diag.opencode.wake.canAutoWake, true);
  assert.match(diag.opencode.wake.fallbackCommand, /delegator next --agent=opencode/);
  assert.match(diag.opencode.wake.fallbackCommand, /delegator_wait/);

  const second = planHooks({ ...ctx, manifest: p.manifest(), where });
  for (const f of second.files) assert.equal(f.state, "same", `${f.path}: ${f.state}`);
  applyPlan({ ...ctx, plan: second });

  const removed = planHooks({ ...ctx, manifest: p.manifest(), remove: true, where });
  applyPlan({ ...ctx, plan: removed });
  assert.equal(p.read("opencode.json"), original, "unrelated keys come back byte for byte");
  assert.equal(existsSync(join(p.root, ".opencode", "plugins", "thedelegator.mjs")), false, "the plugin is removed too");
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
  assert.equal(diag.opencode.wake.mode, "plugin");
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

// ── UP6-03: runtime wake target discovery and wake capabilities ───────────────

test("UP6-03: wake target discovery feeds connections(), real-tools diagnostics and /api/team", async (t) => {
  const manifest = team({
    opencode: { ide: "opencode", owns: ["o/**"] },
    workbuddy: { ide: "workbuddy", owns: ["w/**"] },
    zcode: { ide: "zcode", owns: ["z/**"] },
    claude: { ide: "claude_code", owns: ["c/**"] },
  });
  const p = scratch(t, {
    manifest,
    files: {
      ".opencode/plugins/thedelegator.mjs": "export default async function () {}\n",
      ".workbuddy/settings.local.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "node hook.mjs --ide=workbuddy --event=end" }] }] } }),
      ".zcode/config.json": JSON.stringify({ hooks: { Stop: [{ command: "node hook.mjs --ide=zcode --event=end" }] } }),
    },
  });
  const env = {
    LOCALAPPDATA: join(p.home, "AppData", "Local"),
    APPDATA: join(p.home, "AppData", "Roaming"),
    ProgramFiles: join(p.home, "ProgramFiles"),
    PATH: "",
    PATHEXT: ".exe;.cmd;.bat",
  };
  const put = (file, text = "") => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  const opencodeBin = put(join(env.LOCALAPPDATA, "OpenCode", "opencode-cli.exe"));
  const wbBin = put(join(env.LOCALAPPDATA, "Programs", "WorkBuddyAI", "WorkBuddyAI.exe"));
  const zcodeBin = put(join(env.ProgramFiles, "ZCode", "ZCode.exe"));
  const zcodeScript = put(join(env.ProgramFiles, "ZCode", "resources", "glm", "zcode.cjs"));
  const claudeBin = put(join(p.home, ".local", "bin", "claude.exe"));
  put(join(p.home, ".workbuddy-ai", "projects", "c-Users-demo", "s1.jsonl"), "{}\n");
  put(join(p.home, ".zcode", "cli", "db", "db.sqlite"), "");
  put(join(p.home, ".zcode", "cli", "config.json"), "{}");
  put(join(p.home, ".claude", "projects", "p1.jsonl"), "{}\n");
  put(join(env.LOCALAPPDATA, "Programs", "Nimwing", "bin", "nimwing.cmd"));
  const where = { home: p.home, env, platform: "win32" };

  const conns = connections(manifest, { repoRoot: p.root, ...where });
  assert.deepEqual(conns.opencode.wakeCapabilities, {
    tier1: { available: true, kind: "plugin", path: join(p.root, ".opencode", "plugins", "thedelegator.mjs") },
    tier2: { available: true, binary: opencodeBin, script: null },
    tier3: { available: true, opensky: false, skywake: true, nimwing: true },
    openskyAvailable: false,
    nimwingAvailable: true,
    sessionStorePath: join(p.root, ".opencode", "plugins", "thedelegator.mjs"),
    windowProcessNames: ["OpenCode.exe", "opencode-cli.exe", "opencode.exe"],
    preferredTier: "tier1",
  });
  assert.deepEqual(conns.workbuddy.wakeCapabilities.tier1, { available: true, kind: "hook", path: join(p.root, ".workbuddy", "settings.local.json") });
  assert.deepEqual(conns.workbuddy.wakeCapabilities.tier2, { available: true, binary: wbBin, script: null });
  assert.equal(conns.workbuddy.wakeCapabilities.sessionStorePath, join(p.home, ".workbuddy-ai", "projects"));
  assert.equal(conns.workbuddy.wakeCapabilities.preferredTier, "tier1");
  assert.deepEqual(conns.zcode.wakeCapabilities.tier1, { available: true, kind: "hook", path: join(p.root, ".zcode", "config.json") });
  assert.deepEqual(conns.zcode.wakeCapabilities.tier2, { available: true, binary: zcodeBin, script: zcodeScript });
  assert.equal(conns.zcode.wakeCapabilities.sessionStorePath, join(p.home, ".zcode", "cli", "db", "db.sqlite"));
  assert.deepEqual(conns.claude.wakeCapabilities.tier1, { available: false, kind: "hook", path: null });
  assert.deepEqual(conns.claude.wakeCapabilities.tier2, { available: true, binary: claudeBin, script: null });
  assert.equal(conns.claude.wakeCapabilities.sessionStorePath, join(p.home, ".claude", "projects"));
  assert.equal(conns.claude.wakeCapabilities.preferredTier, "tier2");
  assert.equal(conns.claude.wakeCapabilities.nimwingAvailable, true);
  assert.deepEqual(conns.claude.wakeCapabilities.tier3, { available: true, opensky: false, skywake: true, nimwing: true });

  const diag = toolsDiagnostics(manifest, { repoRoot: p.root, where, storageDir: p.storageDir });
  for (const name of ["opencode", "workbuddy", "zcode", "claude"]) {
    assert.deepEqual(diag[name].wakeCapabilities, conns[name].wakeCapabilities, `${name}: real-tools diagnostics carry wakeCapabilities`);
  }

  rememberTeam(p.ctx);
  const hub = await startHub(t, p);
  const res = await hub.call("GET", "/api/team");
  assert.equal(res.status, 200);
  const body = res.json;
  for (const name of ["opencode", "workbuddy", "zcode", "claude"]) {
    const caps = body.diagnostics[name]?.wakeCapabilities;
    assert.ok(caps?.tier1 && caps?.tier2 && caps?.tier3, `${name}: wakeCapabilities tiers present`);
    assert.equal(typeof caps.tier1.available, "boolean", `${name}: tier1 is boolean`);
    assert.equal(typeof caps.tier2.available, "boolean", `${name}: tier2 is boolean`);
    assert.equal(typeof caps.tier3.available, "boolean", `${name}: tier3 is boolean`);
    for (const key of ["opensky", "skywake", "nimwing"]) assert.equal(typeof caps.tier3[key], "boolean", `${name}: tier3.${key} is boolean`);
    assert.equal(typeof caps.openskyAvailable, "boolean", `${name}: openskyAvailable is boolean`);
    assert.deepEqual(body.tools[name].connection.wakeCapabilities, caps, `${name}: /api/team tools connection matches diagnostics`);
  }
  assert.equal(body.diagnostics.opencode.wakeCapabilities.tier1.available, true);
  assert.equal(body.diagnostics.workbuddy.wakeCapabilities.tier1.available, true);
  assert.equal(body.diagnostics.zcode.wakeCapabilities.tier1.available, true);
  assert.equal(body.diagnostics.claude.wakeCapabilities.tier1.available, false);
});

test("SW10-03: Opensky desktop capability sets tier3 per platform; opensky-cli and Nimwing alone do not", (t) => {
  const manifest = team({ opencode: { ide: "opencode", owns: ["o/**"] } });
  const p = scratch(t, { manifest });
  const put = (file, text = "") => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  const offEnv = (home) => ({ LOCALAPPDATA: join(home, "none"), APPDATA: join(home, "none"), ProgramFiles: join(home, "none") });

  const winHome = join(p.home, "win");
  const winEnv = { ...offEnv(winHome), LOCALAPPDATA: join(winHome, "AppData", "Local"), ProgramFiles: join(winHome, "ProgramFiles"), PATH: "", PATHEXT: ".exe;.cmd;.bat" };
  put(join(winEnv.LOCALAPPDATA, "Programs", "Opensky", "Opensky.exe"));
  put(join(winEnv.LOCALAPPDATA, "Programs", "Opensky", "opensky-controls.exe"));

  const macHome = join(p.home, "mac");
  mkdirSync(join(macHome, "Applications", "Opensky.app", "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(macHome, "Applications", "Opensky.app", "Contents", "MacOS", "Opensky"), "");

  const linHome = join(p.home, "linux");
  put(join(linHome, ".local", "bin", "opensky"));

  const cases = [
    { platform: "win32", home: winHome, env: winEnv, parts: "Opensky, SkyWake", skywake: true },
    { platform: "darwin", home: macHome, env: { ...offEnv(macHome), PATH: "" }, parts: "Opensky", skywake: false },
    { platform: "linux", home: linHome, env: { ...offEnv(linHome), PATH: "" }, parts: "Opensky", skywake: false },
  ];
  for (const c of cases) {
    const where = { repoRoot: p.root, home: c.home, env: c.env, platform: c.platform };
    const caps = connections(manifest, where).opencode.wakeCapabilities;
    assert.deepEqual(caps.tier3, { available: true, opensky: true, skywake: c.skywake, nimwing: false }, `${c.platform}: tier3`);
    assert.equal(caps.openskyAvailable, true, `${c.platform}: openskyAvailable`);
    assert.equal(caps.preferredTier, "tier3", `${c.platform}: preferred tier`);
    const diag = toolsDiagnostics(manifest, { repoRoot: p.root, where, storageDir: p.storageDir });
    assert.deepEqual(diag.opencode.wakeCapabilities, caps, `${c.platform}: diagnostics match connections`);
    const render = renderTools({ manifest, rea: null, labels: null, where });
    assert.ok(render.includes(`Tier 3 Opensky/SkyWake/Nimwing: yes (${c.parts})`), `${c.platform}: renderTools shows ${c.parts}`);
    assert.ok(render.includes("Nimwing optional: no"), `${c.platform}: Nimwing optional`);
  }

  // win32: %LOCALAPPDATA%/Opensky/Opensky.exe without Programs also enables Opensky
  const winLocalHome = join(p.home, "win-local");
  const winLocalEnv = { ...offEnv(winLocalHome), LOCALAPPDATA: join(winLocalHome, "AppData", "Local"), ProgramFiles: join(winLocalHome, "ProgramFiles"), PATH: "", PATHEXT: ".exe;.cmd;.bat" };
  put(join(winLocalEnv.LOCALAPPDATA, "Opensky", "Opensky.exe"));
  const winLocalWhere = { repoRoot: p.root, home: winLocalHome, env: winLocalEnv, platform: "win32" };
  const winLocalCaps = connections(manifest, winLocalWhere).opencode.wakeCapabilities;
  assert.deepEqual(winLocalCaps.tier3, { available: true, opensky: true, skywake: true, nimwing: false });
  assert.equal(winLocalCaps.openskyAvailable, true);
  assert.deepEqual(toolsDiagnostics(manifest, { repoRoot: p.root, where: winLocalWhere, storageDir: p.storageDir }).opencode.wakeCapabilities, winLocalCaps);

  // opensky-cli alone + optional Nimwing never make tier3 available on linux/darwin
  for (const platform of ["darwin", "linux"]) {
    const home = join(p.home, `${platform}-cli`);
    const env = { ...offEnv(home), PATH: join(home, "bin") };
    put(join(home, "bin", "opensky-cli"));
    put(join(home, ".local", "bin", "nimwing"));
    const where = { repoRoot: p.root, home, env, platform };
    const caps = connections(manifest, where).opencode.wakeCapabilities;
    assert.deepEqual(caps.tier3, { available: false, opensky: false, skywake: false, nimwing: true }, `${platform}: no tier3 from opensky-cli/Nimwing`);
    assert.equal(caps.openskyAvailable, false, `${platform}: openskyAvailable false`);
    assert.equal(caps.preferredTier, "poll-only", `${platform}: poll-only`);
    const diag = toolsDiagnostics(manifest, { repoRoot: p.root, where, storageDir: p.storageDir });
    assert.deepEqual(diag.opencode.wakeCapabilities, caps, `${platform}: diagnostics match`);
    const render = renderTools({ manifest, rea: null, labels: null, where });
    assert.ok(render.includes("Tier 3 Opensky/SkyWake/Nimwing: no; Nimwing optional: yes; preferred: poll-only"), `${platform}: renderTools no tier3`);
  }
});

// ── native per-IDE swarm dialects (RE-06) ────────────────────────────────────

const SWARM_TEAM = team({
  claude: { ide: "claude_code", owns: ["src/claude/**"] },
  ag: { ide: "antigravity", owns: ["src/ag/**"] },
  cursor: { ide: "cursor", owns: ["src/cursor/**"] },
  wb: { ide: "workbuddy", owns: ["src/wb/**"] },
  op: { ide: "opencode", owns: ["src/op/**"] },
  codex: { ide: "codex", owns: ["src/codex/**"] },
  zc: { ide: "zcode", owns: ["src/zc/**"] },
  ds: { ide: "dsh", owns: ["src/ds/**"] },
});

/** Canonical topologies as buildSwarmTopology saves them. */
function topologiesOf(manifest) {
  return Object.fromEntries(
    Object.entries(manifest.agents).map(([name, cfg]) => [
      name,
      {
        version: 1,
        agentName: name,
        assignedFolders: [...(cfg.owns ?? [])],
        lanes: [...(cfg.owns ?? [])],
        stack: null,
        reaEnabled: true,
        updatedAt: "2026-01-01T00:00:00.000Z",
        workers: ["implementer", "rea-inspector", "verifier"].map((worker) => ({ name: worker, owns: [...(cfg.owns ?? [])], ...(worker === "rea-inspector" ? { reaEnabled: true } : {}) })),
      },
    ]),
  );
}

test("planSwarmFiles emits each IDE's native confined swarm files and worker prompts", () => {
  const swarm = {
    agentName: "ada",
    assignedFolders: ["pages/**", "menu/**"],
    workers: [{ name: "implementer", owns: ["pages/**"] }, { name: "verifier", owns: ["pages/**", "menu/**"] }],
    peerFolders: { linus: ["engine/**"] },
  };
  const plan = (ide) => planSwarmFiles({ ide, folder: "/tmp/project", agentName: "ada", swarm });

  const claude = plan("claude_code");
  assert.deepEqual(claude.map((f) => f.path), [".claude/agents/delegator-ada-implementer.md", ".claude/agents/delegator-ada-verifier.md"]);
  for (const file of claude) {
    assert.match(file.text, /^---\nname: delegator-ada-/);
    assert.match(file.text, /assignedFolders/);
    assert.match(file.text, /pages\/\*\*[\s\S]*menu\/\*\*/);
    assert.match(file.text, /Forbidden peer folders[\s\S]*engine\/\*\*/);
    assert.match(file.text, /delegator_rea/);
    assert.match(file.text, /`search`[\s\S]*`call`/);
    assert.match(file.text, /delegator check --staged --agent=ada/);
  }

  const antigravity = plan("antigravity");
  assert.deepEqual(antigravity.map((f) => f.path), [".agents/rules/delegator-swarm-ada.md", ".agents/skills/delegator-swarm-ada/SKILL.md"]);
  assert.match(antigravity[0].text, /^---\ntrigger: always_on\n/);
  assert.match(antigravity[1].text, /^---\nname: "delegator-swarm-ada"/);
  for (const file of antigravity) assert.match(file.text, /delegator_rea[\s\S]*delegator check --staged --agent=ada/);

  const cursor = plan("cursor");
  assert.equal(cursor[0].path, ".cursor/rules/delegator-swarm-ada.mdc");
  assert.match(cursor[0].text, /alwaysApply: true/);
  assert.match(cursor[0].text, /assignedFolders[\s\S]*engine\/\*\*/);

  const workbuddy = plan("workbuddy");
  assert.equal(workbuddy[0].path, ".codebuddy/rules/delegator-swarm-ada.md");
  assert.match(workbuddy[0].text, /alwaysApply: true/);

  const opencode = plan("opencode");
  assert.equal(opencode[0].path, "opencode.json");
  assert.equal(opencode[0].kind, "opencode");
  assert.deepEqual(Object.keys(opencode[0].entries), ["delegator-ada-implementer", "delegator-ada-verifier"]);
  assert.equal(opencode[0].entries["delegator-ada-implementer"].mode, "subagent");
  assert.match(opencode[0].entries["delegator-ada-implementer"].prompt, /delegator_rea[\s\S]*delegator check --staged --agent=ada/);

  for (const ide of ["codex", "zcode", "dsh"]) {
    const files = plan(ide);
    assert.deepEqual(files.filter((f) => f.kind === "text").map((f) => f.path), [".delegator/swarms/ada/implementer.md", ".delegator/swarms/ada/verifier.md"]);
    const ref = files.at(-1);
    assert.equal(ref.kind, "markers");
    assert.equal(ref.path, ide === "dsh" ? "AGENTS.local.md" : "AGENTS.md");
    assert.match(ref.text, /^<!-- >>> thedelegator swarm: ada -->/);
    assert.match(ref.text, /\.delegator\/swarms\/ada\/implementer\.md/);
    assert.match(ref.text, /delegator_rea[\s\S]*delegator check --staged --agent=ada/);
  }
});

test("installSwarmFiles writes and removes every IDE's swarm files, leaving git clean", (t) => {
  const p = scratch(t, { manifest: SWARM_TEAM, repo: true });
  const original = `${JSON.stringify({ $schema: "https://opencode.ai/config.json", theme: "dark", mcp: { pencil: { type: "local", command: ["pencil"], enabled: true } } }, null, 2)}\n`;
  p.write("opencode.json", original);
  const before = p.status();
  assert.match(before, /opencode\.json/);
  const manifest = p.manifest();
  const swarmsByAgent = topologiesOf(manifest);

  const installed = installSwarmFiles({ ...p.ctx, manifest, swarmsByAgent });
  assert.ok(installed.files.length > 0);
  assert.equal(p.status(), "", "every swarm artifact stays out of git through .git/info/exclude");
  assert.match(p.read(".git/info/exclude"), /\.claude\/agents\/delegator-claude-implementer\.md/);
  assert.match(p.read(".git/info/exclude"), /AGENTS\.md/);

  for (const path of [
    ".claude/agents/delegator-claude-implementer.md",
    ".claude/agents/delegator-claude-rea-inspector.md",
    ".claude/agents/delegator-claude-verifier.md",
    ".agents/rules/delegator-swarm-ag.md",
    ".agents/skills/delegator-swarm-ag/SKILL.md",
    ".cursor/rules/delegator-swarm-cursor.mdc",
    ".codebuddy/rules/delegator-swarm-wb.md",
    "AGENTS.md",
    "AGENTS.local.md",
    ".delegator/swarms/codex/implementer.md",
    ".delegator/swarms/zc/verifier.md",
    ".delegator/swarms/ds/rea-inspector.md",
  ]) assert.ok(existsSync(join(p.root, path)), path);

  const merged = p.json("opencode.json");
  assert.equal(merged.$schema, "https://opencode.ai/config.json");
  assert.equal(merged.theme, "dark");
  assert.deepEqual(merged.mcp.pencil, { type: "local", command: ["pencil"], enabled: true });
  assert.equal(merged.agent["delegator-op-implementer"].mode, "subagent");
  assert.match(merged.agent["delegator-op-implementer"].prompt, /assignedFolders[\s\S]*src\/op\/\*\*[\s\S]*Forbidden peer folders[\s\S]*src\/claude\/\*\*[\s\S]*delegator_rea[\s\S]*delegator check --staged --agent=op/);

  const claudePrompt = p.read(".claude/agents/delegator-claude-implementer.md");
  assert.match(claudePrompt, /assignedFolders[\s\S]*src\/claude\/\*\*/);
  assert.match(claudePrompt, /Forbidden peer folders[\s\S]*src\/op\/\*\*/);
  assert.match(claudePrompt, /delegator check --staged --agent=claude/);
  assert.match(p.read("AGENTS.md"), /<!-- >>> thedelegator swarm: codex -->[\s\S]*delegator-codex-implementer[\s\S]*<!-- <<< thedelegator swarm: codex -->[\s\S]*<!-- >>> thedelegator swarm: zc -->/);
  assert.match(p.read("AGENTS.local.md"), /delegator-ds-implementer/);
  assert.ok(existsSync(join(p.root, ".delegator", "swarm-files.json")));

  const again = installSwarmFiles({ ...p.ctx, manifest, swarmsByAgent });
  for (const f of again.files) assert.equal(f.state, "same", `${f.path}: ${f.state}`);
  assert.equal(p.status(), "");

  const removed = installSwarmFiles({ ...p.ctx, manifest, swarmsByAgent, remove: true });
  assert.ok(removed.removed.length > 0);
  for (const path of [
    ".claude/agents/delegator-claude-implementer.md",
    ".agents/rules/delegator-swarm-ag.md",
    ".agents/skills/delegator-swarm-ag/SKILL.md",
    ".cursor/rules/delegator-swarm-cursor.mdc",
    ".codebuddy/rules/delegator-swarm-wb.md",
    "AGENTS.md",
    "AGENTS.local.md",
    ".delegator/swarms/codex/implementer.md",
    ".delegator/swarms/ds/rea-inspector.md",
  ]) assert.ok(!existsSync(join(p.root, path)), `${path} is gone`);
  assert.equal(p.read("opencode.json"), original, "unrelated keys and agents come back byte for byte");
  assert.equal(p.status(), before, "git sees the repo as it was before install");
});
