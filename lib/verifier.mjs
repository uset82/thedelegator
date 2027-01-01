/**
 * TheDelegator Auto-Verification & Lane Gatekeeper
 *
 * Checks git diffs, file modifications, and runs lane verification after every agent turn.
 */

import { execFileSync } from "node:child_process";
import { allowedNow, isAllowed } from "./cases.mjs";
import { activeAskFirstLock } from "./edit-rules.mjs";
import { everyoneMayWrite, findViolations, ownerOf, reservedSlotOwner } from "./lanes.mjs";

/** Is this commit part of what a folder has checked out? Null when git can't tell. */
export function hasCommit(folder, sha) {
  if (!/^[0-9a-f]{4,40}$/i.test(String(sha ?? ""))) return null;
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", sha, "HEAD"], { cwd: folder, stdio: "ignore", timeout: 5000, windowsHide: true });
    return true;
  } catch (err) {
    return err.status === 1 ? false : null;
  }
}

function runGit(args, cwd = process.cwd()) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    return "";
  }
}

/**
 * Every file `git status` reports, spelled exactly as it is. Not through
 * `runGit`: that trims, and the first line starts with a space that matters
 * ("README.md" became "EADME.md"). `-z` keeps odd names unquoted, and new
 * folders are listed file by file instead of as one folder. `specs` limits it
 * to some paths, as git reads them.
 */
export function uncommittedFiles(cwd = process.cwd(), specs = []) {
  let raw;
  try {
    raw = execFileSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all", ...(specs.length ? ["--", ...specs] : [])], {
      cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return [];
  }
  const entries = raw.split("\0");
  const files = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    files.push(entry.slice(3));
    // A rename or a copy names the old path in the next entry.
    if (/[RC]/.test(entry.slice(0, 2))) files.push(entries[++i]);
  }
  return files.filter(Boolean);
}

