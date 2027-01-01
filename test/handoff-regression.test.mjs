/**
 * Shared disposable multi-agent fixture, plus the reviewer-handoff replay.
 *
 * Nothing here talks to GitHub or to the live TheDelegator checkout. Each
 * project is a temporary folder with its own mailbox and, when asked, a local
 * bare remote that has `main` and `develop`.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assignTask, decideDelivery, deliverAssignment } from "../lib/assignments.mjs";
import { bootstrapProject } from "../lib/bootstrap.mjs";
import { MessageBus } from "../lib/bus.mjs";
import { postMessage } from "../lib/chat.mjs";
import { recentChecks } from "../lib/evidence.mjs";
import { mailMarks, readUnreadForAgent } from "../lib/mail-state.mjs";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { closeoutFor, plansFor, situation } from "../lib/obligations.mjs";
import { markPhase, plansView, writePlan } from "../lib/plans.mjs";
import { changeTeam, chosenLeadOf, HUMAN, loadTeam, rememberTeam } from "../lib/team.mjs";
import { requestsIn } from "../lib/threads.mjs";
import { atEnd, cli, git, makeProject, removeDir } from "./team-helpers.mjs";

const LIVE_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");

/** Two builders, one independent reviewer, and a user-chosen delegator. */
export const HANDOFF_TEAM = {
  version: 1,
  project: "handoff-fixture",
  defaultBranch: "main",
  shared: { owner: "", paths: ["package.json"] },
  leadership: { lead: "boss", reviewer: "grace" },
  agents: {
    boss: { role: "architect", branch: "main", owns: ["plan/**"], title: "Chosen delegator" },
    ada: { role: "builder", branch: "main", owns: ["pages/**"], title: "Builds the pages" },
    linus: { role: "builder", branch: "main", owns: ["engine/**"], title: "Builds the engine" },
    grace: { role: "reviewer", branch: "main", owns: ["docs/**"], title: "Independent reviewer" },
    nia: { role: "reviewer", branch: "main", owns: ["review/**"], title: "Replacement reviewer" },
  },
};

/**
 * A disposable project, optionally with a local bare remote.
 * The live repository is never used as the remote.
 */
export function makeHandoffProject(t, { remote = false, prefix = "delegator-handoff-" } = {}) {
  const project = makeProject(t, {
    manifest: structuredClone(HANDOFF_TEAM),
    repo: true,
    prefix,
    files: { "README.md": "fixture\n", "pages/a.txt": "a\n", "engine/b.txt": "b\n", "docs/c.txt": "c\n", "review/d.txt": "d\n" },
  });
  rememberTeam({ repoRoot: project.root, storageDir: project.storageDir });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest(), bus: project.bus() };
  let bare = null;
  if (remote) {
    bare = mkdtempSync(join(tmpdir(), "delegator-bare-"));
    atEnd(t, () => removeDir(bare));
    git(bare, "init", "--bare", "-q");
    git(project.root, "remote", "add", "origin", bare);
    git(project.root, "push", "-q", "origin", "main");
    git(project.root, "branch", "develop");
    git(project.root, "push", "-q", "origin", "develop");
  }
  return { ...project, ctx, bare, post: (input) => postMessage({ ...ctx, bus: project.bus(), manifest: project.manifest() }, input) };
}

/** A second project whose task ids overlap the first, to prove isolation. */
export function makeIsolatedTwin(t) {
  return makeHandoffProject(t, { prefix: "delegator-handoff-twin-" });
}

test("the fixture is a disposable repo with two builders, a reviewer, a chosen delegator and a local bare remote", (t) => {
  const world = makeHandoffProject(t, { remote: true });
  assert.notEqual(world.root, LIVE_ROOT);
  assert.equal(world.manifest().leadership.lead, "boss");
  assert.equal(world.manifest().leadership.reviewer, "grace");
  assert.deepEqual(Object.keys(world.manifest().agents).sort(), ["ada", "boss", "grace", "linus", "nia"]);

  const heads = git(world.bare, "show-ref");
  assert.match(heads, /refs\/heads\/main/);
  assert.match(heads, /refs\/heads\/develop/);
  assert.equal(git(world.root, "remote", "get-url", "origin"), world.bare);
  assert.equal(existsSync(join(LIVE_ROOT, ".git")), true);
});

