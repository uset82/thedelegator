/**
 * Connecting the IDEs: what is written, that it works in the shell of each
 * IDE, that git never sees it, and that it all comes out again.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { applyPlan, connectionDiagnostics, isConnected, isTemporaryCopy, planHooks, setGitRunner } from "../lib/hooks/install.mjs";
import { opencodePluginSource } from "../lib/hooks/opencode-plugin.mjs";
import { writeAnswer } from "../lib/hooks/dialects.mjs";
import { installSwarmFiles } from "../lib/hooks/swarms-dialect.mjs";
import { usableRea } from "../lib/ide-settings.mjs";
import { childEnv } from "./helpers.mjs";
import { CLI, atEnd, cli, git, makeProject, removeDir, stop } from "./team-helpers.mjs";

/** The settings and programs of this PC stay out of it. */
const alone = (home) => ({ USERPROFILE: home, HOME: home, LOCALAPPDATA: home, APPDATA: home });

const SIX = { ada: "claude_code", linus: "codex", grace: "antigravity", alan: "cursor", edsger: "zcode", barbara: "workbuddy" };
const team = (ides, more = {}) => ({
  version: 1, project: "demo", defaultBranch: "main",
  shared: { owner: "", paths: ["package.json"] },
  agents: Object.fromEntries(Object.entries(ides).map(([name, ide]) => [name, { role: "builder", ide, branch: "main", owns: [`${name}/**`], ...more[name] }])),
});

/** A home folder with no settings in it, so the ones on this PC don't count. */
function emptyHome(t) {
  const home = mkdtempSync(join(tmpdir(), "delegator-home-"));
  atEnd(t, () => removeDir(home));
  return home;
}

function setUp(t, ides, { files, more, repo = true, prefix } = {}) {
  const project = makeProject(t, { manifest: team(ides, more), files, repo, prefix });
  const home = emptyHome(t);
  const where = { home, env: {} };
  const ctx = { repoRoot: project.root, storageDir: project.storageDir };
  const plan = (opts = {}) => planHooks({ ...ctx, manifest: project.manifest(), where, ...opts });
  const go = (opts = {}) => applyPlan({ ...ctx, plan: plan(opts) });
  return {
    ...project, home, where, ctx, plan, go,
    json: (path) => JSON.parse(project.read(path)),
    has: (path) => existsSync(join(project.root, path)),
    states: (p) => Object.fromEntries(p.files.map((f) => [f.path, f.state])),
    status: () => git(project.root, "status", "--porcelain", "--untracked-files=all"),
    exclude: () => readFileSync(join(project.root, ".git", "info", "exclude"), "utf8"),
  };
}

/** Every hook in a file, whatever the shape around it. */
function hooksIn(value, out = []) {
  if (Array.isArray(value)) value.forEach((v) => hooksIn(v, out));
  else if (value && typeof value === "object") {
    if (typeof value.command === "string" && /hook\.mjs/.test(JSON.stringify(value))) out.push(value);
    else Object.values(value).forEach((v) => hooksIn(v, out));
  }
  return out;
}

test("each IDE gets its hooks and tools, and git sees none of it", (t) => {
  const p = setUp(t, SIX);
  p.go();
  for (const path of [
    ".claude/settings.local.json", ".mcp.json", ".codex/hooks.json", ".codex/config.toml", ".agents/hooks.json", ".agents/mcp_config.json",
    ".cursor/hooks.json", ".cursor/mcp.json", ".zcode/config.json", ".codebuddy/settings.local.json",
    ".workbuddy/settings.local.json",
  ]) assert.ok(p.has(path), path);
  assert.equal(p.status(), "", "git status stays empty");
  for (const name of Object.keys(SIX)) assert.ok(isConnected({ repoRoot: p.root, manifest: p.manifest(), name }), name);

  const root = p.root.replaceAll("\\", "/");
  assert.deepEqual(p.json(".mcp.json").mcpServers.thedelegator, { command: "node", args: [CLI.replaceAll("\\", "/"), "mcp", `--root=${root}`] });
  assert.deepEqual(p.json(".zcode/config.json").mcp.servers.thedelegator.args.slice(1), ["mcp", `--root=${root}`]);
  assert.match(p.read(".codex/config.toml"), /\[mcp_servers\.thedelegator\]\ncommand = "node"\nargs = \[".*delegator\.mjs", "mcp", "--root=.*"\]/);
  assert.match(p.read(".agents/rules/delegator-plans.md"), /^---\ntrigger: always_on\n/);
  assert.match(p.read(".agents/rules/second-leader.md"), /^---\ntrigger: always_on\n/);
  assert.match(p.read(".agents/rules/second-leader.md"), /Second Leader[\s\S]*parallel `track` in `delegator_plan`/);
  assert.match(p.read(".cursor/rules/builder-phases.mdc"), /alwaysApply: true/);
  assert.match(p.read(".claude/rules/delegator-closeout.md"), /origin\/develop/);
  assert.match(p.read(".codebuddy/rules/delegator-plans.md"), /alwaysApply: true/);
  assert.match(p.read("AGENTS.md"), /detailed handoff prompt/);
  assert.match(p.read("AGENTS.md"), /Do not wait to be told/);
  assert.equal(p.status(), "", "rule files stay out of git too");
});

