import { parentPort, workerData } from "node:worker_threads";
import { saveLocalUsage } from "./usage-import.mjs";
import { createProjectLogReader } from "./project-logs.mjs";
import { createExtraLogReader } from "./extra-logs.mjs";
import { createAntigravityLogReader } from "./antigravity-logs.mjs";
import { createZCodeLogReader } from "./zcode-logs.mjs";

const readers = [
  ["codex-claude", createProjectLogReader(workerData)],
  ["workbuddy-deepseek", createExtraLogReader(workerData)],
  ["antigravity", createAntigravityLogReader(workerData)],
  ["zcode", createZCodeLogReader(workerData)],
];
function refresh() {
  const result = {}, failures = [];
  for (const [name, reader] of readers) {
    try {
      Object.assign(result,saveLocalUsage(workerData, reader.collect()));
    } catch {
      failures.push(name);
    }
  }
  parentPort.postMessage({at:new Date().toISOString(),result,failures});
}
refresh();
if (!workerData.once) setInterval(refresh, 30_000);
