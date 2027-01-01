/**
 * TD-01 & TD-08 verification:
 * - Only the user's explicit choice grants delegator & integration authority.
 * - Multi-task single-commit (0bcbaf5 style) closes all reviewed tasks in one
 *   fast-forward push to the designated development branch while leaving `main`
 *   and tags untouched.
 * - Wrong project, wrong branch (`main`), unreviewed ancestors, self-review,
 *   revoked/unchosen authority, non-fast-forward drift, and interrupted pushes
 *   are safely guarded.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assignTask, cancelAssignment, decideDelivery, deliverAssignment } from "../lib/assignments.mjs";
import { reassignTask } from "../lib/recovery.mjs";
import {
  assertIntegrationAuthority,
  previewIntegration,
  pushVerifiedCandidate,
  setIntegrationTarget,
  verifyCandidateInIsolation,
} from "../lib/integration.mjs";
import { changeTeam, chosenLeadOf, loadTeam, setStandIn, suggestedLeadOf } from "../lib/team.mjs";
import { TEAM, atEnd, cli, git, makeProject, removeDir } from "./team-helpers.mjs";

function makeRepoWithBareRemote(t, { manifest = TEAM } = {}) {
  const bare = mkdtempSync(join(tmpdir(), "delegator-bare-"));
  atEnd(t, () => removeDir(bare));
  git(bare, "init", "--bare", "-q");

  const project = makeProject(t, {
    manifest,
    repo: true,
    files: {
      "pages/a.js": "export const a = 1;\n",
      "engine/b.js": "export const b = 1;\n",
      "docs/c.md": "# Docs\n",
    },
  });
  git(project.root, "remote", "add", "origin", bare);
  git(project.root, "push", "-q", "-u", "origin", "main");
  git(project.root, "tag", "v0.4.0");
  git(project.root, "push", "-q", "origin", "v0.4.0");
  const mainSha = git(project.root, "rev-parse", "main");
  return { bare, project, mainSha, ctx: { repoRoot: project.root, storageDir: project.storageDir } };
}

test("TD-01: only an explicit user choice grants delegator authority (legacy shared.owner is suggestion only)", (t) => {
  const legacy = { ...structuredClone(TEAM), shared: { owner: "ada", paths: ["package.json"] } };
  legacy.agents.ada.role = "architect";
  const { project, ctx } = makeRepoWithBareRemote(t, { manifest: legacy });

  assert.equal(chosenLeadOf(loadTeam(ctx)), null);
  assert.equal(suggestedLeadOf(loadTeam(ctx)), "ada");
  assert.throws(() => assertIntegrationAuthority(ctx, "ada"), /no delegator has been explicitly chosen/);

  // Explicit vacancy keeps nobody leading.
  changeTeam({ ...ctx, change: { lead: "" } });
  assert.equal(chosenLeadOf(loadTeam(ctx)), null);
  assert.throws(() => assertIntegrationAuthority(ctx, "ada"), /no delegator has been explicitly chosen/);

  // Explicit user appointment survives reload and stays separate from sharedOwner & silence.
  changeTeam({ ...ctx, change: { lead: "linus", sharedOwner: "ada" } });
  assert.equal(chosenLeadOf(loadTeam(ctx)), "linus");
  assert.equal(assertIntegrationAuthority(ctx, "linus").actor, "linus");
  assert.throws(() => assertIntegrationAuthority(ctx, "ada"), /only the user-chosen delegator/);

  // While silent without backup, appointment stays Linus's, and push authority pauses until back.
  setStandIn(ctx, { lead: "linus", since: "2026-12-27T00:00:00.000Z" });
  assert.equal(chosenLeadOf(loadTeam(ctx)), "linus");
  assert.throws(() => assertIntegrationAuthority(ctx, "linus"), /not actively leading right now/);
  setStandIn(ctx, null);
  assert.equal(assertIntegrationAuthority(ctx, "linus").actor, "linus");
});

test("TD-08: three accepted tasks sharing one commit produce one verified develop push and leave main untouched", (t) => {
  const { bare, project, mainSha, ctx } = makeRepoWithBareRemote(t);
  changeTeam({ ...ctx, change: { lead: "linus", reviewer: "grace" } });

  // main, defaultBranch, and release/tag destinations are always refused.
  assert.throws(() => setIntegrationTarget(ctx, { branch: "main", via: "page" }), /never "main"/);
  assert.throws(() => setIntegrationTarget(ctx, { branch: "release/1.0", via: "page" }), /never "main" or a release/);
  assert.throws(() => setIntegrationTarget(ctx, { branch: "refs/tags/v1.0.0", via: "page" }), /release\/tag/);

  // Missing destination blocks push before touching remote.
  project.write("pages/a.js", "export const a = 2;\n");
  git(project.root, "add", "pages/a.js");
  git(project.root, "commit", "-qm", "feat: shared multi-task commit");
  const sharedSha = git(project.root, "rev-parse", "HEAD");

  for (const id of ["CH2.08", "CH2.09", "CH2.14"]) {
    assignTask({ ...ctx, manifest: loadTeam(ctx), sender: "linus", receiver: "ada", taskId: id, reviewer: "grace", content: `Build ${id}` });
    deliverAssignment({ ...ctx, manifest: loadTeam(ctx), agent: "ada", taskId: id, sha: sharedSha, cwd: project.root, tests: { command: "npm test", result: "passed" } });
  }

  // Cannot push before target is approved or while tasks are unreviewed.
  assert.throws(() => pushVerifiedCandidate(ctx, { agent: "linus", candidateRef: sharedSha }), /no approved development branch/);
  setIntegrationTarget(ctx, { branch: "develop", via: "page" });
  assert.throws(() => pushVerifiedCandidate(ctx, { agent: "linus", candidateRef: sharedSha }), /not accepted/);

  // Self-review is rejected; independent reviewer Grace approves all three tasks sharing sharedSha.
  assert.throws(() => decideDelivery({ ...ctx, manifest: loadTeam(ctx), sender: "ada", taskId: "CH2.08", agent: "ada", verdict: "accepted" }), /cannot close the review of its own/);
  for (const id of ["CH2.08", "CH2.09", "CH2.14"]) {
    decideDelivery({ ...ctx, manifest: loadTeam(ctx), sender: "grace", taskId: id, agent: "ada", verdict: "accepted", checked: { tool: "node --test", source: sharedSha.slice(0, 7), result: "green" } });
  }

  const preview = previewIntegration(ctx, { candidateRef: sharedSha });
  assert.equal(preview.readyToPush, true);
  assert.equal(preview.tasks.length, 3);

  const isolated = verifyCandidateInIsolation(ctx, { candidateRef: sharedSha, baseRef: mainSha, testCommand: "node -e \"process.exit(0)\"" });
  assert.equal(isolated.verified, true);

  const pushed = pushVerifiedCandidate(ctx, { agent: "linus", candidateRef: sharedSha, expectedRemoteSha: null });
  assert.equal(pushed.branch, "develop");
  assert.equal(pushed.beforeRemoteSha, null);
  assert.equal(pushed.observedRemoteSha, sharedSha);
  assert.equal(pushed.tasks.length, 3);
  assert.ok(pushed.tasks.every((x) => x.receiptRecorded));

  // Verify bare remote directly: develop is at sharedSha, main is still at mainSha, tag v0.4.0 is untouched.
  assert.equal(git(bare, "rev-parse", "refs/heads/develop"), sharedSha);
  assert.equal(git(bare, "rev-parse", "refs/heads/main"), mainSha);
  assert.equal(git(bare, "rev-parse", "refs/tags/v0.4.0"), mainSha);

  // Wrong project root is rejected.
  const other = makeProject(t);
  assert.throws(() => pushVerifiedCandidate(ctx, { agent: "linus", repoRoot: other.root, candidateRef: sharedSha }), /Project root mismatch/);
});

test("TD-08: a task that changed hands does not block a push of its accepted work", (t) => {
  const manifest = structuredClone(TEAM);
  manifest.agents.zcode = { role: "builder", branch: "main", owns: ["zcode/**"], title: "Builds zcode stuff" };
  const { bare, project, mainSha, ctx } = makeRepoWithBareRemote(t, { manifest });
  changeTeam({ ...ctx, change: { lead: "linus", reviewer: "grace" } });
  setIntegrationTarget(ctx, { branch: "develop", via: "page" });

  project.write("pages/a.js", "export const a = 2;\n");
  git(project.root, "add", "pages/a.js");
  git(project.root, "commit", "-qm", "feat: shared multi-task commit");
  const sharedSha = git(project.root, "rev-parse", "HEAD");

  // Task assigned to ada, delivered on sharedSha, accepted by grace.
  assignTask({ ...ctx, manifest: loadTeam(ctx), sender: "linus", receiver: "ada", taskId: "CH2.HANDOFF", reviewer: "grace", content: "Build handoff task" });
  deliverAssignment({ ...ctx, manifest: loadTeam(ctx), agent: "ada", taskId: "CH2.HANDOFF", sha: sharedSha, cwd: project.root, tests: { command: "npm test", result: "passed" } });
  decideDelivery({ ...ctx, manifest: loadTeam(ctx), sender: "grace", taskId: "CH2.HANDOFF", agent: "ada", verdict: "accepted", checked: { tool: "node --test", source: sharedSha.slice(0, 7), result: "green" } });

  // Task changes hands: ada → zcode. zcode's new assignment has no delivery yet.
  const reassigned = reassignTask({ ...ctx, manifest: loadTeam(ctx), taskId: "CH2.HANDOFF", fromAgent: "ada", toAgent: "zcode", by: "human", approved: true });
  assert.equal(reassigned.reassigned, true);
  assert.equal(reassigned.fromAgent, "ada");
  assert.equal(reassigned.toAgent, "zcode");

  // Pushing the accepted commit must not be blocked by zcode's unreviewed new assignment.
  const preview = previewIntegration(ctx, { candidateRef: sharedSha });
  assert.equal(preview.readyToPush, true);
  assert.equal(preview.blockers.length, 0, `unexpected blockers: ${JSON.stringify(preview.blockers)}`);

  const pushed = pushVerifiedCandidate(ctx, { agent: "linus", candidateRef: sharedSha, expectedRemoteSha: null });
  assert.equal(pushed.branch, "develop");
  assert.equal(pushed.observedRemoteSha, sharedSha);
  assert.equal(git(bare, "rev-parse", "refs/heads/develop"), sharedSha);
  assert.equal(git(bare, "rev-parse", "refs/heads/main"), mainSha);
});

test("TD-08: interrupted push checks remote before retrying, and unexpected remote drift stops safely", (t) => {
  const { bare, project, ctx } = makeRepoWithBareRemote(t);
  changeTeam({ ...ctx, change: { lead: "linus", reviewer: "grace" } });
  setIntegrationTarget(ctx, { branch: "develop", via: "page" });

  project.write("pages/a.js", "export const a = 'v2';\n");
  git(project.root, "add", "pages/a.js");
  git(project.root, "commit", "-qm", "feat: step 1");
  const sha1 = git(project.root, "rev-parse", "HEAD");

  assignTask({ ...ctx, manifest: loadTeam(ctx), sender: "linus", receiver: "ada", taskId: "T-DROP", reviewer: "grace", content: "Test dropped connection" });
  deliverAssignment({ ...ctx, manifest: loadTeam(ctx), agent: "ada", taskId: "T-DROP", sha: sha1, cwd: project.root, tests: { command: "npm test", result: "passed" } });
  decideDelivery({ ...ctx, manifest: loadTeam(ctx), sender: "grace", taskId: "T-DROP", agent: "ada", verdict: "accepted" });

  // Simulate push updating the bare remote and then dropping the connection right afterward.
  const recovered = pushVerifiedCandidate(ctx, {
    agent: "linus",
    candidateRef: sha1,
    verifyIsolation: false,
    pushTransport: ({ cwd, remote, refspec }) => {
      git(cwd, "push", remote, refspec);
      throw new Error("ECONNRESET simulated after remote updated");
    },
  });
  assert.equal(recovered.recoveredAfterDrop, true);
  assert.equal(recovered.observedRemoteSha, sha1);

  // Advance remote develop out-of-band to simulate unexpected remote drift; push must stop and never force-push.
  const clone = mkdtempSync(join(tmpdir(), "delegator-other-writer-"));
  atEnd(t, () => removeDir(clone));
  git(clone, "clone", "-q", "-b", "develop", bare, ".");
  git(clone, "commit", "--allow-empty", "-qm", "external drift on develop");
  git(clone, "push", "-q", "origin", "develop");
  const driftedSha = git(bare, "rev-parse", "refs/heads/develop");

  project.write("pages/a.js", "export const a = 'v3';\n");
  git(project.root, "add", "pages/a.js");
  git(project.root, "commit", "-qm", "feat: divergent local commit");
  const divergentSha = git(project.root, "rev-parse", "HEAD");

  assignTask({ ...ctx, manifest: loadTeam(ctx), sender: "linus", receiver: "ada", taskId: "T-DRIFT", reviewer: "grace", content: "Test drift" });
  deliverAssignment({ ...ctx, manifest: loadTeam(ctx), agent: "ada", taskId: "T-DRIFT", sha: divergentSha, cwd: project.root, tests: { command: "npm test", result: "passed" } });
  decideDelivery({ ...ctx, manifest: loadTeam(ctx), sender: "grace", taskId: "T-DRIFT", agent: "ada", verdict: "accepted" });

  assert.throws(() => pushVerifiedCandidate(ctx, { agent: "linus", candidateRef: divergentSha, expectedRemoteSha: sha1, verifyIsolation: false }), /moved unexpectedly|not a fast-forward/);
  assert.equal(git(bare, "rev-parse", "refs/heads/develop"), driftedSha, "remote develop is never force-overwritten");
});

test("TD-08: a taken-back task whose later accepted revision holds the delivery does not block", (t) => {
  const manifest = structuredClone(TEAM);
  manifest.agents.zcode = { role: "builder", branch: "main", owns: ["zcode/**"], title: "ZCode stuff" };
  const { bare, project, mainSha, ctx } = makeRepoWithBareRemote(t, { manifest });
  changeTeam({ ...ctx, change: { lead: "linus", reviewer: "grace" } });
  setIntegrationTarget(ctx, { branch: "develop", via: "page" });

  project.write("pages/a.js", "export const a = 2;\n");
  git(project.root, "add", "pages/a.js");
  git(project.root, "commit", "-qm", "feat: first delivery");
  const sharedSha = git(project.root, "rev-parse", "HEAD");

  // ada delivers on sharedSha, grace asks for changes
  const assigned = assignTask({ ...ctx, manifest: loadTeam(ctx), sender: "linus", receiver: "ada", taskId: "CH2.HANDOFF", reviewer: "grace", content: "Build handoff" });
  deliverAssignment({ ...ctx, manifest: loadTeam(ctx), agent: "ada", taskId: "CH2.HANDOFF", sha: sharedSha, cwd: project.root, tests: { command: "npm test", result: "passed" } });
  decideDelivery({ ...ctx, manifest: loadTeam(ctx), sender: "grace", taskId: "CH2.HANDOFF", agent: "ada", verdict: "changes_requested", checked: { tool: "node --test", source: sharedSha.slice(0, 7), result: "red" } });

  // ada's delivery is taken back
  cancelAssignment({ ...ctx, manifest: loadTeam(ctx), assignmentId: assigned.assignmentId, by: "owner" });

  // zcode gets revision 2, delivers on a later commit that holds sharedSha, grace accepts
  project.write("pages/b.js", "export const b = 2;\n");
  git(project.root, "add", "pages/b.js");
  git(project.root, "commit", "-qm", "feat: second delivery");
  const laterSha = git(project.root, "rev-parse", "HEAD");

  assignTask({ ...ctx, manifest: loadTeam(ctx), sender: "linus", receiver: "zcode", taskId: "CH2.HANDOFF", reviewer: "grace", content: "Build handoff revision 2" });
  deliverAssignment({ ...ctx, manifest: loadTeam(ctx), agent: "zcode", taskId: "CH2.HANDOFF", sha: laterSha, cwd: project.root, tests: { command: "npm test", result: "passed" } });
  decideDelivery({ ...ctx, manifest: loadTeam(ctx), sender: "grace", taskId: "CH2.HANDOFF", agent: "zcode", verdict: "accepted", checked: { tool: "node --test", source: laterSha.slice(0, 7), result: "green" } });

  // Push the later commit: ready, task listed once, owner zcode
  const preview = previewIntegration(ctx, { candidateRef: laterSha });
  assert.equal(preview.readyToPush, true);
  assert.equal(preview.blockers.length, 0, `unexpected blockers: ${JSON.stringify(preview.blockers)}`);
  assert.equal(preview.tasks.length, 1);
  assert.equal(preview.tasks[0].owner, "zcode");

  const pushed = pushVerifiedCandidate(ctx, { agent: "linus", candidateRef: laterSha, expectedRemoteSha: null });
  assert.equal(pushed.observedRemoteSha, laterSha);
  assert.equal(git(bare, "rev-parse", "refs/heads/develop"), laterSha);
  assert.equal(git(bare, "rev-parse", "refs/heads/main"), mainSha);
});

test("TD-08: a taken-back task with no later accepted delivery blocks with the taken-back sentence", (t) => {
  const manifest = structuredClone(TEAM);
  manifest.agents.zcode = { role: "builder", branch: "main", owns: ["zcode/**"], title: "ZCode stuff" };
  const { bare, project, mainSha, ctx } = makeRepoWithBareRemote(t, { manifest });
  changeTeam({ ...ctx, change: { lead: "linus", reviewer: "grace" } });
  setIntegrationTarget(ctx, { branch: "develop", via: "page" });

  project.write("pages/a.js", "export const a = 2;\n");
  git(project.root, "add", "pages/a.js");
  git(project.root, "commit", "-qm", "feat: first delivery");
  const sharedSha = git(project.root, "rev-parse", "HEAD");

  const assigned = assignTask({ ...ctx, manifest: loadTeam(ctx), sender: "linus", receiver: "ada", taskId: "CH2.HANDOFF2", reviewer: "grace", content: "Build handoff" });
  deliverAssignment({ ...ctx, manifest: loadTeam(ctx), agent: "ada", taskId: "CH2.HANDOFF2", sha: sharedSha, cwd: project.root, tests: { command: "npm test", result: "passed" } });
  decideDelivery({ ...ctx, manifest: loadTeam(ctx), sender: "grace", taskId: "CH2.HANDOFF2", agent: "ada", verdict: "changes_requested", checked: { tool: "node --test", source: sharedSha.slice(0, 7), result: "red" } });

  cancelAssignment({ ...ctx, manifest: loadTeam(ctx), assignmentId: assigned.assignmentId, by: "owner" });

  // zcode delivers on a later commit but is NOT accepted
  project.write("pages/b.js", "export const b = 2;\n");
  git(project.root, "add", "pages/b.js");
  git(project.root, "commit", "-qm", "feat: second delivery");
  const laterSha = git(project.root, "rev-parse", "HEAD");

  assignTask({ ...ctx, manifest: loadTeam(ctx), sender: "linus", receiver: "zcode", taskId: "CH2.HANDOFF2", reviewer: "grace", content: "Build handoff revision 2" });
  deliverAssignment({ ...ctx, manifest: loadTeam(ctx), agent: "zcode", taskId: "CH2.HANDOFF2", sha: laterSha, cwd: project.root, tests: { command: "npm test", result: "passed" } });

  // Push: blocked with the taken-back sentence
  const preview = previewIntegration(ctx, { candidateRef: laterSha });
  assert.equal(preview.readyToPush, false);
  assert.ok(preview.blockers.some((b) => b.includes("was taken back, and nothing later of this task is accepted")),
    `expected taken-back blocker, got: ${JSON.stringify(preview.blockers)}`);
});

test("TD-08: a taken-back task accepted on a side branch that does not hold the delivery blocks", (t) => {
  const manifest = structuredClone(TEAM);
  manifest.agents.zcode = { role: "builder", branch: "main", owns: ["zcode/**"], title: "ZCode stuff" };
  const { bare, project, mainSha, ctx } = makeRepoWithBareRemote(t, { manifest });
  changeTeam({ ...ctx, change: { lead: "linus", reviewer: "grace" } });
  setIntegrationTarget(ctx, { branch: "develop", via: "page" });

  // Side branch diverges from the initial commit, before sharedSha
  git(project.root, "checkout", "-q", "-b", "side");
  project.write("pages/c.js", "export const c = 2;\n");
  git(project.root, "add", "pages/c.js");
  git(project.root, "commit", "-qm", "feat: side branch");
  const sideSha = git(project.root, "rev-parse", "HEAD");
  git(project.root, "checkout", "-q", "main");

  project.write("pages/a.js", "export const a = 2;\n");
  git(project.root, "add", "pages/a.js");
  git(project.root, "commit", "-qm", "feat: first delivery");
  const sharedSha = git(project.root, "rev-parse", "HEAD");

  const assigned = assignTask({ ...ctx, manifest: loadTeam(ctx), sender: "linus", receiver: "ada", taskId: "CH2.HANDOFF3", reviewer: "grace", content: "Build handoff" });
  deliverAssignment({ ...ctx, manifest: loadTeam(ctx), agent: "ada", taskId: "CH2.HANDOFF3", sha: sharedSha, cwd: project.root, tests: { command: "npm test", result: "passed" } });
  decideDelivery({ ...ctx, manifest: loadTeam(ctx), sender: "grace", taskId: "CH2.HANDOFF3", agent: "ada", verdict: "changes_requested", checked: { tool: "node --test", source: sharedSha.slice(0, 7), result: "red" } });

  cancelAssignment({ ...ctx, manifest: loadTeam(ctx), assignmentId: assigned.assignmentId, by: "owner" });

  // zcode delivers on the side branch (which does NOT contain sharedSha), grace accepts
  assignTask({ ...ctx, manifest: loadTeam(ctx), sender: "linus", receiver: "zcode", taskId: "CH2.HANDOFF3", reviewer: "grace", content: "Build handoff side branch" });
  deliverAssignment({ ...ctx, manifest: loadTeam(ctx), agent: "zcode", taskId: "CH2.HANDOFF3", sha: sideSha, cwd: project.root, tests: { command: "npm test", result: "passed" } });
  decideDelivery({ ...ctx, manifest: loadTeam(ctx), sender: "grace", taskId: "CH2.HANDOFF3", agent: "zcode", verdict: "accepted", checked: { tool: "node --test", source: sideSha.slice(0, 7), result: "green" } });

  // Merge side into main: candidate contains both sharedSha and sideSha
  git(project.root, "merge", "-q", "side");
  const mergedSha = git(project.root, "rev-parse", "HEAD");

  // Push: blocked because ada's cancelled delivery sharedSha is not held by sideSha
  const preview = previewIntegration(ctx, { candidateRef: mergedSha });
  assert.equal(preview.readyToPush, false);
  assert.ok(preview.blockers.some((b) => b.includes("was taken back, and nothing later of this task is accepted")),
    `expected taken-back blocker, got: ${JSON.stringify(preview.blockers)}`);
});

test("IM-01: sameRepoPath matches Windows drive-letter case differences cleanly", async () => {
  const { sameRepoPath } = await import("../lib/integration.mjs");
  assert.equal(typeof sameRepoPath, "function", "lib/integration.mjs exports sameRepoPath");
  assert.equal(sameRepoPath("C:\\Users\\demo\\repo", "c:\\Users\\demo\\repo", "win32"), true);
  assert.equal(sameRepoPath("C:\\Users\\demo\\repo", "C:\\Users\\demo\\other", "win32"), false);
  assert.equal(sameRepoPath("/tmp/Repo", "/tmp/repo", "linux"), false);
});

test("security: unmarked non-TTY shell cannot sign decide or integrate --push as human", (t) => {
  const { bare, project, ctx } = makeRepoWithBareRemote(t);
  changeTeam({ ...ctx, change: { lead: "linus", reviewer: "grace" } });
  setIntegrationTarget(ctx, { branch: "develop", via: "page" });

  project.write("pages/a.js", "export const a = 3;\n");
  git(project.root, "add", "pages/a.js");
  git(project.root, "commit", "-qm", "feat: guarded commit");
  const sha = git(project.root, "rev-parse", "HEAD");

  assignTask({ ...ctx, manifest: loadTeam(ctx), sender: "linus", receiver: "ada", taskId: "CH2.SIGN", reviewer: "grace", content: "Build guarded change" });
  deliverAssignment({ ...ctx, manifest: loadTeam(ctx), agent: "ada", taskId: "CH2.SIGN", sha, cwd: project.root, tests: { command: "npm test", result: "passed" } });

  // Unmarked non-TTY shell (no AGENT_ENV, stdin/stdout not TTY) without --from is refused, never HUMAN.
  const noFromDecide = cli(project.root, ["decide", "--task=CH2.SIGN", "--agent=ada", "--verdict=accepted", "--checked=node --test"]);
  assert.equal(noFromDecide.code, 2, `${noFromDecide.out}\n${noFromDecide.err}`);
  assert.match(noFromDecide.err, /Say who you are: --from=<name>/);
  assert.equal(project.messages().filter((m) => m.type === "review_decision").length, 0);

  // Explicit --from=human in an unmarked non-TTY shell is also refused.
  const humanFromDecide = cli(project.root, ["decide", "--from=human", "--task=CH2.SIGN", "--agent=ada", "--verdict=accepted"]);
  assert.equal(humanFromDecide.code, 2, `${humanFromDecide.out}\n${humanFromDecide.err}`);
  assert.match(humanFromDecide.err, /Only the user signs as the user/);
  assert.equal(project.messages().filter((m) => m.type === "review_decision").length, 0);

  // Independent reviewer explicitly signing --from=grace succeeds and attributes the verdict to grace.
  const graceDecide = cli(project.root, ["decide", "--from=grace", "--task=CH2.SIGN", "--agent=ada", "--verdict=accepted", "--checked=node --test"]);
  assert.equal(graceDecide.code, 0, `${graceDecide.out}\n${graceDecide.err}`);
  const recorded = project.messages().filter((m) => m.type === "review_decision");
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].sender, "grace");
  assert.equal(recorded[0].metadata.decidedAs, "reviewer");

  // Unmarked non-TTY shell running integrate --push without --agent or with --agent=human/--by=human is refused without pushing.
  for (const args of [
    ["integrate", "--push", `--sha=${sha}`],
    ["integrate", "--push", `--sha=${sha}`, "--agent=human"],
    ["integrate", "--push", `--sha=${sha}`, "--by=human"],
  ]) {
    const res = cli(project.root, args);
    assert.equal(res.code, 2, `${args.join(" ")}: ${res.out}\n${res.err}`);
    assert.match(res.err, /Say who you are: --agent=<name>|Only the user/, args.join(" "));
  }
  assert.throws(() => git(bare, "rev-parse", "--verify", "--quiet", "refs/heads/develop"));
});
