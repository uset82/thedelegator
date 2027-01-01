import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MessageBus } from "../lib/bus.mjs";
import { Orchestrator } from "../lib/orchestrator.mjs";
import { createBridgeServer } from "../lib/server.mjs";
import { createMcpServer } from "../lib/mcp.mjs";
import { childEnv } from "./helpers.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "delegator.mjs");
const removeDir = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

test("UI avatars load from TheDelegator's templates even when repoRoot is an external project", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-assets-"));
  const orchestrator = new Orchestrator({
    manifest: { defaultBranch: "main", shared: { owner: "antigravity", paths: [] }, agents: {} },
    repoRoot: dir,
    architect: "antigravity",
    autoVerify: false,
  });
  const hub = createBridgeServer({ orchestrator, port: 0 });
  const url = await hub.listen(0);
  t.after(async () => {
    await hub.close();
    removeDir(dir);
  });

  for (const asset of ["/antigravity.png", "/claude.png", "/cursor.png", "/grok.png"]) {
    const res = await fetch(`${url}${asset}`);
    assert.equal(res.status, 200, `${asset} should return 200`);
    assert.equal(res.headers.get("content-type"), "image/png");
  }
  for (const svg of ["/codex.svg", "/deepseek.svg"]) {
    const res = await fetch(`${url}${svg}`);
    assert.equal(res.status, 200, `${svg} should return 200`);
    assert.equal(res.headers.get("content-type"), "image/svg+xml");
  }
});

