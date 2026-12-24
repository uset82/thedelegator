import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { childEnv, noSqlite as skip } from "./helpers.mjs";

const cli = fileURLToPath(new URL("../bin/delegator.mjs", import.meta.url));
const owner = { agent: "codex", author: "builder", session: "local-only-session" };
const reviewer = { agent: "deepseek", author: "checker" };
const baseManifest = {
  project: "demo", defaultBranch: "main",
  agents: {
    codex: { branch: "dev/codex", owns: ["src/**"] },
    deepseek: { branch: "dev/deepseek", owns: ["checks/**"] },
  },
};

function fixture(t, slot = owner.agent) {
  const manifest = { ...baseManifest, agents: {
    [slot]: { ...baseManifest.agents.codex, branch: "dev/" + slot },
    deepseek: baseManifest.agents.deepseek,
  } };
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, "delegator device cli "));
  t.after(() => {
    assert.equal(dirname(realpathSync(root)), parent);
    rmSync(root, { recursive: true, maxRetries: 5 });
  });
  // Nested Git invocations must never inherit the checkout running this test.
  const env = childEnv();
  for (const key of Object.keys(env)) if (/^(GIT_|DELEGATOR_|OMAI_)/i.test(key)) delete env[key];
  Object.assign(env, {
    HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty-config"),
    GIT_AUTHOR_NAME: "Demo", GIT_COMMITTER_NAME: "Demo",
    GIT_AUTHOR_EMAIL: "demo@example.invalid", GIT_COMMITTER_EMAIL: "demo@example.invalid",
    GIT_TERMINAL_PROMPT: "0",
  });
  function repo(name) {
    const cwd = join(root, name);
    mkdirSync(cwd);
    const options = { cwd, env, windowsHide: true, encoding: "utf8", timeout: 30000 };
    function git(...args) {
      return execFileSync("git", args, { ...options, stdio: "pipe" }).trim();
    }
    function device(action, fields = {}, rejection, overrides = {}) {
      const flags = Object.entries(fields).map(([k,v]) => "--" + k + "=" + v);
      const result = spawnSync(process.execPath, [cli, "device", action, ...flags],
        { ...options, env: { ...env, ...overrides } });
      assert.ifError(result.error);
      const output = result.stdout + result.stderr;
      assert.ok(!output.includes(owner.session), action + " disclosed a private session");
      if (rejection) {
        assert.ok(result.status > 0, action + " unexpectedly succeeded");
        const error = JSON.parse(result.stderr.split("\n").find(line => line.startsWith("{")));
        assert.equal(error.ok, false);
        assert.match(error.error, rejection);
        return;
      }
      assert.equal(result.status, 0, action + ": " + output);
      return JSON.parse(result.stdout);
    }
    git("init", "--initial-branch=main");
    return { cwd, git, device };
  }

  const pc = repo("pc"), laptop = repo("laptop");
  writeFileSync(join(pc.cwd, "agents.manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(pc.cwd, ".gitignore"), ".delegator/\n");
  pc.git("add", "agents.manifest.json", ".gitignore");
  pc.git("commit", "-m", "common base");
  const baseSha = pc.git("rev-parse", "HEAD");
  laptop.git("fetch", "--no-tags", pc.cwd, "main");
  laptop.git("checkout", "-B", "main", "FETCH_HEAD");
  laptop.git("checkout", "-b", manifest.agents[slot].branch);
  pc.git("checkout", "-b", manifest.agents.deepseek.branch);

  const a = join(root, "pc.json"), b = join(root, "laptop.json");
  const desktop = pc.device("init", { id: "pc", out: a });
  const mobile = laptop.device("init", { id: "laptop", out: b });
  assert.equal(desktop.project, manifest.project);
  assert.equal(mobile.deviceId, "laptop");
  assert.deepEqual(JSON.parse(readFileSync(a, "utf8")), desktop);
  assert.deepEqual(Object.keys(desktop).sort(), ["deviceId","exchangeKey","fingerprint","project","signKey","v"]);
  pc.device("pair", { file: b, fingerprint: mobile.fingerprint });
  laptop.device("pair", { file: a, fingerprint: desktop.fingerprint });

  const grant = {
    taskId: "DEMO-01", assignmentId: "msg_demo", revision: 1, deviceId: "laptop",
    agent: slot, authorId: owner.author, branch: manifest.agents[slot].branch,
    baseSha, paths: ["src/**"], tests: ["git diff --check"], prerequisitesConfirmed: true,
  };
  function propose(patch = {}, rejection) {
    const file = join(root, "grant.json");
    writeFileSync(file, JSON.stringify({ ...grant, ...patch }));
    return pc.device("propose", { file }, rejection);
  }
  let round = 0;
  function sync(from, to) {
    const file = join(root, "transfer-" + ++round + ".json");
    from.device("export", { out: file });
    const envelope = readFileSync(file, "utf8");
    assert.doesNotMatch(envelope, /local-only-session|DEMO-01|msg_demo|signPrivate|exchangePrivate/);
    to.device("import", { file });
    return file;
  }
  function commit(text) {
    mkdirSync(join(laptop.cwd, "src"), { recursive: true });
    writeFileSync(join(laptop.cwd, "src", "feature.txt"), text + "\n");
    laptop.git("add", "src/feature.txt");
    laptop.git("commit", "-m", text);
    laptop.git("diff", "--check", baseSha, "HEAD");
    return laptop.git("rev-parse", "HEAD");
  }
  return { pc, laptop, root, propose, sync, commit, baseSha };
}

test("direct device writes respect a local ZCode handoff, peer votes and the private session", { skip }, t => {
  const agent = "workbuddy";
  const { pc, laptop, propose, sync, commit } = fixture(t, agent);
  const marker = join(laptop.cwd, ".delegator", "zcode.json");
  const valid = { version: 1, active: true, slot: agent, executor: "zcode", activatedAt: "2025-01-01T00:00:00Z" };
  writeFileSync(marker, JSON.stringify(valid));
  const { reservationId: id } = propose();
  sync(pc, laptop);
  laptop.device("confirm", { id });
  sync(laptop, pc);
  sync(pc, laptop);
  const actor = { ...owner, id, agent };
  const z = { ...actor, session: "zc-00000000-0000-4000-8000-000000000001" };
  const env = { OMAI_EXECUTOR: "zcode" };
  for (const action of ["start", "checkpoint", "release", "deliver", "review"])
    laptop.device(action, actor, /WorkBuddy is retired/);
  laptop.device("start", actor, /fresh ZCode session/, env);
  assert.equal(laptop.device("status").reservations[0].state, "confirmed");
  laptop.device("start", z, null, env);
  const sha = commit("finish ZCode change");
  writeFileSync(marker, "{");
  laptop.device("deliver", { ...z, result: "passed" }, /pending or invalid/, env);
  assert.equal(laptop.device("status").deliveries.length, 0);
  writeFileSync(marker, JSON.stringify(valid));
  laptop.device("deliver", { ...z, result: "passed" }, null, env);
  assert.equal(laptop.device("status").deliveries[0].sha, sha);
  assert.equal(pc.device("status").reservations[0].state, "confirmed");
});

test("device CLI pairs two Git repositories, works offline and checks independent review against fetched evidence", { skip }, t => {
  const { pc, laptop, root, propose, sync, commit, baseSha } = fixture(t);
  const card = join(root, "again.json");
  laptop.device("card", { out: card });
  pc.device("pair", { file: card, fingerprint: "0".repeat(64) }, /fingerprint/i);
  propose({ paths: ["checks/**"] }, /lane|scope|path|owner/i);
  propose({ branch: "dev/deepseek" }, /branch/i);
  const { reservationId: id } = propose();
  assert.match(id, /^[a-f0-9]{64}$/);
  pc.device("confirm", { id }, /peer|vote/i);
  const file = sync(pc, laptop);
  laptop.device("import", { file }, /replay/i);
  laptop.device("start", { id, ...owner }, /confirm|pending/i);
  laptop.device("confirm", { id });
  assert.equal(laptop.device("continue", owner).first, null);
  sync(laptop, pc);
  sync(pc, laptop);
  const next = laptop.device("continue", owner);
  assert.equal(next.first.action, "start");
  assert.equal(next.first.reservationId, id);

  // No transport is needed from confirmation through the local delivery.
  laptop.device("start", { id, ...owner });
  laptop.device("start", { id, ...owner, session: "other" }, /session/i);
  assert.equal(laptop.device("continue", owner).first.action, "resume");
  assert.equal(laptop.device("continue", { ...owner, session: "other" }).first, null);
  laptop.device("deliver", { id, ...owner, result: "passed" }, /no committed changes/i);
  mkdirSync(join(laptop.cwd, "src"), { recursive: true });
  writeFileSync(join(laptop.cwd, "src", "feature.txt"), "uncommitted\n");
  laptop.device("checkpoint", { id, ...owner }, /worktree/i);
  const sha = commit("implement feature");
  laptop.device("checkpoint", { id, ...owner });
  laptop.device("deliver", { id, ...owner, result: "passed" });
  assert.equal(pc.device("status").reservations[0].state, "confirmed");
  sync(laptop, pc);

  const review = { id, ...reviewer, sha, verdict: "accepted", verified: true };
  pc.device("review", review, /missing git evidence/i);
  pc.git("fetch", "--no-tags", laptop.cwd, "dev/codex");
  assert.equal(pc.git("rev-parse", "FETCH_HEAD"), sha);
  pc.git("diff", "--check", baseSha, sha);
  pc.device("review", { ...review, verified: false }, /verif/i);
  pc.device("review", { ...review, author: owner.author }, /independent|author/i);
  pc.device("review", review);
  sync(pc, laptop);
  const status = laptop.device("status");
  assert.equal(status.reservations[0].state, "accepted");
  assert.equal(status.deliveries.length, 1);
  assert.equal(status.reviews.length, 1);
  assert.equal(status.reviews[0].sha, sha);
  assert.equal(laptop.git("status", "--porcelain"), "");
  assert.equal(pc.git("status", "--porcelain"), "");
  assert.equal(pc.git("rev-parse", "HEAD"), baseSha);
});

test("device CLI withdrawal and explicit release require a confirmed successor with inspected checkpoint", { skip }, t => {
  const { pc, laptop, propose, sync, commit, baseSha } = fixture(t);
  const draft = propose({ assignmentId: "msg_draft" });
  sync(pc, laptop);
  laptop.device("withdraw", { id: draft.reservationId });
  sync(laptop, pc);
  assert.equal(pc.device("status").reservations[0].state, "withdrawn");

  const { reservationId: id } = propose();
  sync(pc, laptop);
  laptop.device("confirm", { id });
  sync(laptop, pc);
  sync(pc, laptop);
  laptop.device("start", { id, ...owner });
  const sha = commit("checkpoint");
  laptop.device("release", { id, ...owner }, /yield|release/i);
  laptop.device("release", { id, ...owner, yielded: true });
  sync(laptop, pc);
  pc.git("fetch", "--no-tags", laptop.cwd, "dev/codex");
  pc.git("checkout", "-b", "dev/codex", "FETCH_HEAD");
  const successor = { ...owner, author: "replacement", session: "next-session" };
  const { reservationId: next } = propose({
    assignmentId: "msg_next", revision: 2, deviceId: "pc", baseSha: sha,
    authorId: successor.author,
  });
  sync(pc, laptop);
  laptop.device("confirm", { id: next });
  sync(laptop, pc);
  pc.device("start", { id: next, ...successor, inspected: baseSha }, /inspect|verified|checkpoint/i);
  assert.equal(pc.git("show", sha + ":src/feature.txt"), "checkpoint");
  pc.device("start", { id: next, ...successor, inspected: sha });
  assert.deepEqual(pc.device("status").reservations.map(r => r.state), ["withdrawn","released","working"]);
});
