/**
 * A fast computer does many things in one millisecond, and everything here is
 * put in order by its time. In these tests the clock stands still.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { assignTask, assignmentStates, decideDelivery, deliverAssignment } from "../lib/assignments.mjs";
import { postMessage } from "../lib/chat.mjs";
import { allow } from "../lib/guidance.mjs";
import { situation, stepsFor } from "../lib/obligations.mjs";
import { buildAssignmentsSnapshot, recordReceipt, reserveStart } from "../lib/receipts.mjs";
import { nextStep } from "../lib/supervision-tools.mjs";
import { changeTeam, leadershipOf, undoTeamChange } from "../lib/team.mjs";
import { TEAM, fakeClock, git, makeProject, readyPlans } from "./team-helpers.mjs";

function still(t, { repo = false } = {}) {
  fakeClock(t);
  const manifest = { ...structuredClone(TEAM), leadership: { lead: "linus", backup: "" } };
  const project = makeProject(t, { repo, manifest });
  readyPlans(project, manifest);
  const ctx = { repoRoot: project.root, storageDir: project.storageDir };
  const now = () => ({ ...ctx, manifest: project.manifest(), bus: project.bus() });
  return {
    ...project,
    ctx,
    now,
    say: (from, text, more = {}) => postMessage(now(), { from, text, ...more }),
    look: () => situation(now()),
    task: () => assignmentStates({ ...now(), messages: project.messages() })[0],
  };
}

test("receipts count in the order they were written", (t) => {
  const p = still(t);
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "T1", content: "Fix the total" });
  const { assignmentId } = p.task();
  const receipt = (kind, suffix = "a1", data = {}) => recordReceipt({ ...p.ctx, assignmentId, kind, suffix, by: "ada", source: "connector", data: { attempt: 1, ...data } });
  receipt("received");
  reserveStart({ ...p.ctx, assignmentId, attempt: 1, by: "ada", instanceId: "i1" });
  receipt("start_unconfirmed");
  receipt("intervention", "a1-start_unconfirmed", { reason: "start_unconfirmed" });
  assert.equal(p.task().state, "needs_intervention");
  receipt("released");
  assert.deepEqual([p.task().state, p.task().attempt], ["received", 2]);
});

test("a delivery is reviewed, corrected and integrated in that order", (t) => {
  const p = still(t, { repo: true });
  const firstSha = git(p.root, "rev-parse", "HEAD");
  p.write("pages/total.txt", "fixed\n");
  git(p.root, "add", "pages/total.txt");
  git(p.root, "commit", "-qm", "fix total");
  const secondSha = git(p.root, "rev-parse", "HEAD");
  assignTask({ ...p.now(), sender: "linus", receiver: "ada", taskId: "T1", content: "Fix the total" });
  const deliver = (sha) => deliverAssignment({ ...p.now(), agent: "ada", taskId: "T1", sha, tests: { command: "npm test", result: "passed" } });
  const decide = (verdict) => decideDelivery({ ...p.now(), sender: "linus", agent: "ada", taskId: "T1", verdict, content: "Look at the last line.", checked: "npm test" });
  deliver(firstSha);
  decide("changes_requested");
  assert.equal(p.task().state, "changes_requested");
  deliver(secondSha);
  decide("accepted");
  const [a] = buildAssignmentsSnapshot({ ...p.ctx, messages: p.messages(), lead: "linus", isIntegrated: () => "main" }).assignments;
  assert.equal(a.state, "integrated");
});

test("an answer is used only by what comes after it, and a yes counts for the question before it", (t) => {
  const p = still(t);
  const q = p.say("ada", "@linus which page comes first?");
  p.say("linus", "The start page.", { replyTo: q.id });
  assert.equal(nextStep(p.look(), "ada").step.kind, "answered");
  assert.equal(nextStep(p.look(), "ada").step.kind, "answered", "its own question isn't something it did with the answer");
  p.say("ada", "It is built.");
  assert.equal(nextStep(p.look(), "ada").step, null);

  p.say("ada", "The login text is in there.", { to: "linus", type: "question", needs: ["docs/x.md"] });
  p.say("ada", "Please.", { to: "linus", type: "question", needs: ["docs/x.md"] });
  allow(p.now(), { by: "human", agent: "ada", files: ["docs/x.md"] });
  assert.deepEqual(stepsFor(p.look(), "linus"), []);
});

test("undo takes back the last change", (t) => {
  const p = still(t);
  const lead = () => leadershipOf(p.manifest()).lead;
  for (const name of ["ada", "grace", "linus", "ada"]) changeTeam({ ...p.ctx, change: { lead: name } });
  for (const name of ["linus", "grace", "ada"]) {
    undoTeamChange(p.ctx);
    assert.equal(lead(), name);
  }
});
