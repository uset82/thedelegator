/**
 * One view of unread mail for `next`, `inbox` and long-polling `wait`.
 *
 * Unread mail is a message addressed to the agent (`receiver` or
 * `metadata.to`) that has not been put in front of them. Reading marks the
 * mail delivered. It does not close an answer duty: that stays until the
 * question is answered.
 *
 * `.delegator/supervision/seen/` is the record of what was shown.
 * `.delegator/cursors/<agent>.json` moves only through the oldest contiguous
 * consumed prefix, so a later read never hides an earlier unseen message.
 *
 * `peek: true` writes neither seen nor the cursor.
 *
 * Antigravity wires these into `lib/mcp-stdio.mjs` (`readUnreadForAgent`,
 * `waitForNewMessages`) and `lib/supervision-tools.mjs` (`nextStep`).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { markAgentCursorRead, readAgentCursors } from "./board.mjs";
import { markSeen, seenAt } from "./presence.mjs";
import { stateDir, watchFolder } from "./store.mjs";

const clean = (v) => String(v ?? "").trim().toLowerCase();

const messagesDirOf = (repoRoot, storageDir) => storageDir || join(repoRoot, ".delegator", "messages");
const fileNameFor = (msg) => `${String(msg.timestamp ?? "").replace(/[:.]/g, "-")}_${msg.id}.json`;

function ctxOf(storageDir, repoRoot) {
  return { repoRoot, storageDir };
}

/** True when this message is for `agent`: named as receiver, or listed in metadata.to. */
export function addressedTo(message, agent) {
  const me = clean(agent);
  if (!message || !me) return false;
  const from = clean(message.sender);
  if (!from || from === me) return false;
  const to = clean(message.receiver);
  const named = Array.isArray(message.metadata?.to) ? message.metadata.to.map(clean) : [];
  if (named.includes(me) || named.includes("all")) return true;
  return to === me || to === "all" || to === "*";
}

function loadMessages(storageDir) {
  if (!existsSync(storageDir)) return [];
  const out = [];
  for (const file of readdirSync(storageDir).filter((f) => f.endsWith(".json")).sort()) {
    try {
      const m = JSON.parse(readFileSync(join(storageDir, file), "utf8"));
      if (!m || typeof m.sender !== "string" || typeof m.receiver !== "string") continue;
      out.push({ file, m });
    } catch {}
  }
  return out;
}

function consumed(ctx, agent, message, cursor) {
  if (seenAt(ctx, message.id, agent)) return true;
  // A cursor alone never hides a message that was not shown: next and inbox
  // must agree. The cursor is only a high-water mark of the consumed prefix.
  void cursor;
  return false;
}

function unreadOf(storageDir, repoRoot, agentName) {
  const cleanAgent = clean(agentName);
  const ctx = ctxOf(storageDir, repoRoot);
  const cursors = readAgentCursors({ repoRoot, storageDir, agentNames: [cleanAgent] });
  const lastCursor = cursors[cleanAgent]?.lastCursor || "";
  return loadMessages(storageDir).filter(({ file, m }) => {
    if (!addressedTo(m, cleanAgent)) return false;
    if (consumed(ctx, cleanAgent, m, lastCursor)) return false;
    // Messages at or before the cursor that were never shown stay unread.
    void file;
    return true;
  });
}

function advancePrefix(storageDir, repoRoot, agentName) {
  const cleanAgent = clean(agentName);
  const ctx = ctxOf(storageDir, repoRoot);
  let last = "";
  for (const { file, m } of loadMessages(storageDir)) {
    if (!addressedTo(m, cleanAgent)) {
      last = file;
      continue;
    }
    if (!seenAt(ctx, m.id, cleanAgent)) break;
    last = file;
  }
  if (last) markAgentCursorRead({ repoRoot, storageDir, agentName: cleanAgent, upTo: last });
  return last;
}

/**
 * Unread messages for one agent, oldest first.
 * Same argument order as the current MCP helper, so the lead can swap the call.
 */
export function readUnreadForAgent(storageDir, repoRoot, agentName, { peek = false, types = null, limit = 25 } = {}) {
  const cleanAgent = clean(agentName);
  mkdirSync(storageDir, { recursive: true });
  const typeSet = Array.isArray(types) && types.length ? new Set(types) : null;
  const unread = unreadOf(storageDir, repoRoot, cleanAgent);

  if (typeSet && !unread.some(({ m }) => typeSet.has(m.type || "progress_report"))) return [];

  const page = unread.slice(0, Math.max(1, Number(limit) || 25));
  if (!peek && page.length > 0) {
    const ctx = ctxOf(storageDir, repoRoot);
    markSeen(ctx, { agent: cleanAgent, ids: page.map(({ m }) => m.id) });
    advancePrefix(storageDir, repoRoot, cleanAgent);
  }
  return page.map(({ m }) => m);
}

/** Mark specific messages delivered without touching later unread ones. */
export function markMailConsumed(storageDir, repoRoot, agentName, ids = []) {
  const cleanAgent = clean(agentName);
  const ctx = ctxOf(storageDir, repoRoot);
  markSeen(ctx, { agent: cleanAgent, ids });
  return advancePrefix(storageDir, repoRoot, cleanAgent);
}

/**
 * Wait until unseen mail arrives, or `timeoutSec` ends.
 * Items already consumed through `next` or `inbox` are not replayed.
 */
export function waitForNewMessages(storageDir, repoRoot, agentName, { timeoutSec = 30, types = null, peek = false, signal = null } = {}) {
  mkdirSync(storageDir, { recursive: true });
  const immediate = readUnreadForAgent(storageDir, repoRoot, agentName, { peek, types });
  if (immediate.length > 0) {
    return Promise.resolve({ timedOut: false, messages: immediate });
  }

  const deadlineMs = Math.min(120, Math.max(1, Number(timeoutSec) || 30)) * 1000;
  return new Promise((resolve, reject) => {
    let done = false;
    let watcher = null;
    let poller = null;
    let timer = null;

    const finish = (timedOut, messages, error = null) => {
      if (done) return;
      done = true;
      try {
        watcher?.close();
      } catch {}
      clearInterval(poller);
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ timedOut, messages });
    };

    signal?.addEventListener("abort", () => finish(true, []), { once: true });

    const check = () => {
      if (done) return;
      try {
        const fresh = readUnreadForAgent(storageDir, repoRoot, agentName, { peek, types });
        if (fresh.length > 0) finish(false, fresh);
      } catch (error) {
        finish(false, [], error);
      }
    };

    try {
      watcher = watchFolder(storageDir, () => setTimeout(check, 25));
    } catch {}
    poller = setInterval(check, 500);
    timer = setTimeout(() => finish(true, []), deadlineMs);
  });
}

/** Snapshot of cursor and seen files, for tests that peek must change nothing. */
export function mailMarks(storageDir, repoRoot, agentName) {
  const ctx = ctxOf(storageDir, repoRoot);
  const agent = clean(agentName);
  const cursorFile = join(stateDir(ctx), "cursors", `${agent}.json`);
  let cursor = null;
  try {
    cursor = JSON.parse(readFileSync(cursorFile, "utf8"));
  } catch {}
  const seenDir = join(stateDir(ctx), "supervision", "seen");
  const seen = existsSync(seenDir) ? readdirSync(seenDir).filter((f) => f.endsWith(`~${agent}.json`)).sort() : [];
  return { cursor, seen };
}

export { fileNameFor, messagesDirOf };