test("overlapping task ids stay inside their own project", (t) => {
  const a = makeHandoffProject(t);
  const b = makeIsolatedTwin(t);
  for (const id of ["DS-CH2", "ZC-W2", "OC-W1"]) {
    assignTask({ ...a.ctx, sender: "boss", receiver: "ada", taskId: id, content: `work ${id} in A` });
    assignTask({ ...b.ctx, sender: "boss", receiver: "linus", taskId: id, content: `work ${id} in B` });
  }
  a.post({ from: "ada", text: "@boss which login for DS-CH2?", type: "question", taskId: "DS-CH2" });
  assert.equal(a.messages().filter((m) => m.metadata?.taskId === "DS-CH2").length >= 1, true);
  assert.equal(b.messages().some((m) => /which login for DS-CH2/.test(m.content)), false);
  assert.equal(a.messages().some((m) => /work DS-CH2 in B/.test(m.content)), false);
  assert.notEqual(a.root, b.root);
  assert.notEqual(a.storageDir, b.storageDir);
});

test("D8/D9: the previous reviewer stays accountable until the replacement accepts, and the chosen delegator does not change", (t) => {
  const world = makeHandoffProject(t);
  const leadBefore = world.manifest().leadership.lead;
  assignTask({ ...world.ctx, sender: "boss", receiver: "ada", taskId: "D8", content: "build D8", reviewer: "grace" });
  const delivered = deliverAssignment({ ...world.ctx, agent: "ada", taskId: "D8", sha: git(world.root, "rev-parse", "HEAD"), tests: { command: "npm test", result: "passed" }, cwd: world.root });
  const question = world.post({ from: "ada", text: "@grace is the D8 fixture enough?", type: "question", taskId: "D8" });

  const look = () => situation({ repoRoot: world.root, storageDir: world.storageDir, manifest: world.manifest(), bus: world.bus() });
  assert.equal(look().duties.find((d) => d.kind === "review" && d.taskId === "D8")?.who, "grace");

  world.post({
    from: "boss",
    text: "Nia, please take the D8 review from Grace.",
    type: "question",
    to: "nia",
    taskId: "D8",
    metadata: { kind: "reviewer-handoff", handover: { from: "grace", to: "nia", delivery: delivered.deliveryId ?? delivered.id, taskId: "D8" } },
  });

  const pending = look();
  assert.equal(pending.duties.find((d) => d.kind === "review" && d.taskId === "D8")?.who, "grace", "previous reviewer stays accountable");
  assert.ok(pending.duties.some((d) => d.who === "nia" && /handoff of D8/i.test(d.text)), "replacement must acknowledge");
  const open = requestsIn(world.messages(), { lead: "boss", members: Object.keys(HANDOFF_TEAM.agents) }).find((r) => r.msg.id === question.id);
  assert.equal(open.forwardedTo, "nia");
  assert.deepEqual(open.waiting, ["grace"]);
  assert.equal(world.manifest().leadership.lead, leadBefore);

  const handoff = world.messages().find((m) => m.metadata?.kind === "reviewer-handoff");
  world.post({ from: "nia", text: "I accept the D8 review.", replyTo: handoff.id, metadata: { handoverAck: handoff.id } });

  const after = look();
  assert.equal(after.duties.find((d) => d.kind === "review" && d.taskId === "D8")?.who, "nia");
  const moved = requestsIn(world.messages(), { lead: "boss", members: Object.keys(HANDOFF_TEAM.agents) }).find((r) => r.msg.id === question.id);
  assert.deepEqual(moved.waiting, ["nia"]);
  assert.equal(world.manifest().leadership.lead, "boss");
  assert.equal(JSON.parse(world.read("agents.manifest.json")).leadership.lead, "boss");
});

