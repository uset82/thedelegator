/**
 * Safe lane-only staging and local-branch-aware team status (TD-03b).
 *
 * Two pure helpers for the CLI / MCP wiring:
 *   - stageAgentLane: stages ONLY the calling agent's own dirty paths, so a
 *     foreign file sitting in the same checkout never leaks into its commit.
 *   - inspectTeamStatus: reads local branch refs when `origin/<branch>` is
 *     absent, attributes commits by touched paths per lane, and folds in
 *     active `.delegator` assignment states so an agent committing locally is
 *     never reported as "STUCK — Never started".
 *
 * Neither helper fetches, rebases, pushes, resets, or touches another agent's
 * files. Only `stageAgentLane` writes anything at all, and only to the index
 * entries of `agentName`'s own paths when `dryRun` is false.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { allowedNow, isAllowed } from "./cases.mjs";
import { findViolations, ownerOf, reservedSlotOwner } from "./lanes.mjs";
import { stateDir } from "./store.mjs";
import {
  authorAgentOf,
  commitTouchedPaths,
  isAgentPath,
  uncommittedFiles,
} from "./verifier.mjs";

const git = (args, cwd) => {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return "";
  }
};

const uniq = (list) => [...new Set(list.filter(Boolean))];

/**
 * Stage only paths owned by `agentName` (or allowed by `everyoneMayWrite` or
 * an active file lease for that agent), reporting every foreign or unclaimed
 * dirty path instead.
 *
 * @param {Object} options
 * @param {string} [options.cwd] - repository checkout (default: process.cwd())
 * @param {string} [options.repoRoot] - root for `.delegator/supervision/allowed` (default: cwd)
 * @param {string|null} [options.storageDir=null] - optional messages dir override
 * @param {number} [options.now=Date.now()] - reference time for active leases
 * @param {object[]|null} [options.allowed=null] - precomputed active allowances
 * @param {string} options.agentName
 * @param {Object} options.manifest
 * @param {boolean} [options.dryRun=false] - compute without running `git add`
 * @returns {{ok:boolean,agentName:string,dryRun:boolean,staged:string[],leased:string[],skipped:object[],unclaimed:string[],command:string[]|null,error:string|null,summary:string}}
 */
