/**
 * Details: the board, every message, the numbers and the folder of each IDE.
 * Everything here is counted from git, the messages and the receipts.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { acknowledgeAssignment, assignTask, decideDelivery, deliverAssignment } from "../lib/assignments.mjs";
import { changesOf, commitOf, folderOf, readPatch } from "../lib/changes.mjs";
import { postMessage } from "../lib/chat.mjs";
import { detailsView, foldersOf, messagesOf } from "../lib/details.mjs";
import { noteTouched } from "../lib/presence.mjs";
import { TEAM, atEnd, git, makeProject, removeDir } from "./team-helpers.mjs";

const FILES = { "pages/login.html": "<form>\n</form>\n", "engine/session.mjs": "export const days = 7;\n", "docs/guide.md": "# Guide\n" };

/** Ada has a folder of her own, Linus and Grace share the project's. */
function start(t) {
  const manifest = { ...structuredClone(TEAM), leadership: { lead: "linus" } };
  const project = makeProject(t, { repo: true, files: FILES });
  const folder = `${project.root}-ada`;
  git(project.root, "worktree", "add", "-q", "-b", "feat/pages", folder);
  atEnd(t, () => removeDir(folder));
  Object.assign(manifest.agents.ada, { worktree: folder, branch: "feat/pages" });
  project.write("agents.manifest.json", `${JSON.stringify(manifest, null, 2)}\n`);
  git(project.root, "commit", "-qam", "team");
  git(folder, "merge", "-q", "--ff-only", "main");
  const where = { repoRoot: project.root, storageDir: project.storageDir };
  return { project, folder, where, work: { ...where, manifest }, ctx: () => ({ ...where, manifest, bus: project.bus() }), own: (path, text) => writeIn(folder, path, text) };
}

function writeIn(folder, path, text) {
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(join(folder, path), text);
}

test("each folder: its branch, what isn't in a commit, and how far it is from main", async (t) => {
  const { project, folder, where, ctx, own } = start(t);
  own("pages/login.html", "<form method=\"post\">\n</form>\n");
  git(folder, "commit", "-qam", "post it");
  git(folder, "mv", "pages/login.html", "pages/sign-in.html");
  own("pages/with space.html", "new\n");
  project.write("engine/session.mjs", "export const days = 1;\n");
  project.write("docs/guide.md", "# The guide\n");
  noteTouched(where, { agent: "linus", files: [{ path: "engine/session.mjs", before: null }] });

  const folders = Object.fromEntries((await foldersOf(ctx())).map((f) => [f.name, f]));
  assert.deepEqual(folders.ada, { name: "ada", shared: false, missing: false, branch: "feat/pages", changed: 3, ahead: 1, behind: 0 }, "a moved file counts with its old name");
  assert.deepEqual(folders.linus, { name: "linus", shared: true, missing: false, branch: "main", changed: 1, ahead: 0, behind: 0 }, "in a shared folder only what it was seen editing");
  assert.equal(folders.grace.changed, 0, "nobody was seen editing docs/guide.md");
});

test("one IDE's folder: what it changed, whose files those are, and never what is in a password file", async (t) => {
  const { folder, ctx, own } = start(t);
  own("pages/login.html", "<form method=\"post\">\n</form>\n");
  git(folder, "commit", "-qam", "post it");
  own("engine/session.mjs", "export const days = 1;\n");
  own("pages/.env", "TOKEN=not-a-real-one\n");
  own("pages/.env.example", "TOKEN=\n");
  own("notes.txt", "mine?\n");

  const f = await folderOf(ctx(), "ada");
  assert.deepEqual([f.shared, f.branch, f.ahead, f.commits.map((c) => c.title)], [false, "feat/pages", 1, ["post it"]]);
  assert.equal(f.files[0].path, "engine/session.mjs", "somebody else's file comes first");
  const by = Object.fromEntries(f.files.map((x) => [x.path, x]));
  assert.equal(by["engine/session.mjs"].owner, "Linus");
  assert.deepEqual([by["pages/login.html"].owner, by["pages/login.html"].added], [null, 1], "what is in a commit already counts too");
  assert.equal(by["notes.txt"].owner ?? by["notes.txt"].nobodys, true, "nobody has that one");
  assert.deepEqual(by["pages/.env"].lines, []);
  assert.match(by["pages/.env"].unread, /passwords/);
  assert.deepEqual(by["pages/.env.example"].lines, ["@@ -0,0 +1,1 @@", "+TOKEN="], "an example shows only the names");
  assert.doesNotMatch(JSON.stringify(f), /not-a-real-one/);

  await assert.rejects(folderOf(ctx(), "nobody"), (err) => err.status === 404);
  await assert.rejects(folderOf(ctx(), "../.."), (err) => err.status === 404);
});

