/**
 * The page: what the hub sends for it, and what you can do on it.
 * Programs read here. Only you write, and you are always yourself.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assignTask, deliverAssignment } from "../lib/assignments.mjs";
import { allowedNow, isAllowed, readPauses } from "../lib/cases.mjs";
import { postMessage } from "../lib/chat.mjs";
import { CODEX_CONNECTOR } from "../lib/connectors/codex-app-server.mjs";
import { grantConsent, ownSkywakeOn, readConsent, readWakeMode, setWakeMode } from "../lib/consent.mjs";
import { correct } from "../lib/guidance.mjs";
import { createPage } from "../lib/page.mjs";
import { ANSWERS, openPermission, readPermission } from "../lib/permissions.mjs";
import { writePlan } from "../lib/plans.mjs";
import { recordProjectUsage } from "../lib/project-usage.mjs";
import { IDES, changeTeam, ideOf, proposeTeamChange } from "../lib/team.mjs";
import { beginFlight, endFlight } from "../lib/skywake/flights.mjs";
import { canWake, wake, writeWakeRecord } from "../lib/wake.mjs";
import { TEAM, git, makeProject, startHub } from "./team-helpers.mjs";

const UI = join(dirname(fileURLToPath(import.meta.url)), "..", "templates", "ui");
const led = (extra = {}) => ({ ...structuredClone(TEAM), leadership: { lead: "linus", backup: "grace" }, ...extra });

async function open(t, options = {}) {
  const project = makeProject(t, { manifest: led(), ...options });
  const where = { repoRoot: project.root, storageDir: project.storageDir };
  const hub = await startHub(t, project);
  const you = (path, body) => hub.call("POST", path, body, { as: "page" });
  return { project, where, hub, you, get: (path) => hub.call("GET", path), said: () => project.messages().at(-1), as: (from, text, extra) => postMessage({ ...where, manifest: project.manifest(), bus: hub.bus }, { from, text, ...extra }) };
}

test("the page comes whole from this PC, and nothing in it runs by itself", async (t) => {
  const { get } = await open(t);
  for (const path of ["/", "/chat", "/index.html", "/tokens.html"]) {
    const page = await get(path);
    assert.equal(page.status, 200, path);
    const rules = page.headers["content-security-policy"];
    assert.match(rules, /default-src 'none'/);
    assert.match(rules, /frame-ancestors 'none'/);
    assert.doesNotMatch(rules, /unsafe|https?:|\*/, "no exceptions");
    assert.equal(page.headers["referrer-policy"], "no-referrer");

    // The rules stop these, so one of them in the page would be a dead button.
    assert.doesNotMatch(page.text, /<script(?![^>]*\ssrc=)|<style|\son[a-z]+=|\sstyle=|javascript:/i);
    const files = [...page.text.matchAll(/(?:src|href)="([^"#][^"]*)"/g)].map((m) => m[1]);
    assert.ok(files.length > 5);
    for (const file of files) {
      assert.match(file, /^\/ui\//, `${file} comes from this PC`);
      assert.equal((await get(file)).status, 200, file);
    }
  }
});

test("only the page's own files are sent, each as what it is", async (t) => {
  const { get } = await open(t);
  for (const [file, type] of [["chat.js", "text/javascript"], ["home.js", "text/javascript"], ["mentions.mjs", "text/javascript"], ["theme.css", "text/css"], ["icons.svg", "image/svg+xml"], ["fonts/inter-latin.woff2", "font/woff2"], ["LICENSES.txt", "text/plain"]]) {
    const res = await get(`/ui/${file}`);
    assert.equal(res.status, 200, file);
    assert.ok(res.headers["content-type"].startsWith(type), file);
  }
  for (const path of ["/ui/../../package.json", "/ui/%2e%2e/%2e%2e/package.json", "/ui/..%2f..%2fpackage.json", "/ui/fonts/../../../lib/page.mjs", "/ui/page.mjs", "/ui/chat.html", "/ui/nothing.js"]) {
    const res = await get(path);
    assert.notEqual(res.status, 200, path);
    assert.doesNotMatch(res.text, /"name": "thedelegator"|createPage/, path);
  }
});

test("programs read, and only you write", async (t) => {
  const { hub, project, get } = await open(t);
  for (const path of ["/api/chat", "/api/team", "/api/details", "/api/chat/find?q=x", "/api/chat/files?q=x", "/api/details/messages"]) assert.equal((await get(path)).status, 200, path);

  const writing = ["/api/chat", "/api/chat/task", "/api/chat/decide", "/api/chat/cancel", "/api/chat/withdraw", "/api/chat/allow", "/api/chat/case", "/api/chat/release", "/api/chat/read", "/api/chat/pause", "/api/chat/wake", "/api/chat/skywake", "/api/team", "/api/clear"];
  for (const path of writing) {
    const res = await hub.call("POST", path, { text: "I am the user", chat: "everyone", change: { lead: "ada" }, paused: true, accept: true });
    assert.equal(res.status, 403, path);
    assert.match(res.json.error, /only the user/i, path);
  }
  assert.deepEqual(project.messages(), []);
  assert.equal(project.manifest().leadership.lead, "linus");
  assert.equal(readPauses({ repoRoot: project.root, storageDir: project.storageDir }).all, null);
});

test("what you write goes to who the box names, and is always yours", async (t) => {
  const { you, said, get } = await open(t);
  const to = async (body) => (await you("/api/chat", body)).json.to;
  assert.deepEqual(await to({ text: "How far are we?" }), ["linus"], "without a name your delegator owes the answer");
  assert.equal(said().receiver, "all", "every IDE can read an unaddressed Everyone line");
  assert.equal(said().metadata.chat, "everyone");
  assert.deepEqual(await to({ text: "@Ada and @Grace, please look." }), ["ada", "grace"]);
  assert.deepEqual(await to({ text: "@all what are you doing?" }), ["ada", "linus", "grace"]);
  assert.deepEqual(await to({ text: "Only for you.", chat: "grace", from: "linus", sender: "linus" }), ["grace"]);
  assert.equal(said().sender, "human", "whatever the page sends, you sign");

  const view = (await get("/api/chat?chat=grace")).json;
  assert.deepEqual([view.chat.id, view.items.length], ["grace", 1]);
  const humanAlias = (await get("/api/chat?chat=human")).json;
  assert.equal(humanAlias.chat.id, "everyone", "#chat/human opens Everyone");
  assert.equal(humanAlias.chats.some((c) => c.id === "human"), false, "no second human room in the chat list");
  const wrong = await you("/api/chat", { text: "  " });
  assert.equal(wrong.status, 400);
  assert.equal((await you("/api/chat", { text: "hello", chat: "nobody" })).status, 400);
});

test("a request that isn't readable, or too long, says so", async (t) => {
  const { you, project } = await open(t);
  const long = await you("/api/chat", { text: "x".repeat(900_000) });
  assert.equal(long.status, 413);
  assert.match(long.json.error, /too much text/);
  assert.equal((await you("/api/chat", ["not", "an", "object"])).status, 400);
  assert.deepEqual(project.messages(), []);
});

