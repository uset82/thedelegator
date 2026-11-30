/**
 * TheDelegator Native MCP Server over stdio (JSON-RPC 2.0)
 *
 * Zero dependencies. Speaks standard newline-delimited JSON-RPC 2.0 on stdin/stdout
 * so Cursor, Claude Code, VS Code, Codex, and Antigravity connect natively via mcp.json
 * without needing per-repo shell scripts or polling loops.
 *
 * Never writes logs to stdout — stdout is reserved exclusively for JSON-RPC frames.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, watch as watchDir } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { MessageBus } from "./bus.mjs";
import { findViolations } from "./lanes.mjs";
import { MESSAGE_TYPES, ROLES } from "./protocol.mjs";
import { verifyAgentWork } from "./verifier.mjs";
import {
  buildBoardSnapshot,
  containsSecret,
  inspectAgentDiff,
  markAgentCursorRead,
  readAgentCursors,
  resolveAgentWorktree,
  resolveArchitectName,
} from "./board.mjs";
import { buildTaskLedger, upsertTask } from "./tasks.mjs";
import { buildTelemetrySnapshot, HEARTBEAT_STATES, recordHeartbeat, recordTelemetrySample } from "./telemetry.mjs";

const SERVER_INFO = { name: "thedelegator", version: "0.4.0" };
const ALL_TYPES = Object.values(MESSAGE_TYPES);

const INSTRUCTIONS =
  "TheDelegator coordinates multiple AI agents working in disjoint Git lanes. " +
  "Call delegator_whoami first to learn your role, branch, worktree and owned lanes. " +
  "Use delegator_inbox to read unread messages, delegator_wait to wait reactively for new assignments/decisions without busy-polling, " +
  "delegator_send to publish typed updates (never include secrets), delegator_heartbeat to report live status/tokens, and delegator_check_lane before requesting review.";

const TOOLS = [
  {
    name: "delegator_whoami",
    description: "Inspect your agent role, branch, worktree, owned lanes, and team hierarchy from agents.manifest.json.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Your agent name (e.g. 'claude', 'antigravity', 'codex', 'deepseek')" },
      },
      required: ["agent"],
    },
  },
  {
    name: "delegator_inbox",
    description: "Read unread messages addressed to you or 'all', advancing your read cursor unless peek=true.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Your agent name" },
        peek: { type: "boolean", default: false, description: "If true, do not advance the cursor" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
      },
      required: ["agent"],
    },
  },
  {
    name: "delegator_wait",
    description: "Wait reactively (using fs.watch, zero busy-polling) until a new unread message arrives for you or timeoutSec elapses.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Your agent name" },
        timeoutSec: { type: "number", minimum: 1, maximum: 120, default: 30 },
        types: { type: "array", items: { type: "string", enum: ALL_TYPES }, description: "Optional message types to wake up on" },
        peek: { type: "boolean", default: false },
      },
      required: ["agent"],
    },
  },
  {
    name: "delegator_send",
    description: "Publish a typed message (task_assign, task_claim, progress_report, review_request, review_decision, spec, question) to the team mailbox. Refuses secrets.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        sender: { type: "string" },
        receiver: { type: "string", default: "all" },
        type: { type: "string", enum: ALL_TYPES, default: "progress_report" },
        content: { type: "string" },
        taskId: { type: "string", description: "Optional structured task ID (e.g. C10, D7, CL5)" },
        branch: { type: "string" },
        commit: { type: "string" },
        verdict: { type: "string", enum: ["approved", "merged", "changes_requested", "rejected"] },
      },
      required: ["sender", "content"],
    },
  },
  {
    name: "delegator_heartbeat",
    description: "Report your live activity state (thinking, editing, testing, waiting, idle) and optional turn token usage / latency for the Performance Deck.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string" },
        state: { type: "string", enum: HEARTBEAT_STATES, default: "thinking" },
        taskId: { type: "string" },
        summary: { type: "string", description: "Short status line (<=140 chars)" },
        file: { type: "string", description: "Optional active file path" },
        model: { type: "string" },
        inputTokens: { type: "integer", minimum: 0 },
        outputTokens: { type: "integer", minimum: 0 },
        cachedTokens: { type: "integer", minimum: 0 },
        durationMs: { type: "integer", minimum: 0 },
      },
      required: ["agent"],
    },
  },
  {
    name: "delegator_board",
    description: "Get the complete live snapshot of all agents: Git branches/HEADs/mergeability, inbox unread counts, Kanban tasks, pending reviews, and telemetry.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "delegator_task_update",
    description: "Create or update a structured task card in .delegator/tasks.json.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        owner: { type: "string" },
        status: { type: "string", enum: ["assigned", "working", "needs_review", "rework", "merged", "cancelled"] },
        branch: { type: "string" },
        commit: { type: "string" },
        verdict: { type: "string" },
        notes: { type: "string" },
      },
      required: ["id"],
    },
  },
  {
    name: "delegator_check_lane",
    description: "Verify changed files stay strictly within the agent's owned lane. Inspects live git worktree when changedFiles is omitted.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string" },
        changedFiles: { type: "array", items: { type: "string" } },
      },
      required: ["agent"],
    },
  },
  {
    name: "delegator_diff",
    description: "Inspect an agent's worktree diff or a specific commit SHA across multi-worktree workspaces.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string" },
        commit: { type: "string" },
      },
    },
  },
];

function loadFreshManifest(repoRoot, fallbackManifest) {
  const path = join(repoRoot, "agents.manifest.json");
  if (existsSync(path)) {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {}
  }
  return fallbackManifest;
}

function readUnreadForAgent(storageDir, repoRoot, agentName, { peek = false, types = null, limit = 25 } = {}) {
  const clean = String(agentName || "").trim().toLowerCase();
  const cursors = readAgentCursors({ repoRoot, storageDir, agentNames: [clean] });
  const lastCursor = cursors[clean]?.lastCursor || "";
  const typeSet = Array.isArray(types) && types.length ? new Set(types) : null;

  mkdirSync(storageDir, { recursive: true });
  const files = readdirSync(storageDir)
    .filter((f) => f.endsWith(".json") && f > lastCursor)
    .sort();

  const matched = [];
  for (const file of files) {
    try {
      const m = JSON.parse(readFileSync(join(storageDir, file), "utf8"));
      if (!m || typeof m.sender !== "string" || typeof m.receiver !== "string") continue;
      const from = m.sender.toLowerCase();
      const to = m.receiver.toLowerCase();
      if (from === clean) continue;
      if (to !== clean && to !== "all" && to !== "*") continue;
      if (typeSet && !typeSet.has(m.type || "progress_report")) continue;
      matched.push(m);
    } catch {}
  }

  if (files.length && !peek && matched.length > 0) {
    markAgentCursorRead({ repoRoot, storageDir, agentName: clean });
  }
  return matched.slice(-limit);
}

function waitForNewMessages(storageDir, repoRoot, agentName, { timeoutSec = 30, types = null, peek = false } = {}) {
  mkdirSync(storageDir, { recursive: true });
  const immediate = readUnreadForAgent(storageDir, repoRoot, agentName, { peek, types });
  if (immediate.length > 0) {
    return Promise.resolve({ timedOut: false, messages: immediate });
  }

  const deadlineMs = Math.min(120, Math.max(1, Number(timeoutSec) || 30)) * 1000;
  return new Promise((resolve) => {
    let done = false;
    let watcher = null;
    let poller = null;
    let timer = null;

    const finish = (timedOut, messages) => {
      if (done) return;
      done = true;
      try {
        watcher?.close();
      } catch {}
      clearInterval(poller);
      clearTimeout(timer);
      resolve({ timedOut, messages });
    };

    const check = () => {
      const fresh = readUnreadForAgent(storageDir, repoRoot, agentName, { peek, types });
      if (fresh.length > 0) finish(false, fresh);
    };

    try {
      watcher = watchDir(storageDir, () => setTimeout(check, 25));
      watcher.on("error", () => {});
    } catch {}
    poller = setInterval(check, 500);
    timer = setTimeout(() => finish(true, []), deadlineMs);
  });
}

/**
 * Creates a reusable MCP stdio request handler (testable in-process or over stdin/stdout).
 */