test("candidate replay: supervisor aliases, guidance, peek, real SHA delivery, and a second isolated project", (t) => {
  const world = makeHandoffProject(t, { remote: true });
  const twin = makeIsolatedTwin(t);
  assert.equal(chosenLeadOf(world.manifest()), "boss");

  const asked = world.post({ from: "ada", text: "@supervisor which login for DS-CH2?", type: "question", taskId: "DS-CH2" });
  assert.deepEqual(asked.metadata.to, ["boss"]);
  const news = world.post({ from: "boss", text: "Keep the draft login for now.", type: "guidance", to: "ada" });
  assert.equal(news.metadata.kind, "guidance");
  const stillOpen = requestsIn(world.messages(), { lead: "boss", members: Object.keys(HANDOFF_TEAM.agents) }).find((r) => r.msg.id === asked.id);
  assert.deepEqual(stillOpen.waiting, ["boss"]);

  const before = mailMarks(world.storageDir, world.root, "boss");
  const peeked = readUnreadForAgent(world.storageDir, world.root, "boss", { peek: true });
  assert.ok(peeked.some((m) => m.id === asked.id));
  assert.deepEqual(mailMarks(world.storageDir, world.root, "boss"), before);

  world.post({ from: "boss", text: "Use the staging login.", to: "ada", resolves: [asked.id] });
  const closed = requestsIn(world.messages(), { lead: "boss", members: Object.keys(HANDOFF_TEAM.agents) }).find((r) => r.msg.id === asked.id);
  assert.deepEqual(closed.waiting, []);
  assert.deepEqual(closed.answers.boss.metadata.resolves, [asked.id]);

  assignTask({ ...world.ctx, sender: "boss", receiver: "ada", taskId: "TD-13", content: "replay the candidate", reviewer: "grace" });
  const sha = git(world.root, "rev-parse", "HEAD");
  const delivered = deliverAssignment({ ...world.ctx, agent: "ada", taskId: "TD-13", sha, tests: { command: "node --test test/handoff-regression.test.mjs", result: "passed" }, cwd: world.root });
  assert.equal(delivered.sha, sha);
  decideDelivery({ ...world.ctx, sender: "grace", taskId: "TD-13", agent: "ada", verdict: "accepted", content: "replay holds" });

  assert.equal(twin.messages().some((m) => m.metadata?.taskId === "TD-13" || /staging login/.test(m.content)), false);
  assert.equal(git(world.bare, "show-ref").includes("refs/heads/develop"), true);
});

const MOCK_REA = `
import { createInterface } from "node:readline";
const TOOLS = [
  {
    name: "analyze_web_bundle",
    title: "Analyze Web Bundle",
    description: "Inspect a web bundle structure without executing code.",
    annotations: { destructiveHint: false, idempotentHint: true },
    _meta: { rea: { family: "web" } },
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  },
  {
    name: "start_frida_session",
    title: "Start Frida Session",
    description: "Attach Frida instrumentation to a live process on this machine.",
    annotations: { destructiveHint: true, idempotentHint: false },
    _meta: { rea: { family: "frida" } },
    inputSchema: { type: "object", properties: { target: { type: "string" } } },
  },
];
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "rea-agents", version: "7.2.0-mock" } } });
  } else if (msg.method === "tools/list") {
    send({ id: msg.id, result: { tools: TOOLS } });
  } else if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const args = msg.params?.arguments ?? {};
    if (name === "analyze_web_bundle") {
      send({ id: msg.id, result: { content: [{ type: "text", text: "Inspected " + (args.path || "pages") + ": 1 route." }] } });
    } else if (name === "start_frida_session") {
      send({ id: msg.id, result: { content: [{ type: "text", text: "Started Frida session on " + (args.target || "pid:1") }] } });
    } else {
      send({ id: msg.id, result: { isError: true, content: [{ type: "text", text: "Unknown mock tool: " + name }] } });
    }
  }
});
`;

