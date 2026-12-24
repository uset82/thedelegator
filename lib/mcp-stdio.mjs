/**
 * TheDelegator Native MCP Server over stdio (JSON-RPC 2.0)
 *
 * Zero dependencies. Speaks standard newline-delimited JSON-RPC 2.0 on stdin/stdout
 * so Cursor, Claude Code, VS Code, Codex, and Antigravity connect natively via mcp.json
 * without needing per-repo shell scripts or polling loops.
 *
 * Never writes logs to stdout — stdout is reserved exclusively for JSON-RPC frames.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { MessageBus } from "./bus.mjs";
import { findMessage, routeMessage } from "./chat.mjs";
import { reportTask } from "./guidance.mjs";
import { findViolations } from "./lanes.mjs";
import { createLateHandler } from "./mcp-late.mjs";
import { stillOwed } from "./obligations.mjs";
import { MESSAGE_TYPES } from "./protocol.mjs";
import { watchFolder } from "./store.mjs";
import { ADDS, INSTRUCTIONS, SUPERVISION_TOOLS, createSupervision } from "./supervision-tools.mjs";
import { HUMAN, applyApproved } from "./team.mjs";
import { verifyAgentWork } from "./verifier.mjs";
import {
  buildBoardSnapshot,
  inspectAgentDiff,
  integrationCheck,
  markAgentCursorRead,
  readAgentCursors,
  resolveAgentWorktree,
  resolveArchitectName,
} from "./board.mjs";
import { buildTaskLedger, upsertTask } from "./tasks.mjs";
import { buildTelemetrySnapshot, HEARTBEAT_STATES, recordHeartbeat, recordTelemetrySample } from "./telemetry.mjs";
import {
  assignTask,
  buildAttention,
  decideDelivery,
  deliverAssignment,
  receiptsFromInbox,
} from "./assignments.mjs";

const SERVER_INFO = { name: "thedelegator", version: "0.4.0" };
const ALL_TYPES = Object.values(MESSAGE_TYPES);

export const TOOLS = [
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
    annotations: ADDS,
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Your agent name" },
        peek: { type: "boolean", default: false, description: "If true, do not advance the cursor" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
        messageId: { type: "string", description: "Only this message, all of it. For one that came shortened (cut: true)." },
      },
      required: ["agent"],
    },
  },
  {
    name: "delegator_wait",
    description: "Wait reactively (using fs.watch, zero busy-polling) until a new unread message arrives for you or timeoutSec elapses.",
    annotations: ADDS,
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
    description: "Write in the team's chat. To ask or tell one IDE something, name it as the receiver: it has to answer. With type progress_report, or to all, it is only news. Refuses secrets.",
    annotations: ADDS,
    inputSchema: {
      type: "object",
      properties: {
        sender: { type: "string" },
        receiver: { type: "string", default: "all" },
        type: { type: "string", enum: ALL_TYPES, description: "question: the receiver has to answer. progress_report: news. Leave it out when you ask or tell one IDE something." },
        content: { type: "string" },
        taskId: { type: "string", description: "Optional structured task ID (e.g. C10, D7, CL5)" },
        branch: { type: "string" },
        commit: { type: "string" },
        verdict: { type: "string", enum: ["accepted", "approved", "merged", "changes_requested", "rework", "rejected"], description: "With review_decision. Without a verdict the message is only a comment." },
        replyTo: { type: "string", description: "Id of the message this answers" },
        options: { type: "array", items: { type: "string" }, maxItems: 4, description: "With a question: short answers to pick from" },
        needs: { type: "array", items: { type: "string" }, description: "With a question to the delegator or the user: files of somebody else that you ask to edit. A yes opens them to you." },
      },
      required: ["sender", "content"],
    },
  },
  {
    name: "delegator_heartbeat",
    description: "Report your live activity state (thinking, editing, testing, waiting, idle) and optional turn token usage / latency for the Performance Deck.",
    annotations: ADDS,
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
    annotations: ADDS,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        owner: { type: "string" },
        status: { type: "string", enum: ["assigned", "working", "needs_review", "rework", "accepted", "merged", "cancelled"] },
        branch: { type: "string" },
        commit: { type: "string" },
        verdict: { type: "string" },
        notes: { type: "string" },
      },
      required: ["id"],
    },
  },
  {
    name: "delegator_assign",
    description:
      "Assign one task to one agent, tracked with receipts: the board shows whether it was received, who confirmed the start, the delivery and the review. Use a short task id (G1, C10).",
    annotations: ADDS,
    inputSchema: {
      type: "object",
      properties: {
        sender: { type: "string", description: "Who assigns it (normally the lead)" },
        receiver: { type: "string", description: "The one agent that should do it" },
        taskId: { type: "string" },
        content: { type: "string", description: "What to do, and how it will be verified" },
        revision: { type: "integer", minimum: 1, description: "Increase when re-assigning after changes were requested" },
        threadId: { type: "string", description: "Optional: the conversation the receiver must start in" },
        reviewer: { type: "string", description: "Optional: who reviews it. Left out, the user's choice decides." },
      },
      required: ["sender", "receiver", "taskId", "content"],
    },
  },
  {
    name: "delegator_receipt",
    description:
      "About an assignment addressed to you: 'received', 'started' (you are working on it in this turn), or 'blocked' (you can't go on; say why in note, and whoever can help gets it as a question).",
    annotations: ADDS,
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Your agent name" },
        assignmentId: { type: "string" },
        taskId: { type: "string", description: "Instead of assignmentId: your newest assignment of this task" },
        state: { type: "string", enum: ["received", "started", "blocked"] },
        note: { type: "string" },
        key: { type: "string", description: "Optional idempotency key: the same key never records twice" },
      },
      required: ["agent", "state"],
    },
  },
  {
    name: "delegator_deliver",
    description:
      "Deliver an assignment for review on the exact commit you tested, with the test command, its result and what you did not test. Never create an empty commit to justify a test.",
    annotations: ADDS,
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Your agent name" },
        assignmentId: { type: "string" },
        taskId: { type: "string", description: "Instead of assignmentId: your newest assignment of this task" },
        sha: { type: "string", description: "The commit you tested (7-40 hex)" },
        branch: { type: "string" },
        testCommand: { type: "string" },
        testResult: { type: "string", enum: ["passed", "failed", "not_run"] },
        untested: { type: "string", description: "What you did not test" },
        content: { type: "string", description: "Short summary for the reviewer" },
        checked: { type: "object", description: "What else you checked, besides the test: tool, source, result", properties: { tool: { type: "string" }, source: { type: "string" }, result: { type: "string" } } },
      },
      required: ["agent", "sha", "testResult"],
    },
  },
  {
    name: "delegator_decide",
    description:
      "Lead only: accept, or request changes on, one exact delivery. Acceptance closes the review; it is not integration, which git decides.",
    annotations: ADDS,
    inputSchema: {
      type: "object",
      properties: {
        sender: { type: "string", description: "Your agent name (the lead or a co-lead)" },
        assignmentId: { type: "string" },
        taskId: { type: "string" },
        agent: { type: "string", description: "With taskId: whose assignment" },
        deliveryId: { type: "string", description: "Optional: defaults to the newest delivery" },
        verdict: { type: "string", enum: ["accepted", "changes_requested"] },
        content: { type: "string" },
        checked: { type: "object", description: "How you checked it: tool, source, result. With control on \"block\" nothing is accepted without it.", properties: { tool: { type: "string" }, source: { type: "string" }, result: { type: "string" } } },
      },
      required: ["sender", "verdict"],
    },
  },
  {
    name: "delegator_assignments",
    description:
      "Who is working on what, who waits for the lead, and who needs the owner, each with its last verifiable signal; tests, review and integration kept apart; token usage only when it is known.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: { agent: { type: "string", description: "Optional: only this agent" } } },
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
  ...SUPERVISION_TOOLS,
];

function loadFreshManifest(repoRoot, fallbackManifest, storageDir = null) {
  const path = join(repoRoot, "agents.manifest.json");
  if (existsSync(path)) {
    try {
      return applyApproved(JSON.parse(readFileSync(path, "utf8")), { repoRoot, storageDir });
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

  const unread = [];
  for (const file of files) {
    try {
      const m = JSON.parse(readFileSync(join(storageDir, file), "utf8"));
      if (!m || typeof m.sender !== "string" || typeof m.receiver !== "string") continue;
      const from = m.sender.toLowerCase();
      const to = m.receiver.toLowerCase();
      if (from === clean) continue;
      if (to !== clean && to !== "all" && to !== "*") continue;
      unread.push({ file, m });
    } catch {}
  }

  // `types` decides whether there is anything worth waking up for — not what
  // is returned. Returning only the matching messages while the cursor moved
  // past the others marked them read unseen.
  if (typeSet && !unread.some(({ m }) => typeSet.has(m.type || "progress_report"))) return [];

  // Oldest first, and the cursor moves only past what is returned: the rest,
  // and anything that lands while this runs, stays unread for the next call.
  const page = unread.slice(0, Math.max(1, Number(limit) || 25));
  if (!peek && page.length > 0) {
    markAgentCursorRead({ repoRoot, storageDir, agentName: clean, upTo: page.at(-1).file });
  }
  return page.map(({ m }) => m);
}

function waitForNewMessages(storageDir, repoRoot, agentName, { timeoutSec = 30, types = null, peek = false, signal = null } = {}) {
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

    // The IDE gave up waiting: what arrives now stays unread, for the next call.
    signal?.addEventListener("abort", () => finish(true, []), { once: true });

    const check = () => {
      if (done) return;
      const fresh = readUnreadForAgent(storageDir, repoRoot, agentName, { peek, types });
      if (fresh.length > 0) finish(false, fresh);
    };

    try {
      watcher = watchFolder(storageDir, () => setTimeout(check, 25));
    } catch {}
    poller = setInterval(check, 500);
    timer = setTimeout(() => finish(true, []), deadlineMs);
  });
}

/**
 * Creates a reusable MCP stdio request handler (testable in-process or over stdin/stdout).
 * `caller` is "agent", or "terminal" when the CLI runs it for the person.
 */
