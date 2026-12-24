import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { createZCodeLogReader } from "../lib/zcode-logs.mjs";
import { saveLocalUsage } from "../lib/usage-import.mjs";
import { localDir, projectUsage } from "../lib/project-usage.mjs";

let sqlite;
try { sqlite = createRequire(import.meta.url)("node:sqlite"); } catch { /* optional module */ }
const skip = !sqlite?.StatementSync?.prototype?.iterate;
const start = Date.parse("2025-11-24T08:26:25Z");

function fixture(t) {
  const tmp = resolve(tmpdir());
  const base = mkdtempSync(join(tmp, "zcode-logs-"));
  const repoRoot = join(base, "private-repo");
  const worktree = join(repoRoot, ".worktrees", "app-workbuddy");
  const manifest = { project: "omai-engine", worktreeRoot: ".worktrees", agents: {
    workbuddy: { worktree: "app-workbuddy", branch: "dev/workbuddy" },
  }};
  mkdirSync(worktree, { recursive: true });
  mkdirSync(join(repoRoot, ".delegator"));
  const marker = join(repoRoot, ".delegator", "zcode.json");
  function activate(active = true) {
    writeFileSync(marker, JSON.stringify({
      version: 1, slot: "workbuddy", executor: "zcode", active, activatedAt: new Date(start).toISOString(),
    }));
  }
  activate();
  const zcodeDb = join(base, "db.sqlite");
  const db = new sqlite.DatabaseSync(zcodeDb);
  t.after(() => {
    if (db.isOpen) db.close();
    assert.equal(dirname(base), tmp);
    rmSync(base, { recursive: true, force: true });
  });
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
  db.exec([
    "CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, owner_project_path TEXT, title TEXT)",
    "CREATE TABLE model_usage(id INTEGER PRIMARY KEY, logical_request_id TEXT, attempt_index INTEGER, session_id TEXT, " +
      "turn_id TEXT, status TEXT, started_at INTEGER, completed_at INTEGER, input_tokens INTEGER, output_tokens INTEGER, " +
      "reasoning_tokens INTEGER, cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER, " +
      "provider_total_tokens INTEGER, computed_total_tokens INTEGER, raw_usage_json TEXT)",
    "CREATE TABLE turn_usage(session_id TEXT, computed_total_tokens INTEGER)",
    "INSERT INTO turn_usage VALUES ('private-session', 999999)",
  ].join(";"));
  const addSession = db.prepare("INSERT INTO session VALUES (?, ?, ?, 'private-title')");
  addSession.run("private-session", repoRoot, null);
  addSession.run("private-worker", worktree, repoRoot);
  addSession.run("private-other", repoRoot + "-other", null);
  addSession.run("ambiguous", repoRoot, base);
  addSession.run("unknown", join(repoRoot, ".worktrees", "unregistered"), repoRoot);
  const insert = db.prepare("INSERT INTO model_usage VALUES (NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'private-payload')");
  function add(overrides = {}) {
    insert.run(...Object.values({
      request: "private-id", attempt: 0, session: "private-session", turn: "private-turn",
      status: "completed", started: start, completed: start + 500,
      input: 20, output: 5, reasoning: 2, read: 10, write: 3, total: 25, computed: 25,
      ...overrides,
    }));
  }
  const ctx = { repoRoot, manifest, zcodeDb };
  return { ctx, db, add, activate, marker, base, read: createZCodeLogReader(ctx).collect };
}

test("ZCode counts only completed, scoped attempts after activation, including outstanding WAL rows", { skip }, t => {
  const f = fixture(t);
  f.add();
  f.add(); // duplicate attempt
  f.add({ attempt: 1, output: 7, total: 27 });
  f.add({ session: "private-worker", turn: null, total: null, computed: 38 });
  for (const session of ["private-other", "unknown", "ambiguous", "missing"]) f.add({ session });
  for (const status of ["running", "error", "cancelled"]) f.add({ status, request: status });
  f.add({ request: "before", started: start - 1 });
  f.add({ request: "incomplete", completed: null });
  f.add({ request: "reversed", completed: start - 1 });
  const before = [f.ctx.zcodeDb, f.ctx.zcodeDb + "-wal"].map(path => readFileSync(path));
  const all = f.read();
  assert.equal(all.length, 3);
  assert.equal(new Set(all.map(s => s.sampleId)).size, 3);
  assert.ok(all.every(s => s.agent === "zcode" && s.final && s.scope === "call" && s.kind === "delta"));
  assert.deepEqual(all.map(s => [s.source, s.inputTokens, s.outputTokens, s.cachedInputTokens, s.reasoningOutputTokens]), [
    ["zcode", 20, 5, 10, 2], ["zcode", 20, 7, 10, 2], ["zcode-estimate", 33, 5, 10, 2],
  ]);
  assert.doesNotMatch(JSON.stringify(all), /private-|usage_json|payload|999999|app-workbuddy/);
  assert.deepEqual(f.read(), all);
  assert.deepEqual(before, [f.ctx.zcodeDb, f.ctx.zcodeDb + "-wal"].map(path => readFileSync(path)));
  f.add({ request: "new", total: 40 });
  assert.equal(f.read().length, 4);
  f.activate(false);
  assert.deepEqual(f.read(), []);
  f.activate();
  assert.equal(f.read().length, 4);
});

