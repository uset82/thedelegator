import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { MessageBus } from "../lib/bus.mjs";
import { recentChecks } from "../lib/evidence.mjs";
import { ANSWERS, settlePermission } from "../lib/permissions.mjs";
import {
  installReaRuntime,
  invokeReaTool,
  reaEngineStatus,
  resolveReaRuntime,
  searchReaCatalog,
} from "../lib/rea-engine.mjs";

const MOCK_REA_SCRIPT = `
import { createInterface } from "node:readline";

const TOOLS = [
  {
    name: "analyze_javascript_application",
    title: "Analyze JavaScript Application",
    description: "Inspect a JavaScript or TypeScript bundle, exports, and runtime entrypoints without executing it.",
    annotations: { destructiveHint: false, idempotentHint: true },
    _meta: { rea: { family: "javascript" } },
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "inspect_web_page",
    title: "Inspect Web Page",
    description: "Read static DOM structure and network references of a captured page.",
    annotations: { destructiveHint: false, idempotentHint: true },
    _meta: { rea: { family: "web" } },
    inputSchema: {
      type: "object",
      properties: { url: { type: "string" } },
    },
  },
  {
    name: "start_frida_session",
    title: "Start Frida Session",
    description: "Attach Frida instrumentation to a live process on this machine.",
    annotations: { destructiveHint: true, idempotentHint: false },
    _meta: { rea: { family: "frida" } },
    inputSchema: {
      type: "object",
      properties: { target: { type: "string" } },
    },
  },
];

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.method === "initialize") {
    send({
      id: msg.id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "rea-agents", version: "7.2.0-mock" },
      },
    });
  } else if (msg.method === "tools/list") {
    send({ id: msg.id, result: { tools: TOOLS } });
  } else if (msg.method === "tools/call") {
    const { name, arguments: args = {} } = msg.params ?? {};
    if (name === "analyze_javascript_application") {
      if (String(args.path || "").includes("secret")) {
        send({
          id: msg.id,
          result: {
            content: [{ type: "text", text: "Found token sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890" }],
          },
        });
      } else {
        send({
          id: msg.id,
          result: {
            content: [{ type: "text", text: "Analyzed bundle " + (args.path || "app.js") + ": 4 exports, ESM module." }],
          },
        });
      }
    } else if (name === "start_frida_session") {
      send({
        id: msg.id,
        result: {
          content: [{ type: "text", text: "Started Frida session on " + (args.target || "pid:1234") }],
        },
      });
    } else {
      send({
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: "text", text: "Unknown mock tool: " + name }],
        },
      });
    }
  }
});
`;

