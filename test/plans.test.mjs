/**
 * The delegator writes the plans. Each IDE marks its own phases. The lead
 * marks the main plan. Nobody else does.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chatView } from "../lib/chat-view.mjs";
import { introText } from "../lib/hooks/texts.mjs";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { closeoutFor, plansFor, situation } from "../lib/obligations.mjs";
import { writeBlueprint } from "../lib/blueprint.mjs";
import { markPhase, phaseUid, plansView, writePlan } from "../lib/plans.mjs";
import { nextStep } from "../lib/supervision-tools.mjs";
import { TEAM, cli, makeProject, startHub } from "./team-helpers.mjs";
import { MessageBus } from "../lib/bus.mjs";

const startBus = (ctx) => new MessageBus({ storageDir: ctx.storageDir, persist: true, watch: false });

const led = { ...structuredClone(TEAM), leadership: { lead: "linus", backup: "grace" } };

function start(t) {
  const project = makeProject(t, { manifest: led });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  return { project, ctx };
}

test("the lead writes the main plan and a personal plan, and the page shows both", (t) => {
  const { ctx } = start(t);
  writePlan(ctx, { sender: "linus", for: "main", title: "Ship the pages", detail: "Ada builds, Grace writes.", phases: ["Pages", "Docs", "Review"] });
  writePlan(ctx, { sender: "linus", for: "ada", title: "Ada's pages", phases: ["Login", "Logout"] });
  const view = plansView(ctx, ctx.manifest);
  assert.equal(view.main.title, "Ship the pages");
  assert.deepEqual(view.main.phases.map((p) => p.text), ["Pages", "Docs", "Review"]);
  assert.equal(view.members.find((m) => m.who === "ada").title, "Ada's pages");
  assert.ok(view.main.phases.every((p) => p.uid), "each phase keeps a stable uid");
  const page = chatView({ ...ctx, bus: startBus(ctx) });
  assert.equal(page.plans.main.total, 3);
  assert.equal(page.plans.members.find((m) => m.who === "ada").total, 2);
});

test("only the lead writes a plan, and only the owner marks its phases", (t) => {
  const { ctx } = start(t);
  assert.throws(() => writePlan(ctx, { sender: "ada", for: "main", title: "Mine", phases: ["One"] }), /Only Codex \(linus\)|Only Linus|writes the plans/);
  writePlan(ctx, { sender: "linus", for: "main", title: "Ship", phases: ["Pages"] });
  writePlan(ctx, { sender: "linus", for: "ada", title: "Ada", phases: ["Login"] });
  assert.throws(() => markPhase(ctx, { agent: "ada", plan: "main", phase: "p1" }), /Only/);
  assert.throws(() => markPhase(ctx, { agent: "linus", plan: "ada", phase: "p1" }), /Only Ada|Only .* marks its own/);
  markPhase(ctx, { agent: "ada", plan: "ada", phase: "p1" });
  markPhase(ctx, { agent: "linus", plan: "main", phase: "p1" });
  const view = plansView(ctx, ctx.manifest);
  assert.equal(view.members.find((m) => m.who === "ada").phases[0].done, true);
  assert.equal(view.main.phases[0].done, true);
});

test("the tools and the commands do the same", async (t) => {
  const { project, ctx } = start(t);
  const handler = createMcpStdioHandler({ repoRoot: project.root, manifest: project.manifest(), storageDir: project.storageDir });
  await handler.callTool("delegator_plan", { sender: "linus", for: "main", title: "Ship", phases: ["Pages", "Docs"] });
  await handler.callTool("delegator_plan", { sender: "linus", for: "ada", title: "Ada", phases: ["Login"] });
  await handler.callTool("delegator_phase", { agent: "ada", plan: "ada", phase: "p1" });
  const shown = await handler.callTool("delegator_plans", {});
  assert.equal(shown.members.find((m) => m.who === "ada").done, 1);
  const run = cli(project.root, ["plans"]);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /Main plan: Ship/);
  assert.match(run.out, /\[x\] p1 Login/);
  const next = await handler.callTool("delegator_next", { agent: "linus" });
  assert.ok(next.plans?.some((p) => p.plan === "main" && p.left.length === 2));
});

test("personal prompts sync to .delegator/prompts, inject into hooks, and phases toggle via browser API", async (t) => {
  const manifest = structuredClone(led);
  manifest.agents.ada.model = "grok-4";
  const project = makeProject(t, { manifest });
  const handler = createMcpStdioHandler({ repoRoot: project.root, manifest: project.manifest(), storageDir: project.storageDir });

  await handler.callTool("delegator_plan", {
    sender: "linus",
    for: "main",
    title: "Master rollout",
    detail: "Coordinate backend and UI.",
    phases: ["Backend API", "UI folders"],
  });
  await handler.callTool("delegator_plan", {
    sender: "linus",
    for: "ada",
    title: "Ada UI work",
    detail: "Build collapsible folders.",
    prompt: "Focus only on pages/** and tick each phase as you verify it.",
    phases: ["Sidebar folders", "Prompt card"],
  });

  // Personal prompt file is synced under .delegator/prompts/ and exposed in chatView + hook introText.
  const promptFile = join(project.root, ".delegator", "prompts", "ada.prompt.md");
  assert.equal(existsSync(promptFile), true);
  assert.match(readFileSync(promptFile, "utf8"), /Focus only on pages\/\*\*/);

  const bus = startBus({ storageDir: project.storageDir });
  const s = situation({ repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest(), bus });
  const hookIntro = introText(s, "ada");
  assert.match(hookIntro, /YOUR PLAN/);
  assert.match(hookIntro, /Focus only on pages\/\*\*/);
  assert.match(hookIntro, /\[ \] p1 Sidebar folders/);

  // Agent marks phase done and records its model; agent can also reopen with done=false.
  await handler.callTool("delegator_phase", { agent: "ada", plan: "ada", phase: "p1" });
  const afterDone = chatView({ repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest(), bus });
  const adaPlan = afterDone.plans.members.find((m) => m.who === "ada");
  assert.equal(adaPlan.phases[0].done, true);
  assert.equal(adaPlan.phases[0].doneBy, "ada");
  assert.equal(adaPlan.phases[0].doneModel, "grok-4");
  assert.match(adaPlan.prompt, /Focus only on pages\/\*\*/);
  assert.equal(afterDone.people.human.show, "You");

  await handler.callTool("delegator_phase", { agent: "ada", plan: "ada", phase: "p1", done: false });
  assert.equal(plansView({ repoRoot: project.root, storageDir: project.storageDir }, project.manifest()).members.find((m) => m.who === "ada").phases[0].done, false);

  // User toggles phases directly from the browser via POST /api/chat/phase.
  const hub = await startHub(t, project);
  const blocked = await hub.call("POST", "/api/chat/phase", { plan: "main", phase: "p1", done: true }, { as: "program" });
  assert.equal(blocked.status, 403);
  const checked = await hub.call("POST", "/api/chat/phase", { plan: "main", phase: "p1", done: true }, { as: "page" });
  assert.equal(checked.status, 200);
  assert.equal(checked.json.phase.done, true);
  assert.equal(checked.json.phase.doneBy, "human");
  const unchecked = await hub.call("POST", "/api/chat/phase", { plan: "main", phase: "p1", done: false }, { as: "page" });
  assert.equal(unchecked.status, 200);
  assert.equal(unchecked.json.phase.done, false);
});

