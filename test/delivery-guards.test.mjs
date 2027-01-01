/**
 * TD-04 / TD-07: plan-linked assignment requests, monotonic delivery SHAs,
 * and WIP previews that can never be accepted.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  assignTask,
  classifyDeliveryTier as classifyFromAssignments,
  decideDelivery,
  deliverAssignment,
  requestAssignment,
  requestPreview,
  resolveAssignmentRequest,
} from "../lib/assignments.mjs";
import { classifyDeliveryTier, deliveryMetadata } from "../lib/protocol.mjs";
import { situation } from "../lib/obligations.mjs";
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

// ── IM-02: 2-Tier Hybrid Test-First Gate ─────────────────────────────────────

function commitFiles(r, files, message = "change") {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(r.root, path)), { recursive: true });
    writeFileSync(join(r.root, path), text);
  }
  r.git("add", "--", ...Object.keys(files));
  r.git("commit", "-qm", message);
  return r.git("rev-parse", "HEAD");
}

const reviewOf = (r, taskId) =>
  r.bus().messages.filter((m) => m.type === "review_request" && m.metadata?.taskId === taskId).at(-1) ?? null;

const gate = (sha, more = {}) => ({ passed: true, sha, commands: ["node --test test/delivery-guards.test.mjs"], summary: "isolated gate passed", ...more });

const reviewDuty = (r, taskId) =>
  situation({ repoRoot: r.root, storageDir: r.storageDir, manifest, bus: r.bus() }).duties.find((d) => d.kind === "review" && d.taskId === taskId) ?? null;

const dutiesOf = (r, who) =>
  situation({ repoRoot: r.root, storageDir: r.storageDir, manifest, bus: r.bus() }).duties.filter((d) => d.who === who);

test("IM-02: classifyDeliveryTier escalates any high-risk file and keeps standard work in Tier 1", () => {
  assert.equal(classifyFromAssignments, classifyDeliveryTier, "the classifier is exported from both modules");
  assert.deepEqual(classifyDeliveryTier(), { tier: "tier1", reasons: [] });
  assert.deepEqual(classifyDeliveryTier([]), { tier: "tier1", reasons: [] });
  const standard = ["docs/guide.md", "templates/ui/chat.js", "lib/chat-view.mjs", "web/app.js", "test/foo.test.mjs", "lib/hooks.md", "lib/skywake-notes.md", "my-package.json", "docs/lib/consent.mjs"];
  assert.deepEqual(classifyDeliveryTier(standard), { tier: "tier1", reasons: [] });

  const highRisk = [
    "lib/consent.mjs",
    "lib/security.mjs",
    "lib/page.mjs",
    "bin/hook.mjs",
    "lib/hooks/pre-commit.mjs",
    "lib/skywake/engine.mjs",
    "agents.manifest.json",
    ".delegator/agents.manifest.json",
    ".github/workflows/ci.yml",
    "package.json",
    "test/manifests.check.mjs",
    "lib/lanes.mjs",
    "lib/assignments.mjs",
    "lib/integration.mjs",
  ];
  for (const file of highRisk) {
    const out = classifyDeliveryTier([file]);
    assert.equal(out.tier, "tier2", file);
    assert.equal(out.reasons.length, 1, file);
    assert.ok(out.reasons[0].includes(file.replaceAll("\\", "/")), `${file}: ${out.reasons[0]}`);
  }

  const mixed = classifyDeliveryTier(["docs/guide.md", "lib/skywake/engine.mjs", "templates/ui/chat.js"]);
  assert.equal(mixed.tier, "tier2", "one high-risk file lifts the whole delivery");
  assert.equal(mixed.reasons.length, 1);
  assert.match(mixed.reasons[0], /lib\/skywake\/engine\.mjs/);

  // Windows paths, a leading ./, and case do not hide a high-risk file.
  assert.equal(classifyDeliveryTier(["lib\\consent.mjs"]).tier, "tier2");
  assert.equal(classifyDeliveryTier(["./lib/page.mjs"]).tier, "tier2");
  assert.equal(classifyDeliveryTier(["LIB/CONSENT.MJS"]).tier, "tier2");
  // A similar name elsewhere is not the high-risk file.
  assert.deepEqual(classifyDeliveryTier(["docs/lib/consent.mjs", "lib/page.mjs.bak", "lib/hooks.md", "lib/skywake-notes.md"]), { tier: "tier1", reasons: [] });
});

test("IM-02: a Tier 1 green delivery waits for the human, and the human's accept counts (self-approval still refused)", () => {
  const r = repo();
  try {
    const sha = commitFiles(r, { "docs/tier1.md": "routine work\n" });
    const { assignmentId } = assignTask({ ...r.ctx, sender: "boss", receiver: "deepseek", taskId: "T1", content: "Write the guide" });
    const delivered = deliverAssignment({
      ...r.ctx,
      agent: "deepseek",
      assignmentId,
      taskId: "T1",
      sha,
      tests: { command: "node --test test/delivery-guards.test.mjs", result: "passed" },
      tier0: gate(sha, { checkedAt: "2027-01-01T22:00:00.000Z" }),
    });
    assert.equal(delivered.receiver, "human");
    const msg = reviewOf(r, "T1");
    assert.equal(msg.receiver, "human");
    assert.equal(msg.metadata.reviewTier, "tier1");
    assert.deepEqual(msg.metadata.tierReasons, []);
    assert.deepEqual(msg.metadata.tier0, {
      passed: true,
      sha,
      commands: ["node --test test/delivery-guards.test.mjs"],
      checkedAt: "2027-01-01T22:00:00.000Z",
      summary: "isolated gate passed",
    });
    assert.equal(msg.metadata.humanRequestedReview, undefined);

    const duty = reviewDuty(r, "T1");
    assert.equal(duty?.who, "human");
    assert.match(duty.text, /Ship or review/i);
    assert.equal(dutiesOf(r, "boss").some((d) => d.kind === "review" && d.taskId === "T1"), false, "no LLM reviewer was woken");
    assert.equal(dutiesOf(r, "grace").some((d) => d.kind === "review" && d.taskId === "T1"), false);

    assert.throws(() => decideDelivery({ ...r.ctx, sender: "deepseek", taskId: "T1", agent: "deepseek", verdict: "accepted" }), /own delivery/);
    const decided = decideDelivery({ ...r.ctx, sender: "human", taskId: "T1", agent: "deepseek", verdict: "accepted" });
    assert.deepEqual([decided.verdict, decided.decidedAs], ["accepted", "user"]);
    const snap = buildAssignmentsSnapshot({ repoRoot: r.root, storageDir: r.storageDir, messages: r.bus().messages, lead: "boss" });
    assert.equal(snap.assignments.find((a) => a.taskId === "T1").state, "accepted", "reviewedBy=human accepted stays valid");
    assert.equal(reviewDuty(r, "T1"), null, "the human's accept closes the duty");
    assert.equal(r.bus().messages.find((m) => m.type === "review_decision" && m.metadata?.taskId === "T1").sender, "human");
  } finally {
    r.cleanup();
  }
});

test("IM-02: any high-risk file makes the whole delivery Tier 2 and routes it to an independent IDE, never the author or human-only", () => {
  const r = repo();
  try {
    const risk = commitFiles(r, { "lib/consent.mjs": "export const consent = true;\n" });
    const a = assignTask({ ...r.ctx, sender: "boss", receiver: "deepseek", taskId: "T2", content: "Change consent" });
    const one = deliverAssignment({
      ...r.ctx,
      agent: "deepseek",
      assignmentId: a.assignmentId,
      taskId: "T2",
      sha: risk,
      tests: { command: "node --test", result: "passed" },
      tier0: gate(risk),
    });
    assert.equal(one.receiver, "boss", "the lead is the independent IDE reviewer here");
    assert.notEqual(one.receiver, "deepseek");
    assert.notEqual(one.receiver, "human");
    const msg = reviewOf(r, "T2");
    assert.equal(msg.metadata.reviewTier, "tier2");
    assert.equal(msg.metadata.tierReasons.length, 1);
    assert.match(msg.metadata.tierReasons[0], /lib\/consent\.mjs/);
    assert.equal(msg.metadata.tier0.passed, true);
    assert.equal(reviewDuty(r, "T2")?.who, "boss");
    assert.equal(dutiesOf(r, "human").some((d) => d.kind === "review" && d.taskId === "T2"), false, "a Tier 2 green gate does not wait for human Ship-or-Review");

    // Mixed delivery: a routine file beside one high-risk file is Tier 2 as a whole.
    const mixed = commitFiles(r, { "docs/mixed.md": "routine\n", "lib/lanes.mjs": "export const lanes = true;\n" });
    const b = assignTask({ ...r.ctx, sender: "boss", receiver: "deepseek", taskId: "T3", content: "Touch lanes and docs" });
    const two = deliverAssignment({
      ...r.ctx,
      agent: "deepseek",
      assignmentId: b.assignmentId,
      taskId: "T3",
      sha: mixed,
      tests: { command: "node --test", result: "passed" },
      tier0: gate(mixed),
    });
    assert.equal(two.receiver, "boss");
    assert.equal(reviewOf(r, "T3").metadata.reviewTier, "tier2");
    assert.match(reviewOf(r, "T3").metadata.tierReasons.join(" "), /lib\/lanes\.mjs/);

    // A named reviewer is the independent IDE reviewer for Tier 2.
    const named = commitFiles(r, { "bin/hook.mjs": "export const hook = true;\n" });
    const c = assignTask({ ...r.ctx, sender: "boss", receiver: "deepseek", taskId: "T4", content: "Change the hook", reviewer: "grace" });
    const three = deliverAssignment({
      ...r.ctx,
      agent: "deepseek",
      assignmentId: c.assignmentId,
      taskId: "T4",
      sha: named,
      tests: { command: "node --test", result: "passed" },
      tier0: gate(named),
    });
    assert.equal(three.receiver, "grace");
    assert.equal(reviewDuty(r, "T4")?.who, "grace");
    assert.equal(dutiesOf(r, "human").some((d) => d.kind === "review" && d.taskId === "T4"), false);

    // The human keeps the final Approve; only the author is refused.
    assert.throws(() => decideDelivery({ ...r.ctx, sender: "deepseek", taskId: "T4", agent: "deepseek", verdict: "accepted" }), /own delivery/);
    const humanAccept = decideDelivery({ ...r.ctx, sender: "human", taskId: "T4", agent: "deepseek", verdict: "accepted" });
    assert.deepEqual([humanAccept.verdict, humanAccept.decidedAs], ["accepted", "user"]);
  } finally {
    r.cleanup();
  }
});

test("IM-02: Tier 1 without Tier 0 proof, with a failed gate, or with a forced reviewer keeps the independent reviewer", () => {
  const r = repo();
  try {
    const sha = commitFiles(r, { "docs/tier1b.md": "routine\n" });
    // Backward compatible: without Tier 0 evidence nothing changes, and no tier0 key is invented.
    let a = assignTask({ ...r.ctx, sender: "boss", receiver: "deepseek", taskId: "N1", content: "Old flow" });
    let res = deliverAssignment({ ...r.ctx, agent: "deepseek", assignmentId: a.assignmentId, taskId: "N1", sha, tests: { command: "node --test", result: "passed" } });
    assert.equal(res.receiver, "boss");
    let meta = reviewOf(r, "N1").metadata;
    assert.equal(meta.reviewTier, "tier1");
    assert.deepEqual(meta.tierReasons, []);
    assert.equal("tier0" in meta, false);
    assert.equal(reviewDuty(r, "N1")?.who, "boss");

    // A failed Tier 0 gate is not human Ship-or-Review.
    a = assignTask({ ...r.ctx, sender: "boss", receiver: "deepseek", taskId: "N2", content: "Gate failed" });
    res = deliverAssignment({
      ...r.ctx,
      agent: "deepseek",
      assignmentId: a.assignmentId,
      taskId: "N2",
      sha,
      tests: { command: "node --test", result: "passed" },
      tier0: gate(sha, { passed: false, summary: "one test failed" }),
    });
    assert.equal(res.receiver, "boss");
    assert.equal(reviewOf(r, "N2").metadata.tier0.passed, false);
    assert.equal(reviewDuty(r, "N2")?.who, "boss");

    // A task-named reviewer forces that independent IDE reviewer on a green Tier 1 delivery.
    a = assignTask({ ...r.ctx, sender: "boss", receiver: "deepseek", taskId: "N3", content: "Named review", reviewer: "grace" });
    res = deliverAssignment({ ...r.ctx, agent: "deepseek", assignmentId: a.assignmentId, taskId: "N3", sha, tests: { command: "node --test", result: "passed" }, tier0: gate(sha) });
    assert.equal(res.receiver, "grace");
    assert.equal(reviewOf(r, "N3").metadata.humanRequestedReview, true);
    assert.equal(reviewDuty(r, "N3")?.who, "grace");

    // A human-requested LLM review wakes an independent IDE even with Tier 0 green.
    a = assignTask({ ...r.ctx, sender: "boss", receiver: "deepseek", taskId: "N4", content: "Please review" });
    res = deliverAssignment({ ...r.ctx, agent: "deepseek", assignmentId: a.assignmentId, taskId: "N4", sha, tests: { command: "node --test", result: "passed" }, tier0: gate(sha), humanRequestedReview: true });
    assert.equal(res.receiver, "boss");
    assert.equal(reviewOf(r, "N4").metadata.humanRequestedReview, true);
    assert.equal(reviewDuty(r, "N4")?.who, "boss");

  } finally {
    r.cleanup();
  }
});

test("IM-02: Tier 0 evidence is pinned to the delivered SHA and cannot carry a green gate over failed or unrun tests", () => {
  const r = repo();
  try {
    const first = commitFiles(r, { "docs/a.md": "one\n" });
    const sha = commitFiles(r, { "docs/b.md": "two\n" });
    assignTask({ ...r.ctx, sender: "boss", receiver: "deepseek", taskId: "V1", content: "Evidence checks" });
    const deliver = (more) => deliverAssignment({ ...r.ctx, agent: "deepseek", taskId: "V1", sha, tests: { command: "node --test", result: "passed" }, ...more });
    assert.throws(() => deliver({ tier0: gate(first) }), /not the delivered commit|delivered commit/i);
    assert.throws(() => deliver({ tier0: { sha } }), /passed/);
    assert.throws(() => deliver({ tier0: { passed: "yes", sha } }), /passed/);
    assert.throws(() => deliver({ tier0: { passed: true, sha: "zzzz" } }), /commit|hex/i);
    assert.throws(
      () => deliverAssignment({ ...r.ctx, agent: "deepseek", taskId: "V1", sha, tests: { command: "node --test", result: "failed" }, tier0: gate(sha) }),
      /not passed|failed/,
    );
    assert.throws(
      () => deliverAssignment({ ...r.ctx, agent: "deepseek", taskId: "V1", sha, tests: { command: "node --test", result: "not_run" }, tier0: gate(sha) }),
      /not passed|failed/,
    );
    assert.equal(r.bus().messages.filter((m) => m.type === "review_request").length, 0, "a refused Tier 0 record publishes nothing");

    // A false gate is accepted as evidence, routed to the independent reviewer, and names the commands.
    const ok = deliver({ tier0: { passed: false, sha, commands: "node --test test/delivery-guards.test.mjs", summary: "not green" } });
    assert.equal(ok.receiver, "boss");
    const meta = reviewOf(r, "V1").metadata;
    assert.deepEqual(
      { ...meta.tier0, checkedAt: typeof meta.tier0.checkedAt },
      { passed: false, sha, commands: ["node --test test/delivery-guards.test.mjs"], summary: "not green", checkedAt: "string" },
    );
    assert.equal(reviewDuty(r, "V1")?.who, "boss");
  } finally {
    r.cleanup();
  }
});

test("IM-02: adding Tier 0 evidence to the same SHA is a new delivery, while identical evidence dedupes", () => {
  const r = repo();
  try {
    const sha = commitFiles(r, { "docs/dedupe.md": "evidence\n" });
    assignTask({ ...r.ctx, sender: "boss", receiver: "deepseek", taskId: "D1", content: "Evidence and retries" });
    const base = { ...r.ctx, agent: "deepseek", taskId: "D1", sha, tests: { command: "node --test", result: "passed" } };
    const plain = deliverAssignment(base);
    assert.equal(plain.receiver, "boss");
    const retryPlain = deliverAssignment(base);
    assert.deepEqual([retryPlain.duplicate, retryPlain.deliveryId, retryPlain.receiver], [true, plain.deliveryId, "boss"], "an identical retry without evidence stays one delivery");
    assert.equal(r.bus().messages.filter((m) => m.type === "review_request").length, 1);

    const evidence = gate(sha);
    const withEvidence = deliverAssignment({ ...base, tier0: evidence });
    assert.notEqual(withEvidence.deliveryId, plain.deliveryId, "new Tier 0 evidence is a new delivery");
    assert.equal(withEvidence.receiver, "human");
    assert.equal(r.bus().messages.filter((m) => m.type === "review_request").length, 2);
    assert.equal(reviewOf(r, "D1").metadata.tier0.passed, true);
    const retryEvidence = deliverAssignment({ ...base, tier0: gate(sha) });
    assert.deepEqual([retryEvidence.duplicate, retryEvidence.deliveryId, retryEvidence.receiver], [true, withEvidence.deliveryId, "human"]);
    assert.equal(r.bus().messages.filter((m) => m.type === "review_request").length, 2);
  } finally {
    r.cleanup();
  }
});

test("IM-02: deliveryMetadata records the tier and reasons, and omits Tier 0 evidence it was not given", () => {
  const base = { taskId: "M1", assignmentId: "A1", sha: "abcdef1", tests: { command: "node --test", result: "passed" } };
  const old = deliveryMetadata(base);
  assert.equal(old.reviewTier, "tier1");
  assert.deepEqual(old.tierReasons, []);
  assert.equal("tier0" in old, false);
  assert.equal(old.humanRequestedReview, undefined);

  const mixed = deliveryMetadata({ ...base, files: ["docs/a.md", "lib/consent.mjs"] });
  assert.equal(mixed.reviewTier, "tier2");
  assert.equal(mixed.tierReasons.length, 1);
  assert.match(mixed.tierReasons[0], /lib\/consent\.mjs/);
  assert.equal(deliveryMetadata({ ...base, files: ["lib/consent.mjs"], reviewTier: "tier1" }).reviewTier, "tier2", "Tier 1 cannot be forced onto a high-risk file");
  assert.equal(deliveryMetadata({ ...base, files: ["lib/consent.mjs"], reviewTier: "tier2" }).tierReasons.length, 1, "a Tier 2 request without files still keeps its reasons from the files it saw");

  const green = deliveryMetadata({
    ...base,
    files: ["docs/a.md"],
    tier0: { passed: true, commands: "npm test", checkedAt: "2027-01-01T22:00:00.000Z", summary: "ok" },
    humanRequestedReview: true,
  });
  assert.equal(green.reviewTier, "tier1");
  assert.deepEqual(green.tier0, { passed: true, sha: "abcdef1", commands: ["npm test"], checkedAt: "2027-01-01T22:00:00.000Z", summary: "ok" });
  assert.equal(green.humanRequestedReview, true);
  const failedGate = deliveryMetadata({ ...base, files: ["docs/a.md"], tier0: { passed: false } }).tier0;
  assert.equal(failedGate.sha, "abcdef1");
  assert.equal(typeof failedGate.checkedAt, "string", "a Tier 0 record says when the gate ran");
  assert.throws(() => deliveryMetadata({ ...base, reviewTier: "tier9" }), /tier1 or tier2/);
});

test("IM-02: askFirst still blocks delivery (and its Tier 1 routing) until the user says yes; a preview never becomes a delivery", () => {
  const r = repo();
  try {
    const sha = commitFiles(r, { "docs/askfirst.md": "plan first\n" });
    const locked = assignTask({ ...r.ctx, sender: "human", receiver: "deepseek", taskId: "AF", content: "Plan first", askFirst: true });
    const base = { ...r.ctx, agent: "deepseek", taskId: "AF", sha, tests: { command: "node --test", result: "passed" } };
    assert.throws(() => deliverAssignment({ ...base, tier0: gate(sha) }), /Ask me first is still waiting for the user's yes\./);
    assert.equal(r.bus().messages.filter((m) => m.type === "review_request").length, 0);

    const preview = requestPreview({ ...r.ctx, agent: "deepseek", taskId: "AF", files: ["docs/askfirst.md"], summary: "an early look", tests: { command: "node --test", result: "not_run" } });
    assert.equal(preview.preview, true);
    const previewMsg = r.bus().messages.find((m) => m.id === preview.previewId);
    assert.equal(previewMsg.metadata.preview, true);
    assert.equal("tier0" in previewMsg.metadata, false);
    assert.equal("reviewTier" in previewMsg.metadata, false);
    assert.throws(() => decideDelivery({ ...r.ctx, sender: "human", taskId: "AF", agent: "deepseek", deliveryId: preview.previewId, verdict: "accepted" }), /preview/i);

    r.bus().publish({
      sender: "human",
      receiver: "deepseek",
      role: "human",
      type: "human_input",
      content: "yes",
      metadata: { chat: "everyone", approvedAskFirst: locked.assignmentId },
    });
    const delivered = deliverAssignment({ ...base, tier0: gate(sha) });
    assert.equal(delivered.receiver, "human");
    assert.equal(reviewOf(r, "AF").metadata.reviewTier, "tier1");
    assert.equal(reviewDuty(r, "AF")?.who, "human");
  } finally {
    r.cleanup();
  }
});
