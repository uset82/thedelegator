import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import timers from "node:timers/promises";
import { openIde, programFor } from "../lib/skywake/open.mjs";
import { TARGETS, targetFor } from "../lib/skywake/targets.mjs";

function folder(t) {
  const root = mkdtempSync(join(tmpdir(), "sw29-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("every IDE resolves on three systems, only installed Windows files beat names", t => {
  const root = folder(t);
  const env = { LOCALAPPDATA: root, ProgramFiles: root };
  for (const id of Object.keys(TARGETS)) {
    for (const platform of ["darwin", "linux", "win32"]) {
      const name = programFor(id, platform, env);
      assert.ok(name && !name.includes(root), id + platform);
    }
  }
  assert.equal(programFor("vscode", "win32", env), "Code");
  assert.equal(programFor("codex", "win32"), "shell:AppsFolder\\OpenAI.Codex_2p2nqsd0c76g0!App");
  assert.equal(programFor("../bad"), null);
  function install(...parts) {
    const path = join(root, ...parts);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
    return path;
  }
  const code = install("Programs", "Microsoft VS Code", "Code.exe");
  assert.equal(programFor("vscode", "win32", env), code);
  install("Programs", "Kavun CLI", "Kavun CLI.exe");
  assert.equal(programFor("kavun", "win32", env), "Kavun Code");
  const kavun = install("Programs", "Kavun Code", "Kavun Code.exe");
  assert.equal(programFor("kavun", "win32", env), kavun);
  const version = v => install("Programs", "WorkBuddyAI", "versions", v, "WorkBuddyAI-app.exe");
  const newest = version("5.10");
  version("5.9");
  assert.equal(programFor("workbuddy", "win32", env), newest);
});

function setup(t, agent, windows = []) {
  const jobs = [];
  const ctx = { repoRoot: join(folder(t), "shop") };
  const ask = async (job, opts) => {
    jobs.push({ job, opts });
    return job.mode === "open" ? { ok: true, started: true } : { ok: true, windows };
  };
  return { ctx, agent, target: targetFor({ agent }), project: "shop", ask, jobs };
}

function startClock(t) {
  let elapsed = 0;
  t.mock.method(timers, "setTimeout", async ms => { elapsed += ms; });
  return {
    now: () => Date.UTC(2026, 11, 31, 20) + elapsed,
    advance: ms => { elapsed += ms; },
    elapsed: () => elapsed,
  };
}

test("polls past another project until the right window appears five seconds later", async t => {
  const clock = startClock(t);
  const wrong = { program: "Code", title: "other" };
  const right = { program: "Code", title: "shop" };
  const windows = [wrong];
  const args = setup(t, "vsc", windows);
  const result = await openIde({ ...args, windows, now: clock.now, ask(job, opts) {
    if (clock.elapsed() === 5000) windows.push(right);
    return args.ask(job, opts);
  } });
  assert.deepEqual(result, { win: right });
  assert.equal(clock.elapsed(), 5000);
  assert.equal(args.jobs.length, 6);
  assert.deepEqual(args.jobs[0], {
    job: { mode: "open", program: programFor("vscode"), args: [], target: args.ctx.repoRoot, waitMs: 40000 },
    opts: { timeoutMs: 45000 },
  });
  assert.deepEqual(await openIde({ ...args, windows }), { win: right });
  assert.equal(args.jobs.length, 6);
});

test("StepCode without a window has specific help and a persisted 15-minute cooldown", async t => {
  const clock = startClock(t);
  const args = { ...setup(t, "stepcode"), now: clock.now };
  const result = openIde(args);
  const concurrent = await openIde(args);
  assert.deepEqual(await result, { reason: "window_closed", detail: "StepCode runs, but it shows no window. Click its icon beside the clock." });
  assert.equal(concurrent.reason, "window_closed");
  assert.equal(concurrent.pending, true);
  assert.equal(clock.elapsed(), 40000);
  assert.equal(args.jobs[0].job.target, null);
  const retry = await openIde(args);
  assert.equal(retry.pending, true);
  assert.match(retry.detail, /^It was started at \d\d:\d\d and shows no window yet\.$/);
  assert.equal(args.jobs.filter(x => x.job.mode === "open").length, 1);
  clock.advance(860000);
  const later = openIde({ ...args, ask: async job => { assert.equal(job.mode, "open"); throw new Error(); } });
  assert.deepEqual(await later, { reason: "window_closed", detail: "StepCode could not be started. Open it manually." });
});

test("another process holding the launch lock means pending, without a second launch", async t => {
  const args = setup(t, "codex");
  const dir = join(args.ctx.repoRoot, ".delegator", "supervision", "skywake", "opened");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "codex.json.lock"), JSON.stringify({ at: Date.now() }));
  assert.deepEqual(await openIde(args), {
    reason: "window_closed", pending: true, detail: "Another start is in progress. Check the IDE window.",
  });
  assert.equal(args.jobs.length, 0);
});