/** The files of a committed range, unquoted for the same reason. */
export function committedFiles(range, cwd = process.cwd()) {
  try {
    return execFileSync("git", ["diff", "--name-only", "-z", range], { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] })
      .split("\0")
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Verifies a worktree or branch for an agent against manifest lanes.
 *
 * @param {Object} options
 * @param {string} options.agentName - The agent being checked
 * @param {Object} options.manifest - The loaded manifest
 * @param {string} [options.cwd] - Working directory (repo root or agent worktree)
 * @param {string} [options.base] - Git base ref (default: origin/defaultBranch or defaultBranch)
 * @returns {Object} Verification outcome
 */
export function verifyAgentWork({ agentName, manifest, cwd = process.cwd(), base = null }) {
  const defaultBranch = manifest.defaultBranch || "main";
  const baseRef = base || `origin/${defaultBranch}`;

  // Find merge base or fallback to baseRef
  const mergeBase = runGit(["merge-base", baseRef, "HEAD"], cwd) || runGit(["merge-base", defaultBranch, "HEAD"], cwd) || baseRef;

  // Uncommitted + committed changes compared to base
  const allChanged = [...new Set([...committedFiles(`${mergeBase}...HEAD`, cwd), ...uncommittedFiles(cwd)])];

  if (allChanged.length === 0) {
    return {
      passed: true,
      hasChanges: false,
      changedFiles: [],
      violations: [],
      unclaimed: [],
      diffStat: "No changes detected",
      summary: "Clean working tree, no modifications.",
    };
  }

  const { violations, unclaimed } = findViolations(allChanged, agentName, manifest);
  const passed = violations.length === 0;

  const diffStat = runGit(["diff", "--stat", `${mergeBase}...HEAD`], cwd) || "Changes present";

  let summary = "";
  if (passed) {
    summary = `✅ Lane check PASSED. ${allChanged.length} file(s) changed within assigned lane.`;
    if (unclaimed.length > 0) {
      summary += ` (Note: ${unclaimed.length} unclaimed path(s): ${unclaimed.join(", ")})`;
    }
  } else {
    summary = `❌ Lane check FAILED. Agent '${agentName}' modified ${violations.length} file(s) outside its lane:\n` +
      violations.map((v) => `  - ${v.path} (belongs to: ${v.agent || "nobody yet: ask the user"})`).join("\n");
  }

  return {
    passed,
    hasChanges: true,
    changedFiles: allChanged,
    violations,
    unclaimed,
    diffStat,
    summary,
  };
}

// ── scoped, read-only lane checks (TD-03a) ──────────────────────────────────

/** Run git and hand back raw stdout (no trim), or null when git failed. */
function gitRaw(args, cwd) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

/**
 * Parse `git diff --name-status -z` without losing spaces or renames.
 * For R/C git emits `R100\0OLD\0NEW\0`; both sides must be checked because a
 * cross-owner rename is a violation on either end.
 */
export function parseNameStatusZ(raw) {
  if (!raw) return [];
  const parts = raw.split("\0");
  const paths = [];
  for (let i = 0; i < parts.length; i++) {
    const token = parts[i];
    if (!token) continue;
    if (/^[RC]\d*$/.test(token)) {
      const oldPath = parts[++i];
      const newPath = parts[++i];
      if (oldPath) paths.push(oldPath);
      if (newPath) paths.push(newPath);
    } else if (/^[ADMTUX]$/.test(token)) {
      const path = parts[++i];
      if (path) paths.push(path);
    }
  }
  return paths;
}

/** Rename-aware paths of any `git diff` invocation. Null when git failed. */
export function diffNameStatusPaths(extraArgs, cwd = process.cwd()) {
  const raw = gitRaw(["diff", "--name-status", "-z", "-M", ...extraArgs], cwd);
  return raw === null ? null : parseNameStatusZ(raw);
}

/** Paths touched by one commit, including both sides of renames and merge diffs. */
export function commitTouchedPaths(sha, cwd = process.cwd()) {
  const raw = gitRaw(["diff-tree", "--no-commit-id", "--name-status", "-r", "-z", "-m", "--root", sha], cwd);
  return raw === null ? null : parseNameStatusZ(raw);
}

/** True when `path` is writable by `agentName` under the manifest lanes. */
export function isAgentPath(path, agentName, manifest = {}) {
  if (everyoneMayWrite(path, agentName, manifest)) return true;
  const owner = ownerOf(path, manifest);
  if (!owner || owner.agent !== agentName) return false;
  const slot = reservedSlotOwner(path, manifest);
  return !slot || slot === agentName;
}

export function authorAgentOf(name, email, manifest = {}) {
  const n = String(name ?? "").toLowerCase();
  const local = String(email ?? "").toLowerCase().split("@")[0];
  for (const [agent, info] of Object.entries(manifest.agents ?? {})) {
    const labels = [agent, info?.label, info?.ide].filter(Boolean).map((s) => String(s).toLowerCase());
    for (const label of labels) {
      const re = new RegExp(`(^|[^a-z0-9])${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`);
      if (re.test(n) || re.test(local)) return agent;
    }
  }
  return null;
}

/** Split a shared branch's committed files into this agent's work and peers' work. */
function attributeBranchFiles(cwd, mergeBase, agentName, manifest) {
  const agentFiles = new Set();
  const peerFiles = new Set();
  const commits = (runGit(["rev-list", `${mergeBase}..HEAD`], cwd) || "").split("\n").filter(Boolean);
  for (const sha of commits) {
    const head = (gitRaw(["show", "-s", "--format=%an%x1f%ae", sha], cwd) ?? "").trim();
    const [an, ae] = head.split("\x1f");
    const by = authorAgentOf(an, ae, manifest);
    const files = commitTouchedPaths(sha, cwd) ?? [];
    for (const path of files) {
      // A commit signed by a known agent belongs to that agent in full, so
      // cross-lane violations by that author are never hidden. Unidentified
      // authors (human merges, generic CI identities) fall back to lane paths.
      const owner = by ?? (isAgentPath(path, agentName, manifest) ? agentName : null);
      (owner === agentName ? agentFiles : peerFiles).add(path);
    }
  }
  return { agentFiles, peerFiles };
}

const uniq = (list) => [...new Set(list.filter(Boolean))];

function finishScope(result, paths) {
  const allowed = result.allowed ?? [];
  const { violations: raw, unclaimed } = findViolations(paths, result.agentName, result.manifest);
  // An active file lease (`.delegator/supervision/allowed/`) makes a peer's
  // idle lane writable for this check, without changing the manifest lanes.
  const violations = raw.filter((v) => !isAllowed(allowed, v.path));
  const leasedFiles = uniq(paths.filter((p) => isAllowed(allowed, p)));
  result.changedFiles = paths;
  result.violations = violations;
  result.unclaimed = unclaimed;
  result.leasedFiles = leasedFiles;
  result.agentFiles = uniq([...result.agentFiles, ...leasedFiles]);
  result.passed = violations.length === 0;
  result.summary = result.passed
    ? `✅ Scoped lane check PASSED (${result.mode}, ${result.inspectedRef}). ${paths.length} file(s) within ${result.agentName}'s lane${leasedFiles.length ? ` (including ${leasedFiles.length} leased file(s))` : ""}.`
    : `❌ Scoped lane check FAILED (${result.mode}, ${result.inspectedRef}). ${result.agentName} touched ${violations.length} file(s) outside its lane:\n` +
      violations.map((v) => `  - ${v.path} (belongs to: ${v.agent || "nobody yet: ask the user"})`).join("\n");
  if (result.peerFiles.length && result.scoped) {
    result.summary += `\n  (${result.peerFiles.length} peer-committed file(s) reported separately, not judged as ${result.agentName}'s work.)`;
  }
  delete result.agentName;
  delete result.manifest;
  delete result.allowed;
  delete result.scoped;
  return result;
}

/**
 * Scoped, strictly read-only lane check for one git scope.
 *
 * Never runs `git add`, `git reset`, `git checkout`, or any other command that
 * could write `.git/index` or the working tree — only `diff`, `diff-tree`,
 * `ls-files`, `log`, `rev-list`, `show`, `merge-base` and `rev-parse`.
 *
 * @param {Object} options
 * @param {string} options.agentName
 * @param {Object} options.manifest
 * @param {string} [options.cwd]
 * @param {"branch"|"staged"|"working-tree"|"sha"} [options.mode="branch"]
 * @param {string} [options.sha]  commit to inspect; implies mode "sha" when mode is default
 * @param {string} [options.base] base ref for branch mode
 * @param {boolean} [options.mine=false]  scope branch mode to this agent's attributed files
 * @param {string} [options.repoRoot] - repo root for `.delegator/supervision/allowed` (default: cwd)
 * @param {string|null} [options.storageDir=null] - optional messages dir override
 * @param {number} [options.now=Date.now()] - reference time for active leases
 * @param {object[]|null} [options.allowed=null] - precomputed active allowances (default: allowedNow)
 * @returns {{passed:boolean,mode:string,inspectedRef:string,changedFiles:string[],violations:object[],unclaimed:string[],leasedFiles:string[],peerFiles:string[],peerCommittedFiles:string[],agentFiles:string[],summary:string,error:string|null}}
 */
export function checkAgentScope({
  agentName,
  manifest = {},
  cwd = process.cwd(),
  mode = "branch",
  sha = null,
  base = null,
  mine = false,
  onlyMine = false,
  repoRoot = cwd,
  storageDir = null,
  now = Date.now(),
  allowed = null,
} = {}) {
  const effectiveMode = sha && mode === "branch" ? "sha" : mode;
  const result = {
    passed: false,
    mode: effectiveMode,
    inspectedRef: "",
    changedFiles: [],
    violations: [],
    unclaimed: [],
    leasedFiles: [],
    peerFiles: [],
    peerCommittedFiles: [],
    agentFiles: [],
    summary: "",
    error: null,
    agentName,
    manifest,
    allowed: Array.isArray(allowed) ? allowed : allowedNow({ repoRoot, storageDir }, agentName, now),
    scoped: effectiveMode === "branch" && Boolean(mine || onlyMine),
  };
  const fail = (error) => {
    result.passed = false;
    result.error = error;
    result.summary = `❌ Scoped lane check FAILED (${effectiveMode}): ${error}`;
    delete result.agentName;
    delete result.manifest;
    delete result.allowed;
    delete result.scoped;
    return result;
  };

  if (effectiveMode === "staged") {
    result.inspectedRef = "staged index";
    const askLock = activeAskFirstLock({ repoRoot, storageDir, manifest, agent: agentName });
    if (askLock) {
      return fail("Ask me first is waiting for the user's yes. Send your plan in chat and wait for approval before staging or committing.");
    }
    const paths = diffNameStatusPaths(["--cached"], cwd);
    if (paths === null) return fail("could not read the staged index");
    const files = uniq(paths);
    result.agentFiles = files.filter((p) => isAgentPath(p, agentName, manifest));
    return finishScope(result, files);
  }

  if (effectiveMode === "working-tree") {
    result.inspectedRef = "working tree + index";
    const staged = diffNameStatusPaths(["--cached"], cwd);
    const unstaged = diffNameStatusPaths([], cwd);
    if (staged === null || unstaged === null) return fail("could not read working tree changes");
    const untrackedRaw = gitRaw(["ls-files", "--others", "--exclude-standard", "--full-name", "-z"], cwd);
    if (untrackedRaw === null) return fail("could not list untracked files");
    const files = uniq([...staged, ...unstaged, ...untrackedRaw.split("\0").filter(Boolean)]);
    result.agentFiles = files.filter((p) => isAgentPath(p, agentName, manifest));
    return finishScope(result, files);
  }

  if (effectiveMode === "sha") {
    const wanted = String(sha ?? "").trim();
    if (!wanted || wanted.startsWith("-") || !/^[0-9a-fA-F]{4,40}$/.test(wanted)) {
      return fail(`invalid or missing git ref "${wanted}"`);
    }
    const resolved = (runGit(["rev-parse", "--verify", "--quiet", `${wanted}^{commit}`], cwd) || "").trim();
    if (!resolved) return fail(`unknown or missing git ref "${wanted}"`);
    result.inspectedRef = resolved;
    const paths = commitTouchedPaths(resolved, cwd);
    if (paths === null) return fail(`could not read commit "${wanted}"`);
    const files = uniq(paths);
    result.agentFiles = files.filter((p) => isAgentPath(p, agentName, manifest));
    return finishScope(result, files);
  }

  if (effectiveMode === "branch") {
    const defaultBranch = manifest.defaultBranch || "main";
    const preferred = base || `origin/${defaultBranch}`;
    const baseRef = runGit(["rev-parse", "--verify", "--quiet", `${preferred}^{commit}`], cwd)
      ? preferred
      : runGit(["rev-parse", "--verify", "--quiet", `${defaultBranch}^{commit}`], cwd)
        ? defaultBranch
        : null;
    const mergeBase = baseRef ? runGit(["merge-base", baseRef, "HEAD"], cwd) || baseRef : null;
    if (!mergeBase) return fail(`could not resolve base ref "${preferred}"`);
    result.inspectedRef = `${mergeBase}...HEAD`;
    const paths = diffNameStatusPaths([`${mergeBase}...HEAD`], cwd);
    if (paths === null) return fail(`could not diff "${result.inspectedRef}"`);
    const files = uniq(paths);
    const { agentFiles, peerFiles } = attributeBranchFiles(cwd, mergeBase, agentName, manifest);
    const agentList = uniq([...agentFiles]);
    const peerList = uniq([...peerFiles].filter((p) => !agentFiles.has(p)));
    result.agentFiles = agentList;
    result.peerFiles = peerList;
    result.peerCommittedFiles = peerList;
    if (result.scoped) return finishScope(result, agentList);
    return finishScope(result, files);
  }

  return fail(`unknown scope mode "${effectiveMode}"`);
}