test("your message becomes a task, and you review what comes back", async (t) => {
  const { you, hub, project, where, get, said } = await open(t, { repo: true });
  const given = await you("/api/chat/task", { text: "Build the new page", to: "ada", files: ["pages/login.html"] });
  assert.equal(given.status, 200, given.text);
  const { taskId } = given.json;
  assert.match(said().content, /Files: pages\/login\.html/);
  assert.equal((await you("/api/chat/task", { text: "Build it", to: "nobody" })).status, 400);

  project.write("pages/login.html", "<h1>Login</h1>\n");
  git(project.root, "add", "pages/login.html");
  git(project.root, "commit", "-qm", "first delivery");
  const firstSha = git(project.root, "rev-parse", "HEAD");
  const work = { ...where, manifest: project.manifest() };
  const { deliveryId } = deliverAssignment({ ...work, agent: "ada", taskId, sha: firstSha, tests: { command: "npm test", result: "passed" } });
  hub.bus.syncFromDisk();
  const without = await you("/api/chat/decide", { id: deliveryId, accept: false, text: " " });
  assert.equal(without.status, 400);
  assert.match(without.json.error, /Write what should change/);

  assert.equal((await you("/api/chat/decide", { id: deliveryId, accept: false, text: "The title is missing." })).status, 200);
  let card = (await get("/api/chat")).json.items.find((i) => i.id === deliveryId);
  assert.equal(card.delivery.text, "You asked for changes");
  project.write("pages/login.html", "<title>Login</title><h1>Login</h1>\n");
  git(project.root, "add", "pages/login.html");
  git(project.root, "commit", "-qm", "second delivery");
  const secondSha = git(project.root, "rev-parse", "HEAD");
  const again = deliverAssignment({ ...work, agent: "ada", taskId, sha: secondSha, tests: { command: "npm test", result: "passed" } });
  hub.bus.syncFromDisk();
  await you("/api/chat/decide", { id: again.deliveryId, accept: true });
  card = (await get("/api/chat")).json.items.find((i) => i.id === again.deliveryId);
  assert.equal(card.delivery.text, "You accepted it");
  assert.equal((await you("/api/chat/decide", { id: "gone", accept: true })).status, 404);
});

test("you take a task back, and only one that is open", async (t) => {
  const { you, get } = await open(t);
  const { taskId } = (await you("/api/chat/task", { text: "Build the new page", to: "ada" })).json;
  const state = async () => (await get("/api/chat")).json.items.find((i) => i.taskId === taskId).states[0];
  assert.equal((await state()).open, true);
  assert.equal((await you("/api/chat/withdraw", { task: taskId, agent: "ada" })).status, 200);
  assert.deepEqual([(await state()).open, (await state()).text], [false, "Cancelled"]);
  const again = await you("/api/chat/withdraw", { task: taskId, agent: "ada" });
  assert.equal(again.status, 400);
  assert.match(again.json.error, /Ada has no open task T1/);
});

test("Allow opens the file an IDE asked for, and is your answer to it", async (t) => {
  const { you, get, as, where, project } = await open(t);
  const asked = as("ada", "The login text is in there.", { to: "human", type: "question", needs: ["docs/x.md"] });
  assert.equal((await get("/api/chat")).json.asks[0].kind, "files");
  assert.equal((await you("/api/chat/allow", { id: asked.id })).status, 200);
  assert.equal(isAllowed(allowedNow(where, "ada"), "docs/x.md"), true);
  const { asks, items } = (await get("/api/chat")).json;
  assert.deepEqual(asks, []);
  assert.deepEqual(items.find((i) => i.id === asked.id).states.map((s) => s.say), ["You answered"]);
  assert.match(project.messages().at(-1).content, /^Ada may edit docs\/x\.md for 60 minutes\.$/);
  const wrong = await you("/api/chat/allow", { id: project.messages().at(-1).id });
  assert.deepEqual([wrong.status, wrong.json.error], [400, "That message asks for no files."]);
});

test("a permission: a plain yes opens it once, and anything else you type keeps it closed", async (t) => {
  const { you, where, as } = await open(t);
  const asks = (key) => {
    const { permission } = openPermission(where, { agent: "ada", key, family: "app", tool: "start_app", title: "start the app", taskId: null });
    const card = as("ada", "May I use REA for this: start the app?", { to: "human", type: "question", options: [ANSWERS.once, ANSWERS.hour, ANSWERS.no], metadata: { kind: "permission", permission: permission.id } });
    return { permission: permission.id, card: card.id };
  };
  const answer = async (key, text) => {
    const { permission, card } = asks(key);
    await you("/api/chat", { text, chat: "everyone", replyTo: card });
    return readPermission(where, permission).state;
  };
  assert.equal(await answer("k1", ANSWERS.once), "once");
  assert.equal(await answer("k2", ANSWERS.no), "denied");
  assert.equal(await answer("k3", "Use the screenshots instead"), "unclear");
  assert.equal(await answer("k4", "Yes, but only the test version"), "unclear");
});

test("you change the team here, it counts at once, and you can undo it", async (t) => {
  const { you, project, get } = await open(t);
  const changed = await you("/api/team", { change: { lead: "ada", backup: null } });
  assert.equal(changed.status, 200, changed.text);
  assert.ok(changed.json.changed.length > 0);
  assert.equal(project.manifest().leadership.lead, "ada");
  assert.deepEqual((await you("/api/chat", { text: "And now?" })).json.to, ["ada"], "the next message goes to the new one");

  const { undo } = (await get("/api/team")).json;
  assert.match(undo.said, /Ada/);
  assert.equal((await you("/api/team", { undo: true })).status, 200);
  assert.equal(project.manifest().leadership.lead, "linus");

  const overlap = await you("/api/team", { change: { members: { ada: { owns: ["engine/**"] } } } });
  assert.equal(overlap.status, 400, "two IDEs never get the same files");
  assert.deepEqual(project.manifest().agents.ada.owns, ["pages/**"]);
  assert.equal((await you("/api/team", {})).status, 400);
});

