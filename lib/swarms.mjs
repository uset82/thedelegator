/**
 * Assigned-folder scaffolding and confined IDE swarms (RE-05).
 *
 * One rule decides everything here: an agent owns folders, a folder owns the
 * lane `<folder>/**`, and a swarm worker may only claim paths its parent IDE
 * already owns. Anything outside that boundary is refused before a single
 * directory, README or worktree is written.
 */

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { assertDisjoint, findViolations, globsOverlap } from "./lanes.mjs";
import { keepOutOfGit, stateDir } from "./store.mjs";

const AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const GLOB_META_RE = /[*?[\]{}]/;
const RESERVED_SEGMENTS = new Set([".git", ".delegator"]);
const WORKTREE_LAYOUT_FORMAT = "thedelegator.local-worktrees.v1";
const SWARM_FORMAT = "thedelegator.swarm.v1";
const PROBE = "__swarm_probe__";

function folderError(problems) {
  const err = new Error(`Invalid folder assignment: ${problems.join("; ")}`);
  err.code = "INVALID_FOLDER_ASSIGNMENTS";
  err.problems = problems;
  return err;
}

function assertAgentName(name, label = "agent name") {
  const clean = typeof name === "string" ? name.trim() : "";
  if (!clean) throw new Error(`Missing ${label}.`);
  if (!AGENT_NAME_RE.test(clean) || /[. ]$/.test(clean)) {
    throw new Error(`Invalid ${label} "${name}": use letters, digits, ".", "_" or "-" (no trailing dot or space).`);
  }
  return clean;
}

