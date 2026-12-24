/** Project ledger. Compute increments before splitting by date, agent or task. */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { eventsFromMessages, listAssignments, normalizeTaskId, readReceipts } from "./receipts.mjs";
import { METRICS, cleanSample, readUsageSamples, recordUsageSample } from "./usage.mjs";
import { readAgentSamples, resolveTelemetryDir } from "./telemetry.mjs";
import { eventKey, hash, peerSummary, readIntervals } from "./device-usage-store.mjs";
import { readZCodeOperator } from "./zcode-operator.mjs";

const id = /^[a-zA-Z0-9_.:@-]{1,120}$/;
const agentName = /^[a-z0-9_-]{1,40}$/;
const count = n => Number.isSafeInteger(n) && n >= 0;
const sha = value => createHash("sha256").update(value).digest("hex");
const closed = new Set(["delivered","decided","intervention","transferred","declined","cancelled","turn_completed","released"]);
const sources = new Set(["api","ide_log","mcp","wrapper","cli","connector","native-codex","native-claude",
  "native-antigravity","native-deepseek","native-workbuddy","zcode","zcode-estimate","export","otlp"]);

// WorkBuddy remains the assignment key. Only the local, explicit handoff
// enables a second usage ledger, with no change to the historical author.
export function zcodeCutover({repoRoot,manifest}) {
  if (!repoRoot || !manifest?.agents || !Object.hasOwn(manifest.agents,"workbuddy") ||
      Object.hasOwn(manifest.agents,"zcode")) return null;
  return readZCodeOperator(repoRoot).since ?? null;
}

function usageNames(manifest,cutover) {
  const names=Object.keys(manifest.agents).filter(name=>agentName.test(name));
  if (cutover!==null) names.push("zcode");
  return names;
}

function eligible(agent,at,cutover) {
  return cutover===null || (agent==="zcode" ? at>=cutover : agent!=="workbuddy" || at<cutover);
}

function history({repoRoot, storageDir, messages}) {
  const dir = storageDir || join(repoRoot,".delegator","messages");
  if (!messages) {
    messages = [];
    if (existsSync(dir)) for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      try { messages.push(JSON.parse(readFileSync(join(dir,file),"utf8"))); } catch { /* incomplete event */ }
    }
  }
  const assignments = listAssignments(messages);
  const byId = new Map(assignments.map(a => [a.assignmentId,a]));
  const events = [...readReceipts({repoRoot,storageDir}), ...eventsFromMessages(messages,assignments)];
  events.sort((a,b) => Date.parse(a.at)-Date.parse(b.at));
  const windows = new Map(), open = new Map();
  for (const e of events) {
    const a = byId.get(e.assignmentId);
    const at = Date.parse(e.at);
    if (!a || !Number.isFinite(at) || at < Date.parse(a.assignedAt)) continue;
    if (e.kind === "started" && !open.has(a.assignmentId)) {
      const w = {from:at, to:Infinity, assignmentId:a.assignmentId, taskId:a.taskId, thread:a.threadId && sha(a.threadId)};
      if (!windows.has(a.agent)) windows.set(a.agent,[]);
      windows.get(a.agent).push(w);
      open.set(a.assignmentId,w);
    } else if (closed.has(e.kind) && open.has(a.assignmentId)) {
      open.get(a.assignmentId).to = at;
      open.delete(a.assignmentId);
    }
  }
  // A directed review has no author start receipt. Only infer its window
  // retrospectively, after the named reviewer decided the same delivery.
  // An unanswered notification alone must never start billing a reviewer.
  const deliveries = new Map(events.filter(e=>e.kind==="delivered").map(e=>[e.data.deliveryId,e]));
  for (const e of events) {
    if (e.kind !== "decided" || !e.by) continue;
    const delivery = deliveries.get(e.data.deliveryId);
    const a = byId.get(e.assignmentId);
    if (!a || !delivery || delivery.assignmentId!==e.assignmentId || e.by===a.agent) continue;
    const to = Date.parse(e.at);
    const routing = messages.filter(m => m.type==="progress_report" && m.sender===a.agent &&
      m.receiver===e.by && normalizeTaskId(m.metadata?.taskId)===a.taskId &&
      Date.parse(m.timestamp)>=Date.parse(delivery.at) && Date.parse(m.timestamp)<to &&
      (m.metadata?.deliveryId===e.data.deliveryId ||
        (typeof m.content==="string" && m.content.split(/[^a-zA-Z0-9_-]+/).includes(e.data.deliveryId))));
    if (!routing.length) continue;
    const from = Math.max(...routing.map(m=>Date.parse(m.timestamp)));
    if (!windows.has(e.by)) windows.set(e.by,[]);
    windows.get(e.by).push({taskId:a.taskId,from,to});
  }
  return {byId,windows};
}

