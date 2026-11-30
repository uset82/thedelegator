/**
 * TheDelegator Live Board, Multi-Worktree Git Inspector & Inbox Cursor Tracker
 *
 * Zero dependencies. Derives ground-truth agent status from three local sources:
 *   1. Git worktrees (branch, HEAD, dirty files, commits ahead of integration)
 *   2. Persisted message log (.delegator/messages/*.json)
 *   3. Per-agent read cursors (.delegator/cursors/<agent>.json)
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { buildTaskLedger } from "./tasks.mjs";
import { buildTelemetrySnapshot } from "./telemetry.mjs";

export const SECRET_PATTERN =
  /sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_|postgres(?:ql)?:\/\/|npg_[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY|xox[abpr]-|AKIA[0-9A-Z]{16}/;

const SAFE_SHA = /^[0-9a-f]{4,40}$/i;
const MAX_DIFF_CHARS = 64_000;

export function containsSecret(text) {
  return SECRET_PATTERN.test(String(text ?? ""));
}

export function resolveArchitectName(manifest = {}) {
  if (manifest.shared?.owner) return manifest.shared.owner;
  const found = Object.entries(manifest.agents || {}).find(([, a]) => a?.role === "architect");
  return found ? found[0] : "antigravity";
}

function runGit(args, cwd) {
  if (!cwd || !existsSync(cwd)) return null;
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return null;
  }
}

// Shared by every checker: commits known to be integrated, and "not yet" per branch head.
const INTEGRATED = new Set();
const NOT_YET = new Set();

/**
 * (commit) => integration ref | null: is this commit on the integration branch?
 * Asked of git in whichever worktree knows it; answers are cached per checker.
 * This is the only thing allowed to call a task "merged" on its own.
 */
export function integrationCheck(manifest = {}, repoRoot = process.cwd()) {
  const ref = manifest.integrationBranch || manifest.defaultBranch || "main";
  let dirs = null;
  let refHead;
  return (sha) => {
    const commit = String(sha || "").trim().toLowerCase();
    if (!SAFE_SHA.test(commit)) return null;
    // Once on the branch, a commit stays there: remembered for good. A "not yet"
    // is remembered only until the branch moves. The board asks every few
    // seconds; git is asked once per commit per branch head.
    const yesKey = `${repoRoot}|${ref}|${commit}`;
    if (INTEGRATED.has(yesKey)) return ref;
    dirs ??= findCandidateGitDirs(manifest, repoRoot);
    if (refHead === undefined) refHead = dirs.map((cwd) => runGit(["rev-parse", "--verify", "--quiet", ref], cwd)).find(Boolean) || null;
    if (!refHead) return null;
    const noKey = `${yesKey}|${refHead}`;
    if (NOT_YET.has(noKey)) return null;
    const found = dirs.some((cwd) => runGit(["merge-base", "--is-ancestor", commit, ref], cwd) !== null);
    if (found) INTEGRATED.add(yesKey);
    else {
      if (NOT_YET.size > 5000) NOT_YET.clear();
      NOT_YET.add(noKey);
    }
    return found ? ref : null;
  };
}

function isGitWorktree(cwd) {
  return runGit(["rev-parse", "--is-inside-work-tree"], cwd) === "true";
}

export function resolveAgentWorktree(agentName, agent = {}, manifest = {}, repoRoot = process.cwd()) {
  if (agent.worktree && agent.worktree !== ".") {
    return resolve(repoRoot, manifest.worktreeRoot ?? "..", agent.worktree);
  }
  return repoRoot;
}

export function findCandidateGitDirs(manifest = {}, repoRoot = process.cwd()) {
  const dirs = new Set();
  if (repoRoot) dirs.add(repoRoot);
  for (const [name, agent] of Object.entries(manifest.agents || {})) {
    dirs.add(resolveAgentWorktree(name, agent, manifest, repoRoot));
    if (agent?.extraWorktrees && Array.isArray(agent.extraWorktrees)) {
      for (const extra of agent.extraWorktrees) {
        dirs.add(resolve(repoRoot, manifest.worktreeRoot ?? "..", extra));
      }
    }
  }
  return [...dirs].filter((d) => existsSync(d) && isGitWorktree(d));
}

