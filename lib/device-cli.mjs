// Local operator entry point. Never evaluate commands contained in a peer's ledger.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { initDevice, deviceCard, peerCard, pairDevice } from './device-transport.mjs';
import { reservationCommand } from './device-reservations.mjs';
import { assertDisjoint, ownerOf, globsOverlap } from './lanes.mjs';
import { resolveWorktree } from './worktree-layout.mjs';
import { assertSlotOperator } from './zcode-operator.mjs';

function requireThat(ok, reason) { if (!ok) throw Error(reason); }
const sha = s => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);
const stat = file => lstatSync(file,{throwIfNoEntry:false});
function readJson(file) {
  const info=file && stat(file);
  requireThat(info?.isFile() && info.size<=65536,'Use a small regular JSON file');
  try { return JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,'')); }
  catch { throw Error('Invalid JSON input'); }
}
function git(cwd,...args) {
  try {
    return execFileSync('git',args,{cwd,stdio:['ignore','pipe','ignore'],timeout:15000,encoding:'utf8'}).trimEnd();
  } catch { throw Error('Missing Git evidence for the requested operation'); }
}
function flags(args) {
  const opts=Object.create(null);
  for (const arg of args) {
    const match=/^--([a-zA-Z]+)=(.+)$/.exec(arg);
    requireThat(match && !(match[1] in opts),'Use unique --name=value options');
    opts[match[1]]=match[2];
  }
  return opts;
}
const covers=(p,file)=>p.endsWith('/**') ? file.startsWith(p.slice(0,-2)) : file===p;
function config(m,agent) {
  requireThat(Object.hasOwn(m.agents,agent),'Agent is not registered');
  return m.agents[agent];
}
function scope(m,row) {
  const cfg=config(m,row.agent);
  requireThat(cfg.branch===row.branch && row.branch!==m.defaultBranch && sha(row.baseSha) &&
    Array.isArray(row.paths) && row.paths.length && !assertDisjoint(m).length,'Invalid branch, base or manifest');
  const shared=m.shared?.paths??[];
  for (const p of row.paths) {
    const subtree=typeof p==='string' && p.endsWith('/**');
    const allowed=subtree ? [...(cfg.owns??[]),...(m.shared?.owner===row.agent?shared:[])].some(glob=>covers(glob,p)) &&
      (m.shared?.owner===row.agent || !shared.some(glob=>globsOverlap(p,glob))) : ownerOf(p,m)?.agent===row.agent;
    requireThat(allowed,'Reservation extends beyond the registered lane');
  }
}
function checkout(ctx,agent) {
  const cfg=config(ctx.manifest,agent), here=realpathSync(git(ctx.cwd,'rev-parse','--show-toplevel'));
  requireThat(git(here,'branch','--show-current')===cfg.branch &&
    (here===realpathSync(ctx.repoRoot) || realpathSync(git(here,'rev-parse','--path-format=absolute','--git-common-dir'))===
      realpathSync(git(ctx.repoRoot,'rev-parse','--path-format=absolute','--git-common-dir'))),'Wrong repository or branch');
  if(ctx.project==='omai-engine') requireThat(realpathSync(resolveWorktree(ctx.repoRoot,ctx.manifest,cfg))===here,'Wrong worktree');
  return here;
}
function evidence(ctx,row,head,mustChange=false) {
  requireThat(sha(head),'Full commit SHA required');
  git(ctx.repoRoot,'merge-base','--is-ancestor',row.baseSha,head);
  const files=git(ctx.repoRoot,'diff','-z','--no-renames','--name-only',row.baseSha,head,'--').split('\0').filter(Boolean);
  requireThat(!mustChange || files.length,'No committed changes for delivery');
  requireThat(files.every(f=>row.paths.some(p=>covers(p,f)) && ownerOf(f,ctx.manifest)?.agent===row.agent),
    'Git changes outside reservation');
  git(ctx.repoRoot,'diff','--check',row.baseSha,head,'--');
}
async function authorized(ctx,row,apply) {
  scope(ctx.manifest,row);
  git(ctx.repoRoot,'cat-file','-e',row.baseSha+'^{commit}');
  if(ctx.project!=='omai-engine') return apply();
  // Only trusted local OmAI code can evaluate live assignments and gates.
  const entry=join(ctx.repoRoot,'lanes','codex','plan','continue.mjs');
  const {withDeviceGrant}=await import(pathToFileURL(entry).href);
  requireThat(typeof withDeviceGrant==='function','OmAI coordinator must support pairing');
  return withDeviceGrant(ctx.repoRoot,row,apply);
}
function identityFolder(repoRoot) {
  const base=join(repoRoot,'.delegator'), parent=join(base,'devices'), dir=join(parent,'identity');
  for (const folder of [base,parent,dir]) {
    const s=stat(folder);
    requireThat(!s || s.isDirectory(),'Unsafe device directory');
  }
  return dir;
}
export async function runDevice({repoRoot,manifest,cwd=process.cwd()},[action,...rest]) {
  const o=flags(rest), project=manifest.project, dir=identityFolder(repoRoot);
  if(action==='init' || action==='card') {
    const card=action==='init'?initDevice({dir,project,deviceId:o.id}):deviceCard({dir});
    requireThat(card.project===project,'Wrong project');
    if(o.out) writeFileSync(o.out,JSON.stringify(card)+'\n',{flag:'wx',mode:0o600});
    return card;
  }
  const local=deviceCard({dir});
  requireThat(local.project===project,'Wrong project');
  const pin=join(repoRoot,'.delegator','devices','omai-authority.json');
  if(action==='pair') {
    const card=readJson(o.file);
    requireThat(o.fingerprint && card.project===project,'Compare peer fingerprint separately');
    const pair=()=>pairDevice({dir,card,fingerprint:o.fingerprint});
    if(project==='omai-engine') {
      requireThat([local.deviceId,card.deviceId].includes(o.authority),'Select the same --authority=DEVICE on both devices');
      const entry=join(repoRoot,'lanes','codex','plan','continue.mjs');
      const {withDevicePair}=await import(pathToFileURL(entry).href);
      await withDevicePair(repoRoot,async()=>{
        if(stat(pin)) requireThat(readJson(pin).authority===o.authority,'Cannot change the canonical bus');
        pair();
        if(!stat(pin)) writeFileSync(pin, JSON.stringify({authority:o.authority}),{flag:'wx',mode:0o600});
      });
    } else pair();
    return {paired:true,project,deviceId:local.deviceId,peerId:card.deviceId};
  }
  const peer=peerCard({dir});
  const ctx={dir,project,repoRoot,manifest,cwd,deviceId:local.deviceId,peerId:peer.deviceId};
  if(project==='omai-engine') {
    ctx.authority=readJson(pin).authority;
    requireThat([ctx.deviceId,ctx.peerId].includes(ctx.authority),'Missing canonical device pin');
  }
  if(['export','import','listen','sync'].includes(action)) {
    const {syncDevice}=await import('./device-sync.mjs');
    const opts={file:o.file,out:o.out,host:o.host,onListening:port=>console.error('Listening once on port '+port)};
    for(const key of ['port','timeoutMs']) if(o[key]!==undefined) {
      requireThat(/^\d+$/.test(o[key]),'Invalid number');
      opts[key]=Number(o[key]);
    }
    return syncDevice(ctx,action,opts);
  }
  const actor={agent:o.agent,authorId:o.author??process.env.OMAI_DEVICE_AUTHOR};
  const sessionId=o.session??process.env.DELEGATOR_DEVICE_SESSION;
  // Direct device calls can bypass the plan driver. An offline writer must
  // satisfy the local operator rule as well as the bilateral reservation.
  // Proposals and votes are device operations, not writes by their assignee.
  if(['start','checkpoint','release','deliver','review'].includes(action)) {
    assertSlotOperator(repoRoot,actor.agent);
    if(actor.agent==='workbuddy' && process.env.OMAI_EXECUTOR==='zcode')
      requireThat(/^zc-[0-9a-f-]{36}$/.test(sessionId??''),'Use a fresh ZCode session for this reservation');
  }
  const command=(name,data)=>reservationCommand(ctx,name,data);
  if(action==='propose') {
    requireThat(!ctx.authority || ctx.authority===ctx.deviceId,'Propose from the canonical bus only');
    const row=readJson(o.file);
    return authorized(ctx,row,()=>command('propose',row));
  }
  const status=await command('status',{...actor,sessionId});
  if(action==='status') return {...status,project,deviceId:ctx.deviceId,peerId:ctx.peerId,authority:ctx.authority};
  if(['continue','next'].includes(action)) {
    requireThat(actor.authorId && sessionId,'Author and private session required');
    checkout(ctx,actor.agent);
    const next=status.next.map(row=>{
      scope(manifest,row);
      return {...row,id:row.taskId,action:row.state==='working'?'resume':row.state==='changes_requested'?'correct':'start'};
    });
    return {paired:true,deviceId:ctx.deviceId,first:next[0]??null,next,pending:status.pending,
      holds:status.reservations.filter(r=>r.agent===actor.agent && !next.some(x=>r.reservationId===x.reservationId)),
      peerReviews:[],outsidePlan:[],conditional:[],offlineOnly:true};
  }
  const row=status.reservations.find(r=>r.reservationId===o.id);
  requireThat(row,'Unknown reservation ID');
  const reservationId=row.reservationId;
  if(action==='withdraw') return command(action,{reservationId});
  scope(manifest,row);
  if(action==='confirm') {
    git(repoRoot,'cat-file','-e',row.baseSha+'^{commit}');
    requireThat(!ctx.authority || ctx.authority===row.proposedBy,'Only canonical OmAI proposals can be confirmed');
    return command(action,{reservationId});
  }
  const here=checkout(ctx,actor.agent);
  requireThat(actor.authorId,'Missing author');
  if(action==='review') {
    requireThat(o.verified==='true' && row.sha===o.sha,'Independently verify the exact SHA and tests first');
    evidence(ctx,row,o.sha,true);
    // Only a provisional peer verdict. The canonical coordinator independently
    // re-checks assignment revision, prior contributors, test proof and gates.
    return command(action,{reservationId,...actor,sha:o.sha,verdict:o.verdict});
  }
  requireThat(row.agent===actor.agent && row.authorId===actor.authorId && row.deviceId===ctx.deviceId,'Wrong owner');
  const head=git(here,'rev-parse','HEAD');
  if(action==='start' && row.state==='confirmed') requireThat(head===row.baseSha,'Base changed');
  if(action!=='start' || row.state!=='working')
    requireThat(!git(here,'status','--porcelain=v1','-uall'),'Commit or reconcile the worktree first');
  evidence(ctx,row,head,action==='deliver');
  const data={reservationId,sessionId};
  if(action==='start') return command(action,{...data,...actor,baseSha:row.baseSha,branch:row.branch,
    ...(o.inspected?{inspectedSha:o.inspected}:{})});
  if(action==='checkpoint') return command(action,{...data,checkpointSha:head});
  if(action==='release') return command(action,{...data,checkpointSha:head,yielded:o.yielded==='true'});
  if(action==='deliver') {
    const record={...data,sha:head,testResult:o.result};
    if(ctx.authority) {
      requireThat([o.tests,o.untested,o.summary].every(x=>x?.trim()) &&
        o.tests.length<=300 && o.untested.length<=500 && o.summary.length<=3000,
        'Provide --tests, --untested and --summary for canonical reconciliation');
      const evidence=[head,o.result,o.tests,o.untested,o.summary];
      record.evidenceHash=createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
      const receipt=join(repoRoot,'.delegator','devices',record.evidenceHash+'.json');
      if(!stat(receipt)) writeFileSync(receipt,JSON.stringify(evidence),{flag:'wx',mode:0o600});
      requireThat(JSON.stringify(readJson(receipt))===JSON.stringify(evidence),'Reconcile local test record');
    }
    return command(action,record);
  }
  throw Error('Unsupported device operation');
}
