import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MessageBus } from "../lib/bus.mjs";
import { atEnd, removeDir } from "./team-helpers.mjs";

function longHistory(t, many) {
  const root = mkdtempSync(join(tmpdir(), "delegator-history-"));
  atEnd(t, () => removeDir(root));
  const storageDir = join(root, ".delegator", "messages");
  const open = () => new MessageBus({ storageDir, persist: true });
  const bus = open();
  for (let n = 0; n < many; n++) bus.publish({ sender: "ada", receiver: "all", content: `line ${n}\twith a tab\nand a break` });
  return { storageDir, open, kept: join(root, ".delegator", "messages.kept"), said: (b) => b.messages.map((m) => m.content), all: bus.messages.map((m) => m.content) };
}

test("a short history keeps no second file", (t) => {
  const h = longHistory(t, 30);
  assert.deepEqual(h.said(h.open()), h.all);
  assert.equal(existsSync(h.kept), false);
});

test("a long history is read from one file, and says the same", (t) => {
  const h = longHistory(t, 260);
  assert.deepEqual(h.said(h.open()), h.all);
  assert.equal(existsSync(h.kept), true);
  assert.deepEqual(h.said(h.open()), h.all);
  // What is written after that is read from its own file.
  h.open().publish({ sender: "grace", receiver: "ada", content: "new" });
  assert.deepEqual(h.said(h.open()), [...h.all, "new"]);
  assert.equal(readdirSync(join(h.storageDir, "..")).filter((f) => f.startsWith("messages.kept")).length, 1);
});

test("the files of the messages stay the truth", (t) => {
  const h = longHistory(t, 260);
  h.open();
  const [first] = readdirSync(h.storageDir).sort();
  rmSync(join(h.storageDir, first));
  assert.deepEqual(h.said(h.open()), h.all.slice(1));

  writeFileSync(h.kept, readFileSync(h.kept, "utf8").slice(0, 5000));
  assert.deepEqual(h.said(h.open()), h.all.slice(1));

  h.open().clear();
  assert.equal(existsSync(h.kept), false);
  assert.deepEqual(h.said(h.open()), []);
});