const stopped = { reason: "stopped", detail: "Opening was stopped. Check the IDE window." };

test("unknown programs and an unwritable start record are closed without pending", async t => {
  const args = setup(t, "codex");
  const unknown = await openIde({ ...args, target: { id: "missing" } });
  assert.equal(unknown.reason, "window_closed");
  assert.equal("pending" in unknown, false);
  writeFileSync(args.ctx.repoRoot, "not a directory");
  assert.deepEqual(await openIde(args), {
    reason: "window_closed", detail: "The start time could not be saved. Open the IDE manually.",
  });
  assert.equal(args.jobs.length, 0);
});

test("abort interrupts a window query that never answers", async t => {
  const clock = startClock(t);
  const controller = new AbortController();
  const modes = [];
  const result = await openIde({ ...setup(t, "codex"), now: clock.now, signal: controller.signal, ask(job) {
    modes.push(job.mode);
    if (job.mode === "open") return { ok: true, started: true };
    controller.abort();
    return new Promise(() => {});
  } });
  assert.deepEqual(modes, ["open", "windows"]);
  assert.deepEqual(result, stopped);
});

test("abort stops even an unresponsive adapter", async t => {
  const args = setup(t, "cursor");
  const controller = new AbortController();
  const result = openIde({ ...args, signal: controller.signal, ask: () => new Promise(() => {}) });
  controller.abort();
  assert.deepEqual(await result, stopped);
});

test("pre-abort never starts or reserves a launch", async t => {
  const args = setup(t, "codex");
  assert.deepEqual(await openIde({ ...args, signal: AbortSignal.abort() }), stopped);
  assert.equal(args.jobs.length, 0);
  assert.deepEqual(await openIde({ ...args, ask: async () => { throw new Error(); } }),
    { reason: "window_closed", detail: "Codex could not be started. Open it manually." });
});

test("only the three project-aware IDEs receive the trusted folder", async t => {
  const clock = startClock(t);
  for (const id of Object.keys(TARGETS)) {
    const args = setup(t, id);
    const target = { ...targetFor({ ide: id }), program: "untrusted.exe", titled: true };
    let opened;
    const result = await openIde({ ...args, target, now: clock.now, ask: async job => {
      opened = job;
      return { ok: false, detail: "Program not found: untrusted.exe" };
    } });
    assert.equal(opened.program, programFor(id));
    assert.equal(opened.target, ["vscode", "cursor", "antigravity"].includes(id) ? args.ctx.repoRoot : null);
    assert.equal(result.reason, "window_closed");
    assert.doesNotMatch(result.detail, /untrusted/);
  }
});

for (const [system, detail] of [
  ["Windows", "Program not found: StepCode"],
  ["Linux", "No program named stepcode is installed."],
  ["macOS", "The program StepCode was not found."],
]) {
  test(system + ": a missing program ends the attempt without polling", async t => {
    const clock = startClock(t);
    const modes = [];
    const result = await openIde({ ...setup(t, "stepcode"), now: clock.now, ask: async job => {
      modes.push(job.mode);
      return { ok: false, reason: "failed", detail };
    } });
    assert.equal(clock.elapsed(), 0);
    assert.deepEqual(modes, ["open"]);
    assert.equal(result.reason, "window_closed");
    assert.equal("pending" in result, false);
    assert.match(result.detail, /not found/);
  });
}

test("abort during the polling delay prevents any further request", async t => {
  const args = setup(t, "opencode");
  const controller = new AbortController();
  const pending = openIde({ ...args, signal: controller.signal });
  await timers.setImmediate();
  controller.abort();
  assert.deepEqual(await pending, stopped);
  assert.equal(args.jobs.length, 1);
});