/** Turn one raw folder into a clean relative directory path, or explain why not. */
function normalizeFolderPath(raw, agentName) {
  const fail = (reason) => {
    throw new Error(`Invalid folder ${JSON.stringify(raw)} for "${agentName}": ${reason}`);
  };
  if (typeof raw !== "string") fail("folder paths must be strings");
  const text = raw.trim();
  if (!text) fail("folder path is empty");
  if (text.includes("\0")) fail("folder path contains a NUL byte");
  if (/^[\\/]/.test(text) || /^[A-Za-z]:/.test(text) || isAbsolute(text)) fail("absolute paths are not allowed");
  const slashed = text.replaceAll("\\", "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) fail("absolute paths are not allowed");
  if (slashed.includes(":")) fail('":" is not allowed in a folder path');
  if (GLOB_META_RE.test(slashed)) fail("wildcards are not allowed in a folder path; assign the directory itself");

  const segments = slashed.split("/").filter((seg) => seg !== "");
  if (!segments.length) fail("folder path is empty");
  const cleaned = [];
  for (const seg of segments) {
    if (seg === ".") continue;
    if (seg === "..") fail('".." traversal is not allowed');
    if (/[. ]$/.test(seg)) fail(`segment "${seg}" may not end with a dot or space`);
    if (RESERVED_SEGMENTS.has(seg.toLowerCase())) fail(`"${seg}" is reserved and cannot be assigned`);
    cleaned.push(seg);
  }
  if (!cleaned.length) fail("folder path must name a directory below the repository root");
  return cleaned.join("/");
}

/** Resolved folder must stay strictly below the repository root. */
function insideRoot(root, folder) {
  const full = resolve(root, folder);
  const rel = relative(root, full);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Validate and normalize folder assignments, and prove they are disjoint.
 *
 * `assignments` maps `{ [agentName]: string[] }` (for example
 * `{ zcode: ["apps/web"], deepseek: ["services/api"] }`). Each folder becomes
 * the lane `<folder>/**`. Rejects empty, absolute, wildcard, `..` traversal,
 * `.git` and `.delegator` paths; overlapping or nested folders between agents;
 * folders that collide with `manifest.shared.paths`; and folders overlapping
 * another agent's existing manifest lanes.
 *
 * @param {Object} options
 * @param {string|null} [options.repoRoot=null]
 * @param {Record<string, string[]>} options.assignments
 * @param {Object} [options.manifest={}]
 * @returns {{ok:true,foldersByAgent:Record<string,string[]>,lanesByAgent:Record<string,string[]>,assignments:Record<string,string[]>,agents:string[],problems:string[]}}
 * @throws {Error} with `code: "INVALID_FOLDER_ASSIGNMENTS"` and `.problems` when anything is rejected
 */
export function validateFolderAssignments({ repoRoot = null, assignments, manifest = {} } = {}) {
  if (!assignments || typeof assignments !== "object" || Array.isArray(assignments)) {
    throw folderError(["assignments must be an object mapping agent names to arrays of folder paths"]);
  }
  const root = repoRoot ? resolve(repoRoot) : null;
  const problems = [];
  const foldersByAgent = {};
  const lanesByAgent = {};

  for (const rawName of Object.keys(assignments)) {
    let agent;
    try {
      agent = assertAgentName(rawName, "agent name");
    } catch (err) {
      problems.push(err.message);
      continue;
    }
    const list = assignments[rawName];
    if (!Array.isArray(list)) {
      problems.push(`Assignments for "${agent}" must be an array of folder paths.`);
      continue;
    }
    const folders = [];
    for (const raw of list) {
      try {
        const folder = normalizeFolderPath(raw, agent);
        if (root && !insideRoot(root, folder)) {
          throw new Error(`Invalid folder ${JSON.stringify(raw)} for "${agent}": escapes the repository root`);
        }
        if (!folders.includes(folder)) folders.push(folder);
      } catch (err) {
        problems.push(err.message);
      }
    }
    foldersByAgent[agent] = folders;
    lanesByAgent[agent] = folders.map((folder) => `${folder}/**`);
  }
  if (problems.length) throw folderError(problems);

  // Pairwise disjointness (equal, nested and glob-overlapping folders) through
  // the same check the manifest gate uses.
  const assignmentManifest = {
    agents: Object.fromEntries(Object.entries(lanesByAgent).map(([agent, lanes]) => [agent, { owns: lanes }])),
  };
  for (const problem of assertDisjoint(assignmentManifest)) {
    problems.push(`Folder assignments overlap: ${problem}`);
  }

  // A folder that is (or contains / sits inside) a shared path would hand a
  // shared-owned location to one agent. Note this checks the folder path, not
  // `<folder>/**`: shared globs such as `**/package.json` still win inside an
  // assigned folder through ownerOf(), which is the intended behavior.
  const shared = Array.isArray(manifest?.shared?.paths)
    ? manifest.shared.paths.filter((p) => typeof p === "string" && p.trim())
    : [];
  for (const [agent, folders] of Object.entries(foldersByAgent)) {
    for (const folder of folders) {
      for (const sharedPath of shared) {
        if (globsOverlap(folder, sharedPath)) {
          problems.push(`"${agent}"'s folder "${folder}" collides with shared path "${sharedPath}"`);
        }
      }
    }
  }

  // Existing lanes of other agents in the manifest must not swallow a folder.
  for (const [agent, lanes] of Object.entries(lanesByAgent)) {
    for (const [other, info] of Object.entries(manifest?.agents ?? {})) {
      if (other === agent) continue;
      for (const own of info?.owns ?? []) {
        for (const lane of lanes) {
          if (globsOverlap(lane, own)) {
            problems.push(`"${agent}"'s folder lane "${lane}" overlaps "${other}"'s manifest lane "${own}"`);
          }
        }
      }
    }
  }

  if (problems.length) throw folderError(problems);
  return {
    ok: true,
    foldersByAgent,
    lanesByAgent,
    assignments: foldersByAgent,
    agents: Object.keys(foldersByAgent),
    problems: [],
  };
}

function gitOutput(cwd, args) {
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function runGit(cwd, args) {
  try {
    return gitOutput(cwd, args);
  } catch (err) {
    const detail = String(err?.stderr || err?.message || err).trim();
    throw new Error(`git ${args.join(" ")} failed: ${detail}`);
  }
}

function branchExists(cwd, branch) {
  try {
    gitOutput(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

/** Parse `git worktree list --porcelain` into `{ path, branch }` rows. */
function listWorktrees(cwd) {
  const raw = runGit(cwd, ["worktree", "list", "--porcelain"]);
  const rows = [];
  let row = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      if (row) rows.push(row);
      row = null;
      continue;
    }
    const [key, ...rest] = line.split(" ");
    const value = rest.join(" ").trim();
    if (key === "worktree") {
      if (row) rows.push(row);
      row = { path: value, branch: null };
    } else if (key === "branch" && row) {
      row.branch = value;
    }
  }
  if (row) rows.push(row);
  return rows;
}

const samePath = (a, b) =>
  process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

/**
 * Create the assigned folders under `repoRoot`, optionally with a minimal
 * README, and optionally a Git worktree per agent at `.worktrees/<agent>` on
 * branch `feat/<agent>` plus `.worktrees/layout.json` in the
 * `thedelegator.local-worktrees.v1` format resolved by `resolveWorktree`.
 *
 * Validation runs first; nothing is written when it fails. `dryRun: true`
 * performs zero disk writes (no directories, READMEs, worktrees or layout).
 *
 * @param {Object} options
 * @param {string} options.repoRoot
 * @param {Record<string, string[]>} options.assignments
 * @param {Object} [options.manifest={}]
 * @param {boolean} [options.useWorktrees=false]
 * @param {boolean} [options.createReadme=false]
 * @param {boolean} [options.dryRun=false]
 * @returns {{ok:true,dryRun:boolean,createdFolders:string[],existingFolders:string[],folders:string[],readmes:string[],worktrees:Array<{agent:string,branch:string,path:string,created:boolean,reused:boolean}>,lanesByAgent:Record<string,string[]>,layoutPath:string|null,summary:string}}
 */
export function scaffoldAssignedFolders({
  repoRoot,
  assignments,
  manifest = {},
  useWorktrees = false,
  createReadme = false,
  dryRun = false,
} = {}) {
  if (typeof repoRoot !== "string" || !repoRoot.trim()) {
    throw new Error("scaffoldAssignedFolders needs a repoRoot path.");
  }
  const root = resolve(repoRoot);
  const rootInfo = lstatSync(root, { throwIfNoEntry: false });
  if (!rootInfo || !rootInfo.isDirectory()) {
    throw new Error(`Repository root does not exist or is not a directory: ${repoRoot}`);
  }
  const validation = validateFolderAssignments({ repoRoot: root, assignments, manifest });
  const { foldersByAgent, lanesByAgent } = validation;
  const dry = Boolean(dryRun);
  const wantReadme = Boolean(createReadme);
  const wantWorktrees = Boolean(useWorktrees);

  const createdFolders = [];
  const existingFolders = [];
  const folders = [];
  const readmes = [];

  for (const [agent, list] of Object.entries(foldersByAgent)) {
    for (const folder of list) {
      folders.push(folder);
      const full = resolve(root, folder);
      const info = lstatSync(full, { throwIfNoEntry: false });
      if (info && !info.isDirectory()) {
        throw new Error(`Cannot scaffold "${folder}" for "${agent}": the path exists and is not a plain directory.`);
      }
      if (info) {
        existingFolders.push(folder);
      } else if (dry) {
        createdFolders.push(folder);
      } else {
        mkdirSync(full, { recursive: true });
        createdFolders.push(folder);
      }

      if (wantReadme) {
        const readmePath = join(full, "README.md");
        const readmeExists = Boolean(lstatSync(readmePath, { throwIfNoEntry: false }));
        if (!readmeExists) {
          const relReadme = `${folder}/README.md`;
          if (dry) {
            readmes.push(relReadme);
          } else {
            const body = `# ${folder}\n\nAssigned to \`${agent}\` by TheDelegator.\n`;
            try {
              writeFileSync(readmePath, body, { encoding: "utf8", flag: "wx" });
              readmes.push(relReadme);
            } catch (err) {
              if (err?.code !== "EEXIST") throw err;
            }
          }
        }
      }
    }
  }

  const worktrees = [];
  let layoutPath = null;

  if (wantWorktrees) {
    const project = typeof manifest?.project === "string" ? manifest.project.trim() : "";
    if (!project) {
      throw new Error("useWorktrees requires manifest.project so .worktrees/layout.json matches the project.");
    }
    const agents = Object.keys(foldersByAgent);

    if (dry) {
      for (const agent of agents) {
        const rel = `.worktrees/${agent}`;
        const present = Boolean(lstatSync(join(root, ".worktrees", agent), { throwIfNoEntry: false }));
        worktrees.push({ agent, branch: `feat/${agent}`, path: rel, created: !present, reused: present });
      }
    } else {
      const inside = runGit(root, ["rev-parse", "--is-inside-work-tree"]);
      if (inside !== "true") throw new Error("useWorktrees needs repoRoot to be a Git working tree.");
      runGit(root, ["rev-parse", "--verify", "HEAD"]);
      const registered = listWorktrees(root);
      const worktreeRoot = join(root, ".worktrees");
      mkdirSync(worktreeRoot, { recursive: true });

      for (const agent of agents) {
        const rel = `.worktrees/${agent}`;
        const abs = join(worktreeRoot, agent);
        const branch = `feat/${agent}`;
        const branchRef = `refs/heads/${branch}`;
        const existing = registered.find((row) => samePath(row.path, abs));

        if (existing) {
          if (existing.branch !== branchRef) {
            throw new Error(
              `Worktree ${rel} is already registered on ${existing.branch ?? "a detached HEAD"}, expected ${branchRef}.`,
            );
          }
          worktrees.push({ agent, branch, path: rel, created: false, reused: true });
          continue;
        }
        if (lstatSync(abs, { throwIfNoEntry: false })) {
          throw new Error(`Cannot create worktree ${rel}: the path already exists and is not a registered worktree of this repository.`);
        }
        const args = branchExists(root, branch)
          ? ["worktree", "add", rel, branch]
          : ["worktree", "add", "-b", branch, rel];
        runGit(root, args);
        worktrees.push({ agent, branch, path: rel, created: true, reused: false });
      }

      // Merge into an existing layout for the same project, otherwise start fresh.
      const marker = join(worktreeRoot, "layout.json");
      let merged = {};
      const markerInfo = lstatSync(marker, { throwIfNoEntry: false });
      if (markerInfo?.isFile()) {
        try {
          const prior = JSON.parse(readFileSync(marker, "utf8"));
          if (prior?.format === WORKTREE_LAYOUT_FORMAT && prior?.project === project && prior?.worktrees && typeof prior.worktrees === "object") {
            merged = { ...prior.worktrees };
          }
        } catch {
          merged = {};
        }
      }
      for (const wt of worktrees) {
        merged[wt.agent] = { branch: wt.branch, path: wt.path };
      }
      const layout = {
        format: WORKTREE_LAYOUT_FORMAT,
        project,
        worktrees: merged,
        updatedAt: new Date().toISOString(),
      };
      writeFileSync(marker, JSON.stringify(layout, null, 2) + "\n", "utf8");
      layoutPath = ".worktrees/layout.json";
    }
  }

  const bits = [`${createdFolders.length} folder(s) ${dry ? "to create" : "created"}`];
  if (existingFolders.length) bits.push(`${existingFolders.length} already present`);
  if (wantReadme) bits.push(`${readmes.length} README(s) ${dry ? "to write" : "written"}`);
  if (wantWorktrees) {
    const reused = worktrees.filter((w) => w.reused).length;
    bits.push(`${worktrees.length} worktree(s) ${dry ? "to set up" : "ready"}${reused ? ` (${reused} reused)` : ""}`);
  }
  const summary = `${dry ? "Dry run" : "Scaffold complete"}: ${bits.join(", ")} for ${Object.keys(foldersByAgent).length} agent(s).`;

  return {
    ok: true,
    dryRun: dry,
    createdFolders,
    existingFolders,
    folders,
    readmes,
    worktrees,
    lanesByAgent,
    layoutPath,
    summary,
  };
}

// ── swarm confinement ────────────────────────────────────────────────────────

function normalizeWorkerGlob(raw) {
  if (typeof raw !== "string") throw new Error("worker lane globs must be strings");
  const text = raw.trim().replaceAll("\\", "/");
  if (!text) throw new Error("worker lane glob is empty");
  if (text.includes("\0")) throw new Error("worker lane glob contains a NUL byte");
  if (/^[\\/]/.test(text) || /^[A-Za-z]:/.test(text) || isAbsolute(text)) {
    throw new Error(`worker lane glob "${raw}" may not be absolute`);
  }
  const segments = text.replace(/\/+$/, "").split("/").filter((seg) => seg !== "" && seg !== ".");
  if (!segments.length) throw new Error(`worker lane glob "${raw}" names no path`);
  for (const seg of segments) {
    if (seg === "..") throw new Error(`worker lane glob "${raw}" may not traverse with ".."`);
    if (RESERVED_SEGMENTS.has(seg.toLowerCase())) {
      throw new Error(`worker lane glob "${raw}" may not claim reserved "${seg}"`);
    }
  }
  return segments.join("/");
}

/** Concrete paths matched by a glob, used to ask `findViolations` about it. */
function witnessPaths(glob) {
  const segments = glob.split("/");
  const substitute = (seg) => seg.replaceAll("*", PROBE).replaceAll("?", "x");
  const expand = (replacement) =>
    segments.flatMap((seg) => (seg === "**" ? replacement : [substitute(seg)])).join("/");
  const out = new Set();
  out.add(expand([PROBE]));
  out.add(expand([PROBE, `${PROBE}_deep`]));
  // `**` can also match zero segments; only meaningful when something follows it.
  if (segments[segments.length - 1] !== "**") {
    const zero = expand([]);
    if (zero && !zero.startsWith("/") && !zero.endsWith("/") && !zero.includes("//")) out.add(zero);
  }
  return [...out];
}

function workerEntries(workerOwns) {
  if (!workerOwns) return [];
  if (Array.isArray(workerOwns)) {
    return workerOwns.map((entry, index) => {
      // A bare string in the array form is ambiguous (worker name or glob?) and
      // must not silently pass as a worker that claims nothing.
      if (typeof entry === "string") return { name: entry, owns: null };
      const name = String(entry?.name ?? entry?.worker ?? entry?.id ?? `worker-${index + 1}`).trim();
      return { name, owns: entry?.owns ?? entry?.globs ?? [] };
    });
  }
  if (typeof workerOwns === "object") {
    return Object.entries(workerOwns).map(([name, value]) => ({
      name,
      owns: Array.isArray(value) ? value : (value?.owns ?? value?.globs ?? []),
    }));
  }
  throw new Error("workerOwns must map worker names to lane globs, or be an array of { name, owns }.");
}

/**
 * Prove that every worker lane is confined to its parent IDE's owned lanes.
 *
 * Each worker glob is probed with concrete paths through `findViolations`:
 * zero violations and zero unclaimed paths are required, so a worker can
 * neither escape into a peer's folder nor claim an unowned path. Overlap with
 * another agent's manifest lane, absolute paths, `..` traversal, `.git` and
 * `.delegator` are refused as well.
 *
 * @param {Object} options
 * @param {string} options.agentName parent IDE
 * @param {Record<string, string[]>|Array<{name:string,owns:string[]}>} options.workerOwns
 * @param {Object} [options.manifest={}]
 * @returns {{ok:true,agentName:string,parentLanes:string[],workers:Array<{name:string,owns:string[]}>,violations:object[],unclaimed:object[],problems:string[]}}
 * @throws {Error} with `code: "SWARM_CONFINEMENT_VIOLATION"` and `.problems` on any escape
 */
export function verifySwarmConfinement({ agentName, workerOwns, manifest = {} } = {}) {
  const agent = assertAgentName(agentName, "agent name");
  const parentLanes = manifest?.agents?.[agent]?.owns;
  if (!Array.isArray(parentLanes) || !parentLanes.length) {
    throw new Error(`Agent "${agent}" owns no lanes in the manifest; a swarm cannot be confined to an unassigned agent.`);
  }

  const problems = [];
  const violations = [];
  const unclaimed = [];
  const workers = [];

  for (const entry of workerEntries(workerOwns)) {
    let name;
    try {
      name = assertAgentName(entry.name, "worker name");
    } catch (err) {
      problems.push(err.message);
      continue;
    }
    if (workers.some((w) => w.name === name)) {
      problems.push(`Duplicate swarm worker name "${name}" for "${agent}".`);
      continue;
    }
    if (!Array.isArray(entry.owns)) {
      problems.push(`Worker "${name}" of "${agent}" must have an array of owns globs.`);
      continue;
    }
    const owns = [];
    for (const raw of entry.owns) {
      let glob;
      try {
        glob = normalizeWorkerGlob(raw);
      } catch (err) {
        problems.push(`Worker "${name}" of "${agent}": ${err.message}`);
        continue;
      }
      owns.push(glob);

      for (const probe of witnessPaths(glob)) {
        const result = findViolations([probe], agent, manifest);
        for (const v of result.violations) {
          violations.push({ ...v, worker: name, glob, probe });
          problems.push(
            `Worker "${name}" of "${agent}" claims "${glob}" but "${probe}" belongs to ${v.agent}${v.shared ? " (shared)" : ""}.`,
          );
        }
        for (const path of result.unclaimed) {
          unclaimed.push({ path, worker: name, glob, probe });
          problems.push(
            `Worker "${name}" of "${agent}" claims "${glob}" but "${path}" is outside ${agent}'s assigned folders.`,
          );
        }
      }

      for (const [other, info] of Object.entries(manifest?.agents ?? {})) {
        if (other === agent) continue;
        for (const own of info?.owns ?? []) {
          if (globsOverlap(glob, own)) {
            violations.push({ worker: name, glob, agent: other, peerOverlap: true });
            problems.push(
              `Worker "${name}" of "${agent}" claims "${glob}", which overlaps peer "${other}"'s lane "${own}".`,
            );
          }
        }
      }
    }
    workers.push({ name, owns });
  }

  const unique = [...new Set(problems)];
  if (unique.length) {
    const err = new Error(`Swarm confinement violation for "${agent}": ${unique.join("; ")}`);
    err.code = "SWARM_CONFINEMENT_VIOLATION";
    err.problems = unique;
    err.violations = violations;
    err.unclaimed = unclaimed;
    throw err;
  }

  return {
    ok: true,
    agentName: agent,
    parentLanes: [...parentLanes],
    workers,
    violations: [],
    unclaimed: [],
    problems: [],
  };
}

/**
 * Build (and optionally persist) the confined swarm topology for one IDE.
 *
 * Default workers are `implementer`, `rea-inspector` (omitted when
 * `reaEnabled: false`) and `verifier`; `customWorkers` are appended as
 * `{ name, owns?, role?, description? }` (or a plain name) and inherit the
 * parent's assigned lanes when `owns` is omitted. Every worker is verified by
 * `verifySwarmConfinement` before anything is persisted.
 *
 * The record is written to `<stateDir>/swarms/<agentName>.json` (default
 * `.delegator/swarms/<agentName>.json`) when `persist: true`, in the shape
 * agreed with the bootstrap/install code:
 * `{ version: 1, agentName, assignedFolders, lanes, stack, reaEnabled,
 *    updatedAt, workers: [{ name, role, title, description, owns, reaEnabled }] }`
 * (plus `format`, `project`, `swarmCount` and `generatedAt`).
 *
 * @param {Object} options
 * @param {string} options.repoRoot
 * @param {string|null} [options.storageDir=null] same convention as other modules: the messages directory, whose parent is `.delegator`
 * @param {string} options.agentName
 * @param {string[]} [options.assignedFolders] folder paths; when omitted, folder lanes are derived from the manifest
 * @param {Object} [options.manifest={}]
 * @param {string|null} [options.stack=null]
 * @param {boolean} [options.reaEnabled=true]
 * @param {Array<string|{name:string,owns?:string[],role?:string,title?:string,description?:string,reaEnabled?:boolean}>} [options.customWorkers=[]]
 * @param {boolean} [options.persist=true]
 * @returns {{ok:true,agentName:string,assignedFolders:string[],lanes:string[],workers:object[],topology:object,path:string|null,persisted:boolean,summary:string}}
 */
export function buildSwarmTopology({
  repoRoot,
  storageDir = null,
  agentName,
  assignedFolders,
  manifest = {},
  stack = null,
  reaEnabled = true,
  customWorkers = [],
  persist = true,
} = {}) {
  if (typeof repoRoot !== "string" || !repoRoot.trim()) {
    throw new Error("buildSwarmTopology needs a repoRoot path.");
  }
  const root = resolve(repoRoot);
  const agent = assertAgentName(agentName, "agent name");
  const parent = manifest?.agents?.[agent] ?? null;

  let folders;
  let lanes;
  if (assignedFolders !== undefined && assignedFolders !== null) {
    if (!Array.isArray(assignedFolders)) {
      throw new Error(`assignedFolders for "${agent}" must be an array of folder paths.`);
    }
    const validation = validateFolderAssignments({ repoRoot: root, assignments: { [agent]: assignedFolders }, manifest });
    folders = validation.foldersByAgent[agent] ?? [];
    lanes = validation.lanesByAgent[agent] ?? [];
  } else {
    const owns = Array.isArray(parent?.owns) ? parent.owns : [];
    lanes = owns.filter((g) => typeof g === "string" && g.trim()).map((g) => g.trim());
    folders = lanes.filter((g) => g.endsWith("/**")).map((g) => g.slice(0, -3));
  }
  if (!lanes.length) {
    throw new Error(`"${agent}" has no assigned folders or manifest lanes; cannot build a confined swarm.`);
  }

  // The parent's effective lanes are its manifest lanes plus the assigned
  // folder lanes, so a newly scaffolded folder is confined to as well.
  const existingOwns = Array.isArray(parent?.owns) ? parent.owns : [];
  const effectiveOwns = [...new Set([...existingOwns, ...lanes])];
  const effectiveManifest = {
    ...manifest,
    agents: { ...(manifest?.agents ?? {}), [agent]: { ...(parent ?? {}), owns: effectiveOwns } },
  };

  const reaOn = Boolean(reaEnabled);
  const defaults = [
    {
      name: "implementer",
      role: "implementer",
      title: "Implementer",
      owns: lanes,
      reaEnabled: reaOn,
      description: `Writes code inside ${agent}'s assigned folders.`,
    },
    ...(reaOn
      ? [
          {
            name: "rea-inspector",
            role: "rea-inspector",
            title: "REA Inspector",
            owns: lanes,
            reaEnabled: true,
            description: `Inspects ${agent}'s assigned folders with REA tools.`,
          },
        ]
      : []),
    {
      name: "verifier",
      role: "verifier",
      title: "Verifier",
      owns: lanes,
      reaEnabled: reaOn,
      description: `Runs checks inside ${agent}'s assigned folders.`,
    },
  ];

  if (!Array.isArray(customWorkers)) throw new Error("customWorkers must be an array.");
  const extras = customWorkers.map((raw, index) => {
    if (typeof raw === "string") {
      return { name: raw, role: raw, title: raw, owns: [...lanes], reaEnabled: reaOn, description: "" };
    }
    if (!raw || typeof raw !== "object") {
      throw new Error(`customWorkers[${index}] must be a worker name or a { name, owns } object.`);
    }
    const name = String(raw.name ?? raw.worker ?? "").trim();
    const owns = raw.owns === undefined ? [...lanes] : raw.owns;
    return {
      name,
      role: String(raw.role ?? name),
      title: String(raw.title ?? name),
      owns,
      reaEnabled: raw.reaEnabled === undefined ? reaOn : Boolean(raw.reaEnabled),
      description: String(raw.description ?? ""),
    };
  });

  const workers = [...defaults, ...extras].map((w) => ({
    name: w.name,
    role: w.role,
    title: w.title,
    owns: Array.isArray(w.owns) ? w.owns.map(String) : w.owns,
    reaEnabled: Boolean(w.reaEnabled),
    description: w.description ?? "",
  }));

  const seen = new Set();
  for (const w of workers) {
    const name = assertAgentName(w.name, "worker name");
    if (seen.has(name)) throw new Error(`Duplicate swarm worker "${name}" for "${agent}".`);
    seen.add(name);
    w.name = name;
  }

  // Throws SWARM_CONFINEMENT_VIOLATION before anything is written.
  verifySwarmConfinement({
    agentName: agent,
    workerOwns: workers.map((w) => ({ name: w.name, owns: w.owns })),
    manifest: effectiveManifest,
  });

  const now = new Date().toISOString();
  const topology = {
    version: 1,
    format: SWARM_FORMAT,
    agentName: agent,
    project: typeof manifest?.project === "string" ? manifest.project : null,
    assignedFolders: [...folders],
    lanes: [...lanes],
    stack: stack ?? null,
    reaEnabled: reaOn,
    swarmCount: workers.length,
    workers: workers.map((w) => ({
      name: w.name,
      role: w.role,
      title: w.title,
      description: w.description,
      owns: Array.isArray(w.owns) ? [...w.owns] : [],
      reaEnabled: w.reaEnabled,
    })),
    updatedAt: now,
    generatedAt: now,
  };

  let file = null;
  if (persist) {
    const state = stateDir({ repoRoot: root, storageDir });
    const dir = join(state, "swarms");
    mkdirSync(dir, { recursive: true });
    keepOutOfGit(state);
    file = join(dir, `${agent}.json`);
    writeFileSync(file, JSON.stringify(topology, null, 2) + "\n", "utf8");
  }

  const relFile = file ? relative(root, file).replaceAll("\\", "/") : null;
  const summary = `Swarm for ${agent}: ${workers.length} worker(s) (${workers
    .map((w) => w.name)
    .join(", ")}) confined to ${lanes.length} lane(s)${relFile ? `; saved to ${relFile}` : ""}.`;

  return {
    ok: true,
    agentName: agent,
    assignedFolders: [...folders],
    lanes: [...lanes],
    workers: topology.workers,
    topology,
    path: file,
    persisted: Boolean(persist),
    summary,
  };
}
