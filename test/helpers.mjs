/**
 * Shared by the hub and bus tests. Not a test file itself: npm test runs
 * test/*.test.mjs only.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AGENT_ENV } from "../lib/team.mjs";

const BUS = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "lib", "bus.mjs")).href;

/** The reason to skip a test whose records are in SQLite. Node 18 and 20 don't have it. */
export const noSqlite = !isBuiltin("node:sqlite") && "this version of Node has no node:sqlite";

/** Environment for child processes: no API keys, no test-runner context, not an agent's shell, and SkyWake stays on the ground. */
export function childEnv() {
  const env = { ...process.env, ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "", GEMINI_API_KEY: "", SKYWAKE_LIVE: "0" };
  delete env.NODE_TEST_CONTEXT;
  for (const key of AGENT_ENV) delete env[key];
  return env;
}

/** A folder of its own. Without one, a test writes into the project it runs in. */
export function emptyFolder(t) {
  const dir = mkdtempSync(join(tmpdir(), "delegator-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

/** Publish one message as a separate script would: its own process, its own MessageBus. */
export function postFromAnotherProcess(storageDir, message) {
  const script =
    `const { MessageBus } = await import(${JSON.stringify(BUS)});\n` +
    `new MessageBus({ storageDir: ${JSON.stringify(storageDir)}, persist: true }).publish(${JSON.stringify(message)});`;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], { stdio: "pipe", env: childEnv() });
}

/** Poll until `predicate` returns something truthy, and return it. */
export async function eventually(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
