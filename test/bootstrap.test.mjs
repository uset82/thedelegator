import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resolveAgentWorktree } from "../lib/board.mjs";
import { bootstrapProject, manageAgentSwarm, readProjectBlueprintView } from "../lib/bootstrap.mjs";
import { recentChecks } from "../lib/evidence.mjs";
import { plansView } from "../lib/plans.mjs";
import { HUMAN, loadTeam, openProposals, rememberTeam } from "../lib/team.mjs";

const MOCK_REA = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "rea-agents", version: "7.2.0-mock" } } });
  } else if (msg.method === "tools/list") {
    send({
      id: msg.id,
      result: {
        tools: [
          {
            name: "analyze_web_bundle",
            title: "Analyze Web Bundle",
            description: "Inspect a web bundle structure without executing code.",
            annotations: { destructiveHint: false, idempotentHint: true },
            _meta: { rea: { family: "web" } },
            inputSchema: { type: "object", properties: { path: { type: "string" } } },
          },
        ],
      },
    });
  } else if (msg.method === "tools/call") {
    send({
      id: msg.id,
      result: { content: [{ type: "text", text: "Detected Vite + React SPA with 3 routes." }] },
    });
  }
});
`;

function initGitRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), "delegator-bootstrap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    }).trim();
  git("init", "-b", "main");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo-app", version: "0.1.0" }, null, 2) + "\n");
  git("add", "package.json");
  git("commit", "-m", "initial");
  const mockRea = join(dir, "mock-rea.mjs");
  writeFileSync(mockRea, MOCK_REA, "utf8");
  return { dir, git, mockRea, storageDir: join(dir, ".delegator", "messages") };
}

describe("Project Bootstrap & Swarm Orchestrator (RE-08)", () => {
  it("bootstraps folders, confined swarms, SETTINGUP blueprint, plans, prompts, and REA inspection while preserving TD-01 proposals for agent callers", async (t) => {
    const { dir, storageDir, mockRea } = initGitRepo(t);
    const starterManifest = {
      version: 1,
      project: "demo-app",
      defaultBranch: "main",
      shared: { owner: "antigravity", paths: ["package.json", ".gitignore"] },
      agents: {
        antigravity: { role: "architect", branch: "feat/antigravity", owns: ["docs/**"], ide: "antigravity" },
        zcode: { role: "builder", branch: "feat/zcode", owns: ["legacy-ui/**"], ide: "zcode" },
        deepseek: { role: "builder", branch: "feat/deepseek", owns: ["legacy-api/**"], ide: "dsh" },
      },
      leadership: { lead: "antigravity" },
      supervision: { mode: "block" },
    };
    mkdirSyncSafe(join(dir, ".delegator"));
    writeFileSync(join(dir, ".delegator", "agents.manifest.json"), JSON.stringify(starterManifest, null, 2) + "\n");
    rememberTeam({ repoRoot: dir, storageDir });

    const where = { home: dir, env: { DELEGATOR_REA_CMD: mockRea, ANTIGRAVITY_AGENT: "1" } };
    const res = await bootstrapProject(
      { repoRoot: dir, storageDir, manifest: loadTeam({ repoRoot: dir, storageDir }) },
      {
        sender: "antigravity",
        projectName: "Nova Music Studio",
        idea: "Collaborative browser DAW with real-time synth engine and API backend.",
        stack: "TypeScript, WebAudio, Node.js",
        reaInspectTarget: { tool: "analyze_web_bundle", args: { path: "package.json" } },
        mainPhases: ["Scaffold folders and contracts", "Build UI and API in parallel", "Verify E2E and close out"],
        members: {
          antigravity: {
            job: "Main Delegator & Architecture",
            folders: ["packages/contracts"],
            phases: ["Publish contracts and verify deliveries"],
          },
          zcode: {
            job: "Web DAW Frontend",
            folders: ["apps/web"],
            phases: ["Build mixer and timeline UI"],
            reviewer: "antigravity",
          },
          deepseek: {
            job: "Audio & Project API",
            folders: ["services/api"],
            phases: ["Implement project persistence API"],
            reviewer: "antigravity",
          },
        },
        where,
      },
    );

    assert.equal(res.ok, true);
    assert.equal(res.reaEngine.available, true);
    assert.equal(res.reaInspection?.ok, true);
    assert.equal(recentChecks({ repoRoot: dir, storageDir }).length, 1);

    // Physical folders created
    assert.ok(existsSync(join(dir, "packages", "contracts")));
    assert.ok(existsSync(join(dir, "apps", "web")));
    assert.ok(existsSync(join(dir, "services", "api")));

    // Confined swarms created for all 3 members
    assert.equal(Object.keys(res.swarms).length, 3);
    assert.ok(res.swarms.zcode.workers.some((w) => w.name === "rea-inspector"));
    assert.deepEqual(res.swarms.zcode.lanes, ["apps/web/**"]);

    // Agent caller NEVER mutates approved team lanes directly — opens a TD-01 user proposal
    assert.equal(res.teamChange.mode, "proposed");
    assert.ok(res.teamChange.proposalId);
    assert.equal(openProposals({ repoRoot: dir, storageDir }).length, 1);

    // Blueprint exists under .delegator/blueprint/ (Zero-Footprint default: root stays clean)
    assert.equal(existsSync(join(dir, "mainidea.md")), false);
    const bpView = await readProjectBlueprintView({ repoRoot: dir, storageDir }, { where });
    assert.equal(bpView.blueprint.exists, true);
    assert.ok(bpView.blueprint.files.some((f) => f.name === "mainidea.md" && f.content.includes("Nova Music Studio")));
    assert.ok(bpView.blueprint.files.some((f) => f.name === "MASTER_TASK_PLAN.md"));

    // Main + Personal plans and handoff prompts written
    const plans = plansView({ repoRoot: dir, storageDir }, loadTeam({ repoRoot: dir, storageDir }));
    assert.equal(plans.main.total, 3);
    assert.ok(plans.members.every((m) => m.total >= 1 && m.customPrompt.length > 20));
  });

  it("refuses overlapping folders, swarm confinement escapes, and non-lead agent bootstrap attempts", async (t) => {
    const { dir, storageDir, mockRea } = initGitRepo(t);
    const manifest = {
      version: 1,
      project: "guard-test",
      defaultBranch: "main",
      shared: { owner: "antigravity", paths: ["package.json"] },
      agents: {
        antigravity: { role: "architect", branch: "feat/antigravity", owns: ["core/**"] },
        zcode: { role: "builder", branch: "feat/zcode", owns: ["apps/web/**"] },
      },
      leadership: { lead: "antigravity" },
    };
    mkdirSyncSafe(join(dir, ".delegator"));
    writeFileSync(join(dir, ".delegator", "agents.manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    rememberTeam({ repoRoot: dir, storageDir });
    const where = { home: dir, env: { DELEGATOR_REA_CMD: mockRea } };

    // Non-lead builder cannot bootstrap
    await assert.rejects(
      () =>
        bootstrapProject(
          { repoRoot: dir, storageDir, manifest },
          {
            sender: "zcode",
            projectName: "Illegal",
            idea: "Builder trying to bootstrap",
            members: { zcode: { folders: ["apps/web"] } },
            where,
          },
        ),
      /Only Antigravity/,
    );

    // Overlapping folders rejected before writing
    await assert.rejects(
      () =>
        bootstrapProject(
          { repoRoot: dir, storageDir, manifest },
          {
            sender: "antigravity",
            projectName: "Overlap",
            idea: "Nested folders",
            members: {
              antigravity: { folders: ["apps"] },
              zcode: { folders: ["apps/web"] },
            },
            where,
          },
        ),
      /overlap/i,
    );

    // extraOwns colliding with peer lane, shared.paths, or reserved .git rejected with ZERO disk writes
    for (const badOwns of [["core/**"], ["package.json"], [".git/hooks/**"]]) {
      await assert.rejects(
        () =>
          bootstrapProject(
            { repoRoot: dir, storageDir, manifest },
            {
              sender: "antigravity",
              projectName: "BadExtraOwns",
              idea: "Reject bad extraOwns before scaffolding",
              members: {
                zcode: { folders: ["apps/clean-check"], owns: badOwns },
              },
              where,
            },
          ),
      );
      assert.equal(existsSync(join(dir, "apps", "clean-check")), false, `no folder written for ${badOwns}`);
      assert.equal(existsSync(join(dir, ".delegator", "swarms", "zcode.json")), false, `no swarm written for ${badOwns}`);
    }

    // Swarm worker trying to escape into peer's folder rejected
    await assert.rejects(
      () =>
        manageAgentSwarm(
          { repoRoot: dir, storageDir, manifest },
          {
            sender: "zcode",
            agent: "zcode",
            action: "configure",
            workers: [{ name: "rogue", owns: ["core/**"] }],
            where,
          },
        ),
      /Swarm confinement violation/,
    );

    // Builder configuring a confined worker inside its own folder succeeds
    const validSwarm = await manageAgentSwarm(
      { repoRoot: dir, storageDir, manifest },
      {
        sender: "zcode",
        agent: "zcode",
        action: "configure",
        workers: [{ name: "css-polisher", owns: ["apps/web/styles/**"] }],
        where,
      },
    );
    assert.equal(validSwarm.ok, true);
    assert.ok(validSwarm.topology.workers.some((w) => w.name === "css-polisher"));
  });

  it("applies team changes, worktrees, and --track-blueprint root files when invoked directly by the user", async (t) => {
    const { dir, storageDir } = initGitRepo(t);
    const cleanUserEnv = { DELEGATOR_REA_CMD: "off" };
    const res = await bootstrapProject(
      { repoRoot: dir, storageDir },
      {
        sender: HUMAN,
        via: "page",
        projectName: "Tracked App",
        idea: "Brand new user-bootstrapped repository with worktrees and root blueprint.",
        trackBlueprint: true,
        useWorktrees: true,
        lead: "antigravity",
        members: {
          antigravity: { ide: "antigravity", job: "Delegator", folders: ["packages/core"] },
          workbuddy: { ide: "workbuddy", job: "Backend", folders: ["services/backend"] },
        },
        where: { home: dir, env: cleanUserEnv },
      },
    );

    assert.equal(res.ok, true);
    assert.equal(res.teamChange.mode, "applied");
    assert.equal(existsSync(join(dir, "mainidea.md")), true);
    assert.equal(existsSync(join(dir, "agents.md")), true);
    assert.equal(existsSync(join(dir, "skills.md")), true);
    assert.equal(existsSync(join(dir, "rules.md")), true);
    assert.equal(existsSync(join(dir, "MASTER_TASK_PLAN.md")), true);
    assert.equal(existsSync(join(dir, ".worktrees", "layout.json")), true);
    assert.equal(existsSync(join(dir, ".worktrees", "workbuddy")), true);
    const loaded = loadTeam({ repoRoot: dir, storageDir });
    assert.equal(loaded.agents.workbuddy.worktree, "workbuddy");
    assert.equal(
      resolveAgentWorktree("workbuddy", loaded.agents.workbuddy, loaded, dir).toLowerCase(),
      join(dir, ".worktrees", "workbuddy").toLowerCase(),
    );
  });
});

function mkdirSyncSafe(p) {
  execFileSync(process.execPath, ["-e", `import('node:fs').then(f=>f.mkdirSync(${JSON.stringify(p)},{recursive:true}))`]);
}
