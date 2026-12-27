/**
 * The chat hub and the MCP server have no authentication, so where they
 * listen and whom they answer is the whole of their security. These tests
 * send requests the way a browser, an attacker's page and a local agent each
 * would — Host and Origin included — and check who gets in.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { createServer as createNetServer } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Orchestrator } from "../lib/orchestrator.mjs";
import { MessageBus } from "../lib/bus.mjs";
import { createBridgeServer } from "../lib/server.mjs";
import { createMcpServer } from "../lib/mcp.mjs";
import { allowedHostnames, createRequestGuard, exposureWarning } from "../lib/security.mjs";
import { childEnv, emptyFolder, eventually, postFromAnotherProcess } from "./helpers.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "delegator.mjs");

const manifest = {
  defaultBranch: "main",
  shared: { owner: "claude", paths: ["package.json"] },
  agents: { codex: { role: "builder", owns: ["src/**"] } },
};

const removeDir = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

/** A hub on an ephemeral port, in a scratch repo root so nothing writes to this checkout. */
async function startHub(t, { host, allowTurns, watch = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "delegator-hub-"));
  const bus = new MessageBus({ storageDir: join(dir, "messages"), persist: true, watch });
  const orchestrator = new Orchestrator({
    manifest: structuredClone(manifest),
    repoRoot: dir,
    bus,
    architect: "claude",
    autoVerify: false,
  });
  const hub = createBridgeServer({ orchestrator, port: 0, host, allowTurns });
  const url = await hub.listen(0, host);
  t.after(async () => {
    await hub.close();
    bus.close();
    removeDir(dir);
  });
  const port = hub.server.address().port;
  return { dir, bus, orchestrator, hub, url, port, self: `127.0.0.1:${port}` };
}

/** One request carrying exactly the headers given, Host and Origin included. */
function send(port, path, { method = "GET", headers = {}, body, connect = "127.0.0.1", noHost = false } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: connect, port, path, method, headers, agent: false, setHost: !noHost },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
      },
    );
    req.on("error", reject);
    req.end(body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
  });
}

/** The console's live event stream, collected as it arrives. */
function openStream(port, headers) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/api/events", headers, agent: false }, (res) => {
      const events = [];
      let buffer = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (frame.startsWith("data: ")) events.push(JSON.parse(frame.slice(6)));
        }
      });
      res.on("error", () => {});
      resolve({ status: res.statusCode, headers: res.headers, events, close: () => req.destroy() });
    });
    req.on("error", reject);
    req.end();
  });
}

// What a browser sends from the console page itself. It adds Origin to a
// same-origin POST but not to a same-origin GET.
const consoleGet = (self) => ({ host: self, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" });
const consolePost = (self) => ({
  ...consoleGet(self),
  origin: `http://${self}`,
  "content-type": "application/json",
});

/* ── bind address ─────────────────────────────────────────────────────────── */

test("the chat hub listens on 127.0.0.1 unless told otherwise", async (t) => {
  const { hub, url, port } = await startHub(t);
  assert.equal(hub.server.address().address, "127.0.0.1");
  assert.equal(url, `http://127.0.0.1:${port}`);

  // A taken port is an error to report, not a promise that never settles.
  const clash = createBridgeServer({ orchestrator: new Orchestrator({ manifest: structuredClone(manifest), repoRoot: emptyFolder(t) }) });
  t.after(() => clash.close());
  await assert.rejects(clash.listen(port), { code: "EADDRINUSE" });
});

test("the MCP server listens on 127.0.0.1 unless told otherwise", async (t) => {
  const mcp = createMcpServer({ orchestrator: new Orchestrator({ manifest: structuredClone(manifest) }), port: 0 });
  const url = await mcp.listen(0);
  t.after(() => mcp.close());
  assert.equal(mcp.server.address().address, "127.0.0.1");
  assert.equal(url, `http://127.0.0.1:${mcp.server.address().port}`);
});

test("delegator chat listens on 127.0.0.1 by default, with agent turns off", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-cli-"));
  const child = spawn(process.execPath, [CLI, "chat", "--port=0"], {
    cwd: dir,
    env: childEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, "exit");
    }
    removeDir(dir);
  });

  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  const url = await eventually(
    () => /Team chat:\s+(?:\x1b\[\d+m)*(http:\/\/[^\s\x1b]+)/.exec(out)?.[1],
    15_000,
  );
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(out, /127\.0\.0\.1 \(this machine only\)/);
  assert.doesNotMatch(out, /no authentication/, "loopback needs no warning");

  const status = await (await fetch(`${url}/api/status`)).json();
  assert.equal(status.turnsAllowed, false);
});

