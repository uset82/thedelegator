import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { recordUsageSample } from "../lib/usage.mjs";

const page = readFileSync(new URL("../templates/ui/tokens.html", import.meta.url), "utf8");
const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];

// Run the actual client script without a browser, network or live usage database.
async function dashboard(report) {
  const node = () => ({
    children: [], style: {setProperty() {}}, dataset: {}, value: "",
    setAttribute(k,v) { this[k] = v; },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    prepend(...items) { this.children.unshift(...items); },
    showModal() { this.open = true; },
    click() {}
  });
  const elements = new Map([...page.matchAll(/id="(\w+)"/g)].map(m=>[m[1],node()]));
  const get = id=>elements.get(id);
  const document = { createElement: node, getElementById: get, querySelectorAll: ()=>[], addEventListener() {} };
  let downloaded;
  class LocalURL extends URL {
    static createObjectURL(blob) { downloaded = blob; return "blob:test"; }
  }
  await runInNewContext(script, {
    document, location:{href:"http://localhost/"}, URL:LocalURL, URLSearchParams, AbortController, Blob,
    setTimeout() {}, clearTimeout() {}, setInterval() {}, fetch:async()=>({ok:true,json:async()=>report})
  });
  assert.equal(get("error").hidden,true);
  return {get, csv:()=>{ get("csv").onclick(); return downloaded.text(); }};
}

function stats(n, estimatedTokens=0) {
  return {
    totalTokens:n, inputTokens:n, outputTokens:n == null ? null : 0, inferredTokens:0, estimatedTokens,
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
  return {project:"Sample", agents, tasks, totals};
}

test("active coverage excludes WorkBuddy but keeps its historical share, task and CSV values", async()=>{
  const source = fixture({estimate:6});
  const {get,csv} = await dashboard(source);
  assert.equal(source.agents[0].agent,"workbuddy");
  assert.equal(get("reporters").textContent,"5 de 5 IDE activas con datos");
  assert.equal(get("total").textContent,"34");
  assert.match(get("note").textContent,/historial/);
  assert.equal(get("coverage").textContent,"Con estimaciones");
  assert.match(get("quality").textContent,/6 tokens estimados/);
  const [zcode, legacy] = get("ides").children.slice(-2);
  const zIcon = zcode.children[0].children[0].children[0];
  assert.equal(zIcon.textContent,"Z");
  assert.equal(zIcon.src,undefined);
  assert.equal(zcode.children[0].children[0].children[1],"ZCode");
  assert.match(zcode.children.at(-1)["aria-label"],/20 .*6 tokens estimados/);
  assert.equal(legacy.className,"archived");
  assert.equal(legacy.children[0].children[0].children.at(-1).textContent,"Histórico");
  assert.equal(get("columns").children.at(-2).children[0].textContent,"WorkBuddy · Histórico");
  get("search").value = "vrf";
  get("search").oninput();
  assert.match(get("sum").children.at(-1).title,/6 tokens estimados/);
  get("rows").children[0].children[0].children[0].onclick();
  assert.equal(get("detail").open,true);
  assert.match(get("detailNote").textContent,/34 tokens .*6 tokens estimados/);
  const exported = await csv();
  assert.match(exported,/"zcode";"20";"0";.*"Con estimaciones";"zcode-estimate";"";"Activo";"6"/);
  assert.match(exported,/"workbuddy";"10";"0";.*"Histórico";"0"/);
});

test("missing ZCode data stays unknown, archived-only periods retain totals", async()=>{
  const source=fixture({zcode:null});
  const {get}=await dashboard(source);
  assert.equal(get("coverage").textContent,"Parcial");
  assert.match(get("reporters").textContent,/^4 de 5/);
  assert.match(get("quality").textContent,/para ZCode/);
  assert.equal(get("ides").children.at(-2).children.at(-1).children[0].textContent,"—");
  const archiveOnly=await dashboard({...source, totals:stats(10),
    agents:source.agents.map(a=>a.archived ? a : {...a,...stats(null)})});
  assert.equal(archiveOnly.get("total").textContent,"10");
  assert.doesNotMatch(archiveOnly.get("note").textContent,/Aún no/);
  assert.match(archiveOnly.get("reporters").textContent,/^0 de 5/);
});

test("a missing archived sample does not downgrade active coverage or raise an alert", async()=>{
  const {get}=await dashboard(fixture({archive:null}));
  assert.equal(get("coverage").textContent,"Medido");
  assert.equal(get("quality").hidden,true);
  assert.equal(get("total").textContent,"24");
  assert.equal(get("sum").children.at(-1).children[0].textContent,"24");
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