test("phase uids stay with the same work when phases are reordered", (t) => {
  const { ctx } = start(t);
  writePlan(ctx, { sender: "linus", for: "ada", title: "Ada", phases: ["Login", "Logout", "Review"] });
  const before = plansView(ctx, ctx.manifest).members.find((m) => m.who === "ada").phases;
  const login = before.find((p) => p.text === "Login");
  writePlan(ctx, { sender: "linus", for: "ada", title: "Ada", phases: ["Review", "Login", "Logout"] });
  const after = plansView(ctx, ctx.manifest).members.find((m) => m.who === "ada").phases;
  assert.deepEqual(after.map((p) => p.text), ["Review", "Login", "Logout"]);
  assert.equal(after.find((p) => p.text === "Login").uid, login.uid);
  assert.equal(after[1].id, "p2");
  markPhase(ctx, { agent: "ada", plan: "ada", phase: login.uid });
  assert.equal(plansView(ctx, ctx.manifest).members.find((m) => m.who === "ada").phases.find((p) => p.uid === login.uid).done, true);
  assert.equal(phaseUid({ text: "Login" }), phaseUid({ text: "Login" }));
});

test("leftover main-plan and personal phases stay the lead's open work", (t) => {
  const { project, ctx } = start(t);
  writePlan(ctx, { sender: "linus", for: "main", title: "Ship", phases: ["Pages", "Docs"] });
  writePlan(ctx, { sender: "linus", for: "grace", title: "Grace's part", phases: ["Mark each phase when done"] });
  const s = situation({ ...ctx, bus: startBus(ctx) });
  const close = closeoutFor(s, "linus");
  assert.ok(close);
  assert.match(close.text, /main plan still has 2 open phases/);
  assert.match(close.text, /personal phase still open/);
  assert.match(close.text, /Grace p1/);
  const next = nextStep(s, "linus");
  assert.equal(next.step.kind, "closeout");
  assert.doesNotMatch(next.text ?? "", /Nothing waits for you/);
  markPhase(ctx, { agent: "linus", plan: "main", phase: "p1" });
  markPhase(ctx, { agent: "linus", plan: "main", phase: "p2" });
  const afterMain = closeoutFor(situation({ ...ctx, bus: startBus(ctx) }), "linus");
  assert.match(afterMain.text, /Grace p1/);
  assert.match(afterMain.text, /Say so instead of going idle/);
  markPhase(ctx, { agent: "grace", plan: "grace", phase: "p1" });
  assert.equal(closeoutFor(situation({ ...ctx, bus: startBus(ctx) }), "linus"), null);
  assert.equal(project.manifest().leadership.lead, "linus");
});