test("board tracks 4-agent lifecycle, inbox cursors, structured Boss messages, and secret blocking", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-board-"));
  const messagesDir = join(dir, ".delegator", "messages");
  const cursorsDir = join(dir, ".delegator", "cursors");
  mkdirSync(cursorsDir, { recursive: true });

  const manifest = {
    project: "StrudelAI",
    defaultBranch: "main",
    integrationBranch: "codex/claude-integration",
    shared: { owner: "antigravity", paths: ["agents.manifest.json"] },
    agents: {
      antigravity: { role: "architect", title: "Boss & Integrator", owns: ["plans/**"] },
      codex: { role: "builder", title: "Browser & Studio", owns: ["src/components/**"] },
      claude: { role: "builder", title: "Bounded QA", owns: ["tools/qa/**"] },
      deepseek: { role: "builder", title: "Hosted Clients", owns: ["tools/studio-hosted/**"] },
    },
  };

  const bus = new MessageBus({ storageDir: messagesDir, persist: true });
  const orchestrator = new Orchestrator({
    manifest,
    repoRoot: dir,
    bus,
    architect: "antigravity",
    autoVerify: false,
  });
  const hub = createBridgeServer({ orchestrator, port: 0 });
  const url = await hub.listen(0);
  t.after(async () => {
    await hub.close();
    bus.close();
    removeDir(dir);
  });

  // 1. Boss assigns C8 to codex
  const assignRes = await fetch(`${url}/api/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sender: "antigravity",
      receiver: "codex",
      type: "task_assign",
      content: "C8 — Preserve deck loops in DJ project export.",
    }),
  });
  assert.equal(assignRes.status, 200);

  let board = await (await fetch(`${url}/api/board`)).json();
  assert.equal(board.architect, "antigravity");
  assert.equal(board.agents.codex.inbox.unreadCount, 1);
  assert.equal(board.agents.codex.lifecycle.status, "assigned");
  assert.equal(board.agents.codex.lifecycle.currentTask, "C8");

  // 2. Mark codex's cursor read
  const readRes = await fetch(`${url}/api/cursors/read`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent: "codex" }),
  });
  assert.equal(readRes.status, 200);

  board = await (await fetch(`${url}/api/board`)).json();
  assert.equal(board.agents.codex.inbox.unreadCount, 0);

  // 3. Codex claims C8 and submits review_request
  bus.publish({ sender: "codex", receiver: "antigravity", type: "task_claim", content: "C8: starting loop export." });
  bus.publish({
    sender: "codex",
    receiver: "antigravity",
    type: "review_request",
    content: "C8 3f12fb1 ready: 20/20 tests green.",
    metadata: { branch: "codex/browser-audio-pipeline", commit: "3f12fb1" },
  });

  board = await (await fetch(`${url}/api/board`)).json();
  assert.equal(board.agents.codex.lifecycle.status, "needs_review");
  assert.equal(board.pendingReviews.length, 1);
  assert.equal(board.pendingReviews[0].taskId, "C8");
  assert.equal(board.pendingReviews[0].commit, "3f12fb1");
  assert.equal(board.agents.antigravity.lifecycle.status, "reviews_waiting");

  // 4. Boss approves C8 via structured /api/message
  const decisionRes = await fetch(`${url}/api/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sender: "antigravity",
      receiver: "codex",
      type: "review_decision",
      commit: "3f12fb1",
      content: "C8 3f12fb1 aprobado y fusionado.",
    }),
  });
  assert.equal(decisionRes.status, 200);

  board = await (await fetch(`${url}/api/board`)).json();
  assert.equal(board.pendingReviews.length, 0);
  assert.equal(board.agents.codex.lifecycle.status, "idle");
  assert.equal(board.agents.antigravity.lifecycle.status, "lead");

  // 5. Broadcast approval mentioning another task's pending re-delivery still classifies approved agent as Approved
  bus.publish({
    sender: "claude",
    receiver: "antigravity",
    type: "review_request",
    content: "CL4 ad085ed ready.",
    metadata: { commit: "ad085ed" },
  });
  bus.publish({
    sender: "antigravity",
    receiver: "all",
    type: "review_decision",
    content: "CL4 (ad085ed) aprobada y fusionada. Quedo atento a la reentrega de D7.",
  });
  board = await (await fetch(`${url}/api/board`)).json();
  assert.equal(board.agents.claude.lifecycle.status, "idle");
  assert.match(board.agents.claude.lifecycle.statusLabel, /Approved/);

  // 6. Secret guard refuses accidental API keys / DB URLs
  const secretRes = await fetch(`${url}/api/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sender: "codex",
      receiver: "antigravity",
      content: "Here is a key sk-abcdefghijklmnopqrstuvwxyz123456",
    }),
  });
  assert.equal(secretRes.status, 422);
});

test("multi-worktree git diff, commit SHA lookup, parent manifest discovery, and MCP board tools work end-to-end", async (t) => {
  const hubDir = mkdtempSync(join(tmpdir(), "delegator-multiwt-"));
  const mainRepo = join(hubDir, "project-integ");
  const codexWt = join(hubDir, "project-codex");
  mkdirSync(mainRepo, { recursive: true });

  git(["init", "-b", "main"], mainRepo);
  git(["config", "user.email", "test@example.com"], mainRepo);
  git(["config", "user.name", "Tester"], mainRepo);
  writeFileSync(join(mainRepo, "README.md"), "# Test\n", "utf8");
  git(["add", "README.md"], mainRepo);
  git(["commit", "-m", "initial"], mainRepo);
  git(["branch", "codex/claude-integration"], mainRepo);
  git(["worktree", "add", "-b", "codex/feature", codexWt, "codex/claude-integration"], mainRepo);

  writeFileSync(join(codexWt, "feature.txt"), "loop export\n", "utf8");
  git(["add", "feature.txt"], codexWt);
  git(["commit", "-m", "Add loop export"], codexWt);
  const sha = git(["rev-parse", "--short", "HEAD"], codexWt);

  const manifest = {
    project: "MultiWT",
    defaultBranch: "main",
    integrationBranch: "codex/claude-integration",
    worktreeRoot: ".",
    shared: { owner: "antigravity", paths: ["agents.manifest.json"] },
    agents: {
      antigravity: { role: "architect", branch: "codex/claude-integration", worktree: "project-integ", owns: ["plans/**"] },
      codex: { role: "builder", branch: "codex/feature", worktree: "project-codex", owns: ["src/**"] },
    },
  };
  writeFileSync(join(hubDir, "agents.manifest.json"), JSON.stringify(manifest, null, 2), "utf8");

  const bus = new MessageBus({ storageDir: join(hubDir, ".delegator", "messages"), persist: true });
  const orchestrator = new Orchestrator({ manifest, repoRoot: hubDir, bus, architect: "antigravity", autoVerify: false });
  const hub = createBridgeServer({ orchestrator, port: 0 });
  const mcp = createMcpServer({ orchestrator, port: 0 });
  const url = await hub.listen(0);
  const mcpUrl = await mcp.listen(0);

  t.after(async () => {
    await hub.close();
    await mcp.close();
    bus.close();
    try {
      git(["worktree", "remove", "--force", codexWt], mainRepo);
    } catch {}
    removeDir(hubDir);
  });

  // Agent diff shows the unmerged commit ahead of codex/claude-integration
  const agentDiff = await (await fetch(`${url}/api/diff?agent=codex`)).json();
  assert.equal(agentDiff.mode, "agent");
  assert.match(agentDiff.status, /\+1 ahead/);
  assert.match(agentDiff.diff, /loop export/);

  // Commit SHA diff finds the commit across worktrees even when hubDir itself is not a git repo
  const commitDiff = await (await fetch(`${url}/api/diff?commit=${sha}`)).json();
  assert.equal(commitDiff.mode, "commit");
  assert.match(commitDiff.status, /Add loop export/);
  assert.match(commitDiff.diff, /\+loop export/);

  // Running `delegator board --json` from inside child worktree `codexWt` discovers parent manifest
  const cliRun = spawnSync(process.execPath, [CLI, "board", "--json"], {
    cwd: codexWt,
    env: childEnv(),
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(cliRun.status, 0, cliRun.stderr);
  const cliSnap = JSON.parse(cliRun.stdout);
  assert.equal(cliSnap.project, "MultiWT");
  assert.equal(cliSnap.agents.codex.git.aheadCount, 1);
  assert.equal(cliSnap.agents.codex.git.headSha, sha);

  // MCP delegator_board_status & overlap guard
  const mcpBoardRes = await fetch(`${mcpUrl}/mcp/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "delegator_board_status", arguments: {} }),
  });
  assert.equal(mcpBoardRes.status, 200);
  const mcpPayload = JSON.parse((await mcpBoardRes.json()).content[0].text);
  assert.equal(mcpPayload.agents.codex.git.aheadCount, 1);

  const overlapRes = await fetch(`${mcpUrl}/mcp/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "delegator_connect",
      arguments: { agentName: "intruder", lanePaths: ["src/sub/**"] },
    }),
  });
  assert.equal(overlapRes.status, 400, "overlapping lane in MCP connect must be rejected");
});

test("IM-01: integrationCheck resolves ancestor SHAs (full and short) via batch rev-list without per-SHA merge-base loops", async (t) => {
  const { integrationCheck } = await import("../lib/board.mjs");
  const repo = mkdtempSync(join(tmpdir(), "delegator-intcheck-"));
  t.after(() => removeDir(repo));
  git(["init", "-b", "main"], repo);
  git(["config", "user.email", "t@example.com"], repo);
  git(["config", "user.name", "Test"], repo);
  const shas = [];
  for (let i = 1; i <= 5; i++) {
    writeFileSync(join(repo, `f${i}.txt`), `v${i}\n`);
    git(["add", "."], repo);
    git(["commit", "-m", `c${i}`], repo);
    shas.push(git(["rev-parse", "HEAD"], repo));
  }
  // Create a side branch commit that is NOT on main
  git(["checkout", "-q", "-b", "side", shas[2]], repo);
  writeFileSync(join(repo, "side.txt"), "side\n");
  git(["add", "."], repo);
  git(["commit", "-m", "side"], repo);
  const sideSha = git(["rev-parse", "HEAD"], repo);
  git(["checkout", "-q", "main"], repo);

  const manifest = { defaultBranch: "main", agents: {} };
  const check = integrationCheck(manifest, repo);
  assert.equal(typeof check.stats, "function", "integrationCheck exposes batch rev-list stats()");
  for (const sha of shas) {
    assert.equal(check(sha), "main", `full sha ${sha.slice(0, 7)} is on main`);
    assert.equal(check(sha.slice(0, 7)), "main", `short sha ${sha.slice(0, 7)} is on main`);
  }
  assert.equal(check(sideSha), null, "side branch commit is not on main");
  assert.equal(check(sideSha.slice(0, 7)), null, "side branch short sha is not on main");
  assert.equal(check("deadbeef"), null, "unknown sha returns null");
  assert.equal(check.stats().mergeBaseCalls, 0, "ancestor checks use batch rev-list, not per-SHA merge-base");
  assert.ok(check.stats().revListCalls <= 1, "at most one rev-list call per refHead");
});