function matchingAssignment(index,s,taskId,at,cutover) {
  const a=index.byId.get(s.assignmentId);
  const virtual=cutover!==null && s.agent==="zcode";
  if (!a || a.agent!==(virtual ? "workbuddy" : s.agent) || (taskId && a.taskId!==taskId)) return null;
  if (!virtual) return a;
  const assigned=Date.parse(a.assignedAt);
  if (!Number.isFinite(assigned) || assigned>at) return null;
  if (assigned>=cutover) return a;
  // An old assignment must have been resumed explicitly by its successor.
  const resumed=index.windows.get(a.agent)?.some(w=>w.assignmentId===a.assignmentId &&
    w.from>=cutover && w.from<=at && at<w.to);
  return resumed ? a : null;
}

function taskOf(s, index, at, reservations,slot,cutover) {
  const explicit = normalizeTaskId(s.taskId);
  if (s.assignmentId) {
    return matchingAssignment(index,s,explicit,at,cutover)?.taskId ?? null;
  }
  if (s.taskId || s.historical) return explicit;
  const active = (index.windows.get(slot) || []).filter(w => w.from <= at && at < w.to &&
    (slot===s.agent || w.from>=cutover) &&
    (!w.thread || !s.streamId || w.thread === s.streamId || w.thread === sha(s.streamId)));
  if (active.length>1 || reservations.length>1) return null;
  const tasks=new Set([...active,...reservations].map(row=>normalizeTaskId(row.taskId)));
  return tasks.size===1 ? [...tasks][0] : null;
}

function validateCounters(s) {
  for (const k of METRICS) if (s[k] !== undefined && !count(s[k])) throw Error("Invalid " + k);
  if (!count(s.inputTokens) && !count(s.outputTokens)) throw Error("Missing token counters");
  if ((s.cachedInputTokens ?? 0) > (s.inputTokens ?? 0) ||
      (s.reasoningOutputTokens ?? 0) > (s.outputTokens ?? 0)) throw Error("Subset exceeds its parent counter");
}

export function recordProjectUsage({repoRoot, storageDir, manifest, sample}) {
  const agent = sample?.agent;
  const cutover=zcodeCutover({repoRoot,manifest});
  if (typeof agent !== "string" || !agentName.test(agent) ||
      (!Object.hasOwn(manifest.agents,agent) && !(cutover!==null && agent==="zcode")))
    throw Error("Unknown usage agent");
  if (!sample.sampleId) throw Error("A stable sampleId is required");
  for (const k of ["sampleId","assignmentId","turnId","streamId"]) {
    if (sample[k] != null && (typeof sample[k] !== "string" || !id.test(sample[k]))) throw Error("Invalid " + k);
  }
  validateCounters(sample);
  if (sample.previous != null) validateCounters(sample.previous);
  const taskId = normalizeTaskId(sample.taskId);
  if (sample.taskId != null && !taskId) throw Error("Invalid taskId");
  const ctx = {repoRoot,storageDir};
  const clean = cleanSample({...sample, taskId, connector:null, model:null,
    source: sources.has(sample.source) ? sample.source : "api"});
  const at=Date.parse(clean.ts);
  if (!eligible(agent,at,cutover)) throw Error("Usage falls outside this IDE's active period");
  if (sample.assignmentId && !matchingAssignment(history(ctx),clean,taskId,at,cutover))
    throw Error("Assignment does not match agent or task");
  const prior = readUsageSamples({...ctx,agent}).find(x=>x.sampleId===clean.sampleId);
  if (prior) {
    if ([...METRICS,"kind","scope","assignmentId","streamId","turnId","taskId","newStream"].some(k=>prior[k]!==clean[k]) ||
        JSON.stringify(prior.previous) !== JSON.stringify(clean.previous))
      throw Error("sampleId already used with different data");
    return {recorded:false,duplicate:true};
  }
  recordUsageSample({...ctx,sample:clean});
  return {recorded:true,duplicate:false};
}

export function localDir({repoRoot,storageDir}) {
  return join(resolveTelemetryDir(repoRoot,storageDir),"..","usage-local");
}

