import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { createBridgeServer } from "../lib/server.mjs";
import { MessageBus } from "../lib/bus.mjs";
import { Orchestrator } from "../lib/orchestrator.mjs";
import { recordReceipt } from "../lib/receipts.mjs";
import { recordUsageSample } from "../lib/usage.mjs";
import { projectUsage, recordProjectUsage, localDir, projectPerformance } from "../lib/project-usage.mjs";
import { saveLocalUsage } from "../lib/usage-import.mjs";
import { openPage } from "./page-helpers.mjs";

const names=["codex","claude","deepseek","antigravity","workbuddy"];
const ts=n=>new Date(1700000000000+n*1000).toISOString();
const id=x=>createHash("sha256").update(x).digest("hex");
const msg=(type,taskId,assignmentId,time,more={})=>({
  id:assignmentId,sender:"antigravity",receiver:"codex",timestamp:ts(time),type,
  metadata:{receipts:true,taskId,assignmentId},...more
});
function fixture(t) {
  const repoRoot=mkdtempSync(join(tmpdir(),"omai-usage-"));
  const manifest={project:"Fixture",defaultBranch:"main",shared:{owner:"antigravity",paths:[]},
    agents:Object.fromEntries(names.map(name=>[name,{owns:[name+"/**"]}]))};
  t.after(()=>rmSync(repoRoot,{force:true,recursive:true,maxRetries:5}));
  return {repoRoot,manifest,messages:[]};
}
const sample=(n,fields={})=>({agent:"codex",sampleId:"event"+n,ts:ts(n),scope:"call",kind:"delta",
  source:"native-codex",streamId:id("thread"),inputTokens:100,outputTokens:20,cachedInputTokens:80,
  reasoningOutputTokens:10,...fields});

test("project and per-IDE rollups reconcile across retries, tasks, filters and unknown agents", t=>{
  const ctx=fixture(t);
  assert.equal(projectUsage(ctx).totals.totalTokens,null);
  assert.equal(projectUsage(ctx).agents.length,5);
  for(const agent of names) for(const n of [1,2,3]){
    const s=sample(n,{agent,source:"native-"+agent,taskId:"IGNORED",prompt:"PRIVATE",response:"SECRET"});
    assert.equal(saveLocalUsage(ctx,[s])[agent].changed,1);
    assert.equal(saveLocalUsage(ctx,[s])[agent].changed,0);
    assert.doesNotMatch(readFileSync(join(localDir(ctx),agent+".jsonl"),"utf8"),/PRIVATE|SECRET|IGNORED/);
  }
  const r=projectUsage(ctx);
  assert.equal(r.totals.totalTokens,1800);
  assert.equal(r.totals.cachedInputTokens,1200);
  assert.equal(r.totals.reasoningOutputTokens,150);
  assert.equal(r.tasks.length,1);
  assert.equal(r.tasks[0].taskId,null);
  for(const a of r.agents) assert.equal(a.totalTokens,r.tasks[0].agents[a.agent].totalTokens);
  assert.equal(projectUsage({...ctx,from:ts(2),to:ts(3)}).totals.totalTokens,600);
  assert.equal(projectUsage({...ctx,from:ts(4)}).totals.coverage,"none");
  assert.throws(()=>projectUsage({...ctx,from:"not a date"}));
  assert.throws(()=>projectUsage({...ctx,from:ts(2),to:ts(1)}));
  assert.throws(()=>recordProjectUsage({...ctx,sample:sample(0,{agent:"other"})}));
});

test("scope and time filters use the previous cumulative counter even across task switches",t=>{
  const ctx=fixture(t);
  for(const [n,v,task] of [[2,130,"B"],[1,100,"A"],[3,10,"A"]]){
    const s=sample(n,{inputTokens:v,outputTokens:0,cachedInputTokens:0,reasoningOutputTokens:0,
      taskId:task,kind:"cumulative",newStream:n===1,scope:"session",source:"cli"});
    recordProjectUsage({...ctx,sample:s});
    assert.equal(recordProjectUsage({...ctx,sample:s}).duplicate,true);
  }
  const r=projectUsage(ctx);
  assert.equal(r.totals.totalTokens,140);
  assert.equal(r.tasks.find(a=>a.taskId==="B").totalTokens,30);
  assert.equal(projectUsage({...ctx,from:ts(2),to:ts(3)}).totals.totalTokens,30);
  assert.equal(projectUsage(ctx).agents.find(a=>a.agent==="deepseek").totalTokens,null);
});

