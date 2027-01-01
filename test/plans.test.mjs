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
import { isWorkingIdeRow, loadPlans, markPhase, openPhases, phaseUid, planForPrompt, planForecast, plansView, writePlan } from "../lib/plans.mjs";
import { nextStep } from "../lib/supervision-tools.mjs";
import { TEAM, cli, fakeClock, makeProject, startHub } from "./team-helpers.mjs";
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

// ── planForecast (TH-01): IDE ticks drive execution mercury, lead ticks verify ──

const forecastManifest = () => ({
  version: 1,
  project: "forecast-demo",
  defaultBranch: "main",
  shared: { owner: "", paths: [] },
  leadership: { lead: "linus", backup: "", reviewer: "claude" },
  agents: {
    linus: { role: "builder", branch: "main", owns: ["engine/**"] },
    ada: { role: "builder", branch: "main", owns: ["pages/**"], model: "grok-4" },
    claude: { role: "reviewer", branch: "main", owns: [] },
    workbuddy: { role: "builder", branch: "main", owns: ["api/**"] },
    opencode: { role: "builder", branch: "main", owns: ["cli/**"] },
  },
});

test("planForecast: IDE phase ticks raise execution mercury; reopening lowers it; Main Plan waits for the lead", (t) => {
  const manifest = forecastManifest();
  const project = makeProject(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  const clock = fakeClock(t);
  writePlan(ctx, { sender: "linus", for: "main", title: "Live thermometer", detail: "Show the plan forecast.", phases: ["Forecast engine", "Thermometer UI", "Closeout verification"] });
  writePlan(ctx, { sender: "linus", for: "linus", title: "Linus lead lane", phases: ["Verify forecast contract"] });
  writePlan(ctx, { sender: "linus", for: "ada", title: "Ada UI lane", phases: ["Forecast engine", "Thermometer UI"] });
  writePlan(ctx, { sender: "linus", for: "claude", title: "Reviewer lane", detail: "Read-only independent review until asked.", phases: ["Independent review"] });
  writePlan(ctx, { sender: "linus", for: "workbuddy", title: "Standby — no thermometer build work", detail: "No thermometer build work unless later assigned.", phases: ["Standby: no thermometer build work unless later assigned an independent review"] });
  writePlan(ctx, { sender: "linus", for: "opencode", title: "Standby — no build work", detail: "On standby.", phases: ["Standby: no build work unless later assigned"] });
  const startedAt = new Date().toISOString();
  const usage = { totals: { totalTokens: 1200, coverage: "partial" } };
  clock.minutes(5);
  const snapshot = (extra = {}) => planForecast({ plans: plansView(ctx, ctx.manifest), manifest: ctx.manifest, usage, now: clock.now(), ...extra });
  const byIde = (forecast) => Object.fromEntries(forecast.perIde.map((m) => [m.who, m]));

  let f = snapshot();
  assert.equal(f.mercuryDone, 0);
  assert.equal(f.mercuryTotal, 3, "linus 1 + ada 2; standby Claude, WorkBuddy, and OpenCode stay out");
  assert.equal(f.mercuryPercent, 0);
  assert.equal(f.verifiedDone, 0);
  assert.equal(f.verifiedTotal, 3);
  assert.equal(f.verifiedPercent, 0);
  assert.equal(f.reviewPending, false);
  assert.equal(f.diverged, false);
  assert.equal(f.startedAt, startedAt);
  assert.equal(f.elapsedMs, 5 * 60_000);
  assert.equal(f.remainingMs, null, "no ETA before two doneAt timestamps exist");
  assert.equal(f.tokensSpent, 1200);
  assert.equal(f.coverage, "partial");
  assert.equal(f.tokensForecast, null, "no token forecast at 0% mercury");
  assert.deepEqual(Object.keys(byIde(f).ada), ["id", "show", "who", "done", "total", "percent", "currentOpenPhase", "lastDoneAt", "standby", "complete"]);
  assert.deepEqual(byIde(f).ada, {
    id: "ada",
    show: "Ada",
    who: "ada",
    done: 0,
    total: 2,
    percent: 0,
    currentOpenPhase: { id: "p1", text: "Forecast engine" },
    lastDoneAt: null,
    standby: false,
    complete: false,
  });
  assert.equal(byIde(f).claude.standby, true, "read-only owns:[] plan is standby");
  assert.equal(byIde(f).workbuddy.standby, true, "standby title/details/phases stay out");
  assert.equal(byIde(f).opencode.standby, true, "'no build work' standby plan stays out");
  assert.equal(byIde(f).linus.standby, false);

  clock.minutes(10); // 15 minutes after start
  const t1 = new Date().toISOString();
  const first = markPhase(ctx, { agent: "ada", plan: "ada", phase: "p1" });
  assert.equal(first.phase.doneAt, t1);
  f = snapshot();
  assert.equal(f.mercuryDone, 1);
  assert.equal(f.mercuryTotal, 3);
  assert.equal(f.mercuryPercent, 33);
  assert.equal(f.verifiedDone, 0);
  assert.equal(f.verifiedPercent, 0, "an IDE tick never moves the lead-verified Main Plan");
  assert.equal(f.reviewPending, true);
  assert.equal(f.diverged, true);
  assert.equal(f.remainingMs, null, "one doneAt is not enough for a median ETA");
  assert.equal(f.elapsedMs, 15 * 60_000);
  assert.equal(f.tokensForecast, Math.round(1200 / 0.33));
  assert.equal(byIde(f).ada.done, 1);
  assert.equal(byIde(f).ada.percent, 50);
  assert.deepEqual(byIde(f).ada.currentOpenPhase, { id: "p2", text: "Thermometer UI" });
  assert.equal(byIde(f).ada.lastDoneAt, t1);

  clock.minutes(20); // 35 minutes after start
  const t2 = new Date().toISOString();
  markPhase(ctx, { agent: "ada", plan: "ada", phase: "p2" });
  f = snapshot();
  assert.equal(f.mercuryDone, 2);
  assert.equal(f.mercuryPercent, 67);
  assert.equal(f.verifiedDone, 0);
  assert.equal(f.verifiedPercent, 0);
  assert.equal(f.reviewPending, true);
  assert.equal(byIde(f).ada.done, 2);
  assert.equal(byIde(f).ada.percent, 100);
  assert.equal(byIde(f).ada.currentOpenPhase, null);
  assert.equal(byIde(f).ada.lastDoneAt, t2);
  // doneAt values 15m and 35m after start: durations 15m and 20m, median 17.5m for the one remaining phase.
  assert.equal(f.remainingMs, 1_050_000);
  assert.equal(f.elapsedMs, 35 * 60_000);
  assert.equal(f.tokensForecast, Math.round(1200 / 0.67));

  // Reopening lowers mercury and removes the ETA signal again; Main Plan is untouched.
  clock.minutes(1);
  markPhase(ctx, { agent: "ada", plan: "ada", phase: "p1", done: false });
  f = snapshot();
  assert.equal(f.mercuryDone, 1);
  assert.equal(f.mercuryPercent, 33);
  assert.equal(f.mercuryDone < 2, true);
  assert.equal(f.verifiedDone, 0);
  assert.equal(f.verifiedPercent, 0);
  assert.equal(f.reviewPending, true);
  assert.equal(f.remainingMs, null);
  assert.deepEqual(byIde(f).ada.currentOpenPhase, { id: "p1", text: "Forecast engine" });

  // Only the lead ticking main changes the verified overlay; it then matches mercury.
  clock.minutes(1);
  markPhase(ctx, { agent: "linus", plan: "main", phase: "p1" });
  f = snapshot();
  assert.equal(f.verifiedDone, 1);
  assert.equal(f.verifiedTotal, 3);
  assert.equal(f.verifiedPercent, 33);
  assert.equal(f.mercuryPercent, 33);
  assert.equal(f.reviewPending, false);
  assert.equal(f.diverged, false);
});

test("planForecast: standby plans stay excluded until activeAgents or a tick brings them in", () => {
  const manifest = {
    agents: {
      ada: { owns: ["pages/**"] },
      claude: { owns: [] },
      workbuddy: { owns: ["api/**"] },
      opencode: { owns: ["cli/**"] },
      grace: { owns: ["docs/**"] },
      mixed: { owns: ["mixed/**"] },
      empty: { owns: ["empty/**"] },
    },
  };
  const phase = (id, text, extra = {}) => ({ id, text, done: false, doneAt: null, ...extra });
  const base = () => ({
    main: { done: 0, total: 4, writtenAt: "2026-06-01T10:00:00.000Z", phases: [] },
    members: [
      { id: "ada", show: "Ada", who: "ada", title: "Pages lane", detail: "", done: 0, total: 2, writtenAt: "2026-06-01T10:00:00.000Z", phases: [phase("p1", "Build pages"), phase("p2", "Polish pages")] },
      { id: "claude", show: "Claude Code", who: "claude", title: "Read-only review", detail: "Independent review until asked.", done: 0, total: 1, writtenAt: "2020-01-01T00:00:00.000Z", phases: [phase("p1", "Review the work")] },
      { id: "workbuddy", show: "WorkBuddy", who: "workbuddy", title: "Standby — no thermometer build work", detail: "Nothing to build unless assigned.", done: 0, total: 1, writtenAt: "2020-01-01T00:00:00.000Z", phases: [phase("p1", "Standby: no thermometer build work unless assigned")] },
      { id: "opencode", show: "OpenCode", who: "opencode", title: "Standby lane", detail: "No build work yet.", done: 0, total: 1, writtenAt: "2020-01-01T00:00:00.000Z", phases: [phase("p1", "Wait for assignment")] },
      { id: "grace", show: "Grace", who: "grace", title: "Docs lane", detail: "", done: 0, total: 2, phases: [phase("p1", "Write the guide"), phase("p2", "Standby: review the guide")] },
      { id: "mixed", show: "Mixed", who: "mixed", title: "Mixed lane", detail: "", done: 0, total: 2, phases: [phase("p1", "Build the feature"), phase("p2", "Standby: maybe later")] },
      { id: "empty", show: "Empty", who: "empty", title: "Empty lane", detail: "", done: 0, total: 0, phases: [] },
    ],
  });
  const at = (extra = {}) => planForecast({ plans: base(), manifest, now: 1_780_000_000_000, ...extra });
  const flags = (forecast) => Object.fromEntries(forecast.perIde.map((m) => [m.who, m.standby]));
  const flag = (forecast, who) => forecast.perIde.find((m) => m.who === who).standby;

  const off = at();
  assert.deepEqual(flags(off), { ada: false, claude: true, workbuddy: true, opencode: true, grace: false, mixed: false, empty: true });
  assert.equal(off.mercuryTotal, 2 + 2 + 2, "only ada, grace, and mixed count");
  assert.equal(off.startedAt, "2026-06-01T10:00:00.000Z", "standby writtenAt values do not start the clock");

  // activeAgents takes an Array or a Set; activating a standby member adds its phases.
  const wb = at({ activeAgents: ["workbuddy"] });
  assert.equal(flag(wb, "workbuddy"), false);
  assert.equal(wb.mercuryTotal, 7);
  assert.equal(flag(at({ activeAgents: ["workbuddy"] }), "opencode"), true, "only named members are activated");
  const activeSet = at({ activeAgents: new Set(["opencode", "claude"]) });
  assert.equal(flag(activeSet, "opencode"), false);
  assert.equal(flag(activeSet, "claude"), false);
  assert.equal(flag(activeSet, "workbuddy"), true);
  assert.equal(activeSet.mercuryTotal, 8);
  assert.equal(flag(at({ activeAgents: ["empty"] }), "empty"), true, "an empty plan (total 0) stays standby even when named active");
  assert.equal(at({ activeAgents: ["empty"] }).mercuryTotal, 6, "activating an empty plan adds no phases");

  // A tick (done > 0) overrides standby even without activeAgents.
  const ticked = base();
  ticked.members[2] = {
    ...ticked.members[2],
    done: 1,
    total: 1,
    phases: [phase("p1", "Standby: no thermometer build work unless assigned", { done: true, doneAt: "2026-06-01T10:05:00.000Z" })],
  };
  const withTick = planForecast({ plans: ticked, manifest, now: 1_780_000_000_000 });
  assert.equal(flag(withTick, "workbuddy"), false);
  assert.equal(withTick.mercuryTotal, 7);
  assert.equal(withTick.mercuryDone, 1);
  assert.equal(withTick.mercuryPercent, 14);

  // Every phase text must match the standby wording; one real phase keeps a member counted.
  assert.equal(flag(off, "grace"), false, "one real phase keeps Grace in despite one standby phase");
  assert.equal(flag(off, "mixed"), false, "mixed phase texts are not all standby");
  const allText = base();
  allText.members[5] = {
    ...allText.members[5],
    done: 0,
    total: 2,
    phases: [phase("p1", "Standby: waiting"), phase("p2", "No build work yet")],
  };
  assert.equal(flag(planForecast({ plans: allText, manifest, now: 1_780_000_000_000 }), "mixed"), true);
});

test("planForecast: elapsed and median remaining time use only valid non-standby timestamps", () => {
  const usage = { totals: { totalTokens: 600, coverage: "partial" } };
  const threeDone = {
    main: { done: 0, total: 5, writtenAt: "2026-01-01T00:00:00.000Z" },
    members: [
      {
        id: "ada",
        show: "Ada",
        who: "ada",
        title: "Ada lane",
        detail: "",
        done: 3,
        total: 5,
        phases: [
          { id: "p1", text: "A", done: true, doneAt: "2026-01-01T00:10:00.000Z" },
          { id: "p2", text: "B", done: true, doneAt: "2026-01-01T00:30:00.000Z" },
          { id: "p3", text: "C", done: true, doneAt: "2026-01-01T01:00:00.000Z" },
          { id: "p4", text: "D", done: false, doneAt: null },
          { id: "p5", text: "E", done: false, doneAt: null },
        ],
      },
    ],
  };
  const f = planForecast({ plans: threeDone, manifest: { agents: { ada: { owns: ["pages/**"] } } }, usage, now: "2026-01-01T01:15:00.000Z" });
  assert.equal(f.startedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(f.elapsedMs, 75 * 60_000);
  assert.equal(f.remainingMs, 40 * 60_000, "durations 10m, 20m, 30m -> median 20m for 2 remaining phases");
  assert.equal(f.mercuryDone, 3);
  assert.equal(f.mercuryTotal, 5);
  assert.equal(f.mercuryPercent, 60);
  assert.equal(f.verifiedPercent, 0);
  assert.equal(f.tokensSpent, 600);
  assert.equal(f.tokensForecast, 1000);
  assert.equal(f.perIde[0].lastDoneAt, "2026-01-01T01:00:00.000Z");
  assert.deepEqual(f.perIde[0].currentOpenPhase, { id: "p4", text: "D" });

  // Even median: 4 doneAt values give durations 10m, 10m, 30m, 4m -> sorted 4,10,10,30 -> median 10m for 1 left.
  const even = {
    main: { done: 0, total: 5, writtenAt: "2026-01-01T00:00:00.000Z" },
    members: [
      {
        id: "ada",
        show: "Ada",
        who: "ada",
        title: "Ada lane",
        detail: "",
        done: 4,
        total: 5,
        phases: [
          { id: "p1", text: "A", done: true, doneAt: "2026-01-01T00:10:00.000Z" },
          { id: "p2", text: "B", done: true, doneAt: "2026-01-01T00:20:00.000Z" },
          { id: "p3", text: "C", done: true, doneAt: "2026-01-01T00:50:00.000Z" },
          { id: "p4", text: "D", done: true, doneAt: "2026-01-01T00:54:00.000Z" },
          { id: "p5", text: "E", done: false, doneAt: null },
        ],
      },
    ],
  };
  assert.equal(planForecast({ plans: even, manifest: { agents: { ada: { owns: ["pages/**"] } } }, now: "2026-01-01T01:00:00.000Z" }).remainingMs, 10 * 60_000);

  // All done: elapsed stops at the latest doneAt (not now), and ETA is zero.
  const complete = {
    main: { done: 2, total: 2, writtenAt: "2026-01-01T00:00:00.000Z" },
    members: [
      {
        id: "ada",
        show: "Ada",
        who: "ada",
        title: "Ada lane",
        detail: "",
        done: 2,
        total: 2,
        phases: [
          { id: "p1", text: "A", done: true, doneAt: "2026-01-01T00:10:00.000Z" },
          { id: "p2", text: "B", done: true, doneAt: "2026-01-01T00:20:00.000Z" },
        ],
      },
    ],
  };
  const done = planForecast({ plans: complete, manifest: { agents: { ada: { owns: ["pages/**"] } } }, usage: { totals: { totalTokens: 500 } }, now: "2026-01-01T05:00:00.000Z" });
  assert.equal(done.elapsedMs, 20 * 60_000);
  assert.equal(done.remainingMs, 0);
  assert.equal(done.mercuryPercent, 100);
  assert.equal(done.verifiedPercent, 100);
  assert.equal(done.reviewPending, false);
  assert.equal(done.tokensForecast, 500);
  assert.equal(done.coverage, "none");

  // Every doneAt on one millisecond and no writtenAt: fall back to elapsed / tick count.
  const collided = {
    main: { done: 0, total: 3, writtenAt: null, phases: [] },
    members: [
      {
        id: "ada",
        show: "Ada",
        who: "ada",
        title: "Ada lane",
        detail: "",
        done: 2,
        total: 3,
        writtenAt: null,
        phases: [
          { id: "p1", text: "A", done: true, doneAt: "2026-01-01T00:10:00.000Z" },
          { id: "p2", text: "B", done: true, doneAt: "2026-01-01T00:10:00.000Z" },
          { id: "p3", text: "C", done: false, doneAt: null },
        ],
      },
    ],
  };
  const same = planForecast({ plans: collided, now: "2026-01-01T00:30:00.000Z" });
  assert.equal(same.startedAt, "2026-01-01T00:10:00.000Z");
  assert.equal(same.elapsedMs, 20 * 60_000);
  assert.equal(same.remainingMs, 10 * 60_000, "(elapsed 20m / 2 ticks) * 1 remaining phase");

  // Invalid doneAt values are ignored: one valid tick is not enough for an ETA.
  const invalid = {
    main: { done: 0, total: 3, writtenAt: "2026-01-01T00:00:00.000Z" },
    members: [
      {
        id: "ada",
        show: "Ada",
        who: "ada",
        title: "Ada lane",
        detail: "",
        done: 2,
        total: 3,
        phases: [
          { id: "p1", text: "A", done: true, doneAt: "not-a-date" },
          { id: "p2", text: "B", done: true, doneAt: "2026-01-01T00:10:00.000Z" },
          { id: "p3", text: "C", done: false, doneAt: null },
        ],
      },
    ],
  };
  const partial = planForecast({ plans: invalid, now: "2026-01-01T00:20:00.000Z" });
  assert.equal(partial.remainingMs, null);
  assert.equal(partial.perIde[0].lastDoneAt, "2026-01-01T00:10:00.000Z");
  assert.equal(partial.startedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(partial.elapsedMs, 20 * 60_000);
});

test("planForecast: tokens are tokens-only, honest at 0%, and carry coverage", () => {
  const plans = {
    main: { done: 0, total: 2, writtenAt: "2026-01-01T00:00:00.000Z" },
    members: [
      {
        id: "ada",
        show: "Ada",
        who: "ada",
        title: "Ada lane",
        detail: "",
        done: 1,
        total: 2,
        phases: [
          { id: "p1", text: "A", done: true, doneAt: "2026-01-01T00:10:00.000Z" },
          { id: "p2", text: "B", done: false, doneAt: null },
        ],
      },
    ],
  };
  const manifest = { agents: { ada: { owns: ["pages/**"] } } };
  const at = (extra) => planForecast({ plans, manifest, now: 1_780_000_000_000, ...extra });

  assert.equal(at({}).mercuryPercent, 50);
  // totals.totalTokens wins; top-level totalTokens is the fallback.
  const fromTotals = at({ usage: { totals: { totalTokens: 1000, coverage: "partial" }, totalTokens: 999 } });
  assert.equal(fromTotals.tokensSpent, 1000);
  assert.equal(fromTotals.coverage, "partial");
  assert.equal(fromTotals.tokensForecast, 2000);
  const fromTop = at({ usage: { totalTokens: 800, coverage: "complete" } });
  assert.equal(fromTop.tokensSpent, 800);
  assert.equal(fromTop.coverage, "complete");
  assert.equal(fromTop.tokensForecast, 1600);

  // Zero tokens is real data, not missing.
  const zero = at({ usage: { totals: { totalTokens: 0, coverage: "complete" } } });
  assert.equal(zero.tokensSpent, 0);
  assert.equal(zero.tokensForecast, 0);

  // Missing usage: nulls and "none", never a made-up number.
  const missing = at({ usage: null });
  assert.equal(missing.tokensSpent, null);
  assert.equal(missing.tokensForecast, null);
  assert.equal(missing.coverage, "none");
  const noTotals = at({ usage: {} });
  assert.equal(noTotals.tokensSpent, null);
  assert.equal(noTotals.coverage, "none");
  assert.equal(noTotals.tokensForecast, null);

  // USD-like fields are never treated as tokens.
  const usdOnly = at({ usage: { totals: { costUsd: 12.5, totalCost: 9 }, totalUsd: 12.5, coverage: "complete" } });
  assert.equal(usdOnly.tokensSpent, null);
  assert.equal(usdOnly.tokensForecast, null);

  // Coverage falls back to the top-level value; unknown coverage stays "none".
  assert.equal(at({ usage: { totals: { totalTokens: 10 } } }).coverage, "none");
  assert.equal(at({ usage: { coverage: "partial" } }).coverage, "partial");
  assert.equal(at({ usage: { coverage: "partial" } }).tokensForecast, null);

  // 0% mercury never forecasts tokens even with usage present.
  const zeroMercury = planForecast({
    plans: {
      main: plans.main,
      members: [
        {
          ...plans.members[0],
          done: 0,
          phases: [
            { id: "p1", text: "A", done: false, doneAt: null },
            { id: "p2", text: "B", done: false, doneAt: null },
          ],
        },
      ],
    },
    manifest,
    usage: { totals: { totalTokens: 5000, coverage: "complete" } },
    now: 1_780_000_000_000,
  });
  assert.equal(zeroMercury.mercuryPercent, 0);
  assert.equal(zeroMercury.tokensSpent, 5000);
  assert.equal(zeroMercury.tokensForecast, null);
});

test("planForecast: accepts both plansView and loadPlans shapes, and defaults safely", (t) => {
  const manifest = forecastManifest();
  const project = makeProject(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  writePlan(ctx, { sender: "linus", for: "main", title: "Ship", phases: ["One", "Two"] });
  writePlan(ctx, { sender: "linus", for: "ada", title: "Ada", phases: ["A", "B", "C"] });
  writePlan(ctx, { sender: "linus", for: "linus", title: "Linus", phases: ["L"] });
  markPhase(ctx, { agent: "ada", plan: "ada", phase: "p1" });
  const now = Date.now() + 60_000;
  const usage = { totals: { totalTokens: 300, coverage: "complete" } };
  const fromView = planForecast({ plans: plansView(ctx, ctx.manifest), manifest: ctx.manifest, usage, now });
  const fromRaw = planForecast({ plans: loadPlans(ctx), manifest: ctx.manifest, usage, now });
  for (const key of ["mercuryDone", "mercuryTotal", "mercuryPercent", "verifiedDone", "verifiedTotal", "verifiedPercent", "reviewPending", "diverged", "startedAt", "elapsedMs", "remainingMs", "tokensSpent", "coverage", "tokensForecast"]) {
    assert.deepEqual(fromRaw[key], fromView[key], `loadPlans and plansView agree on ${key}`);
  }
  for (const who of ["ada", "linus"]) {
    assert.deepEqual(fromRaw.perIde.find((m) => m.who === who), fromView.perIde.find((m) => m.who === who), `${who} perIde row agrees`);
  }
  assert.equal(fromView.mercuryDone, 1);
  assert.equal(fromView.mercuryTotal, 4);
  assert.equal(fromView.mercuryPercent, 25);
  assert.equal(fromView.perIde.find((m) => m.who === "ada").show, "Ada");
  assert.equal(fromView.perIde.find((m) => m.who === "ada").percent, 33);
  assert.equal(fromRaw.perIde.find((m) => m.who === "ada").percent, 33);

  const empty = planForecast();
  assert.deepEqual(empty, {
    mercuryDone: 0,
    mercuryTotal: 0,
    mercuryPercent: 0,
    verifiedDone: 0,
    verifiedTotal: 0,
    verifiedPercent: 0,
    reviewPending: false,
    diverged: false,
    perIde: [],
    startedAt: null,
    elapsedMs: null,
    remainingMs: null,
    tokensSpent: null,
    coverage: "none",
    tokensForecast: null,
  });
});

test("planForecast: perIde complete flips on the last personal tick and clears on reopen/--undo", (t) => {
  const manifest = forecastManifest();
  const project = makeProject(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  writePlan(ctx, { sender: "linus", for: "main", title: "Complete flag", phases: ["One", "Two"] });
  writePlan(ctx, { sender: "linus", for: "linus", title: "Linus lane", phases: ["Lead check"] });
  writePlan(ctx, { sender: "linus", for: "ada", title: "Ada lane", phases: ["First", "Second"] });
  writePlan(ctx, { sender: "linus", for: "workbuddy", title: "Standby — no thermometer build work", detail: "No build work unless assigned.", phases: ["Standby: no build work unless assigned"] });
  const forecast = () => planForecast({ plans: plansView(ctx, ctx.manifest), manifest: ctx.manifest, now: Date.now() });
  const rows = () => Object.fromEntries(forecast().perIde.map((m) => [m.who, m]));

  let ide = rows();
  for (const who of ["linus", "ada", "claude", "workbuddy", "opencode"]) assert.equal(ide[who].complete, false, `${who} starts incomplete`);
  assert.equal(ide.ada.total, 2);
  assert.equal(ide.claude.total, 0, "Claude has an empty plan");
  assert.equal(ide.claude.standby, true);
  assert.equal(ide.workbuddy.total, 1, "WorkBuddy has an unfinished standby phase");
  assert.equal(ide.workbuddy.standby, true);
  assert.equal(ide.workbuddy.complete, false, "unfinished standby stays complete:false");
  assert.equal(ide.claude.complete, false, "an empty plan stays complete:false");

  markPhase(ctx, { agent: "ada", plan: "ada", phase: "p1" });
  ide = rows();
  assert.equal(ide.ada.done, 1);
  assert.equal(ide.ada.total, 2);
  assert.equal(ide.ada.percent, 50);
  assert.equal(ide.ada.complete, false, "a partial plan is not complete");

  markPhase(ctx, { agent: "ada", plan: "ada", phase: "p2" });
  ide = rows();
  assert.equal(ide.ada.done, 2);
  assert.equal(ide.ada.total, 2);
  assert.equal(ide.ada.percent, 100);
  assert.equal(ide.ada.complete, true, "the last personal-phase tick sets complete");
  assert.equal(ide.workbuddy.complete, false, "unfinished standby is never complete");
  assert.equal(ide.claude.complete, false, "empty plans are never complete");
  assert.equal(ide.linus.complete, false, "untouched plans are not complete");
  assert.equal(forecast().mercuryDone, 2);
  assert.equal(forecast().mercuryPercent, 67);

  // CLI --undo is the reopen path used by agents and the plan UI.
  const undone = cli(project.root, ["phase", "p2", "--agent=ada", "--undo"]);
  assert.equal(undone.code, 0, undone.err);
  ide = rows();
  assert.equal(ide.ada.done, 1);
  assert.equal(ide.ada.percent, 50);
  assert.equal(ide.ada.complete, false, "reopen/--undo clears complete");
  assert.deepEqual(ide.ada.currentOpenPhase, { id: "p2", text: "Second" });
  assert.equal(ide.ada.lastDoneAt !== null, true);
  const afterUndo = forecast();
  assert.equal(afterUndo.mercuryDone, 1);
  assert.equal(afterUndo.mercuryPercent, 33);
  assert.equal(afterUndo.reviewPending, true, "the verified Main Plan is untouched by the reopen");
  assert.equal(afterUndo.verifiedDone, 0);

  // done:false through markPhase clears complete too.
  markPhase(ctx, { agent: "ada", plan: "ada", phase: "p2" });
  assert.equal(rows().ada.complete, true);
  markPhase(ctx, { agent: "ada", plan: "ada", phase: "p2", done: false });
  assert.equal(rows().ada.complete, false);
});

// ── SL-03: Second Leader and parallel tracks ────────────────────────────────

const tracksManifest = () => ({
  version: 1,
  project: "tracks-demo",
  defaultBranch: "main",
  shared: { owner: "", paths: [] },
  leadership: { lead: "linus", secondLead: "grok", backup: "", reviewer: "ada" },
  agents: {
    linus: { role: "builder", branch: "feat/linus", owns: ["engine/**"] },
    grok: { role: "builder", branch: "feat/grok", owns: ["parallel/**"] },
    ada: { role: "builder", branch: "feat/ada", owns: ["pages/**"] },
    grace: { role: "builder", branch: "feat/grace", owns: ["docs/**"] },
  },
});

test("secondLead writes a parallel track without overwriting the active Main Plan; tracks expose their own forecast and complete flags", (t) => {
  const manifest = tracksManifest();
  const project = makeProject(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };

  writePlan(ctx, { sender: "linus", for: "main", title: "Primary project", phases: ["Main one", "Main two"] });
  let view = plansView(ctx, ctx.manifest);
  assert.deepEqual(view.tracks.map((t) => t.id), ["main"], "only the primary track exists before the Second Leader writes");
  assert.equal(view.tracks[0].forecast.verifiedTotal, 2);

  // Untracked for:"main" by the Second Leader auto-routes to track "second" while the Main Plan is open.
  writePlan(ctx, { sender: "grok", for: "main", title: "Parallel project", phases: ["Second one", "Second two"] });
  view = plansView(ctx, ctx.manifest);
  assert.equal(view.main.title, "Primary project", "the Main Delegator's active plan is untouched");
  assert.deepEqual(view.main.phases.map((p) => p.text), ["Main one", "Main two"]);
  assert.deepEqual(view.tracks.map((t) => t.id), ["main", "second"]);
  assert.equal(view.tracks[0].track, "main");
  assert.equal(view.tracks[1].track, "second");
  assert.equal(view.tracks[1].title, "Parallel project");
  assert.deepEqual(view.tracks[1].phases.map((p) => p.text), ["Second one", "Second two"]);
  assert.equal(view.tracks[0].complete, false);
  assert.equal(view.tracks[1].complete, false);
  assert.equal(view.tracks[1].planForecast, view.tracks[1].forecast);
  assert.equal(view.tracks[0].forecast.verifiedDone, 0);
  assert.equal(view.tracks[0].forecast.verifiedTotal, 2);
  assert.equal(view.tracks[1].forecast.verifiedDone, 0);
  assert.equal(view.tracks[1].forecast.verifiedTotal, 2);
  const stored = loadPlans(ctx);
  assert.equal(stored.main.title, "Primary project");
  assert.equal(stored.tracks.main.main.title, "Primary project");
  assert.equal(stored.tracks.second.main.title, "Parallel project");

  // Personal plans are namespaced per track: the second track does not overwrite the primary one.
  writePlan(ctx, { sender: "linus", for: "ada", title: "Ada primary", phases: ["Ada main A", "Ada main B"] });
  writePlan(ctx, { sender: "grok", for: "ada", track: "second", title: "Ada parallel", phases: ["Ada parallel A"] });
  view = plansView(ctx, ctx.manifest);
  assert.equal(view.members.find((m) => m.who === "ada").title, "Ada primary");
  assert.equal(view.members.find((m) => m.who === "ada").total, 2);
  const secondBefore = view.tracks.find((t) => t.id === "second");
  assert.equal(secondBefore.members.find((m) => m.who === "ada").title, "Ada parallel");
  assert.equal(secondBefore.members.find((m) => m.who === "ada").total, 1);
  assert.equal(secondBefore.members.find((m) => m.who === "ada").track, "second");
  assert.equal(secondBefore.forecast.mercuryTotal, 1);
  assert.equal(secondBefore.forecast.perIde.find((p) => p.who === "ada").complete, false);

  // A tick in the parallel track moves only that track's mercury and complete flags.
  markPhase(ctx, { agent: "ada", plan: "ada", track: "second", phase: "p1" });
  view = plansView(ctx, ctx.manifest);
  const mainTrack = view.tracks.find((t) => t.id === "main");
  const secondTrack = view.tracks.find((t) => t.id === "second");
  assert.equal(mainTrack.forecast.mercuryDone, 0);
  assert.equal(mainTrack.forecast.mercuryTotal, 2, "ada's primary plan only; the other members have no personal plans");
  assert.equal(mainTrack.forecast.perIde.find((p) => p.who === "ada").complete, false);
  assert.equal(secondTrack.forecast.mercuryDone, 1);
  assert.equal(secondTrack.forecast.mercuryTotal, 1);
  assert.equal(secondTrack.forecast.mercuryPercent, 100);
  assert.equal(secondTrack.forecast.perIde.find((p) => p.who === "ada").complete, true);
  assert.equal(secondTrack.forecast.perIde.find((p) => p.who === "ada").percent, 100);

  // The Second Leader marks their track's Main Plan; the primary lead marks the primary Main Plan.
  markPhase(ctx, { agent: "grok", plan: "main", track: "second", phase: "p1" });
  assert.ok(openPhases(ctx, "grok", ctx.manifest).some((p) => p.plan === "main" && p.track === "second" && p.left.length === 1));
  assert.ok(openPhases(ctx, "linus", ctx.manifest).some((p) => p.plan === "main" && p.track === "main" && p.left.length === 2));
  markPhase(ctx, { agent: "grok", plan: "main", phase: "p2" }); // auto-routes to "second" without track
  markPhase(ctx, { agent: "linus", plan: "main", phase: "p1" });
  view = plansView(ctx, ctx.manifest);
  const mainAfter = view.tracks.find((t) => t.id === "main");
  const secondAfter = view.tracks.find((t) => t.id === "second");
  assert.equal(mainAfter.main.done, 1);
  assert.equal(mainAfter.main.total, 2);
  assert.equal(secondAfter.main.done, 2);
  assert.equal(secondAfter.main.total, 2);
  assert.equal(mainAfter.complete, false);
  assert.equal(secondAfter.complete, true);
  assert.equal(mainAfter.forecast.verifiedPercent, 50);
  assert.equal(secondAfter.forecast.verifiedPercent, 100);
  assert.equal(view.main.done, 1, "the second track never touched the primary Main Plan");
  assert.equal(openPhases(ctx, "grok", ctx.manifest).some((p) => p.plan === "main" && p.track === "second"), false, "a complete track Main Plan has no open phases left");

  // Each leader's prompt shows their own Main Plan, not the other track's.
  const grokPrompt = planForPrompt(ctx, "grok", ctx.manifest).join("\n");
  assert.match(grokPrompt, /Parallel project/);
  assert.doesNotMatch(grokPrompt, /Primary project/);
  const linusPrompt = planForPrompt(ctx, "linus", ctx.manifest).join("\n");
  assert.match(linusPrompt, /Primary project/);
  assert.doesNotMatch(linusPrompt, /Parallel project/);
});

test("secondLead cannot overwrite or mark the Main Delegator's active Main Plan; track ownership is enforced", (t) => {
  const manifest = tracksManifest();
  const project = makeProject(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  writePlan(ctx, { sender: "linus", for: "main", title: "Primary project", phases: ["Main one", "Main two"] });

  // Explicit track "main" is refused while the primary Main Plan is open.
  assert.throws(() => writePlan(ctx, { sender: "grok", for: "main", track: "main", title: "Hijack", phases: ["Bad"] }), /Main Plan is still active|instead of overwriting/);
  assert.equal(plansView(ctx, ctx.manifest).main.title, "Primary project");
  // The primary lead cannot write the second track; a non-leader cannot write plans at all.
  assert.throws(() => writePlan(ctx, { sender: "linus", for: "main", track: "second", title: "Not yours", phases: ["Bad"] }), /Second Leader|writes track/);
  assert.throws(() => writePlan(ctx, { sender: "ada", for: "main", title: "Mine", phases: ["No"] }), /Only .*writes the plans/);
  // The Second Leader cannot mark the primary Main Plan or a second track that does not exist.
  assert.throws(() => markPhase(ctx, { agent: "grok", plan: "main", track: "main", phase: "p1" }), /Only Linus|Main Plan/);
  assert.throws(() => markPhase(ctx, { agent: "grok", plan: "main", track: "second", phase: "p1" }), /no "second" track Main Plan/);
  assert.throws(() => markPhase(ctx, { agent: "grok", plan: "main", phase: "p1" }), /no "second" track Main Plan/);
  assert.equal(plansView(ctx, ctx.manifest).main.done, 0, "the primary Main Plan is unchanged");

  // The Second Leader opens their own track; only they (or the author) mark its Main Plan.
  writePlan(ctx, { sender: "grok", for: "main", title: "Parallel project", phases: ["Second one"] });
  assert.throws(() => markPhase(ctx, { agent: "linus", plan: "main", track: "second", phase: "p1" }), /Only Grok|marks the "second" track Main Plan/);
  assert.throws(() => writePlan(ctx, { sender: "linus", for: "ada", track: "second", title: "Cross", phases: ["No"] }), /Second Leader|writes track/);
  markPhase(ctx, { agent: "grok", plan: "main", track: "second", phase: "p1" });
  let view = plansView(ctx, ctx.manifest);
  assert.equal(view.tracks.find((t) => t.id === "second").main.done, 1);
  assert.equal(view.main.done, 0, "the second track stays isolated from the main track");

  // Once the primary Main Plan is complete, untracked for:"main" stays on "main" (it is no longer active).
  markPhase(ctx, { agent: "linus", plan: "main", phase: "p1" });
  markPhase(ctx, { agent: "linus", plan: "main", phase: "p2" });
  assert.equal(plansView(ctx, ctx.manifest).tracks.find((t) => t.id === "main").complete, true);
  writePlan(ctx, { sender: "grok", for: "main", title: "Next primary work", phases: ["Next one"] });
  view = plansView(ctx, ctx.manifest);
  assert.equal(view.main.title, "Next primary work", "the auto-route only protects an active Main Plan");
  assert.equal(view.tracks.find((t) => t.id === "second").main.title, "Parallel project", "the second track is unchanged");
  // As the author of the new main plan, the Second Leader can mark it without track.
  markPhase(ctx, { agent: "grok", plan: "main", phase: "p1" });
  assert.equal(plansView(ctx, ctx.manifest).main.done, 1);
});

// ── UP5-02: wave-accurate activeAgents / inactiveAgents ─────────────────────

const up5Manifest = () => ({
  version: 1,
  project: "up5-demo",
  defaultBranch: "main",
  shared: { owner: "", paths: [] },
  leadership: { lead: "linus", backup: "", reviewer: "vsc" },
  agents: {
    linus: { role: "builder", branch: "feat/linus", owns: ["engine/**"] },
    ada: { role: "builder", branch: "feat/ada", owns: ["pages/**"] },
    opencode: { role: "builder", branch: "feat/opencode", owns: ["cli/**"] },
    vsc: { role: "reviewer", branch: "feat/vsc", owns: [] },
  },
});

test("planForecast: transferred 0-tick inactiveAgents flip standby and lift 12/15 (80%) to 12/12 (100%)", () => {
  const manifest = { agents: { ada: { owns: ["pages/**"] }, opencode: { owns: ["cli/**"] } } };
  const doneAt = (n) => `2026-01-01T00:${String(n).padStart(2, "0")}:00.000Z`;
  const open = (id, text) => ({ id, text, done: false, doneAt: null });
  const plans = {
    main: { done: 0, total: 3, writtenAt: "2026-01-01T00:00:00.000Z", phases: [] },
    members: [
      {
        id: "ada",
        show: "Ada",
        who: "ada",
        title: "Pages lane",
        done: 12,
        total: 12,
        writtenAt: "2026-01-01T00:00:00.000Z",
        phases: Array.from({ length: 12 }, (_, i) => ({ id: `p${i + 1}`, text: `Page ${i + 1}`, done: true, doneAt: doneAt(i + 1) })),
      },
      {
        id: "opencode",
        show: "OpenCode",
        who: "opencode",
        title: "CLI carry-over",
        detail: "",
        done: 0,
        total: 3,
        phases: [open("p1", "Carry one"), open("p2", "Carry two"), open("p3", "Carry three")],
      },
    ],
  };
  const now = "2026-01-01T01:00:00.000Z";
  const base = planForecast({ plans, manifest, now });
  assert.equal(base.mercuryDone, 12);
  assert.equal(base.mercuryTotal, 15);
  assert.equal(base.mercuryPercent, 80);
  const ocBefore = base.perIde.find((p) => p.who === "opencode");
  assert.equal(ocBefore.standby, false);
  assert.equal(ocBefore.complete, false);
  assert.equal(isWorkingIdeRow(ocBefore), true);
  assert.equal(isWorkingIdeRow(base.perIde.find((p) => p.who === "ada")), true);

  const transferred = planForecast({ plans, manifest, inactiveAgents: ["opencode"], now });
  const ocAfter = transferred.perIde.find((p) => p.who === "opencode");
  assert.equal(ocAfter.standby, true, "a transferred 0-tick plan becomes standby");
  assert.equal(ocAfter.complete, false);
  assert.equal(ocAfter.total, 3, "the row still exists and keeps its own counts");
  assert.equal(isWorkingIdeRow(ocAfter), false);
  assert.equal(transferred.mercuryDone, 12);
  assert.equal(transferred.mercuryTotal, 12, "the transferred 0-tick plan leaves the denominator");
  assert.equal(transferred.mercuryPercent, 100);
  const transferredSet = planForecast({ plans, manifest, inactiveAgents: new Set(["opencode"]), now });
  assert.equal(transferredSet.perIde.find((p) => p.who === "opencode").standby, true);
  assert.equal(transferredSet.mercuryTotal, 12);

  // activeAgents wins if the same member also appears in inactiveAgents.
  const both = planForecast({ plans, manifest, activeAgents: ["opencode"], inactiveAgents: ["opencode"], now });
  assert.equal(both.perIde.find((p) => p.who === "opencode").standby, false);
  assert.equal(both.mercuryTotal, 15);
  assert.equal(both.mercuryPercent, 80);
});

test("planForecast: done > 0 keeps completed ticks even when the member is later inactive", () => {
  const manifest = { agents: { ada: { owns: ["pages/**"] }, linus: { owns: ["engine/**"] }, opencode: { owns: ["cli/**"] } } };
  const doneAt = (n) => `2026-01-01T00:${String(n).padStart(2, "0")}:00.000Z`;
  const plans = {
    main: { done: 0, total: 1, phases: [] },
    members: [
      {
        id: "ada",
        show: "Ada",
        who: "ada",
        title: "Completed wave",
        done: 2,
        total: 2,
        phases: [
          { id: "p1", text: "A", done: true, doneAt: doneAt(1) },
          { id: "p2", text: "B", done: true, doneAt: doneAt(2) },
        ],
      },
      {
        id: "linus",
        show: "Linus",
        who: "linus",
        title: "Partial wave",
        done: 1,
        total: 3,
        phases: [
          { id: "p1", text: "L1", done: true, doneAt: doneAt(3) },
          { id: "p2", text: "L2", done: false, doneAt: null },
          { id: "p3", text: "L3", done: false, doneAt: null },
        ],
      },
      {
        id: "opencode",
        show: "OpenCode",
        who: "opencode",
        title: "Earlier wave",
        done: 0,
        total: 1,
        phases: [{ id: "p1", text: "Old", done: false, doneAt: null }],
      },
    ],
  };
  const forecast = planForecast({ plans, manifest, inactiveAgents: ["ada", "linus", "opencode"], now: "2026-01-01T01:00:00.000Z" });
  const ada = forecast.perIde.find((p) => p.who === "ada");
  const linus = forecast.perIde.find((p) => p.who === "linus");
  const opencode = forecast.perIde.find((p) => p.who === "opencode");
  assert.equal(ada.standby, false, "completed ticks keep a member counted even if later inactive");
  assert.equal(ada.complete, true);
  assert.equal(ada.percent, 100);
  assert.equal(isWorkingIdeRow(ada), true);
  assert.equal(linus.standby, false, "any done > 0 keeps partial progress counted");
  assert.equal(linus.complete, false);
  assert.equal(linus.percent, 33);
  assert.equal(isWorkingIdeRow(linus), true);
  assert.equal(opencode.standby, true, "only the 0-tick inactive member leaves");
  assert.equal(opencode.complete, false);
  assert.equal(forecast.mercuryDone, 3);
  assert.equal(forecast.mercuryTotal, 5);
  assert.equal(forecast.mercuryPercent, 60);
});

test("planForecast/plansView: an active read-only IDE (owns: [], total: 2) counts as working", (t) => {
  const manifest = { agents: { vsc: { owns: [] }, ada: { owns: ["pages/**"] } } };
  const open = (id, text) => ({ id, text, done: false, doneAt: null });
  const plans = {
    main: { done: 0, total: 1, phases: [] },
    members: [
      { id: "vsc", show: "VSC", who: "vsc", title: "Independent review", detail: "Read-only reviewer", done: 0, total: 2, phases: [open("p1", "Review A"), open("p2", "Review B")] },
    ],
  };
  const off = planForecast({ plans, manifest, now: 1_780_000_000_000 });
  assert.equal(off.perIde[0].standby, true, "read-only owns:[] without activeAgents stays standby");
  assert.equal(off.perIde[0].total, 2);
  assert.equal(off.perIde[0].complete, false);
  assert.equal(off.mercuryTotal, 0);
  assert.equal(off.mercuryPercent, 0);
  assert.equal(isWorkingIdeRow(off.perIde[0]), false);

  const on = planForecast({ plans, manifest, activeAgents: ["vsc"], now: 1_780_000_000_000 });
  assert.equal(on.perIde[0].standby, false, "an actively reviewing read-only IDE is working");
  assert.equal(on.perIde[0].complete, false);
  assert.equal(on.mercuryDone, 0);
  assert.equal(on.mercuryTotal, 2, "its phases count in the mercury denominator");
  assert.equal(on.mercuryPercent, 0);
  assert.equal(isWorkingIdeRow(on.perIde[0]), true);
  const both = planForecast({ plans, manifest, activeAgents: new Set(["vsc"]), inactiveAgents: ["vsc"], now: 1_780_000_000_000 });
  assert.equal(both.perIde[0].standby, false, "activeAgents wins over inactiveAgents");

  // plansView accepts and forwards both options to its primary/track forecasts.
  const project = makeProject(t, { manifest: up5Manifest() });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  writePlan(ctx, { sender: "linus", for: "main", title: "Wave current", phases: ["Ship it"] });
  writePlan(ctx, { sender: "linus", for: "ada", title: "Ada current", phases: ["Pages one", "Pages two"] });
  writePlan(ctx, { sender: "linus", for: "opencode", title: "OpenCode carry-over", phases: ["CLI old"] });
  writePlan(ctx, { sender: "linus", for: "vsc", title: "VSC review", detail: "Read-only reviewer", phases: ["Review one", "Review two"] });
  const plain = plansView(ctx, ctx.manifest, { now: 1_780_000_000_000 }).tracks[0].forecast;
  assert.equal(plain.perIde.find((p) => p.who === "vsc").standby, true);
  assert.equal(plain.perIde.find((p) => p.who === "opencode").standby, false);
  assert.equal(plain.mercuryTotal, 2 + 1, "ada 2 + opencode 1; vsc (owns: []) is standby");
  const wired = plansView(ctx, ctx.manifest, { activeAgents: ["vsc"], inactiveAgents: ["opencode"], now: 1_780_000_000_000 }).tracks[0].forecast;
  assert.equal(wired.perIde.find((p) => p.who === "vsc").standby, false, "plansView forwards activeAgents");
  assert.equal(wired.perIde.find((p) => p.who === "opencode").standby, true, "plansView forwards inactiveAgents");
  assert.equal(wired.perIde.find((p) => p.who === "vsc").total, 2);
  assert.equal(wired.mercuryTotal, 2 + 2, "ada 2 + active read-only vsc 2; opencode carry-over excluded");
  assert.deepEqual(Object.keys(wired.perIde[0]), ["id", "show", "who", "done", "total", "percent", "currentOpenPhase", "lastDoneAt", "standby", "complete"]);
  assert.deepEqual(Object.keys(wired), ["mercuryDone", "mercuryTotal", "mercuryPercent", "verifiedDone", "verifiedTotal", "verifiedPercent", "reviewPending", "diverged", "perIde", "startedAt", "elapsedMs", "remainingMs", "tokensSpent", "coverage", "tokensForecast"]);

  assert.equal(isWorkingIdeRow(null), false);
  assert.equal(isWorkingIdeRow({ standby: false, total: 0 }), false);
  assert.equal(isWorkingIdeRow({ standby: true, total: 2 }), false);
  assert.equal(isWorkingIdeRow({ standby: false, total: "2" }), true);
  assert.equal(isWorkingIdeRow({ standby: false, total: 2, done: 0, complete: false }), true);
});

test("writePlan: a new Main Plan title after a completed Main Plan clears old-wave member plans", (t) => {
  const manifest = up5Manifest();
  const project = makeProject(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  writePlan(ctx, { sender: "linus", for: "main", title: "Wave One", phases: ["One", "Two"] });
  writePlan(ctx, { sender: "linus", for: "ada", title: "Ada wave one", phases: ["Ada task"] });
  writePlan(ctx, { sender: "linus", for: "linus", title: "Linus wave one", phases: ["Lead task"] });
  writePlan(ctx, { sender: "linus", for: "opencode", title: "OpenCode wave one", phases: ["CLI task"] });
  markPhase(ctx, { agent: "linus", plan: "main", phase: "p1" });
  markPhase(ctx, { agent: "linus", plan: "main", phase: "p2" });
  assert.equal(plansView(ctx, ctx.manifest).tracks[0].complete, true);

  // Rewriting the same Main Plan title (same wave) keeps the member plans.
  writePlan(ctx, { sender: "linus", for: "main", title: "Wave One", phases: ["One", "Two"] });
  assert.equal(plansView(ctx, ctx.manifest).members.find((m) => m.who === "ada").total, 1, "a same-title rewrite keeps member plans");
  assert.equal(loadPlans(ctx).members.ada.title, "Ada wave one");

  // A brand-new Main Plan title after the old Main Plan finished starts a fresh wave.
  writePlan(ctx, { sender: "linus", for: "main", title: "Wave Two", phases: ["Fresh one", "Fresh two"] });
  const view = plansView(ctx, ctx.manifest);
  assert.equal(view.main.title, "Wave Two");
  assert.deepEqual(view.main.phases.map((p) => p.text), ["Fresh one", "Fresh two"]);
  assert.equal(view.main.done, 0);
  for (const name of ["ada", "linus", "opencode", "vsc"]) {
    const member = view.members.find((m) => m.who === name);
    assert.equal(member.total, 0, `${name}'s old-wave plan is cleared`);
    assert.equal(member.title, "");
    assert.equal(member.writtenAt, null);
  }
  assert.deepEqual(loadPlans(ctx).members, {});
  assert.deepEqual(loadPlans(ctx).tracks.main.members, {});
  assert.equal(loadPlans(ctx).tracks.main.main.title, "Wave Two");

  // A new title while the current wave is still unfinished does NOT clear its member plans.
  writePlan(ctx, { sender: "linus", for: "ada", title: "Ada wave two", phases: ["Wave two task"] });
  writePlan(ctx, { sender: "linus", for: "main", title: "Wave Three", phases: ["Third"] });
  assert.equal(plansView(ctx, ctx.manifest).main.title, "Wave Three");
  assert.equal(plansView(ctx, ctx.manifest).members.find((m) => m.who === "ada").total, 1, "an unfinished wave keeps member plans on a title change");
  assert.equal(loadPlans(ctx).members.ada.title, "Ada wave two");
});
