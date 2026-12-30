/**
 * Checking before guessing: who has REA, which of its tools ask you first,
 * what your answer opens, and that a check is kept so nobody repeats it.
 * REA itself isn't needed: a small server with the same labels stands in.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cancelRequest, postMessage, routeMessage } from "../lib/chat.mjs";
import { earlierUse, noteUse, recentChecks, targetOf, useKey } from "../lib/evidence.mjs";
import { detectNimwing, detectOpensky, discoverWakeTargets, serversOf } from "../lib/ide-settings.mjs";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { answerMeans, readPermission } from "../lib/permissions.mjs";
import { actsBy, checkGuide, connectionDiagnostics, connections, findRea, judgeTool, learnLabels, readLabels, renderTools, setupCommand } from "../lib/real-tools.mjs";
import { applyPlan, planHooks } from "../lib/hooks/install.mjs";
import { changeTeam, loadTeam, rememberTeam } from "../lib/team.mjs";
import { snippet } from "../lib/words.mjs";
import { TEAM, cli, fakeClock, git, makeProject } from "./team-helpers.mjs";

/** The labels REA 7.2.0 gives these tools, and one tool without any. */
const FAKE_REA = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(new URL("./started.txt", import.meta.url), "x");
const label = (destructiveHint, idempotentHint) => ({ readOnlyHint: false, destructiveHint, idempotentHint, openWorldHint: true });
const tool = (name, annotations, family = "browser") => ({ name, title: name.split("_").map((w) => w[0].toUpperCase() + w.slice(1)).join(" "), description: "Does " + name + ". More words.", inputSchema: { type: "object" }, annotations, _meta: { "io.github.morluto/rea": { family } } });
const pages = [
  [tool("inspect_web_page", label(false, true)), tool("open_binary", label(true, true), "session")],
  [tool("capture_process_scenario", label(true, false), "session"), tool("start_frida_session", label(false, false), "frida"), tool("load_frida_script", label(true, false), "frida"), tool("close_frida_session", label(true, false), "frida"), { name: "brand_new", inputSchema: { type: "object" } }],
];
const say = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
if (process.argv[2] !== "mcp") process.exit(3);
console.log("a line that is not JSON");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") say(m.id, { protocolVersion: "2025-06-18", serverInfo: { name: "rea", version: "7.2.0" }, capabilities: {} });
  if (m.method === "tools/list") say(m.id, m.params.cursor ? { tools: pages[1] } : { tools: pages[0], nextCursor: "2" });
});
`;

const put = (file, text) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};

function setup(t, { mode = "block", lead = "linus", agents = {}, rea = true, broken = false, repo = false } = {}) {
  const manifest = { ...structuredClone(TEAM), leadership: { lead }, supervision: { mode } };
  for (const [name, more] of Object.entries(agents)) Object.assign((manifest.agents[name] ??= { role: "builder", branch: "main", owns: [] }), more);
  const project = makeProject(t, { manifest, repo });
  const home = join(project.root, ".home");
  const script = put(join(home, "rea", "node_modules", "rea-agents", "scripts", "rea.mjs"), broken ? "process.exit(1)" : FAKE_REA);
  put(join(dirname(dirname(script)), "package.json"), '{"name":"rea-agents","version":"7.2.0"}');
  const server = { command: process.execPath, args: [script, "mcp"] };
  if (rea) put(join(home, ".claude.json"), JSON.stringify({ mcpServers: { rea: server, secretive: { command: "x", env: { KEY: "hidden" } } } }));
  put(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { thedelegator: { command: "node", args: ["x"] } } }));
  const ctx = { repoRoot: project.root, storageDir: project.storageDir };
  rememberTeam(ctx);
  const where = { home, repoRoot: project.root, env: {}, platform: "win32" };
  const now = () => ({ ...ctx, manifest: loadTeam(ctx), bus: project.bus() });
  return {
    ...project,
    ctx,
    home,
    where,
    now,
    starts: () => (existsSync(join(dirname(script), "started.txt")) ? readFileSync(join(dirname(script), "started.txt"), "utf8").length : 0),
    say: (from, text, more = {}) => postMessage(now(), { from, text, ...more }),
    judge: (agent, tool, args = {}) => judgeTool(now(), { agent, tool, args, where }),
    call: createMcpStdioHandler({ ...ctx, manifest: loadTeam(ctx) }).callTool,
  };
}

// ── settings ─────────────────────────────────────────────────────────────────

test("reads the MCP servers of each IDE's own settings format", (t) => {
  const p = makeProject(t, {});
  const home = join(p.root, ".home");
  const where = { home, repoRoot: p.root, env: {} };
  assert.deepEqual([serversOf("codex", where).found, serversOf("cursor", where).found], [false, false]);

  put(join(home, ".codex", "config.toml"), [
    'model = "gpt"', "", "[mcp_servers.rea] # real checks", 'command = "C:\\\\Tools\\\\node.exe"', "args = [", '  "C:\\\\Tools\\\\rea.mjs", # the script', '  "mcp",', "]", "startup_timeout_sec = 30", "", "[mcp_servers.rea.env]", 'KEY = "hidden"', "", '[mcp_servers."with space"]', "command = 'C:\\plain\\path.exe'", "",
  ].join("\r\n"));
  const codex = serversOf("codex", where).servers;
  assert.deepEqual([...codex.keys()], ["rea", "with space"]);
  assert.equal(codex.get("rea").command, "C:\\Tools\\node.exe");
  assert.equal(codex.get("with space").command, "C:\\plain\\path.exe");
  assert.doesNotMatch(JSON.stringify([...codex]), /hidden/, "keys never leave the settings");

  put(join(home, ".dsh", "cordis.patch.yml"), "- insert:\n  - id: rea-mcp\n    name: '@x/client'\n    config:\n      serverName: rea\n      command: C:\\n\\node.exe\n      args:\n      - C:\\n\\rea.mjs\n      - mcp\n      toolCallTimeoutMs: 450000\n- insert:\n  - id: other\n    config:\n      serverName: 'thing'\n");
  assert.deepEqual([...serversOf("dsh", where).servers], [["rea", { command: "C:\\n\\node.exe", args: ["C:\\n\\rea.mjs", "mcp"] }], ["thing", { command: null, args: [] }]]);

  put(join(home, ".zcode", "cli", "config.json"), "\uFEFF" + JSON.stringify({ mcp: { servers: { rea: { command: "node", args: ["r"] } } } }));
  assert.ok(serversOf("zcode", where).servers.has("rea"));

  // Claude Code also keeps servers per project, under the folder's path.
  put(join(home, ".claude.json"), JSON.stringify({ mcpServers: {}, projects: { [p.root.replaceAll("\\", "/")]: { mcpServers: { rea: { command: "node" } } }, "/elsewhere": { mcpServers: { nope: { command: "x" } } } } }));
  assert.deepEqual([...serversOf("claude_code", where).servers.keys()], ["rea"]);

  put(join(home, ".cursor", "mcp.json"), "{ half saved");
  const cursor = serversOf("cursor", where);
  assert.deepEqual([cursor.found, cursor.servers.size, cursor.unreadable.length], [true, 0, 1]);
});

const NO_IDE_WAKE = {
  tier1: { available: false, kind: null, path: null },
  tier2: { available: false, binary: null, script: null },
  tier3: { available: false, opensky: false, skywake: false, nimwing: false },
  openskyAvailable: false,
  nimwingAvailable: false,
  sessionStorePath: null,
  windowProcessNames: [],
  preferredTier: null,
};

const wakeCaps = ({ kind = "hook", path = null, binary = null, script = null, sessionStorePath = null, processNames = [], skywake = true, opensky = false, nimwing = false } = {}) => {
  const preferredTier = path ? "tier1" : binary || script ? "tier2" : skywake || opensky ? "tier3" : "poll-only";
  return {
    tier1: { available: Boolean(path), kind, path },
    tier2: { available: Boolean(binary || script), binary, script },
    tier3: { available: skywake || opensky, opensky, skywake, nimwing },
    openskyAvailable: opensky,
    nimwingAvailable: nimwing,
    sessionStorePath,
    windowProcessNames: processNames,
    preferredTier,
  };
};

test("knows who has REA, and gives the one that hasn't REA's own command", (t) => {
  const p = setup(t, { agents: { ada: { ide: "claude_code" }, grace: { ide: "cursor" } } });
  const manifest = loadTeam(p.ctx);
  assert.deepEqual(connections(manifest, p.where), {
    ada: { ide: "claude_code", rea: true, delegator: false, reaMode: "offline", wakeCapabilities: wakeCaps({ processNames: ["claude.exe"] }) },
    linus: { ide: null, rea: null, delegator: null, reaMode: "offline", wakeCapabilities: NO_IDE_WAKE },
    grace: { ide: "cursor", rea: false, delegator: true, reaMode: "gateway", wakeCapabilities: wakeCaps({ processNames: ["Cursor.exe"] }) },
  });
  const rea = findRea(p.where);
  assert.deepEqual([rea.version, rea.args.length], ["7.2.0", 1]);
  assert.match(setupCommand(rea, "cursor"), /rea\.mjs"? setup --client cursor$/);
  assert.equal(findRea({ ...p.where, home: join(p.root, "empty") }), null);

  const guide = (name) => checkGuide(name, manifest, { ...p.ctx, ...p.where });
  assert.match(guide("ada"), /a screenshot: REA, your rea tools[\s\S]*Reading with REA is free\. The user decides before it starts/);
  assert.doesNotMatch(guide("ada"), /delegator_rea/, "no delegator tools, so no gateway");
  assert.match(guide("grace"), /a screenshot: `delegator_rea` \(`search` to find a tool, `call` to run it\)[\s\S]*delegator_rea.*search.*call/);
  assert.match(guide("linus"), /what another IDE is doing: delegator_watch/, "only the delegator watches");
  assert.match(guide("grace"), /what another IDE is doing: ask it/);

  const without = setup(t, { rea: false });
  assert.doesNotMatch(checkGuide("ada", loadTeam(without.ctx), { ...without.ctx, ...without.where }), /REA/, "without REA nobody hears about it");
});

test("reaMode says direct+gateway after auto-wiring, gateway through delegator_rea, and offline without REA", (t) => {
  const p = setup(t, { agents: { ada: { ide: "claude_code" }, grace: { ide: "cursor" } } });
  const manifest = loadTeam(p.ctx);
  assert.equal(connections(manifest, p.where).grace.reaMode, "gateway");
  applyPlan({ ...p.ctx, plan: planHooks({ ...p.ctx, manifest, where: p.where }) });

  assert.deepEqual(connections(manifest, p.where), {
    ada: { ide: "claude_code", rea: true, delegator: true, reaMode: "direct+gateway", wakeCapabilities: wakeCaps({ path: join(p.root, ".claude", "settings.local.json"), processNames: ["claude.exe"] }) },
    linus: { ide: null, rea: null, delegator: null, reaMode: "offline", wakeCapabilities: NO_IDE_WAKE },
    grace: { ide: "cursor", rea: true, delegator: true, reaMode: "direct+gateway", wakeCapabilities: wakeCaps({ path: join(p.root, ".cursor", "hooks.json"), processNames: ["Cursor.exe"] }) },
  });
  const diag = connectionDiagnostics(manifest, { repoRoot: p.root, storageDir: p.storageDir, where: p.where });
  assert.deepEqual([diag.ada.reaMode, diag.grace.reaMode, diag.linus.reaMode], ["direct+gateway", "direct+gateway", "offline"]);
  assert.equal(diag.ada.installed.reaOnDisk, true);
  assert.match(checkGuide("ada", manifest, { ...p.ctx, ...p.where }), /delegator_rea` \(`search` to find a tool, `call` to run it\)/);
  assert.match(checkGuide("grace", manifest, { ...p.ctx, ...p.where }), /delegator_rea[\s\S]*search[\s\S]*call/);

  const none = setup(t, { rea: false, agents: { grace: { ide: "cursor" } } });
  const nm = loadTeam(none.ctx);
  assert.equal(connections(nm, none.where).grace.reaMode, "offline");
  assert.doesNotMatch(checkGuide("grace", nm, { ...none.ctx, ...none.where }), /REA|delegator_rea/);
});

