/**
 * TheDelegator Native MCP Server over stdio (JSON-RPC 2.0)
 *
 * Zero dependencies. Speaks standard newline-delimited JSON-RPC 2.0 on stdin/stdout
 * so Cursor, Claude Code, VS Code, Codex, and Antigravity connect natively via mcp.json
 * without needing per-repo shell scripts or polling loops.
 *
 * Never writes logs to stdout — stdout is reserved exclusively for JSON-RPC frames.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MessageBus } from "./bus.mjs";
import { isCaller, mustBe, notYou, whoCalls } from "./caller.mjs";
import { assertSlotOperator, readZCodeOperator, slotDisplay } from "./zcode-operator.mjs";
import { findMessage, routeMessage } from "./chat.mjs";
import { reportTask } from "./guidance.mjs";
import { bootstrapProject, manageAgentSwarm } from "./bootstrap.mjs";
import { previewIntegration, pushVerifiedCandidate, readIntegrationTarget, verifyCandidateInIsolation } from "./integration.mjs";
import { invokeReaTool, reaEngineStatus, searchReaCatalog } from "./rea-engine.mjs";
import { findViolations } from "./lanes.mjs";
import { readUnreadForAgent, waitForNewMessages } from "./mail-state.mjs";
import { createLateHandler } from "./mcp-late.mjs";
import { stillOwed } from "./obligations.mjs";
import { MESSAGE_TYPES } from "./protocol.mjs";
import { stageAgentLane } from "./status-check.mjs";
import { ADDS, INSTRUCTIONS, SUPERVISION_TOOLS, createSupervision } from "./supervision-tools.mjs";
import { SKYWAKE_TOOLS, closeSkywake, skywakeTool } from "./skywake/tools.mjs";
import { askerIn, requestShared, requestTask } from "./takeover.mjs";
import { HUMAN, applyApproved, isHumanAlias, teamFilePath } from "./team.mjs";
import { checkAgentScope, verifyAgentWork } from "./verifier.mjs";
import {
  buildBoardSnapshot,
  containsSecret,
  inspectAgentDiff,
  integrationCheck,
  resolveAgentWorktree,
  resolveArchitectName,
} from "./board.mjs";
import { buildTaskLedger, upsertTask } from "./tasks.mjs";
import { buildTelemetrySnapshot, HEARTBEAT_STATES, recordHeartbeat, recordTelemetrySample } from "./telemetry.mjs";
import { KINDS, METRICS, SCOPES } from "./usage.mjs";
import { VERSION } from "./version.mjs";
import {
  assignTask,
  buildAttention,
  decideDelivery,
  deliverAssignment,
  receiptsFromInbox,
  requestAssignment,
  requestPreview,
  resolveAssignmentRequest,
} from "./assignments.mjs";
import {
  UNAVAILABLE_REASONS,
  inspectRecoveryState,
  reconcileAgentBeforeTakeover,
  saveTaskCheckpoint,
  yieldNote,
} from "./recovery.mjs";

const SERVER_INFO = { name: "thedelegator", version: VERSION };
const MCP_LIB_DIR = dirname(fileURLToPath(import.meta.url));

function newestMcpCodeMtime(dir = MCP_LIB_DIR) {
  let newest = 0;
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return newest;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const inside = newestMcpCodeMtime(full);
      if (inside > newest) newest = inside;
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      try {
        const t = statSync(full).mtimeMs;
        if (t > newest) newest = t;
      } catch {}
    }
  }
  return newest;
}

const MCP_CODE_LOADED_AT = newestMcpCodeMtime();
let mcpOldCheckedAt = 0;
let mcpOldValue = false;

/** True when lib/*.mjs on disk changed after this MCP stdio server loaded. */
export function mcpIsOld({ dir = MCP_LIB_DIR, loadedAt = MCP_CODE_LOADED_AT, now = Date.now(), force = false } = {}) {
  const isDefault = dir === MCP_LIB_DIR && loadedAt === MCP_CODE_LOADED_AT;
  if (isDefault && !force && mcpOldCheckedAt && now - mcpOldCheckedAt < 30_000) return mcpOldValue;
  const stale = newestMcpCodeMtime(dir) > loadedAt;
  if (isDefault) {
    mcpOldCheckedAt = now;
    mcpOldValue = stale;
  }
  return stale;
}
/** The picture a SkyWake tool hands back, carried out of band so it never enters a log or structuredContent. */
const PICTURE = Symbol("skywake.picture");
/** Where a client says who it is in every call, since MCP 2026-07-28. Before, it said it once, in "initialize". */
const CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
const ALL_TYPES = Object.values(MESSAGE_TYPES);
const SEND_TYPES = [...ALL_TYPES, "guidance"];

/** For IDEs that measure their own tokens. */
const USAGE_HELP =
  " Read project and task token totals with delegator_usage. When an IDE exposes measured counters without an automatic collector, send each event once with delegator_record_usage, its taskId and a stable sampleId. Never estimate tokens or repeat those counters in a heartbeat.";