test("a tracked AGENTS.md is left unchanged, and the rule text is printed", (t) => {
  const tracked = "# Project rules\n\nKeep the public API stable.\n";
  const p = setUp(t, { linus: "codex" }, { files: { "AGENTS.md": tracked } });
  const env = alone(p.home);
  const run = cli(p.root, ["install-hooks"], { env });
  assert.equal(run.code, 0, run.err);
  assert.equal(p.read("AGENTS.md"), tracked);
  assert.match(run.out, /AGENTS\.md: git tracks this file/);
  assert.match(run.out, /detailed handoff prompt/);
  assert.match(run.out, /Do not wait to be told/);
  assert.equal(p.status(), "");
});

test("deepseek and opencode get their own local instruction files", (t) => {
  const p = setUp(t, { dennis: "dsh", op: "opencode" });
  p.go();
  assert.match(p.read("AGENTS.local.md"), /delegator_phase/);
  assert.match(p.read("AGENTS.md"), /main plan/);
  assert.equal(p.status(), "");
  p.go({ remove: true });
  assert.ok(!p.has("AGENTS.local.md") && !p.has("AGENTS.md"));
});

test("the lines work as each IDE starts them: in its shell, with its input", (t) => {
  // A space in the path is what breaks a line that isn't quoted.
  const p = setUp(t, SIX, { prefix: "delegator team (it's mine) ", files: { "ada/a.txt": "a\n", "linus/b.txt": "b\n" } });
  p.go();
  const edit = {
    linus: { file: ".codex/hooks.json", input: { session_id: "s", cwd: p.root, model: "gpt", hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(p.root, "ada", "a.txt") } } },
    alan: { file: ".cursor/hooks.json", input: { conversation_id: "s", workspace_roots: [p.root], cursor_version: "3", hook_event_name: "preToolUse", tool_name: "Write", tool_input: { file_path: join(p.root, "ada", "a.txt") } } },
    grace: { file: ".agents/hooks.json", input: { conversationId: "s", workspacePaths: [p.root], toolCall: { name: "write_file", args: { TargetFile: join(p.root, "ada", "a.txt") } } } },
    barbara: { file: ".codebuddy/settings.local.json", input: { session_id: "s", cwd: p.root, hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(p.root, "ada", "a.txt") } } },
    ada: { file: ".claude/settings.local.json", input: { session_id: "s", cwd: p.root, hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(p.root, "linus", "b.txt") } } },
    edsger: { file: ".zcode/config.json", input: { session_id: "s", cwd: p.root, hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(p.root, "ada", "a.txt") } } },
  };
  // Explaining mistakes is enough here; blocking has its own tests.
  p.write("agents.manifest.json", JSON.stringify({ ...p.manifest(), supervision: { mode: "block" } }));
  const shells = process.platform === "win32" ? [["cmd.exe", "/d", "/s", "/c"], ["powershell.exe", "-NoProfile", "-Command"]] : [["/bin/sh", "-c"]];
  for (const [name, { file, input }] of Object.entries(edit)) {
    const before = hooksIn(p.json(file)).find((h) => /--event=before/.test(JSON.stringify(h)));
    const runs = before.args ? [[before.command, before.args, {}]] : shells.map(([shell, ...how]) => [shell, [...how, shell === "cmd.exe" ? `"${before.command}"` : before.command], { windowsVerbatimArguments: shell === "cmd.exe" }]);
    for (const [command, args, opts] of runs) {
      const said = spawnSync(command, args, { cwd: p.root, input: JSON.stringify(input), encoding: "utf8", env: { ...childEnv(), ...alone(p.home) }, windowsHide: true, ...opts });
      assert.match(`${said.stdout}${said.stderr}`, /deny|block/i, `${name} through ${command}: ${said.stdout} ${said.stderr}`);
    }
  }
});