function resolveBaseRef(cwd, baseBranch) {
  if (!baseBranch) return null;
  const candidates = [baseBranch, `origin/${baseBranch}`];
  for (const ref of candidates) {
    if (runGit(["rev-parse", "--verify", "--quiet", ref], cwd)) return ref;
  }
  return null;
}

function checkBranchMergeability(worktreePath, baseRef) {
  if (!worktreePath || !baseRef) return { checked: false, mergeable: null, conflicts: [] };
  try {
    execFileSync("git", ["merge-tree", "--write-tree", "--name-only", baseRef, "HEAD"], {
      cwd: worktreePath,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { checked: true, mergeable: true, conflicts: [] };
  } catch (err) {
    const stdout = String(err?.stdout || "");
    const stderr = String(err?.stderr || "");
    const out = `${stdout}\n${stderr}`;
    // Git < 2.38 does not support --write-tree; fallback cleanly to 3-way merge-tree
    if (/unknown option|usage:\s*git merge-tree/i.test(out)) {
      const mb = runGit(["merge-base", baseRef, "HEAD"], worktreePath);
      if (!mb) return { checked: false, mergeable: null, conflicts: [] };
      const legacy = runGit(["merge-tree", mb, baseRef, "HEAD"], worktreePath) || "";
      const hasConflict = legacy.includes("<<<<<<<");
      return { checked: true, mergeable: !hasConflict, conflicts: hasConflict ? ["conflict detected"] : [] };
    }
    const conflicts = [];
    // With --write-tree --name-only, lines after the tree OID up to the first blank line are conflicted paths
    const stdoutLines = stdout.split(/\r?\n/);
    if (stdoutLines.length > 1 && /^[0-9a-f]{40}$/i.test(stdoutLines[0].trim())) {
      for (let i = 1; i < stdoutLines.length; i++) {
        const line = stdoutLines[i].trim();
        if (!line) break;
        if (!line.startsWith("CONFLICT ") && !line.startsWith("Auto-merging ")) conflicts.push(line);
      }
    }
    for (const line of out.split(/\r?\n/)) {
      const m = /CONFLICT \([^)]+\): .* in (.+)$/.exec(line.trim());
      if (m) conflicts.push(m[1].trim());
    }
    return { checked: true, mergeable: false, conflicts: [...new Set(conflicts)].slice(0, 8) };
  }
}

function parseShortStat(statLine = "") {
  const files = /(\d+)\s+file/.exec(statLine);
  const ins = /(\d+)\s+insertion/.exec(statLine);
  const del = /(\d+)\s+deletion/.exec(statLine);
  return {
    filesChanged: files ? Number(files[1]) : 0,
    insertions: ins ? Number(ins[1]) : 0,
    deletions: del ? Number(del[1]) : 0,
  };
}

export function inspectWorktreeGit(worktreePath, integrationBranch = "main") {
  const exists = Boolean(worktreePath && existsSync(worktreePath));
  if (!exists || !isGitWorktree(worktreePath)) {
    return {
      path: worktreePath,
      exists,
      isGit: false,
      branch: null,
      headSha: null,
      headSubject: null,
      lastCommitAt: null,
      dirtyCount: 0,
      dirtyFiles: [],
      baseRef: null,
      aheadCount: 0,
      behindCount: 0,
      unmergedCommits: [],
      mergeability: { checked: false, mergeable: null, conflicts: [] },
      velocity: { commits24h: 0, filesChanged: 0, insertions: 0, deletions: 0 },
    };
  }

  const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"], worktreePath);
  const headSha = runGit(["rev-parse", "--short", "HEAD"], worktreePath);
  const headSubject = runGit(["log", "-1", "--format=%s", "HEAD"], worktreePath);
  const lastCommitAt = runGit(["log", "-1", "--format=%cI", "HEAD"], worktreePath);

  const porcelain = runGit(["status", "--porcelain"], worktreePath) || "";
  const dirtyFiles = porcelain
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const baseRef = resolveBaseRef(worktreePath, integrationBranch);
  let aheadCount = 0;
  let behindCount = 0;
  let unmergedCommits = [];
  let mergeability = { checked: false, mergeable: null, conflicts: [] };

  if (baseRef && branch !== baseRef) {
    const counts = runGit(["rev-list", "--left-right", "--count", `${baseRef}...HEAD`], worktreePath);
    if (counts) {
      const [behind, ahead] = counts.split(/\s+/).map((n) => Number.parseInt(n, 10) || 0);
      behindCount = behind;
      aheadCount = ahead;
    }
    if (aheadCount > 0) {
      const rawLog = runGit(["log", "--oneline", "-n", "10", `${baseRef}..HEAD`], worktreePath) || "";
      unmergedCommits = rawLog
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const sp = line.indexOf(" ");
          return sp > 0 ? { sha: line.slice(0, sp), subject: line.slice(sp + 1) } : { sha: line, subject: "" };
        });
      mergeability = checkBranchMergeability(worktreePath, baseRef);
    }
  }

  const commits24h = Number.parseInt(runGit(["rev-list", "--count", "--since=24 hours ago", "--no-merges", "HEAD"], worktreePath) || "0", 10) || 0;
  const statRaw =
    aheadCount > 0 && baseRef
      ? runGit(["diff", "--shortstat", `${baseRef}...HEAD`], worktreePath) || ""
      : runGit(["show", "--shortstat", "--format=", "HEAD"], worktreePath) || "";
  const velocity = { commits24h, ...parseShortStat(statRaw) };

  return {
    path: worktreePath,
    exists: true,
    isGit: true,
    branch,
    headSha,
    headSubject,
    lastCommitAt,
    dirtyCount: dirtyFiles.length,
    dirtyFiles: dirtyFiles.slice(0, 12),
    baseRef,
    aheadCount,
    behindCount,
    unmergedCommits,
    mergeability,
    velocity,
  };
}

