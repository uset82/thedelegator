/**
 * SETTINGUP.md blueprint engine: the 15-section main idea, agents.md,
 * skills.md, rules.md, the master + per-IDE task plans, zero-footprint
 * default, --track-blueprint root mirroring, and live two-way checkbox sync
 * with lib/plans.mjs.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CORE_FILES,
  MAINIDEA_SECTIONS,
  blueprintDir,
  blueprintPath,
  blueprintView,
  readBlueprint,
  syncBlueprintCheckboxes,
  writeBlueprint,
} from "../lib/blueprint.mjs";
import { markPhase, plansView, writePlan } from "../lib/plans.mjs";
import { TEAM, git, makeProject } from "./team-helpers.mjs";

const led = { ...structuredClone(TEAM), leadership: { lead: "linus", backup: "grace", reviewer: "grace" } };

const baseSpec = (extra = {}) => ({
  projectName: "Demo Studio",
  idea: "A small studio dashboard that lets a solo maker track client projects, see deadlines, and export weekly progress notes.",
  trackBlueprint: false,
  lead: "linus",
  reviewer: "grace",
  agents: [
    { name: "linus", ide: "antigravity", model: "gpt-5", role: "Main Delegator", owns: ["engine/**"], workers: ["lead-worker"] },
    { name: "ada", ide: "dsh", model: "grok-4", role: "UI builder", owns: ["pages/**"], workers: ["implementer", "verifier"] },
    { name: "grace", ide: "claude_code", model: "claude-4", role: "Docs and independent review", owns: ["docs/**"] },
  ],
  testCommands: ["node --test test/demo.test.mjs"],
  phases: ["Set up the workspace", "Build the dashboard", "Validate and deliver"],
  agentPlans: {
    linus: { title: "Linus lead plan", phases: ["Set up lanes", "Verify closeout"] },
    ada: { title: "Ada UI plan", phases: ["Build the dashboard UI", "Polish the empty state"] },
    grace: { title: "Grace docs plan", phases: ["Write the operating guide"] },
  },
  ...extra,
});

function start(t, options = {}) {
  const project = makeProject(t, { manifest: led, ...options });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  return { project, ctx };
}

const read = (project, path) => readFileSync(join(project.root, path), "utf8");

test("mainidea.md carries all 15 SETTINGUP sections, optional REA findings, and is deterministic", (t) => {
  const { project, ctx } = start(t);
  assert.equal(readBlueprint(ctx), null, "no blueprint yet");
  assert.equal(syncBlueprintCheckboxes(ctx, project.manifest()), null, "sync is a no-op without a blueprint");

  const reaFindings = {
    tool: "rea_inspect",
    query: "reference studio dashboard",
    summary: "Inspected the reference dashboard.",
    findings: [{ title: "Deadlines", summary: "Grouped by week" }],
    evidenceId: "ev_demo_123",
  };
  const written = writeBlueprint(ctx, baseSpec({ reaFindings }));
  assert.equal(written.projectName, "Demo Studio");
  assert.equal(written.trackBlueprint, false);
  assert.equal(written.agents.length, 3);
  assert.deepEqual(written.plans.main.phases.map((p) => p.text), ["Set up the workspace", "Build the dashboard", "Validate and deliver"]);
  assert.equal(written.plans.members.ada.phases.length, 2);
  assert.ok(written.files.some((f) => f.name === "MASTER_TASK_PLAN.md" && f.path === ".delegator/blueprint/MASTER_TASK_PLAN.md"));

  const stored = readBlueprint(ctx);
  assert.equal(stored.projectName, "Demo Studio");
  assert.equal(stored.trackBlueprint, false);
  assert.equal(stored.reviewer, "grace");
  assert.equal(stored.lead, "linus");
  assert.ok(stored.createdAt && stored.updatedAt);
  assert.equal(stored.plans.members.ada.phases[0].uid, written.plans.members.ada.phases[0].uid);

  const mainidea = read(project, ".delegator/blueprint/mainidea.md");
  for (const title of MAINIDEA_SECTIONS) {
    assert.match(mainidea, new RegExp(`^## ${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"), `missing section: ${title}`);
  }
  assert.match(mainidea, /^## Project name\n\nDemo Studio$/m);
  assert.match(mainidea, /^## Core idea and purpose\n\nA small studio dashboard/m);
  assert.match(mainidea, /^## REA Inspection Findings$/m);
  assert.match(mainidea, /Inspected the reference dashboard\./);
  assert.match(mainidea, /Grouped by week/);
  assert.match(mainidea, /ev_demo_123/);
  assert.match(mainidea, /node --test test\/demo\.test\.mjs/);

  // Same spec => identical markdown (deterministic generation).
  const first = Object.fromEntries(CORE_FILES.map((name) => [name, read(project, `.delegator/blueprint/${name}`)]));
  writeBlueprint(ctx, baseSpec({ reaFindings }));
  const second = Object.fromEntries(CORE_FILES.map((name) => [name, read(project, `.delegator/blueprint/${name}`)]));
  assert.deepEqual(second, first);

  // Optional section is absent when no findings were provided.
  writeBlueprint(ctx, baseSpec());
  const plain = read(project, ".delegator/blueprint/mainidea.md");
  assert.doesNotMatch(plain, /## REA Inspection Findings/);
  for (const title of MAINIDEA_SECTIONS) assert.match(plain, new RegExp(`^## ${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
  assert.equal(readBlueprint(ctx).reaFindings, null);
});

test("agents.md, skills.md, and rules.md document roles, skills, and governance", (t) => {
  const { project, ctx } = start(t);
  writeBlueprint(ctx, baseSpec());

  const agents = read(project, ".delegator/blueprint/agents.md");
  assert.match(agents, /^# Agents — Demo Studio$/m);
  assert.match(agents, /## Main Delegator/);
  assert.match(agents, /Linus \(`linus`\) — chosen by the user/);
  assert.match(agents, /## Independent Reviewer/);
  assert.match(agents, /Grace \(`grace`\)/);
  assert.match(agents, /## Ada \(`ada`\)/);
  assert.match(agents, /Target model: grok-4/);
  assert.match(agents, /Exclusive assigned folders \/ lanes: `pages\/\*\*`/);
  assert.match(agents, /Confined swarm subagents: implementer, verifier — each worker is confined to the parent's assigned folders \(`pages\/\*\*`\)/);
  assert.match(agents, /lead-worker — each worker is confined to the parent's assigned folders \(`engine\/\*\*`\)/);
  assert.match(agents, /only the user/i);
  assert.match(agents, /never reviews or approves/i);

  const skills = read(project, ".delegator/blueprint/skills.md");
  assert.match(skills, /^---\nname: demo-studio-delegator-skills\ndescription:/);
  assert.match(skills, /AgentSkills/);
  assert.match(skills, /delegator_\* workflow/);
  assert.match(skills, /delegator_next/);
  assert.match(skills, /delegator_plan/);
  assert.match(skills, /delegator_phase/);
  assert.match(skills, /delegator_deliver/);
  assert.match(skills, /delegator_rea/);
  assert.match(skills, /auto-evidence/);
  assert.match(skills, /delegator stage --lane --agent=<name>/);
  assert.match(skills, /delegator check --staged --agent=<name>/);
  assert.match(skills, /node --test test\/demo\.test\.mjs/);
  assert.match(skills, /Section 4: Autonomous "Continue" Rules/);
  assert.match(skills, /Read `MASTER_TASK_PLAN\.md` and `ide-plans\/<agent>\.md`/);
  assert.match(skills, /Do not hallucinate, invent requirements, create unrelated features, or unnecessarily reimplement completed functionality/);

  const rules = read(project, ".delegator/blueprint/rules.md");
  assert.match(rules, /^# Rules — Demo Studio$/m);
  assert.match(rules, /Only the user chooses, changes, or removes the Main Delegator/);
  assert.match(rules, /Disjoint folder and lane isolation/);
  assert.match(rules, /Message-first with `delegator_next`/);
  assert.match(rules, /Immediate phase check-off/);
  assert.match(rules, /Never mark untested or unfinished work done/);
  assert.match(rules, /Exact-SHA deliveries/);
  assert.match(rules, /Independent review/);
  assert.match(rules, /Delegator closeout duty/);
  assert.match(rules, /Never push `main` unless the user names `main`/);
  assert.match(rules, /node --test test\/demo\.test\.mjs/);
});

test("MASTER_TASK_PLAN.md and ide-plans/<agent>.md carry checkboxes, dependencies, folders, and acceptance", (t) => {
  const { project, ctx } = start(t);
  const written = writeBlueprint(ctx, baseSpec());

  const master = read(project, ".delegator/blueprint/MASTER_TASK_PLAN.md");
  assert.match(master, /^# Master Task Plan — Demo Studio$/m);
  assert.match(master, /^## Master Plan — Master Task Plan$/m);
  assert.match(master, /^## IDE Task Plans$/m);
  assert.match(master, /^### Ada \(`ada`\)$/m);
  assert.match(master, /^#### Phases$/m);
  assert.match(master, /Assigned folders \/ lanes: `pages\/\*\*`/);
  assert.match(master, /Acceptance criteria/);

  const mainPhase1 = written.plans.main.phases[0].uid;
  const mainPhase2 = written.plans.main.phases[1].uid;
  assert.match(master, new RegExp(`^- \\[ \\] p1 \\[${mainPhase1}\\] — Set up the workspace · dependsOn: none · folders: none \\(shared coordination\\) · acceptance: `, "m"));
  assert.match(master, new RegExp(`^- \\[ \\] p2 \\[${mainPhase2}\\] — Build the dashboard · dependsOn: p1 ·`, "m"));

  const adaPhase = written.plans.members.ada.phases[0];
  assert.match(master, new RegExp(`^- \\[ \\] p1 \\[${adaPhase.uid}\\] — Build the dashboard UI · dependsOn: none · folders: \`pages/\\*\\*\` · acceptance: All checks pass`, "m"));

  const ide = read(project, ".delegator/blueprint/ide-plans/ada.md");
  assert.match(ide, /^# IDE Task Plan — Ada \(`ada`\)$/m);
  assert.match(ide, /Assigned folders \/ lanes: `pages\/\*\*`/);
  assert.match(ide, /Target model: grok-4/);
  assert.match(ide, /Independent reviewer: Grace \(`grace`\)/);
  assert.match(ide, /Confined swarm subagents: implementer, verifier/);
  assert.match(ide, new RegExp(`^- \\[ \\] p1 \\[${adaPhase.uid}\\] — Build the dashboard UI · dependsOn: none · folders: \`pages/\\*\\*\` · acceptance: `, "m"));
  assert.match(ide, /^## Dependencies$/m);
  assert.match(ide, /^## Acceptance criteria$/m);
  assert.match(ide, /`MASTER_TASK_PLAN\.md`/);
  assert.match(ide, /--sha=<exact tested commit>/);

  // Every participating IDE gets its own plan file and the manifest fallback works too.
  for (const name of ["linus", "ada", "grace"]) {
    assert.equal(existsSync(join(project.root, ".delegator", "blueprint", "ide-plans", `${name}.md`)), true, `${name} plan exists`);
  }
  assert.equal(blueprintView(ctx, project.manifest()).files.filter((f) => f.name === "MASTER_TASK_PLAN.md").length, 1);

  // No spec plans at all: fallback checkboxes still exist in the master and per-IDE plans.
  const bare = makeProject(t, { manifest: led });
  const bareCtx = { repoRoot: bare.root, storageDir: bare.storageDir, manifest: bare.manifest() };
  writeBlueprint(bareCtx, { projectName: "Bare", idea: "A bare project with no phases supplied." });
  const bareMaster = read(bare, ".delegator/blueprint/MASTER_TASK_PLAN.md");
  assert.match(bareMaster, /^- \[ \] p1 \[ph_[a-f0-9]{12}\] — /m);
  assert.match(bareMaster, /^### Linus \(`linus`\)$/m);
  assert.match(read(bare, ".delegator/blueprint/ide-plans/linus.md"), /^- \[ \] p1 \[ph_[a-f0-9]{12}\] — /m);
  assert.equal(readBlueprint(bareCtx).agents.length, 3, "manifest members participate when the spec lists no agents");
});

test("zero git footprint by default, optional root mirroring with trackBlueprint, and clean untracking", (t) => {
  const { project, ctx } = start(t, { repo: true });
  assert.equal(git(project.root, "status", "--porcelain"), "", "clean start");

  // Default (trackBlueprint: false): only .delegator/blueprint/ is written and git stays spotless.
  writeBlueprint(ctx, baseSpec());
  assert.equal(git(project.root, "status", "--porcelain"), "", "zero-footprint default keeps git status clean");
  for (const name of CORE_FILES) assert.equal(existsSync(join(project.root, name)), false, `${name} is not mirrored at the root`);
  assert.equal(existsSync(join(project.root, ".delegator", "blueprint", "blueprint.json")), true);
  assert.equal(existsSync(join(project.root, ".delegator", ".gitignore")), true, "keepOutOfGit protects .delegator");

  const viewOff = blueprintView(ctx, project.manifest());
  assert.equal(viewOff.exists, true);
  assert.equal(viewOff.trackBlueprint, false);
  assert.equal(viewOff.projectName, "Demo Studio");
  assert.match(viewOff.summary, /studio dashboard/);
  assert.ok(viewOff.updatedAt);
  assert.deepEqual(
    viewOff.files.map((f) => f.name),
    ["mainidea.md", "agents.md", "skills.md", "rules.md", "MASTER_TASK_PLAN.md", "ide-plans/ada.md", "ide-plans/grace.md", "ide-plans/linus.md"],
  );
  for (const file of viewOff.files) {
    assert.equal(file.path, `.delegator/blueprint/${file.name}`);
    assert.equal(file.tracked, false);
    assert.equal(file.content, read(project, `.delegator/blueprint/${file.name}`));
  }

  // Opt in: mirror the five core markdown documents to the repository root.
  writeBlueprint(ctx, baseSpec({ trackBlueprint: true }));
  for (const name of CORE_FILES) {
    assert.equal(existsSync(join(project.root, name)), true, `${name} mirrored at the root`);
    assert.equal(read(project, name), read(project, `.delegator/blueprint/${name}`), `${name} mirrors its canonical copy`);
  }
  assert.notEqual(git(project.root, "status", "--porcelain"), "", "tracked mirrors are visible to git");
  const viewOn = blueprintView(ctx, project.manifest());
  assert.equal(viewOn.trackBlueprint, true);
  for (const file of viewOn.files.filter((f) => CORE_FILES.includes(f.name))) assert.equal(file.tracked, true);
  for (const file of viewOn.files.filter((f) => f.name.startsWith("ide-plans/"))) assert.equal(file.tracked, false);

  // Untracking removes only mirrors that still match our generated content, leaving git clean again.
  writeBlueprint(ctx, baseSpec({ trackBlueprint: false }));
  for (const name of CORE_FILES) assert.equal(existsSync(join(project.root, name)), false, `${name} removed when untracking`);
  assert.equal(git(project.root, "status", "--porcelain"), "", "git stays clean after untracking");
});

test("git-exclusion works even without a tracked .delegator/ entry in .gitignore", (t) => {
  const { project, ctx } = start(t, { repo: true });
  writeFileSync(join(project.root, ".gitignore"), "");
  git(project.root, "add", ".gitignore");
  git(project.root, "commit", "-qm", "remove delegator ignore");
  writeBlueprint(ctx, baseSpec());
  assert.equal(git(project.root, "status", "--porcelain"), "", "ensureGitExcluded + keepOutOfGit keep the default blueprint out of git");
});

test("blueprintView has the documented empty shape before any blueprint exists", (t) => {
  const { ctx } = start(t);
  assert.deepEqual(blueprintView(ctx, ctx.manifest), {
    exists: false,
    trackBlueprint: false,
    updatedAt: null,
    projectName: "",
    summary: "",
    files: [],
  });
});

test("two-way sync: writePlan and markPhase update master and IDE checkboxes live, including reorder", (t) => {
  const { project, ctx } = start(t);
  // writeBlueprint without any phases/agent plans: everything must be filled in by writePlan.
  writeBlueprint(ctx, {
    projectName: "Sync Lab",
    idea: "Keep plan checkboxes synchronized in both directions.",
    lead: "linus",
    reviewer: "grace",
    agents: [
      { name: "linus", model: "gpt-5", owns: ["engine/**"] },
      { name: "ada", model: "grok-4", owns: ["pages/**"] },
    ],
    testCommands: ["node --test"],
  });
  const masterPath = ".delegator/blueprint/MASTER_TASK_PLAN.md";
  const adaPath = ".delegator/blueprint/ide-plans/ada.md";
  assert.match(read(project, masterPath), /Set up the project structure, context, and disjoint agent lanes/);

  writePlan(ctx, { sender: "linus", for: "main", title: "Ship the studio", detail: "Engine and pages.", phases: ["Ship API", "Ship UI"] });
  assert.match(read(project, masterPath), /^## Master Plan — Ship the studio$/m);
  const mainPhases = plansView(ctx, ctx.manifest).main.phases;
  assert.match(read(project, masterPath), new RegExp(`^- \\[ \\] p1 \\[${mainPhases[0].uid}\\] — Ship API ·`, "m"));
  assert.doesNotMatch(read(project, masterPath), /Set up the project structure, context, and disjoint agent lanes/);

  writePlan(ctx, { sender: "linus", for: "ada", title: "Ada pages", prompt: "Only pages/**.", phases: ["Login", "Logout", "Review"] });
  const adaPhases = plansView(ctx, ctx.manifest).members.find((m) => m.who === "ada").phases;
  const login = adaPhases.find((p) => p.text === "Login");
  const logout = adaPhases.find((p) => p.text === "Logout");
  const review = adaPhases.find((p) => p.text === "Review");
  for (const path of [masterPath, adaPath]) {
    const text = read(project, path);
    assert.match(text, new RegExp(`^- \\[ \\] p1 \\[${login.uid}\\] — Login · dependsOn: none · folders: \`pages/\\*\\*\` · acceptance: `, "m"));
    assert.match(text, new RegExp(`^- \\[ \\] p2 \\[${logout.uid}\\] — Logout · dependsOn: p1 ·`, "m"));
    assert.match(text, new RegExp(`^- \\[ \\] p3 \\[${review.uid}\\] — Review · dependsOn: p2 ·`, "m"));
  }

  // Marking done updates both files immediately with doneBy/doneModel/doneAt attribution.
  markPhase(ctx, { agent: "ada", plan: "ada", phase: login.uid });
  for (const path of [masterPath, adaPath]) {
    const text = read(project, path);
    const loginLine = text.split("\n").find((line) => line.includes(`[${login.uid}]`));
    assert.match(loginLine, /^- \[x\] p1 /, `${path} Login is checked`);
    assert.match(loginLine, /— Login · dependsOn: none/);
    assert.match(loginLine, /doneBy: ada/);
    assert.match(loginLine, /doneModel: grok-4/);
    assert.match(loginLine, /doneAt: \d{4}-\d{2}-\d{2}T/);
    const logoutLine = text.split("\n").find((line) => line.includes(`[${logout.uid}]`));
    assert.match(logoutLine, /^- \[ \] p2 /, "other phases stay unchecked");
    assert.doesNotMatch(logoutLine, /doneBy/);
  }

  // Main-plan phases sync too, with the acting lead and its model.
  markPhase(ctx, { agent: "linus", plan: "main", phase: "p1", model: "gpt-5" });
  const mainLine = read(project, masterPath).split("\n").find((line) => line.includes(`[${mainPhases[0].uid}]`));
  assert.match(mainLine, /^- \[x\] p1 /);
  assert.match(mainLine, /doneBy: linus/);
  assert.match(mainLine, /doneModel: gpt-5/);

  // Reopen: checkbox returns to [ ], attribution is cleared in both files.
  markPhase(ctx, { agent: "ada", plan: "ada", phase: login.uid, done: false });
  for (const path of [masterPath, adaPath]) {
    const line = read(project, path).split("\n").find((l) => l.includes(`[${login.uid}]`));
    assert.match(line, /^- \[ \] p1 /);
    assert.doesNotMatch(line, /doneBy/);
  }

  // Reorder phases: the uid stays with the same work and keeps its checkbox + attribution.
  markPhase(ctx, { agent: "ada", plan: "ada", phase: login.uid });
  writePlan(ctx, { sender: "linus", for: "ada", title: "Ada pages", prompt: "Only pages/**.", phases: ["Review", "Login", "Logout"] });
  const reordered = plansView(ctx, ctx.manifest).members.find((m) => m.who === "ada").phases;
  assert.deepEqual(reordered.map((p) => p.text), ["Review", "Login", "Logout"]);
  assert.equal(reordered.find((p) => p.text === "Login").uid, login.uid, "uid survives reorder");
  for (const path of [masterPath, adaPath]) {
    const lines = read(project, path).split("\n").filter((line) => /^- \[[ x]\] p\d+ \[ph_/.test(line) && /— (Review|Login|Logout) ·/.test(line));
    assert.equal(lines.length, 3, `${path} has three Ada phase lines`);
    assert.match(lines[0], new RegExp(`^- \\[ \\] p1 \\[${review.uid}\\] — Review ·`));
    assert.match(lines[1], new RegExp(`^- \\[x\\] p2 \\[${login.uid}\\] — Login ·`));
    assert.match(lines[1], /doneBy: ada/);
    assert.match(lines[2], new RegExp(`^- \\[ \\] p3 \\[${logout.uid}\\] — Logout ·`));
  }
  const stored = readBlueprint(ctx);
  assert.deepEqual(stored.plans.members.ada.phases.map((p) => p.text), ["Review", "Login", "Logout"]);
  assert.equal(stored.plans.members.ada.phases.find((p) => p.text === "Login").uid, login.uid);
  assert.equal(stored.plans.members.ada.phases.find((p) => p.text === "Login").done, true);
  assert.equal(stored.plans.main.title, "Ship the studio");

  // Direct sync remains safe and idempotent; markdown does not drift.
  const before = read(project, masterPath);
  const synced = syncBlueprintCheckboxes(ctx, project.manifest());
  assert.equal(synced.exists, true);
  assert.equal(synced.projectName, "Sync Lab");
  assert.equal(read(project, masterPath), before);
  assert.equal(existsSync(join(blueprintDir(ctx), "ide-plans", "grace.md")), true, "reviewer participant keeps a plan");
  assert.equal(existsSync(blueprintPath(ctx)), true);
});

test("reordering the main plan keeps checkbox state with its stable uid", (t) => {
  const { project, ctx } = start(t);
  writeBlueprint(ctx, { projectName: "Main Reorder", idea: "Reorder the master plan safely.", lead: "linus", reviewer: "grace", agents: [{ name: "linus", owns: ["engine/**"] }, { name: "ada", owns: ["pages/**"] }] });
  writePlan(ctx, { sender: "linus", for: "main", title: "Master", phases: ["Alpha", "Beta", "Gamma"] });
  const before = plansView(ctx, ctx.manifest).main.phases;
  const beta = before.find((p) => p.text === "Beta");
  markPhase(ctx, { agent: "linus", plan: "main", phase: beta.uid });
  writePlan(ctx, { sender: "linus", for: "main", title: "Master", phases: ["Gamma", "Alpha", "Beta"] });
  const after = plansView(ctx, ctx.manifest).main.phases;
  assert.equal(after.find((p) => p.text === "Beta").uid, beta.uid);
  const master = read(project, ".delegator/blueprint/MASTER_TASK_PLAN.md");
  const lines = master.split("\n").filter((line) => /^- \[[ x]\] p\d+ \[ph_/.test(line) && /— (Alpha|Beta|Gamma)/.test(line));
  assert.match(lines[0], /^- \[ \] p1 \[ph_[a-f0-9]{12}\] — Gamma/);
  assert.match(lines[1], /^- \[ \] p2 \[ph_[a-f0-9]{12}\] — Alpha/);
  assert.match(lines[2], new RegExp(`^- \\[x\\] p3 \\[${beta.uid}\\] — Beta · .*doneBy: linus`));
});
