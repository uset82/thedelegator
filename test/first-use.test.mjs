/**
 * The first minutes with TheDelegator, installed from npm into a project that
 * never heard of it. Each of these went wrong for a new user, and none of them
 * for us: this repository leaves .delegator/ out by itself, has one project per
 * PC, and starts the program from its own folder.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { placeToJoin } from "../lib/browser.mjs";
import { cliCommand } from "../lib/prompts.mjs";
import { childEnv, eventually } from "./helpers.mjs";
import { CLI, atEnd, cli, git, makeProject, startHub, stop } from "./team-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

/** Run a program without waiting for it here, so that several run at once. */
const start = (cwd, args) =>
  new Promise((done) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: childEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("exit", (code) => done({ code, out }));
  });

test("nothing that the team writes shows up in git", async (t) => {
  // Its messages, its questions to you and its receipts: a "git add ." took them all along.
  const commands = [
    ["status"],
    ["board"],
    ["tools"],
    ["team", "lead", "ada"],
    ["next", "--agent=ada"],
    ["inbox", "--for=ada", "--peek"],
    ["say", "--from=ada", "--to=linus", "--text=hello"],
    ["reply", "msg_1", "--agent=ada", "--text=yes"],
    ["assign", "--from=ada", "--to=linus", "--task=T1", "--text=do it"],
    ["checkpoint", "--agent=ada", "--task=T1"],
    ["transfer-lead", "--to=linus", "--by=ada"],
    ["consent", "grant", "codex", "--thread=t1"],
    ["telemetry", "report", "--agent=ada", "--tokens=10"],
    ["correct", "ada", "--text=look again"],
    ["allow", "ada", "engine/**"],
    ["pause"],
    ["resume"],
  ];
  let wrote = 0;
  const tryOne = async (args) => {
    const p = makeProject(t);
    git(p.root, "init", "-q");
    git(p.root, "add", "-A");
    git(p.root, "commit", "-qm", "start");
    const { out } = await start(p.root, args);
    const inside = readdirSync(join(p.root, ".delegator"), { recursive: true }).length > 2;
    wrote += inside;
    assert.equal(git(p.root, "status", "--porcelain", "--untracked-files=all"), "", `delegator ${args.join(" ")}\n${out}`);
  };
  const waiting = [...commands];
  await Promise.all(Array.from({ length: 4 }, async () => { for (let args; (args = waiting.shift()); ) await tryOne(args); }));
  assert.ok(wrote > 10, "most of them wrote something");
});

test("a project's own list of files for .delegator/ stays as it is", (t) => {
  const p = makeProject(t);
  p.write(".delegator/.gitignore", "messages/\n");
  cli(p.root, ["say", "--from=ada", "--to=linus", "--text=hello"]);
  assert.equal(p.read(".delegator/.gitignore"), "messages/\n");
});

/** Note that a hub runs for this project, as the hub itself does. */
const noteHub = (project, hub) => project.write(".delegator/hub.pid", JSON.stringify({ pid: process.pid, port: hub.port, url: hub.url }));

test("an IDE joins its own project, whoever is on the usual port", async (t) => {
  const mine = makeProject(t);
  const other = makeProject(t);
  const usual = await startHub(t, other);
  noteHub(other, usual);

  const place = await placeToJoin(() => mine.root, { from: usual.port, waitMs: 1 });
  assert.notEqual(new URL(place).port, String(usual.port), "that hub belongs to the other project");
  assert.equal(await placeToJoin(() => other.root, { from: usual.port, waitMs: 1 }), usual.url, "its own IDEs join it there");
  assert.notEqual(await placeToJoin(() => null, { from: usual.port, waitMs: 1 }), usual.url, "outside a project it isn't yours either");

  // Two IDEs open the room at the same time: the second one sees the team only a moment later.
  let looks = 0;
  assert.equal(await placeToJoin(() => (looks++ ? other.root : null), { from: usual.port, waitMs: 1 }), usual.url);
});