function resolveCursorsDir(repoRoot, storageDir) {
  if (storageDir) return join(dirname(storageDir), "cursors");
  return join(repoRoot, ".delegator", "cursors");
}

function resolveMessagesDir(repoRoot, storageDir) {
  return storageDir || join(repoRoot, ".delegator", "messages");
}

export function extractTaskId(content = "") {
  const head = String(content).slice(0, 240);
  const match =
    /(?:^|\b|#\s*)([A-Z]{1,3}\d+[a-z]?)(?:\s*[—:–-]|(?:\s+(?:rework|review_request|aprob|listo|tomad|hecho|[0-9a-f]{7})))/im.exec(
      head,
    ) || /\b([A-Z]{1,2}\d+[a-z]?)\b/.exec(head);
  return match ? match[1] : null;
}

export function extractCommitSha(msg = {}) {
  if (msg.metadata?.commit && SAFE_SHA.test(msg.metadata.commit)) {
    return msg.metadata.commit.slice(0, 7);
  }
  const head = String(msg.content || "").slice(0, 400);
  const m =
    /(?:commit|@|rework|C\d+|CL\d+|D\d+|A\d+)\s+`?([0-9a-f]{7,12})`?/i.exec(head) ||
    /`([0-9a-f]{7,12})`/.exec(head);
  return m ? m[1].slice(0, 7) : null;
}