test("the lead is asked for the plans when the main plan or a handoff prompt is missing", (t) => {
  const { ctx } = start(t);
  const empty = situation({ ...ctx, bus: startBus(ctx) });
  const missing = plansFor(empty, "linus");
  assert.ok(missing);
  assert.match(missing.text, /there is no main plan yet/);
  assert.match(missing.text, /handoff prompt/);
  assert.match(missing.text, /Do not wait to be told/);
  assert.equal(plansFor(empty, "ada"), null, "builders are not asked to write the plans");
  const next = nextStep(empty, "linus");
  assert.equal(next.step.kind, "plans");
  assert.doesNotMatch(next.text ?? "", /Nothing waits for you/);

  writePlan(ctx, { sender: "linus", for: "main", title: "Ship", phases: ["Pages"] });
  writePlan(ctx, { sender: "linus", for: "ada", title: "Ada", phases: ["Login"], prompt: "Build pages/**." });
  writePlan(ctx, { sender: "linus", for: "linus", title: "Linus", phases: ["Engine"], prompt: "Build engine/**." });
  writePlan(ctx, { sender: "linus", for: "grace", title: "Grace", phases: ["Docs"] });
  const noPrompt = plansFor(situation({ ...ctx, bus: startBus(ctx) }), "linus");
  assert.ok(noPrompt);
  assert.match(noPrompt.text, /Grace/);
  assert.match(noPrompt.text, /handoff prompt/);

  writePlan(ctx, { sender: "linus", for: "grace", title: "Grace", phases: ["Docs"], prompt: "Write docs/**." });
  markPhase(ctx, { agent: "linus", plan: "main", phase: "p1" });
  markPhase(ctx, { agent: "ada", plan: "ada", phase: "p1" });
  markPhase(ctx, { agent: "linus", plan: "linus", phase: "p1" });
  markPhase(ctx, { agent: "grace", plan: "grace", phase: "p1" });
  assert.equal(plansFor(situation({ ...ctx, bus: startBus(ctx) }), "linus"), null, "a finished plan is not missing");
});

