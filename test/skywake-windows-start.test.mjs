/**
 * SW20-16: the Windows helper starts without compiling its source every time.
 * Runs on Windows only; each test uses an empty folder of its own and removes it.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { helper } from "../lib/skywake/windows/index.mjs";

const SKIP = process.platform === "win32" ? false : "SW20-16 start tests need Windows";
const JOB = { v: 2, id: 1, mode: "windows" };

function emptyDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sw20-start-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

function dllsIn(dir) {
  return readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".dll"));
}

function answerShape(answer) {
  return {
    v: answer?.v,
    id: answer?.id,
    ok: answer?.ok,
    reason: answer?.reason,
    detail: answer?.detail,
    windows: Array.isArray(answer?.windows),
  };
}

function runHelper(cacheDir, timeoutMs = 60000) {
  const h = helper({ env: process.env });
  const args = [...h.args, "-CacheDir", cacheDir];
  const started = process.hrtime.bigint();
  return new Promise((resolve, reject) => {
    const child = spawn(h.command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    let firstAt = null;
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(new Error(`helper timed out after ${timeoutMs} ms; stderr=${stderr.slice(0, 300)}`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (data) => {
      stdout += data;
      if (firstAt === null && stdout.includes("\n")) {
        firstAt = Number(process.hrtime.bigint() - started) / 1e6;
      }
    });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", (err) => finish(err));
    child.on("exit", (code) => {
      let answer = null;
      for (const line of stdout.split(/\r?\n/).reverse()) {
        if (!line.trim()) continue;
        try { answer = JSON.parse(line); break; } catch {}
      }
      finish(null, {
        code,
        answer,
        stdout,
        stderr,
        ms: firstAt === null ? Number(process.hrtime.bigint() - started) / 1e6 : firstAt,
      });
    });
    try { child.stdin.end(JSON.stringify(JOB) + "\n"); } catch {}
  });
}

test("SW20-16 windows start: first start compiles one dll and answers windows", { skip: SKIP }, async (t) => {
  const dir = emptyDir(t);
  assert.deepEqual(readdirSync(dir), []);
  const first = await runHelper(dir);
  assert.equal(first.code, 0, first.stderr);
  assert.ok(first.answer, `answer line expected, got stdout=${first.stdout.slice(0, 200)} stderr=${first.stderr.slice(0, 200)}`);
  assert.equal(first.answer.id, 1);
  assert.equal(first.answer.ok, true);
  assert.ok(Array.isArray(first.answer.windows), "windows list in answer");
  assert.equal(dllsIn(dir).length, 1, `one dll left: ${readdirSync(dir).join(", ")}`);
});

test("SW20-16 windows start: second start loads the dll, answers the same and is clearly faster", { skip: SKIP }, async (t) => {
  const dir = emptyDir(t);
  const first = await runHelper(dir);
  assert.equal(first.answer?.ok, true, first.stderr);
  const afterFirst = readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".dll"));
  assert.equal(afterFirst.length, 1);

  const oldFile = join(dir, "old.tmp");
  const keepFile = join(dir, "keep.tmp");
  writeFileSync(oldFile, "old");
  writeFileSync(keepFile, "keep");
  const oldDate = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
  utimesSync(oldFile, oldDate, oldDate);

  const second = await runHelper(dir);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(second.answer?.id, 1);
  assert.equal(second.answer?.ok, true);
  assert.deepEqual(answerShape(second.answer), answerShape(first.answer), "the same answer");
  assert.deepEqual(readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".dll")), afterFirst, "no new dll");
  const cachedRuns = [second.ms];
  for (let i = 0; i < 7 && Math.min(...cachedRuns) >= first.ms * 0.8; i++) {
    const more = await runHelper(dir);
    assert.equal(more.code, 0, more.stderr);
    assert.deepEqual(answerShape(more.answer), answerShape(first.answer), "the same answer");
    assert.deepEqual(readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".dll")), afterFirst, "no new dll");
    cachedRuns.push(more.ms);
  }
  const fastest = Math.min(...cachedRuns);
  assert.ok(fastest < first.ms * 0.8, `clearly faster: first ${Math.round(first.ms)} ms, cached ${cachedRuns.map((ms) => Math.round(ms)).join(", ")} ms`);
  assert.equal(existsSync(oldFile), false, "file older than 14 days deleted");
  assert.equal(existsSync(keepFile), true, "recent file left alone");
});

test("SW20-16 windows start: three starts at the same moment all answer and leave one dll", { skip: SKIP }, async (t) => {
  const dir = emptyDir(t);
  const [a, b, c] = await Promise.all([runHelper(dir), runHelper(dir), runHelper(dir)]);
  for (const result of [a, b, c]) {
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.answer?.ok, true, `answer expected; stderr=${result.stderr.slice(0, 200)}`);
    assert.ok(Array.isArray(result.answer?.windows));
  }
  assert.equal(dllsIn(dir).length, 1, `one dll left: ${readdirSync(dir).join(", ")}`);
});

test("SW20-16 windows start: an empty file under the right name answers and the next start finds a good one", { skip: SKIP }, async (t) => {
  const dir = emptyDir(t);
  const seed = await runHelper(dir);
  assert.equal(seed.answer?.ok, true, seed.stderr);
  const names = dllsIn(dir);
  assert.equal(names.length, 1);
  const dll = join(dir, names[0]);
  writeFileSync(dll, "");
  assert.equal(statSync(dll).size, 0);

  const repaired = await runHelper(dir);
  assert.equal(repaired.code, 0, repaired.stderr);
  assert.equal(repaired.answer?.ok, true, repaired.stderr);
  const goodNow = dllsIn(dir);
  assert.ok(goodNow.length <= 1, `no extra dll: ${goodNow.join(", ")}`);
  if (goodNow.length === 1) assert.ok(statSync(join(dir, goodNow[0])).size > 0, "broken empty file repaired");

  const next = await runHelper(dir);
  assert.equal(next.code, 0, next.stderr);
  assert.equal(next.answer?.ok, true, next.stderr);
  const good = dllsIn(dir);
  assert.equal(good.length, 1, "next start finds a good dll");
  assert.ok(statSync(join(dir, good[0])).size > 0, "good dll is not empty");
});

test("SW20-16 windows start: a cache folder that cannot be written still answers", { skip: SKIP }, async (t) => {
  const dir = emptyDir(t);
  const blocked = join(dir, "not-a-folder");
  writeFileSync(blocked, "a file, not a folder");
  const result = await runHelper(blocked);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.answer?.id, 1);
  assert.equal(result.answer?.ok, true);
  assert.ok(Array.isArray(result.answer?.windows));
});

test("SW20-16 windows start: an existing cache folder without write permission still answers", { skip: SKIP }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw20-start-ro-"));
  const user = process.env.USERNAME || "";
  try {
    const denied = spawnSync("icacls", [dir, "/deny", `${user}:(OI)(CI)(W)`], { encoding: "utf8", timeout: 15000 });
    assert.equal(denied.status, 0, `icacls deny failed: ${denied.stdout} ${denied.stderr}`);
    const result = await runHelper(dir);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.answer?.id, 1);
    assert.equal(result.answer?.ok, true);
    assert.ok(Array.isArray(result.answer?.windows));
  } finally {
    try { spawnSync("icacls", [dir, "/remove:d", user], { encoding: "utf8", timeout: 15000 }); } catch {}
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});