test("RE-11: idea to bootstrap, REA evidence, lane delivery, review, and closeout until integrated", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-re11-"));
  atEnd(t, () => removeDir(dir));
  const storageDir = join(dir, ".delegator", "messages");
  mkdirSync(storageDir, { recursive: true });
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "idea-studio", version: "0.1.0" }, null, 2)}\n`);
  writeFileSync(join(dir, ".gitignore"), ".delegator/\n");
  git(dir, "init", "-q");
  git(dir, "add", "package.json", ".gitignore");
  git(dir, "commit", "-qm", "start");
  git(dir, "branch", "develop");
  const mockRea = join(dir, "mock-rea.mjs");
  writeFileSync(mockRea, MOCK_REA, "utf8");
  const where = { home: dir, env: { DELEGATOR_REA_CMD: mockRea } };

  const boot = await bootstrapProject(
    { repoRoot: dir, storageDir },
    {
      sender: HUMAN,
      via: "page",
      lead: "boss",
      reviewer: "grace",
      projectName: "Idea Studio",
      idea: "A disposable replay from a raw idea to a confined swarm.",
      mainPhases: ["Scaffold the idea", "Ship the first page"],
      members: {
        boss: { job: "Delegator", folders: ["plan"], phases: ["Publish the plan"] },
        ada: { job: "Builder", folders: ["pages"], phases: ["Build the first page"], reviewer: "grace" },
        grace: { job: "Reviewer", folders: ["docs"], phases: ["Review the page"] },
      },
      where,
    },
  );
  assert.equal(boot.ok, true);
  assert.equal(boot.teamChange.mode, "applied");
  for (const folder of ["plan", "pages", "docs"]) assert.equal(existsSync(join(dir, folder)), true, folder);
  for (const name of ["mainidea.md", "agents.md", "skills.md", "rules.md", "MASTER_TASK_PLAN.md"]) {
    assert.equal(existsSync(join(dir, ".delegator", "blueprint", name)), true, name);
  }
  assert.equal(existsSync(join(dir, "mainidea.md")), false);
  const swarm = JSON.parse(readFileSync(join(dir, ".delegator", "swarms", "ada.json"), "utf8"));
  assert.deepEqual(swarm.assignedFolders, ["pages"]);
  assert.ok(swarm.workers.every((w) => (w.owns ?? []).every((g) => String(g).startsWith("pages"))));

  let manifest = loadTeam({ repoRoot: dir, storageDir });
  assert.equal(chosenLeadOf(manifest), "boss");
  const started = plansView({ repoRoot: dir, storageDir, manifest }, manifest);
  assert.equal(started.main.total, 2);
  assert.ok(started.members.every((m) => m.total >= 1 && String(m.customPrompt ?? "").length > 20));

  changeTeam({ repoRoot: dir, storageDir, change: { supervision: { mode: "block" } }, via: "page" });
  const teamFile = join(dir, ".delegator", "agents.manifest.json");
  const written = JSON.parse(readFileSync(teamFile, "utf8"));
  written.integrationBranch = "develop";
  writeFileSync(teamFile, `${JSON.stringify(written, null, 2)}\n`);
  manifest = loadTeam({ repoRoot: dir, storageDir });
  const ctx = () => ({ repoRoot: dir, storageDir, manifest: loadTeam({ repoRoot: dir, storageDir }) });

  assignTask({ ...ctx(), sender: "boss", receiver: "ada", taskId: "RE-11", content: "build the first page", reviewer: "grace" });

  const mcp = createMcpStdioHandler({
    repoRoot: dir,
    storageDir,
    manifest: loadTeam({ repoRoot: dir, storageDir }),
    seen: { env: { ...process.env, DELEGATOR_REA_CMD: mockRea } },
  });
  const looked = await mcp.callTool("delegator_rea", {
    agent: "ada",
    action: "call",
    tool: "analyze_web_bundle",
    args: { path: "pages" },
    taskId: "RE-11",
  });
  assert.equal(looked.ok, true);
  assert.equal(looked.blocked, false);
  assert.equal(looked.acts, false);
  assert.equal(looked.checked?.tool, "rea:analyze_web_bundle");
  assert.equal(recentChecks(ctx(), { taskId: "RE-11" }).length, 1);

  const blocked = await mcp.callTool("delegator_rea", {
    agent: "ada",
    action: "call",
    tool: "start_frida_session",
    args: { target: "demo.exe" },
    taskId: "RE-11",
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.acts, true);
  assert.ok(blocked.permission?.id);
  assert.equal(recentChecks(ctx(), { taskId: "RE-11" }).length, 1);

  markPhase(ctx(), { agent: "ada", plan: "ada", phase: "p1" });
  const master = readFileSync(join(dir, ".delegator", "blueprint", "MASTER_TASK_PLAN.md"), "utf8");
  assert.match(master, /\[x\].*Build the first page/);

  writeFileSync(join(dir, "pages", "app.txt"), "first page\n");
  writeFileSync(join(dir, "docs", "notes.txt"), "review notes\n");
  const staged = cli(dir, ["stage", "--lane", "--agent=ada"]);
  assert.equal(staged.code, 0, staged.err || staged.out);
  const cached = git(dir, "diff", "--cached", "--name-only").split(/\r?\n/).filter(Boolean);
  assert.ok(cached.length >= 1);
  assert.ok(cached.every((path) => path === "pages" || path.startsWith("pages/")), cached.join(","));
  assert.equal(cached.includes("docs/notes.txt"), false);
  git(dir, "commit", "-qm", "ada builds the first page");
  const sha = git(dir, "rev-parse", "HEAD");
  assert.match(sha, /^[0-9a-f]{40}$/);

  const delivered = deliverAssignment({
    ...ctx(),
    agent: "ada",
    taskId: "RE-11",
    sha,
    tests: { command: "node --test test/handoff-regression.test.mjs", result: "passed" },
    cwd: dir,
  });
  assert.equal(delivered.sha, sha);
  decideDelivery({ ...ctx(), sender: "grace", taskId: "RE-11", agent: "ada", verdict: "accepted", content: "replay holds", checked: `reviewed ${sha}` });

  const bus = () => new MessageBus({ storageDir, persist: true });
  const look = () => situation({ repoRoot: dir, storageDir, manifest: loadTeam({ repoRoot: dir, storageDir }), bus: bus() });
  const finishOpenPhases = () => {
    const view = plansView(ctx(), loadTeam({ repoRoot: dir, storageDir }));
    for (const phase of view.main?.phases ?? []) {
      if (!phase.done) markPhase(ctx(), { agent: HUMAN, plan: "main", phase: phase.id });
    }
    for (const member of view.members ?? []) {
      for (const phase of member.phases ?? []) {
        if (!phase.done) markPhase(ctx(), { agent: HUMAN, plan: member.who, phase: phase.id });
      }
    }
  };
  finishOpenPhases();
  const waiting = closeoutFor(look(), "boss");
  assert.ok(waiting, "closeout stays active while the accepted SHA is not on develop");
  assert.match(waiting.text, /await integration|still await integration/);

  git(dir, "checkout", "-q", "develop");
  git(dir, "merge", "-q", "--ff-only", sha);
  git(dir, "checkout", "-q", "main");
  assert.equal(closeoutFor(look(), "boss"), null);
});

test("SL-05: Track A and Track B execute, review, and close out together with zero interference", (t) => {
  const world = makeHandoffProject(t, { remote: true });
  const twin = makeIsolatedTwin(t);
  const teamPath = existsSync(join(world.root, ".delegator", "agents.manifest.json"))
    ? join(world.root, ".delegator", "agents.manifest.json")
    : join(world.root, "agents.manifest.json");

  writePlan({ ...world.ctx, manifest: world.manifest() }, { sender: "boss", for: "main", title: "Track A", phases: ["Ship A"] });
  writePlan({ ...world.ctx, manifest: world.manifest() }, { sender: "boss", for: "ada", title: "Ada", phases: ["Build A"], prompt: "Build pages/**." });
  writePlan({ ...world.ctx, manifest: world.manifest() }, { sender: "boss", for: "boss", title: "Boss", phases: ["Lead A"], prompt: "Lead Track A." });

  changeTeam({ repoRoot: world.root, storageDir: world.storageDir, change: { secondLead: "linus" }, via: "page" });
  const appointed = JSON.parse(readFileSync(teamPath, "utf8"));
  appointed.integrationBranch = "develop";
  writeFileSync(teamPath, `${JSON.stringify(appointed, null, 2)}\n`);
  rememberTeam({ repoRoot: world.root, storageDir: world.storageDir });
  const manifest = () => world.manifest();
  const ctx = () => ({ repoRoot: world.root, storageDir: world.storageDir, manifest: manifest(), bus: world.bus() });
  assert.equal(manifest().leadership.secondLead, "linus");
  assert.equal(manifest().leadership.lead, "boss");

  writePlan(ctx(), { sender: "linus", for: "main", title: "Track B", phases: ["Ship B"], track: "second" });
  writePlan(ctx(), { sender: "linus", for: "nia", title: "Nia", phases: ["Build B"], prompt: "Build the leased docs.", track: "second" });
  writePlan(ctx(), { sender: "linus", for: "linus", title: "Linus", phases: ["Lead B"], prompt: "Lead Track B.", track: "second" });

  const trackA = assignTask({ ...ctx(), sender: "boss", receiver: "ada", taskId: "SL-A", content: "build Track A", reviewer: "grace", track: "main", files: ["pages/a.txt"] });
  const trackB = assignTask({ ...ctx(), sender: "linus", receiver: "nia", taskId: "SL-B", content: "build Track B on leased docs", reviewer: "grace", track: "second", files: ["docs/c.txt"] });
  assert.equal(trackA.track, "main");
  assert.equal(trackB.track, "second");
  assert.ok((trackB.leases ?? []).length >= 1, "idle-lane lease opens docs for the Track B builder");

  const qA = world.post({ from: "ada", text: "Which login for Track A?", type: "question", taskId: "SL-A" });
  const qB = world.post({ from: "nia", text: "Which login for Track B?", type: "question", taskId: "SL-B" });
  assert.deepEqual(qA.metadata.to, ["boss"]);
  assert.deepEqual(qB.metadata.to, ["linus"]);
  assert.equal(qB.metadata.toSecondLead, true);
  assert.equal(twin.messages().some((m) => /Track A|Track B/.test(m.content)), false);

  world.post({ from: "boss", text: "Use the staging login on Track A.", to: "ada", resolves: [qA.id] });
  world.post({ from: "linus", text: "Use the preview login on Track B.", to: "nia", resolves: [qB.id] });

  writeFileSync(join(world.root, "pages", "track-a.txt"), "track a\n");
  git(world.root, "add", "pages/track-a.txt");
  git(world.root, "commit", "-qm", "ada builds Track A");
  const shaA = git(world.root, "rev-parse", "HEAD");
  writeFileSync(join(world.root, "docs", "track-b.txt"), "track b\n");
  git(world.root, "add", "docs/track-b.txt");
  git(world.root, "commit", "-qm", "nia builds Track B");
  const shaB = git(world.root, "rev-parse", "HEAD");

  deliverAssignment({ ...ctx(), agent: "ada", taskId: "SL-A", sha: shaA, tests: { command: "node --test test/handoff-regression.test.mjs", result: "passed" }, cwd: world.root });
  deliverAssignment({ ...ctx(), agent: "nia", taskId: "SL-B", sha: shaB, tests: { command: "node --test test/handoff-regression.test.mjs", result: "passed" }, cwd: world.root });
  decideDelivery({ ...ctx(), sender: "grace", taskId: "SL-A", agent: "ada", verdict: "accepted", content: "Track A holds", checked: `reviewed ${shaA}` });
  decideDelivery({ ...ctx(), sender: "linus", taskId: "SL-B", agent: "nia", verdict: "accepted", content: "Track B holds", checked: `reviewed ${shaB}` });

  const look = () => situation({ repoRoot: world.root, storageDir: world.storageDir, manifest: manifest(), bus: world.bus() });
  markPhase(ctx(), { agent: HUMAN, plan: "main", phase: "p1" });
  markPhase(ctx(), { agent: HUMAN, plan: "ada", phase: "p1" });
  markPhase(ctx(), { agent: HUMAN, plan: "boss", phase: "p1" });
  markPhase(ctx(), { agent: HUMAN, plan: "main", phase: "p1", track: "second" });
  markPhase(ctx(), { agent: HUMAN, plan: "nia", phase: "p1", track: "second" });
  markPhase(ctx(), { agent: HUMAN, plan: "linus", phase: "p1", track: "second" });

  const closeA = closeoutFor(look(), "boss");
  const closeB = closeoutFor(look(), "linus");
  assert.ok(closeA, "Track A closeout stays with the main delegator");
  assert.ok(closeB, "Track B closeout stays with the Second Leader");
  assert.match(closeA.text, /await integration/);
  assert.match(closeB.text, /await integration/);
  assert.equal(closeoutFor(look(), "ada"), null);
  assert.equal(closeoutFor(look(), "nia"), null);
  assert.equal(plansFor(look(), "ada"), null);
  assert.equal(world.manifest().leadership.lead, "boss");
  assert.equal(twin.messages().some((m) => m.metadata?.taskId === "SL-A" || m.metadata?.taskId === "SL-B"), false);

  git(world.root, "checkout", "-q", "develop");
  git(world.root, "merge", "-q", "--ff-only", shaB);
  git(world.root, "checkout", "-q", "main");
  assert.equal(closeoutFor(look(), "boss"), null);
  assert.equal(closeoutFor(look(), "linus"), null);
});

test("a configured human name opens a duty for the human, and chat:human stays with the human", (t) => {
  const world = makeHandoffProject(t);
  const manifest = { ...world.manifest(), human: { name: "Alex Rivera" } };
  const post = (input) => postMessage({ ...world.ctx, bus: world.bus(), manifest }, input);
  const asked = post({ from: "ada", text: "@Alex Rivera which login?", type: "question" });
  assert.deepEqual(asked.metadata.to, [HUMAN]);
  const chat = post({ from: "linus", chat: "Alex Rivera", text: "Need a decision?", type: "question" });
  assert.deepEqual([chat.receiver, chat.metadata.chat, chat.metadata.to], [HUMAN, "everyone", [HUMAN]]);
  const back = post({ from: HUMAN, chat: "human", replyTo: chat.id, text: "The first one." });
  assert.deepEqual([back.receiver, back.metadata.chat], ["linus", "everyone"]);
  const open = requestsIn(world.bus().messages, { lead: "boss", members: Object.keys(manifest.agents) });
  assert.equal(open.find((r) => r.msg.id === asked.id)?.waiting.includes(HUMAN), true);
});