export function createMcpStdioHandler({ repoRoot, manifest: initialManifest, storageDir = null }) {
  const messagesDir = storageDir || join(repoRoot, ".delegator", "messages");
  mkdirSync(messagesDir, { recursive: true });

  async function callTool(name, args = {}) {
    const manifest = loadFreshManifest(repoRoot, initialManifest);
    const architect = resolveArchitectName(manifest);

    if (name === "delegator_whoami") {
      const clean = String(args.agent || "").trim().toLowerCase();
      const cfg = manifest.agents?.[clean] || null;
      return {
        agent: clean,
        registered: Boolean(cfg),
        architect,
        integrationBranch: manifest.integrationBranch || manifest.defaultBranch || "main",
        shared: manifest.shared || { owner: architect, paths: [] },
        config: cfg,
        worktreePath: cfg ? resolveAgentWorktree(clean, cfg, manifest, repoRoot) : repoRoot,
        team: Object.keys(manifest.agents || {}),
      };
    }

    if (name === "delegator_inbox") {
      const clean = String(args.agent || "").trim().toLowerCase();
      if (!clean) throw new Error("Missing agent");
      const messages = readUnreadForAgent(messagesDir, repoRoot, clean, {
        peek: Boolean(args.peek),
        limit: args.limit || 25,
      });
      return { agent: clean, count: messages.length, messages };
    }

    if (name === "delegator_wait") {
      const clean = String(args.agent || "").trim().toLowerCase();
      if (!clean) throw new Error("Missing agent");
      const res = await waitForNewMessages(messagesDir, repoRoot, clean, {
        timeoutSec: args.timeoutSec ?? 30,
        types: args.types ?? null,
        peek: Boolean(args.peek),
      });
      return { agent: clean, ...res };
    }

    if (name === "delegator_send") {
      const sender = String(args.sender || "").trim().toLowerCase();
      const receiver = String(args.receiver || "all").trim().toLowerCase();
      const type = args.type || MESSAGE_TYPES.PROGRESS_REPORT;
      const content = String(args.content || "").trim();
      if (!sender) throw new Error("Missing sender");
      if (!content) throw new Error("Empty content");
      if (containsSecret(content)) {
        throw new Error("Refused: message appears to contain a secret (API key, token, or database URL).");
      }
      if (!ALL_TYPES.includes(type)) throw new Error(`Invalid message type '${type}'`);

      const known = manifest.agents?.[sender];
      const role = known?.role || (sender === "human" ? ROLES.SUPERVISOR : ROLES.BUILDER);
      const metadata = {};
      if (args.taskId) metadata.taskId = String(args.taskId).trim().toUpperCase();
      if (args.branch) metadata.branch = String(args.branch).trim();
      if (args.commit) metadata.commit = String(args.commit).trim();
      if (args.verdict) metadata.verdict = String(args.verdict).trim();

      const bus = new MessageBus({ storageDir: messagesDir, persist: true, watch: false });
      const msg = bus.publish({ sender, receiver, role, type, content, metadata });

      // Keep explicit task ledger synchronized when taskId is supplied
      if (metadata.taskId) {
        const statusMap = {
          task_assign: "assigned",
          task_claim: "working",
          review_request: "needs_review",
          review_decision: metadata.verdict === "changes_requested" || metadata.verdict === "rejected" ? "rework" : "merged",
        };
        if (statusMap[type]) {
          upsertTask({
            repoRoot,
            storageDir: messagesDir,
            patch: {
              id: metadata.taskId,
              owner: type === "task_assign" ? (receiver !== "all" ? receiver : undefined) : type === "review_decision" ? undefined : sender,
              assignedBy: type === "task_assign" ? sender : undefined,
              status: statusMap[type],
              branch: metadata.branch,
              commit: metadata.commit,
              verdict: metadata.verdict,
            },
          });
        }
      }

      return { success: true, id: msg.id, timestamp: msg.timestamp, sender, receiver, type };
    }

    if (name === "delegator_heartbeat") {
      const clean = String(args.agent || "").trim().toLowerCase();
      if (!clean) throw new Error("Missing agent");
      const hb = recordHeartbeat({
        repoRoot,
        storageDir: messagesDir,
        heartbeat: {
          agent: clean,
          state: args.state || "thinking",
          taskId: args.taskId,
          summary: args.summary,
          file: args.file,
          model: args.model,
        },
      });
      let sample = null;
      if (args.inputTokens || args.outputTokens || args.cachedTokens) {
        sample = recordTelemetrySample({
          repoRoot,
          storageDir: messagesDir,
          sample: {
            agent: clean,
            source: "mcp",
            model: args.model,
            inputTokens: args.inputTokens,
            outputTokens: args.outputTokens,
            cachedTokens: args.cachedTokens,
            durationMs: args.durationMs,
            taskId: args.taskId,
          },
        });
      }
      return { success: true, heartbeat: hb, telemetry: sample };
    }

    if (name === "delegator_board") {
      const bus = new MessageBus({ storageDir: messagesDir, persist: true, watch: false });
      const orchestrator = { manifest, repoRoot, bus };
      const board = buildBoardSnapshot({ orchestrator });
      const taskLedger = buildTaskLedger({
        repoRoot,
        storageDir: messagesDir,
        messages: bus.getHistory({ limit: 1000 }),
        agentNames: Object.keys(manifest.agents || {}),
        architectName: architect,
      });
      const telemetry = buildTelemetrySnapshot({
        repoRoot,
        storageDir: messagesDir,
        agentNames: Object.keys(manifest.agents || {}),
        gitByAgent: Object.fromEntries(Object.entries(board.agents).map(([k, v]) => [k, v.git])),
      });
      return { ...board, tasks: taskLedger.byStatus, qualityByAgent: taskLedger.qualityByAgent, telemetry };
    }

    if (name === "delegator_task_update") {
      const updated = upsertTask({ repoRoot, storageDir: messagesDir, patch: args });
      return { success: true, task: updated };
    }

    if (name === "delegator_check_lane") {
      const clean = String(args.agent || "").trim().toLowerCase();
      if (!clean) throw new Error("Missing agent");
      if (Array.isArray(args.changedFiles)) {
        const { violations, unclaimed } = findViolations(args.changedFiles, clean, manifest);
        return {
          passed: violations.length === 0,
          violations,
          unclaimed,
          summary: violations.length === 0 ? "Lane check PASSED" : `Violations: ${violations.map((v) => v.path).join(", ")}`,
        };
      }
      const cfg = manifest.agents?.[clean] || {};
      const cwd = resolveAgentWorktree(clean, cfg, manifest, repoRoot);
      const base = manifest.integrationBranch || manifest.defaultBranch || "main";
      return verifyAgentWork({ agentName: clean, manifest, cwd, base });
    }

    if (name === "delegator_diff") {
      const bus = new MessageBus({ storageDir: messagesDir, persist: true, watch: false });
      return inspectAgentDiff({ orchestrator: { manifest, repoRoot, bus }, agentName: args.agent || null, commit: args.commit || null });
    }

    throw new Error(`Unknown tool '${name}'`);
  }

  async function handleJsonRpc(message) {
    if (!message || typeof message !== "object" || typeof message.method !== "string") {
      return message?.id != null
        ? { jsonrpc: "2.0", id: message.id, error: { code: -32600, message: "Invalid request." } }
        : null;
    }
    // Notifications have no id and produce no reply
    if (message.id == null) return null;

    switch (message.method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: message.params?.protocolVersion ?? "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
            instructions: INSTRUCTIONS,
          },
        };
      case "ping":
        return { jsonrpc: "2.0", id: message.id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id: message.id, result: { tools: TOOLS } };
      case "tools/call": {
        const { name, arguments: toolArgs } = message.params ?? {};
        if (!TOOLS.some((t) => t.name === name)) {
          return { jsonrpc: "2.0", id: message.id, error: { code: -32602, message: `Unknown tool: ${name}` } };
        }
        try {
          const result = await callTool(name, toolArgs || {});
          return {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
              structuredContent: result,
              isError: false,
            },
          };
        } catch (err) {
          const payload = { ok: false, error: err?.message || "Tool failed" };
          return {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
              isError: true,
            },
          };
        }
      }
      default:
        return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } };
    }
  }

  return { tools: TOOLS, callTool, handleJsonRpc };
}

/**
 * Starts the stdio MCP loop on process.stdin / process.stdout.
 */
export function startMcpStdio({ repoRoot, manifest, storageDir = null, input = process.stdin, output = process.stdout }) {
  const handler = createMcpStdioHandler({ repoRoot, manifest, storageDir });
  const write = (msg) => output.write(`${JSON.stringify(msg)}\n`);

  const rl = createInterface({ input, terminal: false });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON." } });
      return;
    }
    void handler.handleJsonRpc(parsed).then((reply) => {
      if (reply) write(reply);
    });
  });

  return { close: () => rl.close(), handler };
}
