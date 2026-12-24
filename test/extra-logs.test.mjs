import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as zlib from "node:zlib";
import { createExtraLogReader } from "../lib/extra-logs.mjs";

const slug = p => p.replace(/[\\/:]+/g,"-");
const start = Date.UTC(2026,11,18,8);
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),"omai-reader-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const repoRoot = join(dir,"example");
  const sibling = join(dir,"example-workbuddy");
  const workbuddyDir = join(dir,"wb");
  const deepseekDir = join(dir,"snapshots");
  const deepseekSessionsDir = join(dir,"steps");
  const steps = join(deepseekSessionsDir,"--"+slug(repoRoot)+"--","private-id");
  const folder = join(workbuddyDir,slug(sibling));
  for (const path of [repoRoot,sibling,steps,deepseekDir,folder]) mkdirSync(path,{recursive:true});
  const manifest = {worktreeRoot:"..",agents:{workbuddy:{worktree:"example-workbuddy"},deepseek:{}}};
  const options = {repoRoot,workbuddyDir,deepseekDir,deepseekSessionsDir,manifest};
  const file = join(folder,"sample.jsonl");
  const snapshot = join(deepseekDir,"private-id.json");
  const log = join(steps,"session.v4.jsonl.zstd");
  return { options, file, snapshot, log, sibling, repoRoot };
}

function wb(cwd,messageId="msg",type="message") {
  return JSON.stringify({ cwd,timestamp:start,type,sessionId:"private",message:"private",providerData:{
    messageId, rawUsage:{prompt_tokens:100, completion_tokens:12, total_tokens:112,
      prompt_tokens_details:{cached_tokens:60},completion_tokens_details:{reasoning_tokens:3}},
  } })+"\n";
}

function deep(cwd,inheritedEventCount=0) {
  return JSON.stringify({record:{ identity:{cwd,createdAt:start,inheritedEventCount}, rows:{
    tokenUsage:{seq:9,val:{totals:{uncachedInputTokens:71,cacheReadTokens:25,cacheWriteTokens:4,outputTokens:12}}},
  } }});
}

test("WorkBuddy groups genuine project calls, ignores duplicates, non-member cwd and partial lines",t=>{
  const {options,file,sibling,repoRoot}=fixture(t);
  const reader=createExtraLogReader(options);
  const log=wb(sibling)+wb(sibling)+wb(repoRoot+"-other","x")+wb(repoRoot,"tool","function_call");
  writeFileSync(file,log.slice(0,-4));
  assert.equal(reader.collect().length,1);
  appendFileSync(file,log.slice(-4));
  const result=reader.collect();
  assert.equal(result.length,2);
  assert.equal(result[0].inputTokens,100);
  assert.equal(result[0].cachedInputTokens,60);
  assert.equal(result[0].outputTokens,12);
  assert.equal(result[0].reasoningOutputTokens,3);
  assert.equal(result[0].ts,new Date(start).toISOString());
  assert.equal(result[0].kind,"delta");
  assert.equal(result[0].agent,"workbuddy");
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.deepEqual(createExtraLogReader(options).collect(),result);
  writeFileSync(file,wb(sibling,"new"));
  assert.equal(reader.collect().length,1);
  assert.notEqual(reader.collect()[0].sampleId,result[0].sampleId);
  assert.equal(createExtraLogReader({...options,manifest:{agents:{}}}).collect().length,0);
});

test("DeepSeek fallback snapshots separate cache from uncached input without adding it twice",t=>{
  const {options,snapshot,repoRoot}=fixture(t);
  const reader=createExtraLogReader(options);
  writeFileSync(snapshot,deep(repoRoot+"-other"));
  assert.deepEqual(reader.collect(),[]);
  writeFileSync(snapshot,deep(repoRoot));
  const [s]=reader.collect();
  assert.equal(s.agent,"deepseek");
  assert.equal(s.kind,"cumulative");
  assert.equal(s.historical,true);
  assert.equal(s.newStream,true);
  assert.equal(s.inputTokens,100);
  assert.equal(s.outputTokens,12);
  assert.equal(s.cachedInputTokens,25);
  assert.ok(!JSON.stringify(s).includes("private-id"));
  writeFileSync(snapshot,deep(repoRoot,222));
  assert.equal(reader.collect()[0].newStream,false);
});

test("WorkBuddy and DeepSeek rescope cached logs to the active nested worktrees",t=>{
  const {options,snapshot,file,repoRoot,sibling}=fixture(t);
  const {manifest}=options;
  manifest.agents.deepseek.worktree="example-deepseek";
  const reader=createExtraLogReader(options);
  writeFileSync(snapshot,deep(sibling));
  writeFileSync(file,wb(sibling,"old"));
  const moved=join(repoRoot,".worktrees","example-workbuddy");
  const folder=join(options.workbuddyDir,slug(moved));
  mkdirSync(folder);
  writeFileSync(join(folder,"sample.jsonl"),wb(moved,"new")+wb(sibling,"other"));
  writeFileSync(join(options.deepseekDir,"second.json"),deep(join(repoRoot,".worktrees","example-deepseek")));
  const before=reader.collect();
  assert.equal(before.length,2);
  manifest.worktreeRoot=".worktrees";
  const after=reader.collect();
  assert.deepEqual(after.map(s=>s.agent).sort(),["deepseek","workbuddy"]);
  assert.ok(after.every(row=>!before.some(old=>old.sampleId===row.sampleId)));
  assert.deepEqual(createExtraLogReader(options).collect(),after);
  manifest.worktreeRoot="..";
  mkdirSync(join(repoRoot,".worktrees"),{recursive:true});
  writeFileSync(join(repoRoot,".worktrees","layout.json"),"{}");
  assert.throws(reader.collect,/Invalid local worktree layout/);
});

test("DeepSeek zstd frames provide timestamped calls instead of duplicate snapshots",
    {skip:typeof zlib.zstdCompressSync!=="function"},t=>{
  const {options,snapshot,log,repoRoot}=fixture(t);
  const reader=createExtraLogReader(options);
  const header = {type:"session",version:4,id:"private-id",cwd:repoRoot,isSeeded:false};
  const row = seq => ({type:"assistant/message",seq,time:start+seq,data:{turn:2,step:seq,message:"private",
    usage:{inputTokens:71,cacheReadTokens:25,cacheWriteTokens:4,outputTokens:12,totalTokens:112}}});
  const frame = (...rows) => zlib.zstdCompressSync(rows.map(x=>JSON.stringify(x)+"\n").join(""));
  writeFileSync(log,frame({...header,cwd:repoRoot+"-other"},row(1)));
  assert.deepEqual(reader.collect(),[]);
  writeFileSync(snapshot,deep(repoRoot));
  const fallback=reader.collect()[0];
  const last=frame(row(3));
  writeFileSync(log,Buffer.concat([frame(header),frame(row(1),row(2),row(1)),last.subarray(0,4)]));
  const rows=reader.collect();
  assert.equal(rows.length,2);
  assert.equal(rows[0].kind,"delta");
  assert.equal(rows[0].ts,new Date(start+1).toISOString());
  assert.equal(rows[0].inputTokens,100);
  assert.equal(rows[0].cachedInputTokens,25);
  assert.equal(rows[0].outputTokens,12);
  assert.equal(rows[0].streamId,fallback.streamId);
  assert.ok(!JSON.stringify(rows).includes("private"));
  appendFileSync(log,last.subarray(4));
  assert.equal(reader.collect().length,3);
});