test("the board: from who gets a task to the main branch", async (t) => {
  const { project, folder, work, ctx, own } = start(t);
  const commit = (text) => {
    own("pages/login.html", text);
    git(folder, "commit", "-qam", "page");
    return git(folder, "rev-parse", "HEAD");
  };
  const give = (taskId, receiver = "ada") => assignTask({ ...work, sender: "linus", receiver, taskId, content: `The work of ${taskId}` });
  const deliver = (taskId, sha) => deliverAssignment({ ...work, agent: "ada", taskId, sha, branch: "feat/pages", cwd: folder, tests: { command: "npm test", result: "passed" } }).deliveryId;
  const accept = (taskId, deliveryId) => decideDelivery({ ...work, sender: "linus", receiver: "ada", agent: "ada", taskId, deliveryId, verdict: "accepted" });
  const board = async () => Object.fromEntries((await detailsView(ctx())).tasks.map((x) => [x.id, x]));

  give("T-1");
  give("T-2");
  acknowledgeAssignment({ ...work, agent: "ada", taskId: "T-2", state: "started" });
  let tasks = await board();
  assert.deepEqual([tasks["T-1"].column, tasks["T-2"].column], ["todo", "working"]);
  assert.equal(tasks["T-1"].title, "The work of T-1");

  const sha = commit("<form method=\"post\">\n</form>\n");
  const one = deliver("T-1", sha);
  tasks = await board();
  assert.deepEqual([tasks["T-1"].column, tasks["T-1"].commit.slice(0, 7), tasks["T-1"].merges], ["review", sha.slice(0, 7), { clean: true, files: [] }]);

  accept("T-1", one);
  assert.deepEqual([(await board())["T-1"].column, (await board())["T-1"].status], ["done", "accepted"], "accepted, not on main yet");
  git(project.root, "merge", "-q", "--ff-only", "feat/pages");
  assert.equal((await board())["T-1"].status, "merged", "git says that, not a message");

  // Main went another way in the same lines.
  const other = commit("<form method=\"get\">\n</form>\n");
  project.write("pages/login.html", "<form class=\"wide\">\n</form>\n");
  git(project.root, "commit", "-qam", "another way");
  deliver("T-2", other);
  assert.deepEqual((await board())["T-2"].merges, { clean: false, files: ["pages/login.html"] });
});

test("the numbers: what isn't known is not a zero", async (t) => {
  const { project, work, ctx } = start(t);
  const sha = git(project.root, "rev-parse", "HEAD");
  const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const samples = { linus: [{ agent: "linus", ts: at(2), inputTokens: 900, outputTokens: 100, cachedTokens: 600, source: "ide_log" }] };
  assignTask({ ...work, sender: "linus", receiver: "ada", taskId: "T-1", content: "Work" });
  const { deliveryId } = deliverAssignment({ ...work, agent: "ada", taskId: "T-1", sha, tests: { command: "npm test", result: "passed" } });
  decideDelivery({ ...work, sender: "linus", receiver: "ada", agent: "ada", taskId: "T-1", deliveryId, verdict: "accepted" });

  const { numbers } = await detailsView(ctx(), samples);
  const by = Object.fromEntries(numbers.map((n) => [n.name, n]));
  assert.deepEqual(numbers.map((n) => n.name), ["ada", "linus", "grace"], "everybody has a line");
  assert.deepEqual([by.linus.tokens.in, by.linus.tokens.out, by.linus.tokens.last30.length], [900, 100, 30]);
  assert.equal(by.ada.tokens, null);
  assert.deepEqual([by.ada.tasks.all, by.ada.tasks.done, by.ada.tasks.firstTry], [1, 1, 100]);
  assert.deepEqual([by.grace.tasks.all, by.grace.tasks.firstTry, by.grace.tasks.tookMs], [0, null, null]);
});