function ledger(ctx, agent, cutover) {
  const saved = readUsageSamples({repoRoot:ctx.repoRoot,storageDir:ctx.storageDir,agent}).filter(s=>s.agent===agent);
  const local = readUsageSamples({dir:localDir(ctx),agent}).filter(s=>s.agent===agent);
  // App-server and Codex JSONL can observe the same thread. Keep the
  // per-call history and the connector's assignment hints for matching turns.
  const native = new Set(local.map(s=>s.streamId).filter(Boolean));
  const imported = agent==="zcode" && cutover!==null
    ? new Map(local.filter(s=>Date.parse(s.ts)>=cutover).map(s=>[s.sampleId,s])) : null;
  const hints = new Map();
  const samples = saved.filter(s => {
    const match=imported?.get(s.sampleId);
    if (match) {
      if (Date.parse(s.ts)>=cutover && (s.assignmentId || s.taskId)) {
        match.assignmentId=s.assignmentId;
        match.taskId=s.taskId;
      }
      return false;
    }
    if (s.source !== "connector" || !s.streamId || !native.has(sha(s.streamId))) return true;
    if (s.turnId && (s.assignmentId || s.taskId)) hints.set(sha(s.turnId),s);
    return false;
  });
  for (const s of local) {
    const h = hints.get(s.turnId);
    if (h) { s.assignmentId=h.assignmentId; s.taskId=h.taskId; }
    samples.push(s);
  }
  for (const s of readAgentSamples(resolveTelemetryDir(ctx.repoRoot,ctx.storageDir),agent)) {
    if (s.agent !== agent || imported?.has(s.id)) continue;
    samples.push({agent, ts:s.ts, kind:"delta", sampleId:s.id, taskId:s.taskId, assignmentId:s.assignmentId,
      source:s.source, inputTokens:s.inputTokens, outputTokens:s.outputTokens, cachedInputTokens:s.cachedTokens});
  }
  if (cutover===null || (agent!=="workbuddy" && agent!=="zcode")) return samples;
  // Filter before differencing, so a pre-handoff sample cannot seed an
  // unrelated cumulative stream.
  return samples.filter(s=>eligible(agent,Date.parse(s.ts),cutover));
}

function* increments(samples) {
  const seen = new Set(), streams = new Map();
  const ordered = samples.filter(s=>Number.isFinite(Date.parse(s.ts))).sort((a,b)=>Date.parse(a.ts)-Date.parse(b.ts));
  for (const s of ordered) {
    if (s.sampleId && seen.has(s.sampleId)) continue;
    if (s.sampleId) seen.add(s.sampleId);
    const value = {};
    let partial = false;
    if (s.kind === "delta") {
      for (const k of METRICS) if (count(s[k])) value[k]=s[k];
    } else {
      if (!s.streamId) continue;
      const prev = streams.get(s.streamId) || s.previous || {};
      const next = {...prev};
      for (const k of METRICS) {
        if (!count(s[k])) continue;
        next[k] = s[k];
        if (count(prev[k])) value[k] = s[k] >= prev[k] ? s[k] - prev[k] : s[k];
        else if (s.newStream) value[k] = s[k];
        else partial = true;
      }
      streams.set(s.streamId,next);
    }
    if (!count(value.inputTokens) || !count(value.outputTokens)) partial=true;
    yield {s,value,partial,at:Date.parse(s.ts)};
  }
}

// Mirror project-only events on the old performance deck. It already reads
// .delegator/telemetry, so leave those delta records to its own reader.
export function projectPerformance(ctx) {
  const byAgent = {};
  const cutover=zcodeCutover(ctx);
  for (const agent of usageNames(ctx.manifest,cutover)) {
    const rows = [];
    for (const {s,value} of increments(ledger(ctx,agent,cutover))) {
      if (!s.scope) continue;
      rows.push({id:s.sampleId, ts:s.ts, source:s.source, inputTokens:value.inputTokens,
        outputTokens:value.outputTokens,cachedTokens:value.cachedInputTokens});
    }
    byAgent[agent]=rows;
  }
  return byAgent;
}

function empty() {
  return {inputTokens:null,outputTokens:null,cachedInputTokens:null,reasoningOutputTokens:null,
    totalTokens:null,samples:0,coverage:"none",lastAt:null,sources:[],inferredTokens:0,estimatedTokens:0};
}

function add(stats, {s,value,partial,at}, inferred) {
  stats.samples++;
  if (partial || stats.coverage==="partial") stats.coverage="partial";
  else stats.coverage="complete";
  const source = sources.has(s.source) ? s.source : "other";
  if (!stats.sources.includes(source)) stats.sources.push(source);
  if (!stats.lastAt || Date.parse(stats.lastAt)<at) stats.lastAt=new Date(at).toISOString();
  for (const k of METRICS) if (count(value[k])) stats[k]=(stats[k]??0)+value[k];
  if (stats.inputTokens!=null || stats.outputTokens!=null) {
    stats.totalTokens=(stats.inputTokens??0)+(stats.outputTokens??0);
    if (!count(stats.totalTokens)) throw Error("Token totals exceed safe range");
  }
  if (inferred) stats.inferredTokens+=(value.inputTokens??0)+(value.outputTokens??0);
  if (source==="zcode-estimate") stats.estimatedTokens+=(value.inputTokens??0)+(value.outputTokens??0);
}