test("somebody leads because of older settings: the page says so until you choose", async (t) => {
  const older = structuredClone(TEAM);
  older.agents.linus.role = "architect";
  const { you, project, get } = await open(t, { manifest: older });
  const team = async () => (({ lead, chosen, older: say }) => ({ lead, chosen, say }))((await get("/api/chat")).json.team);
  const before = await team();
  assert.deepEqual([before.lead, before.chosen], ["linus", false]);
  assert.match(before.say, /^Linus leads because of older settings\. You haven't chosen yet/);

  // Keeping the same one is a choice too.
  assert.deepEqual((await you("/api/team", { change: { lead: "linus" } })).json.changed, ["Linus stays the delegator."]);
  assert.equal(project.manifest().leadership.lead, "linus");
  assert.deepEqual(await team(), { lead: "linus", chosen: true, say: null });
});

test("pausing, and letting a stopped IDE go on", async (t) => {
  const { you, hub, project, where, get } = await open(t, { manifest: led({ supervision: { mode: "block" } }) });
  await you("/api/chat/pause", { agent: "ada", paused: true });
  await you("/api/chat/pause", { agent: "ada", paused: true });
  assert.ok(readPauses(where).agents.ada);
  await you("/api/chat/pause", { agent: "ada", paused: false });
  assert.ok(!readPauses(where).agents.ada);
  const notes = (await get("/api/chat")).json.items.filter((i) => i.kind === "note").map((i) => i.text);
  assert.deepEqual(notes, ["You paused the control for Ada.", "You switched the control on again for Ada."], "everybody sees it, once");
  assert.equal((await you("/api/chat/pause", { agent: "nobody", paused: true })).status, 400);

  correct({ ...where, manifest: project.manifest(), bus: hub.bus }, { by: "linus", agent: "ada", text: "Take the change in engine/ back.", hold: true });
  const before = (await get("/api/chat")).json.team.members.find((m) => m.name === "ada");
  assert.ok(before.held, "it is stopped");
  assert.equal((await you("/api/chat/release", { case: before.held, text: "It is fine this time." })).status, 200);
  assert.equal((await get("/api/chat")).json.team.members.find((m) => m.name === "ada").held, null);
});

test("naming a project file finds it by its words, and never one git ignores", async (t) => {
  const { get } = await open(t, { repo: true, files: { "pages/login.html": "x", "pages/logout.html": "x", "engine/login/check.mjs": "x", "[odd] name.txt": "x" } });
  const files = async (q) => (await get(`/api/chat/files?q=${encodeURIComponent(q)}`)).json.files;
  assert.deepEqual(await files("login"), ["pages/login.html", "engine/login/check.mjs"], "the file's own name counts first");
  assert.deepEqual(await files("engine check"), ["engine/login/check.mjs"]);
  assert.deepEqual(await files("[odd]"), ["[odd] name.txt"]);
  assert.deepEqual(await files("messages"), [], ".delegator/ is ignored");
});

test("what a delivery changed, from the commit it names", async (t) => {
  const { hub, project, where, get } = await open(t, { repo: true, files: { "pages/login.html": "<form>\n</form>\n" } });
  git(project.root, "checkout", "-qb", "feat/page");
  project.write("pages/login.html", "<form method=\"post\">\n</form>\n");
  project.write("pages/.env", "TOKEN=not-a-real-one\n");
  git(project.root, "add", "-A");
  git(project.root, "commit", "-qm", "page");
  const sha = git(project.root, "rev-parse", "HEAD");
  git(project.root, "checkout", "-q", "main");
  const work = { ...where, manifest: project.manifest() };
  assignTask({ ...work, sender: "linus", receiver: "ada", taskId: "PAGE-1", content: "The page" });
  const { deliveryId } = deliverAssignment({ ...work, agent: "ada", taskId: "PAGE-1", sha, tests: { command: "npm test", result: "passed" } });
  hub.bus.syncFromDisk();

  const res = await get(`/api/chat/changes?id=${deliveryId}`);
  assert.deepEqual([res.json.taskId, res.json.by, res.json.commit], ["PAGE-1", "Ada", sha.slice(0, 7)]);
  const files = Object.fromEntries(res.json.files.map((f) => [f.path, f]));
  assert.deepEqual([files["pages/login.html"].added, files["pages/login.html"].removed], [1, 1]);
  assert.deepEqual(files["pages/.env"].lines, [], "a file with passwords is named, not shown");
  assert.match(files["pages/.env"].unread, /passwords/);
  assert.doesNotMatch(res.text, /not-a-real-one/);

  const none = await get("/api/chat/changes?id=nothing");
  assert.equal(none.status, 404);
  assert.match(none.json.error, /names no commit/);
});

test("deleting every message is yours alone, and the history file goes too", async (t) => {
  const { you, hub, project, as } = await open(t);
  as("ada", "First");
  as("linus", "Second");
  assert.equal((await hub.call("POST", "/api/clear", {})).status, 403);
  assert.equal(project.messages().length, 2);
  assert.equal((await you("/api/clear", {})).status, 200);
  assert.deepEqual(project.messages(), []);
});

test("waking: Codex goes through SkyWake first, codex-app-server stays as closed-window reserve when allowed", async (t) => {
  const manifest = led();
  manifest.agents.codex = { role: "builder", branch: "main", owns: ["codex/**"] };
  const project = makeProject(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest };
  const started = [];
  const fake = Object.assign(new EventEmitter(), { closed: 0, startTurn: async (turn) => (started.push(turn), { turnId: "t1" }), close: async () => void fake.closed++ });
  const connect = () => fake;
  const openEngine = {
    skywakeFly: async (_c, { mode }) => ({ ok: true, sent: mode === "wake", flew: true, pointerFlown: true, way: "direct", detail: "Wake line left the box", tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: true }),
    skywakeStatus: async () => ({ ready: true }),
    skywakeFlights: () => ({ now: [], last: {} }),
    stopFlight: () => ({ stopped: 0 }),
    buildSafeWakeText: (who) => `[TheDelegator] Wake up ${who}. Call delegator_next with agent "${who}".`,
  };
  const closedEngine = {
    ...openEngine,
    skywakeFly: async () => ({ ok: false, sent: false, flew: false, pointerFlown: false, reason: "window_closed", detail: "No Codex window", way: null, tier: "skywake", system: "windows", systemLabel: "Windows", pc: "PC-TEST", windowOpen: false }),
  };

  await assert.rejects(wake(ctx, "ada", { connect, engine: openEngine }), /can't be woken from outside/);
  assert.equal(canWake(ctx, "codex"), true, "Codex follows Auto-Wake like all other IDEs");

  // SkyWake first when open; without start permission a closed window returns window_closed.
  const viaWindow = await wake(ctx, "codex", { connect, engine: openEngine });
  assert.equal(viaWindow.ok, true);
  assert.equal(viaWindow.tier, "skywake");
  assert.equal(started.length, 0);

  const closedNoPerm = await wake(ctx, "codex", { connect, engine: closedEngine });
  assert.equal(closedNoPerm.ok, false);
  assert.equal(closedNoPerm.reason, "window_closed");
  assert.equal(started.length, 0);

  // Manual only blocks waking.
  setWakeMode({ ...ctx, agent: "codex", mode: "off" });
  assert.equal(canWake(ctx, "codex"), false);
  await assert.rejects(wake(ctx, "codex", { connect, engine: openEngine }), /haven't allowed/);

  // With start permission granted: closed window falls back to codex-app-server and closes with the turn.
  grantConsent({ ...ctx, agent: "codex", connector: CODEX_CONNECTOR, threadId: "thread-1" });
  assert.equal(canWake(ctx, "codex"), true);
  const reserve = await wake(ctx, "codex", { connect, engine: closedEngine });
  assert.equal(reserve.ok, true);
  assert.equal(reserve.state, "sent");
  assert.equal(reserve.turnId, "t1");
  assert.equal(started[0].threadId, "thread-1");
  assert.match(started[0].text, /delegator_next/);
  fake.emit("turn_completed", { turnId: "t1" });
  assert.equal(fake.closed, 1, "the connection ends with the turn");
  await wake(ctx, "codex", { connect, engine: closedEngine });
  assert.equal(started.length, 2);
  fake.emit("exit");
});

test("the page's scripts load each other, and nothing else", () => {
  const seen = new Set();
  const follow = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const at = file === "mentions.mjs" ? join(UI, "..", "..", "lib", file) : join(UI, file);
    assert.ok(existsSync(at), file);
    for (const [, from] of readFileSync(at, "utf8").matchAll(/^import[^"]*"([^"]+)"/gm)) {
      assert.match(from, /^\.\/[\w-]+\.m?js$/, `${file} loads ${from}`);
      follow(from.slice(2));
    }
  };
  follow("chat.js");
  follow("details.js");
  follow("tokens.js");
  assert.ok(seen.has("home.js"), "chat.js loads the presentation overview screen");
  assert.ok(seen.size >= 10);
});

test("the logo routes to the presentation overview, and /api/chat reports the version", async (t) => {
  const { get } = await open(t);
  const view = (await get("/api/chat")).json;
  assert.match(String(view.version ?? ""), /^\d+\.\d+\.\d+/);
  const screens = readFileSync(join(UI, "chat-screens.js"), "utf8");
  assert.match(screens, /homeHref = ui\.section === "details" \? "\/#home" : "#home"/);
  assert.match(screens, /class: "mark"[\s\S]*href: homeHref/);
});

test("/api/chat and /api/blueprint report live REA engine status and member reaMode", async (t) => {
  const prev = process.env.DELEGATOR_REA_CMD;
  const mockPath = join(UI, "..", "..", "test", "page-mock-rea.tmp.mjs");
  const { writeFileSync, rmSync } = await import("node:fs");
  writeFileSync(
    mockPath,
    `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "rea-agents", version: "7.2.0-page" } } });
  else if (msg.method === "tools/list") send({ id: msg.id, result: { tools: [{ name: "inspect_web_page", annotations: { destructiveHint: false, idempotentHint: true }, _meta: { rea: { family: "web" } } }] } });
});\n`,
    "utf8",
  );
  process.env.DELEGATOR_REA_CMD = mockPath;
  t.after(() => {
    if (prev === undefined) delete process.env.DELEGATOR_REA_CMD;
    else process.env.DELEGATOR_REA_CMD = prev;
    rmSync(mockPath, { force: true });
  });
  const { get } = await open(t);
  const bp = (await get("/api/blueprint")).json;
  assert.equal(bp.reaEngine.available, true);
  assert.equal(bp.reaEngine.catalogCount, 1);
  const view = (await get("/api/chat")).json;
  assert.equal(view.team.reaEngine.available, true);
  assert.equal(view.team.reaEngine.catalogCount, 1);
  assert.ok(view.team.members.every((m) => m.reaMode === "Engine gateway" || m.reaMode === "Direct + engine"));
});

test("/api/chat attaches active-plan-scoped token usage summary without USD and stays none when empty", async (t) => {
  const { get, project, where } = await open(t);
  const emptyView = (await get("/api/chat")).json;
  assert.equal(emptyView.usageSummary.totalTokens, null);
  assert.equal(emptyView.usageSummary.coverage, "none");
  assert.equal(emptyView.usageSummary.samples, 0);
  assert.equal("usd" in emptyView.usageSummary, false);
  assert.equal("cost" in emptyView.usageSummary, false);

  const manifest = project.manifest();
  recordProjectUsage({
    ...where,
    manifest,
    sample: {
      sampleId: "pre-plan-1",
      agent: "ada",
      source: "api",
      scope: "turn",
      kind: "delta",
      ts: "2026-01-01T10:00:00.000Z",
      inputTokens: 900,
      outputTokens: 100,
    },
  });

  const mainPlan = writePlan(
    { ...where, manifest },
    { sender: "linus", for: "main", title: "Thermometer wave", phases: ["p1 Verify forecast", "p2 Closeout"] },
  );
  writePlan(
    { ...where, manifest },
    { sender: "linus", for: "ada", title: "Ada personal wave", phases: ["p1 Build widget", "p2 Run tests"] },
  );

  const afterStartIso = new Date(Date.parse(mainPlan.writtenAt) + 1000).toISOString();
  recordProjectUsage({
    ...where,
    manifest,
    sample: {
      sampleId: "active-plan-1",
      agent: "ada",
      source: "api",
      scope: "turn",
      kind: "delta",
      ts: afterStartIso,
      inputTokens: 300,
      outputTokens: 200,
    },
  });

  const activeView = (await get("/api/chat")).json;
  assert.equal(activeView.usageSummary.totalTokens, 500, "counts only usage since the active plan wave started");
  assert.equal(activeView.usageSummary.inputTokens, 300);
  assert.equal(activeView.usageSummary.outputTokens, 200);
  assert.equal(activeView.usageSummary.samples, 1);
  assert.equal(activeView.usageSummary.from, mainPlan.writtenAt);
  assert.ok(["partial", "complete"].includes(activeView.usageSummary.coverage));
  if (activeView.plans?.forecast) {
    assert.equal(activeView.plans.forecast.tokensSpent, 500);
  }
});

test("POST /api/chat applies human natural-language second-leader directives immediately without proposals", async (t) => {
  const { you, project } = await open(t);
  assert.equal(project.manifest().leadership.lead, "linus");
  assert.equal(project.manifest().leadership.secondLead ?? null, null);

  const inDirectChat = await you("/api/chat", { chat: "grace", text: "ahora tú serás el segundo leader" });
  assert.equal(inDirectChat.status, 200, inDirectChat.text);
  assert.equal(project.manifest().leadership.secondLead, "grace");

  const inEveryone = await you("/api/chat", { chat: "everyone", text: "@ada ahora tu eres el segundo lider" });
  assert.equal(inEveryone.status, 200, inEveryone.text);
  assert.equal(project.manifest().leadership.secondLead, "ada");

  const revoke = await you("/api/chat", { chat: "ada", text: "ya no eres el segundo leader" });
  assert.equal(revoke.status, 200, revoke.text);
  assert.equal(project.manifest().leadership.secondLead ?? null, null);
});

test("accepting a proposed IDE member (VSC) and reading /api/chat automatically share its official VS Code logo", async (t) => {
  const { you, get, where, project } = await open(t);
  const proposed = proposeTeamChange({
    ...where,
    by: "linus",
    reason: "Add VSC independent cross-reviewer",
    change: {
      members: {
        vsc: { label: "VSC", model: "grok", owns: [] },
      },
      reviewer: "vsc",
    },
  });

  const accepted = await you("/api/team", { proposal: proposed.id, accept: true });
  assert.equal(accepted.status, 200, accepted.text);

  const logoRes = await get("/logo/vsc");
  assert.equal(logoRes.status, 200, logoRes.text);
  assert.match(logoRes.headers["content-type"], /image\/svg\+xml/);

  const view = (await get("/api/chat")).json;
  const vsc = view.team.members.find((m) => m.name === "vsc");
  assert.ok(vsc);
  assert.equal(vsc.show, "VSC");
  assert.equal(vsc.logo, "/logo/vsc");

  // Also test automatic backfill when an existing member already in agents.manifest.json has no saved logo yet on disk.
  const booted = await open(t, {
    manifest: led({
      agents: {
        ...TEAM.agents,
        vscode2: { role: "reviewer", branch: "feat/vscode2", label: "VS Code", owns: [] },
      },
    }),
  });
  const afterBackfill = (await booted.get("/api/chat")).json;
  const vscode2 = afterBackfill.team.members.find((m) => m.name === "vscode2");
  assert.ok(vscode2);
  assert.equal(vscode2.logo, "/logo/vscode2");
});

test("SW20-04: POST /api/team/wake-mode, skywakeEngine + lastWake data, and /api/chat/wake dry-run", async (t) => {
  const manifest = led({
    agents: {
      ...TEAM.agents,
      opencode: { role: "builder", branch: "feat/opencode", ide: "opencode", label: "OpenCode", owns: ["oc/**"] },
    },
  });
  const { you, get, hub, project } = await open(t, { manifest });

  const refused = await hub.call("POST", "/api/team/wake-mode", { agent: "opencode", mode: "skywake" }, { as: "program" });
  assert.equal(refused.status, 403);

  // Default-on Auto-Wake: opencode starts with wake: true and wakeMode: "skywake" before any manual toggle.
  const initialChat = (await get("/api/chat")).json;
  const initialOc = initialChat.team.members.find((m) => m.name === "opencode");
  assert.equal(initialOc.wake, true);
  assert.equal(initialOc.wakeMode, "skywake");
  assert.equal(initialOc.lastWake, null, "no wake was recorded yet");
  const engine = initialChat.team.skywakeEngine;
  assert.equal(engine.version, "2.0", "/api/chat exposes the skywakeStatus() shape");
  assert.equal(typeof engine.system, "string");
  assert.equal(typeof engine.systemLabel, "string");
  assert.equal(typeof engine.pc, "string");
  assert.equal(typeof engine.display, "string");
  assert.equal(typeof engine.ready, "boolean");
  assert.ok(Array.isArray(engine.ways));
  assert.ok(Array.isArray(engine.missing));
  assert.equal(typeof engine.hubIsOld, "boolean", "hubIsOld is attached next to skywakeStatus()");
  assert.equal(engine.hubIsOld, false, "this hub loaded the current lib code");

  const teamJson = (await get("/api/team")).json;
  assert.equal(teamJson.skywakeEngine.version, "2.0", "/api/team exposes the same skywakeEngine status");
  assert.equal(typeof teamJson.skywakeEngine.hubIsOld, "boolean");

  // A recorded wake shows on the member as the honest object from docs/skywake.md, not a sentence.
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  const sentAt = new Date("2026-12-30T18:00:00.000Z").toISOString();
  const nextTryAt = new Date("2026-12-30T18:01:00.000Z").toISOString();
  writeWakeRecord(ctx, "opencode", {
    state: "sent",
    tier: "skywake",
    connector: "skywake",
    mode: "skywake",
    ide: "opencode",
    pc: "PC-PAGE",
    system: "windows",
    way: "front",
    reason: null,
    detail: "Wake line left the box",
    sentAt,
    verifiedAwakeAt: null,
    pointerFlown: true,
    nextTryAt,
  });
  const withWake = (await get("/api/chat")).json;
  const ocWithWake = withWake.team.members.find((m) => m.name === "opencode");
  assert.equal(ocWithWake.lastWake.state, "sent");
  assert.equal(ocWithWake.lastWake.reason, null);
  assert.equal(ocWithWake.lastWake.reasonSay, null);
  assert.equal(ocWithWake.lastWake.way, "front");
  assert.equal(ocWithWake.lastWake.pc, "PC-PAGE");
  assert.equal(ocWithWake.lastWake.system, "windows");
  assert.equal(ocWithWake.lastWake.pointerFlown, true);
  assert.equal(ocWithWake.lastWake.at, sentAt);
  assert.equal(ocWithWake.lastWake.nextTryAt, nextTryAt);
  assert.equal(ocWithWake.lastWakeTier, "skywake");

  const setPure = await you("/api/team/wake-mode", { agent: "opencode", mode: "pure-code" });
  assert.equal(setPure.status, 200, setPure.text);
  assert.equal(setPure.json.mode, "pure-code");
  assert.equal(setPure.json.autoStart, true);

  const setSky = await you("/api/team/wake-mode", { agent: "opencode", mode: "skywake" });
  assert.equal(setSky.status, 200, setSky.text);
  assert.equal(setSky.json.mode, "skywake");

  const chatJson = (await get("/api/chat")).json;
  const ocMember = chatJson.team.members.find((m) => m.name === "opencode");
  assert.equal(ocMember.wake, true);
  assert.equal(ocMember.wakeMode, "skywake");

  // dryRun only looks: nothing is written and the recorded lastWake stays sent.
  const dryWake = await you("/api/chat/wake", { agent: "opencode", dryRun: true });
  assert.equal(dryWake.status, 200, dryWake.text);
  assert.equal(dryWake.json.dryRun, true);
  assert.equal(dryWake.json.agent, "opencode");
  assert.equal(dryWake.json.wakeMode, "skywake");
  assert.equal(dryWake.json.state, "look");
  assert.equal(dryWake.json.sent, false);
  assert.equal((await get("/api/chat")).json.team.members.find((m) => m.name === "opencode").lastWake.state, "sent", "a look never changes the last wake");

  const setOff = await you("/api/team/wake-mode", { agent: "opencode", mode: "off" });
  assert.equal(setOff.status, 200);
  assert.equal(setOff.json.mode, "off");
  assert.equal(setOff.json.autoStart, false);
});

test("SW20-08: own-SkyWake switch is per IDE, separate from waking; StepCode is a known IDE", async (t) => {
  const manifest = led({
    agents: {
      ...TEAM.agents,
      opencode: { role: "builder", branch: "feat/opencode", ide: "opencode", label: "OpenCode", owns: ["oc/**"] },
      stepcode: { role: "builder", branch: "feat/stepcode", ide: "stepcode", owns: ["sc/**"] },
    },
  });
  const { you, get, hub, project } = await open(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir };
  let consent = readConsent(ctx);
  assert.equal(ownSkywakeOn(consent, "opencode"), true, "a fresh project has own SkyWake on");
  assert.equal(ownSkywakeOn(consent, "grace"), true);

  // Only the user on the page may switch it.
  const refused = await hub.call("POST", "/api/chat/skywake", { agent: "opencode", on: false }, { as: "program" });
  assert.equal(refused.status, 403);
  const off = await you("/api/chat/skywake", { agent: "opencode", on: false });
  assert.equal(off.status, 200, off.text);
  assert.equal(off.json.skywakeOwn, false);
  consent = readConsent(ctx);
  assert.equal(ownSkywakeOn(consent, "opencode"), false);
  assert.equal(ownSkywakeOn(consent, "grace"), true, "the switch is per IDE");
  assert.equal(readWakeMode(consent, "opencode"), "skywake", "switching own SkyWake off does not change the wake mode");

  let chat = (await get("/api/chat")).json;
  let oc = chat.team.members.find((m) => m.name === "opencode");
  assert.equal(oc.skywakeOwn, false);
  assert.equal(oc.wakeMode, "skywake");

  // Manual only stops waking; the own-SkyWake switch stays its own setting.
  const setOff = await you("/api/team/wake-mode", { agent: "opencode", mode: "off" });
  assert.equal(setOff.status, 200);
  consent = readConsent(ctx);
  assert.equal(readWakeMode(consent, "opencode"), "off");
  assert.equal(ownSkywakeOn(consent, "opencode"), false);
  const onAgain = await you("/api/chat/skywake", { agent: "opencode", on: true });
  assert.equal(onAgain.status, 200);
  assert.equal(onAgain.json.skywakeOwn, true);
  consent = readConsent(ctx);
  assert.equal(readWakeMode(consent, "opencode"), "off", "switching own SkyWake on does not re-enable waking");
  assert.equal(ownSkywakeOn(consent, "opencode"), true);

  // Bad input is refused cleanly.
  assert.equal((await you("/api/chat/skywake", { agent: "nobody", on: false })).status, 404);
  assert.equal((await you("/api/chat/skywake", { agent: "opencode", on: "yes" })).status, 400);

  // StepCode is a known IDE, and its own switch works like every other.
  assert.equal(IDES.stepcode.label, "StepCode");
  assert.deepEqual(IDES.stepcode.names, ["stepcode"]);
  assert.equal(ideOf("stepcode"), "stepcode");
  chat = (await get("/api/chat")).json;
  const step = chat.team.members.find((m) => m.name === "stepcode");
  assert.ok(step, "StepCode is in the team view");
  assert.equal(step.hookIde, "stepcode");
  const stepOff = await you("/api/chat/skywake", { agent: "stepcode", on: false });
  assert.equal(stepOff.json.skywakeOwn, false);
  assert.equal(ownSkywakeOn(readConsent(ctx), "stepcode"), false);
});

test("SW20-08: the page shows flights and last flights, stops one or all, and broadcasts a flight change within 2 seconds", async (t) => {
  const manifest = led({
    agents: {
      ...TEAM.agents,
      opencode: { role: "builder", branch: "feat/opencode", ide: "opencode", label: "OpenCode", owns: ["oc/**"] },
    },
  });
  const { you, get, project } = await open(t, { manifest });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  const calls = [];
  const page = createPage({ context: () => ctx, teamChanged() {}, broadcast: (d) => calls.push(d), heardFromHuman() {}, samples: () => ({}) });
  const stopFollow = page.follow();
  try {
    const flight = beginFlight(ctx, { key: "opencode", agent: "opencode", label: "OpenCode → Edge", colour: "#123456", program: "msedge", title: "Test form — Edge", why: "fill in the test form", pc: "PC-TEST", system: "windows" });
    assert.ok(flight?.flight);
    calls.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.ok(calls.some((d) => d.type === "skywake_flights"), "the open page is told about a starting flight within 2 seconds");

    let chat = (await get("/api/chat")).json;
    assert.equal(chat.team.skywakeFlights.length, 1, "team.skywakeFlights is the now list");
    assert.equal(chat.team.skywakeFlights[0].flight, flight.flight);
    assert.equal(chat.team.skywakeFlights[0].label, "OpenCode → Edge");
    const oc = chat.team.members.find((m) => m.name === "opencode");
    assert.equal(oc.skywakeOwn, true);
    assert.equal(oc.lastFlight, null, "no finished flight yet");

    // Stop one flight.
    const stop = await you("/api/chat/skywake", { stop: flight.flight });
    assert.equal(stop.status, 200, stop.text);
    assert.equal(stop.json.stopped, 1);
    assert.ok(existsSync(join(project.root, ".delegator", "supervision", "skywake", "stop", flight.flight)), "the stop file is written for the flight");
    endFlight(ctx, flight, { record: false });

    // A finished flight shows as lastFlight for its member, and its ending is broadcast too.
    const second = beginFlight(ctx, { key: "opencode", agent: "opencode", label: "OpenCode → Edge", colour: "#123456", program: "msedge", title: "Test form — Edge", why: "fill in the test form", pc: "PC-TEST", system: "windows" });
    endFlight(ctx, second, { ok: true, reason: null, detail: "filled the form" });
    calls.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.ok(calls.some((d) => d.type === "skywake_flights"), "ending a flight is broadcast too");
    chat = (await get("/api/chat")).json;
    const member = chat.team.members.find((m) => m.name === "opencode");
    assert.ok(member.lastFlight, "each member has its last flight");
    assert.equal(member.lastFlight.ok, true);
    assert.equal(member.lastFlight.why, "fill in the test form");
    assert.equal(member.lastFlight.reasonSay, null);

    // Stop all flights.
    const f3 = beginFlight(ctx, { key: "opencode", agent: "opencode", label: "OpenCode → Edge", colour: "#123456", program: "msedge", title: "A", why: "one", pc: "PC-TEST", system: "windows" });
    const f4 = beginFlight(ctx, { key: "grace", agent: "grace", label: "Cursor → Edge", colour: "#654321", program: "msedge", title: "B", why: "two", pc: "PC-TEST", system: "windows" });
    const all = await you("/api/chat/skywake", { stop: "all" });
    assert.equal(all.status, 200, all.text);
    assert.equal(all.json.stopped, 2);
    assert.equal(all.json.stop, "all");
    endFlight(ctx, f3, { record: false });
    endFlight(ctx, f4, { record: false });
  } finally {
    stopFollow();
  }
});

test("SW20-12: the chat asks connections() once and not the Team screen's diagnostics; a check saved after a warm view shows at once", async (t) => {
  const { get, as } = await open(t);
  const first = (await get("/api/chat")).json;
  assert.ok(first.team.members.length > 0);
  for (const m of first.team.members) {
    assert.equal("connection" in m, false, `${m.name}: the chat doesn't ask for Team-screen diagnostics`);
    assert.equal(typeof m.reaMode, "string", `${m.name}: reaMode still comes from the one connections() answer`);
  }
  const team = (await get("/api/team")).json;
  for (const m of first.team.members) {
    assert.ok(team.diagnostics[m.name], `${m.name}: /api/team carries the diagnostics`);
    assert.ok(team.tools[m.name].connection, `${m.name}: /api/team tools carry the connection`);
    assert.equal(team.tools[m.name].connection.wakeCapabilities.tier1.available, team.diagnostics[m.name].wakeCapabilities.tier1.available);
  }

  // A check saved after the checks folder was already read must show at once.
  const one = as("ada", "First answer.", { checked: { tool: "node --test one.mjs", source: "one.mjs", result: "1 passed" } });
  let view = (await get("/api/chat")).json;
  assert.match(JSON.stringify(view.items.find((i) => i.id === one.id)), /Checked one\.mjs/);
  const two = as("ada", "Second answer.", { checked: { tool: "node --test two.mjs", source: "two.mjs", result: "2 passed" } });
  view = (await get("/api/chat")).json;
  const item = view.items.find((i) => i.id === two.id);
  assert.ok(item, "the new answer is there");
  assert.match(JSON.stringify(item), /Checked two\.mjs/, "a check saved after a warm view shows at once");
});

test("SW20-08: a slow SkyWake status never holds GET /api/chat, and the open page hears the real one without asking again", async (t) => {
  const project = makeProject(t, { manifest: led() });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest(), bus: project.bus() };
  // A pretend core like the real one: the check takes 1.5s, wait:false answers
  // at once ("looking" the first time) and asks behind your back.
  const LOOKING = { version: "2.0", system: "windows", systemLabel: "Windows", pc: "PC-TEST", display: "windows", ready: false, ways: [], missing: [{ id: "looking", say: "SkyWake is looking at this PC.", fix: "Wait a moment." }] };
  const REAL = { ...LOOKING, ready: true, ways: ["direct"], missing: [] };
  let known = null;
  let asking = null;
  let slowDone = 0;
  const waits = [];
  const engine = {
    skywakeStatus({ fresh = false, wait = true } = {}) {
      waits.push(wait);
      if (wait) return new Promise((resolve) => setTimeout(() => ((slowDone++), (known = REAL), resolve(REAL)), 1500));
      if (!known && !asking) asking = new Promise((resolve) => setTimeout(() => ((known = REAL), (asking = null), resolve(REAL)), 300));
      return known ?? LOOKING;
    },
  };
  const announced = [];
  const page = createPage({ context: () => ctx, teamChanged() {}, broadcast: (d) => announced.push({ ...d, real: known?.ready === true }), heardFromHuman() {}, samples: () => ({}), engine });
  const stopFollow = page.follow();
  const get = async (path) => {
    let resolve;
    const done = new Promise((r) => (resolve = r));
    const res = {
      headersSent: false,
      writeHead(status) { this.status = status; this.headersSent = true; },
      end(chunk = "") { const text = String(chunk ?? ""); resolve({ status: this.status ?? 200, text, json: text ? JSON.parse(text) : null }); },
    };
    await page.handle({ method: "GET", headers: {}, url: path }, res, new URL(`http://127.0.0.1${path}`));
    return done;
  };
  try {
    // 1) The first GET /api/chat does not wait for the slow status check.
    const first = await get("/api/chat");
    assert.equal(first.status, 200, first.text);
    assert.equal(slowDone, 0, "GET /api/chat answered before the slow status check could finish");
    const looking = first.json.team.skywakeEngine;
    assert.equal(looking.ready, false);
    assert.equal(looking.missing[0].id, "looking");
    assert.equal(typeof looking.hubIsOld, "boolean");

    // 2) /api/team also asks without waiting.
    const team = await get("/api/team");
    assert.equal(team.status, 200, team.text);
    assert.equal(team.json.skywakeEngine.version, "2.0");
    assert.equal(slowDone, 0, "/api/team also answered before the slow status check could finish");

    // 3) Nobody asks the page again: the follower alone must announce the real
    //    status (its 500 ms snapshot is what makes an open page show it).
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !announced.some((d) => d.type === "skywake_engine" && d.real === true)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(announced.some((d) => d.type === "skywake_engine" && d.real === true), true, "the open page is told the real status changed, without asking again");
    const second = await get("/api/chat");
    assert.equal(second.json.team.skywakeEngine.ready, true, "the next look shows the real status");
    assert.equal(second.json.team.skywakeEngine.missing.length, 0);
    assert.equal(waits.includes(true), false, "neither route nor the follower ever waited for the slow status");
  } finally {
    stopFollow();
  }
});

test("UP19-01: page-only human profile updates via /api/team and /api/team/logo expose human on /api/team, /api/chat, and /logo/human", async (t) => {
  const { you, get, hub, project } = await open(t);

  // Programs cannot mutate the human profile.
  const refused = await hub.call("POST", "/api/team", { change: { human: { name: "Bot" } } }, { as: "program" });
  assert.equal(refused.status, 403);
  assert.equal(project.manifest().human, undefined);

  // Page sets name, role, and local avatar via /api/team.
  const saved = await you("/api/team", { change: { human: { name: "Maya", role: "Lead", logoSource: "/ui/mark.svg" } } });
  assert.equal(saved.status, 200, saved.text);

  const teamJson = (await get("/api/team")).json;
  assert.equal(teamJson.human.name, "Maya");
  assert.equal(teamJson.human.show, "Maya");
  assert.equal(teamJson.human.role, "Lead");
  assert.equal(teamJson.human.logo, "/logo/human");

  const chatJson = (await get("/api/chat")).json;
  assert.equal(chatJson.human.name, "Maya");
  assert.equal(chatJson.human.logo, "/logo/human");
  assert.equal(chatJson.team.human.show, "Maya");

  const avatar = await get("/logo/human");
  assert.equal(avatar.status, 200, avatar.text);
  assert.match(avatar.headers["content-type"], /image\/svg\+xml/);

  // /api/team/logo accepts human or the configured human name, and persists clear on empty url so GET /api/chat never re-copies it.
  const cleared = await you("/api/team/logo", { name: "human", url: "" });
  assert.equal(cleared.status, 200, cleared.text);
  assert.equal(cleared.json.name, "human");
  assert.equal(cleared.json.logo, null);
  assert.equal(project.manifest().human.logoSource, undefined, "clearing human avatar persists empty logoSource");
  assert.equal((await get("/logo/human")).status, 404);
  const afterClearChat = await get("/api/chat");
  assert.equal(afterClearChat.status, 200);
  assert.equal(afterClearChat.json.human.logo, null);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal((await get("/logo/human")).status, 404, "GET /logo/human stays 404 after GET /api/chat + 150ms");

  const refreshed = await you("/api/team/logo", { name: "Maya", url: "/ui/mark.svg" });
  assert.equal(refreshed.status, 200, refreshed.text);
  assert.equal(refreshed.json.name, "human");
  assert.equal(refreshed.json.logo, "/logo/human");
  assert.equal(project.manifest().human.logoSource, "/ui/mark.svg");
  assert.equal((await get("/logo/human")).status, 200);

  // Page undo after setting the avatar also clears /logo/human and stays 404 after GET /api/chat.
  const undone = await you("/api/team", { undo: true });
  assert.equal(undone.status, 200, undone.text);
  assert.equal(project.manifest().human.logoSource, undefined);
  await get("/api/chat");
  await new Promise((r) => setTimeout(r, 150));
  assert.equal((await get("/logo/human")).status, 404, "page undo clears cached /logo/human persistently");
});

test("CM-01: /api/chat/files and /api/chat/preview expose git-exact files, folders, and <=5MB raster previews while refusing private, ignored, SVG, HTML, >5MB, and traversal paths", async (t) => {
  const png1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const { get, project } = await open(t, {
    repo: true,
    files: {
      ".gitignore": "ignored.png\n",
      "pages/login.html": "<h1>Login</h1>\n",
      "pages/sub/form.mjs": "export const ok = true;\n",
      "assets/vector.svg": "<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>\n",
      ".env": "API_SECRET=never-expose\n",
      ".env.example": "API_SECRET=\n",
    },
  });
  const { writeFileSync } = await import("node:fs");
  mkdirSync(join(project.root, "assets"), { recursive: true });
  project.write(".gitignore", ".delegator/\nignored.png\n");
  writeFileSync(join(project.root, "assets", "diagram.png"), png1x1);
  writeFileSync(join(project.root, "assets", "huge.png"), Buffer.concat([png1x1, Buffer.alloc(5 * 1024 * 1024 + 16, 0)]));
  writeFileSync(join(project.root, "ignored.png"), png1x1);
  mkdirSync(join(project.root, ".delegator"), { recursive: true });
  writeFileSync(join(project.root, ".delegator", "internal.png"), png1x1);
  git(project.root, "add", "-f", ".env");

  const allRes = await get("/api/chat/files?q=");
  assert.equal(allRes.status, 200);
  assert.ok(Array.isArray(allRes.json.files), "keeps legacy files string array");
  assert.ok(Array.isArray(allRes.json.items), "returns rich items without hashing while typing");
  const paths = allRes.json.items.map((i) => i.path);
  assert.equal(paths.includes(".env"), false, "private .env excluded even when tracked");
  assert.equal(paths.includes("ignored.png"), false, "gitignored file excluded");
  assert.equal(paths.some((p) => p.startsWith(".delegator")), false, ".delegator/** excluded");
  assert.equal(paths.includes(".env.example"), true, ".env.example allowed");

  for (const item of allRes.json.items) {
    assert.equal(item.hash, null, "no sha256 computed while typing in /api/chat/files");
    assert.equal(item.source, "repo");
  }

  const folderRes = await get("/api/chat/files?q=pages&kind=folder");
  assert.equal(folderRes.status, 200);
  const byPath = Object.fromEntries(folderRes.json.items.map((i) => [i.path, i]));
  assert.equal(byPath["pages"]?.kind, "folder");
  assert.equal(byPath["pages"]?.fileCount, 2);
  assert.equal(byPath["pages"]?.previewUrl, null);
  assert.equal(byPath["pages/sub"]?.kind, "folder");
  assert.equal(byPath["pages/sub"]?.fileCount, 1);

  const imgRes = await get("/api/chat/files?q=&kind=image");
  assert.equal(imgRes.status, 200);
  const imgByPath = Object.fromEntries(imgRes.json.items.map((i) => [i.path, i]));
  assert.equal(imgByPath["assets/diagram.png"]?.kind, "image");
  assert.equal(imgByPath["assets/diagram.png"]?.previewUrl, "/api/chat/preview?path=assets%2Fdiagram.png");
  assert.equal(imgByPath["assets/huge.png"]?.previewUrl, null, ">5MB raster image has null previewUrl");
  assert.equal(imgByPath["assets/vector.svg"], undefined, "SVG is never listed as a raster image");

  const okPreview = await get("/api/chat/preview?path=assets%2Fdiagram.png");
  assert.equal(okPreview.status, 200);
  assert.equal(okPreview.headers["content-type"], "image/png");
  assert.equal(okPreview.headers["x-content-type-options"], "nosniff");
  assert.match(okPreview.headers["content-security-policy"] ?? "", /default-src 'none'/);

  for (const bad of [
    "assets/vector.svg",
    "pages/login.html",
    "assets/huge.png",
    ".env",
    "ignored.png",
    ".delegator/internal.png",
    "../outside.png",
    "ASSETS/diagram.png",
    "assets/diagram.png.",
  ]) {
    const res = await get(`/api/chat/preview?path=${encodeURIComponent(bad)}`);
    assert.notEqual(res.status, 200, `must refuse preview for ${bad}`);
  }
});

test("CM-01: single attachment builder hashes files <=25MB, hashes folders by sorted path:size without mtime, refuses non-indexed paths, and grants zero edit rights", async (t) => {
  const png1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const { you, hub, project, where, said } = await open(t, {
    repo: true,
    files: {
      "pages/login.html": "<h1>Login</h1>\n",
      "pages/sub/form.mjs": "export const ok = true;\n",
      ".env": "SECRET=1\n",
    },
  });
  const { writeFileSync, utimesSync } = await import("node:fs");
  const { judgeEdit } = await import("../lib/edit-rules.mjs");
  mkdirSync(join(project.root, "assets"), { recursive: true });
  project.write(".gitignore", ".delegator/\nignored.png\n");
  writeFileSync(join(project.root, "assets", "diagram.png"), png1x1);
  writeFileSync(join(project.root, "assets", "over25.bin"), Buffer.alloc(25 * 1024 * 1024 + 16, 0x61));

  const sent1 = await you("/api/chat", {
    text: "@ada inspect these",
    files: ["pages", "assets/diagram.png", "assets/over25.bin"],
  });
  assert.equal(sent1.status, 200, sent1.text);
  const att1 = Object.fromEntries((said().metadata.attachments ?? []).map((a) => [a.path, a]));
  assert.match(att1["pages"].id, /^repo_[0-9a-f]{16}$/);
  assert.equal(att1["pages"].kind, "folder");
  assert.equal(att1["pages"].fileCount, 2);
  assert.match(att1["pages"].hash, /^[0-9a-f]{64}$/);
  assert.match(att1["assets/diagram.png"].hash, /^[0-9a-f]{64}$/);
  assert.equal(att1["assets/diagram.png"].previewUrl, "/api/chat/preview?path=assets%2Fdiagram.png");
  assert.equal(att1["assets/over25.bin"].hash, null, "files >25MB omit sha256 hash");

  // Touching mtime without changing file sizes keeps folder hash identical.
  const future = new Date(Date.now() + 120_000);
  utimesSync(join(project.root, "pages", "login.html"), future, future);
  const sent2 = await you("/api/chat", { text: "@ada check folder again", files: ["pages"] });
  assert.equal(sent2.status, 200, sent2.text);
  assert.equal(said().metadata.attachments[0].hash, att1["pages"].hash, "folder hash ignores mtimeMs");

  // Naming a folder/file grants zero edit rights to an IDE outside its lane.
  const manifest = { ...project.manifest(), supervision: { mode: "block" } };
  const judged = judgeEdit({
    ...where,
    manifest,
    agent: "grace",
    paths: ["pages/login.html"],
  });
  assert.equal(judged.ok, false, "attaching a folder opens zero lane edit permissions");

  // Non-exact, private, or multi-IDE askFirst calls are refused.
  assert.equal((await you("/api/chat", { text: "@ada look", files: [".env"] })).status, 400);
  assert.equal((await you("/api/chat", { text: "@ada look", files: ["PAGES"] })).status, 400);
  const multiAsk = await you("/api/chat", { text: "@ada @grace plan this", askFirst: true });
  assert.equal(multiAsk.status, 400);
  assert.match(multiAsk.json.error, /Ask me first works with one IDE/i);
  void hub;
});

test("CM-01: /api/chat/allow and plain-yes reply to plan.id approve askFirst for that IDE alone, while 'yes, but...' keeps the lock", async (t) => {
  const { you, as, said, project } = await open(t);
  const { askFirstFor } = await import("../lib/threads.mjs");

  // 1) Plain-yes vs "yes, but..." feedback cycle on /api/chat
  const askRes = await you("/api/chat", { text: "@ada redesign the header", askFirst: true });
  assert.equal(askRes.status, 200, askRes.text);
  const askMsg = said();
  assert.equal(askMsg.metadata.askFirst, true);
  assert.equal(askFirstFor(project.messages(), "ada").length, 1);

  const plan1 = as("ada", "Plan v1: update header markup and styles.", { replyTo: askMsg.id });
  assert.equal(askFirstFor(project.messages(), "ada")[0].waitingOnUser, true);

  const feedback = await you("/api/chat", { text: "Yes, but keep the compact nav height.", replyTo: plan1.id });
  assert.equal(feedback.status, 200, feedback.text);
  assert.equal(said().metadata.approvedAskFirst, undefined, "qualified feedback does not approve askFirst");
  assert.deepEqual(feedback.json.to, ["ada"], "reply to plan.id addresses only that IDE, never the lead");
  assert.equal(askFirstFor(project.messages(), "ada")[0].waitingOnUser, false, "IDE owes revised plan");

  const plan2 = as("ada", "Plan v2: keep compact nav height and update markup.", { replyTo: said().id });
  assert.equal(askFirstFor(project.messages(), "ada")[0].plan.id, plan2.id);

  const plainYes = await you("/api/chat", { text: "dale!", replyTo: plan2.id });
  assert.equal(plainYes.status, 200, plainYes.text);
  assert.equal(said().metadata.approvedAskFirst, askMsg.id, "plain yes via answerMeans stamps approvedAskFirst");
  assert.deepEqual(plainYes.json.to, ["ada"]);
  assert.deepEqual(askFirstFor(project.messages(), "ada"), []);

  // 2) Button "Yes, go ahead" via POST /api/chat/allow { id: plan.id, askFirstId }
  const askRes2 = await you("/api/chat", { text: "@grace refactor footer", askFirst: true });
  assert.equal(askRes2.status, 200);
  const askMsg2 = said();
  const gracePlan = as("grace", "Footer plan: extract shared links.", { replyTo: askMsg2.id });

  const allowed = await you("/api/chat/allow", { id: gracePlan.id, askFirstId: askMsg2.id });
  assert.equal(allowed.status, 200, allowed.text);
  assert.equal(said().metadata.replyTo, gracePlan.id);
  assert.equal(said().metadata.approvedAskFirst, askMsg2.id);
  assert.deepEqual(askFirstFor(project.messages(), "grace"), []);
});

test("CM-01 E2E walk: askFirst with a folder exposes the folder in delegator_next and renderNext, and clicking 'Yes, go ahead' gives the IDE an actionable answer step", async (t) => {
  const { createMcpStdioHandler } = await import("../lib/mcp-stdio.mjs");
  const { renderNext } = await import("../lib/supervision-cli.mjs");
  const { you, get, hub, project, where } = await open(t, {
    repo: true,
    files: {
      "pages/login.html": "<h1>Login</h1>\n",
      "pages/sub/form.mjs": "export const ok = true;\n",
    },
  });
  const ide = createMcpStdioHandler({ ...where, manifest: project.manifest() });

  // 1) User sends Ask me first with a folder attachment ("pages") + file ("pages/login.html")
  const sent = await you("/api/chat", {
    text: "@ada make the login page blue",
    chat: "everyone",
    askFirst: true,
    files: ["pages", "pages/login.html"],
  });
  assert.equal(sent.status, 200, sent.text);

  // 2) delegator_next and CLI renderNext expose the folder attachment ("pages/ (2 files)") in message.files and "With it:"
  const step1 = await ide.callTool("delegator_next", { agent: "ada" });
  assert.equal(step1.step?.kind, "propose");
  assert.ok(step1.message?.files?.includes("pages/ (2 files)"), "delegator_next message.files includes folder count");
  assert.match(renderNext(step1), /With it: .*pages\/ \(2 files\)/, "CLI renderNext prints With it: folder attachment");

  // 3) Ada replies with her plan -> card hangs on plan.id
  await ide.callTool("delegator_reply", {
    agent: "ada",
    messageId: sent.json.id,
    text: "Plan: update login heading style and verify contrast.",
  });
  hub.bus.syncFromDisk();
  const cards = ((await get("/api/chat")).json.asks ?? []).filter((x) => x.kind === "ask-first");
  assert.equal(cards.length, 1);

  // 4) User clicks "Yes, go ahead" via POST /api/chat/allow -> Ada gets an actionable "answer" step on delegator_next!
  const clicked = await you("/api/chat/allow", { id: cards[0].id, askFirstId: cards[0].askFirstId });
  assert.equal(clicked.status, 200, clicked.text);
  const stepAfterYes = await ide.callTool("delegator_next", { agent: "ada" });
  assert.equal(stepAfterYes.step?.kind, "answer", "clicking Yes, go ahead wakes/prompts the IDE with an answer step instead of Nothing waits for you");
});

test("IM-01: GET /api/chat calls syncFromDisk so external cross-process messages appear immediately without waiting for poll", async (t) => {
  const { MessageBus } = await import("../lib/bus.mjs");
  const { you, get, where } = await open(t);
  const sent = await you("/api/chat", { text: "@ada quick status check", chat: "everyone" });
  assert.equal(sent.status, 200, sent.text);

  // Simulate another process (e.g. MCP stdio server) writing a reply straight to disk without calling hub.bus.syncFromDisk().
  const externalBus = new MessageBus({ storageDir: where.storageDir, persist: true, watch: false, load: false });
  externalBus.publish({
    sender: "ada",
    receiver: "human",
    role: "builder",
    type: "progress_report",
    content: "Immediate cross-process reply from external MCP process.",
    metadata: { chat: "everyone", replyTo: sent.json.id },
  });

  // Without waiting for fs.watch or the 2s poll, GET /api/chat must immediately surface the disk reply.
  const view = (await get("/api/chat")).json;
  const item = view.items.find((i) => i.id === sent.json.id);
  assert.equal(item?.states?.find((s) => s.who === "ada")?.state, "done", "GET /api/chat synced external disk reply immediately");
  assert.ok(view.items.some((i) => /Immediate cross-process reply/.test(i.text)), "reply message appears immediately on GET /api/chat");
});