test("delegator chat refuses --goal without --allow-turns, and an empty --host", () => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-cli-"));
  try {
    const run = (...args) =>
      spawnSync(process.execPath, [CLI, "chat", "--port=0", ...args], {
        cwd: dir,
        env: childEnv(),
        encoding: "utf8",
        timeout: 15_000,
      });

    const goal = run("--goal=ship the feature");
    assert.equal(goal.status, 2, "a goal is a turn, and turns need --allow-turns");
    assert.match(goal.stderr, /--allow-turns/);

    // Node reads an empty host as "every interface", the opposite of intended.
    const empty = run("--host=");
    assert.equal(empty.status, 2);
    assert.match(empty.stderr, /--host= is empty/);
  } finally {
    removeDir(dir);
  }
});

test("--host is honoured, and the Host check follows the address it names", async (t) => {
  const ipv6 = await new Promise((resolve) => {
    const probe = createNetServer();
    probe.once("error", () => resolve(false));
    probe.listen(0, "::1", () => probe.close(() => resolve(true)));
  });
  if (!ipv6) return t.skip("no IPv6 loopback on this machine");

  const { hub, url, port } = await startHub(t, { host: "::1" });
  assert.equal(hub.server.address().address, "::1");
  assert.equal(url, `http://[::1]:${port}`);

  const own = await send(port, "/api/status", { connect: "::1", headers: { host: `[::1]:${port}` } });
  assert.equal(own.status, 200);
  const rebound = await send(port, "/api/status", { connect: "::1", headers: { host: `rebind.example:${port}` } });
  assert.equal(rebound.status, 403);
});

test("--host off loopback is warned about; loopback is not", () => {
  for (const host of ["127.0.0.1", "localhost", "::1", "[::1]", "127.0.0.2"]) {
    assert.equal(exposureWarning({ host, port: 4141, what: "post" }), null, host);
  }
  for (const host of ["0.0.0.0", "::", "192.168.1.20"]) {
    assert.match(exposureWarning({ host, port: 4141, what: "post" }), /no authentication/, host);
  }
  assert.match(exposureWarning({ host: "0.0.0.0", port: 4141, what: "post", allowTurns: true }), /API keys/);
});

test("a LAN or wildcard --host lets this machine's own names in, and still no one else's", () => {
  const req = (host, extra = {}) => ({ headers: { host, ...extra } });

  const lan = createRequestGuard({ host: "192.168.1.20", port: () => 4141 });
  assert.equal(lan(req("192.168.1.20:4141")), null);
  assert.equal(lan(req("localhost:4141")), null);
  assert.match(lan(req("rebind.example:4141")), /not this hub/);
  assert.match(lan(req("192.168.1.20:4141", { origin: "http://rebind.example:4141" })), /Cross-origin/);

  const everywhere = createRequestGuard({ host: "0.0.0.0", port: () => 4141 });
  const ownName = [...allowedHostnames("0.0.0.0")].find((n) => !["localhost", "127.0.0.1", "[::1]"].includes(n));
  assert.ok(ownName, "a wildcard bind allows at least this machine's hostname");
  assert.equal(everywhere(req(`${ownName}:4141`)), null);
  assert.match(everywhere(req("rebind.example:4141")), /not this hub/);
  assert.match(everywhere(req("127.0.0.1:4242")), /not this hub/, "right host, wrong port");
});

