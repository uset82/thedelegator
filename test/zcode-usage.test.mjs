import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ackDeviceUsage, exportDeviceUsage, importDeviceUsage } from "../lib/device-usage.mjs";
import { createMcpStdioHandler } from "../lib/mcp-stdio.mjs";
import { projectPerformance, projectUsage, recordProjectUsage, zcodeCutover } from "../lib/project-usage.mjs";
import { recordReceipt } from "../lib/receipts.mjs";
import { saveLocalUsage } from "../lib/usage-import.mjs";
import { noSqlite as skip } from "./helpers.mjs";

const ts = n => new Date(1700000000000 + n * 1000).toISOString();
const marker = { version:1, slot:"workbuddy", executor:"zcode", active:true, activatedAt:ts(3) };
const sample = (n,opts={}) => ({
  agent:"zcode", source:"zcode", sampleId:"sample-"+n, streamId:"opaque", ts:ts(n),
  scope:"call", kind:"delta", inputTokens:70, outputTokens:30,
  cachedInputTokens:50, reasoningOutputTokens:5, ...opts,
});
const writeMarker = (ctx, value=marker) => writeFileSync(join(ctx.repoRoot,".delegator","zcode.json"),JSON.stringify(value));
const ide = (report,name) => report.agents.find(a=>a.agent===name);
const task = (report,id) => report.tasks.find(a=>a.taskId===id);
function fixture(t) {
  const repoRoot=mkdtempSync(join(tmpdir(),"zcode-usage-"));
  t.after(()=>{
    assert.equal(dirname(realpathSync(repoRoot)),realpathSync(tmpdir()));
    rmSync(repoRoot,{recursive:true,force:true,maxRetries:5});
  });
  mkdirSync(join(repoRoot,".delegator","messages"),{recursive:true});
  return {repoRoot,manifest:{project:"test",agents:{workbuddy:{},codex:{}}}};
}
function assignment(ctx,id,taskId,n,agent="workbuddy") {
  const message={id,type:"task_assign",sender:"lead",receiver:agent,timestamp:ts(n),metadata:{receipts:true,taskId}};
  writeFileSync(join(ctx.repoRoot,".delegator","messages",id+".json"),JSON.stringify(message));
}

test("the handoff marker gates ZCode and never mutates the coordination manifest",t=>{
  const ctx=fixture(t);
  for (const change of [null,{slot:"codex"},{active:false},{executor:"other"},
    {version:2},{activatedAt:"invalid"},{activatedAt:new Date(Date.now()+60000).toISOString()}]) {
    if (change) writeMarker(ctx,{...marker,...change});
    assert.equal(zcodeCutover(ctx),null);
    assert.equal(ide(projectUsage(ctx),"zcode"),undefined);
    assert.throws(()=>recordProjectUsage({...ctx,sample:sample(4)}),/Unknown usage agent/);
  }
  writeMarker(ctx);
  assert.equal(zcodeCutover(ctx),Date.parse(ts(3)));
  assert.deepEqual(ctx.manifest.agents,{workbuddy:{},codex:{}});
  assert.throws(()=>recordProjectUsage({...ctx,sample:sample(2)}),/active period/);
  assert.throws(()=>recordProjectUsage({...ctx,sample:sample(3,{agent:"workbuddy"})}),/active period/);
  assert.equal(ide(projectUsage(ctx),"zcode").totalTokens,null);
});

test("archive and new executor have separate totals and period coverage, with no inherited active window",t=>{
  const ctx=fixture(t);
  assignment(ctx,"old","SYN-01",0);
  recordReceipt({...ctx,assignmentId:"old",kind:"started",by:"workbuddy",at:ts(1)});
  saveLocalUsage(ctx,[sample(2,{agent:"workbuddy",source:"native-workbuddy"})]);
  writeMarker(ctx);
  const request=sample(4,{source:"zcode-estimate"});
  saveLocalUsage(ctx,[request,sample(1,{agent:"codex",source:"native-codex"}),
    sample(5,{agent:"codex",source:"native-codex"})]);
  saveLocalUsage(ctx,[request]);
  const report=projectUsage(ctx);
  assert.equal(report.agents.filter(a=>!a.archived).length,2);
  assert.equal(ide(report,"workbuddy").archived,true);
  assert.equal(ide(report,"workbuddy").totalTokens,100);
  assert.equal(ide(report,"zcode").estimatedTokens,100);
  assert.equal(report.totals.estimatedTokens,100);
  assert.equal(report.totals.totalTokens,400);
  assert.equal(report.totals.inferredTokens,100);
  assert.equal(task(report,"SYN-01").totalTokens,100);
  assert.equal(task(report,"SYN-01").agents.zcode.totalTokens,null);
  assert.equal(task(report,null).agents.zcode.totalTokens,100);
  assert.equal(projectUsage({...ctx,to:ts(3)}).totals.coverage,"complete");
  assert.equal(projectUsage({...ctx,from:ts(3)}).totals.coverage,"complete");
  assert.equal(projectUsage({...ctx,from:ts(5)}).totals.coverage,"partial");
  assert.equal(projectPerformance(ctx).zcode.length,1);
});

