import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { grantConsent, readConsent } from "../lib/consent.mjs";
import { assertDisjoint } from "../lib/lanes.mjs";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { answerProposal } from "../lib/takeover.mjs";
import { childEnv } from "./helpers.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "delegator.mjs");
const removeDir = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeFiveIdeWorkspace() {
  const base = mkdtempSync(join(tmpdir(), "delegator-5ide-recovery-"));
  const mainRepo = join(base, "OMAI_Engine");
  mkdirSync(mainRepo, { recursive: true });

  git(["init", "-q", "-b", "main"], mainRepo);
  git(["config", "user.email", "test@omai.local"], mainRepo);
  git(["config", "user.name", "OmAI Test"], mainRepo);

  const manifest = {
    version: 1,
    project: "omai-engine",
    defaultBranch: "main",
    worktreeRoot: "..",
    leadership: {
      mode: "collaborative",
      owner: "Sam Example",
    },
    shared: {
      owner: "antigravity",
      paths: ["AGENTS.md", "CLAUDE.md", "PROJECT.md", "agents.manifest.json"],
    },
    agents: {
      antigravity: {
        role: "coleader",
        branch: "dev/antigravity",
        worktree: "wt-antigravity",
        owns: ["lanes/antigravity/**", "studio/**"],
        title: "Antigravity Co-Leader",
      },
      codex: {
        role: "coleader",
        branch: "dev/codex",
        worktree: "wt-codex",
        owns: ["lanes/codex/**", "internal/compute/**"],
        title: "Codex Co-Leader",
      },
      claude: {
        role: "coleader",
        branch: "dev/claude",
        worktree: "wt-claude",
        owns: ["lanes/claude/**", "internal/train/**"],
        title: "Claude Code Co-Leader",
      },
      workbuddy: {
        role: "coleader",
        branch: "dev/workbuddy",
        worktree: "wt-workbuddy",
        owns: ["lanes/workbuddy/**", "scripts/**"],
        title: "WorkBuddy Co-Leader",
      },
      deepseek: {
        role: "coleader",
        branch: "dev/deepseek",
        worktree: "wt-deepseek",
        owns: ["lanes/deepseek/**", "docs/validation/**"],
        title: "DeepSeek Co-Leader",
      },
    },
    everyoneMayWrite: ["claims/${agent}.md"],
  };

  writeFileSync(join(mainRepo, "agents.manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  writeFileSync(join(mainRepo, ".gitignore"), "/.delegator/\n", "utf8");
  git(["add", "agents.manifest.json", ".gitignore"], mainRepo);
  git(["commit", "-qm", "chore: init 5-ide manifest"], mainRepo);

  const worktrees = {};
  for (const [name, cfg] of Object.entries(manifest.agents)) {
    const wtDir = join(base, cfg.worktree);
    git(["worktree", "add", "-q", "-b", cfg.branch, wtDir, "main"], mainRepo);
    worktrees[name] = wtDir;
  }

  const storageDir = join(mainRepo, ".delegator", "messages");
  const mcp = createMcpStdioHandler({ repoRoot: mainRepo, manifest, storageDir });

  function cleanup() {
    for (const wtDir of Object.values(worktrees)) {
      try {
        git(["worktree", "remove", "--force", wtDir], mainRepo);
      } catch {}
    }
    removeDir(base);
  }

  /** The tools as one of them has them: what it gives up counts, because it is certain who that was. */
  const as = (agent) => createMcpStdioHandler({ repoRoot: mainRepo, manifest, storageDir, agent }).callTool;
  return { base, mainRepo, worktrees, storageDir, manifest, mcp, call: (n, a) => mcp.callTool(n, a), as, cleanup };
}

test("5 equal co-leaders: any peer can delegate and close peer reviews, while self-approval is forbidden", async () => {
  const ws = makeFiveIdeWorkspace();
  try {
    const who = await ws.call("delegator_whoami", { agent: "workbuddy" });
    assert.equal(who.isEqualCoLeader, true);
    assert.deepEqual(who.team, ["antigravity", "codex", "claude", "workbuddy", "deepseek"]);

    // WorkBuddy assigns M1 to DeepSeek; Claude reviews and accepts DeepSeek's delivery
    await ws.call("delegator_assign", {
      sender: "workbuddy",
      receiver: "deepseek",
      taskId: "M1",
      content: "Derive causal self-attention finite-difference tolerances",
    });

    mkdirSync(join(ws.worktrees.deepseek, "docs", "validation"), { recursive: true });
    writeFileSync(join(ws.worktrees.deepseek, "docs", "validation", "attn.md"), "# Causal mask proof\n", "utf8");
    git(["add", "docs/validation/attn.md"], ws.worktrees.deepseek);
    git(["commit", "-qm", "docs(validation): causal mask proof"], ws.worktrees.deepseek);
    const sha = git(["rev-parse", "HEAD"], ws.worktrees.deepseek);

    await ws.call("delegator_receipt", { agent: "deepseek", taskId: "M1", state: "started", key: "ds-1" });
    const del = await ws.call("delegator_deliver", {
      agent: "deepseek",
      taskId: "M1",
      sha,
      branch: "dev/deepseek",
      testCommand: "node --test",
      testResult: "passed",
      untested: "CUDA FP16",
      content: "Causal mask analytical test vectors verified",
    });

    // Self-review is strictly rejected even for an equal co-leader
    await assert.rejects(
      () => ws.call("delegator_decide", { sender: "deepseek", taskId: "M1", agent: "deepseek", verdict: "accepted" }),
      /own delivery/,
    );

    // Any other co-leader (e.g. Claude, even though WorkBuddy assigned it and Antigravity is shared.owner) can review & accept
    const dec = await ws.call("delegator_decide", {
      sender: "claude",
      taskId: "M1",
      agent: "deepseek",
      verdict: "accepted",
      content: "Verified finite-difference step bounds",
    });
    assert.equal(dec.deliveryId, del.deliveryId);
    assert.equal(dec.verdict, "accepted");
  } finally {
    ws.cleanup();
  }
});

test("fault-tolerant failover: blocks unsafe takeover of active/dirty agent, allows checkpoint yield + atomic lane transfer + inspectedSha gate", async () => {
  const ws = makeFiveIdeWorkspace();
  try {
    // 1. Assign T1 to Claude owning internal/train/**
    await ws.call("delegator_assign", {
      sender: "antigravity",
      receiver: "claude",
      taskId: "T1",
      content: "Implement bounded causal cross-entropy training step",
    });
    await ws.call("delegator_receipt", { agent: "claude", taskId: "T1", state: "started", key: "cl-1" });
    await ws.call("delegator_heartbeat", { agent: "claude", state: "editing", taskId: "T1", summary: "Editing trainer" });

    // Create an uncommitted dirty file in Claude's worktree
    mkdirSync(join(ws.worktrees.claude, "internal", "train"), { recursive: true });
    writeFileSync(join(ws.worktrees.claude, "internal", "train", "loop.go"), "package train\n// partial\n", "utf8");

    // 2. Premature takeover by Codex MUST NOT happen (fresh heartbeat + dirty worktree + active working state): the user is asked
    const early = await ws.call("delegator_reassign", {
      taskId: "T1",
      fromAgent: "claude",
      toAgent: "codex",
      by: "codex",
      lanes: ["internal/train/**"],
      reason: "token_limit",
    });
    assert.equal(early.reassigned, false);
    assert.equal(early.why.length, 3);
    const { reconciliation } = await ws.call("delegator_recover_inspect", { taskId: "T1" });
    assert.match(reconciliation.error, /Takeover refused/);
    assert.deepEqual(JSON.parse(readFileSync(join(ws.mainRepo, "agents.manifest.json"), "utf8")), ws.manifest);

    // 3. Claude commits clean partial progress and records a voluntary yield checkpoint before token exhaustion
    git(["add", "internal/train/loop.go"], ws.worktrees.claude);
    git(["commit", "-qm", "wip(train): scaffold step state"], ws.worktrees.claude);
    const claudeSha = git(["rev-parse", "HEAD"], ws.worktrees.claude);

    const ckpt = await ws.as("claude")("delegator_checkpoint", {
      agent: "claude",
      taskId: "T1",
      sha: claudeSha,
      branch: "dev/claude",
      acceptanceCriteria: ["Finite loss check", "Cancellation support"],
      summary: "Scaffolded StepState and loss accumulator",
      remainingWork: ["Wire gradient clipping", "Add unit tests"],
      testCommand: "go test ./internal/train/...",
      testResult: "not_run",
      untested: "Gradient clipping edge case",
      decisions: ["ADR-003 replaceable compute.Backend"],
      blockers: ["Token limit reached at 95%"],
      unavailableReason: "token_limit",
      yielded: true,
    });
    assert.equal(ckpt.yielded, true);

    // 4. Inspect recovery state before takeover
    const inspect = await ws.call("delegator_recover_inspect", { taskId: "T1" });
    assert.equal(inspect.reconciliation.ok, true);
    assert.equal(inspect.reconciliation.mode, "voluntary_yield");
    assert.equal(inspect.lastVerifiedSha, claudeSha);

    // 5. Codex executes atomic task + write-lane transfer
    const transfer = await ws.call("delegator_reassign", {
      taskId: "T1",
      fromAgent: "claude",
      toAgent: "codex",
      by: "codex",
      lanes: ["internal/train/**"],
      reason: "token_limit",
    });
    assert.equal(transfer.reassigned, true);
    assert.equal(transfer.revision, 2);
    assert.deepEqual(transfer.movedLanes, ["internal/train/**"]);

    // Verify manifest on disk is disjoint and lane moved atomically (never dual-owned)
    const updatedManifest = JSON.parse(readFileSync(join(ws.mainRepo, "agents.manifest.json"), "utf8"));
    assert.deepEqual(assertDisjoint(updatedManifest), []);
    assert.equal(updatedManifest.agents.claude.owns.includes("internal/train/**"), false);
    assert.equal(updatedManifest.agents.codex.owns.includes("internal/train/**"), true);

    // Verify Claude's old assignment is marked 'transferred' and cannot be resumed by Claude
    const attn = await ws.call("delegator_assignments", {});
    const oldClaude = attn.assignments.find((a) => a.assignmentId === transfer.previousAssignmentId);
    assert.equal(oldClaude.state, "transferred");
    await assert.rejects(
      () => ws.call("delegator_receipt", { agent: "claude", assignmentId: transfer.previousAssignmentId, state: "started" }),
      /transferred away/,
    );

    // 6. Replacement agent (Codex) MUST prove it inspected Claude's last verified SHA before starting
    await assert.rejects(
      () => ws.call("delegator_receipt", { agent: "codex", taskId: "T1", state: "started" }),
      /Recovery verification required/,
    );
    await assert.rejects(
      () => ws.call("delegator_receipt", { agent: "codex", taskId: "T1", state: "started", inspectedSha: "deadbeef" }),
      /Recovery verification required/,
    );
    const started = await ws.call("delegator_receipt", {
      agent: "codex",
      taskId: "T1",
      state: "started",
      inspectedSha: claudeSha.slice(0, 7),
      key: "cx-recover-1",
    });
    assert.equal(started.recorded, true);

    // Codex can now legally pass lane checks on internal/train/**
    const laneCheck = await ws.call("delegator_check_lane", {
      agent: "codex",
      changedFiles: ["internal/train/loop.go"],
    });
    assert.equal(laneCheck.passed, true);
  } finally {
    ws.cleanup();
  }
});

test("crash takeover with the user's approval pauses incumbent auto-start consent and rotates shared.owner stewardship safely", async () => {
  const ws = makeFiveIdeWorkspace();
  try {
    grantConsent({
      repoRoot: ws.mainRepo,
      storageDir: ws.storageDir,
      agent: "codex",
      connector: "codex-app-server",
      threadId: "thread-codex-01",
    });

    await ws.call("delegator_assign", {
      sender: "antigravity",
      receiver: "codex",
      taskId: "C1",
      content: "Probe Windows CPU device limits",
    });
    await ws.call("delegator_heartbeat", { agent: "codex", state: "thinking", taskId: "C1" });

    // An IDE can't say that the user approved it
    await assert.rejects(
      () =>
        ws.call("delegator_reassign", {
          taskId: "C1",
          fromAgent: "codex",
          toAgent: "workbuddy",
          by: "workbuddy",
          approvedByOwner: true,
          reason: "ide_crash",
        }),
      /Only the user can approve a takeover/,
    );

    // The user approves crash takeover -> pauses codex auto-start consent so a recovering connector cannot double-run
    const where = { repoRoot: ws.mainRepo, storageDir: ws.storageDir };
    const { asked } = await ws.call("delegator_reassign", {
      taskId: "C1",
      fromAgent: "codex",
      toAgent: "workbuddy",
      by: "workbuddy",
      lanes: ["internal/compute/**"],
      reason: "ide_crash",
    });
    assert.equal(readConsent(where).agents.codex.pausedAt ?? null, null, "a question alone pauses nothing");
    const { accepted, manifest } = answerProposal({ ...where, id: asked, accept: true, yours: true });
    assert.equal(accepted, true);
    assert.ok(manifest.agents.workbuddy.owns.includes("internal/compute/**"));
    assert.ok(readConsent(where).agents.codex.pausedAt, "incumbent auto-start must be paused on crash takeover");

    // Rotate shared-file stewardship from antigravity to claude
    const leadRes = await ws.as("antigravity")("delegator_transfer_lead", {
      fromAgent: "antigravity",
      toAgent: "claude",
      by: "antigravity",
      reason: "session_terminated",
    });
    assert.equal(leadRes.transferred, true);
    assert.equal(leadRes.newOwner, "claude");
    const updatedManifest = JSON.parse(readFileSync(join(ws.mainRepo, "agents.manifest.json"), "utf8"));
    assert.equal(updatedManifest.shared.owner, "claude");
  } finally {
    ws.cleanup();
  }
});

test("linked Git worktrees share one canonical .delegator/ state directory and run per-worktree lane checks via --git-common-dir", () => {
  const ws = makeFiveIdeWorkspace();
  try {
    // 1. Run `delegator assign` from inside wt-claude (linked worktree)
    const assignRun = spawnSync(
      process.execPath,
      [CLI, "assign", "--from=claude", "--to=workbuddy", "--task=W1", "--text=Prepare preflight PowerShell check"],
      { cwd: ws.worktrees.claude, env: childEnv(), encoding: "utf8", timeout: 8000 },
    );
    assert.equal(assignRun.status, 0, assignRun.stderr);

    // 2. Read inbox from inside wt-workbuddy (another linked worktree) — sees message via primary repo's .delegator/
    const inboxRun = spawnSync(process.execPath, [CLI, "inbox", "--for=workbuddy"], {
      cwd: ws.worktrees.workbuddy,
      env: childEnv(),
      encoding: "utf8",
      timeout: 8000,
    });
    assert.equal(inboxRun.status, 0, inboxRun.stderr);
    assert.match(inboxRun.stdout, /Prepare preflight PowerShell check/);

    // 3. Commit a file inside workbuddy's lane in wt-workbuddy and run `delegator check` from wt-workbuddy
    mkdirSync(join(ws.worktrees.workbuddy, "scripts"), { recursive: true });
    writeFileSync(join(ws.worktrees.workbuddy, "scripts", "preflight.ps1"), "Write-Output 'ok'\n", "utf8");
    git(["add", "scripts/preflight.ps1"], ws.worktrees.workbuddy);
    git(["commit", "-qm", "feat(scripts): add preflight"], ws.worktrees.workbuddy);

    const checkOk = spawnSync(process.execPath, [CLI, "check"], {
      cwd: ws.worktrees.workbuddy,
      env: childEnv(),
      encoding: "utf8",
      timeout: 8000,
    });
    assert.equal(checkOk.status, 0, checkOk.stderr);
    assert.match(checkOk.stdout, /inside workbuddy's lane/);

    // 4. Collaborative `delegator prompts` generates prompts for ALL 5 co-leaders (including shared.owner)
    const promptsRun = spawnSync(process.execPath, [CLI, "prompts"], {
      cwd: ws.worktrees.antigravity,
      env: childEnv(),
      encoding: "utf8",
      timeout: 8000,
    });
    assert.equal(promptsRun.status, 0, promptsRun.stderr);
    for (const agent of ["ANTIGRAVITY", "CODEX", "CLAUDE", "WORKBUDDY", "DEEPSEEK"]) {
      assert.match(promptsRun.stdout, new RegExp(agent));
    }
  } finally {
    ws.cleanup();
  }
});