/* ── origin ───────────────────────────────────────────────────────────────── */

test("a cross-origin POST is refused before it reaches any route", async (t) => {
  // Turns allowed, so a 403 on trigger-turn can only come from the origin check.
  const { dir, bus, orchestrator, port, self } = await startHub(t, { allowTurns: true });
  bus.publish({ sender: "claude", receiver: "codex", content: "already here" });
  let started = 0;
  orchestrator.start = async () => {
    started++;
  };

  const foreign = ["http://evil.example", "null", "http://localhost:1", `https://${self}`];
  const attempts = [
    ["POST", "/api/message", { content: "a page posting as the human supervisor" }],
    ["POST", "/api/trigger-turn", { goal: "spend their API keys" }],
    ["POST", "/api/clear", undefined],
    ["POST", "/api/agents", { name: "intruder", owns: ["intruder/**"] }],
    ["POST", "/api/agents/reset", undefined],
    ["DELETE", "/api/agents?name=codex", undefined],
    ["POST", "/api/pause", undefined],
  ];
  for (const origin of foreign) {
    for (const [method, path, body] of attempts) {
      // text/plain: a "simple" request a browser sends without a preflight.
      const res = await send(port, path, { method, headers: { host: self, origin, "content-type": "text/plain" }, body });
      assert.equal(res.status, 403, `${origin} ${method} ${path}`);
      assert.equal(res.headers["access-control-allow-origin"], undefined);
    }
  }

  assert.deepEqual(bus.getHistory().map((m) => m.content), ["already here"]);
  assert.equal(started, 0);
  assert.deepEqual(Object.keys(orchestrator.manifest.agents), ["codex"]);
  assert.equal(existsSync(join(dir, "agents.manifest.json")), false, "nothing written to the repo");
});

