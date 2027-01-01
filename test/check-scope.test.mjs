import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAgentScope } from "../lib/verifier.mjs";
import { inspectTeamStatus, stageAgentLane } from "../lib/status-check.mjs";
import { judgeCommit } from "../lib/commit-rules.mjs";
import { allowFiles } from "../lib/cases.mjs";

/** The disjoint manifest shape used across the TD-03 regressions. */
const m = {
  version: 1,
  defaultBranch: "main",
  supervision: { mode: "block" },
  shared: { owner: "antigravity", paths: ["package.json", "**/package.json"] },
  agents: {
    antigravity: { owns: ["bin/**", "AGENTS.md", "lib/team.mjs"], branch: "feat/antigravity" },
    workbuddy: {
      owns: ["lib/verifier.mjs", "lib/lanes.mjs", "lib/commit-rules.mjs", "lib/status-check.mjs", "test/check-scope.test.mjs"],
      branch: "feat/workbuddy",
    },
    opencode: { owns: ["lib/hooks/**", "lib/ide-settings.mjs", "test/hooks*.mjs"], branch: "feat/opencode" },
  },
  everyoneMayWrite: ["claims/${agent}.md"],
};

const git = (dir, ...args) =>
  execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd: dir,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const write = (dir, rel, text = "x\n") => {
  const full = join(dir, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, text);
};

/** Snapshot of the two things no checkAgentScope mode is allowed to change. */
function snapshot(dir) {
  const status = git(dir, "status", "--porcelain=v1");
  const index = createHash("sha256").update(readFileSync(join(dir, ".git", "index"))).digest("hex");
  return { status, index };
}

const assertUnchanged = (dir, before, label) => {
  const after = snapshot(dir);
  assert.equal(after.status, before.status, `${label}: git status changed`);
  assert.equal(after.index, before.index, `${label}: .git/index changed`);
};

