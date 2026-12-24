import { Worker } from "node:worker_threads";

/** Keep scans of IDE databases off the HTTP/MCP event loop. */
export function collectUsage({repoRoot,storageDir,manifest,once=false}, notify) {
  const worker = new Worker(new URL("./usage-worker.mjs",import.meta.url),{
    workerData:{repoRoot,storageDir,manifest,once}, execArgv:[]
  });
  worker.on("message", notify);
  worker.on("error", () => notify({at:new Date().toISOString(),failures:["collector"],result:{}}));
  if (!once) worker.unref();
  return worker;
}