test("what was in the settings stays, written the way it was", (t) => {
  const claude = { permissions: { allow: ["Bash(npm test)"] }, hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./mine.sh" }] }], Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } };
  const text = JSON.stringify(claude, null, "\t").replaceAll("\n", "\r\n");
  const p = setUp(t, { ada: "claude_code", linus: "codex" });
  p.write(".claude/settings.local.json", text);
  p.write(".codex/config.toml", 'model = "x"\n\n[mcp_servers.other]\ncommand = "o"\n');
  p.go();
  const now = p.read(".claude/settings.local.json");
  assert.match(now, /\r\n\t"hooks"/, "tabs and line ends stay");
  assert.doesNotMatch(now, /[^\r]\n/);
  const data = JSON.parse(now);
  assert.deepEqual(data.permissions, claude.permissions);
  assert.equal(data.hooks.PreToolUse[0].hooks[0].command, "./mine.sh");
  assert.equal(data.hooks.Stop[0].hooks[0].command, "say done");
  assert.match(p.read(".codex/config.toml"), /^model = "x"\n\n\[mcp_servers\.other\]\ncommand = "o"\n\n# >>> thedelegator/);

  // The backup is the file as it was.
  const backups = join(p.root, ".delegator", "backups");
  const [when] = readdirSync(backups);
  const [name] = readdirSync(join(backups, when));
  assert.equal(readFileSync(join(backups, when, name, ".claude", "settings.local.json"), "utf8"), text);

  p.go({ remove: true });
  assert.equal(p.read(".claude/settings.local.json"), text, "byte for byte");
  assert.equal(p.read(".codex/config.toml"), 'model = "x"\n\n[mcp_servers.other]\ncommand = "o"\n');
});

test("installing twice changes nothing the second time", (t) => {
  const p = setUp(t, SIX);
  p.go();
  const states = p.states(p.plan());
  assert.deepEqual([...new Set(Object.values(states))], ["same"], JSON.stringify(states));
  const exclude = p.exclude();
  p.go();
  assert.equal(p.exclude(), exclude);
});

test("a moved TheDelegator replaces its old lines instead of adding more", (t) => {
  const p = setUp(t, { linus: "codex", ada: "claude_code" });
  p.go({ pkg: join(p.home, "old") });
  p.go();
  const text = p.read(".codex/hooks.json") + p.read(".claude/settings.local.json") + p.read(".mcp.json") + p.read(".codex/config.toml");
  assert.doesNotMatch(text, /old\/bin/);
  assert.equal(hooksIn(p.json(".codex/hooks.json")).filter((h) => /--event=start/.test(h.command)).length, 1);
  p.go({ remove: true });
  assert.ok(!p.has(".codex") && !p.has(".claude") && !p.has(".mcp.json"), "and all of it still comes out");
});

test("taking them out leaves the project as it was, git's list too", (t) => {
  const p = setUp(t, SIX);
  const exclude = p.exclude();
  p.go();
  assert.notEqual(p.exclude(), exclude);
  p.go({ remove: true });
  assert.equal(p.exclude(), exclude);
  assert.deepEqual(readdirSync(p.root).sort(), [".delegator", ".git", ".gitignore", "agents.manifest.json"]);
  for (const name of Object.keys(SIX)) assert.ok(!isConnected({ repoRoot: p.root, manifest: p.manifest(), name }), name);
});

test("after you changed the file, only TheDelegator's entries come out", (t) => {
  const p = setUp(t, { ada: "claude_code", alan: "cursor" });
  p.go();
  const mine = p.json(".claude/settings.local.json");
  mine.permissions = { deny: ["WebFetch"] };
  mine.hooks.PreToolUse[0].hooks.push({ type: "command", command: "./also.sh" });
  p.write(".claude/settings.local.json", JSON.stringify(mine, null, 2));
  p.write(".cursor/mcp.json", JSON.stringify({ mcpServers: { ...p.json(".cursor/mcp.json").mcpServers, other: { command: "o" } } }));
  p.go({ remove: true });
  assert.deepEqual(p.json(".claude/settings.local.json"), {
    permissions: { deny: ["WebFetch"] },
    hooks: { PreToolUse: [{ matcher: "Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell", hooks: [{ type: "command", command: "./also.sh" }] }] },
  });
  assert.deepEqual(p.json(".cursor/mcp.json"), { mcpServers: { other: { command: "o" } } });
  assert.ok(!p.has(".cursor/hooks.json"));
});

test("a file that git tracks isn't touched, and the lines to add are printed", (t) => {
  const p = setUp(t, { alan: "cursor", ada: "claude_code" }, { files: { ".cursor/hooks.json": '{ "version": 1, "hooks": {} }\n' } });
  const run = cli(p.root, ["install-hooks"], { env: alone(p.home) });
  assert.equal(run.code, 0, run.err);
  assert.equal(p.read(".cursor/hooks.json"), '{ "version": 1, "hooks": {} }\n');
  assert.match(run.out, /\.cursor\/hooks\.json: git tracks this file/);
  assert.match(run.out, /add this yourself:[\s\S]*"beforeSubmitPrompt"/);
  assert.equal(p.status(), "");
  assert.ok(p.has(".cursor/mcp.json"), "the file next to it is local, so it is written");
});

test("settings that can't be read, or are switched off, stay as they are", (t) => {
  const p = setUp(t, { linus: "codex", edsger: "zcode" });
  p.write(".codex/hooks.json", "{ // mine\n}");
  p.write(".zcode/config.json", '{"hooks":{"enabled":false,"events":{}}}');
  const done = p.go();
  assert.equal(p.read(".codex/hooks.json"), "{ // mine\n}");
  assert.equal(p.read(".zcode/config.json"), '{"hooks":{"enabled":false,"events":{}}}');
  const zcode = done.files.find((f) => f.path === ".zcode/config.json");
  assert.equal(zcode.state, "unreadable");
  assert.match(zcode.why, /switched off/);
  assert.match(zcode.snippet, /"PreToolUse"/);
});

test("an IDE that works in its own git folder gets its settings there", (t) => {
  const p = setUp(t, { linus: "codex", ada: "claude_code", grace: "antigravity" }, { more: { linus: { worktree: "linus-tree", branch: "linus" }, grace: { worktree: "not-there", branch: "grace" } } });
  const manifest = p.manifest();
  manifest.worktreeRoot = "trees";
  p.write("agents.manifest.json", JSON.stringify(manifest));
  p.write(".git/info/exclude", "trees/\n");
  git(p.root, "worktree", "add", "-q", join(p.root, "trees", "linus-tree"), "-b", "linus");
  const done = p.go();
  assert.ok(existsSync(join(p.root, "trees", "linus-tree", ".codex", "hooks.json")));
  assert.ok(!p.has(".codex/hooks.json"));
  assert.equal(git(join(p.root, "trees", "linus-tree"), "status", "--porcelain", "--untracked-files=all"), "");
  assert.equal(done.jobs.find((j) => j.ide === "antigravity").missing, true);
  assert.match(p.exclude(), /^trees\/\n/);
  p.go({ remove: true });
  assert.ok(!existsSync(join(p.root, "trees", "linus-tree", ".codex")));
  assert.equal(p.exclude(), "trees/\n");
});

test("tools an IDE already has for the whole PC aren't added again", (t) => {
  const p = setUp(t, { ada: "claude_code", alan: "cursor", linus: "codex" });
  const global = { mcpServers: { thedelegator: { command: "node", args: ["x/delegator.mjs", "mcp"] } } };
  writeFileSync(join(p.home, ".claude.json"), JSON.stringify(global));
  mkdirSync(join(p.home, ".cursor"));
  writeFileSync(join(p.home, ".cursor", "mcp.json"), JSON.stringify(global));
  mkdirSync(join(p.home, ".codex"));
  writeFileSync(join(p.home, ".codex", "config.toml"), `[mcp_servers.thedelegator]\ncommand = "node"\nargs = ["x/delegator.mjs", "mcp", "--root=${p.root.replaceAll("\\", "/")}"]\n`);
  p.go();
  assert.ok(!p.has(".mcp.json"), "Claude Code tells its servers which project is open");
  assert.ok(p.has(".cursor/mcp.json"), "Cursor doesn't, so this project's address is added");
  assert.ok(!p.has(".codex/config.toml"), "Codex has this very project already");
});

test("two IDEs that share a file: it stays until both are out", (t) => {
  const p = setUp(t, { ada: "claude_code", barbara: "workbuddy" });
  p.go();
  p.go({ remove: true, ide: "workbuddy" });
  assert.ok(p.has(".mcp.json") && !p.has(".codebuddy"));
  p.go({ remove: true, ide: "claude_code" });
  assert.ok(!p.has(".mcp.json"));
});

test("--dry-run shows it all and changes nothing", (t) => {
  const p = setUp(t, SIX);
  const exclude = p.exclude();
  const run = cli(p.root, ["install-hooks", "--dry-run"], { env: alone(p.home) });
  assert.match(run.out, /\.codex\/hooks\.json\s+would be written/);
  assert.match(run.out, /Nothing was changed\.\s*$/);
  assert.equal(p.exclude(), exclude);
  assert.deepEqual(readdirSync(p.root).sort(), [".delegator", ".git", ".gitignore", "agents.manifest.json"]);
});

test("the command says what is left for you, for one IDE or for all", (t) => {
  const p = setUp(t, { linus: "codex", ada: "claude_code", kay: null, dennis: "dsh" });
  const env = alone(p.home);
  const one = cli(p.root, ["install-hooks", "--ide=codex"], { env });
  assert.equal(one.code, 0, one.err);
  assert.match(one.out, /You, once: .*trust the new hooks/);
  assert.match(one.out, /Control is off/);
  assert.ok(p.has(".codex/hooks.json") && !p.has(".claude"));

  const all = cli(p.root, ["install-hooks"], { env });
  assert.match(all.out, /Kay: which IDE is that\?/);
  assert.match(all.out, /dsh-hooks-claude-code'\s+config:\s+configPath: '.*\.delegator\/hooks-dsh\.json'/);
  assert.ok(!hooksIn(p.json(".delegator/hooks-dsh.json")).some((h) => h.command.includes("--root=")), "it runs in every project, so it looks where it is");
  assert.match(cli(p.root, ["install-hooks", "--ide=emacs"], { env }).err, /Unknown IDE "emacs"/);
});

test("the team list says who isn't connected yet", (t) => {
  const p = setUp(t, { linus: "codex", ada: "claude_code" });
  p.go({ ide: "codex" });
  const { out } = cli(p.root, ["team"], { env: alone(p.home) });
  assert.match(out, /Not connected yet: Claude Code \(ada\)\./);
});

test("an agent's shell can't take the hooks out", (t) => {
  const p = setUp(t, { linus: "codex" });
  p.go();
  const env = alone(p.home);
  const asAgent = cli(p.root, ["install-hooks", "--remove"], { env: { ...env, CODEX_THREAD_ID: "t" } });
  assert.equal(asAgent.code, 2);
  assert.match(asAgent.err, /Only the user/);
  assert.ok(p.has(".codex/hooks.json"));
  assert.equal(cli(p.root, ["install-hooks", "--remove"], { env }).code, 0);
  assert.ok(!p.has(".codex"));
});

test("a copy that npx throws away later isn't connected", () => {
  assert.ok(isTemporaryCopy("C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\ab12\\node_modules\\thedelegator"));
  assert.ok(!isTemporaryCopy("/home/a/project/node_modules/thedelegator"));
});

test("without git the files are written just the same", (t) => {
  const p = setUp(t, { linus: "codex" }, { repo: false });
  p.go();
  assert.ok(p.has(".codex/hooks.json"));
  p.go({ remove: true });
  assert.ok(!p.has(".codex"));
});

test("opencode reads opencode.json: install, repeat, remove and unrelated keys stay", (t) => {
  const original = `${JSON.stringify(
    {
      $schema: "https://opencode.ai/config.json",
      theme: "dark",
      mcp: { pencil: { type: "local", command: ["pencil", "--agent", "openCodeCLI"], enabled: true } },
    },
    null,
    "\t",
  ).replaceAll("\n", "\r\n")}\r\n`;
  const p = setUp(t, { op: "opencode" });
  p.write("opencode.json", original);
  const before = p.status();
  const env = alone(p.home);

  const run = cli(p.root, ["install-hooks", "--ide=opencode"], { env });
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /OpenCode/);
  assert.match(run.out, /wake: plugin/);
  assert.ok(p.has(".opencode/plugins/thedelegator.mjs"));
  assert.match(p.read(".opencode/plugins/thedelegator.mjs"), /hook\.mjs/);
  assert.match(p.read(".opencode/plugins/thedelegator.mjs"), /--ide=opencode/);
  assert.match(p.read(".opencode/plugins/thedelegator.mjs"), /session\.idle/);
  assert.match(p.read(".opencode/plugins/thedelegator.mjs"), /promptAsync/);
  assert.match(p.read(".opencode/plugins/thedelegator.mjs"), /DELEGATOR_LISTEN/);
  assert.match(p.exclude(), /\/\.opencode\/plugins\/thedelegator\.mjs/);
  const merged = p.json("opencode.json");
  assert.equal(merged.$schema, "https://opencode.ai/config.json");
  assert.equal(merged.theme, "dark");
  assert.deepEqual(merged.mcp.pencil, { type: "local", command: ["pencil", "--agent", "openCodeCLI"], enabled: true });
  assert.equal(merged.mcp.thedelegator.type, "local");
  assert.equal(merged.mcp.thedelegator.enabled, true);
  assert.equal(merged.mcp.thedelegator.command[0], "node");
  assert.ok(merged.mcp.thedelegator.command.includes("mcp"));
  assert.ok(merged.mcp.thedelegator.command.some((a) => a.startsWith("--root=")));
  assert.match(p.read("opencode.json"), /\r\n\t"theme"/, "tabs and CRLF stay");
  assert.doesNotMatch(p.read("opencode.json"), /[^\r]\n/);
  assert.match(p.exclude(), /^\/opencode\.json$/m);
  assert.equal(p.status(), "", "local OpenCode config stays out of git");

  for (const f of p.plan().files) assert.equal(f.state, "same", `${f.path}: ${f.state}`);
  const again = cli(p.root, ["install-hooks", "--ide=opencode"], { env });
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /opencode\.json\s+already right/);
  assert.match(again.out, /thedelegator\.mjs\s+already right/);

  const removed = cli(p.root, ["install-hooks", "--remove", "--ide=opencode"], { env });
  assert.equal(removed.code, 0, removed.err);
  assert.equal(p.read("opencode.json"), original, "byte for byte, including unrelated keys");
  assert.ok(!p.has(".opencode/plugins/thedelegator.mjs"));
  assert.equal(p.status(), before);
});

test("workbuddy end hook blocks so the session continues, and mirrors settings", (t) => {
  const blocked = JSON.parse(writeAnswer("workbuddy", "end", { again: "answer first" }).stdout);
  assert.deepEqual(blocked, { decision: "block", reason: "answer first" });
  assert.equal(blocked.continue, undefined);

  const p = setUp(t, { barbara: "workbuddy" });
  mkdirSync(join(p.root, ".workbuddy-ai"), { recursive: true });
  p.go();
  for (const path of [".codebuddy/settings.local.json", ".workbuddy/settings.local.json", ".workbuddy-ai/settings.local.json"]) {
    assert.ok(p.has(path), path);
    assert.ok(hooksIn(p.json(path)).some((h) => String(h.command).includes("--ide=workbuddy")), path);
  }
  assert.equal(p.status(), "");
  p.go({ remove: true, ide: "workbuddy" });
  assert.ok(!p.has(".codebuddy/settings.local.json"));
  assert.ok(!p.has(".workbuddy/settings.local.json"));
  assert.ok(!p.has(".workbuddy-ai/settings.local.json"));
});

test("the OpenCode plugin source stays zero-dependency and names the wake path", () => {
  const source = opencodePluginSource({ pkg: "C:/pkg", root: "C:/project" });
  assert.match(source, /from "node:child_process"/);
  assert.match(source, /from "node:fs"/);
  assert.doesNotMatch(source, /@opencode\/plugin/);
  assert.match(source, /session\.created/);
  assert.match(source, /session\.idle/);
  assert.match(source, /session\.deleted/);
  assert.match(source, /tool\.execute\.before/);
  assert.match(source, /promptAsync/);
  assert.match(source, /client\.session\.prompt/);
  assert.match(source, /fs\.watch|watch\(MESSAGES/);
});

test("workbuddy on a git-tracked .mcp.json prints tracked-missing and writes a local fallback", (t) => {
  const tracked = `${JSON.stringify({ mcpServers: { other: { command: "other" } } }, null, 2)}\n`;
  const p = setUp(t, { barbara: "workbuddy" }, { files: { ".mcp.json": tracked } });
  const env = alone(p.home);
  const run = cli(p.root, ["install-hooks"], { env });
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /tracked-missing/);
  assert.match(run.out, /\.codebuddy\/mcp\.json/);
  assert.match(run.out, /\.delegator\/mcp-snippet\.json/);
  assert.match(run.out, /install-hooks --ide=workbuddy/);
  assert.equal(p.read(".mcp.json"), tracked, "the tracked file is never edited");
  assert.equal(p.json(".codebuddy/mcp.json").mcpServers.thedelegator.command, "node");
  assert.equal(p.json(".delegator/mcp-snippet.json").mcpServers.thedelegator.command, "node");
  assert.equal(p.status(), "");

  const diag = connectionDiagnostics(p.manifest(), { repoRoot: p.root, where: p.where });
  assert.equal(diag.barbara.toolsState, "tracked-missing");
  assert.equal(diag.barbara.installed.trackedBlocker, ".mcp.json");
  assert.equal(diag.barbara.installed.toolsOnDisk, true);
  assert.match(diag.barbara.remediation, /\.codebuddy\/mcp\.json[\s\S]*install-hooks --ide=workbuddy/);

  const removed = cli(p.root, ["install-hooks", "--remove"], { env });
  assert.equal(removed.code, 0, removed.err);
  assert.equal(p.read(".mcp.json"), tracked);
  assert.ok(!p.has(".codebuddy/mcp.json"));
  assert.ok(!p.has(".delegator/mcp-snippet.json"));
  assert.equal(p.status(), "");
});

test("zcode with config on disk but no hook session is configured, not active yet", (t) => {
  const p = setUp(t, { edsger: "zcode" });
  const env = alone(p.home);
  const run = cli(p.root, ["install-hooks", "--ide=zcode"], { env });
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /configured, not active yet/);
  assert.match(run.out, /wake: turn-end/);
  assert.equal(isConnected({ repoRoot: p.root, manifest: p.manifest(), name: "edsger" }), true);
  const diag = connectionDiagnostics(p.manifest(), { repoRoot: p.root, where: p.where });
  assert.equal(diag.edsger.installed.hooksOnDisk, true);
  assert.equal(diag.edsger.runtime.activeHookSession, false);
  assert.equal(diag.edsger.status, "configured, not active yet");
});