function makeRepo(t, { origin = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "td03-scope-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Test Runner");
  git(dir, "config", "user.email", "test@example.com");
  write(dir, "README.md", "seed\n");
  write(dir, "agents.manifest.json", JSON.stringify(m, null, 2) + "\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "seed");
  if (origin) {
    const bare = mkdtempSync(join(tmpdir(), "td03-origin-"));
    t.after(() => rmSync(bare, { recursive: true, force: true }));
    git(bare, "init", "-q", "--bare", "-b", "main");
    git(dir, "remote", "add", "origin", bare);
    git(dir, "push", "-q", "origin", "main");
  }
  return dir;
}

const commitAs = (dir, name, email, message) => {
  git(dir, "-c", `user.name=${name}`, "-c", `user.email=${email}`, "commit", "-qm", message);
  return git(dir, "rev-parse", "HEAD");
};

/**
 * The real OC-W1 incident: 12 files in opencode's lane committed on a shared
 * branch on top of peer commits in antigravity's lane.
 */
const OC_W1_FILES = Array.from({ length: 12 }, (_, i) => `lib/hooks/oc-w1-${String(i + 1).padStart(2, "0")}.mjs`);

test("OC-W1 on a shared branch: --sha and --staged pass; full CI check flags peers unless --mine", (t) => {
  const dir = makeRepo(t);

  // Peer commits in another lane on the same branch.
  write(dir, "bin/delegator.mjs", "peer\n");
  write(dir, "lib/team.mjs", "peer\n");
  git(dir, "add", "bin/delegator.mjs", "lib/team.mjs");
  const peerSha = commitAs(dir, "Antigravity", "antigravity@example.com", "peer work");

  // OC-W1: 12 files in opencode's lane.
  for (const file of OC_W1_FILES) write(dir, file, "opencode\n");
  git(dir, "add", "--", ...OC_W1_FILES);
  const ocCommit = commitAs(dir, "OpenCode", "opencode@example.com", "OC-W1 hooks");
  assert.notEqual(ocCommit, peerSha);

  const before = snapshot(dir);
  const bySha = checkAgentScope({ agentName: "opencode", manifest: m, cwd: dir, mode: "sha", sha: ocCommit });
  assert.equal(bySha.passed, true, bySha.summary);
  assert.equal(bySha.changedFiles.length, 12);
  assert.deepEqual(bySha.violations, []);
  assertUnchanged(dir, before, "sha");

  const fullBranch = checkAgentScope({ agentName: "opencode", manifest: m, cwd: dir, mode: "branch" });
  assert.equal(fullBranch.passed, false, "unscoped CI gate must flag peer files");
  assert.ok(fullBranch.violations.some((v) => v.path === "bin/delegator.mjs"));
  assertUnchanged(dir, before, "branch");

  const mine = checkAgentScope({ agentName: "opencode", manifest: m, cwd: dir, mode: "branch", mine: true });
  assert.equal(mine.passed, true, mine.summary);
  assert.equal(mine.agentFiles.length, 12);
  assert.ok(mine.peerFiles.includes("bin/delegator.mjs"));
  assert.ok(mine.peerFiles.includes("lib/team.mjs"));
  assert.equal(mine.peerCommittedFiles.length, mine.peerFiles.length);
  assertUnchanged(dir, before, "branch --mine");

  // Stage a fresh 12-file OC-W1 batch while peer files stay dirty in the tree.
  for (const file of OC_W1_FILES) write(dir, file, "opencode v2\n");
  write(dir, "AGENTS.md", "peer dirty\n");
  git(dir, "add", "--", ...OC_W1_FILES);
  const staged = checkAgentScope({ agentName: "opencode", manifest: m, cwd: dir, mode: "staged" });
  assert.equal(staged.passed, true, staged.summary);
  assert.equal(staged.changedFiles.length, 12);
  assertUnchanged(dir, snapshot(dir), "staged");
});

test("an included peer file is rejected in staged, working-tree, sha, and scoped branch modes", (t) => {
  const dir = makeRepo(t);
  write(dir, "lib/verifier.mjs", "mine\n");
  write(dir, "AGENTS.md", "peer\n");
  git(dir, "add", "--", "lib/verifier.mjs", "AGENTS.md");
  const sha = commitAs(dir, "WorkBuddy", "workbuddy@example.com", "cross-lane mistake");

  const staged = checkAgentScope({ agentName: "workbuddy", manifest: m, cwd: dir, mode: "staged" });
  // Same commit is clean in staged (index vs HEAD) but dirty in working-tree/sha.
  assert.equal(staged.passed, true);
  assertUnchanged(dir, snapshot(dir), "staged clean");

  for (const opts of [{ mode: "sha", sha }, { mode: "branch" }, { mode: "branch", mine: true }]) {
    const r = checkAgentScope({ agentName: "workbuddy", manifest: m, cwd: dir, ...opts });
    assert.equal(r.passed, false, JSON.stringify(opts));
    assert.ok(r.violations.some((v) => v.path === "AGENTS.md" && v.agent === "antigravity"));
  }

  write(dir, "bin/delegator.mjs", "peer dirty\n");
  const wt = checkAgentScope({ agentName: "workbuddy", manifest: m, cwd: dir, mode: "working-tree" });
  assert.equal(wt.passed, false);
  assert.ok(wt.violations.some((v) => v.path === "bin/delegator.mjs"));
  assertUnchanged(dir, snapshot(dir), "violation checks");
});

test("cross-owner git mv is rejected on either side by checkAgentScope and judgeCommit", (t) => {
  const dir = makeRepo(t);
  write(dir, "AGENTS.md", "peer\n");
  write(dir, "lib/verifier.mjs", "mine\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "files to move");

  // Source and destination both belong to antigravity.
  git(dir, "mv", "AGENTS.md", "lib/team.mjs");
  let r = checkAgentScope({ agentName: "workbuddy", manifest: m, cwd: dir, mode: "staged" });
  assert.equal(r.passed, false);
  assert.ok(r.violations.some((v) => v.path === "AGENTS.md"), "old path checked");
  assert.ok(r.violations.some((v) => v.path === "lib/team.mjs"), "new path checked");
  let judged = judgeCommit({ repoRoot: dir, manifest: m, agent: "workbuddy", cwd: dir, command: 'git commit -m "move"' });
  assert.equal(judged.ok, false);
  assert.ok(judged.problems.some((p) => p.path === "AGENTS.md"));
  assert.ok(judged.problems.some((p) => p.path === "lib/team.mjs"));

  // Source outside lane, destination inside lane.
  git(dir, "reset", "-q", "--hard", "HEAD");
  git(dir, "mv", "AGENTS.md", "lib/verifier.mjs.tmp");
  r = checkAgentScope({ agentName: "workbuddy", manifest: m, cwd: dir, mode: "staged" });
  assert.equal(r.passed, false);
  assert.ok(r.violations.some((v) => v.path === "AGENTS.md"));
  judged = judgeCommit({ repoRoot: dir, manifest: m, agent: "workbuddy", cwd: dir, command: 'git commit -m "move"' });
  assert.equal(judged.ok, false);
  assert.ok(judged.problems.some((p) => p.path === "AGENTS.md"));

  // Source inside lane, destination outside lane.
  git(dir, "reset", "-q", "--hard", "HEAD");
  mkdirSync(join(dir, "bin"), { recursive: true });
  git(dir, "mv", "lib/verifier.mjs", "bin/taken.mjs");
  r = checkAgentScope({ agentName: "workbuddy", manifest: m, cwd: dir, mode: "staged" });
  assert.equal(r.passed, false);
  assert.ok(r.violations.some((v) => v.path === "bin/taken.mjs"));
  judged = judgeCommit({ repoRoot: dir, manifest: m, agent: "workbuddy", cwd: dir, command: 'git commit -m "move"' });
  assert.equal(judged.ok, false);
  assert.ok(judged.problems.some((p) => p.path === "bin/taken.mjs"));
  assertUnchanged(dir, snapshot(dir), "rename checks (after deliberate staging)");
});

test("invalid --sha=deadbeef fails clearly; deletions, spaces, and untracked files are covered", (t) => {
  const dir = makeRepo(t);
  write(dir, "lib/verifier.mjs", "initial\n");
  write(dir, "lib/commit rules.mjs", "with a space\n");
  git(dir, "add", "-A");
  const base = commitAs(dir, "WorkBuddy", "workbuddy@example.com", "base");

  const before = snapshot(dir);
  const bad = checkAgentScope({ agentName: "workbuddy", manifest: m, cwd: dir, mode: "sha", sha: "deadbeef" });
  assert.equal(bad.passed, false);
  assert.match(bad.summary, /deadbeef/);
  assert.ok(bad.error);
  assert.equal(bad.changedFiles.length, 0);
  assertUnchanged(dir, before, "invalid sha");

  // Deletion + filename with spaces + untracked file.
  git(dir, "rm", "-q", "lib/verifier.mjs");
  write(dir, "lib/commit rules.mjs", "edited with a space\n");
  write(dir, "lib/status check.mjs", "untracked with a space\n");
  const beforeWT = snapshot(dir);
  const wt = checkAgentScope({ agentName: "workbuddy", manifest: m, cwd: dir, mode: "working-tree" });
  assert.equal(wt.passed, true, "unclaimed space names are reported, not violations");
  assert.deepEqual(wt.unclaimed.sort(), ["lib/commit rules.mjs", "lib/status check.mjs"]);
  assert.ok(wt.changedFiles.includes("lib/verifier.mjs"), "deletion seen");
  assert.ok(wt.changedFiles.includes("lib/commit rules.mjs"), "space name seen");
  assert.ok(wt.changedFiles.includes("lib/status check.mjs"), "untracked seen");
  assertUnchanged(dir, beforeWT, "working-tree");

  // With a lane glob covering the space names, deletion + spaces + untracked pass.
  const spaced = { ...m, agents: { ...m.agents, workbuddy: { ...m.agents.workbuddy, owns: ["lib/*.mjs"] } } };
  const ok = checkAgentScope({ agentName: "workbuddy", manifest: spaced, cwd: dir, mode: "working-tree" });
  assert.equal(ok.passed, true, ok.summary);
  assert.deepEqual(ok.changedFiles.sort(), ["lib/commit rules.mjs", "lib/status check.mjs", "lib/verifier.mjs"]);
  assertUnchanged(dir, beforeWT, "working-tree with lanes");

  // sha mode on a commit with a space in the filename.
  git(dir, "add", "-A");
  const withSpace = commitAs(dir, "WorkBuddy", "workbuddy@example.com", "space name");
  assert.notEqual(withSpace, base);
  const bySha = checkAgentScope({ agentName: "workbuddy", manifest: spaced, cwd: dir, sha: withSpace });
  assert.equal(bySha.mode, "sha");
  assert.equal(bySha.passed, true, bySha.summary);
  assert.ok(bySha.changedFiles.includes("lib/commit rules.mjs"));
  assertUnchanged(dir, snapshot(dir), "sha with spaces");
});

test("a local repo with no origin remote works in every checkAgentScope mode without mutating git state", (t) => {
  const dir = makeRepo(t, { origin: false });
  assert.equal(git(dir, "remote"), "");
  write(dir, "lib/verifier.mjs", "local work\n");
  git(dir, "add", "lib/verifier.mjs");
  const sha = commitAs(dir, "WorkBuddy", "workbuddy@example.com", "local commit");
  write(dir, "lib/lanes.mjs", "untracked\n");

  for (const opts of [{ mode: "staged" }, { mode: "working-tree" }, { mode: "sha", sha }, { mode: "branch" }, { mode: "branch", mine: true }]) {
    const before = snapshot(dir);
    const r = checkAgentScope({ agentName: "workbuddy", manifest: m, cwd: dir, ...opts });
    assert.equal(r.passed, true, `${JSON.stringify(opts)}: ${r.summary}`);
    assertUnchanged(dir, before, JSON.stringify(opts));
  }

  // Local-only status never claims the actively committing agent never started.
  const status = inspectTeamStatus({ root: dir, manifest: m, assignments: [] });
  assert.equal(status.hasOriginRemote, false);
  assert.equal(status.agents.workbuddy.state, "local");
  assert.equal(status.agents.workbuddy.neverStarted, false);
  assert.ok(status.local.some((s) => s.includes("workbuddy")));
  assert.ok(!status.stuck.some((s) => s.includes("workbuddy") && s.includes("Never started")));
});

test("stageAgentLane stages only workbuddy files when peer dirty files share the checkout", (t) => {
  const dir = makeRepo(t);
  write(dir, "lib/verifier.mjs", "mine\n");
  write(dir, "lib/status-check.mjs", "mine too\n");
  write(dir, "AGENTS.md", "peer\n");
  write(dir, "bin/delegator.mjs", "peer\n");
  write(dir, "claims/workbuddy.md", "my claim\n");
  write(dir, "claims/opencode.md", "peer claim\n");
  write(dir, "README.md", "unclaimed\n");

  const dry = stageAgentLane({ cwd: dir, agentName: "workbuddy", manifest: m, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.ok, true);
  assert.deepEqual(dry.staged.sort(), ["claims/workbuddy.md", "lib/status-check.mjs", "lib/verifier.mjs"]);
  assert.equal(git(dir, "diff", "--cached", "--name-only"), "", "dryRun must not touch the index");

  const real = stageAgentLane({ cwd: dir, agentName: "workbuddy", manifest: m });
  assert.equal(real.ok, true, real.summary);
  assert.deepEqual(real.staged.sort(), ["claims/workbuddy.md", "lib/status-check.mjs", "lib/verifier.mjs"]);
  const staged = git(dir, "diff", "--cached", "--name-only").split("\n").filter(Boolean).sort();
  assert.deepEqual(staged, ["claims/workbuddy.md", "lib/status-check.mjs", "lib/verifier.mjs"]);
  assert.ok(real.skipped.some((s) => s.path === "AGENTS.md" && s.owner === "antigravity"));
  assert.ok(real.skipped.some((s) => s.path === "claims/opencode.md" && s.owner === "opencode"));
  assert.ok(real.unclaimed.includes("README.md"));
});

test("an active idle-lane lease lets an available IDE stage, commit and pass --staged / --sha", (t) => {
  const dir = makeRepo(t);
  write(dir, "lib/verifier.mjs", "mine\n");
  write(dir, "AGENTS.md", "leased peer file\n");
  write(dir, "bin/delegator.mjs", "still a peer file\n");

  // Without a lease, the peer file is refused everywhere.
  git(dir, "add", "lib/verifier.mjs", "AGENTS.md");
  const before = checkAgentScope({ agentName: "workbuddy", manifest: m, cwd: dir, mode: "staged" });
  assert.equal(before.passed, false);
  assert.ok(before.violations.some((v) => v.path === "AGENTS.md"));
  git(dir, "reset", "-q");
  const refused = stageAgentLane({ cwd: dir, agentName: "workbuddy", manifest: m, dryRun: true });
  assert.deepEqual(refused.staged, ["lib/verifier.mjs"]);
  assert.ok(refused.skipped.some((s) => s.path === "AGENTS.md" && s.owner === "antigravity"));
  let judged = judgeCommit({ repoRoot: dir, manifest: m, agent: "workbuddy", cwd: dir, command: 'git add -A && git commit -m "work"' });
  assert.equal(judged.ok, false);

  // Lease the idle teammate's file for 60 minutes (same store as delegator allow).
  const lease = allowFiles({ repoRoot: dir }, { agent: "workbuddy", files: ["AGENTS.md"], by: "grok", reason: "SL-04 idle lane lease" });
  assert.equal(lease.agent, "workbuddy");

  const stagedDry = stageAgentLane({ cwd: dir, agentName: "workbuddy", manifest: m, dryRun: true });
  assert.equal(stagedDry.ok, true);
  assert.deepEqual(stagedDry.staged.sort(), ["AGENTS.md", "lib/verifier.mjs"]);
  assert.deepEqual(stagedDry.leased, ["AGENTS.md"]);
  assert.equal(git(dir, "diff", "--cached", "--name-only"), "", "dryRun must not touch the index");

  const stagedReal = stageAgentLane({ cwd: dir, agentName: "workbuddy", manifest: m });
  assert.equal(stagedReal.ok, true, stagedReal.summary);
  assert.deepEqual(git(dir, "diff", "--cached", "--name-only").split("\n").filter(Boolean).sort(), ["AGENTS.md", "lib/verifier.mjs"]);

  const scoped = checkAgentScope({ agentName: "workbuddy", manifest: m, cwd: dir, mode: "staged" });
  assert.equal(scoped.passed, true, scoped.summary);
  assert.deepEqual(scoped.violations, []);
  assert.deepEqual(scoped.leasedFiles, ["AGENTS.md"]);
  assertUnchanged(dir, snapshot(dir), "leased staged check");

  judged = judgeCommit({ repoRoot: dir, manifest: m, agent: "workbuddy", cwd: dir, command: 'git commit -m "leased work"' });
  assert.equal(judged.ok, true, JSON.stringify(judged.problems));

  const sha = commitAs(dir, "WorkBuddy", "workbuddy@example.com", "leased work");
  const bySha = checkAgentScope({ agentName: "workbuddy", manifest: m, cwd: dir, mode: "sha", sha });
  assert.equal(bySha.passed, true, bySha.summary);
  assert.deepEqual(bySha.violations, []);
  assert.deepEqual(bySha.leasedFiles, ["AGENTS.md"]);
  assertUnchanged(dir, snapshot(dir), "leased sha check");

  // An expired lease grants nothing.
  allowFiles({ repoRoot: dir }, { agent: "workbuddy", files: ["bin/delegator.mjs"], minutes: -1, by: "grok" });
  write(dir, "bin/delegator.mjs", "unleased peer edit\n");
  git(dir, "add", "bin/delegator.mjs");
  const expired = checkAgentScope({ agentName: "workbuddy", manifest: m, cwd: dir, mode: "staged" });
  assert.equal(expired.passed, false);
  assert.ok(expired.violations.some((v) => v.path === "bin/delegator.mjs"));
});

test("inspectTeamStatus attributes shared-branch commits by lane and folds in active assignments", (t) => {
  const dir = makeRepo(t, { origin: false });
  write(dir, "bin/delegator.mjs", "peer\n");
  git(dir, "add", "bin/delegator.mjs");
  commitAs(dir, "Antigravity", "antigravity@example.com", "peer commit");
  write(dir, "lib/verifier.mjs", "mine\n");
  git(dir, "add", "lib/verifier.mjs");
  commitAs(dir, "WorkBuddy", "workbuddy@example.com", "my commit");
  // Local branch for workbuddy on the same commit as main.
  git(dir, "branch", "feat/workbuddy");

  const status = inspectTeamStatus({
    root: dir,
    manifest: m,
    assignments: [{ agent: "antigravity", taskId: "TD-08", state: "working", superseded: false }],
  });
  assert.equal(status.agents.workbuddy.state, "local");
  assert.deepEqual(status.agents.workbuddy.agentFiles, ["lib/verifier.mjs"]);
  assert.deepEqual(status.agents.workbuddy.peerFiles, ["bin/delegator.mjs"]);
  assert.deepEqual(status.agents.workbuddy.strays, []);
  assert.equal(status.agents.antigravity.activeTasks.length, 1);
  assert.ok(!status.stuck.some((s) => /^(workbuddy|antigravity) —/.test(s) && s.includes("Never started")));
});