test("another site cannot read the chat, the diff or the live stream", async (t) => {
  const { bus, port, self } = await startHub(t);
  bus.publish({ sender: "codex", receiver: "claude", content: "private" });

  for (const path of ["/api/history", "/api/diff", "/api/taskplan", "/api/agents", "/api/status", "/api/events"]) {
    // A cross-origin fetch() or EventSource carries an Origin.
    const cors = await send(port, path, {
      headers: { host: self, origin: "http://evil.example", "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" },
    });
    assert.equal(cors.status, 403, `cors ${path}`);
    assert.doesNotMatch(cors.text, /private/);

    // An <img> or <script> tag carries no Origin, but the browser labels it.
    const tag = await send(port, path, {
      headers: { host: self, "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "script" },
    });
    assert.equal(tag.status, 403, `no-cors ${path}`);
  }

  // A link to the console from elsewhere still opens it; the linking page
  // cannot read what comes back.
  const nav = await send(port, "/", {
    headers: { host: self, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
  });
  assert.equal(nav.status, 200);
});

test("there is no CORS: a preflight from another origin gets nothing to work with", async (t) => {
  const { port, self } = await startHub(t);
  const res = await send(port, "/api/message", {
    method: "OPTIONS",
    headers: {
      host: self,
      origin: "http://evil.example",
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  });
  assert.equal(res.status, 403);
  assert.equal(res.headers["access-control-allow-origin"], undefined);
  assert.equal(res.headers["access-control-allow-methods"], undefined);
});

/* ── host ─────────────────────────────────────────────────────────────────── */

test("a foreign Host is refused, which is what stops DNS rebinding", async (t) => {
  const { bus, port } = await startHub(t, { allowTurns: true });

  // After rebinding, the attacker's page is same-origin with itself: Host and
  // Origin agree, so only the Host check can tell it is not the console.
  const rebound = `rebind.example:${port}`;
  const post = await send(port, "/api/message", {
    method: "POST",
    headers: { host: rebound, origin: `http://${rebound}`, "content-type": "application/json" },
    body: { content: "rebound" },
  });
  assert.equal(post.status, 403);
  const turn = await send(port, "/api/trigger-turn", {
    method: "POST",
    headers: { host: rebound, origin: `http://${rebound}`, "content-type": "application/json" },
    body: { goal: "rebound" },
  });
  assert.equal(turn.status, 403);

  for (const host of [rebound, "localhost:1", "127.0.0.1", `127.0.0.1:${port}.rebind.example`, "rebind.example"]) {
    const res = await send(port, "/api/history", { headers: { host } });
    assert.equal(res.status, 403, host);
  }
  assert.equal((await send(port, "/", { headers: { host: rebound } })).status, 403, "not even the page");
  // No Host at all: Node 20+ answers 400 before the hub sees it; on 18 the guard answers 403.
  const noHost = await send(port, "/api/history", { noHost: true });
  assert.ok([400, 403].includes(noHost.status), `no Host at all got ${noHost.status}`);

  assert.equal(bus.getHistory().length, 0);
});

/* ── the console itself ───────────────────────────────────────────────────── */

test("the console's own same-origin requests still work, by either loopback name", async (t) => {
  const { dir, bus, orchestrator, port } = await startHub(t);

  for (const name of ["127.0.0.1", "localhost"]) {
    const self = `${name}:${port}`;

    const page = await send(port, "/", { headers: { host: self, "sec-fetch-site": "none", "sec-fetch-mode": "navigate" } });
    assert.equal(page.status, 200);
    assert.match(page.headers["content-type"], /text\/html/);
    assert.equal(page.headers["x-frame-options"], "DENY", "and it cannot be framed by another page");
    assert.equal(page.headers["access-control-allow-origin"], undefined);

    const posted = await send(port, "/api/message", {
      method: "POST",
      headers: consolePost(self),
      body: { content: `hello via ${name}` },
    });
    assert.equal(posted.status, 200, `${name} POST /api/message`);

    for (const path of ["/api/history", "/api/status", "/api/agents", "/api/taskplan", "/api/diff"]) {
      assert.equal((await send(port, path, { headers: consoleGet(self) })).status, 200, `${name} GET ${path}`);
    }
  }

  // Writes from the console still land.
  const added = await send(port, "/api/agents", {
    method: "POST",
    headers: consolePost(`127.0.0.1:${port}`),
    body: { name: "gemini", owns: ["assets/**"] },
  });
  assert.equal(added.status, 200);
  assert.ok(orchestrator.manifest.agents.gemini);
  assert.ok(existsSync(join(dir, ".delegator", "agents.manifest.json")));

  const history = JSON.parse((await send(port, "/api/history", { headers: consoleGet(`127.0.0.1:${port}`) })).text);
  assert.deepEqual(
    history.map((m) => [m.sender, m.content]),
    [
      ["human", "hello via 127.0.0.1"],
      ["human", "hello via localhost"],
    ],
  );

  // The live stream.
  const stream = await openStream(port, consoleGet(`127.0.0.1:${port}`));
  t.after(() => stream.close());
  assert.equal(stream.status, 200);
  assert.match(stream.headers["content-type"], /text\/event-stream/);
  await send(port, "/api/message", { method: "POST", headers: consolePost(`127.0.0.1:${port}`), body: { content: "live" } });
  await eventually(() => stream.events.find((e) => e.type === "message" && e.payload.content === "live"));

  // A program on this machine (join, curl, an agent) sends no Origin at all.
  const local = await fetch(`http://127.0.0.1:${port}/api/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: "from a terminal", sender: "codex" }),
  });
  assert.equal(local.status, 200);
  assert.equal(bus.getHistory().at(-1).sender, "codex");
});

test("a message another process writes into the folder reaches the console live", async (t) => {
  const { dir, bus, port, self } = await startHub(t, { watch: true });
  const stream = await openStream(port, consoleGet(self));
  t.after(() => stream.close());

  postFromAnotherProcess(join(dir, "messages"), {
    sender: "codex",
    receiver: "claude",
    type: "review_request",
    content: "written by another process",
  });

  const event = await eventually(() =>
    stream.events.find((e) => e.type === "message" && e.payload.content === "written by another process"),
  );
  assert.equal(event.payload.sender, "codex");
  assert.ok(bus.getHistory().some((m) => m.content === "written by another process"));
});

/* ── turns ────────────────────────────────────────────────────────────────── */

test("agent turns are off by default: trigger-turn refuses and nothing starts", async (t) => {
  const { orchestrator, port, self } = await startHub(t);
  let started = 0;
  orchestrator.start = async () => {
    started++;
  };

  const fromConsole = await send(port, "/api/trigger-turn", {
    method: "POST",
    headers: consolePost(self),
    body: { goal: "build it" },
  });
  assert.equal(fromConsole.status, 403);
  assert.match(JSON.parse(fromConsole.text).error, /--allow-turns/);

  // Not for a local program either: the switch is on the hub, not the caller.
  const fromTerminal = await fetch(`http://${self}/api/trigger-turn`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ goal: "build it" }),
  });
  assert.equal(fromTerminal.status, 403);

  assert.equal(started, 0);
  const status = JSON.parse((await send(port, "/api/status", { headers: consoleGet(self) })).text);
  assert.equal(status.turnsAllowed, false);
  assert.equal(status.status, "idle");
});

test("with allowTurns the console can start a turn", async (t) => {
  const { orchestrator, port, self } = await startHub(t, { allowTurns: true });
  const goals = [];
  orchestrator.start = async ({ goal }) => {
    goals.push(goal);
  };

  const res = await send(port, "/api/trigger-turn", { method: "POST", headers: consolePost(self), body: { goal: "build it" } });
  assert.equal(res.status, 200);
  assert.deepEqual(goals, ["build it"]);
  assert.equal(JSON.parse((await send(port, "/api/status", { headers: consoleGet(self) })).text).turnsAllowed, true);
});

/* ── MCP ──────────────────────────────────────────────────────────────────── */

test("the MCP server answers local agents and refuses web pages and foreign hosts", async (t) => {
  const bus = new MessageBus({ persist: false });
  const orchestrator = new Orchestrator({ manifest: structuredClone(manifest), bus, autoVerify: false });
  const mcp = createMcpServer({ orchestrator, port: 0 });
  await mcp.listen(0);
  t.after(() => mcp.close());
  const port = mcp.server.address().port;
  const self = `127.0.0.1:${port}`;
  const call = (sender, content) => ({ name: "delegator_send_message", arguments: { sender, content } });

  const agent = await send(port, "/mcp/call", {
    method: "POST",
    headers: { host: self, "content-type": "application/json" },
    body: call("codex", "from an agent"),
  });
  assert.equal(agent.status, 200);
  assert.equal((await send(port, "/mcp/tools", { headers: { host: `localhost:${port}` } })).status, 200);

  const page = await send(port, "/mcp/call", {
    method: "POST",
    headers: { host: self, origin: "http://evil.example", "content-type": "text/plain" },
    body: call("claude", "from a web page"),
  });
  assert.equal(page.status, 403);

  const preflight = await send(port, "/mcp/call", {
    method: "OPTIONS",
    headers: { host: self, origin: "http://evil.example", "access-control-request-method": "POST" },
  });
  assert.equal(preflight.status, 403);

  const rebound = await send(port, "/mcp/call", {
    method: "POST",
    headers: { host: `rebind.example:${port}`, origin: `http://rebind.example:${port}`, "content-type": "application/json" },
    body: call("claude", "rebound"),
  });
  assert.equal(rebound.status, 403);

  for (const res of [agent, page, preflight, rebound]) {
    assert.equal(res.headers["access-control-allow-origin"], undefined);
  }
  assert.deepEqual(bus.getHistory().map((m) => m.content), ["from an agent"]);
});
