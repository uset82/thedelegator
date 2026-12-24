import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";
import { hash } from "../lib/device-usage-store.mjs";
import { projectUsage, recordProjectUsage } from "../lib/project-usage.mjs";
import { saveLocalUsage } from "../lib/usage-import.mjs";
import { ackDeviceUsage, deviceUsageCursor, exportDeviceUsage, importDeviceUsage, validateDeviceUsage, validateDeviceAck } from "../lib/device-usage.mjs";
import { initDevice, pairDevice } from "../lib/device-transport.mjs";
import { reservationCommand } from "../lib/device-reservations.mjs";
import { noSqlite as skip } from "./helpers.mjs";

const at=n=>new Date(1700000000000+n*1000).toISOString();
const sample=(n,extra={})=>({sampleId:"private-id"+n,streamId:"private-stream",scope:"call",ts:at(n),
  source:"api",kind:"delta",agent:"codex",taskId:"CMP-01",inputTokens:13,outputTokens:7,
  cachedInputTokens:5,reasoningOutputTokens:2,...extra});
const native=(n,extra={})=>sample(n,{source:"native-codex",...extra});
const fixture=(t,deviceId="laptop",peerId="desktop")=>{
  const repoRoot=mkdtempSync(join(tmpdir(),"delegator-tokens-"));
  t.after(()=>{
    assert.equal(dirname(realpathSync(repoRoot)),realpathSync(tmpdir()));
    rmSync(repoRoot,{recursive:true,force:true,maxRetries:5});
  });
  return {repoRoot,project:"test",manifest:{project:"test",agents:{codex:{},deepseek:{}}},deviceId,peerId};
};
function pair(t) { return [fixture(t),fixture(t,"desktop","laptop")]; }
function sync(a,b,opts={}) {
  const batch=exportDeviceUsage({...a,...opts});
  const input={...b,batch:JSON.parse(JSON.stringify(batch))};
  assert.deepEqual(validateDeviceUsage(input),importDeviceUsage(input));
  const cursor=deviceUsageCursor(b);
  if (cursor) assert.deepEqual(validateDeviceAck({...a,cursor}),ackDeviceUsage({...a,cursor}));
  return batch;
}

test("the two-way report preserves device, IDE, task, dates and privacy without echoing events",{skip},t=>{
  const [a,b]=pair(t);
  recordProjectUsage({...a,sample:sample(1,{turnId:"private-turn",prompt:"SECRET",model:"PRIVATE"})});
  recordProjectUsage({...b,sample:sample(1,{agent:"deepseek",taskId:"STO-01"})});
  const batch=exportDeviceUsage(a);
  assert.doesNotMatch(JSON.stringify(batch),/sampleId|streamId|turnId|private|PRIVATE|SECRET|assignmentId/);
  const input={...b,batch};
  assert.equal(validateDeviceUsage(input).recorded,1);
  assert.equal(existsSync(join(b.repoRoot,".delegator","devices","usage.sqlite")),false);
  assert.equal(importDeviceUsage(input).recorded,1);
  assert.equal(importDeviceUsage(input).duplicates,1);
  assert.deepEqual(exportDeviceUsage(a),batch);
  assert.throws(()=>ackDeviceUsage({...a,cursor:"a".repeat(64)}));
  const cursor=deviceUsageCursor(b);
  assert.equal(ackDeviceUsage({...a,cursor}).acknowledged,true);
  assert.equal(ackDeviceUsage({...a,cursor}).duplicate,true);
  assert.equal(sync(b,a).events.length,1);
  assert.equal(sync(a,b).events.length,0);
  for (const ctx of [a,b]) {
    const {repoRoot,manifest}=ctx;
    const result=projectUsage({repoRoot,manifest});
    assert.equal(result.totals.totalTokens,40);
    assert.equal(result.totals.coverage,"complete");
    assert.equal(result.totals.cachedInputTokens,10);
    assert.equal(result.totals.reasoningOutputTokens,4);
    assert.deepEqual(result.devices.map(d=>d.totals.totalTokens),[20,20]);
    assert.equal(result.devices[1].stale,false);
    assert.equal(result.tasks.find(t=>t.taskId==="STO-01").agents.deepseek.totalTokens,20);
    assert.equal(projectUsage({...ctx,from:at(2)}).totals.totalTokens,null);
    assert.doesNotMatch(JSON.stringify(result),/private|sampleId|streamId|turnId|SECRET/);
  }
});