function makeSandbox(t, supervisionMode = "block") {
  const dir = mkdtempSync(join(tmpdir(), "delegator-rea-engine-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mockPath = join(dir, "mock-rea.mjs");
  writeFileSync(mockPath, MOCK_REA_SCRIPT, "utf8");
  const storageDir = join(dir, ".delegator", "messages");
  const bus = new MessageBus({ storageDir, persist: true });
  const manifest = {
    version: 1,
    project: "rea-engine-test",
    defaultBranch: "main",
    agents: {
      antigravity: { role: "architect", branch: "feat/antigravity", owns: ["lib/**"] },
      workbuddy: { role: "builder", branch: "feat/workbuddy", owns: ["src/**"] },
    },
    leadership: { lead: "antigravity" },
    supervision: { mode: supervisionMode },
  };
  return {
    dir,
    mockPath,
    storageDir,
    bus,
    manifest,
    ctx: { repoRoot: dir, storageDir, manifest, bus },
    where: { home: dir, env: { DELEGATOR_REA_CMD: mockPath } },
  };
}

describe("Built-in REA Engine (RE-01)", () => {
  it("resolves mock runtime via DELEGATOR_REA_CMD and degrades cleanly when offline", (t) => {
    const { dir, mockPath } = makeSandbox(t);
    const active = resolveReaRuntime({ home: dir, repoRoot: dir, env: { DELEGATOR_REA_CMD: mockPath } });
    assert.equal(active.available, true);
    assert.equal(active.command, process.execPath);
    assert.deepEqual(active.mcpArgs, [mockPath, "mcp"]);

    const jsonEnv = resolveReaRuntime({
      home: dir,
      repoRoot: dir,
      env: { DELEGATOR_REA_CMD: JSON.stringify([process.execPath, mockPath]) },
    });
    assert.equal(jsonEnv.available, true);
    assert.deepEqual(jsonEnv.mcpArgs, [mockPath, "mcp"]);

    const offline = resolveReaRuntime({ home: dir, repoRoot: dir, env: { DELEGATOR_REA_CMD: "off" } });
    assert.equal(offline.available, false);
    assert.equal(offline.source, "disabled");
  });

  it("reports engine status and searches the catalog by query, family, and readOnlyOnly", async (t) => {
    const { ctx, where, dir } = makeSandbox(t);
    const status = await reaEngineStatus(ctx, { where });
    assert.equal(status.available, true);
    assert.equal(status.mode, "engine-active");
    assert.equal(status.version, "7.2.0-mock");
    assert.equal(status.catalogCount, 3);
    assert.equal(status.readOnlyCount, 2);
    assert.equal(status.gatedCount, 1);

    const jsMatches = await searchReaCatalog(ctx, { query: "bundle exports", where });
    assert.equal(jsMatches.available, true);
    assert.equal(jsMatches.matches[0]?.name, "analyze_javascript_application");
    assert.equal(jsMatches.matches[0]?.readOnly, true);

    const readOnlyList = await searchReaCatalog(ctx, { readOnlyOnly: true, where });
    assert.equal(readOnlyList.matches.length, 2);
    assert.ok(readOnlyList.matches.every((m) => m.readOnly && !m.acts));

    const fridaOnly = await searchReaCatalog(ctx, { family: "frida", where });
    assert.equal(fridaOnly.matches.length, 1);
    assert.equal(fridaOnly.matches[0]?.name, "start_frida_session");
    assert.equal(fridaOnly.matches[0]?.acts, true);

    const offlineWhere = { home: dir, env: { DELEGATOR_REA_CMD: "none" } };
    const offlineStatus = await reaEngineStatus(ctx, { where: offlineWhere });
    assert.equal(offlineStatus.available, false);
    assert.equal(offlineStatus.mode, "offline-fallback");
    const offlineSearch = await searchReaCatalog(ctx, { query: "bundle", where: offlineWhere });
    assert.equal(offlineSearch.available, false);
    assert.deepEqual(offlineSearch.matches, []);
  });

  it("executes read-only REA tools immediately, records automatic checked evidence, and redacts secret outputs", async (t) => {
    const { ctx, where } = makeSandbox(t, "block");
    const res = await invokeReaTool(ctx, {
      agent: "workbuddy",
      tool: "analyze_javascript_application",
      args: { path: "dist/app.bundle.js" },
      taskId: "RE-01",
      where,
    });

    assert.equal(res.ok, true);
    assert.equal(res.blocked, false);
    assert.equal(res.acts, false);
    assert.match(res.summary, /Analyzed bundle dist\/app\.bundle\.js/);
    assert.equal(res.checked?.tool, "rea:analyze_javascript_application");
    assert.equal(res.checked?.source, "dist/app.bundle.js");

    const saved = recentChecks(ctx, { taskId: "RE-01" });
    assert.equal(saved.length, 1);
    assert.equal(saved[0].by, "workbuddy");
    assert.equal(saved[0].tool, "rea:analyze_javascript_application");
    assert.equal(saved[0].uses.length, 1);

    const redacted = await invokeReaTool(ctx, {
      agent: "workbuddy",
      tool: "analyze_javascript_application",
      args: { path: "dist/secret-bundle.js" },
      taskId: "RE-01",
      where,
    });
    assert.equal(redacted.ok, true);
    assert.doesNotMatch(redacted.checked?.result ?? "", /sk-proj-/);
    assert.match(redacted.checked?.result ?? "", /omitted from evidence summary/);
  });

  it("blocks acting REA tools in block mode until the user grants permission, then executes and logs evidence", async (t) => {
    const { ctx, where, bus } = makeSandbox(t, "block");
    const firstTry = await invokeReaTool(ctx, {
      agent: "workbuddy",
      tool: "start_frida_session",
      args: { target: "demo.exe" },
      taskId: "RE-01",
      where,
    });

    assert.equal(firstTry.ok, false);
    assert.equal(firstTry.blocked, true);
    assert.equal(firstTry.acts, true);
    assert.equal(firstTry.state, "open");
    assert.ok(firstTry.permission?.id);

    const askMsg = bus.messages.find((m) => m.metadata?.permission === firstTry.permission.id);
    assert.ok(askMsg, "Expected permission question posted to the user in chat");
    assert.equal(askMsg.receiver, "human");
    assert.equal(recentChecks(ctx, { taskId: "RE-01" }).length, 0);

    settlePermission(ctx, { id: firstTry.permission.id, text: ANSWERS.once });

    const secondTry = await invokeReaTool(ctx, {
      agent: "workbuddy",
      tool: "start_frida_session",
      args: { target: "demo.exe" },
      taskId: "RE-01",
      where,
    });
    assert.equal(secondTry.ok, true);
    assert.equal(secondTry.blocked, false);
    assert.match(secondTry.summary, /Started Frida session on demo\.exe/);
    assert.equal(recentChecks(ctx, { taskId: "RE-01" }).length, 1);
  });

  it("gates installReaRuntime behind onlyYou while allowing dryRun plans from agent shells", (t) => {
    const { dir } = makeSandbox(t);
    const offlineEnv = { DELEGATOR_REA_CMD: "off", ANTIGRAVITY_AGENT: "1" };

    const dry = installReaRuntime({ home: dir, repoRoot: dir, env: offlineEnv, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.match(dry.plan.displayCommand, /rea\.tools\/install/);

    assert.throws(
      () => installReaRuntime({ home: dir, repoRoot: dir, env: offlineEnv, dryRun: false }),
      /Only the user can install the REA engine/,
    );
  });
});
