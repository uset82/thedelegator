/**
 * TD-04 / TD-07: plan-linked assignment requests, monotonic delivery SHAs,
 * and WIP previews that can never be accepted.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assignTask,
  decideDelivery,
  deliverAssignment,
  requestAssignment,
  requestPreview,
  resolveAssignmentRequest,
} from "../lib/assignments.mjs";
import { writePlan, plansView } from "../lib/plans.mjs";
import { buildAssignmentsSnapshot } from "../lib/receipts.mjs";
import { MessageBus } from "../lib/bus.mjs";

const manifest = {
  version: 1,
  project: "handoff",
  defaultBranch: "main",
  leadership: { lead: "boss" },
  shared: { owner: "", paths: ["package.json"] },
  agents: {
    boss: { role: "architect", branch: "main", owns: ["plan/**"] },
    deepseek: { role: "builder", branch: "main", owns: ["docs/**"] },
    grace: { role: "reviewer", branch: "main", owns: ["review/**"] },
  },
};

function repo() {
  const root = mkdtempSync(join(tmpdir(), "delegator-guards-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe", encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(root, "agents.manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(root, "README.md"), "one\n");
  git("add", "-A");
  git("commit", "-qm", "one");
  const first = git("rev-parse", "HEAD");
  writeFileSync(join(root, "README.md"), "two\n");
  git("add", "-A");
  git("commit", "-qm", "two");
  const second = git("rev-parse", "HEAD");
  const storageDir = join(root, ".delegator", "messages");
  const ctx = { repoRoot: root, storageDir, manifest };
  return {
    root,
    storageDir,
    git,
    first,
    second,
    ctx,
    bus: () => new MessageBus({ storageDir, persist: true, watch: false }),
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  };
}

test("four groundwork requests group into DS-CH2 and keep evidence after a phase reorder", () => {
  const r = repo();
  try {
    writePlan(r.ctx, { sender: "boss", for: "deepseek", title: "Chapters", phases: ["CH0.04", "CH2.10", "CH2.11", "CH2.13"] });
    const before = plansView(r.ctx, manifest).members.find((m) => m.who === "deepseek").phases;
    const ids = ["CH0.04", "CH2.10", "CH2.11", "CH2.13"].map((task, i) =>
      requestAssignment({
        ...r.ctx,
        agent: "deepseek",
        proposedTaskId: task,
        planPhase: before[i].uid,
        sha: r.second,
        tests: { command: "npm test", result: "passed" },
        caveats: `${task} notes`,
        questionIds: [`q-${task}`],
        content: `${task} groundwork`,
      }),
    );
    assert.equal(ids.every((x) => x.duplicate === false), true);
    const snap = buildAssignmentsSnapshot({ repoRoot: r.root, storageDir: r.storageDir, messages: r.bus().messages, lead: "boss" });
    assert.equal(snap.requested.length, 4);
    assert.equal(snap.assignments.length, 0);

    writePlan(r.ctx, { sender: "boss", for: "deepseek", title: "Chapters", phases: ["CH2.13", "CH0.04", "CH2.10", "CH2.11"] });
    const after = plansView(r.ctx, manifest).members.find((m) => m.who === "deepseek").phases;
    assert.equal(after.find((p) => p.text === "CH2.10").uid, before.find((p) => p.text === "CH2.10").uid);

    const grouped = resolveAssignmentRequest({
      ...r.ctx,
      sender: "boss",
      requestIds: ids.map((x) => x.requestId),
      action: "assign",
      taskId: "DS-CH2",
      receiver: "deepseek",
      content: "Chapter 2 from the four groundwork items",
    });
    assert.equal(grouped.assignment.taskId, "DS-CH2");
    assert.equal(grouped.evidence.length, 4);
    assert.deepEqual(grouped.evidence.map((e) => e.proposedTaskId).sort(), ["CH0.04", "CH2.10", "CH2.11", "CH2.13"]);
    assert.equal(grouped.evidence.every((e) => e.sha === r.second && e.caveats), true);
    assert.deepEqual(grouped.resolvedQuestionIds.sort(), ["q-CH0.04", "q-CH2.10", "q-CH2.11", "q-CH2.13"]);
    const later = buildAssignmentsSnapshot({ repoRoot: r.root, storageDir: r.storageDir, messages: r.bus().messages, lead: "boss" });
    assert.equal(later.requested.length, 0);
    assert.equal(later.assignments[0].taskId, "DS-CH2");
    assert.notEqual(later.assignments[0].state, "accepted");
  } finally {
    r.cleanup();
  }
});

test("ZC-W2: stale ancestor SHA is rejected, identical retry is deduplicated, missing object fails, rebase needs replace", () => {
  const r = repo();
  try {
    assignTask({ ...r.ctx, sender: "boss", receiver: "deepseek", taskId: "ZC-W2", content: "keep the newer delivery" });
    const latest = deliverAssignment({
      ...r.ctx,
      agent: "deepseek",
      taskId: "ZC-W2",
      sha: r.second,
      tests: { command: "npm test", result: "passed" },
      cwd: r.root,
    });
    assert.equal(latest.sha, r.second);

    const retry = deliverAssignment({
      ...r.ctx,
      agent: "deepseek",
      taskId: "ZC-W2",
      sha: r.second,
      tests: { command: "npm test", result: "passed" },
      cwd: r.root,
    });
    assert.equal(retry.duplicate, true);
    assert.equal(retry.deliveryId, latest.deliveryId);

    assert.throws(
      () => deliverAssignment({ ...r.ctx, agent: "deepseek", taskId: "ZC-W2", sha: r.first, tests: { command: "npm test", result: "passed" }, cwd: r.root }),
      /ancestor|Stale/,
    );
    assert.throws(
      () => deliverAssignment({ ...r.ctx, agent: "deepseek", taskId: "ZC-W2", sha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef", cwd: r.root }),
      /does not exist/,
    );

    r.git("checkout", "-q", "--orphan", "rebase-wip");
    writeFileSync(join(r.root, "README.md"), "rebased\n");
    r.git("add", "-A");
    r.git("commit", "-qm", "rebased");
    const rebased = r.git("rev-parse", "HEAD");
    assert.throws(
      () => deliverAssignment({ ...r.ctx, agent: "deepseek", taskId: "ZC-W2", sha: rebased, tests: { command: "npm test", result: "passed" }, cwd: r.root }),
      /does not descend|replace/,
    );
    const replaced = deliverAssignment({
      ...r.ctx,
      agent: "deepseek",
      taskId: "ZC-W2",
      sha: rebased,
      tests: { command: "npm test", result: "passed" },
      cwd: r.root,
      replace: true,
      replaceReason: "rebased onto a new history",
    });
    assert.equal(replaced.sha, rebased);
    assert.notEqual(replaced.deliveryId, latest.deliveryId);

    assert.throws(
      () => decideDelivery({ ...r.ctx, sender: "boss", taskId: "ZC-W2", agent: "deepseek", deliveryId: latest.deliveryId, verdict: "accepted", checked: "npm test" }),
      /replaced/,
    );
    assert.throws(
      () => decideDelivery({ ...r.ctx, sender: "boss", taskId: "ZC-W2", agent: "deepseek", sha: r.second, verdict: "changes_requested" }),
      /not the latest/,
    );
  } finally {
    r.cleanup();
  }
});

test("a WIP preview can get feedback and can never mark the task accepted", () => {
  const r = repo();
  try {
    assignTask({ ...r.ctx, sender: "boss", receiver: "deepseek", taskId: "TD-07", content: "preview then deliver" });
    const preview = requestPreview({
      ...r.ctx,
      agent: "deepseek",
      taskId: "TD-07",
      files: ["docs/draft.md"],
      summary: "early look at the draft",
      tests: { command: "npm test", result: "not_run" },
    });
    assert.equal(preview.preview, true);
    const snap = buildAssignmentsSnapshot({ repoRoot: r.root, storageDir: r.storageDir, messages: r.bus().messages, lead: "boss" });
    assert.equal(snap.previews.length, 1);
    assert.equal(snap.assignments[0].state === "accepted", false);
    assert.throws(
      () => decideDelivery({ ...r.ctx, sender: "boss", taskId: "TD-07", agent: "deepseek", deliveryId: preview.previewId, verdict: "accepted", checked: "looked" }),
      /preview|no delivery|not a delivery/,
    );
    const delivered = deliverAssignment({
      ...r.ctx,
      agent: "deepseek",
      taskId: "TD-07",
      sha: "HEAD",
      tests: { command: "npm test", result: "passed" },
      cwd: r.root,
    });
    const decided = decideDelivery({
      ...r.ctx,
      sender: "boss",
      taskId: "TD-07",
      agent: "deepseek",
      deliveryId: delivered.deliveryId,
      verdict: "changes_requested",
      content: "preview notes applied",
    });
    assert.equal(decided.verdict, "changes_requested");
    const after = buildAssignmentsSnapshot({ repoRoot: r.root, storageDir: r.storageDir, messages: r.bus().messages, lead: "boss" });
    assert.equal(after.assignments[0].state, "changes_requested");
  } finally {
    r.cleanup();
  }
});
