/**
 * A device exports only its own differenced counters. Retries resend the same
 * page until the authenticated peer echoes its cursor. Changed measurements
 * carry their exact previous digest, so an update cannot silently replace an
 * unrelated value. Credentials, session IDs and local logs stay on the host.
 */
import { createHash } from "node:crypto";
import { eventKey, hash, metrics, usageState } from "./device-usage-store.mjs";
import { localUsageEvents, zcodeCutover } from "./project-usage.mjs";
import { normalizeTaskId } from "./receipts.mjs";
import { METRICS } from "./usage.mjs";

const format="thedelegator.device-usage.v1";
const limitMax=3500, bytesMax=1792*1024;
const hex=x=>typeof x==="string" && /^[a-f0-9]{64}$/.test(x);
const cursor=x=>x===null || hex(x);
const sources=new Set(["api","ide_log","mcp","wrapper","cli","connector","native-codex","native-claude",
  "native-antigravity","native-deepseek","native-workbuddy","zcode","zcode-estimate","export","otlp","other"]);
const keys=(obj,allowed)=>obj && typeof obj==="object" && !Array.isArray(obj) &&
  Object.keys(obj).every(k=>allowed.includes(k));
const size=obj=>Buffer.byteLength(JSON.stringify(obj));
const digest=e=>hash(e.id,e.agent,e.at,e.source,e.taskId,e.revision,e.inferred,e.partial,metrics(e.value));
const pageHash=b=>b.events.length ? hash(format,b.project,b.deviceId,b.cursor,b.generatedAt,b.hasMore,
  b.events.map(e=>[e.id,e.previous??null,e.removed ? null : digest(e)])) : b.cursor;

function validate(batch,pair,ctx) {
  if (!keys(batch,["format","project","deviceId","generatedAt","events","cursor","nextCursor","hasMore"]) ||
      batch.format!==format || batch.deviceId!==pair.peerId || batch.project!==pair.project ||
      !Array.isArray(batch.events) || batch.events.length>limitMax || typeof batch.hasMore!=="boolean" ||
      (batch.hasMore && !batch.events.length) || !cursor(batch.cursor) || !cursor(batch.nextCursor) ||
      typeof batch.generatedAt!=="string" || !Number.isFinite(Date.parse(batch.generatedAt)) ||
      new Date(batch.generatedAt).toISOString()!==batch.generatedAt || size(batch)>bytesMax)
    throw Error("Invalid device usage page");
  const seen=new Set(), cutover=zcodeCutover(ctx);
  for (const e of batch.events) {
    if (!hex(e?.id) || seen.has(e.id)) throw Error("Invalid or duplicate usage ID");
    seen.add(e.id);
    if (e.removed===true && keys(e,["id","removed","previous"]) && hex(e.previous)) continue;
    const virtual=e.agent==="zcode" && cutover!==null && e.at>=cutover;
    if (!keys(e,["id","agent","at","source","taskId","revision","inferred","partial","value","previous"]) ||
        typeof e.agent!=="string" || !/^[a-z0-9_-]{1,40}$/.test(e.agent) || (!virtual && !Object.hasOwn(ctx.manifest.agents,e.agent)) ||
        ((e.source==="zcode" || e.source==="zcode-estimate") && e.agent!=="zcode") ||
        !Number.isSafeInteger(e.at) || e.at<0 || e.at>8640000000000000 || !sources.has(e.source) ||
        (e.taskId!==null && normalizeTaskId(e.taskId)!==e.taskId) || !cursor(e.revision) ||
        typeof e.inferred!=="boolean" || (e.inferred && !e.taskId) || typeof e.partial!=="boolean" ||
        (Object.hasOwn(e,"previous") && !hex(e.previous)) || !keys(e.value,METRICS) ||
        Object.values(e.value).some(v=>!Number.isSafeInteger(v) || v<0) ||
        (!e.partial && (e.value.inputTokens==null || e.value.outputTokens==null)))
      throw Error("Invalid device usage event");
  }
  if (batch.nextCursor!==pageHash(batch)) throw Error("Device usage digest conflict");
}

// A summary can disappear once detailed history takes its place. A connector
// can similarly be superseded by native JSONL. Missing log files alone must
// never erase ordinary measurements from the peer's ledger.
function changes(ctx,pair,versions) {
  const result=[], current=new Set(), streams=new Set();
  for (const {s,at,taskId,revision,inferred,partial,value} of localUsageEvents(ctx,pair)) {
    const id=eventKey(pair.project,pair.deviceId,s);
    current.add(id);
    if (s.streamId && !s.historical && s.source?.startsWith("native-"))
      streams.add(hash(s.agent,s.streamId));
    const event={id,agent:s.agent,at,taskId:normalizeTaskId(taskId),revision,inferred,partial,
      source:sources.has(s.source) ? s.source : "other",value:metrics(value)};
    const previous=versions[id]?.digest;
    const next=digest(event);
    if (previous===next) continue;
    if (previous) event.previous=previous;
    const version={digest:next};
    if (s.streamId && (s.historical || s.source==="connector")) {
      const stream=s.historical ? s.streamId : createHash("sha256").update(s.streamId).digest("hex");
      version.replaceOn=hash(s.agent,stream);
    }
    result.push({event,version});
  }
  for (const [id,v] of Object.entries(versions)) if (v.replaceOn && streams.has(v.replaceOn) && !current.has(id))
    result.unshift({event:{id,removed:true,previous:v.digest},version:null});
  return result;
}