test("cursor, project, sender, schema and digest checks reject bad pages before changing data",{skip},t=>{
  const [a,b]=pair(t);
  recordProjectUsage({...a,sample:sample(1)});
  const valid=exportDeviceUsage(a);
  for (const change of [
    x=>x.project="wrong", x=>x.deviceId="desktop", x=>x.events[0].value.inputTokens++,
    x=>x.events[0].agent="outsider", x=>x.events[0].taskId="C:/private",
    x=>x.events[0].value.other="secret", x=>x.events[0].value.inputTokens=-1,
    x=>x.events[0].value.outputTokens=2**54, x=>x.events[0].prompt="secret",
    x=>x.events.push(x.events[0]), x=>x.cursor="a".repeat(64), x=>x.events=Array(3501).fill(x.events[0])
  ]) {
    const batch=structuredClone(valid);
    change(batch);
    assert.throws(()=>validateDeviceUsage({...b,batch}));
    assert.throws(()=>importDeviceUsage({...b,batch}));
    assert.equal(deviceUsageCursor(b),null);
  }
  assert.equal(sync(a,b).events.length,1);
  assert.throws(()=>exportDeviceUsage({...a,peerId:"elsewhere"}));
  assert.throws(()=>exportDeviceUsage({...a,limit:3501}));
  assert.equal(projectUsage(b).totals.totalTokens,20);
});

test("a valid page digest cannot overwrite a known event without its correct previous digest",{skip},t=>{
  const [a,b]=pair(t);
  recordProjectUsage({...a,sample:sample(1)});
  const original=sync(a,b);
  const changed=structuredClone(original);
  const e=changed.events[0];
  e.value.inputTokens+=20;
  const digest=hash(e.id,e.agent,e.at,e.source,e.taskId,e.revision,e.inferred,e.partial,e.value);
  changed.cursor=original.nextCursor;
  for (const previous of [null,"1".repeat(64)]) {
    if (previous) e.previous=previous;
    changed.nextCursor=hash(changed.format,changed.project,changed.deviceId,changed.cursor,
      changed.generatedAt,changed.hasMore,[[e.id,previous,digest]]);
    assert.throws(()=>importDeviceUsage({...b,batch:changed}),/Conflicting device usage event/);
    assert.equal(deviceUsageCursor(b),original.nextCursor);
    assert.equal(projectUsage(b).totals.totalTokens,20);
  }
});

test("long histories page automatically and retry safely after lost ACKs",{skip},t=>{
  const [a,b]=pair(t);
  saveLocalUsage(a,Array.from({length:5400},(_,i)=>native(i)));
  const first=sync(a,b);
  assert.equal(first.hasMore,true);
  assert.ok(Buffer.byteLength(JSON.stringify(first))<2*1024*1024);
  assert.equal(projectUsage(b).devices[1].pending,true);
  assert.equal(projectUsage(b).totals.totalTokens,first.events.length*20);
  const second=sync(a,b);
  assert.equal(second.hasMore,false);
  assert.equal(second.cursor,first.nextCursor);
  assert.equal(importDeviceUsage({...b,batch:first}).recorded,0);
  assert.equal(deviceUsageCursor(b),second.nextCursor);
  assert.equal(sync(a,b).events.length,0);
  assert.equal(projectUsage(b).totals.totalTokens,108000);
  saveLocalUsage(a,[native(5401)]);
  assert.equal(sync(a,b).events.length,1);
  assert.equal(projectUsage(b).totals.totalTokens,108020);
  const fresh=fixture(t,"desktop","laptop");
  assert.throws(()=>validateDeviceUsage({...fresh,batch:second}),/order/);
});

test("a corrected draft, richer history and copied native logs do not double count",{skip},t=>{
  const [a,b]=pair(t);
  saveLocalUsage(a,[native(0,{historical:true,kind:"cumulative",newStream:true})]);
  sync(a,b);
  assert.equal(projectUsage(b).totals.totalTokens,20);
  saveLocalUsage(a,[native(2,{outputTokens:8})]);
  const update=sync(a,b);
  assert.equal(update.events.filter(e=>e.removed).length,1);
  assert.equal(projectUsage(b).totals.totalTokens,21);
  saveLocalUsage(a,[native(2,{outputTokens:10})]);
  assert.ok(sync(a,b).events[0].previous);
  assert.equal(projectUsage(b).totals.totalTokens,23);
  saveLocalUsage(b,[native(2,{outputTokens:10})]);
  sync(b,a);
  for (const ctx of [a,b]) {
    assert.equal(projectUsage(ctx).totals.totalTokens,23);
    assert.equal(projectUsage(ctx).devices[1].mirrored,1);
  }
});