const tokenCount = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const tokenCounters = Object.fromEntries(METRICS.map((key) => [key, tokenCount]));
const usageId = { type: "string", minLength: 1, maxLength: 120, pattern: "^[A-Za-z0-9_.:@-]+$" };
const usageFields = {
  agent: { type: "string", description: "Your registered IDE identity." },
  sampleId: { ...usageId, description: "Stable ID of the measured event. Reuse it on retries." },
  taskId: { type: "string", minLength: 1, maxLength: 32 },
  assignmentId: { ...usageId, maxLength: 96, pattern: "^[A-Za-z0-9_.-]+$" },
  scope: { type: "string", enum: SCOPES },
  kind: { type: "string", enum: KINDS },
  streamId: { ...usageId, description: "Required for cumulative counters. Stable across snapshots in this session." },
  turnId: usageId,
  ts: { type: "string", format: "date-time" },
  newStream: { type: "boolean", description: "True only if the initial counter baseline was zero." },
  final: { type: "boolean" },
  previous: { type: "object", properties: tokenCounters, additionalProperties: false },
  ...tokenCounters,
};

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
    description: "Write in the team's chat. To ask or tell one IDE or the human (by 'human' or their display name) something, name them as the receiver: they have to answer. With type progress_report, or to all, it is only news. Refuses secrets.",
    annotations: ADDS,
    inputSchema: {
      type: "object",
      properties: {
        sender: { type: "string", description: "Your agent name" },
        receiver: { type: "string", default: "all" },
        type: { type: "string", enum: SEND_TYPES, description: "question: the receiver has to answer. guidance: direct guidance without opening a reply obligation. progress_report: news. Leave it out when you ask or tell one IDE something." },
        content: { type: "string" },
        taskId: { type: "string", description: "Optional structured task ID (e.g. C10, D7, CL5)" },
        branch: { type: "string" },
        commit: { type: "string" },
        verdict: { type: "string", enum: ["accepted", "approved", "merged", "changes_requested", "rework", "rejected"], description: "With review_decision. Without a verdict the message is only a comment." },
        replyTo: { type: "string", description: "Id of the message this answers" },
        resolves: { type: "array", items: { type: "string" }, description: "Question message IDs closed by this decision or assignment" },
        options: { type: "array", items: { type: "string" }, maxItems: 4, description: "With a question: short answers to pick from" },
        needs: { type: "array", items: { type: "string" }, description: "With a question to the delegator or the user: files of somebody else that you ask to edit. A yes opens them to you." },
      },
      required: ["sender", "content"],
    },
  },
  {
    name: "delegator_heartbeat",
    description: "Report activity and optional measured turn tokens / latency. Omit tokens already captured by a collector or delegator_record_usage.",
    annotations: ADDS,
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Your agent name" },
        state: { type: "string", enum: HEARTBEAT_STATES, default: "thinking" },
        taskId: { type: "string" },
        assignmentId: usageFields.assignmentId,
        sampleId: usageFields.sampleId,
        summary: { type: "string", description: "Short status line (<=140 chars)" },
        file: { type: "string", description: "Optional active file path" },
        model: { type: "string" },
        inputTokens: tokenCount,
        outputTokens: tokenCount,
        cachedTokens: tokenCount,
        durationMs: { type: "integer", minimum: 0 },
      },
      required: ["agent"],
    },
  },
  {
    name: "delegator_usage",
    description: "Read project token totals, IDE breakdown and per-task usage. Missing measurements have no coverage. Optional ISO timestamps select [from, to).",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: { from: usageFields.ts, to: usageFields.ts },
      additionalProperties: false,
    },
  },
  {
    name: "delegator_record_usage",
    description: "Record numeric usage from one real IDE event. Send a call/turn delta or cumulative snapshot with streamId. Input includes cached input, output includes reasoning. Omit unknown counts. Never send prompts or credentials.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: usageFields,
      required: ["agent", "sampleId", "scope", "kind"],
      additionalProperties: false,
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
        sender: { type: "string", description: "Your agent name (normally the lead)" },
        receiver: { type: "string", description: "The one agent that should do it" },
        taskId: { type: "string" },
        content: { type: "string", description: "What to do, and how it will be verified" },
        revision: { type: "integer", minimum: 1, description: "Increase when re-assigning after changes were requested" },
        threadId: { type: "string", description: "Optional: the conversation the receiver must start in" },
        reviewer: { type: "string", description: "Optional: who reviews it. Left out, the user's choice decides." },
        track: { type: "string", description: "Optional parallel project track id (e.g. 'second')" },
        files: { type: "array", items: { type: "string" }, description: "Optional paths/globs for task-scoped idle-lane lease" },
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
        inspectedSha: { type: "string", description: "Required when starting a recovered assignment: the last verified commit SHA you inspected" },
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
        replace: { type: "boolean", description: "True only when intentionally replacing a non-descendant/rebased delivery" },
        replaceReason: { type: "string", description: "Required explanation when replace=true" },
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
        sha: { type: "string", description: "Optional: exact commit SHA being reviewed" },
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
    description: "Verify changed files stay strictly within the agent's owned lane. Supports read-only scoped inspection (staged, working-tree, sha, branch) without touching .git/index.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string" },
        changedFiles: { type: "array", items: { type: "string" } },
        mode: { type: "string", enum: ["branch", "staged", "working-tree", "sha"] },
        sha: { type: "string", description: "Specific commit SHA to inspect" },
        base: { type: "string", description: "Optional base ref for branch mode" },
        mine: { type: "boolean", description: "In branch mode, inspect only files attributed to this agent" },
      },
      required: ["agent"],
    },
  },
  {
    name: "delegator_stage_lane",
    description: "Stage only dirty working-tree files inside your own assigned lane, skipping peer and unclaimed files cleanly.",
    annotations: ADDS,
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Your agent name" },
        dryRun: { type: "boolean", default: false },
      },
      required: ["agent"],
    },
  },
  {
    name: "delegator_request_assignment",
    description: "Builder: request a formal tracked assignment for planned phase work (idempotent per agent, task, and SHA; never treated as an accepted delivery).",
    annotations: ADDS,
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Your agent name" },
        proposedTaskId: { type: "string", description: "Proposed task ID (e.g. CH2.10)" },
        planPhase: { type: "string", description: "Plan phase UID or index (e.g. p1)" },
        title: { type: "string" },
        sha: { type: "string", description: "Optional groundwork commit SHA" },
        testCommand: { type: "string" },
        testResult: { type: "string", enum: ["passed", "failed", "not_run"] },
        caveats: { type: "string" },
        questionIds: { type: "array", items: { type: "string" } },
        content: { type: "string" },
      },
      required: ["agent", "proposedTaskId"],
    },
  },
  {
    name: "delegator_resolve_request",
    description: "Chosen delegator or user: group, assign, link, or decline one or more pending assignment requests while preserving attached evidence and closing linked question IDs.",
    annotations: ADDS,
    inputSchema: {
      type: "object",
      properties: {
        sender: { type: "string", description: "Chosen delegator name" },
        requestIds: { type: "array", items: { type: "string" } },
        action: { type: "string", enum: ["assign", "link", "decline"], default: "assign" },
        taskId: { type: "string" },
        receiver: { type: "string" },
        assignmentId: { type: "string" },
        reviewer: { type: "string" },
        reason: { type: "string" },
        content: { type: "string" },
      },
      required: ["sender", "requestIds", "action"],
    },
  },
  {
    name: "delegator_preview",
    description: "Builder: request early WIP feedback on an active assignment without creating a formal delivery (can never be accepted as done).",
    annotations: ADDS,
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Your agent name" },
        taskId: { type: "string" },
        sha: { type: "string" },
        files: { type: "array", items: { type: "string" } },
        summary: { type: "string" },
        testCommand: { type: "string" },
        testResult: { type: "string", enum: ["passed", "failed", "not_run"] },
      },
      required: ["agent", "taskId"],
    },
  },
  {
    name: "delegator_integrate",
    description: "Chosen delegator only: inspect, preview, verify in an isolated detached worktree, or fast-forward push a verified candidate SHA to the configured integration branch (never main or release tags).",
    annotations: ADDS,
    inputSchema: {
      type: "object",
      properties: {
        sender: { type: "string", description: "Chosen delegator agent name" },
        action: { type: "string", enum: ["status", "preview", "verify", "push"], default: "preview" },
        sha: { type: "string", description: "Candidate commit SHA" },
        taskIds: { type: "array", items: { type: "string" }, description: "Accepted task IDs closed by this candidate SHA" },
        testCommand: { type: "string", description: "Verification command for isolated worktree check" },
      },
      required: ["sender"],
    },
  },
  {
    name: "delegator_rea",
    description: "Built-in REA engine gateway: check engine status, search REA's 160+ reverse-engineering and inspection tools by keyword/family, or call a REA tool with judgeTool permission gating and automatic `checked` evidence.",
    annotations: ADDS,
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Your agent name" },
        action: { type: "string", enum: ["status", "search", "call"], default: "status" },
        query: { type: "string", description: "With search: keywords to match in REA's tool catalog" },
        family: { type: "string", description: "With search: optional REA tool family filter" },
        readOnlyOnly: { type: "boolean", description: "With search: list only read-only tools" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 15 },
        tool: { type: "string", description: "With call: exact REA tool name" },
        args: { type: "object", description: "With call: arguments object for the REA tool" },
        taskId: { type: "string", description: "Optional task ID to attach automatic checked evidence" },
        refresh: { type: "boolean", description: "Force refresh of the cached REA catalog" },
      },
      required: ["agent", "action"],
    },
  },
  {
    name: "delegator_bootstrap",
    description: "Chosen delegator only: one-command project initialization modeled on SETTINGUP.md — optional REA inspection, disjoint physical folders (and optional worktrees), confined per-IDE swarms, 5-file SETTINGUP blueprint, governed team proposal, and Main + Personal plans with handoff prompts.",
    annotations: ADDS,
    inputSchema: {
      type: "object",
      properties: {
        sender: { type: "string", description: "Chosen delegator agent name" },
        projectName: { type: "string" },
        idea: { type: "string" },
        stack: { type: "string" },
        architecture: { type: "string" },
        trackBlueprint: { type: "boolean", default: false },
        useWorktrees: { type: "boolean", default: false },
        createReadme: { type: "boolean", default: true },
        installHooks: { type: "boolean", default: false },
        dryRun: { type: "boolean", default: false },
        reaInspectTarget: {
          type: "object",
          properties: {
            tool: { type: "string" },
            args: { type: "object" },
          },
        },
        reaFindings: { type: "string" },
        mainPhases: { type: "array", items: { type: "string" } },
        members: { type: "object", description: "Map of memberName -> { ide?, model?, job?, folders: string[], phases?: string[], prompt?: string, reviewer?: string, swarmWorkers?: array }" },
      },
      required: ["sender", "projectName", "idea", "members"],
    },
  },
  {
    name: "delegator_swarm",
    description: "Inspect, configure/sync, or remove folder-confined swarm subagents for your own IDE (or any IDE when called by the chosen delegator).",
    annotations: ADDS,
    inputSchema: {
      type: "object",
      properties: {
        sender: { type: "string", description: "Your agent name" },
        agent: { type: "string", description: "Target member name (defaults to sender)" },
        action: { type: "string", enum: ["inspect", "list", "configure", "sync", "remove"], default: "inspect" },
        folders: { type: "array", items: { type: "string" } },
        workers: { type: "array", items: { type: "object" } },
        stack: { type: "string" },
        reaEnabled: { type: "boolean", default: true },
        dryRun: { type: "boolean", default: false },
      },
      required: ["sender"],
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
  {
    name: "delegator_checkpoint",
    description:
      "Save a fault-tolerant implementation checkpoint (branch, commit SHA, acceptance criteria, progress summary, remaining work, test results, architectural decisions, blockers) and optionally yield cleanly before token/context exhaustion.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Your agent name" },
        taskId: { type: "string" },
        sha: { type: "string" },
        branch: { type: "string" },
        acceptanceCriteria: { type: "array", items: { type: "string" } },
        summary: { type: "string" },
        remainingWork: { type: "array", items: { type: "string" } },
        testCommand: { type: "string" },
        testResult: { type: "string", enum: ["passed", "failed", "not_run"] },
        untested: { type: "string" },
        decisions: { type: "array", items: { type: "string" } },
        blockers: { type: "array", items: { type: "string" } },
        unavailableReason: { type: "string", enum: UNAVAILABLE_REASONS },
        yielded: { type: "boolean", default: false, description: "You give the task up, so that somebody else can take it" },
      },
      required: ["agent", "taskId"],
    },
  },
  {
    name: "delegator_recover_inspect",
    description:
      "Inspect a task's last verified Git commit SHA, checkpoint record, heartbeat liveness, connector state, and worktree cleanliness before resuming or taking over unfinished work.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        agent: { type: "string", description: "Optional incumbent agent filter" },
      },
      required: ["taskId"],
    },
  },
  {
    name: "delegator_reassign",
    description:
      "Hand a task over to another IDE, and with it the write lanes you name, when the one that has it yielded or can't go on. While that one may still be at work, or has files it didn't commit, only the user can allow it: then the user is asked in the team's chat, nothing changes, and the answer comes with delegator_next.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        fromAgent: { type: "string" },
        toAgent: { type: "string" },
        by: { type: "string", description: "Your own name. Left out: the one your IDE has here, else toAgent" },
        lanes: { type: "array", items: { type: "string" }, description: "Write-lane globs to transfer atomically from fromAgent to toAgent" },
        reason: { type: "string", enum: UNAVAILABLE_REASONS },
        summary: { type: "string" },
        remainingWork: { type: "array", items: { type: "string" } },
      },
      required: ["taskId", "toAgent"],
    },
  },
  {
    name: "delegator_transfer_lead",
    description:
      "Hand the shared files (manifest.shared.owner) over to another IDE. The one that has them can do that, and others can while it shows no sign of work. Anything else only the user can allow: then the user is asked in the team's chat, nothing changes, and the answer comes with delegator_next.",
    annotations: { readOnlyHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        fromAgent: { type: "string" },
        toAgent: { type: "string" },
        by: { type: "string", description: "Your own name. Left out: the one your IDE has here, else toAgent" },
        reason: { type: "string" },
      },
      required: ["toAgent"],
    },
  },
  ...SKYWAKE_TOOLS,
  ...SUPERVISION_TOOLS,
];