test("blueprint checkboxes follow writePlan and markPhase live, including phase reorder", (t) => {
  const manifest = structuredClone(led);
  manifest.agents.ada.model = "grok-4";
  const project = makeProject(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  const masterPath = join(project.root, ".delegator", "blueprint", "MASTER_TASK_PLAN.md");
  const adaPath = join(project.root, ".delegator", "blueprint", "ide-plans", "ada.md");

  writeBlueprint(ctx, {
    projectName: "Plan Sync",
    idea: "Keep blueprint checkboxes and plans in lockstep.",
    lead: "linus",
    reviewer: "grace",
    agents: [{ name: "linus", owns: ["engine/**"] }, { name: "ada", owns: ["pages/**"] }],
  });
  assert.equal(existsSync(masterPath), true);
  assert.equal(existsSync(adaPath), true);

  writePlan(ctx, { sender: "linus", for: "ada", title: "Ada pages", phases: ["Login", "Logout", "Review"] });
  writePlan(ctx, { sender: "linus", for: "main", title: "Ship it", phases: ["Pages", "Docs"] });

  const phases = plansView(ctx, ctx.manifest).members.find((m) => m.who === "ada").phases;
  const login = phases.find((p) => p.text === "Login");
  markPhase(ctx, { agent: "ada", plan: "ada", phase: "p1" });

  const ideLine = (text) => text.split("\n").find((line) => line.includes(`[${login.uid}]`));
  assert.match(ideLine(readFileSync(adaPath, "utf8")), /^- \[x\] p1 /);
  assert.match(ideLine(readFileSync(adaPath, "utf8")), /doneBy: ada/);
  assert.match(ideLine(readFileSync(adaPath, "utf8")), /doneModel: grok-4/);
  assert.match(ideLine(readFileSync(adaPath, "utf8")), /doneAt: \d{4}-\d{2}-\d{2}T/);
  assert.match(ideLine(readFileSync(masterPath, "utf8")), /^- \[x\] p1 /, "the master plan also shows the builder's checked box");
  assert.match(ideLine(readFileSync(masterPath, "utf8")), /doneBy: ada/);
  assert.match(readFileSync(masterPath, "utf8"), /^- \[ \] p1 \[ph_[a-f0-9]{12}\] — Pages · /m);

  // Reorder: Login moves to p2, keeps its uid, checked state, and attribution.
  writePlan(ctx, { sender: "linus", for: "ada", title: "Ada pages", phases: ["Review", "Login", "Logout"] });
  const after = readFileSync(adaPath, "utf8").split("\n");
  const reviewLine = after.find((line) => /— Review ·/.test(line));
  const loginLine = after.find((line) => line.includes(`[${login.uid}]`));
  assert.match(reviewLine, /^- \[ \] p1 \[ph_[a-f0-9]{12}\] — Review ·/);
  assert.match(loginLine, /^- \[x\] p2 /);
  assert.match(loginLine, /— Login ·/);
  assert.match(loginLine, /doneBy: ada/);
  assert.match(loginLine, /doneModel: grok-4/);
  const masterAfter = readFileSync(masterPath, "utf8");
  const masterLogin = masterAfter.split("\n").find((line) => line.includes(`[${login.uid}]`));
  assert.match(masterLogin, /^- \[x\] p2 /);
  assert.match(masterLogin, /doneBy: ada/);

  // Reopen: both checkboxes return to [ ] and attribution is removed.
  markPhase(ctx, { agent: "ada", plan: "ada", phase: login.uid, done: false });
  for (const path of [adaPath, masterPath]) {
    const line = readFileSync(path, "utf8").split("\n").find((l) => l.includes(`[${login.uid}]`));
    assert.match(line, /^- \[ \] p2 /);
    assert.doesNotMatch(line, /doneBy/);
  }
  assert.equal(plansView(ctx, ctx.manifest).members.find((m) => m.who === "ada").phases.find((p) => p.text === "Login").uid, login.uid);
});