// ── labels ───────────────────────────────────────────────────────────────────

test("REA's own labels say what only reads, and it is asked once", async (t) => {
  assert.equal(actsBy({ name: "x", annotations: { destructiveHint: false } }), false);
  assert.equal(actsBy({ name: "x", annotations: { destructiveHint: true, idempotentHint: true } }), false, "its own notes");
  assert.equal(actsBy({ name: "x", annotations: { destructiveHint: true } }), true);
  assert.equal(actsBy({ name: "x" }), true, "no label: it asks");
  assert.equal(actsBy({ name: "start_x", annotations: { destructiveHint: false } }), true);
  assert.equal(actsBy({ name: "close_x", annotations: { destructiveHint: true } }), false);

  const p = setup(t);
  const read = await p.judge("ada", "inspect_web_page", { url: "http://localhost:3000/login?token=abc" });
  assert.deepEqual([read.ok, read.acts, read.source], [true, false, "http://localhost:3000/login"]);
  const { version, tools } = readLabels(p.ctx);
  assert.equal(version, "7.2.0");
  assert.deepEqual(Object.keys(tools).filter((n) => tools[n].acts), ["capture_process_scenario", "start_frida_session", "load_frida_script", "brand_new"]);
  assert.equal(tools.load_frida_script.family, "frida");
  await p.judge("ada", "open_binary", { path: "a.exe" });
  await p.judge("grace", "inspect_web_page", { url: "x" });
  assert.equal(p.starts(), 1, "the list is kept: it takes REA seconds to give it");
});

