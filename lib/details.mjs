/**
 * What Details shows about the whole team: each folder, the board, the numbers.
 *
 * Git is asked once per folder and all of them at the same time, so a team that
 * works in one folder doesn't wait for the same answer seven times.
 */

import { existsSync } from "node:fs";
import { integrationCheck, resolveArchitectName } from "./board.mjs";
import { git, mainOf, mainRef } from "./changes.mjs";
import { chatOf } from "./chat.mjs";
import { forYou, isProgram } from "./chat-view.mjs";
import { ownFolder } from "./edit-rules.mjs";
import { situation, taskState } from "./obligations.mjs";
import { touched } from "./presence.mjs";
import { buildTaskLedger } from "./tasks.mjs";
import { memberNames } from "./team.mjs";
import { buildTelemetrySnapshot } from "./telemetry.mjs";
import { taskIdOf } from "./threads.mjs";
import { snippet } from "./words.mjs";

const MOST_EVENTS = 200;
const clean = (name) => String(name ?? "").trim().toLowerCase();

// ── folders ──────────────────────────────────────────────────────────────────

/** The branch, where it stands against main, and which files have changes that aren't in a commit. */
async function lookAt(folder, manifest) {
  const status = await git(["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"], folder);
  if (status === null) return { branch: null, changed: [], ahead: 0, behind: 0 };
  const parts = status.split("\0").filter(Boolean);
  const changed = [];
  let branch = null;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.startsWith("# branch.head ")) branch = part.slice(14);
    else if (part.startsWith("? ")) changed.push(part.slice(2));
    // "1 XY sub mH mI mW hH hI path", and a moved file has a score too, with its old path next.
    else if (part.startsWith("1 ")) changed.push(part.split(" ").slice(8).join(" "));
    else if (part.startsWith("2 ")) changed.push(part.split(" ").slice(9).join(" "), parts[++i]);
    else if (part.startsWith("u ")) changed.push(part.split(" ").slice(10).join(" "));
  }
  const main = await mainRef(manifest, folder);
  const counts = main && (await git(["rev-list", "--left-right", "--count", `${main}...HEAD`], folder));
  const [behind = 0, ahead = 0] = (counts || "").trim().split(/\s+/).map(Number);
  return { branch: branch === "(detached)" ? "no branch" : branch, changed, ahead, behind };
}

export async function foldersOf({ repoRoot, storageDir, manifest }) {
  const asked = new Map();
  const look = (folder) => asked.get(folder) ?? asked.set(folder, lookAt(folder, manifest)).get(folder);
  return Promise.all(
    memberNames(manifest).map(async (name) => {
      const own = ownFolder(name, manifest, repoRoot);
      const missing = Boolean(own && !existsSync(own));
      const shared = !own || missing;
      const { branch, changed, ahead, behind } = await look(shared ? repoRoot : own);
      // In a shared folder an IDE answers for what its own hooks saw it edit.
      const mine = shared ? new Set(touched({ repoRoot, storageDir }, name).map((t) => t.path)) : null;
      return { name, shared, missing, branch, changed: mine ? changed.filter((p) => mine.has(p)).length : changed.length, ahead: shared ? 0 : ahead, behind: shared ? 0 : behind };
    }),
  );
}

// ── the board ────────────────────────────────────────────────────────────────

const COLUMN = { assigned: "todo", working: "working", rework: "working", needs_review: "review", accepted: "done", merged: "done" };

/** Would this commit go into main without somebody having to choose lines? Null when git can't say. */
async function mergesInto(main, sha, folder) {
  const { code, out } = await git(["merge-tree", "--write-tree", "--name-only", "--no-messages", main, sha], folder, { any: true });
  if (code === 0) return { clean: true, files: [] };
  // The tree first, then every file somebody has to choose in.
  const [tree, ...files] = String(out ?? "").split("\n").map((l) => l.trim());
  return code === 1 && /^[0-9a-f]{40,64}$/.test(tree) ? { clean: false, files: [...new Set(files.filter(Boolean))].slice(0, 8) } : null;
}

function ledgerOf({ repoRoot, storageDir, manifest, bus }) {
  return buildTaskLedger({ repoRoot, storageDir, messages: bus.messages, agentNames: memberNames(manifest), architectName: resolveArchitectName(manifest), isIntegrated: integrationCheck(manifest, repoRoot) });
}

