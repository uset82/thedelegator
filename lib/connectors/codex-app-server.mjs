/**
 * Codex connector — starts one turn in one authorized Codex conversation, and
 * reports what it can prove about it.
 *
 * Talks to the Codex App Server (`codex app-server`): JSON-RPC messages, one
 * per line, over the child's stdio. What it relies on, all in the protocol of
 * codex-cli 0.153:
 *
 *   thread/resume { threadId }                         load the authorized conversation
 *   turn/start { threadId, input, clientUserMessageId } start the turn, tagged with our id
 *   thread/turns/list { itemsView: "full" }            find that turn again by the tag
 *   turn/started, turn/completed                       start and end signals
 *   thread/tokenUsage/updated { total, last }          running total per thread + last call
 *
 * The connector never approves anything Codex asks for: permission to start a
 * turn is not permission to run more than the conversation already allows.
 * Every approval request is declined and reported.
 *
 * On Unix the IDE's own app-server can be reached through `codex app-server
 * proxy`; on Windows that lifecycle is unavailable, so this connector runs its
 * own app-server on the same conversation. Pass `args` to choose.
 */

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { VERSION } from "../version.mjs";

export const CODEX_CONNECTOR = "codex-app-server";

// What the connector answers when Codex asks for a decision only a person may make.
const DECLINES = {
  "item/commandExecution/requestApproval": { decision: "decline" },
  "item/fileChange/requestApproval": { decision: "decline" },
  "item/permissions/requestApproval": { permissions: {}, scope: "turn" },
  "item/tool/requestUserInput": { answers: {} },
  "mcpServer/elicitation/request": { action: "decline" },
  "item/tool/call": { contentItems: [], success: false },
};

class ConnectorError extends Error {
  constructor(message, { turnStartSent = false, rejectedByServer = false, code = null } = {}) {
    super(message);
    this.turnStartSent = turnStartSent;
    this.rejectedByServer = rejectedByServer;
    this.code = code;
  }
}

/**
 * @param {Object} [opts]
 * @param {string} [opts.command]  - the codex executable
 * @param {string[]} [opts.args]   - default ["app-server"]
 * @param {string} [opts.cwd]
 * @param {Object} [opts.env]
 * @param {number} [opts.requestTimeoutMs]   - any request, starting the server included
 * @param {number} [opts.turnStartTimeoutMs] - how long a turn/start reply may take before it counts as lost
 * @param {Function} [opts.spawnImpl] - for tests
 */