test("a REA that doesn't answer stops nobody for long, and its tools ask", async (t) => {
  const clock = fakeClock(t);
  const p = setup(t, { broken: true });
  const first = await p.judge("ada", "inspect_web_page", { url: "x" });
  assert.deepEqual([first.ok, first.state], [false, "open"]);
  assert.match(p.messages().at(-1).content, /TheDelegator doesn't know this tool, so it asks\./);
  await assert.rejects(learnLabels(p.ctx, { where: p.where, force: true }), /stopped before it answered|REA/);
  assert.equal(readLabels(p.ctx), null);
  clock.minutes(1);
  const t0 = performance.now();
  await p.judge("grace", "inspect_web_page", { url: "y" });
  assert.ok(performance.now() - t0 < 200, "no second try within ten minutes");
});

// ── asking you ───────────────────────────────────────────────────────────────

test("a tool that starts something waits for your answer; one yes runs it once", async (t) => {
  const p = setup(t);
  const args = { executable: "notepad.exe", arguments: ["a.txt"] };
  const asked = await p.judge("ada", "capture_process_scenario", args);
  assert.deepEqual([asked.ok, asked.acts, asked.state], [false, true, "open"]);
  assert.match(asked.text, /The user decides about “Capture Process Scenario” first/);

  const [card] = p.messages();
  assert.deepEqual([card.sender, card.type, card.metadata.to, card.metadata.options], ["ada", "question", ["human"], ["Allow once", "Allow for an hour", "Deny"]]);
  assert.match(card.content, /May I use REA for this: Capture Process Scenario\?[\s\S]*Does capture_process_scenario\.\n\nexecutable: notepad\.exe\narguments: \["a\.txt"\]/);

  assert.equal((await p.judge("ada", "capture_process_scenario", { arguments: ["a.txt"], executable: "notepad.exe" })).state, "open");
  assert.equal(p.messages().length, 1, "the same call asks once");

  // Nobody answers for you.
  await p.call("delegator_reply", { agent: "linus", messageId: card.id, text: "Allow once" });
  await assert.rejects(p.call("delegator_reply", { agent: "human", messageId: card.id, text: "Allow once" }), /Only the user/);
  assert.throws(() => routeMessage(p.now(), { sender: "human", content: "Allow once", replyTo: card.id }), /Only the user/);
  assert.equal(readPermission(p.ctx, card.metadata.permission).state, "open");

  p.say("human", "Allow once", { replyTo: card.id });
  const news = (await p.call("delegator_next", { agent: "ada" })).news;
  assert.match(news.at(-1).do, /The user allowed “Capture Process Scenario” once\. Make exactly the same call again/);
  assert.equal((await p.judge("ada", "capture_process_scenario", { ...args, executable: "regedit.exe" })).ok, false, "another program is another question");
  assert.equal((await p.judge("grace", "capture_process_scenario", args)).ok, false, "and so is another IDE");
  assert.equal((await p.judge("ada", "capture_process_scenario", args)).ok, true);
  assert.equal((await p.judge("ada", "capture_process_scenario", args)).ok, false, "once is once");
  assert.equal((await p.judge("ada", "capture_process_scenario", { ...args, dry_run: true })).ok, true, "a plan starts nothing");
});

test("a yes for the task lasts until the task ends, for that kind of tool", async (t) => {
  const p = setup(t, { repo: true });
  const sha = git(p.root, "rev-parse", "HEAD");
  const { assignmentId } = await p.call("delegator_assign", { sender: "linus", receiver: "ada", taskId: "T7", content: "Look at the login" });
  await p.call("delegator_receipt", { agent: "ada", assignmentId, state: "started" });
  const first = await p.judge("ada", "start_frida_session", { mode: "attach", pid: 1 });
  assert.equal(first.ok, false);
  const card = p.messages().at(-1);
  assert.deepEqual([card.metadata.options[1], card.metadata.taskId], ["Allow for this task", "T7"]);
  p.say("human", "Allow for this task", { replyTo: card.id });
  assert.equal((await p.judge("ada", "start_frida_session", { mode: "attach", pid: 1 })).ok, true);
  assert.equal((await p.judge("ada", "load_frida_script", { source: "x" })).ok, true, "the same family");
  assert.equal((await p.judge("ada", "capture_process_scenario", { executable: "x" })).ok, false, "another family");

  await p.call("delegator_deliver", { agent: "ada", taskId: "T7", sha, testCommand: "x", testResult: "passed" });
  assert.equal((await p.judge("ada", "load_frida_script", { source: "y" })).ok, false, "the task was delivered");
});

test("a no stands until you say something else, and a yes with a but opens nothing", async (t) => {
  const clock = fakeClock(t);
  const p = setup(t);
  const run = (agent = "ada") => p.judge(agent, "capture_process_scenario", { executable: "a.exe" });
  await run();
  p.say("human", "Deny", { replyTo: p.messages().at(-1).id });
  clock.minutes(1);
  const no = await run();
  assert.deepEqual([no.ok, no.state], [false, "denied"]);
  assert.match(no.text, /The user said no to “Capture Process Scenario”: “Deny”\. Don't do it another way/);
  assert.equal(p.messages().length, 2, "it doesn't ask again");
  p.say("human", "@ada fine, look at a.exe after all");
  assert.equal((await run()).state, "open", "you spoke to it since, so it may ask again");

  await run("grace");
  const card = p.messages().at(-1);
  p.say("human", "yes, but only with the test file", { replyTo: card.id });
  const but = await run("grace");
  assert.deepEqual([but.ok, but.state], [false, "unclear"]);
  assert.match(but.text, /“yes, but only with the test file”\. That isn't a plain yes/);

  await run("linus");
  const last = p.messages().at(-1);
  cancelRequest(p.now(), { by: "human", id: last.id });
  assert.equal(readPermission(p.ctx, last.metadata.permission).state, "cancelled");
});

test("only a plain yes opens anything", () => {
  for (const yes of ["Allow once", "yes", "Yes.", "ok", "sí", "dale", "Allow"]) assert.equal(answerMeans(yes), "once", yes);
  for (const task of ["Allow for this task", "allow for an hour"]) assert.equal(answerMeans(task), "task", task);
  for (const no of ["Deny", "no", "No, use the docs", "don't"]) assert.equal(answerMeans(no), "denied", no);
  for (const other of ["yes but not now", "who asked?", "nothing", "notepad is fine", ""]) assert.equal(answerMeans(other), "unclear", other);
});

test("guide only says it, off says nothing, and a password is never shown", async (t) => {
  const p = setup(t, { mode: "guide" });
  const run = () => p.judge("ada", "capture_process_scenario", { executable: "a.exe" });
  const guide = await run();
  assert.deepEqual([guide.ok, guide.acts, p.messages().length], [true, true, 0]);
  assert.match(guide.text, /With control on "block" the user decides first/);

  changeTeam({ ...p.ctx, change: { supervision: { mode: "block" } } });
  await p.judge("ada", "capture_process_scenario", { executable: "a.exe", environment: { TOKEN: `ghp_${"a1B2".repeat(9)}` } });
  const card = p.messages().at(-1);
  assert.match(card.content, /isn't shown, because it looks like it has a password or key/);
  assert.doesNotMatch(card.content, /ghp_/);

  changeTeam({ ...p.ctx, change: { supervision: { mode: "off" } } });
  const before = p.messages().length;
  assert.deepEqual([(await run()).ok, p.messages().length], [true, before]);
});

// ── kept checks ──────────────────────────────────────────────────────────────

test("a check is kept with the answer, so the next one finds it", async (t) => {
  const p = setup(t);
  const args = { url: "http://localhost:3000/login" };
  const key = useKey("rea/inspect_web_page", args);
  assert.equal(key, useKey("rea/inspect_web_page", { url: "http://localhost:3000/login" }));
  noteUse(p.ctx, { by: "ada", tool: "Inspect Web Page", source: targetOf(args), key });
  assert.equal(earlierUse(p.ctx, key), null, "it ran, but nobody said yet what it showed");

  const q = p.say("grace", "@ada why does the login fail?", { taskId: "T3" });
  await p.call("delegator_reply", { agent: "ada", messageId: q.id, text: "It sends the form twice.", checked: { tool: "REA", source: args.url, result: "2 POST requests per click" } });
  const found = earlierUse(p.ctx, key);
  assert.deepEqual([found.by, found.check.result], ["ada", "2 POST requests per click"]);
  const [check] = recentChecks(p.ctx, { taskId: "T3" });
  assert.deepEqual(check.uses, [{ tool: "Inspect Web Page", source: "http://localhost:3000/login" }]);
  assert.equal(p.messages().at(-1).id, check.messageId);

  p.say("linus", "@grace is the login done?", { taskId: "T3" });
  const next = await p.call("delegator_next", { agent: "grace" });
  assert.deepEqual(next.checked.map((c) => c.result), ["2 POST requests per click"]);

  assert.equal(targetOf({ url: "https://me:pw@x.test/a?key=1#z" }), "https://x.test/a");
  assert.equal(targetOf({ limit: 5, path: "C:\\a b\\c.exe" }), "C:\\a b\\c.exe");
  assert.equal(targetOf({}), "");
});

test("`delegator tools` says who has REA and how to add it", async (t) => {
  const p = setup(t, { agents: { ada: { ide: "claude_code" }, grace: { ide: "cursor" } } });
  const env = { HOME: p.home, USERPROFILE: p.home, LOCALAPPDATA: join(p.home, "none"), CODEX_HOME: "", CLAUDE_CONFIG_DIR: "" };
  const run = cli(p.root, ["tools"], { env });
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /REA 7\.2\.0 is on this PC\./);
  assert.match(run.out, /Claude Code \(ada\)\s+has REA, no TheDelegator tools yet, REA mode: offline/);
  assert.match(run.out, /Cursor \(grace\)\s+no REA, has TheDelegator's tools, REA mode: gateway/);
  assert.match(run.out, /Cursor:\n.*setup --client cursor/);
  assert.match(run.out, /delegator_rea`?: `search` finds REA's tools and `call` runs one/);
  assert.match(run.out, /4 of REA's 7 tools can start or change something/);
});

test("discoverWakeTargets finds installed runtimes, tier-1 hooks/plugins and session stores", (t) => {
  const p = makeProject(t, { manifest: null });
  const home = join(p.root, ".home-fixture");
  const env = {
    LOCALAPPDATA: join(home, "AppData", "Local"),
    APPDATA: join(home, "AppData", "Roaming"),
    ProgramFiles: join(home, "ProgramFiles"),
    PATH: "",
    PATHEXT: ".exe;.cmd;.bat",
  };
  const platform = "win32";
  const put = (file, text = "") => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  const repoPut = (rel, text = "") => put(join(p.root, rel), text);

  const opencodePlugin = repoPut(".opencode/plugins/thedelegator.mjs", "export default async function () {}\n");
  const wbHook = repoPut(".codebuddy/settings.local.json", JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "node hook.mjs --ide=workbuddy --event=end" }] }] } }));
  const zcHook = repoPut(".zcode/config.json", JSON.stringify({ hooks: { Stop: [{ command: "node hook.mjs --ide=zcode --event=end" }] } }));
  const clHook = repoPut(".claude/settings.local.json", JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: "node hook.mjs --ide=claude_code --event=end" }] }] } }));
  const cxHook = repoPut(".codex/hooks.json", JSON.stringify({ hooks: { Stop: [{ command: "node hook.mjs --ide=codex --event=end" }] } }));

  const opencodeBin = put(join(env.LOCALAPPDATA, "OpenCode", "opencode-cli.exe"));
  const wbBin = put(join(env.LOCALAPPDATA, "Programs", "WorkBuddyAI", "WorkBuddyAI.exe"));
  const zcodeBin = put(join(env.ProgramFiles, "ZCode", "ZCode.exe"));
  const zcodeScript = put(join(env.ProgramFiles, "ZCode", "resources", "glm", "zcode.cjs"));
  const claudeBin = put(join(home, ".local", "bin", "claude.exe"));
  const codexBin = put(join(env.APPDATA, "npm", "codex.cmd"));
  const codexScript = put(join(env.APPDATA, "npm", "node_modules", "@openai", "codex", "bin", "codex.js"));
  const nimwingBin = put(join(env.LOCALAPPDATA, "Programs", "Nimwing", "bin", "nimwing.cmd"));
  const wbStore = join(home, ".workbuddy-ai", "projects");
  put(join(wbStore, "c-Users-demo", "s1.jsonl"), "{}\n");
  const zcodeDb = put(join(home, ".zcode", "cli", "db", "db.sqlite"));
  put(join(home, ".zcode", "cli", "config.json"), "{}");
  const claudeStore = join(home, ".claude", "projects");
  put(join(claudeStore, "p1.jsonl"), "{}\n");
  const codexStore = join(home, ".codex", "sessions");
  put(join(codexStore, "s1.jsonl"), "{}\n");

  assert.deepEqual(detectNimwing({ home, env, platform }), {
    available: true,
    binary: nimwingBin,
    python: null,
    script: null,
    home: join(env.LOCALAPPDATA, "Programs", "Nimwing"),
  });

  const manifest = {
    agents: {
      op: { ide: "opencode", role: "builder", branch: "main", owns: [] },
      wb: { ide: "workbuddy", role: "builder", branch: "main", owns: [] },
      zc: { ide: "zcode", role: "builder", branch: "main", owns: [] },
      cl: { ide: "claude_code", role: "builder", branch: "main", owns: [] },
      cx: { ide: "codex", role: "builder", branch: "main", owns: [] },
      wren: { ide: "nonexistent", role: "builder", branch: "main", owns: [] },
    },
  };
  const targets = discoverWakeTargets(manifest, { repoRoot: p.root, home, env, platform });
  assert.deepEqual(targets.op, {
    ide: "opencode",
    tier1Available: true,
    tier1Kind: "plugin",
    tier1PluginOrHook: opencodePlugin,
    tier2Binary: opencodeBin,
    tier2Script: null,
    sessionStorePath: opencodePlugin,
    windowProcessNames: ["OpenCode.exe", "opencode-cli.exe", "opencode.exe"],
    nimwingAvailable: true,
    openskyAvailable: false,
  });
  assert.deepEqual(targets.wb, {
    ide: "workbuddy",
    tier1Available: true,
    tier1Kind: "hook",
    tier1PluginOrHook: wbHook,
    tier2Binary: wbBin,
    tier2Script: null,
    sessionStorePath: wbStore,
    windowProcessNames: ["WorkBuddyAI.exe", "WorkBuddyAI-app.exe", "workbuddy.exe", "codebuddy.exe"],
    nimwingAvailable: true,
    openskyAvailable: false,
  });
  assert.deepEqual(targets.zc, {
    ide: "zcode",
    tier1Available: true,
    tier1Kind: "hook",
    tier1PluginOrHook: zcHook,
    tier2Binary: zcodeBin,
    tier2Script: zcodeScript,
    sessionStorePath: zcodeDb,
    windowProcessNames: ["ZCode.exe", "zcode.exe"],
    nimwingAvailable: true,
    openskyAvailable: false,
  });
  assert.deepEqual(targets.cl, {
    ide: "claude_code",
    tier1Available: true,
    tier1Kind: "hook",
    tier1PluginOrHook: clHook,
    tier2Binary: claudeBin,
    tier2Script: null,
    sessionStorePath: claudeStore,
    windowProcessNames: ["claude.exe"],
    nimwingAvailable: true,
    openskyAvailable: false,
  });
  assert.deepEqual(targets.cx, {
    ide: "codex",
    tier1Available: true,
    tier1Kind: "hook",
    tier1PluginOrHook: cxHook,
    tier2Binary: codexBin,
    tier2Script: codexScript,
    sessionStorePath: codexStore,
    windowProcessNames: ["codex.exe"],
    nimwingAvailable: true,
    openskyAvailable: false,
  });
  assert.deepEqual(targets.wren, {
    ide: null,
    tier1Available: false,
    tier1Kind: null,
    tier1PluginOrHook: null,
    tier2Binary: null,
    tier2Script: null,
    sessionStorePath: null,
    windowProcessNames: [],
    nimwingAvailable: true,
    openskyAvailable: false,
  });

  // An empty fixture finds nothing, uses zcode config.json when the db is missing, and can find nimwing on PATH.
  const bareHome = join(p.root, ".home-bare");
  const emptyRepo = join(p.root, ".empty-repo");
  mkdirSync(emptyRepo, { recursive: true });
  const bareEnv = { LOCALAPPDATA: join(bareHome, "AppData", "Local"), APPDATA: join(bareHome, "AppData", "Roaming"), ProgramFiles: join(bareHome, "ProgramFiles"), PATH: "", PATHEXT: ".exe;.cmd;.bat" };
  assert.deepEqual(detectNimwing({ home: bareHome, env: bareEnv, platform }), { available: false, binary: null, python: null, script: null, home: null });
  const zcodeConfig = put(join(bareHome, ".zcode", "cli", "config.json"), "{}");
  const bare = discoverWakeTargets({ agents: { z: { ide: "zcode", role: "builder", branch: "main", owns: [] } } }, { repoRoot: emptyRepo, home: bareHome, env: bareEnv, platform });
  assert.deepEqual(
    [bare.z.tier1Available, bare.z.tier2Binary, bare.z.tier2Script, bare.z.sessionStorePath, bare.z.nimwingAvailable, bare.z.openskyAvailable],
    [false, null, null, zcodeConfig, false, false],
  );
  const pathBin = put(join(bareHome, "bin", "nimwing.exe"));
  const fromPath = detectNimwing({ home: bareHome, env: { ...bareEnv, PATH: join(bareHome, "bin") }, platform });
  assert.deepEqual([fromPath.available, fromPath.binary], [true, pathBin]);
});

test("connections, diagnostics and renderTools report wake tiers per member", (t) => {
  const manifest = {
    agents: {
      op: { ide: "opencode", role: "builder", branch: "main", owns: [] },
      wb: { ide: "workbuddy", role: "builder", branch: "main", owns: [] },
      zc: { ide: "zcode", role: "builder", branch: "main", owns: [] },
    },
  };
  const p = makeProject(t, { manifest });
  const home = join(p.root, ".home");
  const env = {
    LOCALAPPDATA: join(home, "AppData", "Local"),
    APPDATA: join(home, "AppData", "Roaming"),
    ProgramFiles: join(home, "ProgramFiles"),
    PATH: "",
    PATHEXT: ".exe;.cmd;.bat",
  };
  const put = (file, text = "") => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  const plugin = put(join(p.root, ".opencode", "plugins", "thedelegator.mjs"), "export default {}\n");
  const hook = put(join(p.root, ".codebuddy", "settings.local.json"), "node hook.mjs --ide=workbuddy");
  const opencodeBin = put(join(env.LOCALAPPDATA, "OpenCode", "opencode-cli.exe"));
  const wbBin = put(join(env.LOCALAPPDATA, "Programs", "WorkBuddyAI", "WorkBuddyAI.exe"));
  const zcodeScript = put(join(env.ProgramFiles, "ZCode", "resources", "glm", "zcode.cjs"));
  put(join(env.LOCALAPPDATA, "Programs", "Nimwing", "bin", "nimwing.cmd"));
  const where = { home, repoRoot: p.root, env, platform: "win32" };

  const has = connections(manifest, where);
  assert.deepEqual(has.op.wakeCapabilities, {
    tier1: { available: true, kind: "plugin", path: plugin },
    tier2: { available: true, binary: opencodeBin, script: null },
    tier3: { available: true, opensky: false, skywake: true, nimwing: true },
    openskyAvailable: false,
    nimwingAvailable: true,
    sessionStorePath: plugin,
    windowProcessNames: ["OpenCode.exe", "opencode-cli.exe", "opencode.exe"],
    preferredTier: "tier1",
  });
  assert.deepEqual(has.wb.wakeCapabilities, {
    tier1: { available: true, kind: "hook", path: hook },
    tier2: { available: true, binary: wbBin, script: null },
    tier3: { available: true, opensky: false, skywake: true, nimwing: true },
    openskyAvailable: false,
    nimwingAvailable: true,
    sessionStorePath: null,
    windowProcessNames: ["WorkBuddyAI.exe", "WorkBuddyAI-app.exe", "workbuddy.exe", "codebuddy.exe"],
    preferredTier: "tier1",
  });
  assert.deepEqual(has.zc.wakeCapabilities, {
    tier1: { available: false, kind: "hook", path: null },
    tier2: { available: true, binary: null, script: zcodeScript },
    tier3: { available: true, opensky: false, skywake: true, nimwing: true },
    openskyAvailable: false,
    nimwingAvailable: true,
    sessionStorePath: null,
    windowProcessNames: ["ZCode.exe", "zcode.exe"],
    preferredTier: "tier2",
  });
  const diag = connectionDiagnostics(manifest, { repoRoot: p.root, where });
  assert.deepEqual(diag.op.wakeCapabilities, has.op.wakeCapabilities);
  assert.deepEqual(diag.zc.wakeCapabilities, has.zc.wakeCapabilities);

  const text = renderTools({ manifest, rea: null, labels: null, where });
  assert.ok(text.includes(`wake tiers: Tier 1 hook/plugin: yes (plugin: ${plugin}); Tier 2 pure-code: yes (${opencodeBin}); Tier 3 Opensky/SkyWake/Nimwing: yes (SkyWake); Nimwing optional: yes; preferred: tier1`));
  assert.ok(text.includes(`wake tiers: Tier 1 hook/plugin: yes (hook: ${hook}); Tier 2 pure-code: yes (${wbBin}); Tier 3 Opensky/SkyWake/Nimwing: yes (SkyWake); Nimwing optional: yes; preferred: tier1`));
  assert.ok(text.includes(`wake tiers: Tier 1 hook/plugin: no (hook); Tier 2 pure-code: yes (${zcodeScript}); Tier 3 Opensky/SkyWake/Nimwing: yes (SkyWake); Nimwing optional: yes; preferred: tier2`));
});

test("detectOpensky finds desktop wake capability on win32, darwin and linux but never opensky-cli alone", (t) => {
  const p = makeProject(t, { manifest: null });
  const put = (file, text = "") => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  const mkdir = (dir) => {
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const manifest = { agents: { op: { ide: "opencode", role: "builder", branch: "main", owns: [] } } };
  const emptyRepo = join(p.root, ".empty-repo");
  mkdir(emptyRepo);
  const offEnv = (home) => ({ LOCALAPPDATA: join(home, "none"), APPDATA: join(home, "none"), ProgramFiles: join(home, "none") });

  // win32: desktop app + native helper
  const winHome = join(p.root, ".win");
  const winEnv = { LOCALAPPDATA: join(winHome, "AppData", "Local"), APPDATA: join(winHome, "AppData", "Roaming"), ProgramFiles: join(winHome, "ProgramFiles"), PATH: "", PATHEXT: ".exe;.cmd;.bat" };
  const winExe = put(join(winEnv.LOCALAPPDATA, "Programs", "Opensky", "Opensky.exe"));
  const winHelper = put(join(winEnv.LOCALAPPDATA, "Programs", "Opensky", "opensky-controls.exe"));
  assert.deepEqual(detectOpensky({ home: winHome, env: winEnv, platform: "win32" }), { available: true, binary: winExe, helper: winHelper, app: dirname(winExe) });
  const winCaps = connections(manifest, { repoRoot: emptyRepo, home: winHome, env: winEnv, platform: "win32" }).op.wakeCapabilities;
  assert.deepEqual(winCaps.tier3, { available: true, opensky: true, skywake: true, nimwing: false });
  assert.equal(winCaps.openskyAvailable, true);
  assert.equal(winCaps.preferredTier, "tier3");

  // win32: %LOCALAPPDATA%/Opensky/Opensky.exe (without Programs)
  const winHome3 = join(p.root, ".win3");
  const winEnv3 = { LOCALAPPDATA: join(winHome3, "AppData", "Local"), APPDATA: join(winHome3, "AppData", "Roaming"), ProgramFiles: join(winHome3, "ProgramFiles"), PATH: "", PATHEXT: ".exe;.cmd;.bat" };
  const localExe = put(join(winEnv3.LOCALAPPDATA, "Opensky", "Opensky.exe"));
  assert.deepEqual(detectOpensky({ home: winHome3, env: winEnv3, platform: "win32" }), { available: true, binary: localExe, helper: null, app: join(winEnv3.LOCALAPPDATA, "Opensky") });
  const winLocalCaps = connections(manifest, { repoRoot: emptyRepo, home: winHome3, env: winEnv3, platform: "win32" }).op.wakeCapabilities;
  assert.deepEqual(winLocalCaps.tier3, { available: true, opensky: true, skywake: true, nimwing: false });
  assert.equal(winLocalCaps.openskyAvailable, true);

  // win32: ProgramFiles fallback and native helper found on PATH
  const winHome2 = join(p.root, ".win2");
  const winEnv2 = { LOCALAPPDATA: join(winHome2, "AppData", "Local"), APPDATA: join(winHome2, "AppData", "Roaming"), ProgramFiles: join(winHome2, "ProgramFiles"), PATH: join(winHome2, "bin"), PATHEXT: ".exe;.cmd;.bat" };
  const pfExe = put(join(winEnv2.ProgramFiles, "Opensky", "Opensky.exe"));
  const pathHelper = put(join(winHome2, "bin", "opensky-controls.exe"));
  assert.deepEqual(detectOpensky({ home: winHome2, env: winEnv2, platform: "win32" }), { available: true, binary: pfExe, helper: pathHelper, app: join(winEnv2.ProgramFiles, "Opensky") });

  // win32: opensky-cli alone is not a desktop wake capability
  const winCliHome = join(p.root, ".win-cli");
  const winCliEnv = { ...offEnv(winCliHome), PATH: join(winCliHome, "bin"), PATHEXT: ".exe;.cmd;.bat" };
  put(join(winCliHome, "bin", "opensky-cli.exe"));
  assert.deepEqual(detectOpensky({ home: winCliHome, env: winCliEnv, platform: "win32" }), { available: false, binary: null, helper: null, app: null });

  // darwin: ~/Applications/Opensky.app with its executable inside
  const macHome = join(p.root, ".mac");
  const macApp = mkdir(join(macHome, "Applications", "Opensky.app"));
  const macBin = put(join(macApp, "Contents", "MacOS", "Opensky"));
  assert.deepEqual(detectOpensky({ home: macHome, env: offEnv(macHome), platform: "darwin" }), { available: true, binary: macBin, helper: null, app: macApp });
  const macCaps = connections(manifest, { repoRoot: emptyRepo, home: macHome, env: offEnv(macHome), platform: "darwin" }).op.wakeCapabilities;
  assert.deepEqual(macCaps.tier3, { available: true, opensky: true, skywake: false, nimwing: false });
  assert.equal(macCaps.openskyAvailable, true);
  assert.equal(macCaps.preferredTier, "tier3");

  // darwin: opensky-cli alone and Nimwing optional never make tier3 available
  const macCliHome = join(p.root, ".mac-cli");
  const macCliEnv = { ...offEnv(macCliHome), PATH: join(macCliHome, "bin") };
  put(join(macCliHome, "bin", "opensky-cli"));
  put(join(macCliHome, ".local", "bin", "nimwing"));
  assert.equal(detectOpensky({ home: macCliHome, env: macCliEnv, platform: "darwin" }).available, false);
  const macCliCaps = connections(manifest, { repoRoot: emptyRepo, home: macCliHome, env: macCliEnv, platform: "darwin" }).op.wakeCapabilities;
  assert.deepEqual(macCliCaps.tier3, { available: false, opensky: false, skywake: false, nimwing: true });
  assert.equal(macCliCaps.nimwingAvailable, true);
  assert.equal(macCliCaps.preferredTier, "poll-only");

  // linux: ~/.local/bin/opensky, AppImage on PATH, and ~/Applications/Opensky.AppImage
  const linHome = join(p.root, ".lin");
  const linEnv = { ...offEnv(linHome), PATH: join(linHome, "bin") };
  const linBin = put(join(linHome, ".local", "bin", "opensky"));
  assert.deepEqual(detectOpensky({ home: linHome, env: linEnv, platform: "linux" }), { available: true, binary: linBin, helper: null, app: null });
  const linCaps = connections(manifest, { repoRoot: emptyRepo, home: linHome, env: linEnv, platform: "linux" }).op.wakeCapabilities;
  assert.deepEqual(linCaps.tier3, { available: true, opensky: true, skywake: false, nimwing: false });
  assert.equal(linCaps.openskyAvailable, true);
  assert.equal(linCaps.preferredTier, "tier3");

  const linHome2 = join(p.root, ".lin2");
  const linEnv2 = { ...offEnv(linHome2), PATH: join(linHome2, "bin") };
  const appImage = put(join(linHome2, "bin", "Opensky.AppImage"));
  assert.deepEqual(detectOpensky({ home: linHome2, env: linEnv2, platform: "linux" }), { available: true, binary: appImage, helper: null, app: null });

  const linHome3 = join(p.root, ".lin3");
  const linEnv3 = { ...offEnv(linHome3), PATH: "" };
  const appImageHome = put(join(linHome3, "Applications", "Opensky.AppImage"));
  assert.deepEqual(detectOpensky({ home: linHome3, env: linEnv3, platform: "linux" }), { available: true, binary: appImageHome, helper: null, app: null });

  // linux: opensky-cli alone and Nimwing optional never make tier3 available
  const linCliHome = join(p.root, ".lin-cli");
  const linCliEnv = { ...offEnv(linCliHome), PATH: join(linCliHome, "bin") };
  put(join(linCliHome, "bin", "opensky-cli"));
  put(join(linCliHome, ".local", "bin", "nimwing"));
  assert.equal(detectOpensky({ home: linCliHome, env: linCliEnv, platform: "linux" }).available, false);
  const linCliCaps = connections(manifest, { repoRoot: emptyRepo, home: linCliHome, env: linCliEnv, platform: "linux" }).op.wakeCapabilities;
  assert.deepEqual(linCliCaps.tier3, { available: false, opensky: false, skywake: false, nimwing: true });
  assert.equal(linCliCaps.preferredTier, "poll-only");
  const linCliRender = renderTools({ manifest, rea: null, labels: null, where: { home: linCliHome, repoRoot: emptyRepo, env: linCliEnv, platform: "linux" } });
  assert.ok(linCliRender.includes("Tier 3 Opensky/SkyWake/Nimwing: no; Nimwing optional: yes; preferred: poll-only"));
});

test("a short text keeps names whole and drops only markdown", () => {
  assert.equal(snippet("## Plan\n> **Fix** `my_file.mjs` in src/** and lib/**, then `npm test`"), "Plan Fix my_file.mjs in src/** and lib/**, then npm test");
  assert.equal(snippet("C# and issue #12: a > b, __init__.py, 2 * 3 * 4"), "C# and issue #12: a > b, __init__.py, 2 * 3 * 4");
  assert.equal(snippet("one ```js\ncode\n``` two"), "one two");
  assert.equal(snippet("x".repeat(100), 10), `${"x".repeat(9)}…`);
});