test("infer only unambiguous work and completed directed reviews; exclude historical summaries",t=>{
  const ctx=fixture(t);
  ctx.messages.push(msg("task_assign","A","a",0),msg("task_assign","B","b",0),
    msg("review_request","A","a",5,{id:"delivery",sender:"codex",receiver:"owner"}),
    msg("progress_report","A","a",6,{sender:"codex",receiver:"deepseek",content:"Review delivery."}),
    msg("review_decision","A","a",9,{sender:"deepseek",receiver:"codex",
      metadata:{taskId:"A",assignmentId:"a",deliveryId:"delivery",verdict:"accepted"}}));
  for(const [assignmentId,kind,n] of [["a","started",1],["b","started",3],["b","intervention",4]])
    recordReceipt({...ctx,assignmentId,kind,at:ts(n),by:"codex"});
  saveLocalUsage(ctx,[sample(0),sample(1),sample(2,{historical:true,kind:"cumulative",newStream:true,streamId:id("archive")}),sample(3),sample(4),sample(5),
    sample(7,{agent:"deepseek",source:"native-deepseek"}),sample(10,{agent:"deepseek",source:"native-deepseek"})]);
  const r=projectUsage(ctx);
  const a=r.tasks.find(t=>t.taskId==="A");
  assert.equal(a.agents.codex.totalTokens,240);
  assert.equal(a.agents.deepseek.totalTokens,120);
  assert.equal(a.inferredTokens,360);
  assert.equal(r.tasks.find(t=>t.taskId==="B").totalTokens,null);
  assert.equal(r.tasks.find(t=>t.taskId===null).totalTokens,600);
  assert.equal(r.totals.totalTokens,960);
});

test("a connector and the native history for the same thread count once",t=>{
  const ctx=fixture(t);
  const connector=sample(2,{turnId:"turn",streamId:"thread",source:"connector",kind:"cumulative",taskId:"CMP-01",newStream:true});
  recordUsageSample({...ctx,sample:connector});
  saveLocalUsage(ctx,[sample(1,{turnId:id("turn")})]);
  const r=projectUsage(ctx);
  assert.equal(r.tasks[0].taskId,"CMP-01");
  assert.equal(r.totals.totalTokens,120);
  assert.equal(projectPerformance(ctx).codex.length,1);
});

test("local dashboard and usage API handle records, malformed requests and duplicates", async t=>{
  const ctx=fixture(t);
  const bus=new MessageBus({storageDir:join(ctx.repoRoot,".delegator","messages")});
  const hub=createBridgeServer({orchestrator:new Orchestrator({...ctx,bus,architect:"antigravity",autoVerify:false})});
  const url=await hub.listen(0);
  t.after(async()=>{await hub.close();bus.close()});
  const post=async sample=>fetch(new URL("api/usage",url),{method:"POST",body:JSON.stringify(sample),
    headers:{"Content-Type":"application/json"}});
  const get=async path=>fetch(new URL(path,url));
  const s=sample(1,{taskId:"SYN-01",prompt:"PRIVATE"});
  assert.equal((await (await post(s)).json()).recorded,true);
  assert.equal((await (await post(s)).json()).duplicate,true);
  assert.equal((await post({...s,taskId:"B"})).status,400);
  assert.equal((await post({...s,agent:"other"})).status,400);
  assert.equal((await post({...s,inputTokens:1.2})).status,400);
  assert.equal((await post({...s,prompt:"x".repeat(8193)})).status,413);
  assert.equal((await get("api/usage?from=x")).status,400);
  const result=await (await get("api/usage")).json();
  assert.equal(result.totals.totalTokens,120);
  assert.equal(result.tasks[0].taskId,"SYN-01");
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE|streamId|sampleId/);

  // The page with this hub: everything it asks for is there, and it says the same.
  const page=await openPage(t,"tokens.html",get);
  assert.equal(page.$("trouble").hidden,true);
  assert.equal(page.$("offline").hidden,true);
  assert.deepEqual(page.lines(".matrix").map(line=>line.slice(0,3)),
    [["Task","Total","Codex"],["SYN-01","120","120"],["All tasks","120*, measured in part","120"]]);
  assert.deepEqual(page.all("#rows a").map(a=>a.getAttribute("href")).slice(0,5),
    ["/index.html#board","/index.html#messages","/index.html#numbers","/index.html#plan","/tokens.html"]);
});
