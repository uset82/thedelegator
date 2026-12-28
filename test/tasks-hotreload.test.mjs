import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageBus } from "../lib/bus.mjs";
import { Orchestrator } from "../lib/orchestrator.mjs";
import { createBridgeServer } from "../lib/server.mjs";
import { buildTaskLedger, upsertTask } from "../lib/tasks.mjs";

const removeDir = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

test("hub hot-reloads agents.manifest.json over SSE without restart and rejects overlapping edits", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-hotreload-"));
  const initialManifest = {
    project: "HotReloadDemo",
    defaultBranch: "main",
    integrationBranch: "codex/integration",
    shared: { owner: "antigravity", paths: ["agents.manifest.json"] },
    agents: {
      antigravity: { role: "architect", title: "Initial Lead", owns: ["plans/**"] },
      codex: { role: "builder", title: "Studio", owns: ["src/**"] },
    },
  };
  writeFileSync(join(dir, "agents.manifest.json"), JSON.stringify(initialManifest, null, 2), "utf8");

  const bus = new MessageBus({ storageDir: join(dir, ".delegator", "messages"), persist: true, watch: false });
  const orchestrator = new Orchestrator({
    manifest: structuredClone(initialManifest),
    repoRoot: dir,
    bus,
    architect: "antigravity",
    autoVerify: false,
  });
  const hub = createBridgeServer({ orchestrator, port: 0 });
  const url = await hub.listen(0);

  const sseAbort = new AbortController();
  t.after(async () => {
    sseAbort.abort();
    await hub.close();
    bus.close();
    removeDir(dir);
  });

  // Subscribe to SSE stream and collect events
  const sseRes = await fetch(`${url}/api/events`, { signal: sseAbort.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  const events = [];

  const pump = (async () => {
    let buf = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
          if (dataLine) events.push(JSON.parse(dataLine.slice(6)));
        }
      }
    } catch {}
  })();

  // Edit agents.manifest.json on disk: hand leadership to claude and add deepseek
  const updatedManifest = {
    project: "HotReloadDemo",
    defaultBranch: "main",
    integrationBranch: "codex/integration",
    shared: { owner: "claude", paths: ["agents.manifest.json"] },
    agents: {
      claude: { role: "architect", title: "New Lead", owns: ["plans/**"] },
      antigravity: { role: "reviewer", title: "Second Leader", owns: ["tools/hosted/**"] },
      codex: { role: "builder", title: "Studio", owns: ["src/**"] },
      deepseek: { role: "builder", title: "Clients", owns: ["tools/clients/**"] },
    },
  };
  await new Promise((r) => setTimeout(r, 80));
  writeFileSync(join(dir, "agents.manifest.json"), JSON.stringify(updatedManifest, null, 2), "utf8");

  // Wait up to 3s for SSE manifest_updated event
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !events.some((e) => e.type === "manifest_updated")) {
    await new Promise((r) => setTimeout(r, 40));
  }

  const reloadEv = events.find((e) => e.type === "manifest_updated");
  assert.ok(reloadEv, `Expected manifest_updated SSE event, received: ${JSON.stringify(events)}`);
  // TD-01: unapproved disk edits to agents.manifest.json hot-reload roster/lanes but never silently replace the delegator.
  assert.equal(reloadEv.architect, "antigravity");

  const statusBeforeAccept = await (await fetch(`${url}/api/status`)).json();
  assert.equal(statusBeforeAccept.architect, "antigravity");
  assert.deepEqual(statusBeforeAccept.agents.sort(), ["antigravity", "claude", "codex", "deepseek"]);

  // Once the user accepts the edited team file from the page, leadership updates immediately.
  const acceptRes = await fetch(`${url}/api/team`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: url, "Sec-Fetch-Site": "same-origin" },
    body: JSON.stringify({ file: "accept" }),
  });
  assert.equal(acceptRes.status, 200);

  const status = await (await fetch(`${url}/api/status`)).json();
  assert.equal(status.architect, "claude");
  assert.deepEqual(status.agents.sort(), ["antigravity", "claude", "codex", "deepseek"]);

  // Writing an invalid manifest with overlapping lanes must be ignored (live manifest stays intact)
  const badManifest = {
    ...updatedManifest,
    agents: {
      ...updatedManifest.agents,
      intruder: { role: "builder", owns: ["src/overlap/**"] },
    },
  };
  writeFileSync(join(dir, "agents.manifest.json"), JSON.stringify(badManifest, null, 2), "utf8");
  await new Promise((r) => setTimeout(r, 250));

  const statusAfterBad = await (await fetch(`${url}/api/status`)).json();
  assert.equal(statusAfterBad.agents.includes("intruder"), false, "Overlapping manifest edit must not overwrite valid state");

  sseAbort.abort();
  await pump;
});