export function exportDeviceUsage(ctx) {
  const limit=ctx.limit??limitMax;
  if (!Number.isInteger(limit) || limit<1 || limit>limitMax) throw Error("Invalid device usage page limit");
  return usageState(ctx,true,(state,pair)=>{
    const pending=state.get("pending");
    if (pending) return pending.batch;
    const sent=state.get("sent",{cursor:null,versions:{}});
    if (ctx.cursor!==undefined && ctx.cursor!==sent.cursor) throw Error("Unexpected device usage cursor");
    const rows=changes(ctx,pair,sent.versions);
    const batch={format,project:pair.project,deviceId:pair.deviceId,generatedAt:new Date().toISOString(),
      events:[],cursor:sent.cursor,nextCursor:null,hasMore:false};
    let bytes=size(batch)+128;
    const updates={};
    for (const {event,version} of rows) {
      bytes+=size(event)+1;
      if (batch.events.length===limit || bytes>bytesMax) { batch.hasMore=true; break; }
      batch.events.push(event);
      updates[event.id]=version;
    }
    batch.nextCursor=pageHash(batch);
    validate(batch,{...pair,peerId:pair.deviceId},ctx);
    if (batch.events.length) state.set("pending",{batch,updates});
    return batch;
  });
}

export const ackDeviceUsage = ctx => acknowledge(ctx,true);
export const validateDeviceAck = ctx => acknowledge(ctx,false);

function acknowledge(ctx,write) {
  if (!hex(ctx.cursor)) throw Error("Invalid device usage acknowledgment");
  return usageState(ctx,write,state=>{
    if (state?.get("ack:"+ctx.cursor)) return {acknowledged:false,duplicate:true};
    const pending=state?.get("pending");
    if (!pending || pending.batch.nextCursor!==ctx.cursor) throw Error("Unexpected device usage acknowledgment");
    if (!write) return {acknowledged:true,duplicate:false};
    const {versions}=state.get("sent",{versions:{}});
    for (const [id,version] of Object.entries(pending.updates)) {
      if (version) versions[id]=version;
      else delete versions[id];
    }
    state.set("sent",{cursor:ctx.cursor,versions});
    state.set("ack:"+ctx.cursor,true);
    state.set("pending",null);
    return {acknowledged:true,duplicate:false};
  });
}

export function deviceUsageCursor(ctx) {
  return usageState(ctx,false,state=>state?.get("received")?.nextCursor??null);
}

export const importDeviceUsage = ctx => receive(ctx,true);
export const validateDeviceUsage = ctx => receive(ctx,false);

function receive(ctx,write) {
  const {batch}=ctx;
  return usageState(ctx,write,(state,pair)=>{
    if (!pair) throw Error("Authenticated peer required");
    validate(batch,pair,ctx);
    const remote=state?.get("received")??{events:{},nextCursor:null};
    if ((batch.events.length && state?.get("rx:"+batch.nextCursor)) ||
        (!batch.events.length && remote.generatedAt && batch.generatedAt<=remote.generatedAt))
      return {recorded:0,duplicates:batch.events.length,nextCursor:remote.nextCursor,hasMore:remote.hasMore};
    if (batch.cursor!==remote.nextCursor) throw Error("Out-of-order device usage cursor");
    let recorded=0,duplicates=0;
    for (const {previous,...event} of batch.events) {
      const prior=remote.events[event.id];
      if (prior && !event.removed && digest(prior)===digest(event)) { duplicates++; continue; }
      if ((prior ? digest(prior) : undefined)!==previous) throw Error("Conflicting device usage event");
      if (event.removed) delete remote.events[event.id];
      else remote.events[event.id]=event;
      recorded++;
    }
    const total=Object.values(remote.events).reduce((sum,e)=>sum+(e.value.inputTokens??0)+(e.value.outputTokens??0),0);
    if (!Number.isSafeInteger(total)) throw Error("Device usage exceeds safe range");
    const {nextCursor,hasMore,generatedAt}=batch;
    if (write) {
      state.set("received",{events:remote.events,nextCursor,hasMore,generatedAt,lastSync:new Date().toISOString()});
      if (batch.events.length) state.set("rx:"+nextCursor,true);
    }
    return {recorded,duplicates,nextCursor,hasMore};
  });
}
