/**
 * Shared disposable multi-agent fixture, plus the reviewer-handoff replay.
 *
 * Nothing here talks to GitHub or to the live TheDelegator checkout. Each
 * project is a temporary folder with its own mailbox and, when asked, a local
 * bare remote that has `main` and `develop`.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assignTask, decideDelivery, deliverAssignment } from "../lib/assignments.mjs";
import { postMessage } from "../lib/chat.mjs";
import { mailMarks, readUnreadForAgent } from "../lib/mail-state.mjs";
import { situation } from "../lib/obligations.mjs";
import { chosenLeadOf, rememberTeam } from "../lib/team.mjs";
import { requestsIn } from "../lib/threads.mjs";
import { atEnd, git, makeProject, removeDir } from "./team-helpers.mjs";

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
    files: { "README.md": "fixture\n", "pages/a.txt": "a\n", "engine/b.txt": "b\n", "docs/c.txt": "c\n" },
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
