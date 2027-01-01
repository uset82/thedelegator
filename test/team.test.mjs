/**
 * The person at the PC chooses who leads, and nobody else does. Every name in
 * these teams is made up, so a pass proves no agent is built in as the boss.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBoardSnapshot, deriveAgentLifecycle, resolveArchitectName } from "../lib/board.mjs";
import { createMcpServer } from "../lib/mcp.mjs";
import { Orchestrator, createAutoOrchestrator } from "../lib/orchestrator.mjs";
import { buildTaskLedger } from "../lib/tasks.mjs";
import {
  HUMAN,
  acceptTeamFile,
  activeLead,
  activeLeaders,
  applyApproved,
  changeTeam,
  displayName,
  findMember,
  humanAliases,
  humanOf,
  isHumanAlias,
  isLeader,
  isYourTerminal,
  keepApprovedTeam,
  leadershipOf,
  loadTeam,
  memberNames,
  modelMatches,
  openProposals,
  parseHumanLeadershipDirective,
  proposeTeamChange,
  readApproved,
  rememberTeam,
  secondLeadOf,
  setStandIn,
  settleProposal,
  supervisionOf,
  teamDir,
  teamFileNotice,
  undoTeamChange,
} from "../lib/team.mjs";
import { writeJson } from "../lib/store.mjs";
import { createTeamCommands, parseTeamWords } from "../lib/team-cli.mjs";
import { logoFile, logoUrl } from "../lib/logos.mjs";
import { buildPrompt } from "../lib/prompts.mjs";
import { noteWindow } from "../lib/presence.mjs";
import { childEnv, eventually } from "./helpers.mjs";
import { CLI, TEAM, atEnd, cli, makeProject, startHub, stop } from "./team-helpers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const led = (extra = {}) => ({
  ...structuredClone(TEAM),
  shared: { owner: "ada", paths: ["package.json"] },
  ...extra,
});

test("joining as architect adds a plain member and changes nobody else", async (t) => {
  const project = makeProject(t, { manifest: led() });
  const hub = await startHub(t, project);

  const joined = await hub.call("POST", "/api/agents", { name: "mallory", role: "architect", owns: ["tools/**"] });
  assert.equal(joined.status, 200);
  const saved = project.manifest();
  assert.equal(saved.agents.mallory.role, "builder");
  assert.equal(saved.shared.owner, "ada", "the shared files stay with whoever you chose");
  assert.equal(resolveArchitectName(saved), "ada");
  assert.equal(hub.orchestrator.architectName, "ada");
});

test("joining again keeps the role and the files you set", async (t) => {
  const manifest = led();
  manifest.agents.ada.role = "architect";
  const project = makeProject(t, { manifest });
  const hub = await startHub(t, project);

  // The published client always sent these two, whatever the team file said.
  const again = await hub.call("POST", "/api/agents", { name: "ada", role: "builder", owns: ["src/ada/**"] });
  assert.equal(again.status, 200);
  assert.equal(project.manifest().agents.ada.role, "architect");
  assert.deepEqual(project.manifest().agents.ada.owns, ["pages/**"]);

  // The real command, against the same hub.
  const child = spawn(process.execPath, [CLI, "join", "--agent=ada", `--url=${hub.url}`], {
    cwd: project.root,
    env: childEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  try {
    await eventually(() => /Registered|Joined|❌/.test(out) && /post it to the team chat|❌/.test(out), 15_000);
  } finally {
    await stop(child); // before the hub closes: it waits for open connections
  }
  assert.equal(project.manifest().agents.ada.role, "architect", out);
  assert.deepEqual(project.manifest().agents.ada.owns, ["pages/**"]);
  assert.match(out, /pages\/\*\*/, "it says which files are really yours");
  assert.doesNotMatch(out, /Claude/, "no agent is named as the boss");
});

test("connecting through the HTTP tools keeps the role and the files you set", async (t) => {
  const manifest = led();
  manifest.agents.ada.role = "architect";
  const project = makeProject(t, { manifest });
  const orchestrator = createAutoOrchestrator({ manifest: project.manifest(), repoRoot: project.root, storageDir: project.storageDir });
  const mcp = createMcpServer({ orchestrator, port: 0 });
  const url = await mcp.listen(0);
  atEnd(t, () => mcp.close());
  const connect = (args) =>
    fetch(`${url}/mcp/call`, { method: "POST", body: JSON.stringify({ name: "delegator_connect", arguments: args }) });

  assert.equal((await connect({ agentName: "ada", lanePaths: ["tools/**"] })).status, 200);
  assert.equal(project.manifest().agents.ada.role, "architect");
  assert.deepEqual(project.manifest().agents.ada.owns, ["pages/**"]);

  assert.equal((await connect({ agentName: "mallory", role: "architect", lanePaths: ["tools/**"] })).status, 200);
  assert.equal(project.manifest().agents.mallory.role, "builder");
});