async function tasksOf(ctx, ledger) {
  const { repoRoot, manifest } = ctx;
  const mainHere = await mainRef(manifest, repoRoot);
  // The ledger moves a task when somebody says so. An IDE that works on it without a word counts too.
  const s = situation(ctx);
  const started = new Set(s.work.filter((a) => !a.superseded && taskState(s, a).state === "working").map((a) => a.taskId));
  return Promise.all(
    ledger.list
      .filter((t) => COLUMN[t.status])
      .map(async (t) => {
        const own = ownFolder(t.owner ?? "", manifest, repoRoot);
        const folder = own && existsSync(own) ? own : repoRoot;
        const main = folder === repoRoot ? mainHere : await mainRef(manifest, folder);
        const merges = t.status === "needs_review" && t.commit && main ? await mergesInto(main, t.commit, folder) : null;
        return { id: t.id, title: t.title || t.id, who: t.owner || null, column: t.status === "assigned" && started.has(t.id) ? "working" : COLUMN[t.status], status: t.status, at: t.updatedAt, commit: t.commit ?? null, rounds: t.reworkCount ?? 0, merges };
      }),
  );
}

// ── the numbers ──────────────────────────────────────────────────────────────

/** Tokens come from the IDEs' own logs and from what they report. Without either it is null, never zero. */
function numbersOf({ repoRoot, storageDir, manifest }, ledger, samples) {
  const names = memberNames(manifest);
  const { agents } = buildTelemetrySnapshot({ repoRoot, storageDir, agentNames: names, extraSamplesByAgent: samples });
  return names.map((name) => {
    const t = agents[name];
    const q = ledger.qualityByAgent[name] ?? {};
    return {
      name,
      tokens: t?.hasTokenData ? { in: t.totals.inputTokens, out: t.totals.outputTokens, cached: t.totals.cachedTokens, minute: t.tokPerMin5m, last30: t.sparkline30m, at: t.lastSampleAt } : null,
      tasks: { all: q.totalTasks ?? 0, done: q.acceptedCount ?? 0, firstTry: q.firstPassRate ?? null, tookMs: q.avgCycleTimeMs ?? null },
    };
  });
}

// ── every message ────────────────────────────────────────────────────────────

/** What a message is for. The page has a word for each. */
const KIND = { task_assign: "task", task_claim: "taken", review_request: "delivery", review_decision: "decision", question: "question", spec: "plan", system_event: "note" };
const kindOf = (m) => KIND[m.type] ?? "message";
const textOf = (m) => (isProgram(clean(m.sender)) ? forYou(String(m.content ?? "")) : String(m.content ?? ""));

function lineOf(m, manifest) {
  const sha = m.metadata?.sha ?? m.metadata?.commit ?? null;
  return { id: m.id, at: m.timestamp, by: clean(m.sender), to: clean(m.receiver) || "all", kind: kindOf(m), chat: chatOf(m, manifest), taskId: taskIdOf(m), commit: sha ? String(sha).slice(0, 7) : null, text: textOf(m) };
}

/** As it was sent, the newest first. `who` said it or got it; every word has to be in it. */
export function messagesOf({ manifest, bus }, { who = "", kind = "", words = "", most = 100 } = {}) {
  const wanted = String(words ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const name = clean(who);
  const hits = bus.messages.filter((m) => {
    if (name && clean(m.sender) !== name && clean(m.receiver) !== name && !m.metadata?.to?.includes(name)) return false;
    if (kind && kindOf(m) !== kind) return false;
    if (!wanted.length) return true;
    const all = `${taskIdOf(m) ?? ""} ${m.metadata?.sha ?? m.metadata?.commit ?? ""} ${m.metadata?.branch ?? ""} ${m.content}`.toLowerCase();
    return wanted.every((w) => all.includes(w));
  });
  return { count: hits.length, items: hits.slice(-Math.min(Math.max(Number(most) || 100, 1), 2000)).reverse().map((m) => lineOf(m, manifest)) };
}

/** Who said something when, for the line of each IDE. */
const eventsOf = ({ manifest, bus }) => bus.messages.slice(-MOST_EVENTS).map((m) => ({ ...lineOf(m, manifest), text: snippet(textOf(m), 130) }));

/**
 * @param {object} ctx  { repoRoot, storageDir, manifest, bus }
 * @param {Record<string, object[]>} [samples]  token samples read from the IDEs' own logs
 */
export async function detailsView(ctx, samples = {}) {
  const ledger = ledgerOf(ctx);
  const [folders, tasks] = await Promise.all([foldersOf(ctx), tasksOf(ctx, ledger)]);
  return { main: mainOf(ctx.manifest), messages: ctx.bus.messages.length, folders, tasks, numbers: numbersOf(ctx, ledger, samples), events: eventsOf(ctx) };
}