export function stageAgentLane({
  cwd = process.cwd(),
  repoRoot = cwd,
  storageDir = null,
  now = Date.now(),
  allowed = null,
  agentName,
  manifest = {},
  dryRun = false,
} = {}) {
  const active = Array.isArray(allowed) ? allowed : allowedNow({ repoRoot, storageDir }, agentName, now);
  const dirty = uniq(uncommittedFiles(cwd));
  const staged = [];
  const leased = [];
  const skipped = [];
  const unclaimed = [];

  for (const path of dirty) {
    const own = isAgentPath(path, agentName, manifest);
    if (own || isAllowed(active, path)) {
      staged.push(path);
      if (!own) leased.push(path);
      continue;
    }
    const slot = reservedSlotOwner(path, manifest);
    const owner = slot ?? ownerOf(path, manifest)?.agent ?? null;
    if (owner) {
      skipped.push({ path, owner, reason: owner === agentName ? "reserved slot" : "another agent's lane" });
    } else {
      unclaimed.push(path);
      skipped.push({ path, owner: null, reason: "unclaimed" });
    }
  }

  const result = {
    ok: true,
    agentName,
    dryRun: Boolean(dryRun),
    staged,
    leased,
    skipped,
    unclaimed,
    command: staged.length ? ["git", "add", "--", ...staged] : null,
    error: null,
    summary: "",
  };

  if (staged.length && !dryRun) {
    try {
      execFileSync("git", ["add", "--", ...staged], {
        cwd,
        timeout: 15_000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      result.ok = false;
      result.staged = [];
      result.command = null;
      result.error = String(err?.stderr || err?.message || err).trim();
    }
  }

  const verb = dryRun ? "would stage" : result.ok ? "staged" : "could not stage";
  result.summary = result.ok
    ? `${verb} ${staged.length} ${agentName} file(s)${leased.length ? ` (including ${leased.length} leased file(s))` : ""}; skipped ${skipped.length} foreign/unclaimed dirty file(s).`
    : `Failed to stage ${agentName}'s lane: ${result.error}`;
  return result;
}

const resolveCommit = (cwd, ref) => (ref ? git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd) : "");

/** Attribute each commit in `mergeBase..ref` to an agent by author, then by touched lane paths. */
function attributeCommits(cwd, mergeBase, ref, manifest) {
  const perAgent = new Map();
  const commits = git(["rev-list", `${mergeBase}..${ref}`], cwd).split("\n").filter(Boolean);
  for (const sha of commits) {
    const head = git(["show", "-s", "--format=%an%x1f%ae", sha], cwd);
    const [an, ae] = head.split("\x1f");
    const by = authorAgentOf(an, ae, manifest);
    const files = commitTouchedPaths(sha, cwd) ?? [];
    if (by) {
      const entry = perAgent.get(by) ?? { files: new Set(), violations: [], unclaimed: [] };
      for (const path of files) entry.files.add(path);
      const { violations, unclaimed } = findViolations(files, by, manifest);
      entry.violations.push(...violations);
      entry.unclaimed.push(...unclaimed);
      perAgent.set(by, entry);
    } else {
      for (const path of files) {
        const slot = reservedSlotOwner(path, manifest);
        const owner = slot ?? ownerOf(path, manifest)?.agent ?? null;
        if (!owner) continue;
        const entry = perAgent.get(owner) ?? { files: new Set(), violations: [], unclaimed: [] };
        entry.files.add(path);
        // A path inside owner's lane that violates its reserved slot / shared ownership.
        const { violations } = findViolations([path], owner, manifest);
        entry.violations.push(...violations);
        perAgent.set(owner, entry);
      }
    }
  }
  return perAgent;
}

const SAFE_AGENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Read `<stateDir>/swarms/<agent>.json` if present; never throws. */
function readSwarmFile(root, storageDir, name) {
  if (!SAFE_AGENT.test(name)) return null;
  try {
    const file = join(stateDir({ repoRoot: root, storageDir }), "swarms", `${name}.json`);
    if (!existsSync(file)) return null;
    const data = JSON.parse(readFileSync(file, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

/** Assigned folders: swarm record first, then manifest, then folder lanes (`x/**`). */
function assignedFoldersFor(info, swarm) {
  if (Array.isArray(swarm?.assignedFolders)) return uniq(swarm.assignedFolders.map(String));
  if (Array.isArray(info?.assignedFolders)) return uniq(info.assignedFolders.map(String));
  return uniq(
    (Array.isArray(info?.owns) ? info.owns : [])
      .filter((glob) => typeof glob === "string" && glob.endsWith("/**"))
      .map((glob) => glob.slice(0, -3)),
  );
}

function swarmCountOf(swarm) {
  if (!swarm) return 0;
  if (Array.isArray(swarm.workers)) return swarm.workers.length;
  return Number.isFinite(swarm.swarmCount) ? swarm.swarmCount : 0;
}

/**
 * Inspect the team's local and remote branch state without declaring local
 * work "never started" just because no origin branch or PR exists yet.
 *
 * @param {Object} options
 * @param {string} options.root - repository root
 * @param {Object} options.manifest
 * @param {Array} [options.assignments=[]] - active `.delegator` assignment states
 * @param {Array} [options.openPrs=[]] - optional `gh pr list` rows
 * @param {string|null} [options.storageDir=null] - optional messages dir (same convention as the other modules)
 * @returns {{moved:string[],stuck:string[],local:string[],agents:object,baseRef:string,hasOriginRemote:boolean,inspectedAt:string}}
 */
export function inspectTeamStatus({ root, manifest = {}, assignments = [], openPrs = [], storageDir = null } = {}) {
  const defaultBranch = manifest.defaultBranch || "main";
  const staleMs = (manifest.checks?.staleAfterHours ?? 12) * 3600_000;
  const originBase = resolveCommit(root, `origin/${defaultBranch}`);
  // Without an origin base, comparing a local branch against the local default
  // branch tip hides commits made directly on that shared local branch. Use the
  // repository root as the local baseline so lane-attributed local work counts.
  const rootSha = originBase ? "" : (git(["rev-list", "--max-parents=0", "HEAD"], root).split("\n").filter(Boolean)[0] ?? "");
  const baseSha = originBase || rootSha || resolveCommit(root, defaultBranch);
  const baseRef = originBase ? `origin/${defaultBranch}` : rootSha ? "<local-root>" : baseSha ? defaultBranch : "HEAD";
  const hasOriginRemote = git(["remote"], root).split("\n").some((r) => r.trim() === "origin");
  const localDirty = uniq(uncommittedFiles(root));
  const activeList = (Array.isArray(assignments) ? assignments : []).filter(
    (a) => a && !a.superseded && !["integrated", "cancelled", "transferred", "done"].includes(a.state),
  );

  const moved = [];
  const stuck = [];
  const local = [];
  const agents = {};

  for (const [name, info] of Object.entries(manifest.agents ?? {})) {
    const branch = info?.branch || name;
    const originRef = resolveCommit(root, `origin/${branch}`);
    const localRef = resolveCommit(root, branch);
    const ref = originRef ? `origin/${branch}` : localRef ? branch : null;
    const source = originRef ? "origin" : localRef ? "local" : "none";

    // When neither origin/<branch> nor a local <branch> exists, still attribute
    // commits on the checked-out HEAD by lane: on a shared local branch an
    // actively committing agent has no branch of its own.
    const attributionRef = ref || resolveCommit(root, "HEAD");
    const mergeBase = attributionRef && baseSha ? git(["merge-base", baseSha, attributionRef], root) || baseSha : null;
    const ahead = mergeBase && attributionRef ? Number(git(["rev-list", "--count", `${mergeBase}..${attributionRef}`], root) || 0) : 0;
    const lastIso = ref ? git(["log", "-1", "--format=%cI", ref], root) : "";
    const rel = ref ? git(["log", "-1", "--format=%cr", ref], root) : "";
    const ageMs = lastIso ? Date.now() - new Date(lastIso).getTime() : Infinity;
    const pr = openPrs.find((p) => p?.headRefName === branch) ?? null;

    const attributed = mergeBase && attributionRef ? attributeCommits(root, mergeBase, attributionRef, manifest) : new Map();
    const own = attributed.get(name) ?? { files: new Set(), violations: [], unclaimed: [] };
    const peerFiles = uniq(
      [...attributed.entries()]
        .filter(([other]) => other !== name)
        .flatMap(([, entry]) => [...entry.files]),
    ).filter((p) => !own.files.has(p));
    const strays = uniq(own.violations.map((v) => v.path));
    const dirtyOwn = localDirty.filter((p) => isAgentPath(p, name, manifest));
    const myTasks = activeList.filter((a) => (a.agent || a.receiver) === name).map((a) => a.taskId).filter(Boolean);
    const swarm = readSwarmFile(root, storageDir, name);

    const hasLocalWork = !originRef && (ahead > 0 || own.files.size > 0 || dirtyOwn.length > 0);
    const activeAssignment = myTasks.length > 0;

    agents[name] = {
      name,
      branch,
      ref,
      source,
      ahead,
      lastIso: lastIso || null,
      rel: rel || null,
      ageMs: Number.isFinite(ageMs) ? ageMs : null,
      pr,
      agentFiles: uniq([...own.files]),
      peerFiles,
      strays,
      unclaimed: uniq(own.unclaimed),
      localDirty: dirtyOwn,
      activeTasks: uniq(myTasks),
      assignedFolders: assignedFoldersFor(info, swarm),
      swarmCount: swarmCountOf(swarm),
      neverStarted: false,
      state: "never-started",
    };

    if (strays.length) {
      stuck.push(
        `${name} — ${strays.length} file(s) outside its lane: ${strays.slice(0, 3).join(", ")}${strays.length > 3 ? "…" : ""}`,
      );
    }

    if (originRef) {
      if (ahead === 0) {
        agents[name].state = "idle";
        stuck.push(`${name} — 0 commits ahead, last activity ${rel || "unknown"}. Idle or never started.`);
      } else if (pr && pr.isDraft) {
        agents[name].state = "draft";
        stuck.push(`${name} — PR #${pr.number} is a DRAFT and will not merge. Mark it ready.`);
      } else if (!pr) {
        agents[name].state = "no-pr";
        const stale = ageMs > staleMs ? "STALE, " : "";
        stuck.push(`${name} — ${ahead} commit(s) on origin, no open PR (${stale}${rel}). Not delivered.`);
      } else {
        agents[name].state = "moved";
        moved.push(`${name} — PR #${pr.number} "${pr.title}" · ${ahead} commit(s) · ${rel}`);
      }
    } else if (hasLocalWork) {
      // Local branch with real commits or staged/owned work: actively committing,
      // NOT "Never started" even though origin/<branch> does not exist.
      agents[name].state = "local";
      local.push(
        `${name} — local branch ${branch}, ${ahead} commit(s)${dirtyOwn.length ? `, ${dirtyOwn.length} uncommitted file(s)` : ""}${rel ? ` · ${rel}` : ""} (not on origin yet)`,
      );
    } else if (activeAssignment) {
      agents[name].state = "assigned";
      local.push(`${name} — active assignment ${myTasks.join(", ")}, no origin branch yet.`);
    } else {
      agents[name].neverStarted = true;
      stuck.push(`${name} — branch ${branch} does not exist on origin. Never started.`);
    }
  }

  return {
    moved,
    stuck,
    local,
    agents,
    baseRef,
    hasOriginRemote,
    inspectedAt: new Date().toISOString(),
  };
}
