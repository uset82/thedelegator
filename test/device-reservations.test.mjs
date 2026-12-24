import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { reservationCommand as command, readDeviceReservations } from '../lib/device-reservations.mjs';
import { initDevice, pairDevice, sealEnvelope, openEnvelope } from '../lib/device-transport.mjs';
import { noSqlite as skip } from './helpers.mjs';

const baseSha='a'.repeat(40), sha='b'.repeat(40), nextSha='c'.repeat(40);
const testResult='passed', agent='codex', authorId='dev1', branch='feature/tensor';
const project='unit-test', sessionId='private-thread', owner={agent,authorId,branch,baseSha,sessionId};
const grant={taskId:'T-01',assignmentId:'msg_abc',revision:1,deviceId:'laptop',agent,
  authorId,branch,baseSha,paths:['src/tensor/**'],tests:['node --test test/tensor.mjs'],prerequisitesConfirmed:true};
const other={...grant,taskId:'T-02',assignmentId:'msg_2',branch:'feature/storage',
  paths:['src/storage/**'],authorId:'dev2',agent:'claude'};
const review={agent:'deepseek',authorId:'dev3',sha,verdict:'accepted'};
const sync=async(from,to)=>command(to,'import',await command(from,'export'));
function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'device-vote-'));
  t.after(()=>{
    assert.equal(dirname(dir),tmpdir());
    rmSync(dir,{recursive:true,force:true,maxRetries:5});
  });
  const left={project,deviceId:'pc',peerId:'laptop',repoRoot:join(dir,'pc')};
  const right={project,deviceId:'laptop',peerId:'pc',repoRoot:join(dir,'laptop')};
  mkdirSync(left.repoRoot);
  mkdirSync(right.repoRoot);
  async function reserve(g=grant) {
    const {reservationId}=await command(left,'propose',g);
    await sync(left,right);
    await command(right,'confirm',{reservationId});
    await sync(right,left);
    await sync(left,right);
    return {reservationId};
  }
  return {left,right,reserve};
}

test('paired file transfers reconcile without exposing sessions or requiring a live service',{skip},async t=>{
  const {left,right}=setup(t);
  const dir=ctx=>join(ctx.repoRoot,'.delegator','devices');
  const [pc,laptop]=[left,right].map(ctx=>initDevice({project,deviceId:ctx.deviceId,dir:dir(ctx)}));
  pairDevice({dir:dir(left),card:laptop,fingerprint:laptop.fingerprint});
  pairDevice({dir:dir(right),card:pc,fingerprint:pc.fingerprint});
  const send=async(from,to)=>{
    const envelope=sealEnvelope({dir:dir(from),payload:await command(from,'export')});
    const payload=openEnvelope({dir:dir(to),envelope:JSON.parse(JSON.stringify(envelope))});
    assert.ok(!JSON.stringify(payload).includes(sessionId));
    return command(to,'import',payload);
  };
  const {reservationId}=await command(left,'propose',grant);
  assert.equal((await send(left,right)).pending[0].canConfirm,true);
  await command(right,'confirm',{reservationId});
  await assert.rejects(command(right,'start',{reservationId,...owner}),/acknowledgement/);
  await send(right,left);
  assert.equal((await send(left,right)).next[0].canStart,true);
  await command(right,'start',{reservationId,...owner});
  await command(right,'deliver',{reservationId,sessionId,sha,testResult});
  assert.equal((await send(right,left)).deliveries[0].sha,sha);
  assert.equal((await send(right,left)).imported,0);
  await command(left,'review',{reservationId,...review});
  assert.equal((await send(left,right)).reservations[0].state,'accepted');
});