test("delegator join finds the hub of its own project by itself", async (t) => {
  const mine = makeProject(t);
  const other = makeProject(t);
  const [here, there] = [await startHub(t, mine), await startHub(t, other)];
  noteHub(mine, here);
  noteHub(other, there);

  const child = spawn(process.execPath, [CLI, "join", "--agent=mallory", "--lane=tools/**"], { cwd: mine.root, env: childEnv(), stdio: ["pipe", "pipe", "pipe"] });
  atEnd(t, () => stop(child)); // before the hub closes: it waits for open connections
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  await eventually(() => /Registered|❌/.test(out), 15_000);
  assert.ok(out.includes(here.url), out);
  assert.deepEqual(mine.manifest().agents.mallory?.owns, ["tools/**"]);
  assert.equal(other.manifest().agents.mallory, undefined);
});

test("nobody is sent to the other package that is called delegator", () => {
  assert.equal(PACKAGE.bin[PACKAGE.name], PACKAGE.bin.delegator, "npx finds the command at once, without a search through node_modules");
  assert.equal(cliCommand("/home/a/shop", "/home/a/shop/node_modules/thedelegator"), "npx thedelegator");
  assert.equal(cliCommand("C:\\shop", "C:\\npm-cache\\_npx\\ab12\\node_modules\\thedelegator"), "npx thedelegator");
  const look = (path) => {
    if (statSync(join(ROOT, path)).isDirectory()) return readdirSync(join(ROOT, path)).forEach((name) => look(`${path}/${name}`));
    if (/\.(mjs|js|html|md|yml|json)$/.test(path)) assert.doesNotMatch(readFileSync(join(ROOT, path), "utf8"), /npx (--yes )?delegator\b/, path);
  };
  ["README.md", "CONNECT.md", "docs", "bin", "lib", "templates"].forEach(look);
});

test("init shows where its example for GitHub is", (t) => {
  const { root } = makeProject(t, { manifest: null });
  const { out } = cli(root, ["init"]);
  const path = /Copy (\S+lane-check\.yml) into/.exec(out)?.[1];
  assert.ok(path && existsSync(resolve(root, path)), out);
});

test("init and local plans stay inside .delegator/ with zero footprint in the target git repo", (t) => {
  const p = makeProject(t, { manifest: null, files: { "README.md": "# App\n", ".gitignore": "node_modules/\n" } });
  git(p.root, "init", "-q");
  git(p.root, "add", "-A");
  git(p.root, "commit", "-qm", "initial app commit");

  const init = cli(p.root, ["init"]);
  assert.equal(init.code, 0, init.err);
  assert.equal(existsSync(join(p.root, "agents.manifest.json")), false, "no manifest created in target project root");
  assert.equal(existsSync(join(p.root, ".delegator", "agents.manifest.json")), true, "manifest stored inside .delegator/");

  // Add a custom IDE via CLI and run read/plan commands; target repo git status must stay empty.
  const listed = cli(p.root, ["team"]);
  assert.equal(listed.code, 0, listed.err);
  const exclude = readFileSync(join(p.root, ".git", "info", "exclude"), "utf8");
  assert.match(exclude, /\/\.delegator\//, "local .git/info/exclude hides .delegator/");
  assert.equal(p.read(".gitignore"), "node_modules/\n", "target project .gitignore is untouched");
  assert.equal(git(p.root, "status", "--porcelain", "--untracked-files=all"), "", "target git repo has zero untracked or modified files");
});

test("the version stands in one place, and has its notes", (t) => {
  const { root } = makeProject(t);
  assert.equal(cli(root, ["--version"]).out.trim(), PACKAGE.version);
  assert.match(cli(root, ["--help"]).out, /https:\/\/github\.com\/uset82\/thedelegator\/tree\/main\/docs/, "the package has no docs folder");
  const hello = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } };
  const said = cli(root, ["mcp"], { input: `${JSON.stringify(hello)}\n` }).out;
  assert.equal(JSON.parse(said.split("\n")[0]).result.serverInfo.version, PACKAGE.version);
  assert.ok(readFileSync(join(ROOT, "CHANGELOG.md"), "utf8").includes(`\n## [${PACKAGE.version}]`), "CHANGELOG.md tells what is in it");
});