test("ZCode rejects inconsistent counters and conflicting attempts, never guesses a split", { skip }, t => {
  const f = fixture(t);
  for (const [i, item] of [
    { attempt: -1 }, { input: -1 }, { input: 9999999999999999n }, { total: 21 },
    { input: 0, total: 5 }, { read: 42, total: 25 }, { reasoning: 7, total: 25 },
    { total: null, computed: 0 }, { total: null, computed: 100 }, { read: 2, write: 0, total: 27 },
  ].entries()) f.add({ request: String(i), ...item });
  f.add({ request: "conflict" });
  f.add({ request: "conflict", total: 27 });
  f.add({ total: 38 });
  const all = f.read();
  assert.equal(all.length, 1);
  assert.equal(all[0].inputTokens, 33);
  assert.equal(all[0].outputTokens, 5);
});

test("ZCode needs a regular database and activation, leaves checkpointed DB without sidecars", { skip }, t => {
  const f = fixture(t);
  f.add();
  f.db.close();
  const files = readdirSync(f.base);
  assert.equal(f.read().length, 1);
  assert.deepEqual(readdirSync(f.base), files);
  rmSync(f.marker);
  assert.deepEqual(f.read(), []);
  f.activate();
  linkSync(f.ctx.zcodeDb, f.ctx.zcodeDb + "-link");
  assert.deepEqual(f.read(), []);
  assert.deepEqual(createZCodeLogReader({ ...f.ctx, zcodeDb: join(f.base, "absent") }).collect(), []);
});

test("ZCode import upgrades estimated data once and freezes native WorkBuddy at cutover", { skip }, t => {
  const f = fixture(t);
  f.add({ total: null });
  const [sample] = f.read();
  const legacy = { ...sample, agent: "workbuddy", source: "native-workbuddy" };
  const saved = saveLocalUsage(f.ctx, [sample, legacy, { ...legacy, sampleId: "older", ts: new Date(start - 1).toISOString() }]);
  assert.deepEqual(saved, { workbuddy: { samples: 1, changed: 1 }, zcode: { samples: 1, changed: 1 } });
  assert.equal(saveLocalUsage(f.ctx, f.read()).zcode.changed, 0);
  const before = projectUsage(f.ctx);
  assert.equal(before.totals.totalTokens, 50);
  assert.equal(before.agents.find(a => a.agent === "zcode").estimatedTokens, 25);
  assert.equal(before.agents.find(a => a.agent === "workbuddy").archived, true);
  f.db.exec("UPDATE model_usage SET provider_total_tokens=25");
  assert.equal(saveLocalUsage(f.ctx, f.read()).zcode.changed, 1);
  assert.equal(saveLocalUsage(f.ctx, [sample]).zcode.changed, 0);
  const after = projectUsage({ ...f.ctx, from: new Date(start).toISOString() });
  assert.equal(after.totals.totalTokens, 25);
  assert.equal(after.totals.estimatedTokens, 0);
  const row = JSON.parse(readFileSync(join(localDir(f.ctx), "zcode.jsonl"), "utf8"));
  assert.equal(row.source, "zcode");
  f.activate(false);
  assert.deepEqual(saveLocalUsage(f.ctx, [sample]), {});
});

test("one-shot worker imports only synthetic ZCode events in this project", { skip }, async t => {
  const f = fixture(t);
  f.add();
  const worker = new Worker(new URL("../lib/usage-worker.mjs", import.meta.url), {
    workerData: { ...f.ctx, once: true, workbuddyDir: join(f.base, "empty") }, execArgv: [],
  });
  const [reply] = await once(worker, "message");
  assert.deepEqual(reply.failures, []);
  assert.deepEqual(reply.result, { zcode: { samples: 1, changed: 1 } });
  assert.equal(existsSync(join(localDir(f.ctx), "zcode.jsonl")), true);
});