export function createCodexAppServerConnector({
  command = process.platform === "win32" ? "codex.cmd" : "codex",
  args = ["app-server"],
  cwd = process.cwd(),
  env = process.env,
  requestTimeoutMs = 30_000,
  turnStartTimeoutMs = requestTimeoutMs,
  spawnImpl = spawn,
} = {}) {
  const events = new EventEmitter();
  let child = null;
  let ready = null;
  let nextId = 1;
  const pending = new Map();
  const resumed = new Set();

  const failAll = (err) => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };

  function send(obj) {
    if (!child || !child.stdin.writable) throw new ConnectorError("codex app-server is not running");
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  function request(method, params, { timeoutMs = requestTimeoutMs, onSent = null } = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new ConnectorError(`${method}: no reply after ${timeoutMs} ms`, { code: "TIMEOUT" }));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, {
        method,
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        send({ id, method, params });
        onSent?.();
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  function onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // not ours to interpret
    }
    if (!msg || typeof msg !== "object") return;

    if (msg.id != null && !msg.method) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.error) {
        p.reject(new ConnectorError(`${p.method}: ${msg.error.message || "refused"}`, { rejectedByServer: true, code: msg.error.code ?? null }));
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    if (msg.method && msg.id != null) {
      const answer = DECLINES[msg.method];
      events.emit("approval_requested", { method: msg.method, threadId: msg.params?.threadId ?? null, turnId: msg.params?.turnId ?? null });
      try {
        if (answer) send({ id: msg.id, result: answer });
        else send({ id: msg.id, error: { code: -32601, message: `thedelegator does not answer ${msg.method}` } });
      } catch {}
      return;
    }

    const p = msg.params || {};
    if (msg.method === "turn/started") {
      events.emit("turn_started", { threadId: p.threadId ?? null, turnId: p.turn?.id ?? null, status: p.turn?.status ?? null });
    } else if (msg.method === "turn/completed") {
      events.emit("turn_completed", {
        threadId: p.threadId ?? null,
        turnId: p.turn?.id ?? null,
        status: p.turn?.status ?? "completed",
        durationMs: Number.isFinite(p.turn?.durationMs) ? p.turn.durationMs : null,
        error: p.turn?.error?.message ?? null,
      });
    } else if (msg.method === "thread/tokenUsage/updated") {
      events.emit("usage", { threadId: p.threadId ?? null, turnId: p.turnId ?? null, total: p.tokenUsage?.total ?? null, last: p.tokenUsage?.last ?? null });
    }
  }

  function start() {
    if (ready) return ready;
    const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
    // Nobody sits in front of this one, so its hooks don't wait for messages at the end of a turn.
    child = spawnImpl(command, args, { cwd, env: { ...env, DELEGATOR_LISTEN: "0" }, stdio: ["pipe", "pipe", "pipe"], shell: useShell, windowsHide: true });
    const proc = child;
    createInterface({ input: proc.stdout }).on("line", onLine);
    proc.stderr?.on("data", (d) => events.emit("stderr", String(d)));
    proc.on("error", (err) => {
      failAll(new ConnectorError(`could not run ${command}: ${err.message}`));
      if (child === proc) {
        child = null;
        ready = null;
        resumed.clear();
      }
    });
    proc.on("exit", (code, signal) => {
      failAll(new ConnectorError(`codex app-server exited (${code ?? signal})`, { code: "EXITED" }));
      events.emit("exit", { code, signal });
      if (child === proc) {
        child = null;
        ready = null;
        resumed.clear();
      }
    });
    ready = request("initialize", { clientInfo: { name: "thedelegator", title: "TheDelegator", version: VERSION } }).then((res) => {
      send({ method: "initialized" });
      return res;
    });
    ready.catch(() => {
      ready = null;
    });
    return ready;
  }

  async function ensureThread(threadId) {
    if (!threadId) throw new ConnectorError("no conversation id");
    await start();
    if (resumed.has(threadId)) return;
    await request("thread/resume", { threadId, excludeTurns: true });
    resumed.add(threadId);
  }

  return {
    name: CODEX_CONNECTOR,

    capabilities() {
      return { canStartTurn: true, canFindTurn: true, usage: "live", usageScope: "session" };
    },

    on(event, fn) {
      events.on(event, fn);
      return () => events.off(event, fn);
    },

    /**
     * Start one turn. Errors say whether the start request ever left
     * (`turnStartSent`) and whether Codex answered no (`rejectedByServer`):
     * only a request that left without an answer is a reason to go looking
     * for the turn — and never a reason to send another.
     */
    async startTurn({ threadId, text, clientId }) {
      try {
        await ensureThread(threadId);
      } catch (err) {
        throw err instanceof ConnectorError ? Object.assign(err, { turnStartSent: false }) : new ConnectorError(err.message);
      }
      let sent = false;
      try {
        const res = await request(
          "turn/start",
          { threadId, input: [{ type: "text", text, text_elements: [] }], clientUserMessageId: clientId },
          { timeoutMs: turnStartTimeoutMs, onSent: () => (sent = true) },
        );
        return { turnId: res?.turn?.id ?? null, status: res?.turn?.status ?? null };
      } catch (err) {
        const e = err instanceof ConnectorError ? err : new ConnectorError(err.message);
        e.turnStartSent = sent;
        throw e;
      }
    },

    /** The turn that carries our tag, or null when none does. */
    async findTurnByClientId({ threadId, clientId, limit = 30 }) {
      await ensureThread(threadId);
      const res = await request("thread/turns/list", { threadId, limit, sortDirection: "desc", itemsView: "full" });
      for (const turn of res?.data || []) {
        for (const item of turn?.items || []) {
          if (item?.type === "userMessage" && item.clientId === clientId) return { turnId: turn.id, status: turn.status ?? null };
        }
      }
      return null;
    },

    async close() {
      const proc = child;
      child = null;
      ready = null;
      resumed.clear();
      failAll(new ConnectorError("connector closed"));
      if (!proc) return;
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 2000);
        t.unref?.();
        proc.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
        try {
          proc.stdin.end();
          proc.kill();
        } catch {
          resolve();
        }
      });
    },
  };
}

/** Turn a Codex token notification into a usage sample (see lib/usage.mjs). */
export function codexUsageSample({ agent, assignmentId = null, taskId = null, notification, now = new Date() }) {
  const total = notification?.total;
  if (!total || !notification.threadId) return null;
  const last = notification.last || null;
  const pick = (u) => ({
    inputTokens: u?.inputTokens,
    outputTokens: u?.outputTokens,
    cachedInputTokens: u?.cachedInputTokens,
    reasoningOutputTokens: u?.reasoningOutputTokens,
  });
  const sample = {
    agent,
    connector: CODEX_CONNECTOR,
    source: "connector",
    streamId: notification.threadId,
    turnId: notification.turnId,
    assignmentId,
    taskId,
    ts: new Date(now).toISOString(),
    scope: "session",
    kind: "cumulative",
    ...pick(total),
  };
  if (last) {
    // `total - last` is the thread's count just before this call: the base
    // that keeps the conversation's earlier history out of this task.
    const prev = {};
    for (const [k, v] of Object.entries(pick(total))) {
      const l = last[k];
      if (Number.isFinite(v) && Number.isFinite(l) && v >= l) prev[k] = v - l;
    }
    sample.previous = prev;
  }
  return sample;
}