test("deepseek is labeled poll-only with its explicit fallback", (t) => {
  const p = setUp(t, { dennis: "dsh" });
  const env = alone(p.home);
  const run = cli(p.root, ["install-hooks", "--ide=dsh"], { env });
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /wake: poll-only/);
  assert.match(run.out, /next --agent=dennis/);
  assert.match(run.out, /delegator_wait/);
  const diag = connectionDiagnostics(p.manifest(), { repoRoot: p.root, where: p.where });
  assert.equal(diag.dennis.wake.mode, "poll-only");
  assert.equal(diag.dennis.wake.canAutoWake, false);
  assert.match(diag.dennis.wake.fallbackCommand, /delegator next --agent=dennis/);
  assert.match(diag.dennis.wake.fallbackCommand, /delegator_wait/);
});

/** A bundled REA in the test home: its own Node plus the script its installer writes. */
function bundleRea(p) {
  const base = join(p.home, ".local", "lib");
  const script = join(base, "node_modules", "rea-agents", "scripts", "rea.mjs");
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, "process.exit(0);\n");
  writeFileSync(join(dirname(dirname(script)), "package.json"), JSON.stringify({ name: "rea-agents", version: "7.2.0" }));
  const bundled = join(base, "node-v24.24.0-test");
  mkdirSync(join(bundled, "bin"), { recursive: true });
  writeFileSync(join(bundled, "node.exe"), "");
  writeFileSync(join(bundled, "bin", "node"), "");
  const command = process.platform === "win32" ? join(bundled, "node.exe") : join(bundled, "bin", "node");
  return { command, args: [script, "mcp"] };
}