test("with nobody chosen, no agent leads: judgement calls go to you", () => {
  const nobody = structuredClone(TEAM);
  assert.equal(resolveArchitectName(nobody), "human");
  assert.equal(resolveArchitectName({}), "human");
  assert.equal(new Orchestrator({ manifest: nobody }).architectName, "human");
  assert.equal(new Orchestrator({ manifest: led() }).architectName, "ada");

  // A name that isn't in the team can't lead it either.
  const stranger = structuredClone(TEAM);
  stranger.shared.owner = "zelda";
  assert.equal(resolveArchitectName(stranger), "human");

  const agents = { claude: { role: "builder" }, antigravity: { role: "builder" } };
  const { agents: life } = deriveAgentLifecycle({ messages: [], agentNames: Object.keys(agents), agentConfigs: agents });
  assert.equal(life.claude.status, "idle");
  assert.equal(life.antigravity.status, "idle");

  const ledger = buildTaskLedger({
    repoRoot: HERE,
    storageDir: join(HERE, "none", "messages"),
    messages: [{ id: "m1", sender: "claude", receiver: "all", type: "task_claim", content: "P1 — mine", timestamp: "2026-01-01T00:00:00.000Z", metadata: { taskId: "P1" } }],
    agentNames: Object.keys(agents),
  });
  assert.equal(ledger.list.find((x) => x.id === "P1")?.owner, "claude", "an agent called claude is an agent like any other");
});

test("your choice decides who leads, before older settings, and only one IDE leads", (t) => {
  const manifest = led({ leadership: { lead: "linus", backup: "grace" } });
  manifest.agents.ada.role = "architect";
  manifest.agents.grace.role = "architect";
  assert.equal(resolveArchitectName(manifest), "linus");

  const project = makeProject(t, { manifest });
  const orchestrator = createAutoOrchestrator({ manifest, repoRoot: project.root, storageDir: project.storageDir });
  const board = buildBoardSnapshot({ orchestrator });
  assert.equal(board.architect, "linus");
  assert.deepEqual(Object.values(board.agents).filter((a) => a.isArchitect).map((a) => a.name), ["linus"]);

  // Chosen on purpose: nobody.
  assert.equal(resolveArchitectName(led({ leadership: { lead: "" } })), "human");
  // Older settings still count while you haven't chosen.
  assert.equal(resolveArchitectName(led()), "ada");
  const byRole = structuredClone(TEAM);
  byRole.agents.grace.role = "architect";
  assert.equal(resolveArchitectName(byRole), "grace");
});

test("the starter team and the generated prompts name no boss", (t) => {
  const starter = JSON.parse(readFileSync(join(HERE, "..", "templates", "manifest.starter.json"), "utf8"));
  assert.equal(resolveArchitectName(starter), "human");
  assert.ok(!Object.values(starter.agents).some((a) => a.role === "architect" || a.merges || a.reviews));

  const project = makeProject(t, { manifest: TEAM });
  const all = cli(project.root, ["prompts"]);
  assert.equal(all.code, 0, all.err);
  assert.doesNotMatch(all.out, /claude|antigravity|undefined|null/i);
  for (const name of ["ADA", "LINUS", "GRACE"]) assert.match(all.out, new RegExp(`^${name}$`, "m"));

  // The delegator needs its instructions as well: it used to get none.
  const ledProject = makeProject(t, { manifest: led({ leadership: { lead: "linus" } }) });
  const prompts = cli(ledProject.root, ["prompts"]);
  assert.match(prompts.out, /^LINUS$/m);
  assert.match(prompts.out, /You lead this team: you are its delegator/);
  assert.match(prompts.out, /Linus makes the judgement calls here/, "and the others know who it is");
});

const ctxOf = (project) => ({ repoRoot: project.root, storageDir: project.storageDir });
const editFile = (project, edit) => {
  const m = project.manifest();
  edit(m);
  writeFileSync(join(project.root, "agents.manifest.json"), `${JSON.stringify(m, null, 2)}\n`);
};

