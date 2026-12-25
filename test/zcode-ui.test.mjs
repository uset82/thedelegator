import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { recordUsageSample } from "../lib/usage.mjs";
import { hubSays, openPage } from "./page-helpers.mjs";

const NAMES = {antigravity:"Antigravity", claude:"Claude Code", codex:"Codex", deepseek:"DeepSeek", workbuddy:"WorkBuddy", zcode:"ZCode"};
const people = Object.fromEntries(Object.entries(NAMES).map(([id,show])=>[id,{show,ide:id}]));

function stats(n, estimatedTokens=0) {
  return {
    totalTokens:n, inputTokens:n, outputTokens:n == null ? null : 0, cachedInputTokens:null, reasoningOutputTokens:null,
    inferredTokens:0, estimatedTokens, lastAt:null,
    coverage:n == null ? "none" : "complete", sources:estimatedTokens ? ["zcode-estimate"] : []
  };
}
function fixture({archive=10, zcode=20, estimate=0}={}) {
  const agents = [
    {agent:"workbuddy", archived:true, ...stats(archive)},
    ...["antigravity","claude","codex","deepseek"].map(agent=>({agent,...stats(1)})),
    {agent:"zcode",...stats(zcode,estimate)}
  ];
  const totals = stats((archive ?? 0)+(zcode ?? 0)+4,estimate);
  const tasks = [{taskId:"VRF-01", ...totals, agents:Object.fromEntries(agents.map(a=>[a.agent,a]))}];
  return {project:"Sample", generatedAt:new Date().toISOString(), people, agents, tasks, totals};
}
const dashboard = (t, report)=>openPage(t,"tokens.html",hubSays(report));
const total = page=>[page.all(".total .big")[0].textContent, page.all(".total .sub")[0].textContent];

test("active coverage excludes WorkBuddy but keeps its historical share, task and CSV values", async t=>{
  const source = fixture({estimate:6});
  const page = await dashboard(t,source);
  assert.equal(source.agents[0].agent,"workbuddy");
  assert.equal(page.$("trouble").hidden,true);
  assert.deepEqual(total(page),["34","6 estimated"]);
  assert.match(page.$("ides").textContent,/5 of 5 in the team have numbers/);
  assert.deepEqual(page.texts(".notes li"),[
    "6 tokens are an estimate. What you pay is on your provider's bill.",
    "WorkBuddy is no longer in the team. The total has its tokens too."
  ]);

  const [, zcode, ...others] = page.lines(".shares");
  assert.deepEqual(zcode,["ZCode6 estimated","≈20, 6 estimated","58.8%","20","0","Its own estimate"]);
  assert.deepEqual(others.at(-1),["WorkBuddyNo longer in the team","10","29.4%","10","0",""]);
  for (const id of ["zcode","workbuddy"]) assert.ok(page.all(`.shares img[src="/ui/logos/${id}.svg"]`)[0],"its own logo");
  assert.deepEqual(page.lines(".matrix")[0],["Task","Total","ZCode","Antigravity","Claude Code","Codex","DeepSeek","WorkBuddy"]);

  page.type(page.$("search"),"vrf");
  assert.deepEqual(page.lines(".matrix").at(-1).slice(0,3),["These tasks","≈34, 6 estimated","≈20, 6 estimated"]);
  await page.press(page.all(".task-name")[0]);
  assert.equal(page.all(".task-name")[0].getAttribute("aria-expanded"),"true");
  assert.deepEqual(page.lines(".matrix")[2].slice(0,3),["Tokens in","34","20"]);

  await page.press(page.named("Export CSV"));
  const [{name,file}] = page.files;
  assert.equal(name,"tokens-project.csv");
  const exported = await file.text();
  assert.match(exported,/"zcode";"20";"0";.*"Measured and estimated";"zcode-estimate";"";"In the team";"6"/);
  assert.match(exported,/"workbuddy";"10";"0";.*"No longer in the team";"0"/);
});

test("missing ZCode data stays unknown, archived-only periods retain totals", async t=>{
  const source=fixture({zcode:null});
  const page=await dashboard(t,source);
  assert.deepEqual(total(page),["14","Measured in part"]);
  assert.match(page.$("ides").textContent,/4 of 5 in the team/);
  assert.ok(page.texts(".notes li").includes("Nothing was measured for ZCode yet."));
  const [zcode, workbuddy] = page.lines(".shares").slice(-2);
  assert.deepEqual(zcode,["ZCodeNo numbers yet",...Array(4).fill("–not known"),""]);
  assert.match(workbuddy[0],/^WorkBuddy/);
});

test("a period with nothing but the numbers of who left still has its total", async t=>{
  const source=fixture({zcode:null});
  const page=await dashboard(t,{...source, totals:stats(10),
    agents:source.agents.map(a=>a.archived ? a : {...a,...stats(null)})});
  assert.deepEqual(total(page),["10","Measured in part"]);
  assert.match(page.$("ides").textContent,/0 of 5 in the team/);
  assert.equal(page.all(".nothing").length,0);
});

test("a missing archived sample does not downgrade active coverage or raise an alert", async t=>{
  const page=await dashboard(t,fixture({archive:null}));
  assert.deepEqual(total(page),["24","Measured"]);
  assert.deepEqual(page.all(".notes"),[]);
  const sum=page.lines(".matrix").at(-1);
  assert.deepEqual([sum[1],sum.at(-1)],["24","–not known"]);
});

test("usage CLI marks retired and estimated sources, and JSON keeps native IDs and amounts", t=>{
  const tmp = resolve(tmpdir());
  const cwd = mkdtempSync(join(tmp,"zcode-display-"));
  t.after(()=>{
    assert.equal(dirname(cwd),tmp);
    rmSync(cwd,{recursive:true,force:true,maxRetries:3});
  });
  const dir = join(cwd,".delegator");
  mkdirSync(dir);
  writeFileSync(join(cwd,"agents.manifest.json"),JSON.stringify({
    defaultBranch:"main",project:"Sample",agents:{workbuddy:{owns:["scripts/**"]}}
  }));
  writeFileSync(join(dir,"zcode.json"),JSON.stringify({
    version:1,slot:"workbuddy",executor:"zcode",active:true,activatedAt:"2026-01-02T00:00:00Z"
  }));
  for (const [agent,source,ts,inputTokens] of [
    ["workbuddy","native-workbuddy","2026-01-01T00:00:00Z",10],
    ["zcode","zcode-estimate","2026-01-03T00:00:00Z",20]
  ]) {
    recordUsageSample({dir:join(dir,"usage-local"),sample:{
      agent,source,ts,sampleId:"sample-"+agent,kind:"delta",scope:"call",inputTokens,outputTokens:0
    }});
  }
  const cli = fileURLToPath(new URL("../bin/delegator.mjs",import.meta.url));
  const run = (...args)=>execFileSync(process.execPath,[cli,"usage",...args],{cwd,encoding:"utf8"});
  const text = run();
  assert.match(text,/workbuddy \(archived\)/);
  assert.match(text,/20 estimated tokens/);
  assert.match(text,/≈30/);
  const data = JSON.parse(run("--json"));
  assert.equal(data.totals.totalTokens,30);
  assert.equal(data.agents.find(a=>a.agent==="workbuddy").archived,true);
  assert.equal(data.agents.find(a=>a.agent==="zcode").estimatedTokens,20);
});