// Local-only iterator, also used by the private device export. Never relay a
// remote event. Difference cumulative streams before date and device filters.
export function* localUsageEvents(ctx,pair,index=history(ctx),cutover=zcodeCutover(ctx)) {
  const assignments=readIntervals(ctx,pair);
  for (const agent of usageNames(ctx.manifest,cutover)) {
    const slot=cutover!==null && agent==="zcode" ? "workbuddy" : agent;
    for (const event of increments(ledger(ctx,agent,cutover))) {
      const {s,at}=event;
      const reservations=assignments.filter(a=>a.agent===slot && a.intervals.some(w=>
        (slot===agent || Date.parse(w.start)>=cutover) &&
        Date.parse(w.start)<=at && (!w.end || at<Date.parse(w.end))));
      const taskId=taskOf(s,index,at,reservations,slot,cutover);
      const reservation=reservations.find(a=>a.taskId===taskId);
      const assigned=s.assignmentId??reservation?.assignmentId;
      yield {...event,taskId,inferred:!!taskId && !s.assignmentId && !s.taskId,
        revision:assigned ? hash(assigned,reservation?.revision??null) : null};
    }
  }
}

function report(names,cutover,start,end) {
  const agents=names.map(agent=>({agent,...empty(),...(cutover!==null && agent==="workbuddy" && {archived:true})}));
  const expected=agents.filter(({agent,archived})=>{
    if (cutover===null) return true;
    if (archived) return start<cutover;
    return agent!=="zcode" || end>cutover;
  });
  const totals=empty(), tasks=new Map();
  const index=new Map(agents.map(a=>[a.agent,a]));
  function row(taskId) {
    if (!tasks.has(taskId)) tasks.set(taskId,{taskId,...empty(),agents:Object.fromEntries(names.map(n=>[n,empty()]))});
    return tasks.get(taskId);
  }
  function record(event) {
    const {taskId,inferred,s}=event;
    const task=row(taskId);
    for (const bucket of [task,task.agents[s.agent],index.get(s.agent),totals]) add(bucket,event,inferred);
  }
  function finish() {
    if (totals.samples && expected.some(a=>a.coverage!=="complete")) totals.coverage="partial";
    return {totals,agents,tasks:[...tasks.values()].sort((a,b)=>(b.totalTokens??-1)-(a.totalTokens??-1))};
  }
  return {row,record,finish};
}

export function projectUsage(ctx) {
  const {manifest,from,to}=ctx;
  const start=from==null ? -Infinity : Date.parse(from);
  const end=to==null ? Infinity : Date.parse(to);
  if (!(start<end)) throw Error("Invalid interval");
  const cutover=zcodeCutover(ctx);
  const names=usageNames(manifest,cutover);
  const makeReport=()=>report(names,cutover,start,end);
  const all=makeReport(), index=history(ctx), peer=peerSummary(ctx);
  const local=peer ? makeReport() : all;
  const seen=new Set();
  for (const a of index.byId.values()) if (names.includes(a.agent) && Date.parse(a.assignedAt)<end &&
    (Date.parse(a.assignedAt)>=start || index.windows.get(a.agent)?.some(w=>w.taskId===a.taskId && w.to>start && w.from<end))) {
    all.row(a.taskId);
    if (peer) local.row(a.taskId);
  }
  for (const event of localUsageEvents(ctx,peer,index,cutover)) {
    if (peer) seen.add(eventKey(peer.project,peer.deviceId,event.s));
    if (event.at<start || event.at>=end) continue;
    if (peer) local.record(event);
    all.record(event);
  }
  const devices=[{deviceId:peer?.deviceId??"local",local:true,stale:false,...local.finish()}];
  if (peer) {
    const remote=makeReport();
    let mirrored=0;
    for (const e of peer.events) {
      if (e.at<start || e.at>=end || !names.includes(e.agent)) continue;
      if (seen.has(e.id)) { mirrored++; continue; }
      const event={...e,s:{agent:e.agent,source:e.source}};
      remote.record(event);
      all.record(event);
    }
    const remoteResult=remote.finish();
    if ((peer.stale || peer.pending) && remoteResult.totals.samples) remoteResult.totals.coverage="partial";
    devices.push({deviceId:peer.peerId,local:false,lastSync:peer.lastSync,stale:peer.stale,
      pending:peer.pending,generatedAt:peer.generatedAt,mirrored,...remoteResult});
  }
  const result=all.finish();
  if (peer && (peer.stale || peer.pending) && result.totals.samples) result.totals.coverage="partial";
  return {project:manifest.project || "TheDelegator", generatedAt:new Date().toISOString(),...result,devices};
}
