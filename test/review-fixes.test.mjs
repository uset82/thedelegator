/**
 * Regressions found reviewing v2 (526ddb7) against docs/v2-contract.md:
 * an approval was shown as a merge, one decision could reopen two deliveries,
 * and a filtered or limited inbox read marked unseen messages as read.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageBus } from "../lib/bus.mjs";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { buildTaskLedger } from "../lib/tasks.mjs";

const manifest = {
  defaultBranch: "main",
  shared: { owner: "claude", paths: ["package.json"] },
  agents: {
    claude: { role: "architect", owns: ["docs/**"] },
    codex: { role: "builder", owns: ["web/**"] },
  },
};

function room() {
  const root = mkdtempSync(join(tmpdir(), "delegator-review-"));
  const storageDir = join(root, ".delegator", "messages");
  const bus = new MessageBus({ storageDir, persist: true });
  const mcp = createMcpStdioHandler({ repoRoot: root, manifest, storageDir });
  return { root, storageDir, bus, mcp, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("an approval is 'accepted'; only git (or an explicit update) makes it 'merged'", () => {
  const r = room();
  try {
    r.bus.publish({ sender: "claude", receiver: "codex", type: "task_assign", content: "C10 — patch favourites", metadata: { taskId: "C10" } });
    r.bus.publish({ sender: "codex", receiver: "claude", type: "review_request", content: "C10 ready", metadata: { taskId: "C10", commit: "8115ede" } });
    r.bus.publish({ sender: "claude", receiver: "codex", type: "review_decision", content: "C10 aprobada", metadata: { taskId: "C10", verdict: "approved" } });

    const plain = buildTaskLedger({ repoRoot: r.root, storageDir: r.storageDir, messages: r.bus.messages, agentNames: ["claude", "codex"] });
    assert.equal(plain.tasks.C10.status, "accepted");
    assert.equal(plain.byStatus.merged.length, 0);
    assert.equal(plain.qualityByAgent.codex.firstPassRate, 100, "quality counts the approval");

    const withGit = buildTaskLedger({
      repoRoot: r.root,
      storageDir: r.storageDir,
      messages: r.bus.messages,
      agentNames: ["claude", "codex"],
      isIntegrated: (sha) => sha === "8115ede",
    });
    assert.equal(withGit.tasks.C10.status, "merged");
    assert.equal(withGit.tasks.C10.mergedVia, "git");
  } finally {
    r.cleanup();
  }
});

test("a decision that names no task does not reopen two open deliveries at once", () => {
  const r = room();
  try {
    for (const id of ["C1", "C2"]) {
      r.bus.publish({ sender: "claude", receiver: "codex", type: "task_assign", content: `${id} — work`, metadata: { taskId: id } });
      r.bus.publish({ sender: "codex", receiver: "claude", type: "review_request", content: `${id} ready`, metadata: { taskId: id, commit: id === "C1" ? "1111111" : "2222222" } });
    }
    r.bus.publish({ sender: "claude", receiver: "codex", type: "review_decision", content: "needs another pass", metadata: { verdict: "changes_requested" } });
    const ledger = buildTaskLedger({ repoRoot: r.root, storageDir: r.storageDir, messages: r.bus.messages, agentNames: ["codex"] });
    assert.equal(ledger.tasks.C1.status, "needs_review");
    assert.equal(ledger.tasks.C2.status, "needs_review");
  } finally {
    r.cleanup();
  }
});

test("a filtered wait returns what it consumes: a question before the assignment is not lost", async () => {
  const r = room();
  try {
    r.bus.publish({ sender: "claude", receiver: "codex", type: "question", content: "Which branch did you test?" });
    r.bus.publish({ sender: "claude", receiver: "codex", type: "task_assign", content: "C3 — next task" });

    const woke = await r.mcp.callTool("delegator_wait", { agent: "codex", timeoutSec: 2, types: ["task_assign"] });
    assert.deepEqual(woke.messages.map((m) => m.type), ["question", "task_assign"]);
    const after = await r.mcp.callTool("delegator_inbox", { agent: "codex" });
    assert.equal(after.count, 0, "nothing returned twice");

    r.bus.publish({ sender: "claude", receiver: "codex", type: "question", content: "Still there?" });
    const quiet = await r.mcp.callTool("delegator_wait", { agent: "codex", timeoutSec: 1, types: ["task_assign"] });
    assert.equal(quiet.timedOut, true, "a question alone does not wake a wait for assignments");
    const kept = await r.mcp.callTool("delegator_inbox", { agent: "codex" });
    assert.deepEqual(kept.messages.map((m) => m.content), ["Still there?"], "…and it is still unread afterwards");
  } finally {
    r.cleanup();
  }
});

test("an inbox read past its limit returns the oldest first and leaves the rest unread", async () => {
  const r = room();
  try {
    for (let i = 1; i <= 30; i++) r.bus.publish({ sender: "claude", receiver: "codex", type: "progress_report", content: `note ${i}` });
    const first = await r.mcp.callTool("delegator_inbox", { agent: "codex", limit: 25 });
    assert.equal(first.count, 25);
    assert.equal(first.messages[0].content, "note 1");
    const rest = await r.mcp.callTool("delegator_inbox", { agent: "codex", limit: 25 });
    assert.deepEqual(rest.messages.map((m) => m.content), ["note 26", "note 27", "note 28", "note 29", "note 30"]);
  } finally {
    r.cleanup();
  }
});
