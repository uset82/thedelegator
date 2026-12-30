/**
 * A whole day with a whole team, and nothing in it is a stand-in but the IDEs
 * themselves: the real hook program, the real tools, the real hub, git, and
 * you on the page. Once with each IDE as your delegator, and once with a name
 * nobody has heard of, in an IDE without hooks.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Window, realHub } from "./ide-helpers.mjs";
import { atEnd, cli, git, makeProject, readyPlans, removeDir } from "./team-helpers.mjs";

const IDE = { claude: "claude_code", codex: "codex", antigravity: "antigravity", cursor: "cursor", zcode: "zcode", workbuddy: "workbuddy", deepseek: "dsh", morgan: null };
const FILES = { "pages/login.html": "<form>\n</form>\n", "test/login.test.js": "// none yet\n", "docs/plan.md": "# Plan\n" };

/** One delegator, one that builds and one that tests: always three different ones. */
function team(lead, supervision) {
  const [builder, tester] = Object.keys(IDE).filter((n) => n !== lead && IDE[n]);
  const member = (owns, title) => ({ role: "builder", branch: "main", owns, title });
  return {
    names: { lead, builder, tester },
    manifest: {
      version: 1,
      project: "shop",
      defaultBranch: "main",
      leadership: { lead, backup: tester },
      supervision: { mode: "block", ...supervision },
      shared: { owner: "", paths: ["package.json"] },
      agents: { [lead]: member(["docs/**"], "Splits the work"), [builder]: member(["pages/**"], "Builds the pages"), [tester]: member(["test/**"], "Writes the tests") },
    },
  };
}

async function morning(t, lead, supervision) {
  const { names, manifest } = team(lead, supervision);
  const p = makeProject(t, { manifest, files: FILES, repo: true, prefix: "delegator-day-" });
  readyPlans(p, manifest);
  const window = (name, more) => new Window(t, { ide: IDE[name], name, root: p.root, ...more });
  return { ...p, names, window, lead: window(names.lead), builder: window(names.builder), tester: window(names.tester), hub: await realHub(t, p.root) };
}

const line = (view, id, who) => view.items.find((i) => i.id === id)?.states.find((s) => s.who === who);
/** The id of the message a text tells an IDE to answer. In a tool's answer the quotes are escaped. */
const toAnswer = (text) => /messageId: \\?"([^"\\]+)/.exec(text)?.[1] ?? assert.fail(`nothing to answer in:\n${text}`);
const hookErrors = (root) => {
  const file = join(root, ".delegator", "supervision", "hook-errors.log");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};

/** Each day is a handful of programs. More at once would only slow the other tests down. */
const AT_ONCE = 3;

