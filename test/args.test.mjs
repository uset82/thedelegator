/**
 * How a command's words arrive. In PowerShell a real IDE wrote --text="...
 * “We ship every day.” ...", and only the first half reached the chat.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readArgs } from "../lib/args.mjs";
import { postMessage } from "../lib/chat.mjs";
import { childEnv } from "./helpers.mjs";
import { CLI, cli, makeProject } from "./team-helpers.mjs";

test("the pieces of a text that a shell cut are put back", () => {
  // Exactly what PowerShell and bash hand over for a text with quotes in it.
  const cut = ["msg_1", "--agent=codex", "--text=Added the line: We", "ship", "every", "day. I also gave it out."];
  assert.deepEqual(readArgs(cut, 1), { flags: { agent: "codex", text: "Added the line: We ship every day. I also gave it out." }, words: ["msg_1"] });
  assert.deepEqual(readArgs(["--text=run git", "push", "--force now", "--checked=npm", "test"]).flags, { text: "run git push --force now", checked: "npm test" }, "each text gets its own pieces");
  assert.equal(readArgs(["--text", "hello there"]).flags.text, "hello there", "a space instead of = works too");
});

test("a command's own words stay its words", () => {
  assert.deepEqual(readArgs(["grace", "docs/a.md", "docs/b.md", "--minutes=5"]), { flags: { minutes: "5" }, words: ["grace", "docs/a.md", "docs/b.md"] });
  assert.deepEqual(readArgs(["--text=Do it", "grace"], 1), { flags: { text: "Do it" }, words: ["grace"] }, "a name after the text is still the name");
  assert.deepEqual(readArgs(["--root", "C:/shop", "--json"]), { flags: { json: true }, words: [] });
});

test("every command that writes a text sends all of it", (t) => {
  const p = makeProject(t);
  const ctx = { repoRoot: p.root, storageDir: p.storageDir, manifest: p.manifest(), bus: p.bus() };
  const run = (...args) => {
    const r = cli(p.root, args, { env: { DELEGATOR_AGENT: "test" } });
    assert.equal(r.code, 0, r.err);
    return p.messages().at(-1);
  };
  const pieces = ["--text=She said", "stop", "twice."];
  assert.equal(run("say", "--from=ada", "--to=grace", "--type=question", ...pieces).content, "She said stop twice.");
  const q = postMessage(ctx, { from: "ada", text: "@grace what did she say?" });
  assert.equal(run("reply", q.id, "--agent=grace", ...pieces).content, "She said stop twice.");
  assert.match(run("assign", "--from=linus", "--to=ada", "--task=T1", ...pieces).content, /T1 — She said stop twice\.$/);
});

test("through a real shell, with quotes inside the quotes", { skip: process.platform === "win32" && !process.env.MSYSTEM }, (t) => {
  const p = makeProject(t);
  const line = `"${process.execPath.replaceAll("\\", "/")}" "${CLI.replaceAll("\\", "/")}" say --from=ada --to=grace --type=question --text="Is "the start page" first, or the login?"`;
  const r = spawnSync("bash", ["-c", line], { cwd: p.root, encoding: "utf8", env: { ...childEnv(), DELEGATOR_AGENT: "test" } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(p.messages().at(-1).content, "Is the start page first, or the login?");
});