test("native ZCode usage matches only the unique post-handoff assignment and stable event IDs",t=>{
  const ctx=fixture(t);
  writeMarker(ctx);
  assignment(ctx,"stale","OLD",0);
  assignment(ctx,"new","VRF-01",3);
  assignment(ctx,"other","OTHER",4,"codex");
  assignment(ctx,"overlap","RES-01",4);
  for (const [assignmentId,n] of [["new",4],["overlap",6]])
    recordReceipt({...ctx,assignmentId,kind:"started",by:"workbuddy",at:ts(n)});
  const manual=sample(4,{source:"cli",assignmentId:"new",inputTokens:150});
  assert.equal(recordProjectUsage({...ctx,sample:manual}).recorded,true);
  assert.equal(recordProjectUsage({...ctx,sample:manual}).duplicate,true);
  for (const fields of [{assignmentId:"other"},{assignmentId:"stale"},{taskId:"OTHER"}])
    assert.throws(()=>recordProjectUsage({...ctx,sample:{...manual,...fields}}),/Assignment does not match/);
  saveLocalUsage(ctx,[sample(4),sample(5,{source:"zcode-estimate"}),sample(6)]);
  const report=projectUsage(ctx);
  const row=task(report,"VRF-01");
  assert.equal(row.agents.zcode.totalTokens,200);
  assert.equal(row.agents.workbuddy.totalTokens,null);
  assert.equal(row.agents.zcode.inferredTokens,100);
  assert.equal(row.agents.zcode.estimatedTokens,100);
  assert.equal(task(report,null).totalTokens,100);
  assert.equal(report.totals.totalTokens,300);
  assert.equal(report.totals.cachedInputTokens,150);
  assert.equal(report.totals.reasoningOutputTokens,15);
});

test("MCP honors the slot binding without allowing another IDE to impersonate ZCode",async t=>{
  const ctx=fixture(t);
  const {source,...request}=sample(4,{taskId:"VRF-01"});
  const send=agent=>createMcpStdioHandler({...ctx,agent}).callTool("delegator_record_usage",request);
  await assert.rejects(send("workbuddy"),/registered agent/);
  writeMarker(ctx);
  await assert.rejects(send("codex"),/another IDE/);
  assert.equal((await send("workbuddy")).recorded,true);
  assert.equal((await send("zcode")).duplicate,true);
  assert.equal(task(projectUsage(ctx),"VRF-01").agents.zcode.totalTokens,100);
});

test("paired devices require the marker and deduplicate estimated and final values",{skip},t=>{
  const a={...fixture(t),deviceId:"a",peerId:"b"};
  const b={...fixture(t),deviceId:"b",peerId:"a"};
  writeMarker(a);
  saveLocalUsage(a,[sample(4,{source:"zcode-estimate"})]);
  const batch=exportDeviceUsage(a);
  assert.throws(()=>importDeviceUsage({...b,batch}),/Invalid device usage event/);
  writeMarker(b);
  assert.equal(importDeviceUsage({...b,batch}).recorded,1);
  ackDeviceUsage({...a,cursor:batch.nextCursor});
  assert.equal(projectUsage(b).totals.estimatedTokens,100);
  const final=sample(4,{inputTokens:60});
  saveLocalUsage(a,[final]);
  const update=exportDeviceUsage(a);
  assert.equal(batch.events[0].id,update.events[0].id);
  assert.equal(importDeviceUsage({...b,batch:update}).recorded,1);
  assert.equal(projectUsage(b).totals.estimatedTokens,0);
  assert.equal(projectUsage(b).totals.totalTokens,90);
  saveLocalUsage(b,[final]);
  assert.equal(projectUsage(b).totals.totalTokens,90);
  assert.equal(projectUsage(b).devices[1].mirrored,1);
});