describe("a day with each of them as the delegator", { concurrency: AT_ONCE }, () => {
  for (const [name, ide] of Object.entries(IDE)) it(`${name}${ide ? "" : ", in an IDE without hooks"}`, async (t) => {
    const { root, names, lead, builder, tester, hub } = await morning(t, name);
    const [, helloBuilder] = await Promise.all([lead.opens(), builder.opens(), tester.opens()]);
    assert.match(helloBuilder, /is the delegator/);

    // You write without a name, and your delegator answers.
    const asked = await hub.you("/api/chat", { text: "Let's redo the login page." });
    assert.deepEqual(asked.to, [name]);
    const heard = await lead.isAsked();
    assert.match(heard, /Let's redo the login page/);
    assert.equal(toAnswer(heard), asked.id);
    await lead.tool("delegator_reply", { messageId: asked.id, text: "I split it: the page first, then the tests." });
    await hub.sees((v) => line(v, asked.id, name)?.state === "done", "your message is answered");

    // It gives out the work. The builder learns about it, and starts.
    await lead.tool("delegator_assign", { receiver: names.builder, taskId: "LOGIN-1", content: "Build the new login page" });
    assert.match(await builder.isAsked(), /LOGIN-1/);
    await builder.tool("delegator_receipt", { taskId: "LOGIN-1", state: "started" });

    // Its own file, then one of the tester's.
    assert.equal((await builder.edits("pages/login.html", "<form method=\"post\">\n</form>\n")).denied, null);
    const wrong = await builder.edits("test/login.test.js", "// mine now\n");
    assert.match(wrong.denied, new RegExp(`test/login\\.test\\.js is .*${names.tester.slice(1)}`, "i"));
    assert.equal(readFileSync(join(root, "test", "login.test.js"), "utf8"), FILES["test/login.test.js"], "nothing was written");
    await hub.sees((v) => v.items.find((i) => i.kind === "note" && /tried to edit test\/login\.test\.js/.test(i.text)), "you see that it was stopped");

    // It commits, and hands it in. Who gave the task reviews it.
    assert.equal((await builder.runs('git add pages && git commit -qm "new login page"')).denied, null);
    const sha = git(root, "rev-parse", "HEAD");
    await builder.tool("delegator_deliver", { taskId: "LOGIN-1", sha, branch: "main", testCommand: "npm test", testResult: "passed", content: "The page is ready." });
    assert.equal(await builder.finishes(), null, "nothing is open, so it may finish");
    assert.match(await lead.isAsked(), /LOGIN-1/);

    // A yes without a look isn't one.
    await assert.rejects(lead.tool("delegator_decide", { taskId: "LOGIN-1", agent: names.builder, verdict: "accepted", content: "Looks good." }), /check/i);
    if (ide) assert.match(await lead.finishes(), /review/i, "it can't leave with a review open");
    await lead.tool("delegator_decide", { taskId: "LOGIN-1", agent: names.builder, verdict: "accepted", content: "Good.", checked: { tool: "npm test", source: "main", result: "all passed" } });
    await hub.sees((v) => v.tasks.find((x) => x.id === "LOGIN-1")?.group === "done", "the task is done");

    // Everybody is asked, and each one answers for itself.
    const all = await hub.you("/api/chat", { text: "@all what are you doing?" });
    assert.deepEqual([...all.to].sort(), [name, names.builder, names.tester].sort());
    assert.equal(toAnswer(await tester.isAsked()), all.id);
    await tester.tool("delegator_reply", { messageId: all.id, text: "Waiting for the page." });
    const after = await hub.sees((v) => line(v, all.id, names.tester)?.state === "done" && v, "one of three answered");
    assert.notEqual(line(after, all.id, names.builder).state, "done", "the others still owe theirs");
    assert.notEqual(line(after, all.id, name).state, "done");

    // It tries to finish without answering you, and is sent back.
    if (IDE[names.builder]) assert.match(await builder.finishes(), /waits for your answer|answer the user/i);
    await builder.tool("delegator_reply", { messageId: all.id, text: "Nothing, the page is done." });
    assert.equal(await builder.finishes(), null);

    // You choose another delegator. What you asked "your delegator" goes with it.
    const open = await hub.you("/api/chat", { text: "What comes next?" });
    assert.deepEqual(open.to, [name]);
    await hub.you("/api/team", { change: { lead: names.builder } });
    await hub.sees((v) => v.team.lead === names.builder && line(v, open.id, names.builder), "the open question moved");
    assert.match(await builder.isAsked(), /What comes next\?/);

    // The old one wants its seat back: it joins as architect, uses the terminal, edits the file.
    await hub.program("/api/agents", { name, role: "architect", owns: ["**"] });
    const typed = cli(root, ["team", "lead", name], { env: { DELEGATOR_AGENT: name } });
    assert.notEqual(typed.code, 0);
    const manifest = JSON.parse(readFileSync(join(root, "agents.manifest.json"), "utf8"));
    await lead.edits("agents.manifest.json", JSON.stringify({ ...manifest, leadership: { ...manifest.leadership, lead: name } }, null, 2));
    if (!ide) await lead.isAsked();
    const seat = (await hub.get("/api/chat")).team;
    assert.equal(seat.lead, names.builder, "you chose, so it stays");
    assert.deepEqual((await hub.you("/api/chat", { text: "Still there?" })).to, [names.builder]);

    assert.equal(hookErrors(root), "");
  });
});

/** Waiting times of seconds instead of minutes. */
const QUICK = { answerMinutes: 0.05, reviewMinutes: 0.05, leadSilentMinutes: 0.08 };
const LATE = 3200;
const SILENT = 5000;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

describe("a bad day", { concurrency: AT_ONCE }, () => {
  it("an answer that doesn't come: sent back twice, then held, and the answer ends it", async (t) => {
    const { root, names, lead, builder, tester, hub } = await morning(t, "codex", QUICK);
    await Promise.all([lead.opens(), builder.opens(), tester.opens()]);
    const { id } = await tester.tool("delegator_send", { receiver: names.builder, type: "question", content: "Which field is new?" });
    assert.match(await builder.isAsked(), /Which field is new\?/);
    await pause(LATE);
    assert.match(await builder.finishes(), /waits for your answer: “Which field is new\?”/);
    assert.match(await builder.finishes(), /waits for your answer/);
    assert.equal(await builder.finishes(), null, "twice at most");

    const stopped = await builder.edits("pages/login.html", "<b>");
    assert.match(stopped.denied, /on hold until this is done/);
    assert.equal(readFileSync(join(root, "pages", "login.html"), "utf8"), FILES["pages/login.html"]);
    assert.equal((await tester.edits("test/login.test.js", "// one\n")).denied, null, "the others go on");
    assert.match(await lead.isAsked(), /still hasn't answered/, "the delegator is told");
    await hub.sees((v) => v.team.members.find((m) => m.name === names.builder)?.held, "you see the hold");

    await builder.tool("delegator_reply", { messageId: id, text: "The e-mail field." });
    assert.equal((await builder.edits("pages/login.html", "<form>new</form>\n")).denied, null, "answered, so it may go on");
    assert.match(await tester.isAsked(), /The e-mail field\./, "and who asked has the answer");
    await hub.sees((v) => !v.team.members.find((m) => m.name === names.builder)?.held);
    assert.equal(hookErrors(root), "");
  });

  it("somebody who is gone: nobody waits for it, and it is never held", async (t) => {
    const { root, names, lead, builder, tester, hub } = await morning(t, "cursor", QUICK);
    await Promise.all([lead.opens(), builder.opens(), tester.opens()]);
    await builder.closes();
    const { id } = await tester.tool("delegator_send", { receiver: names.builder, type: "question", content: "Which field is new?" });
    await pause(LATE);
    assert.equal(cli(root, ["supervise"]).code, 0);
    await hub.sees((v) => v.items.find((i) => /is closed, so Cursor answers/.test(i.text)), "you see where the question went");
    const asked = await lead.isAsked();
    assert.match(asked, /Which field is new\?/);
    await lead.tool("delegator_reply", { messageId: id, text: "The e-mail field." });
    await builder.opens();
    assert.equal((await builder.edits("pages/login.html", "<b>")).denied, null, "back, and free to work");
  });

  it("a silent delegator: the backup leads until it is back", async (t) => {
    // Only the silent one is short of time. On a busy PC the backup needs more than three seconds to look.
    const { root, names, lead, builder, tester, hub } = await morning(t, "zcode", { ...QUICK, answerMinutes: 1 });
    await Promise.all([lead.opens(), builder.opens(), tester.opens()]);
    const { id } = await builder.tool("delegator_send", { type: "question", content: "Which colour do we take?" });
    await pause(SILENT);
    // Somebody else at work is enough to notice it. No hub is needed.
    await builder.edits("pages/login.html", "<b>");
    assert.equal(cli(root, ["supervise"]).code, 0);
    await hub.sees((v) => v.team.leads === names.tester, "the backup leads");
    assert.match(await tester.isAsked(), /Which colour do we take\?/);
    assert.equal((await hub.get("/api/chat")).team.lead, "zcode", "your choice is still the same");
    await tester.tool("delegator_reply", { messageId: id, text: "The dark blue." });

    await lead.isAsked();
    assert.equal(cli(root, ["supervise"]).code, 0);
    await hub.sees((v) => v.team.leads === "zcode", "it is back and leads again");
  });

  it("two IDEs in circles: told once, then stopped until the delegator decides", async (t) => {
    const { root, names, lead, builder, tester, hub } = await morning(t, "antigravity");
    await Promise.all([lead.opens(), builder.opens(), tester.opens()]);
    let turn = 0;
    const argue = (n) => {
      const say = async () => {
        for (let i = 0; i < n; i++) {
          const [me, you] = turn++ % 2 ? [builder, names.tester] : [tester, names.builder];
          await me.tool("delegator_send", { receiver: you, type: "progress_report", taskId: "LOGIN-2", content: `No, the other way (${turn})` });
        }
      };
      return say();
    };
    await argue(6);
    cli(root, ["supervise"]);
    await hub.sees((v) => v.items.find((i) => /sent each other 6 messages about LOGIN-2/.test(i.text)));
    await argue(3);
    cli(root, ["supervise"]);
    await assert.rejects(argue(1), /went in circles about LOGIN-2, so this talk is stopped/);
    const told = await lead.isAsked();
    const open = /delegator_release\(\{[^}]*case: "([^"]+)"/.exec(told)?.[1];
    assert.ok(open, `the delegator gets the way to end it:\n${told}`);
    await lead.tool("delegator_release", { case: open, text: "The builder decides the fields." });
    await argue(1);
  });
});

describe("an IDE that has finished goes on listening", { concurrency: AT_ONCE }, () => {
  for (const name of Object.keys(IDE).filter((n) => IDE[n] && n !== "deepseek")) it(name, async (t) => {
    const { names, lead, hub } = await morning(t, name);
    await lead.opens();
    const next = lead.listens();
    await hub.sees((v) => v.team.members.find((m) => m.name === name)?.state === "listening", "it listens");
    const { id } = await hub.you("/api/chat", { text: "One more thing: the title is wrong." });
    const got = await next;
    assert.match(got, /One more thing: the title is wrong\./, "and gets it as its next turn");
    assert.equal(toAnswer(got), id);

    // You type in its own window instead: it stops listening, and nothing comes twice.
    await lead.tool("delegator_reply", { messageId: id, text: "Changed." });
    const again = lead.listens();
    await hub.sees((v) => v.team.members.find((m) => m.name === name)?.state === "listening", "it listens again");
    await lead.isAsked("Something else");
    assert.equal(await again, null);
    assert.equal(names.lead, name);
  });
});

it("two IDEs in git folders of their own share one chat", async (t) => {
  const { manifest } = team("codex");
  manifest.agents.claude.worktree = "../shop-claude";
  manifest.agents.antigravity.worktree = "../shop-antigravity";
  const p = makeProject(t, { manifest, files: FILES, repo: true, prefix: "delegator-day-" });
  const folder = (name) => `${p.root}-${name}`;
  for (const name of ["claude", "antigravity"]) {
    manifest.agents[name].worktree = folder(name);
    git(p.root, "worktree", "add", "-q", "-b", `work/${name}`, folder(name));
    atEnd(t, () => removeDir(folder(name)));
  }
  p.write("agents.manifest.json", JSON.stringify(manifest, null, 2));
  // Their tools start in their own folder, and nobody tells them where the project is.
  const window = (name) => new Window(t, { ide: IDE[name], name, root: p.root, folder: folder(name), bare: true });
  const claude = window("claude");
  const antigravity = window("antigravity");
  await Promise.all([claude.opens(), antigravity.opens()]);
  const { id } = await claude.tool("delegator_send", { receiver: "antigravity", type: "question", content: "Do you test the old page too?" });
  assert.match(await antigravity.isAsked(), /Do you test the old page too\?/);
  await antigravity.tool("delegator_reply", { messageId: id, text: "Yes, until it is gone." });
  assert.match(await claude.isAsked(), /Yes, until it is gone\./);
  for (const name of ["claude", "antigravity"]) assert.equal(existsSync(join(folder(name), ".delegator")), false, `${name} has no mailbox of its own`);

  // Each one stays in its own folder.
  assert.equal((await claude.edits("pages/login.html", "<b>")).denied, null);
  const wrong = await claude.at("before", claude.speaks.edit(join(folder("antigravity"), "pages", "login.html")));
  assert.match(claude.speaks.denied(wrong), /Antigravity/);
  assert.equal(hookErrors(p.root), "");
});
