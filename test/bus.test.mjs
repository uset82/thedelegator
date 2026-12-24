import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageBus } from "../lib/bus.mjs";
import { watchFolder } from "../lib/store.mjs";
import { emptyFolder, eventually, postFromAnotherProcess } from "./helpers.mjs";

const removeDir = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

test("bus publishes and routes targeted messages", () => {
  const bus = new MessageBus({ persist: false });
  const receivedClaude = [];
  const receivedCodex = [];

  bus.subscribe("claude", (msg) => receivedClaude.push(msg));
  bus.subscribe("codex", (msg) => receivedCodex.push(msg));

  bus.publish({
    sender: "claude",
    receiver: "codex",
    content: "Task for codex",
  });

  bus.publish({
    sender: "codex",
    receiver: "claude",
    content: "Report for claude",
  });

  bus.publish({
    sender: "system",
    receiver: "all",
    content: "Broadcast event",
  });

  assert.equal(receivedCodex.length, 2); // target + broadcast
  assert.equal(receivedClaude.length, 2); // target + broadcast
});

test("bus persists and reloads message history from disk", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "delegator-bus-test-"));
  try {
    const bus1 = new MessageBus({ storageDir: tempDir, persist: true });
    bus1.publish({ sender: "claude", receiver: "codex", content: "Persisted message 1" });
    bus1.publish({ sender: "codex", receiver: "claude", content: "Persisted message 2" });

    assert.equal(bus1.getHistory().length, 2);

    // Create new bus pointing to same storage
    const bus2 = new MessageBus({ storageDir: tempDir, persist: true });
    const history = bus2.getHistory();
    assert.equal(history.length, 2);
    assert.equal(history[0].content, "Persisted message 1");
    assert.equal(history[1].content, "Persisted message 2");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("a watching bus picks up message files another process writes, and announces each once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-bus-watch-"));
  const bus = new MessageBus({ storageDir: dir, persist: true, watch: true });
  try {
    const announced = [];
    bus.on("message", (msg) => announced.push(msg.content));

    bus.publish({ sender: "claude", receiver: "codex", content: "published here" });
    postFromAnotherProcess(dir, { sender: "codex", receiver: "claude", type: "review_request", content: "written elsewhere" });

    await eventually(() => announced.includes("written elsewhere"));
    // A further scan, and time for the watcher to fire again, must not repeat
    // either message: not ours (we wrote it) and not theirs (already read).
    bus.syncFromDisk();
    await new Promise((resolve) => setTimeout(resolve, 150));

    assert.deepEqual(announced, ["published here", "written elsewhere"]);
    assert.deepEqual(
      bus.getHistory().map((m) => m.content),
      ["published here", "written elsewhere"],
    );
  } finally {
    bus.close();
    removeDir(dir);
  }
});

test("a message file still being written is read once it is complete, in time order", () => {
  const dir = mkdtempSync(join(tmpdir(), "delegator-bus-partial-"));
  // No watcher: scans are driven by hand so the test does not race one.
  const bus = new MessageBus({ storageDir: dir, persist: true });
  try {
    bus.publish({ sender: "claude", receiver: "codex", content: "already here" });

    const late = {
      id: "msg_946684800000_late0001",
      timestamp: "2000-01-01T00:00:00.000Z",
      sender: "codex",
      receiver: "claude",
      role: "builder",
      type: "progress_report",
      content: "older, arrived late",
      metadata: {},
    };
    const file = join(dir, "2000-01-01T00-00-00-000Z_msg_946684800000_late0001.json");
    const whole = JSON.stringify(late, null, 2);

    writeFileSync(file, whole.slice(0, 40));
    assert.deepEqual(bus.syncFromDisk(), [], "half a file is not a message yet");

    writeFileSync(file, whole);
    assert.deepEqual(bus.syncFromDisk().map((m) => m.content), ["older, arrived late"]);
    assert.deepEqual(bus.syncFromDisk(), [], "read once, not on every scan");

    // History is ordered by when a message was written, not when it was seen.
    assert.deepEqual(bus.getHistory().map((m) => m.content), ["older, arrived late", "already here"]);
  } finally {
    removeDir(dir);
  }
});

test("REGRESSION: messages published in the same millisecond reload in the order they were sent", () => {
  // Ties on timestamp fell to the random tail of the id, so a reload put a
  // burst of messages back in random order. That made the persistence test
  // above fail about one run in three.
  const dir = mkdtempSync(join(tmpdir(), "delegator-bus-burst-"));
  try {
    const bus = new MessageBus({ storageDir: dir, persist: true });
    const sent = Array.from({ length: 50 }, (_, i) => `burst ${i}`);
    for (const content of sent) bus.publish({ sender: "codex", receiver: "claude", content });

    const reloaded = new MessageBus({ storageDir: dir, persist: true });
    assert.deepEqual(reloaded.getHistory().map((m) => m.content), sent);
  } finally {
    removeDir(dir);
  }
});

test("REGRESSION: deleting the folder while the page is open loses no message and keeps no processor busy", async (t) => {
  // Windows reports a deleted folder thousands of times a second, and what you
  // wrote after that only stayed in memory: no IDE ever saw it.
  const dir = join(emptyFolder(t), "messages");
  const bus = new MessageBus({ storageDir: dir, persist: true, watch: true });
  let told = 0;
  const watcher = watchFolder(dir, () => told++);
  t.after(() => {
    bus.close();
    watcher.close();
  });

  removeDir(dir);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(told < 20, `${told} reports of one deleted folder`);

  bus.publish({ sender: "human", receiver: "codex", content: "Still here" });
  const reader = new MessageBus({ storageDir: dir, persist: true });
  assert.deepEqual(reader.getHistory().map((m) => m.content), ["Still here"]);
});
