/**
 * TheDelegator Local Mission-Control Hub & Spectator Server
 *
 * Lightweight, zero-dependency HTTP + SSE server with live fs.watch hot-reload
 * for agents.manifest.json, cursors, tasks, and real-time token telemetry.
 *
 * Local only by default: it binds 127.0.0.1, answers only to its own Host and
 * Origin (see security.mjs), and runs no agent turns unless `allowTurns` is set.
 */

import { createServer } from "node:http";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { basename, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { MockAdapter } from "./adapters/mock.mjs";
import { routeMessage } from "./chat.mjs";
import { assertDisjoint } from "./lanes.mjs";
import { stillOwed } from "./obligations.mjs";
import { HUMAN, applyApproved, changeTeam, displayName, ideOf, isYourPage, joinTeam, rememberTeam, saveJoined, teamFilePath } from "./team.mjs";
import {
  buildBoardSnapshot,
  containsSecret,
  inspectAgentDiff,
  markAgentCursorRead,
  resolveArchitectName,
} from "./board.mjs";
import { buildTaskLedger, upsertTask } from "./tasks.mjs";
import { buildTelemetrySnapshot, recordHeartbeat, recordTelemetrySample, resolveTelemetryDir } from "./telemetry.mjs";
import { buildAttention } from "./assignments.mjs";
import { projectUsage, recordProjectUsage } from "./project-usage.mjs";
import { collectUsage } from "./usage-collector.mjs";
import { isLoopback } from "./security.mjs";
import { createPage } from "./page.mjs";
import { watchFolder } from "./store.mjs";
import { DEFAULT_HOST, SECURITY_HEADERS, createRequestGuard, urlFor } from "./security.mjs";
import { superviseOnce } from "./supervisor.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

// A project can have a report of its own: `report.local.mjs`, next to this file.
// Git leaves that file out, so most copies of TheDelegator run without one.
const LOCAL_REPORT = new URL("./report.local.mjs", import.meta.url);
const { createReport: localReport = null } = existsSync(LOCAL_REPORT) ? await import(LOCAL_REPORT.href) : {};

export const TURNS_DISABLED =
  "Agent turns are off on this hub. Restart it with --allow-turns to let the console start them. " +
  "A turn runs agent CLIs in your worktrees and spends the API keys in your environment.";

/**
 * @param {object} options
 * @param {object} options.orchestrator
 * @param {number} [options.port=4141]
 * @param {string} [options.host="127.0.0.1"] interface to listen on
 * @param {boolean} [options.allowTurns=false] let HTTP clients start agent turns
 * @param {object} [options.logCollector=null] optional read-only local IDE token log collector
 * @param {number} [options.superviseMs=30000] how often the supervisor looks while the hub runs
 * @param {Function|null} [options.createReport] a project's own report: from { root, project, usage } it makes
 *   { links, serves, handle, start, stop }, or null when the project isn't its own
 */
export function createBridgeServer({
  orchestrator,
  port = 4141,
  host = DEFAULT_HOST,
  allowTurns = false,
  logCollector = null,
  usageLogs = false,
  superviseMs = 30_000,
  createReport = localReport,
}) {
  let importer = null;
  let importState = null;
  const usageContext = () => ({repoRoot:orchestrator.repoRoot, manifest:orchestrator.manifest,
    storageDir:orchestrator.bus?.storageDir});
  function refreshImporter() {
    if (!importer) return;
    importer.terminate();
    importer = startImporter();
  }
  function startImporter() {
    importState = {pending:true};
    return collectUsage(usageContext(), state => {
      importState = state;
      if (Object.values(state.result).some(r => r.changed)) broadcast({type:"telemetry_updated"});
    });
  }
  const clients = new Set();
  const watchers = [];
  const timers = new Set();
  const uiDir = join(HERE, "..", "templates", "ui");
  const uiPath = join(uiDir, "index.html");
  let reporting = null;
  const listeningPort = () => server.address()?.port ?? port;
  let refuse = createRequestGuard({ host, port: listeningPort });

  // From here on, an edited team file can't make somebody the delegator.
  const teamContext = () => ({ repoRoot: orchestrator.repoRoot, storageDir: orchestrator.bus?.storageDir || null });
  const chatContext = () => ({ ...teamContext(), manifest: orchestrator.manifest, bus: orchestrator.bus });
  try {
    rememberTeam(teamContext());
    orchestrator.manifest = applyApproved(orchestrator.manifest, teamContext());
    orchestrator.architectName = resolveArchitectName(orchestrator.manifest);
  } catch (err) {
    console.warn(`[server] Could not read the approved team: ${err.message}`);
  }

  /** A change of team, from the page or from an accepted proposal, counts at once. */
  function teamChanged(manifest) {
    orchestrator.manifest = manifest;
    orchestrator.architectName = resolveArchitectName(manifest);
    broadcast({ type: "manifest_updated", architect: orchestrator.architectName });
  }

  /** Your page and what you can do on it. */
  const page = createPage({ context: chatContext, teamChanged, broadcast, heardFromHuman: () => orchestrator.heardFromHuman(), samples: () => logCollector?.collect() ?? {} });

  /** Late answers, edits in somebody else's files, a delegator that went silent: supervisor.mjs. */
  function superviseEvery(ms) {
    const timer = setInterval(() => {
      try {
        superviseOnce(chatContext());
      } catch (err) {
        console.warn(`[supervisor] ${err.message}`);
      }
    }, ms);
    timer.unref?.();
    timers.add(timer);
  }

  function broadcast(data) {
    const raw = `data: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) {
      res.write(raw);
    }
  }

  function debounce(fn, ms = 80) {
    let timer = null;
    return () => {
      if (timer) {
        clearTimeout(timer);
        timers.delete(timer);
      }
      timer = setTimeout(() => {
        timers.delete(timer);
        timer = null;
        fn();
      }, ms);
      timer.unref?.();
      timers.add(timer);
    };
  }

  function reloadManifestFromDisk() {
    const manifestPath = teamFilePath(orchestrator.repoRoot || "");
    if (!existsSync(manifestPath)) return false;
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || !parsed.agents || !parsed.defaultBranch) return false;
      if (assertDisjoint(parsed).length > 0) return false;
      orchestrator.manifest = applyApproved(parsed, teamContext());
      refreshImporter();
      orchestrator.architectName = resolveArchitectName(orchestrator.manifest);
      broadcast({ type: "manifest_updated", architect: orchestrator.architectName });
      return true;
    } catch {
      return false;
    }
  }

  // Hot-reload watchers for manifest, cursors, and telemetry (all unref'd & closed cleanly)
  function startHotWatchers() {
    const root = orchestrator.repoRoot;
    if (!root || !existsSync(root)) return;

    const onManifestChange = debounce(() => reloadManifestFromDisk(), 90);
    try {
      watchers.push(watchFolder(root, (_event, filename) => {
        if (!filename || String(filename) === "agents.manifest.json") onManifestChange();
      }));
    } catch {}

    const baseDelegator = orchestrator.bus?.storageDir
      ? dirname(orchestrator.bus.storageDir)
      : join(root, ".delegator");
    if (existsSync(baseDelegator)) {
      try {
        watchers.push(watchFolder(baseDelegator, (_event, filename) => {
          if (!filename || String(filename) === "agents.manifest.json") onManifestChange();
        }));
      } catch {}
    }
    const cursorsDir = join(baseDelegator, "cursors");
    const telemetryDir = resolveTelemetryDir(root, orchestrator.bus?.storageDir);

    if (existsSync(cursorsDir)) {
      const onCursorChange = debounce(() => broadcast({ type: "cursors_updated" }), 120);
      try {
        watchers.push(watchFolder(cursorsDir, onCursorChange));
      } catch {}
    }

    if (existsSync(telemetryDir)) {
      const onTelChange = debounce(() => broadcast({ type: "telemetry_updated" }), 120);
      try {
        watchers.push(watchFolder(telemetryDir, onTelChange));
      } catch {}
    }

    // Receipts, usage and start permissions change what the board may claim.
    // Created up front: a folder that does not exist yet cannot be watched.
    const onAssignments = debounce(() => broadcast({ type: "assignments_updated" }), 120);
    for (const dir of [join(baseDelegator, "receipts"), join(baseDelegator, "usage")]) {
      try {
        mkdirSync(dir, { recursive: true });
        watchers.push(watchFolder(dir, onAssignments));
      } catch {}
    }
    try {
      watchers.push(watchFolder(baseDelegator, (_event, filename) => {
        if (String(filename || "") === "consent.json") onAssignments();
      }));
    } catch {}
  }

  /** Through team.mjs, so it can be undone and everybody hears about it. */
  function removeMembers(names) {
    const members = Object.fromEntries(names.map((name) => [name, { remove: true }]));
    teamChanged(changeTeam({ ...teamContext(), change: { members }, via: "page", bus: orchestrator.bus }).manifest);
    broadcast({ type: "agent_added" });
  }

  const attentionView = () =>
    buildAttention({
      repoRoot: orchestrator.repoRoot,
      storageDir: orchestrator.bus?.storageDir || null,
      manifest: orchestrator.manifest || {},
      messages: orchestrator.bus.messages,
    });

  startHotWatchers();

  // Subscribe to bus and orchestrator events to broadcast via SSE
  orchestrator.bus.on("message", (msg) => {
    broadcast({ type: "message", payload: msg });
  });
  orchestrator.bus.on("clear", () => {
    broadcast({ type: "cleared" });
  });

  orchestrator.on("session:start", (data) => broadcast({ type: "status", status: "running", data }));
  orchestrator.on("session:paused", () => broadcast({ type: "status", status: "paused" }));
  orchestrator.on("session:completed", (data) => broadcast({ type: "status", status: "completed", data }));
  orchestrator.on("escalation", (data) => broadcast({ type: "status", status: "waiting_human", data }));

  const server = createServer(async (req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);

    // Before any route. The console is served from here, so it is
    // same-origin and needs no CORS; nothing else in a browser gets through.
    const refusal = refuse(req);
    if (refusal) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: refusal }));
      return;
    }

    // Routes match on the path alone; the Host header is not trusted with it.
    const url = new URL(req.url, "http://localhost");
    if (await page.handle(req, res, url)) return;

    if (req.method === "OPTIONS") {
      res.writeHead(204, { Allow: "GET, POST, DELETE, OPTIONS" });
      res.end();
      return;
    }

    // A project's own report exists only on its loopback hub.
    if (reporting?.serves(url.pathname)) return reporting.handle(req,res,url.pathname);

    // Serve HTML UI
    if (url.pathname === "/" || url.pathname === "/index.html") {
      if (existsSync(uiPath)) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(readFileSync(uiPath, "utf8"));
      } else {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("UI template not found");
      }
      return;
    }

    // Serve Static UI Assets (PNGs, SVGs, JPGs) from TheDelegator's own UI folder first
    if (url.pathname.endsWith(".png") || url.pathname.endsWith(".svg") || url.pathname.endsWith(".jpg")) {
      const safeName = basename(url.pathname);
      const candidates = [join(uiDir, safeName), join(orchestrator.repoRoot, "templates", "ui", safeName)];
      const assetPath = candidates.find(existsSync);
      if (assetPath) {
        const mime = safeName.endsWith(".svg")
          ? "image/svg+xml"
          : safeName.endsWith(".jpg")
            ? "image/jpeg"
            : "image/png";
        res.writeHead(200, { "Content-Type": mime, "Cache-Control": "public, max-age=3600" });
        res.end(readFileSync(assetPath));
        return;
      }
    }

    // SSE Stream
    if (url.pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.flushHeaders();
      clients.add(res);

      req.on("close", () => clients.delete(res));
      return;
    }

    // Get History (supports ?limit=, ?agent=, ?type=, ?since=)
    if (url.pathname === "/api/history" && req.method === "GET") {
      const limitParam = Number.parseInt(url.searchParams.get("limit") || "500", 10);
      const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 2000) : 500;
      const agent = url.searchParams.get("agent") || null;
      const type = url.searchParams.get("type") || null;
      const since = url.searchParams.get("since") || null;
      const history = orchestrator.bus.getHistory({ limit, agent, type, since });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(history));
      return;
    }

    // Get Status
    if (url.pathname === "/api/status" && req.method === "GET") {
      const architect = resolveArchitectName(orchestrator.manifest);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          version: 2,
          pid: process.pid,
          status: orchestrator.status,
          turnCount: orchestrator.turnCount,
          activeAgent: orchestrator.activeAgent,
          goal: orchestrator.currentGoal,
          architect,
          project: orchestrator.manifest?.project || null,
          integrationBranch: orchestrator.manifest?.integrationBranch || orchestrator.manifest?.defaultBranch || "main",
          agents: Object.keys(orchestrator.manifest?.agents || {}),
          turnsAllowed: allowTurns,
        }),
      );
      return;
    }

    // Get Full Live 4-Agent Mission Control Snapshot (git + mergeability + cursors + tasks + telemetry)
    if (url.pathname === "/api/board" && req.method === "GET") {
      const snapshot = buildBoardSnapshot({ orchestrator, logCollector });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ...snapshot, assignments: attentionView() }));
      return;
    }

    // Who works, who waits for the lead, who needs the owner — with proof.
    if (url.pathname === "/api/assignments" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(attentionView()));
      return;
    }

    // Get Live Performance & Token Telemetry
    if (url.pathname === "/api/telemetry" && req.method === "GET") {
      const snap = buildTelemetrySnapshot({
        repoRoot: orchestrator.repoRoot,
        storageDir: orchestrator.bus?.storageDir,
        agentNames: Object.keys(orchestrator.manifest?.agents || {}),
        extraSamplesByAgent: logCollector ? logCollector.collect() : {},
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(snap));
      return;
    }

    // Project measurements stay local, even when the spectator hub is shared.
    if (url.pathname === "/api/usage") {
      const respond = (status, body) => {
        res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(body));
      };
      if (!isLoopback(req.socket.remoteAddress)) return respond(403,{error:"Token numbers stay on the PC where TheDelegator runs."});
      if (req.method === "GET") {
        try {
          const summary = projectUsage({...usageContext(), messages:orchestrator.bus?.messages,
            from:url.searchParams.get("from"), to:url.searchParams.get("to")});
          // The chat calls the place of WorkBuddy "ZCode" after a handover. Here each of them has numbers of its own.
          const {agents:members={}} = orchestrator.manifest ?? {};
          const people = Object.fromEntries(summary.agents.map(({agent}) =>
            [agent,{show:displayName(agent,orchestrator.manifest),ide:ideOf(agent,members[agent])}]));
          return respond(200,{...summary,people,collector:importState,...(reporting ? {reporting:true,reports:reporting.links} : {})});
        } catch {
          return respond(400,{error:"Unable to compute usage. Check the date range and local records."});
        }
      }
      if (req.method !== "POST") return respond(405,{error:"Use GET or POST"});
      let body = "";
      req.setEncoding("utf8");
      req.on("data", chunk => { if (body.length <= 8192) body += chunk; });
      req.on("end", () => {
        if (body.length > 8192) return respond(413,{error:"Measurement too large"});
        try {
          const input = JSON.parse(body);
          const result = recordProjectUsage({...usageContext(),sample:{...input,source:"api"}});
          if (result.recorded) broadcast({type:"telemetry_updated"});
          respond(200,result);
        } catch { respond(400,{error:"Invalid usage sample"}); }
      });
      return;
    }

    // Record Numeric Token Telemetry Sample
    if (url.pathname === "/api/telemetry" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        try {
          const sample = JSON.parse(body || "{}");
          const record = recordTelemetrySample({
            repoRoot: orchestrator.repoRoot,
            storageDir: orchestrator.bus?.storageDir,
            sample,
          });
          broadcast({ type: "telemetry_updated", payload: record });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, record }));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    // Record Live Agent Heartbeat
    if (url.pathname === "/api/heartbeat" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        try {
          const hb = JSON.parse(body || "{}");
          const entry = recordHeartbeat({
            repoRoot: orchestrator.repoRoot,
            storageDir: orchestrator.bus?.storageDir,
            heartbeat: hb,
          });
          broadcast({ type: "heartbeat", payload: entry });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, heartbeat: entry }));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    // Structured Task Ledger (GET / POST)
    if (url.pathname === "/api/tasks" && req.method === "GET") {
      const ledger = buildTaskLedger({
        repoRoot: orchestrator.repoRoot,
        storageDir: orchestrator.bus?.storageDir,
        messages: orchestrator.bus.getHistory({ limit: 1000 }),
        agentNames: Object.keys(orchestrator.manifest?.agents || {}),
        architectName: resolveArchitectName(orchestrator.manifest),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(ledger));
      return;
    }

    if (url.pathname === "/api/tasks" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        try {
          const patch = JSON.parse(body || "{}");
          const task = upsertTask({
            repoRoot: orchestrator.repoRoot,
            storageDir: orchestrator.bus?.storageDir,
            patch,
          });
          broadcast({ type: "tasks_updated", payload: task });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, task }));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    // Mark an agent/human inbox cursor read so Web Console & CLI stay synced
    if (url.pathname === "/api/cursors/read" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        try {
          const { agent } = JSON.parse(body || "{}");
          const updated = markAgentCursorRead({
            repoRoot: orchestrator.repoRoot,
            storageDir: orchestrator.bus?.storageDir,
            // The page reads for you. An agent's inbox is only read by the agent.
            agentName: isYourPage(req) ? HUMAN : agent || HUMAN,
          });
          broadcast({ type: "cursors_updated", payload: updated });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, ...updated }));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    // Get Agents List & Configurations
    if (url.pathname === "/api/agents" && req.method === "GET") {
      const architect = resolveArchitectName(orchestrator.manifest);
      const shared = orchestrator.manifest?.shared || { owner: architect, paths: ["package.json", "docs/**"] };
      const agents = orchestrator.manifest?.agents || {};

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ shared, architect, agents }));
      return;
    }

    // Add or Update Agent / IDE
    if (url.pathname === "/api/agents" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        try {
          const provided = JSON.parse(body || "{}");
          const { name } = provided;
          if (!name || !String(name).trim()) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Missing agent name" }));
            return;
          }
          if (!orchestrator.manifest.agents) orchestrator.manifest.agents = {};

          // Joining gives nobody a lead, and joining again changes nothing you set.
          let arrival;
          try {
            arrival = joinTeam(orchestrator.manifest, provided);
          } catch (err) {
            if (!err.conflicts) throw err;
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message, conflicts: err.conflicts }));
            return;
          }
          const { name: cleanName, agent: newAgentObj, kept } = arrival;
          orchestrator.manifest.agents[cleanName] = newAgentObj;
          try {
            saveJoined({ repoRoot: orchestrator.repoRoot, manifest: orchestrator.manifest, name: cleanName, agent: newAgentObj });
          } catch (err) {
            console.warn(`[server] Could not write manifest file: ${err.message}`);
          }

          try {
            orchestrator.registerAdapter(
              cleanName,
              new MockAdapter({ name: cleanName, role: newAgentObj.role, manifest: orchestrator.manifest }),
            );
          } catch {}

          broadcast({ type: "agent_added", name: cleanName, agent: newAgentObj });

          const notes = kept.length ? [`Your ${kept.join(" and ")} stay as the user set them. Ask in the chat to change them.`] : [];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, name: cleanName, agent: newAgentObj, notes }));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    // Taking somebody out of the team is your call, so it must come from the page.
    if (
      (url.pathname === "/api/agents" && req.method === "DELETE") ||
      (url.pathname === "/api/agents/reset" && req.method === "POST")
    ) {
      if (!isYourPage(req)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Only the user changes the team: on the Team screen, or with `delegator team` in their terminal." }));
        return;
      }
    }

    // Delete a specific agent / IDE
    if (url.pathname === "/api/agents" && req.method === "DELETE") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        try {
          const { name } = JSON.parse(body || "{}");
          const queryName = url.searchParams.get("name") || name;
          if (!queryName) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Missing agent name to delete" }));
            return;
          }
          const cleanName = String(queryName).trim().toLowerCase();
          if (orchestrator.manifest.agents?.[cleanName]) {
            removeMembers([cleanName]);
          }

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, deleted: cleanName }));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    // Reset all registered agents
    if (url.pathname === "/api/agents/reset" && req.method === "POST") {
      try {
        removeMembers(Object.keys(orchestrator.manifest.agents ?? {}));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, agents: {} }));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    // Post Message (from Human Supervisor or Named Agent/Boss)
    if (url.pathname === "/api/message" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(body || "{}");
          const { content } = parsed;

          if (!content || !String(content).trim()) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Missing content" }));
            return;
          }
          if (containsSecret(content)) {
            res.writeHead(422, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: "Message looks like it contains a secret (API key, token or database URL); refused.",
              }),
            );
            return;
          }
          // One path for every message: who it is for, who answers, and tasks
          // and verdicts that count. On the page you always sign as yourself.
          const sent = routeMessage(chatContext(), parsed, { by: isYourPage(req) ? "page" : "agent" });
          sent.note ??= stillOwed(chatContext(), sent.message) ?? undefined;
          if (sent.message?.sender === HUMAN) orchestrator.heardFromHuman();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, ...sent }));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    // Pause
    if (url.pathname === "/api/pause" && req.method === "POST") {
      orchestrator.pause();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, status: orchestrator.status }));
      return;
    }

    // Git Diff Inspector (supports ?agent=<name> and ?commit=<sha>)
    if (url.pathname === "/api/diff" && req.method === "GET") {
      const agentName = url.searchParams.get("agent") || null;
      const commit = url.searchParams.get("commit") || null;
      const payload = inspectAgentDiff({ orchestrator, agentName, commit });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }

    // Taskplan / Team README reader
    if (url.pathname === "/api/taskplan" && req.method === "GET") {
      const candidates = [
        join(orchestrator.repoRoot, "taskplan.md"),
        join(orchestrator.repoRoot, ".delegator", "README.md"),
        join(orchestrator.repoRoot, "DELEGATION-PROMPT.md"),
      ];
      const found = candidates.find(existsSync);
      const content = found ? readFileSync(found, "utf8") : "";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ content, source: found ? basename(found) : null }));
      return;
    }

    // Trigger autonomous turn. Opt-in via --allow-turns.
    if (url.pathname === "/api/trigger-turn" && req.method === "POST") {
      if (!allowTurns) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: TURNS_DISABLED, turnsAllowed: false }));
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const { goal = "Review current workspace and implement next pending task", worker = null } = JSON.parse(
            body || "{}",
          );
          if (orchestrator.status !== "running") {
            orchestrator.start({ goal, initialWorker: worker }).catch((err) => {
              console.error("[bridge] turn error:", err.message);
            });
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, status: orchestrator.status }));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    // Clear history. It is gone after this, so only you do it, on your page.
    if (url.pathname === "/api/clear" && req.method === "POST") {
      if (!isYourPage(req)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Only the user deletes the messages, on the page." }));
        return;
      }
      orchestrator.bus.clear();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true }));
      return;
    }

    // 404 Fallback
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });

  return {
    server,
    reloadManifestFromDisk,
    /** Resolves with the URL the console is reachable at; rejects if the port is taken. */
    listen: (customPort = port, customHost = host) =>
      new Promise((resolve, reject) => {
        refuse = createRequestGuard({ host: customHost, port: listeningPort });
        server.once("error", reject);
        server.listen(customPort, customHost, () => {
          server.off("error", reject);
          if (createReport && isLoopback(customHost) && orchestrator.repoRoot) {
            reporting = createReport({root:orchestrator.repoRoot, project:orchestrator.manifest?.project,
              usage:()=>projectUsage({...usageContext(),messages:orchestrator.bus?.messages})});
            reporting?.start();
          }
          if (usageLogs && isLoopback(customHost)) importer = startImporter();
          superviseEvery(superviseMs);
          watchers.push({ close: page.follow() });
          resolve(urlFor(server.address()));
        });
      }),
    close: () =>
      new Promise((resolve) => {
        reporting?.stop();
        importer?.terminate();
        importer = null;
        for (const w of watchers) {
          try {
            w.close();
          } catch {}
        }
        watchers.length = 0;
        for (const t of timers) clearTimeout(t);
        timers.clear();
        for (const res of clients) res.end();
        clients.clear();
        server.close(() => resolve());
        server.closeIdleConnections?.();
      }),
  };
}
