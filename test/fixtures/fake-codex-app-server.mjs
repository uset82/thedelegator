#!/usr/bin/env node
/**
 * A stand-in for `codex app-server`: the JSON-RPC subset the Codex connector
 * uses, one message per line on stdio. Threads and turns live in a JSON file
 * (FAKE_CODEX_STATE) so several fake servers share one conversation history,
 * the way several real ones share ~/.codex.
 *
 * FAKE_CODEX_MODE:
 *   normal               reply to turn/start, stream usage, complete the turn
 *   drop_reply           create the turn but never answer turn/start
 *   drop_reply_no_turn   neither create the turn nor answer
 *   reject               answer turn/start with an error
 *   approval             like normal, but ask the client to approve a command first
 * FAKE_CODEX_THREADS     comma-separated thread ids that exist (default: any)
 * FAKE_CODEX_TURN_MS     how long a turn runs (default 50)
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const STATE = process.env.FAKE_CODEX_STATE;
const MODE = process.env.FAKE_CODEX_MODE || "normal";
const THREADS = process.env.FAKE_CODEX_THREADS ? process.env.FAKE_CODEX_THREADS.split(",") : null;
const TURN_MS = Number(process.env.FAKE_CODEX_TURN_MS || 50);

const load = () => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { threads: {}, turnStarts: 0, answers: [] });
function save(mutate) {
  const s = load();
  mutate(s);
  const tmp = `${STATE}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2));
  renameSync(tmp, STATE);
  return s;
}

const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const pendingAsks = new Map();
let askId = 1000;

function usage(total, last) {
  const u = (n) => ({ inputTokens: n.in, outputTokens: n.out, cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0, totalTokens: n.in + n.out });
  return { total: u(total), last: u(last), modelContextWindow: null };
}

async function runTurn(threadId, turnId) {
  send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress", items: [] } } });
  if (MODE === "approval") {
    const id = askId++;
    const answered = new Promise((resolve) => pendingAsks.set(id, resolve));
    send({ id, method: "item/commandExecution/requestApproval", params: { threadId, turnId, itemId: "cmd1", command: "git push" } });
    const answer = await answered;
    save((s) => s.answers.push(answer));
  }
  // The conversation already had 1000 input / 200 output tokens before this turn.
  send({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: usage({ in: 1500, out: 320 }, { in: 500, out: 120 }) } });
  await new Promise((r) => setTimeout(r, TURN_MS / 2));
  send({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: usage({ in: 2100, out: 440 }, { in: 600, out: 120 }) } });
  await new Promise((r) => setTimeout(r, TURN_MS / 2));
  save((s) => {
    const t = s.threads[threadId].turns.find((x) => x.id === turnId);
    if (t) t.status = "completed";
  });
  send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [], durationMs: TURN_MS } } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id != null && !msg.method) {
    pendingAsks.get(msg.id)?.(msg.result ?? msg.error);
    pendingAsks.delete(msg.id);
    return;
  }
  const { id, method, params = {} } = msg;
  if (id == null) return; // notifications, e.g. initialized

  if (method === "initialize") return send({ id, result: { userAgent: "fake-codex/0.0" } });

  if (method === "thread/resume") {
    if (THREADS && !THREADS.includes(params.threadId)) return send({ id, error: { code: -32600, message: `thread not found: ${params.threadId}` } });
    save((s) => {
      s.threads[params.threadId] ||= { turns: [] };
    });
    return send({ id, result: { thread: { id: params.threadId, turns: [] } } });
  }

  if (method === "turn/start") {
    if (MODE === "reject") return send({ id, error: { code: -32000, message: "turn refused" } });
    if (MODE === "drop_reply_no_turn") return;
    const turnId = randomUUID();
    save((s) => {
      s.turnStarts += 1;
      s.threads[params.threadId] ||= { turns: [] };
      s.threads[params.threadId].turns.push({
        id: turnId,
        status: "inProgress",
        items: [{ type: "userMessage", id: randomUUID(), clientId: params.clientUserMessageId ?? null, content: params.input }],
      });
    });
    if (MODE === "drop_reply") return;
    send({ id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
    void runTurn(params.threadId, turnId);
    return;
  }

  if (method === "thread/turns/list") {
    const turns = [...(load().threads[params.threadId]?.turns || [])].reverse();
    return send({ id, result: { data: turns.slice(0, params.limit || 30), nextCursor: null, backwardsCursor: null } });
  }

  send({ id, error: { code: -32601, message: `fake: no ${method}` } });
});