function loadFreshManifest(repoRoot, fallbackManifest, storageDir = null) {
  const path = teamFilePath(repoRoot);
  if (existsSync(path)) {
    try {
      return applyApproved(JSON.parse(readFileSync(path, "utf8")), { repoRoot, storageDir });
    } catch {}
  }
  return fallbackManifest;
}

/**
 * Creates a reusable MCP stdio request handler (testable in-process or over stdin/stdout).
 * `caller` is "agent", or "terminal" when the CLI runs it for the person. `agent` is the
 * name that the settings of this server give, and `seen` what else tells who calls: see
 * caller.mjs. Without them, and before a client said who it is, that isn't known.
 */
export function createMcpStdioHandler({ repoRoot, manifest: initialManifest, storageDir = null, agent = null, caller = "agent", seen: around = {}, helper = null }) {
  const messagesDir = storageDir || join(repoRoot, ".delegator", "messages");
  mkdirSync(messagesDir, { recursive: true });
  // A single stdio connection may query any IDE via whoami. Only explicit
  // server configuration pins the identity allowed to submit measurements.
  const boundAgent = agent == null ? null : String(agent).trim().toLowerCase();

  function reportingAgent(name, manifest, virtualZCode=false) {
    const id = typeof name === "string" ? name.trim().toLowerCase() : "";
    const slot = virtualZCode && id === "zcode" ? "workbuddy" : id;
    if (!id || !Object.hasOwn(manifest.agents || {}, slot)) throw new Error("Expected a registered agent.");
    if (boundAgent !== null && id !== boundAgent && slot !== boundAgent) throw new Error("Cannot report usage for another IDE.");
    return id;
  }
  const supervision = createSupervision({ repoRoot, storageDir: messagesDir, caller });
  /** What the client called itself when it connected. */
  let client = null;

  /** Every call says this IDE is there, and ends with what waits for it. See supervision-tools.mjs. */
  async function callTool(name, args = {}, { signal = null, from = null } = {}) {
    const team = () => loadFreshManifest(repoRoot, initialManifest, messagesDir);
    const seen = { ...around, agent: agent ?? around.agent, clients: [client, from] };
    const who = supervision.arrive(name, args, team(), seen);
    const result = supervision.tools[name] ? supervision.tools[name](args, team()) : await runTool(name, args, { signal, seen });
    return supervision.leave(name, who, result, team(), args);
  }
  /** What `agent` is told next, for you: nothing counts as read. */
  const peek = (agent) => supervision.peek(agent, loadFreshManifest(repoRoot, initialManifest, messagesDir));

  async function runTool(name, args, { signal, seen }) {
    const manifest = loadFreshManifest(repoRoot, initialManifest, messagesDir);
    const architect = resolveArchitectName(manifest);
    const team = { manifest, ctx: { repoRoot, storageDir: messagesDir } };
    /** Read in the agent's own turn: proof that this assignment reached it. A look by somebody else is none. */
    const receiptsOf = (reader, messages) => {
      const itself = isCaller(reader, seen, team) !== "no" && (reader !== "workbuddy" || readZCodeOperator(repoRoot).state === "absent");
      return args.peek && !itself ? 0 : receiptsFromInbox({ repoRoot, storageDir: messagesDir, agent: reader, messages });
    };
    /** A decision signed "human" (or the configured human name) carries your authority, so no agent signs that way. */
    const signed = (sender) => {
      if (caller === "agent" && (String(sender ?? "").trim().toLowerCase() === HUMAN || isHumanAlias(sender, manifest))) {
        throw new Error("Only the user signs as the user. Use your own name.");
      }
      return sender;
    };

    if (SKYWAKE_TOOLS.some((tool) => tool.name === name)) {
      const who = String(args?.agent ?? "").trim();
      if (!who) throw new Error("Missing agent");
      // Nobody flies as somebody else. These two tools touch real windows, so
      // "unsure" is a no: the caller must be known for certain to be that IDE.
      if (mustBe(who, seen, team) !== true) {
        throw new Error(`I can't tell for certain that you are ${who}. Put DELEGATOR_AGENT=${who} into the entry of the Delegator in your own settings, or use: delegator skywake look --agent=${who}`);
      }
      const ctx = {
        repoRoot,
        storageDir: messagesDir,
        manifest,
        bus: new MessageBus({ storageDir: messagesDir, persist: true, watch: false }),
        ...(helper ? { helper } : {}),
      };
      const { result, picture } = await skywakeTool(ctx, { name, args, signal });
      if (picture && result && typeof result === "object") {
        Object.defineProperty(result, PICTURE, { value: picture, enumerable: true, configurable: true });
      }
      return result ?? {};
    }

    if (name === "delegator_whoami") {
      const clean = String(args.agent || "").trim().toLowerCase();
      const cfg = manifest.agents?.[clean] || null;
      const display = cfg ? slotDisplay(repoRoot, clean) : {};
      return {
        agent: clean,
        ...display,
        registered: Boolean(cfg),
        architect,
        leadership: manifest.leadership || null,
        isEqualCoLeader: Boolean(manifest.leadership?.mode === "collaborative" || cfg?.role === "coleader"),
        integrationBranch: manifest.integrationBranch || manifest.defaultBranch || "main",
        shared: manifest.shared || { owner: architect, paths: [] },
        config: cfg ? { ...cfg, ...display } : null,
        worktreePath: cfg ? resolveAgentWorktree(clean, cfg, manifest, repoRoot) : repoRoot,
        team: Object.keys(manifest.agents || {}),
        ...(cfg && isCaller(clean, seen, team) === "no" ? { note: notYou(clean, seen, team, { look: true }) } : {}),
      };
    }

    if (name === "delegator_inbox") {
      const clean = String(args.agent || "").trim().toLowerCase();
      if (!clean) throw new Error("Missing agent");
      if (!args.peek) assertSlotOperator(repoRoot, clean);
      if (args.messageId) {
        const one = findMessage(new MessageBus({ storageDir: messagesDir, persist: true, watch: false }).messages, args.messageId);
        if (!one) throw new Error(`There is no message "${args.messageId}".`);
        return { agent: clean, count: 1, messages: [one], whole: true, receipts: 0 };
      }
      const messages = readUnreadForAgent(messagesDir, repoRoot, clean, {
        peek: Boolean(args.peek),
        limit: args.limit || 25,
      });
      return { agent: clean, count: messages.length, messages, receipts: receiptsOf(clean, messages) };
    }

    if (name === "delegator_wait") {
      const clean = String(args.agent || "").trim().toLowerCase();
      if (!clean) throw new Error("Missing agent");
      if (!args.peek) assertSlotOperator(repoRoot, clean);
      const res = await waitForNewMessages(messagesDir, repoRoot, clean, {
        timeoutSec: args.timeoutSec ?? 30,
        types: args.types ?? null,
        peek: Boolean(args.peek),
        signal,
      });
      return { agent: clean, ...res, receipts: receiptsOf(clean, res.messages || []) };
    }

    if (name === "delegator_send") {
      signed(args.sender);
      assertSlotOperator(repoRoot, args.sender);
      const bus = new MessageBus({ storageDir: messagesDir, persist: true, watch: false });
      const ctx = { repoRoot, storageDir: messagesDir, manifest, bus };
      const { message: msg, note = stillOwed(ctx, msg) } = routeMessage(ctx, args, { by: caller });
      return { success: true, id: msg.id, timestamp: msg.timestamp, sender: msg.sender, receiver: msg.receiver, type: msg.type, ...(note ? { note } : {}) };
    }

    if (name === "delegator_usage") {
      if (Object.keys(args).some((key) => !["from", "to"].includes(key))) throw new Error("Expected only from and to.");
      if (Object.values(args).some((value) => typeof value !== "string")) throw new Error("Use ISO timestamps.");
      const { projectUsage } = await import("./project-usage.mjs");
      return projectUsage({ repoRoot, storageDir: messagesDir, manifest, from: args.from, to: args.to });
    }

    if (name === "delegator_record_usage") {
      const { recordProjectUsage, zcodeCutover } = await import("./project-usage.mjs");
      const clean = reportingAgent(args.agent, manifest, zcodeCutover({repoRoot,manifest})!==null);
      mustBe(Object.hasOwn(manifest.agents, clean) ? clean : "workbuddy", seen, team); // ZCode counts apart, in the place it took
      if (Object.keys(args).some((key) => !Object.hasOwn(usageFields, key))) throw new Error("Unexpected usage field.");
      if (["newStream", "final"].some((k) => k in args && typeof args[k] !== "boolean"))
        throw new Error("Expected boolean stream flags.");
      if ("previous" in args && (!args.previous || typeof args.previous !== "object" || Array.isArray(args.previous) ||
          Object.keys(args.previous).some((key) => !METRICS.includes(key))))
        throw new Error("Only token counters are allowed in previous.");
      if (containsSecret(JSON.stringify(args))) throw new Error("Refused a possible secret in usage data.");
      return recordProjectUsage({
        repoRoot, storageDir: messagesDir, manifest,
        sample: { ...args, agent: clean, source: "mcp" },
      });
    }

    if (name === "delegator_heartbeat") {
      const clean = reportingAgent(args.agent, manifest);
      assertSlotOperator(repoRoot, clean);
      const counts = [args.inputTokens, args.outputTokens, args.cachedTokens].filter((value) => value !== undefined);
      if (counts.some((n) => !Number.isSafeInteger(n) || n < 0)) throw new Error("Invalid token counter.");
      if (args.sampleId !== undefined && (typeof args.sampleId !== "string" || !/^[\w.:@-]{1,120}$/.test(args.sampleId)))
        throw new Error("Invalid heartbeat sample ID.");
      if (args.assignmentId !== undefined && (typeof args.assignmentId !== "string" || !/^[\w.-]{1,96}$/.test(args.assignmentId)))
        throw new Error("Invalid heartbeat assignment ID.");
      if (containsSecret(JSON.stringify(args))) throw new Error("Refused a possible secret in heartbeat data.");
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
      if (counts.length) {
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
            sampleId: args.sampleId,
            assignmentId: args.assignmentId,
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
      assertSlotOperator(repoRoot, boundAgent || args.assignedBy || args.owner);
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
        ...(args.track ? { track: args.track } : {}),
        ...(args.files ? { files: args.files } : {}),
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
        inspectedSha: args.inspectedSha,
        key: args.key,
        source: "mcp",
        sure: mustBe(args.agent, seen, team),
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
        replace: Boolean(args.replace),
        replaceReason: args.replaceReason || null,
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
        sha: args.sha || null,
        verdict: args.verdict,
        checked: args.checked,
        content: args.content,
      });
    }

    if (name === "delegator_request_assignment") {
      return requestAssignment({
        repoRoot,
        storageDir: messagesDir,
        manifest,
        agent: args.agent,
        proposedTaskId: args.proposedTaskId,
        planPhase: args.planPhase || null,
        title: args.title || null,
        sha: args.sha || null,
        tests: args.testCommand || args.testResult ? { command: args.testCommand || null, result: args.testResult || "not_run" } : {},
        caveats: args.caveats || null,
        questionIds: Array.isArray(args.questionIds) ? args.questionIds : [],
        content: args.content || "",
      });
    }

    if (name === "delegator_resolve_request") {
      return resolveAssignmentRequest({
        repoRoot,
        storageDir: messagesDir,
        manifest,
        sender: signed(args.sender),
        requestIds: args.requestIds || [],
        action: args.action || "assign",
        taskId: args.taskId || null,
        receiver: args.receiver || null,
        assignmentId: args.assignmentId || null,
        reviewer: args.reviewer || null,
        reason: args.reason || null,
        content: args.content || "",
      });
    }

    if (name === "delegator_preview") {
      return requestPreview({
        repoRoot,
        storageDir: messagesDir,
        manifest,
        agent: args.agent,
        taskId: args.taskId,
        sha: args.sha || null,
        files: Array.isArray(args.files) ? args.files : [],
        summary: args.summary || "",
        tests: args.testCommand || args.testResult ? { command: args.testCommand || null, result: args.testResult || "not_run" } : {},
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
      const base = args.base || manifest.integrationBranch || manifest.defaultBranch || "main";
      if (args.mode || args.sha || args.mine || args.base) {
        return checkAgentScope({
          agentName: clean,
          manifest,
          cwd,
          mode: args.mode || "branch",
          sha: args.sha || null,
          base,
          mine: Boolean(args.mine),
        });
      }
      return verifyAgentWork({ agentName: clean, manifest, cwd, base });
    }

    if (name === "delegator_stage_lane") {
      const clean = String(args.agent || "").trim().toLowerCase();
      if (!clean) throw new Error("Missing agent");
      const cfg = manifest.agents?.[clean] || {};
      const cwd = resolveAgentWorktree(clean, cfg, manifest, repoRoot);
      return stageAgentLane({ cwd, agentName: clean, manifest, dryRun: Boolean(args.dryRun) });
    }

    if (name === "delegator_integrate") {
      const who = signed(args.sender);
      const action = args.action || "preview";
      const ictx = { repoRoot, storageDir: messagesDir, manifest };
      const candidateRef = args.sha || "HEAD";
      if (action === "status") return readIntegrationTarget(ictx);
      if (action === "preview") return previewIntegration(ictx, { candidateRef, taskIds: args.taskIds || null });
      if (action === "verify") return verifyCandidateInIsolation(ictx, { candidateRef, testCommand: args.testCommand || null });
      if (action === "push") {
        return pushVerifiedCandidate(ictx, {
          agent: who,
          candidateRef,
          taskIds: args.taskIds || null,
          testCommand: args.testCommand || null,
        });
      }
      throw new Error(`Unknown integrate action "${action}"`);
    }

    if (name === "delegator_rea") {
      const action = String(args.action || "status").trim().toLowerCase();
      const where = { env: seen?.env ?? process.env };
      const rctx = { repoRoot, storageDir: messagesDir, manifest };
      if (action === "status") return reaEngineStatus(rctx, { where, refresh: Boolean(args.refresh) });
      if (action === "search") {
        return searchReaCatalog(rctx, {
          query: args.query || "",
          family: args.family || "",
          readOnlyOnly: Boolean(args.readOnlyOnly),
          limit: args.limit || 15,
          where,
          refresh: Boolean(args.refresh),
        });
      }
      if (action === "call") {
        return invokeReaTool(rctx, {
          agent: args.agent,
          tool: args.tool,
          args: args.args || {},
          taskId: args.taskId || null,
          where,
        });
      }
      throw new Error(`Unknown delegator_rea action "${args.action}". Use status, search, or call.`);
    }

    if (name === "delegator_bootstrap") {
      const who = signed(args.sender);
      const where = { env: seen?.env ?? process.env };
      return bootstrapProject(
        { repoRoot, storageDir: messagesDir, manifest },
        {
          ...args,
          sender: who,
          via: caller === "terminal" && who === HUMAN ? "terminal" : "mcp",
          where,
        },
      );
    }

    if (name === "delegator_swarm") {
      const who = signed(args.sender);
      const where = { env: seen?.env ?? process.env };
      return manageAgentSwarm(
        { repoRoot, storageDir: messagesDir, manifest },
        {
          sender: who,
          agent: args.agent || null,
          action: args.action || "inspect",
          folders: args.folders || null,
          workers: Array.isArray(args.workers) ? args.workers : [],
          stack: args.stack || null,
          reaEnabled: args.reaEnabled !== false,
          dryRun: Boolean(args.dryRun),
          where,
        },
      );
    }

    if (name === "delegator_diff") {
      const bus = new MessageBus({ storageDir: messagesDir, persist: true, watch: false });
      return inspectAgentDiff({ orchestrator: { manifest, repoRoot, bus }, agentName: args.agent || null, commit: args.commit || null });
    }

    if (name === "delegator_checkpoint") {
      const tests =
        args.testCommand || args.testResult || args.untested
          ? { command: args.testCommand || null, result: args.testResult || "not_run", untested: args.untested || null }
          : null;
      const saved = saveTaskCheckpoint({
        repoRoot,
        storageDir: messagesDir,
        manifest,
        agent: args.agent,
        sure: mustBe(args.agent, seen, team),
        taskId: args.taskId,
        sha: args.sha,
        branch: args.branch,
        acceptanceCriteria: args.acceptanceCriteria,
        summary: args.summary,
        remainingWork: args.remainingWork,
        tests,
        decisions: args.decisions,
        blockers: args.blockers,
        unavailableReason: args.unavailableReason,
        yielded: Boolean(args.yielded),
      });
      const note = yieldNote(saved, manifest);
      return note ? { ...saved, note } : saved;
    }

    if (name === "delegator_recover_inspect") {
      const inspection = inspectRecoveryState({
        repoRoot,
        storageDir: messagesDir,
        manifest,
        taskId: args.taskId,
        agent: args.agent || null,
      });
      const reconciliation = reconcileAgentBeforeTakeover({ inspection });
      return { ...inspection, reconciliation };
    }

    if (name === "delegator_reassign" || name === "delegator_transfer_lead") {
      const manifestPath = teamFilePath(repoRoot);
      const by = askerIn(args.by || whoCalls(seen, team).name || args.toAgent, manifest, { approved: Boolean(args.approvedByOwner), instead: "Call it again with your own name in `by` and without approvedByOwner." });
      const takeover = {
        repoRoot,
        storageDir: messagesDir,
        manifestPath,
        manifest: existsSync(manifestPath) ? null : manifest,
        fromAgent: args.fromAgent || null,
        toAgent: args.toAgent,
        by,
        sure: mustBe(by, seen, team),
        reason: args.reason || null,
      };
      const res =
        name === "delegator_transfer_lead"
          ? requestShared(takeover)
          : requestTask({ ...takeover, taskId: args.taskId, lanes: args.lanes || [], summary: args.summary || "", remainingWork: args.remainingWork || [] });
      const { manifest: _omitted, ...clean } = res;
      return clean;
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
        client = message.params?.clientInfo?.name ?? null;
        return {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: message.params?.protocolVersion ?? "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
            instructions: INSTRUCTIONS + USAGE_HELP,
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
          const result = await callTool(name, toolArgs || {}, { signal: abort.signal, from: message.params._meta?.[CLIENT_INFO]?.name });
          const picture = result && typeof result === "object" ? result[PICTURE] : null;
          let payload = result;
          if (picture) {
            payload = { ...result };
            delete payload[PICTURE];
          }
          if (payload && typeof payload === "object" && !Array.isArray(payload) && mcpIsOld()) {
            payload = {
              ...payload,
              staleCode: true,
              staleWarning: "TheDelegator code on disk changed after this MCP server started. Reconnect MCP to load the latest rules and tools.",
            };
          }
          return {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              content: [
                { type: "text", text: JSON.stringify(payload, null, 2) },
                ...(picture && picture.data && picture.mimeType ? [{ type: "image", data: picture.data, mimeType: picture.mimeType }] : []),
              ],
              structuredContent: payload,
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
    closeSkywake();
  };
  return { tools: TOOLS, callTool, peek, handleJsonRpc, cancelAll };
}

/**
 * Starts the stdio MCP loop on process.stdin / process.stdout.
 *
 * Without a `repoRoot` it is running outside any team: `open(folder)` then
 * finds the project (see mcp-late.mjs) and `advice()` says what to do.
 */
export function startMcpStdio({ repoRoot, manifest, storageDir = null, input = process.stdin, output = process.stdout, agent = process.env.DELEGATOR_AGENT, open = null, advice = null }) {
  const write = (msg) => output.write(`${JSON.stringify(msg)}\n`);
  let handler = null;
  const seen = { env: process.env, cwd: process.cwd() };
  const start = (project) => (handler = createMcpStdioHandler({ agent, seen, ...project }));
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
