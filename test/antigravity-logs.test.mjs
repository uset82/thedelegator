import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createAntigravityLogReader } from "../lib/antigravity-logs.mjs";

let sqlite;
try { sqlite = createRequire(import.meta.url)("node:sqlite"); } catch { /* optional module */ }
const skip = !sqlite?.StatementSync?.prototype?.iterate;
const id = "aaaaaaaa-1234-1234-1234-123456789abc";
const other = "bbbbbbbb-1234-1234-1234-123456789abc";

const pack = (...parts) => Buffer.concat(parts);
function number(n) {
  const bytes = [];
  for (; n >= 128; n = Math.floor(n / 128)) bytes.push(128 + n % 128);
  return Buffer.from([...bytes, n]);
}
const field = (tag, value) => typeof value === "number"
  ? pack(number(tag * 8), number(value))
  : pack(number(tag * 8 + 2), number(value.length), value);

function step(message = "private-id", extra = Buffer.alloc(0)) {
  return pack(
    field(1, pack(field(1, 1700000000), field(2, 321000000))),
    field(9, pack(
      field(2, 100), field(3, 77), field(4, 200), field(5, 400),
      field(7, Buffer.from(message)), field(8, Buffer.from("private-header")),
      field(9, 23), field(10, 54), extra,
    )),
    field(31, Buffer.from("private-action")),
  );
}

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), "ag-sql-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repoRoot = join(base, "project");
  const worktree = join(base, "project-ide");
  const antigravityDir = join(base, "metadata");
  const conversations = join(antigravityDir, "conversations");
  mkdirSync(conversations, { recursive: true });
  const manifest = { agents: { antigravity: { worktree: "project-ide" } }, worktreeRoot: ".." };
  const options = { repoRoot, manifest, antigravityDir };
  const index = join(antigravityDir, "conversation_summaries.db");
  const use = (path, handler) => {
    const db = new sqlite.DatabaseSync(path);
    try { handler(db); } finally { db.close(); }
  };
  use(index, db => db.exec("CREATE TABLE conversation_summaries(conversation_id, workspace_uris)"));
  const link = (key, uris) => use(index, db =>
    db.prepare("INSERT INTO conversation_summaries VALUES(?,?)").run(key, JSON.stringify(uris)));
  const file = join(conversations, id + ".db");
  use(file, db => db.exec("PRAGMA journal_mode=WAL; CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)"));
  const add = (...rows) => use(file, db => {
    const put = db.prepare("INSERT INTO steps(metadata) VALUES(?)");
    for (const row of rows) put.run(row);
  });
  const uri = path => pathToFileURL(path).href;
  return { repoRoot, worktree, conversations, file, options, add, link, uri };
}

test("Antigravity includes each model call once, omits private fields and never creates sidecars", { skip }, t => {
  const f = fixture(t);
  f.link(id, [f.uri(f.repoRoot)]);
  f.add(step(), step(), Buffer.from([0x4a, 0xff]), field(1, field(1, 1)),
    step("bad", field(2, 12)), step("bad", field(5, Buffer.from([23]))));
  const before = readFileSync(f.file);
  const reader = createAntigravityLogReader(f.options);
  const [s, ...others] = reader.collect();
  assert.equal(others.length, 0);
  assert.match(s.streamId, /^[a-f0-9]{64}$/);
  assert.match(s.sampleId, /^[a-f0-9]{64}$/);
  assert.deepEqual(s, {
    agent: "antigravity", source: "native-antigravity", scope: "call", kind: "delta",
    streamId: s.streamId, sampleId: s.sampleId, ts: "2023-11-14T22:13:20.321Z",
    inputTokens: 700, outputTokens: 77, cachedInputTokens: 400, reasoningOutputTokens: 23,
  });
  assert.deepEqual(reader.collect(), [s]);
  assert.deepEqual(createAntigravityLogReader(f.options).collect(), [s]);
  assert.deepEqual(readFileSync(f.file), before);
  assert.deepEqual(readdirSync(f.conversations), [id + ".db"]);
  f.add(step("additional-id"));
  assert.equal(reader.collect().length, 2);
});

test("Antigravity rejects unrelated, mixed, remote and path-traversal workspaces", { skip }, t => {
  const f = fixture(t);
  const reader = createAntigravityLogReader(f.options);
  const project = f.uri(f.repoRoot);
  f.link(id, [project + "-other"]);
  f.link(id, [project, project + "-other"]);
  f.link(id, []);
  f.link(id, ["https://example.invalid/"]);
  f.link("../conversations/" + id, [project]);
  f.link(other, [project]); // no such DB
  f.add(step());
  assert.deepEqual(reader.collect(), []);
  f.link(id, [f.uri(f.worktree).replace(/^file:\/\/\/([a-z]):/i, "file:///$1%3A")]);
  assert.equal(reader.collect().length, 1);
  assert.deepEqual(createAntigravityLogReader({ ...f.options, manifest: { agents: {} } }).collect(), []);
});

test("Antigravity skips linked directories, even after a cached scan", { skip }, t => {
  const f = fixture(t);
  f.link(id, [f.uri(f.repoRoot)]);
  f.add(step());
  const reader = createAntigravityLogReader(f.options);
  assert.equal(reader.collect().length, 1);
  const moved = f.conversations + "-outside";
  renameSync(f.conversations, moved);
  symlinkSync(moved, f.conversations, process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(reader.collect(), []);
});

test("Antigravity is optional for clients without a local database", () => {
  assert.deepEqual(createAntigravityLogReader({ antigravityDir: null }).collect(), []);
});

test("Antigravity only accepts the active workspace after relocation", { skip }, t => {
  const f = fixture(t);
  const reader = createAntigravityLogReader(f.options);
  const nested = join(f.repoRoot, ".worktrees");
  f.link(id, [f.uri(join(nested, "project-ide"))]);
  f.add(step());
  assert.deepEqual(reader.collect(), []);
  f.options.manifest.worktreeRoot = ".worktrees";
  assert.equal(reader.collect().length, 1);
  f.options.manifest.worktreeRoot = "..";
  assert.deepEqual(reader.collect(), []);
  mkdirSync(nested, {recursive:true});
  writeFileSync(join(nested, "layout.json"), "{}");
  assert.throws(reader.collect, /Invalid local worktree layout/);
});
