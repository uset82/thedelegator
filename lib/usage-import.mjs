/** Persistent numeric history for the project. Native logs stay read-only.
 * Refreshes merge by event ID so log rotation or restarting the hub does
 * not erase older measurements. A richer final stream event replaces a draft.
 */
import { existsSync, lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { cleanSample, readUsageSamples } from "./usage.mjs";
import { localDir, zcodeCutover } from "./project-usage.mjs";

export function saveLocalUsage(ctx, samples) {
  const dir = localDir(ctx);
  const cutover = zcodeCutover(ctx);
  const groups = new Map();
  for (const s of samples) {
    if (!s.sampleId || !s.streamId || !s.ts || !/^[a-z0-9_-]{1,40}$/.test(s.agent)) continue;
    if (s.agent === "zcode" && (s.source === "zcode" || s.source === "zcode-estimate")) {
      if (cutover === null || !(Date.parse(s.ts) >= cutover)) continue;
    } else {
      if (!Object.hasOwn(ctx.manifest.agents,s.agent) || s.source !== "native-"+s.agent) continue;
      if (cutover !== null && s.agent === "workbuddy" && !(Date.parse(s.ts) < cutover)) continue;
    }
    if (!groups.has(s.agent)) groups.set(s.agent,[]);
    groups.get(s.agent).push(s);
  }
  const result = {};
  for (const [agent,group] of groups) {
    mkdirSync(dir,{recursive:true,mode:0o700});
    const path = join(dir,agent+".jsonl");
    if (!lstatSync(dir).isDirectory() || (existsSync(path) && !lstatSync(path).isFile())) throw Error("Invalid usage path");
    const records = new Map(readUsageSamples({dir,agent}).map(s=>[s.sampleId,s]));
    let changed = 0;
    for (const s of group) {
      const prev = records.get(s.sampleId);
      // The final provider total supersedes an estimate for the same attempt,
      // even when lower. A later scan must never demote a measured sample.
      if (prev && agent === "zcode") {
        if (prev.source !== "zcode-estimate" || s.source !== "zcode") continue;
      } else if (prev && (prev.outputTokens??0)>=(s.outputTokens??0) && (prev.inputTokens??0)>=(s.inputTokens??0)) continue;
      records.set(s.sampleId,cleanSample({...s,connector:null,model:null,taskId:null,assignmentId:null}));
      changed++;
    }
    // A session summary is a fallback only. A real step history supersedes it.
    const streams = new Set([...records.values()].filter(s=>s.kind==="delta").map(s=>s.streamId));
    for (const s of records.values()) {
      if (s.historical && streams.has(s.streamId)) { records.delete(s.sampleId); changed++; }
    }
    if (changed) {
      const tmp = path+"."+randomUUID()+".tmp";
      const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      try {
        writeFileSync(tmp,Array.from(records.values(),s=>JSON.stringify(s)).join("\n")+"\n",{flag:"wx",mode:0o600});
        for (let attempt = 0; ; attempt++) {
          try {
            renameSync(tmp,path);
            break;
          } catch (err) {
            if (attempt >= 8 || !["EPERM", "EACCES", "EBUSY"].includes(err.code)) throw err;
            pause(15 * (attempt + 1));
          }
        }
      } finally {
        if (existsSync(tmp)) unlinkSync(tmp);
      }
    }
    result[agent]={samples:records.size,changed};
  }
  return result;
}