test("findRea auto-wires REA alongside thedelegator in every IDE config, and --remove takes it back out", (t) => {
  const ides = { ...SIX, op: "opencode" };
  const p = setUp(t, ides);
  const rea = bundleRea(p);
  const exclude = p.exclude();
  p.go();

  for (const file of [".mcp.json", ".codex/config.toml", ".agents/mcp_config.json", ".cursor/mcp.json", "opencode.json", ".zcode/config.json"]) assert.ok(p.has(file), file);
  assert.deepEqual(p.json(".mcp.json").mcpServers.rea, rea);
  assert.equal(p.json(".mcp.json").mcpServers.thedelegator.command, "node");
  assert.deepEqual(p.json(".agents/mcp_config.json").mcpServers.rea, rea);
  assert.deepEqual(p.json(".cursor/mcp.json").mcpServers.rea, rea);
  assert.deepEqual(p.json(".zcode/config.json").mcp.servers.rea, rea);
  assert.deepEqual(p.json("opencode.json").mcp.rea, { type: "local", command: [rea.command, ...rea.args], enabled: true });
  assert.equal(p.json("opencode.json").mcp.thedelegator.type, "local");
  assert.match(p.read(".codex/config.toml"), /\[mcp_servers\.rea\]\ncommand = .*\nargs = \[.*rea\.mjs", "mcp"\]/);
  assert.match(p.read(".agents/rules/autonomous-continue.md"), /^---\ntrigger: always_on\n/);
  assert.match(p.read(".agents/rules/autonomous-continue.md"), /delegator_next[\s\S]*Master Plan[\s\S]*assigned folder/);
  assert.equal(p.status(), "", "git sees none of the wired configs");

  const record = p.json(".delegator/hooks.json").files;
  assert.ok(Object.values(record).some((r) => r.path === ".mcp.json" && r.rea), "hooks.json tracks the rea it installed");
  const diag = connectionDiagnostics(p.manifest(), { repoRoot: p.root, where: p.where, storageDir: p.storageDir });
  for (const name of Object.keys(ides)) {
    assert.equal(diag[name].installed.reaOnDisk, true, name);
    assert.equal(diag[name].reaMode, "direct+gateway", name);
  }

  p.go({ remove: true });
  for (const file of [".mcp.json", ".codex/config.toml", ".agents/mcp_config.json", ".cursor/mcp.json", "opencode.json", ".zcode/config.json"]) assert.ok(!p.has(file), `${file} is gone`);
  assert.equal(p.status(), "");
  assert.equal(p.exclude(), exclude);
});

test("a user's own rea server is never overwritten and stays after --remove", (t) => {
  const p = setUp(t, { ada: "claude_code", alan: "cursor" });
  const rea = bundleRea(p);
  const custom = { command: "C:\\Tools\\missing-rea.exe", args: ["--custom", "mcp"] };
  const claudeBefore = `${JSON.stringify({ mcpServers: { rea: custom, other: { command: "o" } }, permissions: { allow: ["Bash(npm test)"] } }, null, 2)}\n`;
  p.write(".mcp.json", claudeBefore);
  const before = p.status();
  p.go();
  assert.deepEqual(p.json(".mcp.json").mcpServers.rea, custom, "the user's rea stays as it was");
  assert.equal(p.json(".mcp.json").mcpServers.thedelegator.command, "node");
  assert.deepEqual(p.json(".mcp.json").permissions, { allow: ["Bash(npm test)"] });
  assert.deepEqual(p.json(".cursor/mcp.json").mcpServers.rea, rea, "Cursor gets the REA found on this PC");
  assert.equal(p.status(), "", "the wired configs stay out of git");
  p.go({ remove: true });
  assert.equal(p.read(".mcp.json"), claudeBefore, "byte for byte");
  assert.ok(!p.has(".cursor/mcp.json"));
  assert.equal(p.status(), before, "git sees the user's file as it did before");

  const op = setUp(t, { op: "opencode" });
  const openBefore = `${JSON.stringify(
    {
      $schema: "https://opencode.ai/config.json",
      theme: "dark",
      mcp: { rea: { type: "local", command: ["my-rea", "mcp"], enabled: true }, pencil: { type: "local", command: ["pencil"], enabled: true } },
    },
    null,
    "\t",
  )}\n`;
  op.write("opencode.json", openBefore);
  const opBefore = op.status();
  op.go();
  assert.deepEqual(op.json("opencode.json").mcp.rea, { type: "local", command: ["my-rea", "mcp"], enabled: true });
  assert.equal(op.json("opencode.json").mcp.thedelegator.type, "local");
  assert.equal(op.json("opencode.json").$schema, "https://opencode.ai/config.json");
  assert.equal(op.status(), "");
  op.go({ remove: true });
  assert.equal(op.read("opencode.json"), openBefore, "unrelated keys and the user's rea come back byte for byte");
  assert.equal(op.status(), opBefore);
});

test("after install, --remove takes out only the rea entry TheDelegator itself installed", (t) => {
  const p = setUp(t, { alan: "cursor" });
  bundleRea(p);
  p.go();
  const installed = p.json(".cursor/mcp.json");
  assert.ok(installed.mcpServers.rea);
  // The user swaps our rea for their own and adds another server.
  p.write(
    ".cursor/mcp.json",
    JSON.stringify({ mcpServers: { thedelegator: installed.mcpServers.thedelegator, rea: { command: "C:\\my\\rea.exe", args: ["x"] }, other: { command: "o" } } }, null, 2),
  );
  p.go({ remove: true });
  const after = p.json(".cursor/mcp.json");
  assert.equal(after.mcpServers.thedelegator, undefined);
  assert.deepEqual(after.mcpServers.rea, { command: "C:\\my\\rea.exe", args: ["x"] }, "their rea stays");
  assert.deepEqual(after.mcpServers.other, { command: "o" });
  assert.equal(p.status(), "?? .cursor/mcp.json", "the user's remaining file is theirs to track or ignore");
});

test("rea: false turns auto-wiring off, a host REA still gives gateway diagnostics, and an explicit runtime is used", (t) => {
  const p = setUp(t, { ada: "claude_code", alan: "cursor" });
  bundleRea(p);
  p.go({ rea: false });
  assert.equal(p.json(".mcp.json").mcpServers.rea, undefined);
  assert.equal(p.json(".mcp.json").mcpServers.thedelegator.command, "node");
  assert.equal(p.json(".cursor/mcp.json").mcpServers.rea, undefined);
  const diag = connectionDiagnostics(p.manifest(), { repoRoot: p.root, where: p.where, storageDir: p.storageDir });
  assert.equal(diag.ada.reaMode, "gateway");
  assert.equal(diag.alan.reaMode, "gateway");
  assert.equal(diag.ada.installed.reaOnDisk, false);
  p.go({ remove: true });

  const p2 = setUp(t, { alan: "cursor" });
  p2.go({ rea: { command: "node", args: ["C:/Tools/rea.mjs"] } });
  assert.deepEqual(p2.json(".cursor/mcp.json").mcpServers.rea, { command: "node", args: ["C:/Tools/rea.mjs", "mcp"] });
  const wired = connectionDiagnostics(p2.manifest(), { repoRoot: p2.root, where: p2.where, storageDir: p2.storageDir });
  assert.equal(wired.alan.reaMode, "direct+gateway");

  const p3 = setUp(t, { alan: "cursor" });
  p3.go({ rea: false });
  const off = connectionDiagnostics(p3.manifest(), { repoRoot: p3.root, where: p3.where, storageDir: p3.storageDir });
  assert.equal(off.alan.reaMode, "offline", "no REA on this PC and none wired");
});

test("REA known to one IDE is wired into the others without duplicating it there", (t) => {
  const p = setUp(t, { ada: "claude_code", alan: "cursor" });
  const script = join(p.home, "rea", "node_modules", "rea-agents", "scripts", "rea.mjs");
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, "process.exit(0);\n");
  writeFileSync(join(dirname(dirname(script)), "package.json"), JSON.stringify({ name: "rea-agents", version: "7.2.0" }));
  const server = { command: process.execPath, args: [script, "mcp"] };
  writeFileSync(join(p.home, ".claude.json"), JSON.stringify({ mcpServers: { rea: server } }));
  p.go();
  assert.ok(p.has(".mcp.json"));
  assert.equal(p.json(".mcp.json").mcpServers.rea, undefined, "Claude Code already has rea for the whole PC");
  assert.equal(p.json(".mcp.json").mcpServers.thedelegator.command, "node");
  assert.deepEqual(p.json(".cursor/mcp.json").mcpServers.rea, server);
  assert.equal(p.status(), "");
});

test("a tracked .mcp.json keeps its fallback and snippet wired with REA too", (t) => {
  const tracked = `${JSON.stringify({ mcpServers: { other: { command: "other" } } }, null, 2)}\n`;
  const p = setUp(t, { barbara: "workbuddy" }, { files: { ".mcp.json": tracked } });
  const rea = bundleRea(p);
  p.go();
  assert.equal(p.read(".mcp.json"), tracked);
  assert.deepEqual(p.json(".codebuddy/mcp.json").mcpServers.rea, rea);
  assert.equal(p.json(".codebuddy/mcp.json").mcpServers.thedelegator.command, "node");
  assert.deepEqual(p.json(".delegator/mcp-snippet.json").mcpServers.rea, rea);
  assert.equal(p.status(), "");
  p.go({ remove: true });
  assert.equal(p.read(".mcp.json"), tracked);
  assert.ok(!p.has(".codebuddy/mcp.json") && !p.has(".delegator/mcp-snippet.json"));
  assert.equal(p.status(), "");
});

test("usableRea rejects another system's absolute path but keeps a bare name", () => {
  // A Windows path is not a program on Linux or Mac.
  assert.equal(usableRea({ command: "C:\\Tools\\missing-rea.exe", args: ["mcp"] }), false);
  // A bare program name stays usable on every system.
  assert.equal(usableRea({ command: "rea", args: ["mcp"] }), true);
  // An absolute path that exists stays usable.
  assert.equal(usableRea({ command: process.execPath, args: ["mcp"] }), true);
  // Nothing without a command is usable.
  assert.equal(usableRea({ args: ["mcp"] }), false);
  assert.equal(usableRea(null), false);
});

test("reinstalling hooks keeps swarm files excluded from git", (t) => {
  const p = setUp(t, { ada: "claude_code" });
  p.go();
  const manifest = p.manifest();
  const swarmsByAgent = { ada: { agentName: "ada", assignedFolders: ["ada/**"], workers: [{ name: "implementer", owns: ["ada/**"] }] } };
  const installed = installSwarmFiles({ ...p.ctx, manifest, swarmsByAgent });
  assert.ok(installed.files.some((f) => f.path === ".claude/agents/delegator-ada-implementer.md"));
  assert.equal(p.status(), "");
  p.go();
  assert.equal(p.status(), "", "hooks replan keeps the swarm file out of git");
  assert.match(p.exclude(), /\.claude\/agents\/delegator-ada-implementer\.md/);
  p.go({ remove: true });
  assert.ok(p.has(".claude/agents/delegator-ada-implementer.md"), "hooks removal leaves the swarm file alone");
  assert.equal(p.status(), "", "and git still leaves it out");
  installSwarmFiles({ ...p.ctx, manifest, swarmsByAgent, remove: true });
  assert.ok(!p.has(".claude/agents/delegator-ada-implementer.md"));
  assert.equal(p.status(), "");
});

test("git answers are kept for 30 seconds, asked again after install, and never shared across folders", (t) => {
  const a = setUp(t, { ada: "claude_code" });
  const b = setUp(t, { ada: "claude_code" });
  const calls = [];
  setGitRunner((args, cwd) => {
    calls.push({ args: [...args], cwd });
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 5000 });
  });
  atEnd(t, () => setGitRunner(null));
  const lsFiles = (root) => calls.filter((c) => c.args[0] === "ls-files" && c.cwd === root).length;

  connectionDiagnostics(a.manifest(), { repoRoot: a.root, where: a.where });
  const first = lsFiles(a.root);
  assert.ok(first >= 1, "the first look asks git");
  connectionDiagnostics(a.manifest(), { repoRoot: a.root, where: a.where });
  assert.equal(lsFiles(a.root), first, "a second look within 30 seconds starts git once");

  a.go();
  connectionDiagnostics(a.manifest(), { repoRoot: a.root, where: a.where });
  assert.ok(lsFiles(a.root) > first, "after installing, git is asked again");

  const beforeB = lsFiles(b.root);
  connectionDiagnostics(b.manifest(), { repoRoot: b.root, where: b.where });
  assert.ok(lsFiles(b.root) > beforeB, "another folder asks git for itself");
  const keptA = lsFiles(a.root);
  connectionDiagnostics(a.manifest(), { repoRoot: a.root, where: a.where });
  assert.equal(lsFiles(a.root), keptA, "the first folder still keeps its own answer");
});

test("delegator open starts one hub for the project, then only opens the page", async (t) => {
  const p = setUp(t, { linus: "codex" });
  const env = { ...childEnv(), ...alone(p.home), BROWSER: "none" };
  const hub = spawn(process.execPath, [CLI, "open", "--no-telemetry-logs"], { cwd: p.root, env, stdio: ["ignore", "pipe", "pipe"] });
  atEnd(t, () => stop(hub));
  let said = "";
  await new Promise((done, fail) => {
    const late = setTimeout(() => fail(new Error(`no hub: ${said}`)), 15_000);
    const see = (d) => {
      said += d;
      if (/Ctrl\+C/.test(said)) (clearTimeout(late), done());
    };
    hub.stdout.on("data", see);
    hub.stderr.on("data", see);
  });
  const { url, pid } = p.json(".delegator/hub.pid");
  assert.equal(pid, hub.pid);
  assert.ok(said.includes(url));
  const again = execFileSync(process.execPath, [CLI, "open"], { cwd: p.root, env, encoding: "utf8" });
  assert.ok(again.includes(`Your team chat:`) && again.includes(url), again);
});
