import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjectLogReader } from "../lib/project-logs.mjs";
import { saveLocalUsage } from "../lib/usage-import.mjs";
import { projectUsage } from "../lib/project-usage.mjs";

const ts = "2025-11-24T08:26:25.000Z";
const line = obj => JSON.stringify(obj) + "\n";
const hash = s => createHash("sha256").update(s).digest("hex");
const header = (cwd, id = "private-id") => line({ type: "session_meta", payload: { id, cwd, base_instructions: "private-text" } });
const context = cwd => line({ type: "turn_context", payload: { cwd, turn_id: "private-turn" } });
const event = (total, last, timestamp = ts) => line({
  type: "event_msg", timestamp, payload: { type: "token_count", info: {
    total_token_usage: typeof total === "number" ? { total_tokens: total } : total,
    last_token_usage: last,
  } },
});
const claude = (cwd, id, output) => line({
  type: "assistant", cwd, sessionId: "private-claude", timestamp: ts,
  message: { id, content: "private-content", usage: {
    input_tokens: 5, output_tokens: output, cache_creation_input_tokens: 8, cache_read_input_tokens: 20,
  } },
});
const usage = { input_tokens: 100, output_tokens: 20, cached_input_tokens: 70, reasoning_output_tokens: 7 };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "project-logs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoRoot = join(dir, "app");
  const claudeDir = join(dir, "claude");
  const codexDir = join(dir, "codex");
  const worktree = join(dir, "app-claude");
  const outside = join(dir, "app-other");
  for (const d of [repoRoot, claudeDir, codexDir, worktree, outside]) mkdirSync(d);
  const manifest = { worktreeRoot: "..", agents: { codex: {}, claude: { worktree: "app-claude" } } };
  const opts = { repoRoot, manifest, claudeDir, codexDir };
  return {
    ...opts, read: createProjectLogReader(opts).collect, worktree, outside,
    codexFile: join(codexDir, "session.jsonl"), claudeFile: join(claudeDir, "session.jsonl"),
  };
}

test("native import matches exact repo and registered worktrees and emits only hashed metadata", t => {
  const f = fixture(t);
  writeFileSync(f.codexFile, header(f.repoRoot) + header(f.repoRoot, "private-parent") +
    context(f.repoRoot) + event(120, usage) + event(120, usage, "2025-11-25T10:00:00Z"));
  writeFileSync(f.claudeFile, claude(f.worktree, "private-peer", 13) + claude(f.outside, "private-extra", 90));
  writeFileSync(join(f.codexDir, "foreign.jsonl"), header(f.outside) + event(500, usage));
  writeFileSync(join(f.claudeDir, "foreign.jsonl"), claude(f.outside, "private-other", 900));
  writeFileSync(join(f.codexDir, "no-project.jsonl"), event(300, usage));
  const all = f.read();
  assert.equal(all.length, 2);
  const codex = all.find(s => s.agent === "codex");
  const claudeRow = all.find(s => s.agent === "claude");
  assert.equal(codex.streamId, hash("private-id"));
  assert.equal(codex.turnId, hash("private-turn"));
  assert.equal(codex.inputTokens, 100);
  assert.equal(codex.outputTokens, 20);
  assert.equal(codex.reasoningOutputTokens, 7);
  assert.equal(codex.cachedInputTokens, 70);
  assert.equal(claudeRow.streamId, hash("private-claude"));
  assert.equal(claudeRow.inputTokens, 33);
  assert.equal(claudeRow.cachedInputTokens, 20);
  assert.equal(claudeRow.outputTokens, 13);
  assert.doesNotMatch(JSON.stringify(all), /private-|app-claude|project-logs-|content|instructions/);
  assert.deepEqual(f.read(), all);
  assert.deepEqual(createProjectLogReader(f).collect(), all);
});

test("Claude message blocks count once across copies, update output, tolerate split writes", t => {
  const f = fixture(t);
  const first = claude(f.worktree, "a", 3);
  writeFileSync(f.claudeFile, first + first + "{bad}\n");
  writeFileSync(join(f.claudeDir, "copy.jsonl"), first);
  const [start] = f.read();
  assert.equal(start.outputTokens, 3);
  const later = claude(f.worktree, "a", 10);
  appendFileSync(f.claudeFile, later.slice(0, -4));
  assert.deepEqual(f.read(), [start]);
  appendFileSync(f.claudeFile, later.slice(-4, -1));
  const updated = f.read();
  assert.equal(updated.length, 1);
  assert.equal(updated[0].sampleId, start.sampleId);
  assert.equal(updated[0].outputTokens, 10);
  appendFileSync(f.claudeFile, "\n" + claude(f.repoRoot, "b", 8));
  assert.equal(f.read().length, 2);
});

