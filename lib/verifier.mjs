/**
 * TheDelegator Auto-Verification & Lane Gatekeeper
 *
 * Checks git diffs, file modifications, and runs lane verification after every agent turn.
 */

import { execFileSync } from "node:child_process";
import { findViolations } from "./lanes.mjs";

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