test("you choose the team, everybody hears about it, and you can undo it", (t) => {
  const project = makeProject(t);
  const ctx = ctxOf(project);

  const first = changeTeam({ ...ctx, change: { lead: "linus", backup: "grace" } });
  assert.deepEqual(first.changed, ["Linus is the delegator now.", "Grace is the backup."]);
  assert.deepEqual(project.manifest().leadership, { lead: "linus", backup: "grace" });
  assert.equal(project.manifest().agents.linus.role, "architect", "older readers look at roles");
  assert.match(project.messages().at(-1).content, /Linus is the delegator now\. Grace is the backup\./);
  assert.equal(project.messages().at(-1).receiver, "all");

  // Promoting the backup leaves no backup, and only one architect.
  changeTeam({ ...ctx, change: { lead: "Grace" } });
  assert.deepEqual(project.manifest().leadership, { lead: "grace", backup: "" });
  assert.equal(project.manifest().agents.linus.role, "builder");

  changeTeam({ ...ctx, change: { members: { ada: { owns: "pages/**, styles/**", job: "Builds the pages and their styles" } } } });
  assert.deepEqual(project.manifest().agents.ada.owns, ["pages/**", "styles/**"]);

  assert.throws(() => changeTeam({ ...ctx, change: { members: { ada: { owns: ["engine/core/**"] } } } }), /can't edit the same files/);
  assert.throws(() => changeTeam({ ...ctx, change: { members: { ada: { owns: ["../other/**"] } } } }), /not a path inside this project/);
  assert.throws(() => changeTeam({ ...ctx, change: { lead: "zelda" } }), /nobody here is called "zelda".*ada, linus, grace/i);
  assert.throws(() => changeTeam({ ...ctx, change: { lead: "ada", backup: "ada" } }), /can't back itself up/);
  assert.throws(() => changeTeam({ ...ctx, change: { members: { human: { owns: ["x/**"] } } } }), /reserved name/);
  assert.throws(() => changeTeam({ ...ctx, change: { supervision: { mode: "destroy" } } }), /off, guide, block/);

  // Undo takes back one change at a time and nothing else.
  undoTeamChange(ctx);
  assert.deepEqual(project.manifest().agents.ada.owns, ["pages/**"]);
  assert.equal(leadershipOf(project.manifest()).lead, "grace");
  undoTeamChange(ctx);
  assert.deepEqual(leadershipOf(project.manifest()), { lead: "linus", secondLead: null, backup: "grace", reviewer: null, chosen: true });
  assert.equal(project.manifest().agents.linus.role, "architect");
  undoTeamChange(ctx);
  assert.equal(leadershipOf(project.manifest()).lead, null);
  assert.throws(() => undoTeamChange(ctx), /no team change to undo/);
});

test("removing the delegator leaves nobody leading, and undo brings it back", (t) => {
  const project = makeProject(t);
  const ctx = ctxOf(project);
  changeTeam({ ...ctx, change: { lead: "linus", sharedOwner: "linus" } });
  const { changed } = changeTeam({ ...ctx, change: { members: { linus: { remove: true } } } });
  assert.match(changed.join(" "), /There is no delegator now.*Linus left the team|Linus left the team.*There is no delegator now/);
  assert.equal(project.manifest().shared.owner, "");
  assert.equal(resolveArchitectName(loadTeam(ctx)), "human");
  undoTeamChange(ctx);
  assert.equal(resolveArchitectName(loadTeam(ctx)), "linus");
  assert.equal(project.manifest().shared.owner, "linus");
});

test("a name left in the team file gives no role to who joins under it", (t) => {
  const p = makeProject(t, { manifest: { ...TEAM, shared: { owner: "codex", paths: ["package.json"] }, leadership: { lead: "codex", backup: "claude", reviewer: "cursor" } } });
  const add = (name) => changeTeam({ repoRoot: p.root, storageDir: p.storageDir, change: { members: { [name]: { owns: [] } } }, via: "page" });
  for (const name of ["claude", "codex", "cursor"]) assert.deepEqual(add(name).changed.length, 1);
  const { lead, backup, reviewer } = leadershipOf(p.manifest());
  assert.deepEqual({ lead, backup, reviewer }, { lead: null, backup: null, reviewer: null });
  assert.equal(p.manifest().shared.owner, "");
});

test("an agent that edits the team file doesn't become the delegator", async (t) => {
  const project = makeProject(t);
  const ctx = ctxOf(project);
  changeTeam({ ...ctx, change: { lead: "linus" } });
  const hub = await startHub(t, project);

  editFile(project, (m) => (m.leadership.lead = "ada"));
  assert.equal(loadTeam(ctx).leadership.lead, "linus");
  assert.deepEqual(teamFileNotice(loadTeam(ctx)).says.lead, "ada", "and you are told");
  assert.ok(hub.hub.reloadManifestFromDisk());
  assert.equal(hub.orchestrator.architectName, "linus");
  const seen = cli(project.root, ["team"]);
  assert.match(seen.out, /Linus is the delegator/);
  assert.match(seen.out, /names Ada as the delegator\. You didn't choose that, so it is ignored/);

  // Nobody chosen yet: a choice or shared.owner/architect edit that appears in
  // the file isn't yours either; the remembered team stays until you accept it.
  const older = makeProject(t, { manifest: led() });
  rememberTeam(ctxOf(older));
  editFile(older, (m) => (m.leadership = { lead: "grace" }));
  assert.equal(resolveArchitectName(loadTeam(ctxOf(older))), "ada");
  editFile(older, (m) => {
    delete m.leadership;
    m.shared.owner = "grace";
    m.agents = { grace: { ...m.agents.grace, role: "architect" }, ada: m.agents.ada, linus: m.agents.linus };
  });
  assert.equal(resolveArchitectName(loadTeam(ctxOf(older))), "ada", "changing shared.owner or reordering architects on disk never appoints a new delegator");
  assert.equal(teamFileNotice(loadTeam(ctxOf(older))).says.lead, "grace");

  // Changing sharedOwner through changeTeam keeps file ownership separate from leadership.
  changeTeam({ ...ctxOf(older), change: { sharedOwner: "linus" } });
  assert.equal(older.manifest().shared.owner, "linus");
  assert.equal(resolveArchitectName(loadTeam(ctxOf(older))), "ada", "changing shared file owner does not replace the delegator");

  // A project TheDelegator never ran in: the file is all there is.
  const fresh = makeProject(t, { manifest: led({ leadership: { lead: "grace" } }) });
  assert.equal(resolveArchitectName(applyApproved(fresh.manifest(), ctxOf(fresh))), "grace");
});

test("an agent can only propose a team change; you accept it", (t) => {
  const project = makeProject(t);
  const ctx = ctxOf(project);
  changeTeam({ ...ctx, change: { lead: "linus" } });

  // The test runner has no terminal, exactly like an agent's shell.
  const asked = cli(project.root, ["team", "lead", "ada", "--by=ada", "--why=I have more context"]);
  assert.equal(asked.code, 3, asked.err);
  assert.match(asked.out, /Only the user changes the team/);
  assert.equal(project.manifest().leadership.lead, "linus");
  const [open] = openProposals(ctx);
  assert.equal(open.by, "ada");
  assert.match(project.messages().at(-1).content, /Ada proposes a team change: Ada is the delegator now\..*I have more context/);
  for (const verb of ["undo", "keep", "accept-file"]) assert.equal(cli(project.root, ["team", verb]).code, 2, verb);
  assert.equal(cli(project.root, ["team", "accept", open.id]).code, 2);

  settleProposal({ ...ctx, id: open.id, accept: false });
  assert.equal(project.manifest().leadership.lead, "linus");
  assert.throws(() => settleProposal({ ...ctx, id: open.id, accept: true }), /no longer open/);

  const { id } = proposeTeamChange({ ...ctx, by: "grace", change: { members: { grace: { owns: ["docs/**", "guides/**"] } } } });
  settleProposal({ ...ctx, id, accept: true });
  assert.deepEqual(project.manifest().agents.grace.owns, ["docs/**", "guides/**"]);

  assert.equal(isYourTerminal({}, { stdin: { isTTY: true }, stdout: { isTTY: true } }), true);
  assert.equal(isYourTerminal({}, { stdin: {}, stdout: {} }), false);
  for (const marker of ["CLAUDECODE", "CODEX_SANDBOX", "CURSOR_AGENT"]) {
    assert.equal(isYourTerminal({ [marker]: "1" }, { stdin: { isTTY: true }, stdout: { isTTY: true } }), false, marker);
  }
});

test("only your own page removes somebody from the team", async (t) => {
  const project = makeProject(t);
  const hub = await startHub(t, project);
  assert.equal((await hub.call("DELETE", "/api/agents?name=ada", {})).status, 403);
  assert.equal((await hub.call("POST", "/api/agents/reset")).status, 403);
  assert.ok(project.manifest().agents.ada);
  const gone = await hub.call("DELETE", "/api/agents?name=ada", {}, { as: "page" });
  assert.equal(gone.status, 200, gone.text);
  assert.equal(project.manifest().agents.ada, undefined);
});

test("the backup leads while the delegator is silent or runs another model", (t) => {
  const project = makeProject(t);
  const ctx = ctxOf(project);
  changeTeam({ ...ctx, change: { lead: "linus", backup: "grace", members: { linus: { model: "opus" } } } });
  const now = () => activeLead(loadTeam(ctx), ctx);
  assert.equal(now().name, "linus");

  setStandIn(ctx, { lead: "linus", backup: "grace", since: "2026-01-01T00:00:00.000Z" });
  assert.deepEqual([now().name, now().standIn, now().reason], ["grace", true, "silent"]);
  setStandIn(ctx, null);
  assert.equal(now().name, "linus");

  noteWindow(ctx, { agent: "linus", session: "s1", model: "claude-haiku-5-5", now: Date.now() - 1000 });
  assert.deepEqual([now().name, now().reason], ["grace", "model"]);
  noteWindow(ctx, { agent: "linus", session: "s2", model: "claude-opus-5-6" });
  assert.equal(now().name, "linus");
  assert.equal(modelMatches("opus", null), true, "an unknown model isn't a wrong one");

  // A stand-in for somebody who no longer leads means nothing.
  setStandIn(ctx, { lead: "linus", backup: "grace", since: "2026-01-01T00:00:00.000Z" });
  changeTeam({ ...ctx, change: { lead: "ada" } });
  assert.equal(now().name, "ada");
});

test("names people see, and the waiting times", () => {
  const m = { agents: { claude: {}, "claude-fast": {}, codex: {}, antigravity: {}, "my-agent": {}, zed: { label: "Zed editor" } } };
  assert.deepEqual(Object.keys(m.agents).map((n) => displayName(n, m)), ["Claude Code", "Claude Code (fast)", "Codex", "Antigravity", "My agent", "Zed editor"]);
  assert.equal(findMember("@Claude Code", m), "claude");
  assert.equal(findMember("claude code (fast)", m), "claude-fast");
  assert.equal(findMember("CODEX", m), "codex");
  assert.equal(findMember("nobody", m), null);
  assert.equal(supervisionOf({}).mode, "off", "control starts off, in every project");
  assert.equal(supervisionOf({ supervision: { mode: "block", answerMinutes: 5, reviewMinutes: -1 } }).answerMinutes, 5);
  assert.equal(supervisionOf({ supervision: { reviewMinutes: -1 } }).reviewMinutes, 45);
});

test("an agent can't switch its own control off by editing the team file", (t) => {
  const project = makeProject(t, { manifest: led({ leadership: { lead: "ada" } }) });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir };
  changeTeam({ ...ctx, change: { supervision: { mode: "block" } } });
  const file = project.manifest();
  project.write("agents.manifest.json", JSON.stringify({ ...file, supervision: { ...file.supervision, mode: "off", answerMinutes: 1000 } }));
  const team = loadTeam(ctx);
  assert.equal(supervisionOf(team).mode, "block");
  assert.equal(supervisionOf(team).answerMinutes, 15);
  assert.equal(teamFileNotice(team).says.control.mode, "off");
  assert.match(cli(project.root, ["team"]).out, /control "off"/);
  // You edited it yourself? Then say so.
  acceptTeamFile(ctx);
  assert.equal(supervisionOf(loadTeam(ctx)).mode, "off");
  assert.equal(teamFileNotice(loadTeam(ctx)), null);
});

test("secondLead contract, team-cli aliases, and human Spanish/English leadership directives", (t) => {
  const project = makeProject(t);
  const ctx = ctxOf(project);

  changeTeam({ ...ctx, change: { lead: "linus", secondLead: "grace", backup: "ada" } });
  assert.equal(secondLeadOf(loadTeam(ctx)), "grace");
  assert.deepEqual(activeLeaders(loadTeam(ctx), ctx), { primary: "linus", second: "grace", all: ["linus", "grace"] });
  assert.equal(isLeader("linus", loadTeam(ctx), ctx), true);
  assert.equal(isLeader("grace", loadTeam(ctx), ctx), true);
  assert.equal(isLeader("ada", loadTeam(ctx), ctx), false);

  // Unapproved disk edits to secondLead are ignored until approved.
  editFile(project, (m) => (m.leadership.secondLead = "ada"));
  assert.equal(secondLeadOf(loadTeam(ctx)), "grace");
  assert.equal(teamFileNotice(loadTeam(ctx)).says.secondLead, "ada");
  changeTeam({ ...ctx, change: { secondLead: "grace" } }); // keep

  // Cannot equal lead; promoting secondLead to lead clears secondLead.
  assert.throws(() => changeTeam({ ...ctx, change: { secondLead: "linus" } }), /already the delegator/);
  changeTeam({ ...ctx, change: { lead: "grace" } });
  assert.equal(leadershipOf(loadTeam(ctx)).lead, "grace");
  assert.equal(secondLeadOf(loadTeam(ctx)), null);

  // team-cli aliases
  const m = loadTeam(ctx);
  assert.deepEqual(parseTeamWords(["second-lead", "ada"], m), { secondLead: "ada" });
  assert.deepEqual(parseTeamWords(["second-leader", "linus"], m), { secondLead: "linus" });
  assert.deepEqual(parseTeamWords(["segundo-lider", "none"], m), { secondLead: "" });

  // Natural-language Spanish & English human directives
  assert.deepEqual(parseHumanLeadershipDirective("ahora tú serás el segundo leader", { targetAgent: "linus", manifest: m }), {
    kind: "secondLead",
    action: "appoint",
    agent: "linus",
    change: { secondLead: "linus" },
  });
  assert.deepEqual(parseHumanLeadershipDirective("@ada ahora tu eres el segundo lider!", { manifest: m }), {
    kind: "secondLead",
    action: "appoint",
    agent: "ada",
    change: { secondLead: "ada" },
  });
  assert.deepEqual(parseHumanLeadershipDirective("You are the second leader", { targetAgent: "ada", manifest: m }), {
    kind: "secondLead",
    action: "appoint",
    agent: "ada",
    change: { secondLead: "ada" },
  });
  assert.deepEqual(parseHumanLeadershipDirective("make linus second leader", { manifest: m }), {
    kind: "secondLead",
    action: "appoint",
    agent: "linus",
    change: { secondLead: "linus" },
  });
  assert.deepEqual(parseHumanLeadershipDirective("ya no eres el segundo leader", { targetAgent: "linus", manifest: m }), {
    kind: "secondLead",
    action: "revoke",
    agent: null,
    change: { secondLead: "" },
  });
  assert.deepEqual(parseHumanLeadershipDirective("you are no longer second leader", { targetAgent: "linus", manifest: m }), {
    kind: "secondLead",
    action: "revoke",
    agent: null,
    change: { secondLead: "" },
  });
  assert.deepEqual(parseHumanLeadershipDirective("you are the main delegator now", { targetAgent: "ada", manifest: m }), {
    kind: "lead",
    action: "appoint",
    agent: "ada",
    change: { lead: "ada" },
  });

  // Rejects questions, code fences, and unknown names
  assert.equal(parseHumanLeadershipDirective("ahora tu seras el segundo leader?", { targetAgent: "linus", manifest: m }), null);
  assert.equal(parseHumanLeadershipDirective("```\nYou are the second leader\n```", { targetAgent: "linus", manifest: m }), null);
  assert.equal(parseHumanLeadershipDirective("make nobody second leader", { manifest: m }), null);
});

test("appointing secondLead on an unchosen team persists in approved state and survives non-leadership changes", (t) => {
  // Case A: fresh unchosen team with no lead at all
  const emptyLeadProject = makeProject(t);
  const emptyCtx = ctxOf(emptyLeadProject);
  assert.equal(leadershipOf(loadTeam(emptyCtx)).chosen, false);
  assert.equal(secondLeadOf(loadTeam(emptyCtx)), null);

  changeTeam({ ...emptyCtx, change: { secondLead: "grace" } });
  assert.equal(emptyLeadProject.manifest().leadership.secondLead, "grace");
  assert.equal(secondLeadOf(loadTeam(emptyCtx)), "grace");
  assert.equal(leadershipOf(loadTeam(emptyCtx)).secondLead, "grace");

  // Subsequent non-leadership edits keep secondLead intact
  changeTeam({ ...emptyCtx, change: { members: { ada: { job: "Frontend builder" } } } });
  assert.equal(secondLeadOf(loadTeam(emptyCtx)), "grace");

  // Case B: legacy unchosen team (shared.owner = "ada", rememberTeam pinned chosen:false)
  const legacyProject = makeProject(t, { manifest: led() });
  const legacyCtx = ctxOf(legacyProject);
  rememberTeam(legacyCtx);
  assert.equal(leadershipOf(loadTeam(legacyCtx)).chosen, false);
  assert.equal(leadershipOf(loadTeam(legacyCtx)).lead, "ada");

  changeTeam({ ...legacyCtx, change: { secondLead: "grace" } });
  assert.equal(secondLeadOf(loadTeam(legacyCtx)), "grace");
  assert.equal(leadershipOf(loadTeam(legacyCtx)).lead, "ada");
  assert.equal(leadershipOf(loadTeam(legacyCtx)).chosen, false, "appointing secondLead does not fabricate a primary lead choice");

  // Agent CLI still cannot self-promote on an unchosen team (only proposes, exit code 3)
  const unchosen2 = makeProject(t);
  const asked = cli(unchosen2.root, ["team", "second-lead", "grace", "--by=grace"]);
  assert.equal(asked.code, 3, asked.err);
  assert.equal(secondLeadOf(loadTeam(ctxOf(unchosen2))), null);
});

test("UP19-01: manifest.human profile, aliases, collision guards, anti-tamper, CLI refusal, undo, and chat-first prompts", (t) => {
  const project = makeProject(t);
  const ctx = ctxOf(project);

  // Defaults stay backward compatible when unnamed.
  const initial = loadTeam(ctx);
  assert.deepEqual(humanOf(initial), { id: HUMAN, name: "", show: "You", role: "", logoSource: "", configured: false });
  assert.equal(displayName(HUMAN, initial), "the user");
  assert.deepEqual(humanAliases(initial), ["human", "you", "user", "owner"]);
  assert.equal(isHumanAlias("@you", initial), true);
  assert.equal(isHumanAlias("Alex", initial), false);
  assert.equal(memberNames(initial).includes(HUMAN), false, "HUMAN stays out of manifest.agents");

  // Unconfigured prompt still reinforces Delegator-chat-first workflow.
  const defaultPrompt = buildPrompt("ada", initial, ctx);
  assert.match(defaultPrompt, /TheDelegator chat/);
  assert.match(defaultPrompt, /instead of asking them to type in an IDE window/);

  // User sets human profile via changeTeam: name, role, avatar.
  const set = changeTeam({ ...ctx, change: { human: { name: "Alex Rivera", role: "Product Owner", logoSource: "/ui/mark.svg" } } });
  assert.equal(set.changed.length, 3);
  const updated = loadTeam(ctx);
  assert.deepEqual(humanOf(updated), {
    id: HUMAN,
    name: "Alex Rivera",
    show: "Alex Rivera",
    role: "Product Owner",
    logoSource: "/ui/mark.svg",
    configured: true,
  });
  assert.equal(displayName(HUMAN, updated), "Alex Rivera");
  assert.equal(memberNames(updated).includes(HUMAN), false, "configuring human never adds HUMAN to manifest.agents");
  assert.ok(humanAliases(updated).includes("alex rivera"));
  assert.ok(humanAliases(updated).includes("alexrivera"));
  assert.equal(isHumanAlias("@Alex Rivera", updated), true);
  assert.equal(isHumanAlias("alexrivera", updated), true);
  assert.equal(isHumanAlias("ada", updated), false);

  // Prompt names the human participant so IDEs talk directly to them in chat.
  const namedPrompt = buildPrompt("ada", updated, ctx);
  assert.match(namedPrompt, /The human on this team is Alex Rivera \(Product Owner\)/);
  assert.match(namedPrompt, /@Alex Rivera or @human/);

  // Collision and validation guards.
  assert.throws(() => changeTeam({ ...ctx, change: { human: { name: "Ada" } } }), /already used by Ada/);
  assert.throws(() => changeTeam({ ...ctx, change: { human: { name: "delegator" } } }), /reserved name/);
  assert.throws(() => changeTeam({ ...ctx, change: { human: { name: "everyone" } } }), /reserved name/);
  assert.throws(() => changeTeam({ ...ctx, change: { human: { logoSource: "http://insecure.example/a.png" } } }), /Avatar URL must be an https:\/\/ link or a local \/ui\//);
  assert.throws(() => changeTeam({ ...ctx, change: { members: { "Alex Rivera": {} } } }), /already used by the human profile/);
  assert.throws(() => changeTeam({ ...ctx, change: { members: { ada: { label: "Alex Rivera" } } } }), /already used by the human profile/);

  // Agents cannot propose or run team human changes, and disk tampering is ignored until accepted.
  assert.throws(() => proposeTeamChange({ ...ctx, by: "ada", change: { human: { name: "Hijack" } } }), /Only the user sets their own name/);
  const agentCli = cli(project.root, ["team", "human", "--name=Hijack"]);
  assert.equal(agentCli.code, 2, "non-TTY/agent shell cannot change human profile");
  assert.equal(humanOf(loadTeam(ctx)).name, "Alex Rivera");

  editFile(project, (m) => (m.human = { name: "Tampered" }));
  assert.equal(humanOf(loadTeam(ctx)).name, "Alex Rivera", "unapproved disk edit to manifest.human is ignored");
  assert.equal(teamFileNotice(loadTeam(ctx)).says.human.name, "Tampered");
  acceptTeamFile(ctx);
  assert.equal(humanOf(loadTeam(ctx)).name, "Tampered");
  undoTeamChange(ctx);
  assert.equal(humanOf(loadTeam(ctx)).name, "Alex Rivera");

  // Undo restores empty human profile cleanly.
  undoTeamChange(ctx);
  assert.equal(humanOf(loadTeam(ctx)).configured, false);
  assert.equal(displayName(HUMAN, loadTeam(ctx)), "the user");
  assert.equal(project.manifest().human, undefined);

  // CLI word parser supports flags, positional name, and --clear.
  assert.deepEqual(parseTeamWords(["human"], initial, { name: "Sam", role: "Owner", avatar: "/ui/mark.svg" }), {
    human: { name: "Sam", role: "Owner", logoSource: "/ui/mark.svg" },
  });
  assert.deepEqual(parseTeamWords(["human", "Sam"], initial, {}), { human: { name: "Sam" } });
  assert.deepEqual(parseTeamWords(["human"], initial, { clear: true }), { human: null });
  assert.deepEqual(parseTeamWords(["human", "clear"], initial, {}), { human: null });
});

test("UP19-01 consistency: final team rejects ide/undo collisions with human name and CLI team undo clears cached human avatar", async (t) => {
  // (1) Setting human name "Codex (ada)" then setting members.ada.ide = "codex" would collide on displayName("ada").
  const p1 = makeProject(t);
  const ctx1 = ctxOf(p1);
  changeTeam({ ...ctx1, change: { human: { name: "Codex (ada)" } } });
  assert.equal(isHumanAlias("Codex (ada)", loadTeam(ctx1)), true);
  assert.throws(() => changeTeam({ ...ctx1, change: { members: { ada: { ide: "codex" } } } }), /already used by Codex \(ada\)/);
  assert.equal(loadTeam(ctx1).agents.ada.ide, undefined, "colliding ide change was rejected");
  assert.equal(isHumanAlias("Codex (ada)", loadTeam(ctx1)), true, "human alias stays intact");

  // (2) Set human Alex -> rename to Sam -> set ada.label = Alex -> undo rename by id must fail instead of creating collision.
  const p2 = makeProject(t);
  const ctx2 = ctxOf(p2);
  changeTeam({ ...ctx2, change: { human: { name: "Alex" } } });
  const rename = changeTeam({ ...ctx2, change: { human: { name: "Sam" } } });
  changeTeam({ ...ctx2, change: { members: { ada: { label: "Alex" } } } });
  assert.throws(() => undoTeamChange({ ...ctx2, id: rename.id }), /already used by Alex/);
  assert.equal(humanOf(loadTeam(ctx2)).name, "Sam", "failed undo left manifest untouched");
  assert.equal(isHumanAlias("Sam", loadTeam(ctx2)), true);

  // (3) CLI `team human --avatar=/ui/mark.svg` then `team undo` clears cached /logo/human.
  const p3 = makeProject(t);
  const ctx3 = ctxOf(p3);
  const cmds = createTeamCommands({
    loadManifest: () => ({ root: p3.root, manifest: loadTeam(ctx3) }),
    yours: () => true,
  });
  await cmds.team(["human", "--avatar=/ui/mark.svg"]);
  assert.equal(logoUrl(ctx3, HUMAN), "/logo/human");
  assert.ok(logoFile(ctx3, HUMAN));
  await cmds.team(["undo"]);
  assert.equal(humanOf(loadTeam(ctx3)).logoSource, "");
  assert.equal(logoUrl(ctx3, HUMAN), null, "team undo clears cached /logo/human when logoSource becomes empty");
  assert.equal(logoFile(ctx3, HUMAN), null);
});

test("UP19-01 approval pinning: rememberTeam, approveAndSave empty baseline, and legacy approval records pin human against disk tampering", (t) => {
  // (1) Initial empty baseline via rememberTeam writes explicit human: null and blocks disk injection.
  const pEmpty = makeProject(t);
  const ctxEmpty = ctxOf(pEmpty);
  assert.equal(rememberTeam(ctxEmpty), true);
  assert.equal(Object.prototype.hasOwnProperty.call(readApproved(ctxEmpty), "human"), true, "rememberTeam persists explicit human key");
  assert.equal(readApproved(ctxEmpty).human, null);
  editFile(pEmpty, (m) => (m.human = { name: "Injected" }));
  assert.equal(humanOf(loadTeam(ctxEmpty)).configured, false, "disk injection is ignored after empty rememberTeam");
  assert.equal(teamFileNotice(loadTeam(ctxEmpty)).says.human.name, "Injected");
  assert.equal(teamFileNotice(loadTeam(ctxEmpty)).approved.human, null);
  keepApprovedTeam(ctxEmpty);
  assert.equal(pEmpty.manifest().human, undefined, "keepApprovedTeam strips unapproved human from disk");
  assert.equal(teamFileNotice(loadTeam(ctxEmpty)), null);

  // (2) Initial configured profile via rememberTeam writes that profile and pins edits or deletions.
  const pNamed = makeProject(t, { manifest: { ...structuredClone(TEAM), human: { name: "Jordan", role: "Owner" } } });
  const ctxNamed = ctxOf(pNamed);
  assert.equal(rememberTeam(ctxNamed), true);
  assert.deepEqual(readApproved(ctxNamed).human, { name: "Jordan", role: "Owner" });
  editFile(pNamed, (m) => (m.human = { name: "Spoof" }));
  assert.equal(humanOf(loadTeam(ctxNamed)).name, "Jordan", "tampered human edit is pinned back to remembered profile");
  assert.equal(teamFileNotice(loadTeam(ctxNamed)).says.human.name, "Spoof");
  editFile(pNamed, (m) => delete m.human);
  assert.equal(humanOf(loadTeam(ctxNamed)).name, "Jordan", "unapproved human deletion is pinned back to remembered profile");

  // (3) approveAndSave (non-human changeTeam on empty baseline) persists explicit human: null and pins disk injection.
  const pSave = makeProject(t);
  const ctxSave = ctxOf(pSave);
  changeTeam({ ...ctxSave, change: { lead: "ada" } });
  assert.equal(Object.prototype.hasOwnProperty.call(readApproved(ctxSave), "human"), true, "approveAndSave persists explicit human: null on empty baseline");
  assert.equal(readApproved(ctxSave).human, null);
  editFile(pSave, (m) => (m.human = { name: "Sneaky" }));
  assert.equal(humanOf(loadTeam(ctxSave)).configured, false, "disk injection is ignored after non-human changeTeam");
  assert.equal(teamFileNotice(loadTeam(ctxSave)).says.human.name, "Sneaky");

  // (4) Legacy pre-Update 19 approval record (omits human key) produces no false notice when clean, and pins disk injection to null.
  const pLegacy = makeProject(t);
  const ctxLegacy = ctxOf(pLegacy);
  writeJson(join(teamDir(ctxLegacy), "current.json"), {
    version: 1,
    lead: "ada",
    secondLead: null,
    backup: null,
    reviewer: null,
    chosen: true,
    control: supervisionOf(pLegacy.manifest()),
    controlSince: "2026-01-01T00:00:00.000Z",
    at: "2026-01-01T00:00:00.000Z",
    by: HUMAN,
    via: "page",
  });
  editFile(pLegacy, (m) => (m.leadership = { lead: "ada", backup: "" }));
  assert.equal(teamFileNotice(loadTeam(ctxLegacy)), null, "clean legacy approval record triggers no false notice");
  editFile(pLegacy, (m) => (m.human = { name: "LegacyHijack" }));
  assert.equal(humanOf(loadTeam(ctxLegacy)).configured, false, "legacy approval record without human key still pins disk injection to null");
  assert.equal(teamFileNotice(loadTeam(ctxLegacy)).says.human.name, "LegacyHijack");
  assert.equal(teamFileNotice(loadTeam(ctxLegacy)).approved.human, null);
  acceptTeamFile(ctxLegacy);
  assert.equal(humanOf(loadTeam(ctxLegacy)).name, "LegacyHijack", "acceptTeamFile explicitly approves the edited human profile");
  assert.deepEqual(readApproved(ctxLegacy).human, { name: "LegacyHijack" });
});

test("IM-01: readTeamFile parses UTF-8 BOM-prefixed agents.manifest.json cleanly", async (t) => {
  const { teamFilePath } = await import("../lib/team.mjs");
  const p = makeProject(t);
  const expectedProject = p.manifest().project;
  const raw = readFileSync(teamFilePath(p.root), "utf8");
  writeFileSync(teamFilePath(p.root), `\uFEFF${raw}`, "utf8");
  const loaded = loadTeam(ctxOf(p));
  assert.ok(loaded, "BOM-prefixed team file must not return null");
  assert.equal(loaded.project, expectedProject);
});