test('only a bilateral vote enables the named laptop owner and session, even across restart',{skip},async t=>{
  const {left,right}=setup(t);
  assert.deepEqual(await command(right,'status'),{reservations:[],pending:[],next:[],deliveries:[],reviews:[],quarantined:[]});
  assert.deepEqual(readDeviceReservations({repoRoot:right.repoRoot,project}),[]);
  assert.equal(existsSync(join(right.repoRoot,'.delegator')),false);
  const p=await command(left,'propose',grant);
  const key={reservationId:p.reservationId};
  assert.equal(p.state,'pending');
  assert.equal((await command(left,'propose',grant)).reservationId,p.reservationId);
  await assert.rejects(command(left,'confirm',key),/peer vote/);
  await assert.rejects(command(right,'start',{...key,...owner}),/unknown/);
  assert.equal((await sync(left,right)).pending[0].canConfirm,true);
  await assert.rejects(command(right,'start',{...key,...owner}),/confirmed/);
  assert.equal((await command(right,'confirm',key)).state,'confirmed');
  assert.equal((await command(right,'confirm',key)).duplicate,true);
  const pending=await command(right,'status');
  assert.equal(pending.reservations[0].canStart,false);
  assert.equal(pending.reservations[0].awaitingAcknowledgement,true);
  assert.equal(pending.next.length,0);
  await assert.rejects(command(right,'start',{...key,...owner}),/acknowledgement/);
  const stale=await command(left,'export');
  await sync(right,left);
  assert.equal((await command(left,'status')).next.length,0);
  assert.equal((await sync(right,left)).imported,0);
  assert.equal((await command(right,'import',stale)).next.length,0);
  await assert.rejects(command({...right},'start',{...key,...owner}),/acknowledgement/);
  const response=await command(left,'export');
  assert.deepEqual(response.events.map(e=>e.action),['propose','acknowledge']);
  const invalid=structuredClone(response);
  invalid.events.at(-1).seen=0;
  invalid.events.at(-1).peerHead='0'.repeat(64);
  await assert.rejects(command(right,'import',invalid),/observed|acknowledgement/);
  assert.equal((await sync(left,right)).imported,1);
  assert.equal((await sync(left,right)).imported,0);
  assert.equal((await command(right,'import',stale)).next[0].awaitingAcknowledgement,false);
  assert.equal((await command(right,'status')).next[0].canStart,true);
  await assert.rejects(command(left,'start',{...key,...owner}),/owner device/);
  for(const bad of [{branch:'other'},{agent:'other'},{authorId:'other'},{baseSha:sha}])
    await assert.rejects(command(right,'start',{...key,...owner,...bad}),/confirmed/);
  const current=await command(right,'start',{...key,...owner});
  assert.equal(current.state,'working');
  assert.equal((await command({...right},'start',{...key,...owner})).duplicate,true);
  await assert.rejects(command(right,'start',{...key,...owner,sessionId:'other'}),/session/);
  assert.equal((await command(right,'status',{agent,authorId,sessionId:'other'})).next.length,0);
  assert.equal((await command(right,'status',{agent,authorId,sessionId})).next[0].sessionOwned,true);
  assert.ok(!JSON.stringify(await command(right,'export')).includes(sessionId));
  assert.equal(readDeviceReservations({repoRoot:right.repoRoot,project})[0].intervals[0].end,null);
  await assert.rejects(command({...right,peerId:'someone'},'status'),/another project or device/);
});

test('a proposer reserving its own device may start immediately after receiving the peer vote',{skip},async t=>{
  const {left,right}=setup(t);
  const {reservationId}=await command(left,'propose',{...grant,deviceId:left.deviceId});
  await sync(left,right);
  await command(right,'confirm',{reservationId});
  await assert.rejects(command(left,'start',{...owner,reservationId}),/confirmed/);
  const status=await sync(right,left);
  assert.equal(status.next[0].canStart,true);
  assert.equal(status.next[0].awaitingAcknowledgement,false);
  assert.deepEqual((await command(left,'export')).events.map(e=>e.action),['propose']);
  assert.equal((await command(left,'start',{...owner,reservationId})).state,'working');
});

