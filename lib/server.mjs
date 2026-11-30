/**
 * TheDelegator Local Live Chat & Spectator Server
 *
 * Lightweight, zero-dependency HTTP + SSE server.
 *
 * Local only by default: it binds 127.0.0.1, answers only to its own Host and
 * Origin (see security.mjs), and runs no agent turns unless `allowTurns` is
 * set, because a turn spawns agent CLIs and spends API keys.
 */

import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { basename, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { MockAdapter } from "./adapters/mock.mjs";
import { globsOverlap } from "./lanes.mjs";
import { MESSAGE_TYPES } from "./protocol.mjs";
import {
  buildBoardSnapshot,
  containsSecret,
  inspectAgentDiff,
  markAgentCursorRead,
  resolveArchitectName,
} from "./board.mjs";
import { DEFAULT_HOST, SECURITY_HEADERS, createRequestGuard, urlFor } from "./security.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const VALID_TYPES = new Set(Object.values(MESSAGE_TYPES));

export const TURNS_DISABLED =
  "Agent turns are off on this hub. Restart it with --allow-turns to let the console start them. " +
  "A turn runs agent CLIs in your worktrees and spends the API keys in your environment.";

/**
 * @param {object} options
 * @param {object} options.orchestrator
 * @param {number} [options.port=4141]
 * @param {string} [options.host="127.0.0.1"] interface to listen on
 * @param {boolean} [options.allowTurns=false] let HTTP clients start agent turns
 */
export function createBridgeServer({ orchestrator, port = 4141, host = DEFAULT_HOST, allowTurns = false }) {
  const clients = new Set();
  const uiDir = join(HERE, "..", "templates", "ui");
  const uiPath = join(uiDir, "index.html");
  const listeningPort = () => server.address()?.port ?? port;
  let refuse = createRequestGuard({ host, port: listeningPort });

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

  function broadcast(data) {
    const raw = `data: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) {
      res.write(raw);
    }
  }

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

    if (req.method === "OPTIONS") {
      res.writeHead(204, { Allow: "GET, POST, DELETE, OPTIONS" });
      res.end();
      return;
    }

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
      const candidates = [
        join(uiDir, safeName),
        join(orchestrator.repoRoot, "templates", "ui", safeName),
      ];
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
      // Send the headers now. Node holds them until the first write, which
      // left the console's EventSource connecting until someone posted.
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

    // Get Full Live 4-Agent Board Snapshot (git worktrees + cursors + pending reviews)
    if (url.pathname === "/api/board" && req.method === "GET") {
      const snapshot = buildBoardSnapshot({ orchestrator });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(snapshot));
      return;
    }

    // Mark an agent/human inbox cursor read so Web Console & CLI inbox.mjs stay synced
    if (url.pathname === "/api/cursors/read" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        try {
          const { agent } = JSON.parse(body || "{}");
          const updated = markAgentCursorRead({
            repoRoot: orchestrator.repoRoot,
            storageDir: orchestrator.bus?.storageDir,
            agentName: agent || resolveArchitectName(orchestrator.manifest),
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
          const { name, role = "builder", branch, owns = [], worktree } = provided;
          if (!name || !name.trim()) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Missing agent name" }));
            return;
          }
          const cleanName = name.trim().toLowerCase();
          if (!orchestrator.manifest.agents) orchestrator.manifest.agents = {};

          const laneArray = Array.isArray(owns)
            ? owns
            : typeof owns === "string"
              ? owns
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean)
              : [`src/${cleanName}/**`];

          // Merge, never clobber.
          const existing = orchestrator.manifest.agents[cleanName] ?? {};
          const newAgentObj = {
            ...existing,
            role: provided.role || existing.role || role,
            branch: branch || existing.branch || `feat/${cleanName}`,
            owns: laneArray.length ? laneArray : existing.owns ?? [`src/${cleanName}/**`],
            title: provided.title || existing.title || `${name} Agent`,
            color: provided.color || existing.color || "blue",
            icon: provided.icon || existing.icon || "🤖",
            ...(worktree !== undefined ? { worktree } : {}),
          };

          // Self-registration must not break lane disjointness.
          const clash = [];
          for (const [other, a] of Object.entries(orchestrator.manifest.agents)) {
            if (other === cleanName) continue;
            for (const mine of newAgentObj.owns) {
              for (const theirs of a.owns ?? []) {
                if (globsOverlap(mine, theirs)) clash.push(`"${mine}" overlaps ${other}'s "${theirs}"`);
              }
            }
          }
          if (clash.length) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: "Lane overlaps an agent already registered. Lanes must be disjoint.",
                conflicts: clash,
              }),
            );
            return;
          }

          orchestrator.manifest.agents[cleanName] = newAgentObj;
          if (newAgentObj.role === "architect" && orchestrator.manifest.shared) {
            orchestrator.manifest.shared.owner = cleanName;
            orchestrator.architectName = cleanName;
          }

          // Save manifest to disk so it persists permanently
          const manifestFilePath = join(orchestrator.repoRoot, "agents.manifest.json");
          try {
            writeFileSync(manifestFilePath, JSON.stringify(orchestrator.manifest, null, 2), "utf8");
          } catch (err) {
            console.warn(`[server] Could not write manifest file: ${err.message}`);
          }

          // Register adapter in orchestrator
          try {
            orchestrator.registerAdapter(
              cleanName,
              new MockAdapter({ name: cleanName, role: newAgentObj.role, manifest: orchestrator.manifest }),
            );
          } catch {}

          broadcast({ type: "agent_added", name: cleanName, agent: newAgentObj });

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, name: cleanName, agent: newAgentObj }));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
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
          const cleanName = queryName.trim().toLowerCase();
          if (orchestrator.manifest.agents && orchestrator.manifest.agents[cleanName]) {
            delete orchestrator.manifest.agents[cleanName];

            const manifestFilePath = join(orchestrator.repoRoot, "agents.manifest.json");
            try {
              writeFileSync(manifestFilePath, JSON.stringify(orchestrator.manifest, null, 2), "utf8");
            } catch (err) {
              console.warn(`[server] Could not write manifest file: ${err.message}`);
            }

            broadcast({ type: "agent_added" });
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
      orchestrator.manifest.agents = {};
      const manifestFilePath = join(orchestrator.repoRoot, "agents.manifest.json");
      try {
        writeFileSync(manifestFilePath, JSON.stringify(orchestrator.manifest, null, 2), "utf8");
      } catch (err) {
        console.warn(`[server] Could not write manifest file: ${err.message}`);
      }
      broadcast({ type: "agent_added" });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, agents: {} }));
      return;
    }

    // Post Message (from Human Supervisor or Named Agent/Boss)
    if (url.pathname === "/api/message" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(body || "{}");
          const { content, sender, type, branch, commit, metadata } = parsed;
          const target = parsed.receiver ?? parsed.target ?? null;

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
          if (type && !VALID_TYPES.has(type)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `Invalid message type '${type}'` }));
            return;
          }

          const mergedMeta = {
            ...(metadata && typeof metadata === "object" ? metadata : {}),
            ...(branch ? { branch: String(branch).trim() } : {}),
            ...(commit ? { commit: String(commit).trim() } : {}),
          };

          // A named sender speaks as itself; anything else (or "human") is the human supervisor.
          const cleanSender = sender ? String(sender).trim().toLowerCase() : "";
          const msg =
            cleanSender && cleanSender !== "human"
              ? orchestrator.injectAgentMessage(cleanSender, content, target, { type, metadata: mergedMeta })
              : orchestrator.injectHumanMessage(content, target, { type, metadata: mergedMeta });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, message: msg }));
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

    // Trigger autonomous turn. Opt-in: a turn runs agent CLIs and spends API
    // keys, which a hub opened only to watch the chat should never do.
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

    // Clear history
    if (url.pathname === "/api/clear" && req.method === "POST") {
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
    /** Resolves with the URL the console is reachable at; rejects if the port is taken. */
    listen: (customPort = port, customHost = host) =>
      new Promise((resolve, reject) => {
        refuse = createRequestGuard({ host: customHost, port: listeningPort });
        server.once("error", reject);
        server.listen(customPort, customHost, () => {
          server.off("error", reject);
          resolve(urlFor(server.address()));
        });
      }),
    close: () =>
      new Promise((resolve) => {
        // Event streams never end on their own, and server.close() waits for them.
        for (const res of clients) res.end();
        clients.clear();
        server.close(() => resolve());
        server.closeIdleConnections?.();
      }),
  };
}
