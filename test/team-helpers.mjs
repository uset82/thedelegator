/**
 * Shared by the team, chat and supervisor tests. Not a test file itself:
 * npm test runs test/*.test.mjs only.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MessageBus } from "../lib/bus.mjs";
import { Orchestrator } from "../lib/orchestrator.mjs";
import { markPhase, writePlan } from "../lib/plans.mjs";
import { createBridgeServer } from "../lib/server.mjs";
import { leadershipOf, memberNames } from "../lib/team.mjs";
import { childEnv } from "./helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const CLI = join(ROOT, "bin", "delegator.mjs");
export const HOOK = join(ROOT, "bin", "hook.mjs");

/**
 * Clean up in reverse order: what started last stops first. `t.after` runs in
 * the order given, so a folder would go before the hub that is watching it.
 */
const endings = new WeakMap();
export function atEnd(t, fn) {
  if (!t) return;
  if (!endings.has(t)) {
    const stack = [];
    endings.set(t, stack);
    t.after(async () => {
      for (const end of stack.reverse()) await end();
    });
  }
  endings.get(t).push(fn);
}

/** Stop a child and wait until it is gone, so its folder can be removed. */
export async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = once(child, "exit");
  child.kill();
  await gone;
}

export const removeDir = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

const RealDate = globalThis.Date;
let clockNow = 0;
/**
 * A clock the test moves by hand, so "15 minutes later" takes no time. It
 * never goes back, not even between tests: messages are ordered by time.
 */
export function fakeClock(t) {
  clockNow = Math.max(RealDate.now(), clockNow + 1000);
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      if (args.length) super(...args);
      else super(clockNow);
    }
    static now() {
      return clockNow;
    }
  };
  t.after(() => {
    globalThis.Date = RealDate;
  });
  return { minutes: (n) => (clockNow += Math.round(n * 60_000)), now: () => clockNow };
}

/** Names no code can have built in, so a test that passes proves nothing is preset. */
export const TEAM = {
  version: 1,
  project: "demo",
  defaultBranch: "main",
  shared: { owner: "", paths: ["package.json"] },
  agents: {
    ada: { role: "builder", branch: "main", owns: ["pages/**"], title: "Builds the pages" },
    linus: { role: "builder", branch: "main", owns: ["engine/**"], title: "Builds the engine" },
    grace: { role: "builder", branch: "main", owns: ["docs/**"], title: "Writes the docs" },
  },
};

export const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "core.autocrlf=false", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...childEnv(),
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.test",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.test",
      GIT_CONFIG_GLOBAL: join(cwd, ".none"),
      GIT_CONFIG_SYSTEM: join(cwd, ".none"),
    },
  }).trim();

/** Finished plans, so a test about something else is not asked to write them. */
export function readyPlans(project, manifest = project.manifest()) {
  const lead = leadershipOf(manifest).lead;
  if (!lead) return;
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest };
  writePlan(ctx, { sender: lead, for: "main", title: "Ready", phases: ["Done"] });
  markPhase(ctx, { agent: lead, plan: "main", phase: "p1" });
  for (const name of memberNames(manifest)) {
    writePlan(ctx, { sender: lead, for: name, title: name, phases: ["Done"], prompt: `${name} does its own files.` });
    markPhase(ctx, { agent: name, plan: name, phase: "p1" });
  }
}

/** A scratch project with a team file, and git when asked for. */
export function makeProject(t, { manifest = TEAM, files = {}, repo = false, prefix = "delegator-team-" } = {}) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const storageDir = join(root, ".delegator", "messages");
  mkdirSync(storageDir, { recursive: true });
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  if (manifest) write("agents.manifest.json", `${JSON.stringify(manifest, null, 2)}\n`);
  for (const [path, text] of Object.entries(files)) write(path, text);
  if (repo) {
    write(".gitignore", ".delegator/\n");
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "start");
  }
  atEnd(t, () => removeDir(root));
  return {
    root,
    storageDir,
    write,
    read: (path) => readFileSync(join(root, path), "utf8"),
    manifest: () => JSON.parse(readFileSync(join(root, "agents.manifest.json"), "utf8")),
    bus: () => new MessageBus({ storageDir, persist: true }),
    messages: () => new MessageBus({ storageDir, persist: true }).messages,
  };
}

/**
 * The team file and everything that was written down, to compare it before and
 * after: messages, tasks, receipts, checkpoints, questions, start permissions.
 * Who was there and what it saw is noted at every call, so only `all` has it.
 */
export function records({ root }, { all = false } = {}) {
  const out = { "agents.manifest.json": readFileSync(join(root, "agents.manifest.json"), "utf8") };
  const walk = (dir) => {
    for (const name of readdirSync(join(root, dir))) {
      const path = `${dir}/${name}`;
      if (path === ".delegator/supervision" && !all) continue;
      if (statSync(join(root, path)).isDirectory()) walk(path);
      else out[path] = readFileSync(join(root, path), "utf8");
    }
  };
  walk(".delegator");
  return out;
}

/** The hub on a free port, over a scratch project. */
export async function startHub(t, project, options = {}) {
  const bus = new MessageBus({ storageDir: project.storageDir, persist: true, watch: false });
  const orchestrator = new Orchestrator({ manifest: project.manifest(), repoRoot: project.root, bus, autoVerify: false });
  const hub = createBridgeServer({ orchestrator, port: 0, ...options });
  await hub.listen(0);
  atEnd(t, async () => {
    await hub.close();
    bus.close();
  });
  const port = hub.server.address().port;
  /** `as: "page"` sends what a browser sends from the hub's own page; `as: "program"` what curl sends. */
  const call = (method, path, body, { as = "program", headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const self = `127.0.0.1:${port}`;
      const browser = { origin: `http://${self}`, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" };
      const req = request(
        {
          host: "127.0.0.1",
          port,
          path,
          method,
          agent: false,
          headers: { host: self, "content-type": "application/json", ...(as === "page" ? browser : {}), ...headers },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () => {
            let json = null;
            try {
              json = JSON.parse(text);
            } catch {}
            resolve({ status: res.statusCode, headers: res.headers, text, json });
          });
        },
      );
      req.on("error", reject);
      const text = body === undefined ? "" : JSON.stringify(body);
      // Node sends no length for a DELETE by itself, and the server refuses that.
      if (text) req.setHeader("content-length", Buffer.byteLength(text));
      req.end(text || undefined);
    });
  return { hub, port, bus, orchestrator, call, url: `http://127.0.0.1:${port}` };
}

/** Run the real CLI. Agents and pipes have no terminal, so stdin is never one here. */
export function cli(cwd, args, { env = {}, input = "" } = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    input,
    env: { ...childEnv(), NO_COLOR: "1", ...env },
    timeout: 30_000,
  });
  const bare = (s) => String(s ?? "").replace(/\x1b\[\d+m/g, "");
  return { code: res.status, out: bare(res.stdout), err: bare(res.stderr) };
}