test('independent grants continue offline, delivery and review require exact evidence and replay once',{skip},async t=>{
  const {left,right,reserve}=setup(t);
  const key=await reserve(),key2=await reserve(other);
  assert.equal((await command(right,'status')).next.length,2);
  await command(right,'start',{...key,...owner});
  const receipt={...key,sessionId,sha,testResult};
  const candidate=await command(right,'deliver',receipt);
  assert.equal(candidate.state,'delivered');
  assert.equal((await command(right,'deliver',receipt)).duplicate,true);
  await assert.rejects(command(right,'deliver',{...receipt,testResult:'failed'}),/conflicting/);
  await assert.rejects(command(left,'review',{...key,...review}),/synchronized/);
  await command(right,'start',{...key2,agent:other.agent,authorId:other.authorId,
    branch:other.branch,baseSha,sessionId:'local2'});
  await command(right,'deliver',{...key2,sha:nextSha,sessionId:'local2',testResult});
  const snapshot=await command(right,'export');
  assert.equal((await sync(right,left)).deliveries.length,2);
  assert.equal((await command(left,'import',snapshot)).imported,0);
  assert.equal((await command(left,'status')).deliveries.length,2);
  for(const bad of [{agent:agent.toUpperCase()},{authorId:authorId.toUpperCase()},{agent:authorId,authorId:agent}])
    await assert.rejects(command(left,'review',{...key,...review,...bad}),/independent/);
  await assert.rejects(command(left,'review',{...key,...review,sha:nextSha}),/synchronized/);
  await assert.rejects(command(right,'review',{...key,...review}),/synchronized/);
  assert.equal((await command(left,'review',{...key,...review})).state,'accepted');
  assert.equal((await command(left,'review',{...key,...review})).duplicate,true);
  await assert.rejects(command(left,'review',{...key,...review,verdict:'changes_requested'}),/conflicting/);
  const synced=await sync(left,right);
  assert.equal(synced.reviews.length,1);
  assert.equal(synced.reservations[0].state,'accepted');
  assert.ok(synced.reservations.every(r => r.intervals.length===1 && !!r.intervals[0].end));
});

test('optional evidence binds to one delivery with no private text or stale evidence after correction',{skip},async t=>{
  const {left,right,reserve}=setup(t);
  const key=await reserve();
  await command(right,'start',{...key,...owner});
  const privateText=['private command','private untested scope','private summary'];
  const evidenceHash=createHash('sha256').update(JSON.stringify([sha,testResult,...privateText])).digest('hex');
  const receipt={...key,sessionId,sha,testResult};
  for(const bad of [null,undefined,sha,'g'.repeat(64),evidenceHash.toUpperCase()])
    await assert.rejects(command(right,'deliver',{...receipt,evidenceHash:bad}),/invalid evidence/);
  await assert.rejects(command(right,'deliver',{...receipt,evidenceHash,summary:privateText[2]}),/fields/);
  assert.equal((await command(right,'deliver',{...receipt,evidenceHash})).evidenceHash,evidenceHash);
  assert.equal((await command(right,'deliver',{...receipt,evidenceHash})).duplicate,true);
  await assert.rejects(command(right,'deliver',receipt),/conflicting/);
  await assert.rejects(command(right,'deliver',{...receipt,evidenceHash:'d'.repeat(64)}),/conflicting/);
  const stream=await command(right,'export');
  for(const text of privateText)assert.ok(!JSON.stringify(stream).includes(text));
  const invalid=structuredClone(stream);
  invalid.events.at(-1).data.evidenceHash='bad';
  await assert.rejects(command(left,'import',invalid),/invalid evidence/);
  const first=await sync(right,left);
  assert.equal(first.deliveries[0].evidenceHash,evidenceHash);
  assert.equal(first.reservations[0].evidenceHash,evidenceHash);
  assert.equal((await sync(right,left)).imported,0);
  await command(left,'review',{...key,...review,verdict:'changes_requested'});
  await sync(left,right);
  await command(right,'start',{...key,...owner});
  await command(right,'deliver',{...receipt,sha:nextSha});
  const second=await sync(right,left);
  assert.equal(second.deliveries[0].evidenceHash,evidenceHash);
  assert.ok(!Object.hasOwn(second.deliveries[1],'evidenceHash'));
  assert.ok(!Object.hasOwn(second.reservations[0],'evidenceHash'));
});

test('a failed delivery needs changes requested, explicit restart and a fresh SHA',{skip},async t=>{
  const {left,right,reserve}=setup(t);
  const key=await reserve();
  await command(right,'start',{...key,...owner});
  await command(right,'deliver',{...key,sha,testResult:'failed',sessionId});
  await sync(right,left);
  await assert.rejects(command(left,'review',{...key,...review}),/passing tests/);
  await command(left,'review',{...key,...review,verdict:'changes_requested'});
  await sync(left,right);
  assert.equal((await command(right,'status',{agent,authorId,sessionId})).next[0].state,'changes_requested');
  await command(right,'start',{...key,...owner});
  await assert.rejects(command(right,'deliver',{...key,sha,testResult,sessionId}),/conflicting/);
  await command(right,'deliver',{...key,sha:nextSha,testResult,sessionId});
  await sync(right,left);
  await command(left,'review',{...key,...review,sha:nextSha});
  const report=await sync(left,right);
  assert.equal(report.reservations[0].state,'accepted');
  assert.equal(report.reservations[0].intervals.length,2);
  assert.equal(report.deliveries.length,2);
  assert.equal(report.reviews.length,2);
});

