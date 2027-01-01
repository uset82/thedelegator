/**
 * Guarded Integration Queue & Development-Branch Push Verification (TD-08).
 *
 * Separates review acceptance ("Accepted · you can stop") from branch
 * integration ("Accepted · awaiting integration"), supports multi-task single-SHA
 * closure (e.g. three tasks sharing one verified commit), verifies candidates in
 * an isolated temporary git worktree, and enforces strict fast-forward-only
 * pushes to a user-designated non-main development branch.
 *
 * Never pushes to `main`, never force-pushes, never deletes branches, and never
 * creates tags or releases.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assignmentStates } from "./assignments.mjs";
import { MessageBus } from "./bus.mjs";
import { createOnce, ensureGitExcluded, keepOutOfGit, readJson, stamp, stateDir, writeJson } from "./store.mjs";
import { HUMAN, TeamError, activeLead, chosenLeadOf, displayName, leadershipOf, loadTeam, onlyYou, teamDir, wrongModel } from "./team.mjs";

const PROTECTED_BRANCHES = new Set(["main", "master", "release", "production", "prod"]);
const BRANCH_NAME = /^[A-Za-z0-9._/-]{1,120}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/i;

const targetFile = (ctx) => join(teamDir(ctx), "integration-target.json");
const ledgerFile = (ctx) => join(stateDir(ctx), "integration.json");
const messagesDir = (ctx) => ctx.storageDir || join(ctx.repoRoot, ".delegator", "messages");

export class IntegrationError extends Error {}

/** Compare two resolved filesystem paths, folding case on Windows drive letters and paths. */
export function sameRepoPath(a, b, platform = process.platform) {
  const ra = resolve(String(a ?? ""));
  const rb = resolve(String(b ?? ""));
  return platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function runGit(args, cwd, { timeout = 15_000 } = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function tryGit(args, cwd, opts) {
  try {
    return { ok: true, out: runGit(args, cwd, opts) };
  } catch (err) {
    return { ok: false, out: String(err?.stdout ?? "").trim(), err: String(err?.stderr ?? err?.message ?? "").trim(), status: err?.status ?? 1 };
  }
}

function isProtectedBranch(branch, manifest = {}) {
  const b = String(branch ?? "").trim().replace(/^refs\/heads\//, "");
  const lower = b.toLowerCase();
  const def = String(manifest?.defaultBranch || "main").trim().toLowerCase();
  if (!b || b.startsWith("-") || !BRANCH_NAME.test(b) || b.includes("..") || b.startsWith("/") || b.endsWith("/") || b.endsWith(".lock")) return true;
  if (lower === def || PROTECTED_BRANCHES.has(lower)) return true;
  if (lower.startsWith("release/") || lower.startsWith("releases/") || lower.startsWith("refs/tags/") || lower.startsWith("tags/")) return true;
  return false;
}

/** Read the user-approved development push destination, or null when local-only. */
export function readIntegrationTarget(ctx = {}) {
  return readJson(targetFile(ctx), null);
}

/** Read recorded verified integrations (local or remote). */
export function readIntegrationLedger(ctx = {}) {
  const data = readJson(ledgerFile(ctx), { entries: [] });
  return Array.isArray(data?.entries) ? data : { entries: [] };
}

/**
 * User-only: configure or disable the sole permitted remote development branch.
 * Never permits `main`, `defaultBranch`, or release/tag refs.
 */
export function setIntegrationTarget(
  ctx,
  { remote = "origin", branch, baseBranch = null, repoUrl = null, enabled = true, via = "terminal", env = process.env } = {},
) {
  if (via !== "page") onlyYou("set the integration push destination", env);
  const manifest = loadTeam(ctx) ?? ctx.manifest ?? {};
  const cleanBranch = String(branch ?? "").trim().replace(/^refs\/heads\//, "");
  if (enabled && isProtectedBranch(cleanBranch, manifest)) {
    throw new IntegrationError(
      `Refused destination "${branch ?? ""}": integration pushes must target a dedicated development branch (e.g. "develop"), never "${manifest.defaultBranch || "main"}" or a release/tag.`,
    );
  }
  const cleanRemote = String(remote ?? "origin").trim();
  if (!cleanRemote || cleanRemote.startsWith("-") || !/^[A-Za-z0-9._-]+$/.test(cleanRemote)) throw new IntegrationError(`Invalid remote name "${remote}".`);
  const observedUrl = tryGit(["remote", "get-url", cleanRemote], ctx.repoRoot);
  const record = {
    version: 1,
    enabled: Boolean(enabled),
    remote: cleanRemote,
    branch: cleanBranch || null,
    baseBranch: String(baseBranch || manifest.defaultBranch || "main").trim(),
    repoRoot: resolve(ctx.repoRoot),
    repoUrl: repoUrl ?? (observedUrl.ok ? observedUrl.out : null),
    approvedBy: HUMAN,
    via,
    updatedAt: new Date(stamp()).toISOString(),
  };
  writeJson(targetFile(ctx), record);
  keepOutOfGit(stateDir(ctx));
  ensureGitExcluded(ctx.repoRoot);
  return record;
}

/**
 * Recheck on disk right now that `agent` is the explicitly user-chosen active delegator
 * (`chosen: true`, not silent/stand-in, not running a mismatched model), or `human`.
 */
export function assertIntegrationAuthority(ctx, agent) {
  const who = String(agent ?? "").trim().toLowerCase();
  const manifest = loadTeam(ctx);
  if (!manifest) throw new IntegrationError(`No readable team configuration in ${ctx.repoRoot}.`);
  if (who === HUMAN) return { actor: HUMAN, manifest };

  const { lead, secondLead, chosen } = leadershipOf(manifest);
  if (!chosen || !lead) {
    throw new IntegrationError(
      "Integration blocked: no delegator has been explicitly chosen by the user for this project. Inherited file ownership or architect role does not grant push authority.",
    );
  }
  const isChosenPrimary = who === chosenLeadOf(manifest);
  const isChosenSecond = Boolean(secondLead && who === secondLead);
  if (!isChosenPrimary && !isChosenSecond) {
    const allowedSay = secondLead ? `${displayName(lead, manifest)} or ${displayName(secondLead, manifest)}` : displayName(lead, manifest);
    throw new IntegrationError(`Integration blocked: only the user-chosen delegator (${allowedSay}) or the user may integrate; caller is "${who}".`);
  }
  const model = wrongModel(manifest, who, ctx);
  if (model) {
    throw new IntegrationError(`Integration blocked: ${displayName(who, manifest)} is running ${model.running} instead of required ${model.wanted}.`);
  }
  if (isChosenPrimary) {
    const seat = activeLead(manifest, ctx);
    if (seat.name !== who) {
      throw new IntegrationError(`Integration blocked: ${displayName(who, manifest)} is not actively leading right now (${seat.reason ?? "inactive"}).`);
    }
  }
  return { actor: who, manifest };
}

function resolveCommit(cwd, ref) {
  const cleanRef = String(ref ?? "").trim();
  if (!cleanRef || cleanRef.startsWith("-")) return null;
  const r = tryGit(["rev-parse", "--verify", "--quiet", `${cleanRef}^{commit}`], cwd);
  return r.ok && SHA_RE.test(r.out) ? r.out : null;
}

function isAncestor(cwd, ancestor, descendant) {
  const r = tryGit(["merge-base", "--is-ancestor", ancestor, descendant], cwd);
  return r.ok;
}

function readRemoteBranchSha(cwd, remote, branch) {
  const r = tryGit(["ls-remote", "--heads", remote, `refs/heads/${branch}`], cwd);
  if (!r.ok) throw new IntegrationError(`Could not read remote "${remote}" for branch "${branch}": ${r.err || "ls-remote failed"}`);
  if (!r.out) return null;
  const line = r.out.split(/\r?\n/).find((l) => l.trim().endsWith(`refs/heads/${branch}`)) ?? r.out.split(/\r?\n/)[0];
  const sha = line?.trim().split(/\s+/)[0] ?? null;
  return sha && SHA_RE.test(sha) ? sha : null;
}

function latestDecisionOf(assignment, messages) {
  const delivery = assignment?.latestDelivery;
  if (!delivery) return null;
  const msg = messages
    .filter((m) => m.type === "review_decision" && (m.metadata?.deliveryId === delivery.deliveryId || m.metadata?.assignmentId === assignment.assignmentId))
    .at(-1);
  return {
    verdict: delivery.decision?.verdict ?? msg?.metadata?.verdict ?? null,
    by: String(delivery.decision?.by ?? msg?.sender ?? "").trim().toLowerCase() || null,
    sha: delivery.sha,
    deliveryId: delivery.deliveryId,
    decisionId: msg?.id ?? null,
  };
}

/**
 * Preview an integration candidate: repository, destination, expected remote SHA,
 * candidate SHA, all included tasks (supporting multi-task single-SHA commits),
 * independent review validation, and changed files.
 */
export function previewIntegration(
  ctx,
  { candidateRef = "HEAD", taskIds = null, remote = null, branch = null } = {},
) {
  const root = resolve(ctx.repoRoot);
  const manifest = loadTeam(ctx) ?? ctx.manifest ?? {};
  const target = readIntegrationTarget(ctx);
  const effectiveRemote = remote ?? target?.remote ?? "origin";
  const effectiveBranch = branch ?? target?.branch ?? null;
  const baseBranch = target?.baseBranch ?? manifest.defaultBranch ?? "main";

  const candidateSha = resolveCommit(root, candidateRef);
  if (!candidateSha) throw new IntegrationError(`Candidate commit "${candidateRef}" could not be resolved in ${root}.`);

  const baseSha =
    resolveCommit(root, `${effectiveRemote}/${baseBranch}`) ??
    resolveCommit(root, baseBranch);
  if (!baseSha) throw new IntegrationError(`Base branch "${baseBranch}" could not be resolved in ${root}.`);

  let remoteSha = null;
  let remoteUrl = null;
  const urlRes = tryGit(["remote", "get-url", effectiveRemote], root);
  if (urlRes.ok) remoteUrl = urlRes.out;
  if (effectiveBranch && remoteUrl) {
    const ls = tryGit(["ls-remote", "--heads", effectiveRemote, `refs/heads/${effectiveBranch}`], root);
    if (ls.ok && ls.out) remoteSha = ls.out.split(/\s+/)[0] || null;
  }

  const bus = ctx.bus ?? new MessageBus({ storageDir: messagesDir(ctx), persist: true, watch: false });
  const allAssignments = assignmentStates({ repoRoot: root, storageDir: messagesDir(ctx), manifest, messages: bus.messages });
  const active = allAssignments.filter((a) => !a.superseded);

  const wantedIds = Array.isArray(taskIds) && taskIds.length
    ? new Set(taskIds.map((id) => String(id).trim().toUpperCase()))
    : null;

  const matching = active.filter((a) => {
    if (wantedIds) return wantedIds.has(a.taskId);
    const sha = a.latestDelivery?.sha ? resolveCommit(root, a.latestDelivery.sha) : null;
    if (!sha) return false;
    return isAncestor(root, sha, candidateSha) && (!isAncestor(root, sha, baseSha) || sha === candidateSha);
  });

  const blockers = [];
  if (wantedIds) {
    for (const id of wantedIds) {
      if (!matching.some((a) => a.taskId === id)) blockers.push(`Task ${id} has no active assignment in this project.`);
    }
  }
  if (!matching.length) blockers.push("No tracked tasks match this candidate commit.");

  // Check for any unreviewed / rejected tracked deliveries that are ancestors of candidateSha above baseSha.
  for (const a of active) {
    const sha = a.latestDelivery?.sha ? resolveCommit(root, a.latestDelivery.sha) : null;
    if (!sha) continue;
    const inRange = isAncestor(root, sha, candidateSha) && (!isAncestor(root, sha, baseSha) || sha === candidateSha);
    if (!inRange) continue;
    if (!matching.includes(a)) matching.push(a);
  }

  // Dependency ordering: oldest assigned / topological order first.
  matching.sort((a, b) => String(a.assignedAt || "").localeCompare(String(b.assignedAt || "")));

  // Latest accepted assignment per taskId: used by the "taken back" rule below.
  // An assignment in state "cancelled" or "transferred" whose delivery is in the
  // candidate stops blocking only when a later accepted revision of the same task
  // holds the old delivery and is itself part of the candidate.
  const acceptedByTask = new Map();
  for (const a of allAssignments) {
    if (a.superseded) continue;
    const rev = latestDecisionOf(a, bus.messages);
    if ((a.state === "accepted" || a.state === "integrated" || rev?.verdict === "accepted") && a.latestDelivery?.sha) {
      const acceptedSha = resolveCommit(root, rev?.sha ?? a.latestDelivery.sha);
      const existing = acceptedByTask.get(a.taskId);
      if (!acceptedSha || !existing || String(a.assignedAt || "") > String(existing.assignedAt || "")) {
        acceptedByTask.set(a.taskId, { ...a, acceptedSha });
      }
    }
  }

  const tasks = [];
  for (const a of matching) {
    // A taken-back assignment (cancelled/transferred) stops blocking only when a later
    // accepted revision of the same task holds the old delivery and is part of the candidate.
    if (a.state === "cancelled" || a.state === "transferred") {
      const oldSha = a.latestDelivery?.sha ? resolveCommit(root, a.latestDelivery.sha) : null;
      const later = acceptedByTask.get(a.taskId);
      if (later && oldSha && later.acceptedSha
        && isAncestor(root, oldSha, later.acceptedSha)
        && isAncestor(root, later.acceptedSha, candidateSha)) {
        continue; // covered by the later accepted revision: not in tasks or blockers
      }
      blockers.push(`Task ${a.taskId}: ${a.agent}'s delivery ${oldSha ?? "none"} was taken back, and nothing later of this task is accepted.`);
      const rev = latestDecisionOf(a, bus.messages);
      tasks.push({
        taskId: a.taskId,
        assignmentId: a.assignmentId,
        owner: a.agent,
        deliveryId: rev?.deliveryId ?? null,
        decisionId: rev?.decisionId ?? null,
        reviewedBy: rev?.by ?? null,
        verdict: rev?.verdict ?? null,
        sha: rev?.sha ? resolveCommit(root, rev.sha) : null,
      });
      continue;
    }

    const rev = latestDecisionOf(a, bus.messages);
    const resolvedDeliverySha = rev?.sha ? resolveCommit(root, rev.sha) : null;
    const selfReviewed = Boolean(rev?.by && rev.by === a.agent);
    const accepted = a.state === "accepted" || a.state === "integrated" || rev?.verdict === "accepted";
    const inCandidate = Boolean(resolvedDeliverySha && isAncestor(root, resolvedDeliverySha, candidateSha));
    if (!accepted) blockers.push(`Task ${a.taskId} (${a.agent}) is "${a.state}", not accepted.`);
    if (selfReviewed) blockers.push(`Task ${a.taskId} was self-reviewed by ${a.agent}; an independent reviewer is required.`);
    if (!rev?.by) blockers.push(`Task ${a.taskId} has no recorded reviewer.`);
    if (!inCandidate) blockers.push(`Task ${a.taskId} delivery (${rev?.sha ?? "none"}) is not an ancestor of candidate ${candidateSha.slice(0, 7)}.`);
    tasks.push({
      taskId: a.taskId,
      assignmentId: a.assignmentId,
      owner: a.agent,
      deliveryId: rev?.deliveryId ?? null,
      decisionId: rev?.decisionId ?? null,
      reviewedBy: rev?.by ?? null,
      verdict: rev?.verdict ?? null,
      sha: resolvedDeliverySha ?? rev?.sha ?? null,
    });
  }

  const compareFrom = remoteSha ?? baseSha;
  const changedRes = tryGit(["diff", "--name-only", "-z", `${compareFrom}..${candidateSha}`], root);
  const changedFiles = changedRes.ok ? changedRes.out.split("\0").filter(Boolean) : [];
  const fastForward = remoteSha ? isAncestor(root, remoteSha, candidateSha) : isAncestor(root, baseSha, candidateSha);
  if (!fastForward) {
    blockers.push(
      remoteSha
        ? `Candidate ${candidateSha.slice(0, 7)} is not a fast-forward from ${effectiveRemote}/${effectiveBranch} (${remoteSha.slice(0, 7)}).`
        : `Candidate ${candidateSha.slice(0, 7)} does not descend from agreed base ${baseBranch} (${baseSha.slice(0, 7)}).`,
    );
  }

  const destinationAllowed = Boolean(target?.enabled && effectiveBranch && !isProtectedBranch(effectiveBranch, manifest));
  return {
    repoRoot: root,
    remote: effectiveRemote,
    remoteUrl,
    branch: effectiveBranch,
    baseBranch,
    baseSha,
    remoteSha,
    candidateSha,
    fastForward,
    destinationAllowed,
    changedFiles,
    tasks,
    readyToPush: destinationAllowed && blockers.length === 0,
    blockers,
  };
}

/**
 * Verify a candidate commit in an isolated temporary detached worktree without
 * touching the active checkout's index or working files.
 */
export function verifyCandidateInIsolation(ctx, { candidateRef = "HEAD", baseRef = null, testCommand = null } = {}) {
  const root = resolve(ctx.repoRoot);
  const candidateSha = resolveCommit(root, candidateRef);
  if (!candidateSha) throw new IntegrationError(`Unknown candidate commit "${candidateRef}".`);
  if (baseRef) {
    const baseSha = resolveCommit(root, baseRef);
    if (!baseSha) throw new IntegrationError(`Unknown base ref "${baseRef}".`);
    const mergeCheck = tryGit(["merge-tree", "--write-tree", "--name-only", baseSha, candidateSha], root);
    if (!mergeCheck.ok && !/unknown option|usage:\s*git merge-tree/i.test(mergeCheck.err)) {
      throw new IntegrationError(`Candidate ${candidateSha.slice(0, 7)} conflicts with ${baseRef}: ${mergeCheck.out || mergeCheck.err}`);
    }
  }

  const tempDir = mkdtempSync(join(tmpdir(), "delegator-candidate-"));
  const added = tryGit(["worktree", "add", "--detach", "-q", tempDir, candidateSha], root);
  if (!added.ok) {
    rmSync(tempDir, { recursive: true, force: true });
    throw new IntegrationError(`Could not create isolated verification worktree: ${added.err}`);
  }
  try {
    if (testCommand) {
      execFileSync(process.platform === "win32" ? "cmd.exe" : "/bin/sh", process.platform === "win32" ? ["/d", "/s", "/c", testCommand] : ["-c", testCommand], {
        cwd: tempDir,
        encoding: "utf8",
        windowsHide: true,
        timeout: 180_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
    return { verified: true, candidateSha, isolatedDir: tempDir, testCommand: testCommand ?? null };
  } catch (err) {
    throw new IntegrationError(`Isolated verification failed on ${candidateSha.slice(0, 7)}: ${String(err?.stderr || err?.stdout || err?.message).trim().slice(0, 500)}`);
  } finally {
    tryGit(["worktree", "remove", "--force", tempDir], root);
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Push a verified candidate commit to the sole user-approved development branch,
 * rechecking authority and remote state immediately beforehand and confirming
 * the remote SHA independently afterward.
 *
 * `pushTransport` is injectable for simulating interrupted network drops in tests.
 */
export function pushVerifiedCandidate(
  ctx,
  {
    agent,
    repoRoot = ctx.repoRoot,
    candidateRef = "HEAD",
    taskIds = null,
    expectedRemoteSha = undefined,
    testCommand = null,
    verifyIsolation = true,
    pushTransport = null,
  } = {},
) {
  if (!sameRepoPath(repoRoot, ctx.repoRoot)) {
    throw new IntegrationError(`Project root mismatch: expected ${resolve(ctx.repoRoot)}, got ${resolve(repoRoot)}.`);
  }

  // 1. Recheck user-granted delegator authority right now.
  const { actor, manifest } = assertIntegrationAuthority(ctx, agent);

  // 2. Recheck approved destination; missing or protected target blocks push and NEVER falls back to main.
  const target = readIntegrationTarget(ctx);
  if (!target?.enabled || !target?.branch) {
    throw new IntegrationError("Push blocked: no approved development branch is configured for this project.");
  }
  if (isProtectedBranch(target.branch, manifest)) {
    throw new IntegrationError(`Push blocked: "${target.branch}" is protected (${manifest.defaultBranch || "main"} / release).`);
  }
  if (target.repoRoot && !sameRepoPath(target.repoRoot, ctx.repoRoot)) {
    throw new IntegrationError("Push blocked: integration target belongs to a different project folder.");
  }
  const urlNow = tryGit(["remote", "get-url", target.remote], ctx.repoRoot);
  if (!urlNow.ok) throw new IntegrationError(`Push blocked: remote "${target.remote}" is not configured.`);
  if (target.repoUrl && urlNow.out !== target.repoUrl) {
    throw new IntegrationError(`Push blocked: remote "${target.remote}" URL changed from "${target.repoUrl}" to "${urlNow.out}".`);
  }

  // 3. Preview tasks, reviews, ancestry, and fast-forward safety.
  const preview = previewIntegration(ctx, {
    candidateRef,
    taskIds,
    remote: target.remote,
    branch: target.branch,
  });
  if (preview.blockers.length) {
    throw new IntegrationError(`Push blocked:\n- ${preview.blockers.join("\n- ")}`);
  }

  // 4. Isolated candidate verification before touching the remote.
  if (verifyIsolation) {
    verifyCandidateInIsolation(ctx, {
      candidateRef: preview.candidateSha,
      baseRef: preview.remoteSha ?? preview.baseSha,
      testCommand,
    });
  }

  // 5. Re-read remote state immediately before push to catch concurrent drift.
  const beforeRemoteSha = readRemoteBranchSha(ctx.repoRoot, target.remote, target.branch);
  if (expectedRemoteSha !== undefined && beforeRemoteSha !== expectedRemoteSha) {
    throw new IntegrationError(
      `Push stopped: remote ${target.remote}/${target.branch} moved unexpectedly (expected ${expectedRemoteSha ?? "absent"}, observed ${beforeRemoteSha ?? "absent"}).`,
    );
  }
  if (beforeRemoteSha && !isAncestor(ctx.repoRoot, beforeRemoteSha, preview.candidateSha)) {
    throw new IntegrationError(
      `Push stopped: remote ${target.remote}/${target.branch} at ${beforeRemoteSha.slice(0, 7)} is not an ancestor of ${preview.candidateSha.slice(0, 7)} (fast-forward only).`,
    );
  }
  if (beforeRemoteSha === preview.candidateSha) {
    return recordVerifiedPush(ctx, { actor, target, preview, beforeRemoteSha, observedRemoteSha: beforeRemoteSha, alreadyOnRemote: true });
  }

  // 6.Recheck authority one final time immediately before network write.
  assertIntegrationAuthority(ctx, agent);

  const refspec = `${preview.candidateSha}:refs/heads/${target.branch}`;
  let pushError = null;
  try {
    if (pushTransport) {
      pushTransport({ cwd: ctx.repoRoot, remote: target.remote, branch: target.branch, candidateSha: preview.candidateSha, refspec });
    } else {
      runGit(["push", target.remote, refspec], ctx.repoRoot, { timeout: 60_000 });
    }
  } catch (err) {
    pushError = err;
  }

  // 7. Always read the remote independently before retrying or claiming success/failure.
  const observedRemoteSha = readRemoteBranchSha(ctx.repoRoot, target.remote, target.branch);
  if (observedRemoteSha !== preview.candidateSha) {
    const detail = pushError ? String(pushError?.stderr || pushError?.message || pushError).trim() : "remote ref did not advance to candidate commit";
    throw new IntegrationError(
      `Push did not complete: expected ${target.remote}/${target.branch} at ${preview.candidateSha.slice(0, 7)}, observed ${observedRemoteSha ? observedRemoteSha.slice(0, 7) : "absent"}. (${detail})`,
    );
  }

  return recordVerifiedPush(ctx, {
    actor,
    target,
    preview,
    beforeRemoteSha,
    observedRemoteSha,
    recoveredAfterDrop: Boolean(pushError),
  });
}

function recordVerifiedPush(ctx, { actor, target, preview, beforeRemoteSha, observedRemoteSha, alreadyOnRemote = false, recoveredAfterDrop = false }) {
  const at = new Date(stamp()).toISOString();
  const recordsDir = join(stateDir(ctx), "integrations");
  const outcomes = preview.tasks.map((t) => {
    const key = `${t.assignmentId}_${target.branch.replace(/[^A-Za-z0-9_.-]/g, "-")}_${preview.candidateSha.slice(0, 12)}`;
    const receiptRecorded = createOnce(join(recordsDir, `${key}.json`), {
      assignmentId: t.assignmentId,
      taskId: t.taskId,
      owner: t.owner,
      by: actor,
      remote: target.remote,
      branch: target.branch,
      beforeRemoteSha,
      observedRemoteSha,
      reviewedBy: t.reviewedBy,
      decisionId: t.decisionId,
      at,
    });
    return {
      ...t,
      integratedOn: `${target.remote}/${target.branch}`,
      beforeRemoteSha,
      observedRemoteSha,
      receiptRecorded: receiptRecorded || alreadyOnRemote,
    };
  });

  const ledger = readIntegrationLedger(ctx);
  const entry = {
    id: `int_${Date.now()}_${preview.candidateSha.slice(0, 8)}`,
    at,
    by: actor,
    remote: target.remote,
    remoteUrl: preview.remoteUrl,
    branch: target.branch,
    beforeRemoteSha,
    observedRemoteSha,
    candidateSha: preview.candidateSha,
    alreadyOnRemote,
    recoveredAfterDrop,
    tasks: outcomes,
  };
  ledger.entries.push(entry);
  writeJson(ledgerFile(ctx), ledger);
  const bus = ctx.bus ?? new MessageBus({ storageDir: messagesDir(ctx), persist: true, watch: false });
  bus.publish({
    sender: "delegator",
    receiver: "all",
    role: "system",
    type: "system_event",
    content: `Verified integration on ${target.remote}/${target.branch} @ ${observedRemoteSha.slice(0, 7)} (${outcomes.map((o) => o.taskId).join(", ")}).`,
    metadata: {
      chat: "everyone",
      kind: "integration",
      remote: target.remote,
      branch: target.branch,
      beforeRemoteSha,
      observedRemoteSha,
      taskIds: outcomes.map((o) => o.taskId),
      to: [],
    },
  });
  keepOutOfGit(stateDir(ctx));
  ensureGitExcluded(ctx.repoRoot);
  return entry;
}