test("every message as it was sent: by person, by kind and by words", (t) => {
  const { work, ctx } = start(t);
  const say = (from, text, extra) => postMessage(ctx(), { from, text, ...extra });
  say("human", "@Ada the header is too high.");
  say("ada", "Is 48 fine?", { to: "human", type: "question" });
  assignTask({ ...work, sender: "linus", receiver: "grace", taskId: "DOC-1", content: "Write about the header" });
  const find = (what) => messagesOf(ctx(), what);

  assert.deepEqual(find({}).items.map((m) => m.kind), ["task", "question", "message"], "the newest first");
  assert.deepEqual(find({ who: "ada" }).items.map((m) => m.by), ["ada", "human"], "what she wrote and what she got");
  assert.deepEqual(find({ kind: "task" }).items.map((m) => [m.taskId, m.to]), [["DOC-1", "grace"]]);
  assert.equal(find({ words: "HEADER doc-1" }).count, 1, "every word has to be there, the task's name too");
  assert.deepEqual([find({ most: 1 }).items.length, find({ most: 1 }).count], [1, 3]);
  assert.deepEqual(find({ words: "nothing" }), { count: 0, items: [] });
});

test("a commit by its number, and nothing that isn't one", async (t) => {
  const { folder, ctx, own } = start(t);
  own("pages/login.html", "<form method=\"post\">\n</form>\n");
  git(folder, "commit", "-qam", "post it");
  const sha = git(folder, "rev-parse", "HEAD");
  const c = await commitOf(ctx(), { sha: sha.slice(0, 7), agent: "ada" });
  assert.deepEqual([c.title, c.files.map((f) => f.path)], ["post it", ["pages/login.html"]]);
  for (const wrong of ["", null, "HEAD", "--help", "main", "zzzz", `${sha};ls`, "deadbeef"]) await assert.rejects(commitOf(ctx(), { sha: wrong }), (err) => err.status === 404, String(wrong));
  await assert.rejects(changesOf(ctx(), "no-such-message"), (err) => err.status === 404);
});

test("a patch, file by file", () => {
  const patch = [
    "diff --git a/old name.txt b/new name.txt", "similarity index 90%", "rename from old name.txt", "rename to new name.txt", "--- a/old name.txt\t", "+++ b/new name.txt\t", "@@ -1 +1 @@", "-one", "+two",
    "diff --git a/gone.md b/gone.md", "deleted file mode 100644", "--- a/gone.md", "+++ /dev/null", "@@ -1 +0,0 @@", "-bye",
    "diff --git a/logo.png b/logo.png", "new file mode 100644", "Binary files /dev/null and b/logo.png differ",
    "diff --git a/id_rsa b/id_rsa", "new file mode 100644", "--- /dev/null", "+++ b/id_rsa", "@@ -0,0 +1 @@", "+not a real key", "",
  ].join("\n");
  const files = readPatch(patch);
  assert.deepEqual(files.map((f) => [f.path, f.how, f.added, f.removed]), [["new name.txt", "moved", 1, 1], ["gone.md", "deleted", 0, 1], ["logo.png", "new", 0, 0], ["id_rsa", "new", 1, 0]]);
  assert.deepEqual(files[3].lines, []);
  assert.deepEqual(readPatch(""), []);
});