export function createMcpStdioHandler({ repoRoot, manifest: initialManifest, storageDir = null, caller = "agent" }) {
  const messagesDir = storageDir || join(repoRoot, ".delegator", "messages");
  mkdirSync(messagesDir, { recursive: true });
  const supervision = createSupervision({ repoRoot, storageDir: messagesDir, caller });

  /** Every call says this IDE is there, and ends with what waits for it. See supervision-tools.mjs. */
  async function callTool(name, args = {}, options = {}) {
    const team = () => loadFreshManifest(repoRoot, initialManifest, messagesDir);
    const who = supervision.arrive(name, args, team());
    const result = supervision.tools[name] ? supervision.tools[name](args, team()) : await runTool(name, args, options);
    return supervision.leave(name, who, result, team());
  }
  /** What `agent` is told next, for you: nothing counts as read. */
  const peek = (agent) => supervision.peek(agent, loadFreshManifest(repoRoot, initialManifest, messagesDir));

  async function runTool(name, args = {}, { signal = null } = {}) {
    const manifest = loadFreshManifest(repoRoot, initialManifest, messagesDir);
    const architect = resolveArchitectName(manifest);
    /** A decision signed "human" carries your authority, so no agent signs that way. */
    const signed = (sender) => {
      if (caller === "agent" && String(sender ?? "").trim().toLowerCase() === HUMAN) throw new Error("Only the user signs as the user. Use your own name.");
      return sender;
    };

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
      if (args.messageId) {
        const one = findMessage(new MessageBus({ storageDir: messagesDir, persist: true, watch: false }).messages, args.messageId);
        if (!one) throw new Error(`There is no message "${args.messageId}".`);
        return { agent: clean, count: 1, messages: [one], whole: true, receipts: 0 };
      }
      const messages = readUnreadForAgent(messagesDir, repoRoot, clean, {
        peek: Boolean(args.peek),
        limit: args.limit || 25,
      });
      // Read in the agent's own turn: proof that this assignment reached it.
      const receipts = receiptsFromInbox({ repoRoot, storageDir: messagesDir, agent: clean, messages });
      return { agent: clean, count: messages.length, messages, receipts };
    }

    if (name === "delegator_wait") {
      const clean = String(args.agent || "").trim().toLowerCase();
      if (!clean) throw new Error("Missing agent");
      const res = await waitForNewMessages(messagesDir, repoRoot, clean, {
        timeoutSec: args.timeoutSec ?? 30,
        types: args.types ?? null,
        peek: Boolean(args.peek),
        signal,
      });
      const receipts = receiptsFromInbox({ repoRoot, storageDir: messagesDir, agent: clean, messages: res.messages || [] });
      return { agent: clean, ...res, receipts };
    }

    if (name === "delegator_send") {
      const bus = new MessageBus({ storageDir: messagesDir, persist: true, watch: false });
      const ctx = { repoRoot, storageDir: messagesDir, manifest, bus };
      const { message: msg, note = stillOwed(ctx, msg) } = routeMessage(ctx, args, { by: caller });
      return { success: true, id: msg.id, timestamp: msg.timestamp, sender: msg.sender, receiver: msg.receiver, type: msg.type, ...(note ? { note } : {}) };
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
        isIntegrated: integrationCheck(manifest, repoRoot),
      });
      const telemetry = buildTelemetrySnapshot({
        repoRoot,
        storageDir: messagesDir,
        agentNames: Object.keys(manifest.agents || {}),
        gitByAgent: Object.fromEntries(Object.entries(board.agents).map(([k, v]) => [k, v.git])),
      });
      const assignments = buildAttention({ repoRoot, storageDir: messagesDir, manifest, messages: bus.messages });
      return { ...board, tasks: taskLedger.byStatus, qualityByAgent: taskLedger.qualityByAgent, telemetry, assignments };
    }

    if (name === "delegator_task_update") {
      const updated = upsertTask({ repoRoot, storageDir: messagesDir, patch: args });
      return { success: true, task: updated };
    }

    if (name === "delegator_assign") {
      return assignTask({
        repoRoot,
        storageDir: messagesDir,
        manifest,
        sender: signed(args.sender),
        receiver: args.receiver,
        taskId: args.taskId,
        content: args.content,
        revision: args.revision,
        threadId: args.threadId,
        reviewer: args.reviewer,
      });
    }

    if (name === "delegator_receipt") {
      const res = reportTask({
        repoRoot,
        storageDir: messagesDir,
        manifest,
        agent: args.agent,
        assignmentId: args.assignmentId,
        taskId: args.taskId,
        state: args.state,
        note: args.note,
        key: args.key,
        source: "mcp",
      });
      return { recorded: res.recorded, duplicate: res.duplicate, event: res.event, ...(res.help ? { help: res.help } : {}) };
    }

    if (name === "delegator_deliver") {
      return deliverAssignment({
        repoRoot,
        storageDir: messagesDir,
        manifest,
        agent: args.agent,
        assignmentId: args.assignmentId,
        taskId: args.taskId,
        sha: args.sha,
        branch: args.branch,
        tests: { command: args.testCommand, result: args.testResult, untested: args.untested },
        checked: args.checked,
        content: args.content,
      });
    }

    if (name === "delegator_decide") {
      return decideDelivery({
        repoRoot,
        storageDir: messagesDir,
        manifest,
        sender: signed(args.sender),
        assignmentId: args.assignmentId,
        taskId: args.taskId,
        agent: args.agent,
        deliveryId: args.deliveryId,
        verdict: args.verdict,
        checked: args.checked,
        content: args.content,
      });
    }

    if (name === "delegator_assignments") {
      const view = buildAttention({ repoRoot, storageDir: messagesDir, manifest });
      const who = String(args.agent || "").trim().toLowerCase();
      if (!who) return view;
      const mine = (list) => list.filter((a) => a.agent === who);
      return {
        ...view,
        needsYou: mine(view.needsYou),
        waitingOnLead: mine(view.waitingOnLead),
        assignments: mine(view.assignments),
        team: view.team.filter((t) => t.agent === who),
      };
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

  const running = new Map(); // calls that may still be cancelled, by request id

  async function handleJsonRpc(message) {
    if (message?.method === "notifications/cancelled") running.get(message.params?.requestId)?.abort();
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
        const abort = new AbortController();
        running.set(message.id, abort);
        try {
          const result = await callTool(name, toolArgs || {}, { signal: abort.signal });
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
        } finally {
          running.delete(message.id);
        }
      }
      default:
        return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } };
    }
  }

  const cancelAll = () => {
    running.forEach((abort) => abort.abort());
    supervision.close();
  };
  return { tools: TOOLS, callTool, peek, handleJsonRpc, cancelAll };
}

/**
 * Starts the stdio MCP loop on process.stdin / process.stdout.
 *
 * Without a `repoRoot` it is running outside any team: `open(folder)` then
 * finds the project (see mcp-late.mjs) and `advice()` says what to do.
 */
export function startMcpStdio({ repoRoot, manifest, storageDir = null, input = process.stdin, output = process.stdout, open = null, advice = null }) {
  const write = (msg) => output.write(`${JSON.stringify(msg)}\n`);
  let handler = null;
  const start = (project) => (handler = createMcpStdioHandler(project));
  const late = {
    tools: TOOLS,
    handleJsonRpc: createLateHandler({
      tools: TOOLS,
      serverInfo: SERVER_INFO,
      advice,
      send: write,
      open: (folder) => {
        const project = open(folder);
        return project ? start(project) : null;
      },
    }),
  };
  if (repoRoot) start({ repoRoot, manifest, storageDir });
  const answer = repoRoot ? handler : late;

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
    void answer.handleJsonRpc(parsed).then((reply) => {
      if (reply) write(reply);
    });
  });
  // The IDE is gone: stop waiting, and leave its messages unread.
  rl.on("close", () => handler?.cancelAll());

  return { close: () => rl.close(), handler: answer };
}
