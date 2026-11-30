/**
 * TheDelegator Model Context Protocol (MCP) Server
 *
 * Exposes tools for Antigravity, Codex, Claude Code, DeepSeek, and Cursor to connect
 * autonomously to the live chat room, inspect the 4-agent board, receive tasks, and report diffs.
 *
 * Local only by default, under the same rules as the chat hub (security.mjs).
 */

import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { findViolations, globsOverlap } from "./lanes.mjs";
import { MESSAGE_TYPES, ROLES } from "./protocol.mjs";
import { buildBoardSnapshot, containsSecret, markAgentCursorRead } from "./board.mjs";
import { DEFAULT_HOST, SECURITY_HEADERS, createRequestGuard, urlFor } from "./security.mjs";

const ALL_MESSAGE_TYPES = Object.values(MESSAGE_TYPES);

/**
 * @param {object} options
 * @param {object} options.orchestrator
 * @param {number} [options.port=4142]
 * @param {string} [options.host="127.0.0.1"] interface to listen on
 */
export function createMcpServer({ orchestrator, port = 4142, host = DEFAULT_HOST }) {
  const listeningPort = () => server.address()?.port ?? port;
  let refuse = createRequestGuard({ host, port: listeningPort });

  const tools = [
    {
      name: "delegator_connect",
      description: "Connect this agent/IDE to TheDelegator live chat hub and register assigned lane paths.",
      inputSchema: {
        type: "object",
        properties: {
          agentName: { type: "string", description: "Name of the agent/IDE (e.g. 'antigravity', 'codex', 'claude', 'deepseek')" },
          role: { type: "string", enum: ["builder", "architect", "triage", "media"], default: "builder" },
          branch: { type: "string", description: "Active worktree git branch" },
          lanePaths: { type: "array", items: { type: "string" }, description: "Glob paths owned by this agent" },
        },
        required: ["agentName"],
      },
    },
    {
      name: "delegator_send_message",
      description: "Send a task assignment, review decision, spec, progress report, question, or review request to the team.",
      inputSchema: {
        type: "object",
        properties: {
          sender: { type: "string", description: "Your agent name" },
          receiver: { type: "string", description: "Target agent (e.g. 'antigravity', 'codex', 'claude', 'deepseek', 'all')", default: "all" },
          type: { type: "string", enum: ALL_MESSAGE_TYPES, default: "progress_report" },
          content: { type: "string", description: "Markdown message content or report" },
          branch: { type: "string", description: "Optional git branch name" },
          commit: { type: "string", description: "Optional commit SHA" },
        },
        required: ["sender", "content"],
      },
    },
    {
      name: "delegator_get_messages",
      description: "Get recent conversation history and instructions, optionally filtered by agent or type.",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "number", default: 25 },
          agent: { type: "string", description: "Optional agent filter (messages sent by or addressed to this agent)" },
          type: { type: "string", enum: ALL_MESSAGE_TYPES, description: "Optional message type filter" },
          since: { type: "string", description: "Optional ISO timestamp filter" },
        },
      },
    },
    {
      name: "delegator_board_status",
      description: "Get the complete live board snapshot: every agent's git branch/HEAD/ahead count, inbox unread cursors, active task, and pending reviews.",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    {
      name: "delegator_mark_read",
      description: "Advance an agent's inbox cursor (.delegator/cursors/<agent>.json) to the latest message.",
      inputSchema: {
        type: "object",
        properties: {
          agentName: { type: "string", description: "Agent name whose inbox should be marked read" },
        },
        required: ["agentName"],
      },
    },
    {
      name: "delegator_check_lane",
      description: "Verify that all changed files in the working directory stay strictly inside this agent's assigned lane.",
      inputSchema: {
        type: "object",
        properties: {
          agentName: { type: "string", description: "Your agent name" },
          changedFiles: { type: "array", items: { type: "string" }, description: "List of modified file paths" },
        },
        required: ["agentName", "changedFiles"],
      },
    },
  ];

  async function handleToolCall(name, args) {
    if (name === "delegator_connect") {
      const { agentName, role = "builder", branch, lanePaths = [] } = args;
      const cleanName = String(agentName || "").trim().toLowerCase();
      if (!cleanName) throw new Error("Missing agentName");
      if (!orchestrator.manifest.agents) orchestrator.manifest.agents = {};

      const existing = orchestrator.manifest.agents[cleanName] ?? {};
      const nextOwns = lanePaths.length ? lanePaths : existing.owns ?? [`src/${cleanName}/**`];

      for (const [other, a] of Object.entries(orchestrator.manifest.agents)) {
        if (other === cleanName) continue;
        for (const mine of nextOwns) {
          for (const theirs of a.owns ?? []) {
            if (globsOverlap(mine, theirs)) {
              throw new Error(`Lane "${mine}" overlaps ${other}'s "${theirs}". Lanes must be disjoint.`);
            }
          }
        }
      }

      orchestrator.manifest.agents[cleanName] = {
        ...existing,
        role: role || existing.role || "builder",
        branch: branch || existing.branch || `feat/${cleanName}`,
        owns: nextOwns,
        title: existing.title || `${cleanName.toUpperCase()} Agent`,
      };

      if (orchestrator.repoRoot) {
        try {
          writeFileSync(join(orchestrator.repoRoot, "agents.manifest.json"), JSON.stringify(orchestrator.manifest, null, 2), "utf8");
        } catch {}
      }

      return { success: true, message: `Connected as ${cleanName}`, manifest: orchestrator.manifest.agents[cleanName] };
    }

    if (name === "delegator_send_message") {
      const { sender, receiver = "all", type = MESSAGE_TYPES.PROGRESS_REPORT, content, branch, commit } = args;
      if (containsSecret(content)) {
        throw new Error("Refused: message appears to contain a secret (key, token or database URL).");
      }
      const cleanSender = String(sender || "").trim().toLowerCase();
      const known = orchestrator.manifest?.agents?.[cleanSender];
      const role = known?.role || (cleanSender === "human" ? ROLES.SUPERVISOR : ROLES.BUILDER);
      const metadata = {};
      if (branch) metadata.branch = branch;
      if (commit) metadata.commit = commit;

      const msg = orchestrator.bus.publish({
        sender: cleanSender || sender,
        receiver: String(receiver || "all").toLowerCase(),
        role,
        type,
        content,
        metadata,
      });
      return { success: true, messageId: msg.id, timestamp: msg.timestamp };
    }

    if (name === "delegator_get_messages") {
      const { limit = 25, agent = null, type = null, since = null } = args;
      const history = orchestrator.bus.getHistory({ limit, agent, type, since });
      return { messages: history };
    }

    if (name === "delegator_board_status") {
      return buildBoardSnapshot({ orchestrator });
    }

    if (name === "delegator_mark_read") {
      return markAgentCursorRead({
        repoRoot: orchestrator.repoRoot,
        storageDir: orchestrator.bus?.storageDir,
        agentName: args.agentName,
      });
    }

    if (name === "delegator_check_lane") {
      const { agentName, changedFiles } = args;
      const { violations, unclaimed } = findViolations(changedFiles, agentName, orchestrator.manifest);
      return {
        passed: violations.length === 0,
        violations,
        unclaimed,
        summary: violations.length === 0 ? "Lane check PASSED" : `Violations: ${violations.map((v) => v.path).join(", ")}`,
      };
    }

    throw new Error(`Unknown tool '${name}'`);
  }

  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);

    // Agents call this from their own processes and send no Origin. A web
    // page does, and gets nothing: no CORS, and no foreign Host either.
    const refusal = refuse(req);
    if (refusal) {
      res.writeHead(403);
      res.end(JSON.stringify({ error: refusal }));
      return;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, { Allow: "GET, POST, OPTIONS" });
      res.end();
      return;
    }

    const url = new URL(req.url, "http://localhost");

    if (url.pathname === "/mcp/tools" && req.method === "GET") {
      res.writeHead(200);
      res.end(JSON.stringify({ tools }));
      return;
    }

    if (url.pathname === "/mcp/call" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", async () => {
        try {
          const { name, arguments: args } = JSON.parse(body || "{}");
          const result = await handleToolCall(name, args || {});
          res.writeHead(200);
          res.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }] }));
        } catch (err) {
          res.writeHead(400);
          res.end(JSON.stringify({ isError: true, content: [{ type: "text", text: err.message }] }));
        }
      });
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: "Not Found" }));
  });

  return {
    server,
    /** Resolves with the URL the server is reachable at; rejects if the port is taken. */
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
        server.close(() => resolve());
        server.closeIdleConnections?.();
      }),
  };
}