test('simultaneous proposals resolve to a single grant even for overlapping globs and aliases',{skip},async t=>{
  const {left,right}=setup(t);
  const p=await command(left,'propose',grant);
  const q=await command(right,'propose',{...other,paths:['SRC/Tensor/lib/file.go'],deviceId:'pc'});
  const bid1=await command(left,'export'),bid2=await command(right,'export');
  await command(left,'import',bid2);
  await command(right,'import',bid1);
  const [winner,loser]=[p,q].sort((a,b)=>a.reservationId < b.reservationId ? -1:1);
  const initiator=winner.proposedBy===left.deviceId?left:right;
  const peer=initiator===left?right:left;
  await assert.rejects(command(peer,'confirm',{reservationId:winner.reservationId}),/conflicting/);
  await sync(initiator,peer);
  assert.equal((await command(peer,'status')).pending[0].canConfirm,true);
  await command(peer,'confirm',{reservationId:winner.reservationId});
  await sync(peer,initiator);
  for(const ctx of [left,right]) {
    const {reservations}=await command(ctx,'status');
    assert.equal(reservations.filter(r=>r.state==='confirmed').length,1);
    assert.equal(reservations.find(r=>r.reservationId===loser.reservationId).state,'withdrawn');
  }
  await assert.rejects(command(initiator,'confirm',{reservationId:loser.reservationId}),/peer vote/);
  assert.equal((await command(left,'import',bid2)).imported,0);
  assert.equal((await command(right,'import',bid1)).imported,0);
});

test('concurrent successors must both preserve the released checkpoint and require inspection',{skip},async t=>{
  const {left,right,reserve}=setup(t);
  const key=await reserve();
  await command(right,'start',{...key,...owner});
  await command(right,'release',{...key,sessionId,checkpointSha:sha,yielded:true});
  await sync(right,left);
  const request={...grant,baseSha:sha,revision:2};
  const a=await command(left,'propose',request);
  const b=await command(right,'propose',{...request,assignmentId:'different'});
  await sync(left,right);
  await sync(right,left);
  await sync(left,right);
  for(const ctx of [left,right]){
    const {reservations,pending}=await command(ctx,'status');
    assert.equal(pending.length,1);
    for(const r of reservations.slice(1))assert.equal(r.predecessorSha,sha);
  }
  const winner=[a.reservationId,b.reservationId].sort()[0];
  const peer=winner===a.reservationId?right:left;
  await command(peer,'confirm',{reservationId:winner});
  await sync(right,left);
  await sync(left,right);
  const start={...owner,reservationId:winner,baseSha:sha};
  await assert.rejects(command(right,'start',start),/missing/);
  assert.equal((await command(right,'start',{...start,inspectedSha:sha})).state,'working');
});