function previewText(content = "", maxLen = 110) {
  const clean = String(content)
    .replace(/^#+\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

export function readAgentCursors({ repoRoot, storageDir, agentNames = [] }) {
  const messagesDir = resolveMessagesDir(repoRoot, storageDir);
  const cursorsDir = resolveCursorsDir(repoRoot, storageDir);
  const allNames = [...new Set([...agentNames, "human"])];

  let files = [];
  if (existsSync(messagesDir)) {
    try {
      files = readdirSync(messagesDir)
        .filter((f) => f.endsWith(".json"))
        .sort();
    } catch {
      files = [];
    }
  }

  const parsedCache = new Map();
  const readMsg = (file) => {
    if (parsedCache.has(file)) return parsedCache.get(file);
    try {
      const m = JSON.parse(readFileSync(join(messagesDir, file), "utf8"));
      parsedCache.set(file, m);
      return m;
    } catch {
      parsedCache.set(file, null);
      return null;
    }
  };

  const result = {};
  for (const agent of allNames) {
    const cursorPath = join(cursorsDir, `${agent}.json`);
    let last = "";
    if (existsSync(cursorPath)) {
      try {
        last = JSON.parse(readFileSync(cursorPath, "utf8")).last ?? "";
      } catch {
        last = "";
      }
    }

    const freshFiles = files.filter((f) => f > last);
    const unreadItems = [];
    for (const file of freshFiles) {
      const m = readMsg(file);
      if (!m || typeof m.sender !== "string" || typeof m.receiver !== "string") continue;
      const me = agent.toLowerCase();
      const from = m.sender.toLowerCase();
      const to = m.receiver.toLowerCase();
      if (from !== me && (to === me || to === "all" || to === "*")) {
        unreadItems.push({
          id: m.id,
          file,
          sender: m.sender,
          receiver: m.receiver,
          type: m.type || "progress_report",
          timestamp: m.timestamp,
          preview: previewText(m.content, 90),
        });
      }
    }

    result[agent] = {
      lastCursor: last || null,
      latestFile: files.at(-1) || null,
      unreadCount: unreadItems.length,
      unreadItems: unreadItems.slice(-5),
    };
  }

  return result;
}

/**
 * Move an agent's read cursor. With `upTo` (a message file name), only up to
 * that message — what the reader actually saw; without it, to the newest file.
 */
export function markAgentCursorRead({ repoRoot, storageDir, agentName, upTo = null }) {
  const clean = String(agentName || "").trim().toLowerCase();
  if (!clean) throw new Error("Missing agentName");
  const messagesDir = resolveMessagesDir(repoRoot, storageDir);
  const cursorsDir = resolveCursorsDir(repoRoot, storageDir);
  mkdirSync(cursorsDir, { recursive: true });

  const files = existsSync(messagesDir)
    ? readdirSync(messagesDir)
        .filter((f) => f.endsWith(".json"))
        .sort()
    : [];
  const last = upTo ? String(upTo) : files.at(-1) || "";
  writeFileSync(join(cursorsDir, `${clean}.json`), JSON.stringify({ last }, null, 2), "utf8");
  return { agent: clean, last, unreadCount: 0 };
}

function decisionRequestsRework(content = "") {
  const text = String(content || "");
  const hasApproval = /\b(aprobad[oa]s?|fusionad[oa]s?|approved|merged)\b/i.test(text);
  const hasRework = /\b(cambios solicitados|changes requested|rework|falta|rechazad[oa]?|falso verde|reentrega|corrige|ajusta)\b/i.test(
    text,
  );
  // A broadcast approval ("C8 y C9 aprobadas... atento a la reentrega de D7") is still an approval,
  // unless it explicitly rejects/asks changes for the reviewed item without approving it.
  if (hasApproval && !/\b(cambios solicitados|changes requested|rechazad[oa]?|falso verde)\b/i.test(text)) {
    return false;
  }
  return hasRework;
}

function decisionResolvesReview(decisionMsg, reviewMsg) {
  const target = String(decisionMsg.receiver || "").toLowerCase();
  const reviewer = String(decisionMsg.sender || "").toLowerCase();
  const author = String(reviewMsg.sender || "").toLowerCase();
  if (reviewer === author) return false;
  if (target === author) return true;

  const text = String(decisionMsg.content || "").toLowerCase();
  if (text.includes(author)) return true;
  if (reviewMsg.taskId && new RegExp(`\\b${reviewMsg.taskId.toLowerCase()}\\b`).test(text)) return true;
  if (reviewMsg.commit && text.includes(reviewMsg.commit.toLowerCase())) return true;
  return false;
}

export function deriveAgentLifecycle({ messages = [], agentNames = [], architectName = "antigravity", agentConfigs = {} }) {
  const agents = {};
  const isCoLead = (name) => name !== architectName && agentConfigs[name]?.role === "reviewer";
  for (const name of agentNames) {
    agents[name] = {
      status: name === architectName ? "lead" : isCoLead(name) ? "colead" : "idle",
      statusLabel: name === architectName ? "Boss / Integrator" : isCoLead(name) ? "Co-Lead / Reviewer" : "Idle",
      currentTask: null,
      lastActivityAt: null,
      lastMessage: null,
      openReviews: [],
      stats: { claims: 0, reviewsSubmitted: 0, decisionsReceived: 0, questions: 0, assigned: 0 },
    };
  }

  const openReviews = [];
  const openQuestions = [];

  for (const msg of messages) {
    const sender = String(msg.sender || "").toLowerCase();
    const receiver = String(msg.receiver || "").toLowerCase();
    const type = msg.type || "progress_report";
    const taskId = extractTaskId(msg.content);
    const commit = extractCommitSha(msg);

    if (agents[sender]) {
      agents[sender].lastActivityAt = msg.timestamp;
      agents[sender].lastMessage = {
        id: msg.id,
        sender,
        receiver,
        type,
        timestamp: msg.timestamp,
        taskId,
        branch: msg.metadata?.branch || null,
        commit,
        preview: previewText(msg.content),
      };
      if (taskId) agents[sender].currentTask = taskId;
    }

    if (type === "task_assign" && agents[receiver]) {
      agents[receiver].stats.assigned += 1;
      if (taskId) agents[receiver].currentTask = taskId;
      if (receiver !== architectName && agents[receiver].status === "idle") {
        agents[receiver].status = "assigned";
        agents[receiver].statusLabel = taskId ? `Assigned ${taskId}` : "Task Assigned";
      }
    }

    if (type === "task_claim" && agents[sender]) {
      agents[sender].stats.claims += 1;
      if (sender !== architectName) {
        agents[sender].status = "working";
        agents[sender].statusLabel = taskId ? `Working on ${taskId}` : "Working";
      }
    }

    if (type === "progress_report" && agents[sender] && sender !== architectName && !isCoLead(sender)) {
      const idleSignal = /^\s*sin tareas\b/i.test(msg.content || "");
      if (idleSignal && agents[sender].openReviews.length === 0) {
        agents[sender].status = "idle";
        agents[sender].statusLabel = "Idle · Ready";
      } else if (agents[sender].status !== "needs_review") {
        agents[sender].status = "working";
        agents[sender].statusLabel = taskId ? `In progress (${taskId})` : "In progress";
      }
    }

    if (type === "review_request") {
      const item = {
        id: msg.id,
        sender,
        receiver,
        taskId,
        branch: msg.metadata?.branch || null,
        commit,
        timestamp: msg.timestamp,
        preview: previewText(msg.content, 120),
      };
      openReviews.push(item);
      if (agents[sender]) {
        agents[sender].stats.reviewsSubmitted += 1;
        agents[sender].openReviews.push(item);
        if (sender !== architectName) {
          agents[sender].status = "needs_review";
          agents[sender].statusLabel = `Review pending${taskId ? `: ${taskId}` : ""}${commit ? ` @ ${commit}` : ""}`;
        }
      }
    }

    if (type === "review_decision") {
      for (let i = openReviews.length - 1; i >= 0; i--) {
        if (decisionResolvesReview(msg, openReviews[i])) {
          const resolved = openReviews.splice(i, 1)[0];
          const owner = agents[resolved.sender];
          if (owner) {
            owner.stats.decisionsReceived += 1;
            owner.openReviews = owner.openReviews.filter((r) => r.id !== resolved.id);
            if (owner.openReviews.length === 0 && resolved.sender !== architectName) {
              const askedChanges = decisionRequestsRework(msg.content);
              owner.status = askedChanges ? "working" : "idle";
              owner.statusLabel = askedChanges
                ? `Rework requested${resolved.taskId ? ` (${resolved.taskId})` : ""}`
                : `Approved${resolved.taskId ? ` (${resolved.taskId})` : ""}`;
            }
          }
        }
      }
    }

    if (type === "question") {
      const q = {
        id: msg.id,
        sender,
        receiver,
        taskId,
        timestamp: msg.timestamp,
        preview: previewText(msg.content, 120),
      };
      openQuestions.push(q);
      if (agents[sender]) {
        agents[sender].stats.questions += 1;
        if (sender !== architectName && agents[sender].status !== "needs_review") {
          agents[sender].status = "blocked";
          agents[sender].statusLabel = "Waiting on answer";
        }
      }
    } else {
      // Any direct reply to an agent with an open question clears its question block.
      for (let i = openQuestions.length - 1; i >= 0; i--) {
        const q = openQuestions[i];
        if (sender !== q.sender && (receiver === q.sender || receiver === "all")) {
          openQuestions.splice(i, 1);
          if (agents[q.sender] && agents[q.sender].status === "blocked") {
            agents[q.sender].status = "idle";
            agents[q.sender].statusLabel = "Answered";
          }
        }
      }
    }
  }

  if (agents[architectName]) {
    agents[architectName].status = openReviews.length > 0 ? "reviews_waiting" : "lead";
    agents[architectName].statusLabel =
      openReviews.length > 0
        ? `Boss · ${openReviews.length} review(s) waiting`
        : "Boss · All clear";
  }
  for (const name of agentNames) {
    if (isCoLead(name) && agents[name].openReviews.length === 0 && agents[name].status !== "working" && agents[name].status !== "assigned") {
      agents[name].status = openReviews.length > 0 ? "reviews_waiting" : "colead";
      agents[name].statusLabel =
        openReviews.length > 0 ? `Co-Lead · ${openReviews.length} review(s)` : "Co-Lead · Ready";
    }
  }

  return {
    agents,
    pendingReviews: openReviews,
    openQuestions,
  };
}

export function buildBoardSnapshot({ orchestrator, logCollector = null }) {
  const manifest = orchestrator.manifest || {};
  const repoRoot = orchestrator.repoRoot || process.cwd();
  const storageDir = orchestrator.bus?.storageDir || null;
  const architect = resolveArchitectName(manifest);
  const integrationBranch = manifest.integrationBranch || manifest.defaultBranch || "main";
  const agentEntries = Object.entries(manifest.agents || {});
  const agentNames = agentEntries.map(([name]) => name);

  const messages = orchestrator.bus ? orchestrator.bus.getHistory({ limit: 1000 }) : [];
  const cursors = readAgentCursors({ repoRoot, storageDir, agentNames });
  const lifecycle = deriveAgentLifecycle({
    messages,
    agentNames,
    architectName: architect,
    agentConfigs: manifest.agents || {},
  });
  const taskLedger = buildTaskLedger({
    repoRoot,
    storageDir,
    messages,
    agentNames,
    architectName: architect,
    isIntegrated: integrationCheck(manifest, repoRoot),
  });

  const gitByAgent = {};
  let unmergedCommitCount = 0;

  for (const [name, cfg] of agentEntries) {
    const wtPath = resolveAgentWorktree(name, cfg, manifest, repoRoot);
    const git = inspectWorktreeGit(wtPath, integrationBranch);
    gitByAgent[name] = git;
    if (name !== architect) unmergedCommitCount += git.aheadCount;
  }

  const telemetry = buildTelemetrySnapshot({
    repoRoot,
    storageDir,
    agentNames,
    extraSamplesByAgent: logCollector ? logCollector.collect() : {},
    gitByAgent,
  });

  const agents = {};
  for (const [name, cfg] of agentEntries) {
    agents[name] = {
      name,
      ...cfg,
      isArchitect: name === architect || cfg.role === "architect",
      isCoLead: name !== architect && cfg.role === "reviewer",
      git: gitByAgent[name],
      inbox: cursors[name] || { lastCursor: null, latestFile: null, unreadCount: 0, unreadItems: [] },
      lifecycle: lifecycle.agents[name] || {
        status: "idle",
        statusLabel: "Idle",
        currentTask: null,
        lastActivityAt: null,
        lastMessage: null,
        openReviews: [],
        stats: {},
      },
      quality: taskLedger.qualityByAgent[name] || {
        totalTasks: 0,
        mergedCount: 0,
        activeCount: 0,
        needsReviewCount: 0,
        reworkCount: 0,
        reviewRoundsTotal: 0,
        firstPassRate: null,
        avgCycleTimeMs: null,
      },
      telemetry: telemetry.agents[name] || null,
    };
  }

  // Attach mergeability info onto each pending review for instant UI badges
  const enrichedPendingReviews = lifecycle.pendingReviews.map((r) => ({
    ...r,
    mergeability: gitByAgent[r.sender]?.mergeability || { checked: false, mergeable: null, conflicts: [] },
  }));

  const activityTimeline = messages.slice(-40).map((m) => ({
    id: m.id,
    ts: m.timestamp,
    agent: String(m.sender || "").toLowerCase(),
    receiver: String(m.receiver || "all").toLowerCase(),
    type: m.type || "progress_report",
    taskId: extractTaskId(m.content),
    commit: extractCommitSha(m),
    preview: previewText(m.content, 72),
  }));

  return {
    version: 2,
    project: manifest.project || "Workspace",
    repoRoot,
    architect,
    defaultBranch: manifest.defaultBranch || "main",
    integrationBranch,
    shared: manifest.shared || { owner: architect, paths: [] },
    humanInbox: cursors.human || { lastCursor: null, latestFile: null, unreadCount: 0, unreadItems: [] },
    agents,
    pendingReviews: enrichedPendingReviews,
    openQuestions: lifecycle.openQuestions,
    tasks: taskLedger.byStatus,
    taskList: taskLedger.list,
    telemetry,
    activityTimeline,
    totals: {
      totalMessages: messages.length,
      pendingReviewCount: enrichedPendingReviews.length,
      openQuestionCount: lifecycle.openQuestions.length,
      unmergedCommitCount,
      mergedTasksCount: taskLedger.byStatus.merged.length,
      acceptedTasksCount: taskLedger.byStatus.accepted.length,
      totalTasksCount: taskLedger.list.length,
    },
  };
}

function capDiff(text) {
  if (!text) return "";
  return text.length > MAX_DIFF_CHARS
    ? `${text.slice(0, MAX_DIFF_CHARS)}\n\n… [truncated ${text.length - MAX_DIFF_CHARS} chars]`
    : text;
}

export function inspectAgentDiff({ orchestrator, agentName = null, commit = null }) {
  const manifest = orchestrator.manifest || {};
  const repoRoot = orchestrator.repoRoot || process.cwd();
  const integrationBranch = manifest.integrationBranch || manifest.defaultBranch || "main";
  const gitDirs = findCandidateGitDirs(manifest, repoRoot);

  // 1. Specific commit inspection (`?commit=3f12fb1`)
  if (commit) {
    if (!SAFE_SHA.test(commit)) {
      return { mode: "error", status: "Invalid commit SHA", stat: "", diff: "Commit hash must be 4-40 hex characters." };
    }
    const preferred =
      agentName && manifest.agents?.[agentName]
        ? resolveAgentWorktree(agentName, manifest.agents[agentName], manifest, repoRoot)
        : null;
    const searchOrder = preferred ? [preferred, ...gitDirs.filter((d) => d !== preferred)] : gitDirs;

    for (const dir of searchOrder) {
      if (runGit(["cat-file", "-t", commit], dir) === "commit") {
        const header = runGit(
          ["show", "-s", "--format=commit %H%nAuthor: %an <%ae>%nDate:   %ci%n%n    %s", commit],
          dir,
        );
        const stat = runGit(["show", "--stat", "--format=", commit], dir) || "";
        const patch = capDiff(runGit(["show", "--format=", commit], dir) || "");
        return {
          mode: "commit",
          commit,
          agent: agentName || null,
          status: header || `Commit ${commit}`,
          stat: stat || "(empty commit)",
          diff: patch || "(no patch diff)",
        };
      }
    }
    return { mode: "commit", commit, status: `Commit ${commit} not found in workspace worktrees`, stat: "", diff: "" };
  }

  // 2. Specific agent worktree inspection (`?agent=codex`)
  const cleanAgent = agentName && agentName !== "warroom" ? String(agentName).toLowerCase() : null;
  if (cleanAgent && manifest.agents?.[cleanAgent]) {
    const wt = resolveAgentWorktree(cleanAgent, manifest.agents[cleanAgent], manifest, repoRoot);
    const info = inspectWorktreeGit(wt, integrationBranch);
    if (!info.isGit) {
      return {
        mode: "agent",
        agent: cleanAgent,
        status: `Worktree not found or not a git checkout: ${wt}`,
        stat: "",
        diff: "",
      };
    }

    const statusHeader = [
      `Agent:    ${cleanAgent} (${manifest.agents[cleanAgent].title || manifest.agents[cleanAgent].role})`,
      `Worktree: ${wt}`,
      `Branch:   ${info.branch} @ ${info.headSha} — ${info.headSubject || ""}`,
      info.baseRef ? `Vs ${info.baseRef}: +${info.aheadCount} ahead / -${info.behindCount} behind` : null,
      info.dirtyCount ? `Working tree: ${info.dirtyCount} modified/untracked file(s)\n${info.dirtyFiles.join("\n")}` : "Working tree: clean",
    ]
      .filter(Boolean)
      .join("\n");

    if (info.dirtyCount > 0) {
      const stat = runGit(["diff", "--stat", "HEAD"], wt) || "Untracked files present";
      const patch = capDiff(runGit(["diff", "HEAD"], wt) || "");
      return { mode: "agent", agent: cleanAgent, status: statusHeader, stat, diff: patch || "(untracked files only)" };
    }

    if (info.baseRef && info.aheadCount > 0) {
      const stat = runGit(["diff", "--stat", `${info.baseRef}...HEAD`], wt) || "";
      const patch = capDiff(runGit(["diff", `${info.baseRef}...HEAD`], wt) || "");
      return {
        mode: "agent",
        agent: cleanAgent,
        status: `${statusHeader}\n\n[Showing ${info.aheadCount} unmerged commit(s) ahead of ${info.baseRef}]`,
        stat,
        diff: patch,
      };
    }

    const stat = runGit(["show", "--stat", "--format=Latest commit: %h %s (%cr)", "HEAD"], wt) || "Clean branch";
    const patch = capDiff(runGit(["show", "--format=", "HEAD"], wt) || "");
    return { mode: "agent", agent: cleanAgent, status: statusHeader, stat, diff: patch || "No changes" };
  }

  // 3. War Room overview across all worktrees (or single-repo fallback)
  if (Object.keys(manifest.agents || {}).length > 0 && gitDirs.length > 0) {
    const sections = [];
    const stats = [];
    for (const [name, cfg] of Object.entries(manifest.agents || {})) {
      const wt = resolveAgentWorktree(name, cfg, manifest, repoRoot);
      const info = inspectWorktreeGit(wt, integrationBranch);
      if (!info.isGit) {
        sections.push(`• ${name}: worktree missing (${wt})`);
        continue;
      }
      const syncTag =
        info.aheadCount > 0
          ? `+${info.aheadCount} ahead of ${info.baseRef}`
          : info.behindCount > 0
            ? `-${info.behindCount} behind ${info.baseRef}`
            : `synced with ${info.baseRef || "HEAD"}`;
      const dirtyTag = info.dirtyCount > 0 ? `, ${info.dirtyCount} dirty` : ", clean";
      sections.push(`• ${name.padEnd(12)} [${info.branch} @ ${info.headSha}] (${syncTag}${dirtyTag})\n    ${info.headSubject || ""}`);
      for (const c of info.unmergedCommits) {
        stats.push(`[${name}] ${c.sha} ${c.subject}`);
      }
    }
    return {
      mode: "overview",
      status: sections.join("\n") || "Git repository clean",
      stat: stats.length ? `Unmerged commits vs ${integrationBranch}:\n${stats.join("\n")}` : `All agent branches synced with ${integrationBranch}.`,
      diff: isGitWorktree(repoRoot) ? capDiff(runGit(["diff", "HEAD"], repoRoot) || "No unstaged changes in root.") : "Select an agent or click any commit pill to inspect full patch diff.",
    };
  }

  if (isGitWorktree(repoRoot)) {
    const diff = capDiff(runGit(["diff", "HEAD"], repoRoot) || "No modified files");
    const stat = runGit(["diff", "--stat", "HEAD"], repoRoot) || "Clean branch";
    const status = runGit(["status", "--short"], repoRoot) || "Nothing unstaged";
    return { mode: "repo", status, stat, diff };
  }

  return { mode: "empty", status: "Nothing unstaged", stat: "Clean branch", diff: "Git repository clean" };
}
