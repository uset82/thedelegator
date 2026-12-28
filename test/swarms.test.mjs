import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSwarmTopology,
  scaffoldAssignedFolders,
  validateFolderAssignments,
  verifySwarmConfinement,
} from "../lib/swarms.mjs";
import { resolveWorktree } from "../lib/worktree-layout.mjs";
import { inspectTeamStatus } from "../lib/status-check.mjs";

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

function makeRepo(t) {
  const base = realpathSync(tmpdir());
  const dir = mkdtempSync(join(base, "re05-swarms-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Test Runner");
  git(dir, "config", "user.email", "test@example.com");
  write(dir, "README.md", "seed\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "seed");
  return dir;
}

const manifestFor = () => ({
  project: "demo",
  shared: {
    owner: "lead",
    paths: ["package.json", "**/package.json", ".github/workflows/**", ".gitignore"],
  },
  agents: {
    lead: { owns: ["docs/**"], branch: "feat/lead" },
    zcode: { owns: ["apps/web/**"], branch: "feat/zcode" },
    deepseek: { owns: ["services/api/**"], branch: "feat/deepseek" },
  },
});

/** Every path below `dir` (excluding .git), with file contents, for zero-write checks. */
function snapshotTree(dir) {
  const rows = [];
  const walk = (abs, rel) => {
    for (const name of readdirSync(abs).sort()) {
      if (name === ".git") continue;
      const full = join(abs, name);
      const row = rel ? `${rel}/${name}` : name;
      const info = lstatSync(full);
      if (info.isDirectory()) {
        rows.push(`d:${row}`);
        walk(full, row);
      } else {
        rows.push(`f:${row}:${readFileSync(full).toString("base64")}`);
      }
    }
  };
  walk(dir, "");
  return rows.join("\n");
}

/* ── RE-05a: folder validation & disjointness ─────────────────────────────── */

test("validateFolderAssignments normalizes folders into lanes and accepts disjoint assignments", (t) => {
  const dir = makeRepo(t);
  const manifest = manifestFor();
  const res = validateFolderAssignments({
    repoRoot: dir,
    assignments: {
      zcode: ["apps/web/", "./apps\\web", "apps//web"],
      deepseek: ["services/api"],
    },
    manifest,
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.foldersByAgent, { zcode: ["apps/web"], deepseek: ["services/api"] });
  assert.deepEqual(res.lanesByAgent, { zcode: ["apps/web/**"], deepseek: ["services/api/**"] });
  assert.deepEqual(res.problems, []);

  // A manifest with a recursive shared pattern (`**/package.json`) still allows
  // ordinary folders: shared files inside them keep resolving to the shared owner.
  assert.deepEqual(
    validateFolderAssignments({
      repoRoot: dir,
      assignments: { zcode: ["apps/web"] },
      manifest: { project: "demo", shared: { owner: "lead", paths: ["**/package.json"] } },
    }).lanesByAgent,
    { zcode: ["apps/web/**"] },
  );
});

test("validateFolderAssignments rejects empty, absolute, traversal, reserved and wildcard folders", (t) => {
  const dir = makeRepo(t);
  const manifest = manifestFor();
  const cases = [
    ["", /empty/],
    ["   ", /empty/],
    [".", /empty|directory below/],
    ["/etc/passwd", /absolute/],
    ["C:\\outside", /absolute/],
    ["../outside", /\.\./],
    ["apps/../../outside", /\.\./],
    [".git", /\.git/],
    [".git/hooks", /\.git/],
    ["sub/.git", /\.git/],
    [".delegator", /\.delegator/],
    [".delegator/swarms", /\.delegator/],
    ["apps/*", /wildcard/],
  ];
  for (const [folder, pattern] of cases) {
    assert.throws(
      () => validateFolderAssignments({ repoRoot: dir, assignments: { zcode: [folder] }, manifest }),
      (err) => {
        assert.equal(err.code, "INVALID_FOLDER_ASSIGNMENTS", `${JSON.stringify(folder)}: ${err.message}`);
        assert.match(err.message, pattern, JSON.stringify(folder));
        assert.ok(Array.isArray(err.problems) && err.problems.length > 0);
        return true;
      },
      `expected rejection for ${JSON.stringify(folder)}`,
    );
  }
});

test("validateFolderAssignments rejects nested, duplicate and shared/manifest-colliding folders", (t) => {
  const dir = makeRepo(t);
  const manifest = manifestFor();

  const rejects = (assignments, pattern) =>
    assert.throws(
      () => validateFolderAssignments({ repoRoot: dir, assignments, manifest }),
      (err) => {
        assert.equal(err.code, "INVALID_FOLDER_ASSIGNMENTS");
        assert.match(err.message, pattern);
        return true;
      },
    );

  // Nested folders, either declaration order.
  rejects({ zcode: ["apps"], deepseek: ["apps/web"] }, /overlap/);
  rejects({ zcode: ["apps/web"], deepseek: ["apps"] }, /overlap/);
  // Same folder handed to two agents.
  rejects({ zcode: ["apps/web"], deepseek: ["apps/web"] }, /both own "apps\/web\/\*\*"/);
  // Folder that is itself a shared path.
  rejects({ zcode: ["package.json"] }, /shared path/);
  rejects({ zcode: [".github/workflows/ci"] }, /shared path/);
  // Folder swallowed by another agent's existing manifest lane.
  rejects({ zcode: ["docs/api"] }, /manifest lane "docs\/\*\*"/);
  rejects({ zcode: ["services/api/v2"] }, /manifest lane "services\/api\/\*\*"/);
});

/* ── RE-05b: physical folder & optional worktree scaffolder ───────────────── */

test("scaffoldAssignedFolders creates disjoint folders and only writes missing READMEs", (t) => {
  const dir = makeRepo(t);
  const manifest = manifestFor();
  const assignments = { zcode: ["apps/web"], deepseek: ["services/api"] };

  // Pre-existing folder without a README must be kept, not recreated or wiped.
  write(dir, "services/api/keep.txt", "keep\n");

  const first = scaffoldAssignedFolders({ repoRoot: dir, assignments, manifest, createReadme: true });
  assert.equal(first.ok, true);
  assert.equal(first.dryRun, false);
  assert.deepEqual(first.createdFolders, ["apps/web"]);
  assert.deepEqual(first.existingFolders, ["services/api"]);
  assert.deepEqual(first.lanesByAgent, {
    zcode: ["apps/web/**"],
    deepseek: ["services/api/**"],
  });
  assert.ok(lstatSync(join(dir, "apps/web")).isDirectory());
  assert.ok(lstatSync(join(dir, "services/api")).isDirectory());
  assert.match(readFileSync(join(dir, "apps/web/README.md"), "utf8"), /Assigned to `zcode`/);
  assert.match(readFileSync(join(dir, "services/api/README.md"), "utf8"), /Assigned to `deepseek`/);
  assert.equal(readFileSync(join(dir, "services/api/keep.txt"), "utf8"), "keep\n");
  assert.equal(first.worktrees.length, 0);
  assert.equal(first.layoutPath, null);

  // A second run never overwrites an existing README.
  writeFileSync(join(dir, "apps/web/README.md"), "custom readme\n");
  const second = scaffoldAssignedFolders({ repoRoot: dir, assignments, manifest, createReadme: true });
  assert.deepEqual(second.createdFolders, []);
  assert.deepEqual(second.existingFolders, ["apps/web", "services/api"]);
  assert.deepEqual(second.readmes, []);
  assert.equal(readFileSync(join(dir, "apps/web/README.md"), "utf8"), "custom readme\n");

  // Without createReadme no README is added to a fresh folder.
  const fresh = makeRepo(t);
  const noReadme = scaffoldAssignedFolders({
    repoRoot: fresh,
    assignments: { zcode: ["apps/web"] },
    manifest,
  });
  assert.deepEqual(noReadme.createdFolders, ["apps/web"]);
  assert.equal(existsSync(join(fresh, "apps/web/README.md")), false);
});

test("scaffoldAssignedFolders rejects a file standing where an assigned folder should be", (t) => {
  const dir = makeRepo(t);
  const manifest = manifestFor();
  write(dir, "apps/web", "not a directory\n");
  assert.throws(
    () => scaffoldAssignedFolders({ repoRoot: dir, assignments: { zcode: ["apps/web"] }, manifest }),
    /not a plain directory/,
  );
});

test("scaffoldAssignedFolders dryRun performs zero disk writes and invalid input writes nothing", (t) => {
  const dir = makeRepo(t);
  const manifest = manifestFor();
  const assignments = { zcode: ["apps/web"], deepseek: ["services/api"] };
  const before = snapshotTree(dir);
  const statusBefore = git(dir, "status", "--porcelain=v1");

  const dry = scaffoldAssignedFolders({
    repoRoot: dir,
    assignments,
    manifest,
    useWorktrees: true,
    createReadme: true,
    dryRun: true,
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.createdFolders, ["apps/web", "services/api"]);
  assert.deepEqual(
    dry.worktrees.map((w) => [w.agent, w.branch, w.path, w.created]),
    [
      ["zcode", "feat/zcode", ".worktrees/zcode", true],
      ["deepseek", "feat/deepseek", ".worktrees/deepseek", true],
    ],
  );
  assert.equal(dry.layoutPath, null);
  assert.equal(existsSync(join(dir, "apps")), false);
  assert.equal(existsSync(join(dir, "services")), false);
  assert.equal(existsSync(join(dir, ".worktrees")), false);
  assert.equal(existsSync(join(dir, ".delegator")), false);
  assert.equal(snapshotTree(dir), before, "dryRun changed the working tree");
  assert.equal(git(dir, "status", "--porcelain=v1"), statusBefore, "dryRun changed git status");

  // Validation fails before anything is created.
  assert.throws(
    () =>
      scaffoldAssignedFolders({
        repoRoot: dir,
        assignments: { zcode: ["apps/web"], deepseek: ["../outside"] },
        manifest,
      }),
    /\.\./,
  );
  assert.equal(snapshotTree(dir), before, "failed validation left files behind");
});

test("scaffoldAssignedFolders useWorktrees creates feat/<agent> worktrees resolvable by resolveWorktree", (t) => {
  const dir = makeRepo(t);
  const manifest = manifestFor();
  const assignments = { zcode: ["apps/web"], deepseek: ["services/api"] };

  // Pre-existing branch must be reused instead of failing `worktree add -b`.
  git(dir, "branch", "feat/deepseek");

  const res = scaffoldAssignedFolders({ repoRoot: dir, assignments, manifest, useWorktrees: true });
  assert.equal(res.ok, true);
  assert.equal(res.layoutPath, ".worktrees/layout.json");
  assert.deepEqual(
    res.worktrees.map((w) => ({ agent: w.agent, branch: w.branch, path: w.path, created: w.created, reused: w.reused })),
    [
      { agent: "zcode", branch: "feat/zcode", path: ".worktrees/zcode", created: true, reused: false },
      { agent: "deepseek", branch: "feat/deepseek", path: ".worktrees/deepseek", created: true, reused: false },
    ],
  );

  const layout = JSON.parse(readFileSync(join(dir, ".worktrees/layout.json"), "utf8"));
  assert.equal(layout.format, "thedelegator.local-worktrees.v1");
  assert.equal(layout.project, "demo");
  assert.equal(layout.worktrees.zcode.branch, "feat/zcode");

  for (const agent of ["zcode", "deepseek"]) {
    const tree = join(dir, ".worktrees", agent);
    assert.ok(lstatSync(tree).isDirectory());
    assert.equal(git(tree, "rev-parse", "--abbrev-ref", "HEAD"), `feat/${agent}`);
    assert.equal(
      resolveWorktree(dir, manifest, { worktree: agent, branch: `feat/${agent}` }),
      tree,
    );
  }
  assert.throws(
    () => resolveWorktree(dir, manifest, { worktree: "zcode", branch: "feat/deepseek" }),
    /branch mismatch/,
  );

  // Second run reuses the registered worktrees instead of failing.
  const again = scaffoldAssignedFolders({ repoRoot: dir, assignments, manifest, useWorktrees: true });
  assert.deepEqual(
    again.worktrees.map((w) => [w.agent, w.created, w.reused]),
    [
      ["zcode", false, true],
      ["deepseek", false, true],
    ],
  );
  assert.equal(resolveWorktree(dir, manifest, { worktree: "zcode", branch: "feat/zcode" }), join(dir, ".worktrees", "zcode"));

  // layout.json is required to match the project.
  const noProject = { ...manifest, project: "" };
  assert.throws(
    () => scaffoldAssignedFolders({ repoRoot: dir, assignments, manifest: noProject, useWorktrees: true }),
    /manifest\.project/,
  );
});

/* ── RE-05c: swarm confinement & topology ─────────────────────────────────── */

test("verifySwarmConfinement accepts workers confined to the parent's lanes", () => {
  const manifest = manifestFor();
  const byMap = verifySwarmConfinement({
    agentName: "zcode",
    workerOwns: { implementer: ["apps/web/**"], verifier: ["apps/web/src/**"] },
    manifest,
  });
  assert.equal(byMap.ok, true);
  assert.deepEqual(byMap.workers, [
    { name: "implementer", owns: ["apps/web/**"] },
    { name: "verifier", owns: ["apps/web/src/**"] },
  ]);
  assert.deepEqual(byMap.violations, []);
  assert.deepEqual(byMap.unclaimed, []);

  const byArray = verifySwarmConfinement({
    agentName: "zcode",
    workerOwns: [{ name: "implementer", owns: ["apps/web/index.html"] }],
    manifest,
  });
  assert.equal(byArray.ok, true);
  assert.deepEqual(byArray.parentLanes, ["apps/web/**"]);
});

test("verifySwarmConfinement rejects a worker escaping into a peer's folder or outside the parent", () => {
  const manifest = manifestFor();

  const rejects = (workerOwns, pattern) =>
    assert.throws(
      () => verifySwarmConfinement({ agentName: "zcode", workerOwns, manifest }),
      (err) => {
        assert.equal(err.code, "SWARM_CONFINEMENT_VIOLATION");
        assert.match(err.message, pattern);
        assert.ok(err.problems.length > 0);
        return true;
      },
    );

  // Peer's folder.
  rejects({ implementer: ["services/api/**"] }, /belongs to deepseek/);
  // Broader than the parent's folder.
  rejects({ implementer: ["apps/**"] }, /outside zcode/);
  // Unclaimed path outside every lane.
  rejects({ implementer: ["lib/other/**"] }, /outside zcode/);
  // One worker confined, one escaping.
  rejects({ implementer: ["apps/web/**"], verifier: ["apps/web/../services/api/**"] }, /\.\./);
  // Reserved / unsafe globs.
  rejects({ implementer: [".git/hooks/**"] }, /\.git/);
  rejects({ implementer: [".delegator/swarms/**"] }, /\.delegator/);
  rejects({ implementer: ["/abs/**"] }, /absolute/);

  // A bare string in the array form is not silently accepted as "claims nothing".
  assert.throws(
    () => verifySwarmConfinement({ agentName: "zcode", workerOwns: ["services/api/**"], manifest }),
    /Invalid worker name|must have an array of owns globs/,
  );

  // Parent lane narrower than the worker's claim: `apps/web/*` only owns one level.
  const narrow = {
    agents: {
      zcode: { owns: ["apps/web/*"] },
      deepseek: { owns: ["services/api/**"] },
    },
  };
  assert.throws(
    () => verifySwarmConfinement({ agentName: "zcode", workerOwns: { implementer: ["apps/web/**"] }, manifest: narrow }),
    /SWARM_CONFINEMENT_VIOLATION|outside zcode/,
  );

  // A peer lane nested inside the parent's lane still cannot be claimed.
  const nestedPeer = {
    agents: {
      zcode: { owns: ["apps/web/**"] },
      deepseek: { owns: ["apps/web/secret/**"] },
    },
  };
  assert.throws(
    () => verifySwarmConfinement({ agentName: "zcode", workerOwns: { implementer: ["apps/web/**"] }, manifest: nestedPeer }),
    /overlaps peer "deepseek"/,
  );

  // An agent with no owned lanes cannot host a confined swarm.
  assert.throws(
    () => verifySwarmConfinement({ agentName: "nobody", workerOwns: { implementer: ["apps/web/**"] }, manifest }),
    /owns no lanes/,
  );
});

test("buildSwarmTopology builds default workers, enforces confinement and persists the swarm file", (t) => {
  const dir = makeRepo(t);
  const manifest = manifestFor();
  const res = buildSwarmTopology({
    repoRoot: dir,
    agentName: "zcode",
    assignedFolders: ["apps/web"],
    manifest,
    stack: "node",
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.assignedFolders, ["apps/web"]);
  assert.deepEqual(res.lanes, ["apps/web/**"]);
  assert.deepEqual(
    res.workers.map((w) => [w.name, w.owns]),
    [
      ["implementer", ["apps/web/**"]],
      ["rea-inspector", ["apps/web/**"]],
      ["verifier", ["apps/web/**"]],
    ],
  );
  const file = join(dir, ".delegator", "swarms", "zcode.json");
  assert.equal(res.path, file);
  assert.equal(res.persisted, true);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.version, 1);
  assert.equal(saved.format, "thedelegator.swarm.v1");
  assert.equal(saved.agentName, "zcode");
  assert.equal(saved.project, "demo");
  assert.deepEqual(saved.assignedFolders, ["apps/web"]);
  assert.deepEqual(saved.lanes, ["apps/web/**"]);
  assert.equal(saved.stack, "node");
  assert.equal(saved.reaEnabled, true);
  assert.equal(typeof saved.updatedAt, "string");
  assert.equal(saved.swarmCount, 3);
  assert.deepEqual(
    saved.workers.map((w) => Object.keys(w).sort()),
    [["description", "name", "owns", "reaEnabled", "role", "title"], ["description", "name", "owns", "reaEnabled", "role", "title"], ["description", "name", "owns", "reaEnabled", "role", "title"]],
  );
  assert.deepEqual(
    saved.workers.map((w) => [w.name, w.role, w.title, w.reaEnabled]),
    [
      ["implementer", "implementer", "Implementer", true],
      ["rea-inspector", "rea-inspector", "REA Inspector", true],
      ["verifier", "verifier", "Verifier", true],
    ],
  );

  // reaEnabled: false drops the REA inspector; custom workers append and inherit lanes.
  const custom = buildSwarmTopology({
    repoRoot: dir,
    agentName: "zcode",
    assignedFolders: ["apps/web"],
    manifest,
    reaEnabled: false,
    customWorkers: [{ name: "docs-verifier", owns: ["apps/web/docs/**"] }, "lint-runner"],
    persist: false,
  });
  assert.equal(custom.path, null);
  assert.equal(custom.persisted, false);
  assert.deepEqual(
    custom.workers.map((w) => [w.name, w.owns]),
    [
      ["implementer", ["apps/web/**"]],
      ["verifier", ["apps/web/**"]],
      ["docs-verifier", ["apps/web/docs/**"]],
      ["lint-runner", ["apps/web/**"]],
    ],
  );
});

test("buildSwarmTopology refuses an escaping custom worker before persisting anything", (t) => {
  const dir = makeRepo(t);
  const manifest = manifestFor();
  assert.throws(
    () =>
      buildSwarmTopology({
        repoRoot: dir,
        agentName: "zcode",
        assignedFolders: ["apps/web"],
        manifest,
        customWorkers: [{ name: "rogue", owns: ["services/api/**"] }],
      }),
    (err) => {
      assert.equal(err.code, "SWARM_CONFINEMENT_VIOLATION");
      assert.match(err.message, /rogue/);
      assert.match(err.message, /deepseek/);
      return true;
    },
  );
  assert.equal(existsSync(join(dir, ".delegator", "swarms", "zcode.json")), false);

  assert.throws(
    () =>
      buildSwarmTopology({
        repoRoot: dir,
        agentName: "zcode",
        assignedFolders: ["apps/web"],
        manifest,
        customWorkers: [{ name: "implementer" }],
      }),
    /Duplicate swarm worker/,
  );

  // assignedFolders go through validateFolderAssignments too.
  assert.throws(
    () =>
      buildSwarmTopology({
        repoRoot: dir,
        agentName: "zcode",
        assignedFolders: ["../outside"],
        manifest,
      }),
    /\.\./,
  );
  assert.throws(
    () =>
      buildSwarmTopology({
        repoRoot: dir,
        agentName: "zcode",
        assignedFolders: ["services/api"],
        manifest,
      }),
    /manifest lane/,
  );
});

test("buildSwarmTopology derives folders from the manifest and honours a custom storageDir", (t) => {
  const dir = makeRepo(t);
  const manifest = manifestFor();
  const customStorage = join(dir, "local", ".delegator", "messages");
  const res = buildSwarmTopology({
    repoRoot: dir,
    storageDir: customStorage,
    agentName: "deepseek",
    manifest,
  });
  assert.deepEqual(res.assignedFolders, ["services/api"]);
  assert.deepEqual(res.lanes, ["services/api/**"]);
  assert.equal(res.path, join(dir, "local", ".delegator", "swarms", "deepseek.json"));
  assert.ok(existsSync(res.path));
  assert.equal(existsSync(join(dir, ".delegator", "swarms", "deepseek.json")), false);
});

/* ── RE-05c: status telemetry enrichment ──────────────────────────────────── */

test("inspectTeamStatus enriches agents with assignedFolders and swarmCount without breaking existing fields", (t) => {
  const dir = makeRepo(t);
  const manifest = manifestFor();
  scaffoldAssignedFolders({
    repoRoot: dir,
    assignments: { zcode: ["apps/web"], deepseek: ["services/api"] },
    manifest,
  });
  buildSwarmTopology({ repoRoot: dir, agentName: "zcode", assignedFolders: ["apps/web"], manifest });

  const status = inspectTeamStatus({ root: dir, manifest, assignments: [] });
  const zcode = status.agents.zcode;
  assert.deepEqual(zcode.assignedFolders, ["apps/web"]);
  assert.equal(zcode.swarmCount, 3);
  // Existing fields remain intact.
  for (const key of [
    "name",
    "branch",
    "ref",
    "source",
    "ahead",
    "lastIso",
    "rel",
    "ageMs",
    "pr",
    "agentFiles",
    "peerFiles",
    "strays",
    "unclaimed",
    "localDirty",
    "activeTasks",
    "neverStarted",
    "state",
  ]) {
    assert.ok(key in zcode, `missing existing field ${key}`);
  }
  assert.equal(zcode.name, "zcode");
  assert.equal(zcode.branch, "feat/zcode");

  // No swarm file: folders come from manifest folder lanes, count is zero.
  const deepseek = status.agents.deepseek;
  assert.deepEqual(deepseek.assignedFolders, ["services/api"]);
  assert.equal(deepseek.swarmCount, 0);

  // A malformed swarm file never breaks status.
  write(dir, ".delegator/swarms/deepseek.json", "{not json");
  const malformed = inspectTeamStatus({ root: dir, manifest, assignments: [] });
  assert.equal(malformed.agents.deepseek.swarmCount, 0);
  assert.deepEqual(malformed.agents.deepseek.assignedFolders, ["services/api"]);

  // A lightweight swarm record with assignedFolders + numeric swarmCount is read too.
  write(
    dir,
    ".delegator/swarms/deepseek.json",
    JSON.stringify({ assignedFolders: ["services/api", "services/shared"], swarmCount: 2 }) + "\n",
  );
  const lightweight = inspectTeamStatus({ root: dir, manifest, assignments: [] });
  assert.equal(lightweight.agents.deepseek.swarmCount, 2);
  assert.deepEqual(lightweight.agents.deepseek.assignedFolders, ["services/api", "services/shared"]);
});