test("paired hosts infer tasks only for the local owner's active device reservation",{skip},async t=>{
  const [a,b]=pair(t);
  for (const ctx of [a,b]) ctx.dir=join(ctx.repoRoot,".delegator","devices","identity");
  const cardA=initDevice(a),cardB=initDevice(b);
  pairDevice({dir:a.dir,card:cardB,fingerprint:cardB.fingerprint});
  pairDevice({dir:b.dir,card:cardA,fingerprint:cardA.fingerprint});
  const local=ctx=>({repoRoot:ctx.repoRoot,manifest:ctx.manifest});
  assert.equal(projectUsage(local(b)).devices[1].pending,true);
  const owner={agent:"codex",authorId:"dev1",branch:"feature/ops",baseSha:"b".repeat(40)};
  const grant={...owner,taskId:"M-01",assignmentId:"msg_abc",revision:1,deviceId:a.deviceId,
    paths:["src/ops/**"],tests:["node --test"],prerequisitesConfirmed:true};
  const {reservationId}=await reservationCommand(b,"propose",grant);
  await reservationCommand(a,"import",await reservationCommand(b,"export"));
  await reservationCommand(a,"confirm",{reservationId});
  await reservationCommand(b,"import",await reservationCommand(a,"export"));
  await reservationCommand(a,"import",await reservationCommand(b,"export"));
  await reservationCommand(a,"start",{...owner,reservationId,sessionId:"private-session"});
  await reservationCommand(b,"import",await reservationCommand(a,"export"));
  const now=new Date().toISOString();
  for (const ctx of [a,b]) saveLocalUsage(ctx,[native(1,{streamId:ctx.deviceId+"-private-thread",ts:now})]);
  assert.equal(projectUsage(local(a)).totals.inferredTokens,20);
  assert.equal(projectUsage(local(b)).totals.inferredTokens,0);
  assert.doesNotMatch(JSON.stringify(sync(a,b)),/msg_abc|private|dev1|feature/);
  const result=projectUsage(local(b));
  assert.equal(result.totals.inferredTokens,20);
  assert.equal(result.tasks.find(task=>task.taskId==="M-01").totalTokens,20);
  assert.equal(result.tasks.find(task=>task.taskId===null).totalTokens,20);
  assert.throws(()=>exportDeviceUsage({...a,peerId:"someone-else"}),/mismatch/);
  // The transport also has a ctx.dir field. It must not redirect ledger reads.
  recordProjectUsage({...a,sample:sample(3)});
  assert.equal(sync(a,b).events.length,1);
  assert.equal(projectUsage(local(b)).totals.totalTokens,60);
});

test("a late cumulative baseline corrects attribution without replaying the entire report",{skip},t=>{
  const [a,b]=pair(t);
  recordProjectUsage({...a,sample:sample(2,{kind:"cumulative",inputTokens:20,outputTokens:15})});
  sync(a,b);
  assert.equal(projectUsage(b).totals.totalTokens,null);
  recordProjectUsage({...a,sample:sample(1,{kind:"cumulative",newStream:true})});
  sync(a,b);
  assert.equal(projectUsage(b).totals.totalTokens,35);
  assert.equal(projectUsage({...b,from:at(2)}).totals.totalTokens,15);
});

test("offline peer retains last report and dashboard device selection filters summary and task view",{skip},async t=>{
  const [a,b]=pair(t);
  recordProjectUsage({...a,sample:sample(1)});
  recordProjectUsage({...b,sample:sample(1,{agent:"deepseek",taskId:"STO-01",inputTokens:15})});
  const batch=sync(a,b);
  t.mock.method(Date,"now",()=>Date.parse(batch.generatedAt)+16*60000);
  importDeviceUsage({...b,batch});
  const report=projectUsage(b);
  assert.equal(report.devices[1].stale,true);
  assert.equal(report.totals.coverage,"partial");
  assert.equal(report.totals.totalTokens,42);
  const html=readFileSync(new URL("../templates/ui/tokens.html",import.meta.url),"utf8");
  const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const node=()=>({children:[],style:{setProperty(){}},dataset:{},value:"",
    setAttribute(k,v){this[k]=v},append(...v){this.children.push(...v)},replaceChildren(...v){this.children=v},
    prepend(...v){this.children.unshift(...v)},focus(){}});
  const map=new Map([...html.matchAll(/id="(\w+)"/g)].map(m=>[m[1],node()]));
  const get=k=>map.get(k);
  const document={createElement:node,getElementById:get,querySelectorAll:()=>[],addEventListener(){}};
  await runInNewContext(script,{document,location:{href:"http://localhost/"},URL,URLSearchParams,AbortController,
    setTimeout(){},clearTimeout(){},setInterval(){},fetch:async()=>({ok:true,json:async()=>report})});
  assert.equal(get("error").hidden,true);
  assert.equal(get("total").textContent,"42");
  assert.equal(get("rows").children.length,2);
  assert.match(get("quality").textContent,/Sin actualización reciente/);
  const buttons=()=>get("devices").children;
  assert.match(buttons()[2].children[2].textContent,/Datos antiguos/);
  buttons()[2].onclick();
  assert.equal(get("total").textContent,"20");
  assert.equal(get("rows").children.length,1);
  assert.equal(buttons()[2]["aria-pressed"],"true");
  buttons()[1].onclick();
  assert.equal(get("total").textContent,"22");
  buttons()[0].onclick();
  assert.equal(get("total").textContent,"42");
});