test("structured task ledger tracks Kanban lifecycle, first-pass approval rate, rework count, and cycle time", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-tasks-"));
  const bus = new MessageBus({ storageDir: join(dir, ".delegator", "messages"), persist: true, watch: false });
  const manifest = {
    defaultBranch: "main",
    shared: { owner: "claude", paths: [] },
    agents: {
      claude: { role: "architect", owns: ["plans/**"] },
      codex: { role: "builder", owns: ["src/**"] },
    },
  };
  const orchestrator = new Orchestrator({ manifest, repoRoot: dir, bus, architect: "claude", autoVerify: false });
  const hub = createBridgeServer({ orchestrator, port: 0 });
  const url = await hub.listen(0);

  t.after(async () => {
    await hub.close();
    bus.close();
    removeDir(dir);
  });

  // Task 1: clean first-pass approval via POST /api/tasks
  const t1Steps = [
    { id: "C1", title: "Clean feature", owner: "codex", status: "assigned" },
    { id: "C1", status: "working" },
    { id: "C1", status: "needs_review", commit: "1111111" },
    { id: "C1", status: "merged", commit: "1111111" },
  ];
  for (const patch of t1Steps) {
    const res = await fetch(`${url}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
    assert.equal(res.status, 200);
  }

  // Task 2: requires one rework round before merging
  upsertTask({ repoRoot: dir, patch: { id: "C2", title: "Needs rework", owner: "codex", status: "assigned" } });
  upsertTask({ repoRoot: dir, patch: { id: "C2", status: "working" } });
  upsertTask({ repoRoot: dir, patch: { id: "C2", status: "needs_review", commit: "2222222" } });
  upsertTask({ repoRoot: dir, patch: { id: "C2", status: "rework" } });
  upsertTask({ repoRoot: dir, patch: { id: "C2", status: "needs_review", commit: "3333333" } });
  upsertTask({ repoRoot: dir, patch: { id: "C2", status: "merged", commit: "3333333" } });

  const ledger = await (await fetch(`${url}/api/tasks`)).json();
  assert.equal(ledger.byStatus.merged.length, 2);
  assert.equal(ledger.tasks.C1.firstPassApproved, true);
  assert.equal(ledger.tasks.C2.firstPassApproved, false);
  assert.equal(ledger.tasks.C2.reworkCount, 1);

  const codexQuality = ledger.qualityByAgent.codex;
  assert.equal(codexQuality.mergedCount, 2);
  assert.equal(codexQuality.reworkCount, 1);
  assert.equal(codexQuality.firstPassRate, 50);
  assert.ok(typeof codexQuality.avgCycleTimeMs === "number" && codexQuality.avgCycleTimeMs >= 0);

  // Backwards-compatible message reconciliation still produces valid ledger directly
  const direct = buildTaskLedger({
    repoRoot: dir,
    messages: bus.getHistory(),
    agentNames: ["claude", "codex"],
    architectName: "claude",
  });
  assert.equal(direct.qualityByAgent.codex.firstPassRate, 50);
});

test("git merge-tree pre-merge check distinguishes clean branches from conflicting branches", async (t) => {
  const hubDir = mkdtempSync(join(tmpdir(), "delegator-mergetree-"));
  const integWt = join(hubDir, "wt-integ");
  const cleanWt = join(hubDir, "wt-clean");
  const conflictWt = join(hubDir, "wt-conflict");
  mkdirSync(integWt, { recursive: true });

  git(["init", "-b", "main"], integWt);
  git(["config", "user.email", "test@example.com"], integWt);
  git(["config", "user.name", "Tester"], integWt);
  writeFileSync(join(integWt, "shared.txt"), "line 1\n", "utf8");
  git(["add", "shared.txt"], integWt);
  git(["commit", "-m", "base"], integWt);
  git(["checkout", "-b", "codex/integration"], integWt);

  // Create two agent worktrees from codex/integration
  git(["worktree", "add", "-b", "feat/clean", cleanWt, "codex/integration"], integWt);
  git(["worktree", "add", "-b", "feat/conflict", conflictWt, "codex/integration"], integWt);

  // Advance integration branch on shared.txt
  writeFileSync(join(integWt, "shared.txt"), "integration version\n", "utf8");
  git(["add", "shared.txt"], integWt);
  git(["commit", "-m", "integration edits shared.txt"], integWt);

  // Clean agent touches a disjoint file
  writeFileSync(join(cleanWt, "codex-only.txt"), "clean addition\n", "utf8");
  git(["add", "codex-only.txt"], cleanWt);
  git(["commit", "-m", "clean change"], cleanWt);

  // Conflicting agent edits shared.txt divergently
  writeFileSync(join(conflictWt, "shared.txt"), "conflicting agent version\n", "utf8");
  git(["add", "shared.txt"], conflictWt);
  git(["commit", "-m", "conflicting change"], conflictWt);

  const manifest = {
    project: "MergeTreeTest",
    defaultBranch: "main",
    integrationBranch: "codex/integration",
    worktreeRoot: ".",
    shared: { owner: "claude", paths: ["shared.txt"] },
    agents: {
      claude: { role: "architect", branch: "codex/integration", worktree: "wt-integ", owns: ["plans/**"] },
      codex: { role: "builder", branch: "feat/clean", worktree: "wt-clean", owns: ["codex-only.txt"] },
      deepseek: { role: "builder", branch: "feat/conflict", worktree: "wt-conflict", owns: ["deepseek/**"] },
    },
  };
  writeFileSync(join(hubDir, "agents.manifest.json"), JSON.stringify(manifest, null, 2), "utf8");

  const bus = new MessageBus({ storageDir: join(hubDir, ".delegator", "messages"), persist: true, watch: false });
  const orchestrator = new Orchestrator({ manifest, repoRoot: hubDir, bus, architect: "claude", autoVerify: false });
  const hub = createBridgeServer({ orchestrator, port: 0 });
  const url = await hub.listen(0);

  t.after(async () => {
    await hub.close();
    bus.close();
    try {
      git(["worktree", "remove", "--force", cleanWt], integWt);
      git(["worktree", "remove", "--force", conflictWt], integWt);
    } catch {}
    removeDir(hubDir);
  });

  const board = await (await fetch(`${url}/api/board`)).json();
  assert.equal(board.version, 2);

  // Clean branch: mergeable = true, zero conflicts
  assert.equal(board.agents.codex.git.mergeability.checked, true);
  assert.equal(board.agents.codex.git.mergeability.mergeable, true);
  assert.deepEqual(board.agents.codex.git.mergeability.conflicts, []);

  // Conflicting branch: mergeable = false, flags shared.txt
  assert.equal(board.agents.deepseek.git.mergeability.checked, true);
  assert.equal(board.agents.deepseek.git.mergeability.mergeable, false);
  assert.ok(
    board.agents.deepseek.git.mergeability.conflicts.some((c) => c.includes("shared.txt") || c.includes("conflict")),
    `Expected shared.txt in conflicts, got: ${JSON.stringify(board.agents.deepseek.git.mergeability.conflicts)}`,
  );
});