test("Codex differences cumulative snapshots, skips other turns and repeated counters, handles resets", t => {
  const f = fixture(t);
  const snap = n => event({ input_tokens: n, output_tokens: n / 2 });
  writeFileSync(f.codexFile, header(f.repoRoot) + snap(80) + snap(80) + context(f.outside) +
    snap(120) + context(f.repoRoot) + snap(160) + snap(80));
  const data = f.read();
  assert.deepEqual(data.map(s => [s.inputTokens, s.outputTokens]), [[80, 40], [40, 20], [80, 40]]);
  assert.equal(new Set(data.map(s => s.sampleId)).size, 3);
  appendFileSync(f.codexFile, event(240, usage));
  assert.equal(f.read().length, 4);
  writeFileSync(f.codexFile, header(f.outside) + event(120, usage));
  assert.deepEqual(f.read(), []);
});

test("logs remain independent across sessions, handle large records and reject malformed counters", t => {
  const f = fixture(t);
  const padding = line({ type: "response_item", content: "🚀".repeat(620000) });
  writeFileSync(f.codexFile, header(f.repoRoot) + padding + event(120, usage));
  writeFileSync(join(f.codexDir, "second.jsonl"), header(f.repoRoot, "another") + event(120, usage));
  writeFileSync(join(f.codexDir, "copied.jsonl"), header(f.repoRoot) + event(120, usage));
  writeFileSync(f.claudeFile, claude(f.worktree, "a", -12) + claude(f.worktree, "b", "32"));
  assert.equal(f.read().length, 2);
  const noCodex = createProjectLogReader({ ...f, manifest: { agents: { claude: {} } } });
  assert.deepEqual(noCodex.collect(), []);
});

test("never follow directory symlinks or junctions", t => {
  const f = fixture(t);
  writeFileSync(join(f.outside, "trick.jsonl"), header(f.repoRoot) + event(120, usage));
  const link = join(f.codexDir, "linked");
  symlinkSync(f.outside, link, process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(f.read(), []);
  assert.deepEqual(createProjectLogReader({ ...f, codexDir: link }).collect(), []);
});

test("relocated local worktrees change live log membership and retain previously counted calls", t => {
  const f = fixture(t);
  const cfg = f.manifest.agents.claude;
  cfg.branch = "dev/claude";
  f.manifest.project = "fixture";
  const base = join(f.repoRoot, ".worktrees");
  const nested = join(base, cfg.worktree);
  const admin = join(f.repoRoot, ".git", "worktrees", cfg.worktree);
  mkdirSync(admin, {recursive:true});
  mkdirSync(nested, {recursive:true});
  writeFileSync(join(nested, ".git"), "gitdir: " + admin + "\n");
  writeFileSync(join(admin, "gitdir"), join(nested, ".git") + "\n");
  writeFileSync(join(admin, "HEAD"), "ref: refs/heads/" + cfg.branch + "\n");
  writeFileSync(f.claudeFile, claude(f.worktree, "previous", 1));
  writeFileSync(join(f.claudeDir, "moved.jsonl"), claude(nested, "new", 2));
  writeFileSync(f.codexFile, header(nested) + event(120, usage));
  const before = f.read();
  assert.deepEqual(before.map(s => s.outputTokens), [1]);
  saveLocalUsage(f, before);
  assert.equal(projectUsage(f).totals.totalTokens, 34);

  writeFileSync(join(base, "layout.json"), JSON.stringify({
    format:"thedelegator.local-worktrees.v1", project:f.manifest.project,
  }));
  appendFileSync(f.claudeFile, claude(f.worktree, "outside", 999));
  const after = f.read();
  assert.deepEqual(after.map(s => s.outputTokens).sort((a,b) => a-b), [2,20]);
  assert.deepEqual(createProjectLogReader(f).collect(), after);
  saveLocalUsage(f, after);
  saveLocalUsage(f, f.read());
  assert.equal(projectUsage(f).totals.totalTokens, 34 + 35 + 120);
  writeFileSync(join(admin, "HEAD"), "ref: refs/heads/other\n");
  assert.throws(f.read, /branch mismatch/);
});