test('committed reservations cannot be withdrawn, reclaimed by elapsed time, or silently transferred',{skip},async t=>{
  const {left,right,reserve}=setup(t);
  const key=await reserve();
  await command(right,'start',{...key,...owner});
  await command(right,'checkpoint',{...key,sessionId,checkpointSha:sha});
  const successor={...grant,assignmentId:'reassigned',revision:2,deviceId:'pc',
    branch:'feature/recover',agent:'workbuddy',authorId:'new-owner',baseSha:sha};
  await assert.rejects(command(left,'propose',successor),/already/);
  await assert.rejects(command(right,'withdraw',key),/peer vote/);
  await assert.rejects(command(right,'release',{...key,sessionId,checkpointSha:sha,yielded:false}),/explicit/);
  await command(right,'release',{...key,sessionId,checkpointSha:sha,yielded:true});
  await assert.rejects(command(left,'propose',successor),/already/);
  await sync(right,left);
  for(const bad of [{baseSha:nextSha},{revision:1}])
    await assert.rejects(command(left,'propose',{...successor,...bad}),/checkpoint/);
  const second=await reserve(successor);
  const takeover={...second,sessionId:'new-session',agent:successor.agent,authorId:successor.authorId,branch:successor.branch,baseSha:sha};
  await assert.rejects(command(left,'start',{...takeover,inspectedSha:baseSha}),/verified/);
  await command(left,'start',{...takeover,inspectedSha:sha});
  const late={...key,sessionId,sha:nextSha,testResult};
  assert.equal((await command(right,'deliver',late)).quarantined,true);
  await sync(right,left);
  const state=await command(left,'status');
  assert.equal(state.quarantined.length,1);
  assert.equal(state.reservations.at(-1).state,'working');
  await command(left,'deliver',{...second,sessionId:'new-session',sha:baseSha,testResult});
  await sync(left,right);
  await assert.rejects(command(right,'review',{...second,...review,sha:baseSha,authorId}),/independent/);
});

test('an incomplete, wrong-peer or divergent import does not mutate the ledger',{skip},async t=>{
  const {left,right}=setup(t);
  const {reservationId}=await command(left,'propose',grant);
  const initial=await command(left,'export');
  await sync(left,right);
  await command(right,'confirm',{reservationId});
  const start=await command(right,'export');
  await assert.rejects(command(left,'import',{...start,deviceId:'stranger'}),/unpaired/);
  const before=await command(left,'status');
  for(const bad of [{seen:0},{seq:4},{peerHead:'0'.repeat(64)},{action:'unknown'}]){
    const forged=structuredClone(start);
    Object.assign(forged.events[0],bad);
    await assert.rejects(command(left,'import',forged));
    assert.deepEqual(await command(left,'status'),before);
  }
  await sync(right,left);
  const fork=structuredClone(initial);
  fork.events[0].data.agent='other';
  await assert.rejects(command(right,'import',fork),/conflicting/);
  assert.equal((await command(left,'status')).reservations[0].state,'confirmed');
});

test('invalid scopes, paths, controls and grants are rejected without disabling later work',{skip},async t=>{
  const {left}=setup(t);
  for(const bad of [{agent:' wrong'},{revision:0},{baseSha:'invalid'},{prerequisitesConfirmed:false},
    {tests:[]},{branch:'main'},{tests:['C:\\Users\\test']},{paths:[]},{secret:'x'}])
    await assert.rejects(command(left,'propose',{...grant,...bad}));
  for(const path of ['..','root/../tmp','/foo','C:/foo','foo/.git','name:stream','src\\a','PRN','foo./**',
    'src/**/**/file','**','private/.delegator/**','.worktrees/pc/**','.env.private'])
    await assert.rejects(command(left,'propose',{...grant,paths:[path]}));
  await command(left,'propose',grant);
  for(const collision of [{taskId:'t-01'},{branch:'FEATURE/TENSOR'},{branch:'feature'},{branch:'feature/tensor/lib'},
    {assignmentId:'MSG_ABC'},{paths:['src/**']},{paths:['src']},{paths:['src/TENSOR']}])
    await assert.rejects(command(left,'propose',{...other,...collision}));
  await command(left,'propose',other);
  assert.equal((await command(left,'status')).pending.length,2);
});

test('separate local processes cannot race into overlapping reservations',{skip},async t=>{
  const {left}=setup(t);
  function attempt(request){
    return new Promise((resolve,reject)=>{
      const source="import {reservationCommand} from "+JSON.stringify(new URL('../lib/device-reservations.mjs',import.meta.url).href)+
        ";try{await reservationCommand("+JSON.stringify(left)+",'propose',"+JSON.stringify(request)+
        ")}catch(e){process.exitCode=/overlapping/.test(e.message)?2:3}";
      const child=spawn(process.execPath,['--input-type=module','-e',source],{windowsHide:true,stdio:'ignore'});
      child.once('error',reject);
      child.once('exit',resolve);
    });
  }
  const exits=await Promise.all([attempt(grant),attempt({...other,paths:['src/tensor/main.go']})]);
  assert.deepEqual(exits.sort(),[0,2]);
  assert.equal((await command(left,'status')).pending.length,1);
});
