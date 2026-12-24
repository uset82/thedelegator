/**
 * A local vote + the paired peer's vote reserve work offline. Both authenticated
 * endpoints persist their own append-only history before exporting it. Imports
 * MUST come from openEnvelope, never from an unauthenticated command or Issue.
 * The issuer checks Git, gates, identity and ownership before proposing. Nothing
 * in this module executes peer input, integrates Git or changes project gates.
 */
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { globsOverlap } from './lanes.mjs';

const require = createRequire(import.meta.url);
const digest = text => createHash('sha256').update(text).digest('hex');
const id = /^[a-z0-9][a-z0-9_.-]{0,99}$/i;
const ticket = /^[a-z0-9][a-z0-9_.:-]{0,127}$/i;
const sha = /^(?!0{40}$)[0-9a-f]{40}$/;
const identifier = /^[0-9a-f]{64}$/;
const ZERO = '0'.repeat(64);
const active = row => !['released','accepted','withdrawn'].includes(row.state);
// An owner who voted second must see that the issuer durably received its vote.
// If issuer and owner coincide, importing the other vote already proves this.
const awaitingAck = row => row.state==='confirmed' && row.proposedBy!==row.deviceId && !row.acknowledgedAt;
const same = (a,b) => a.toLowerCase() === b.toLowerCase();
const object = x => !!x && typeof x === 'object' && !Array.isArray(x);
const valid = (re,x) => typeof x === 'string' && re.test(x);
function need(ok, error) {
  if (!ok) throw new Error('Device reservation: ' + error);
}

// Every event has a closed schema. Canonical object order survives serialization
// by the authenticated transport and allows a stable peer-prefix commitment.
function canonical(value) {
  return JSON.stringify(value, (_, v) => object(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k,v[k]])) : v);
}
function fields(obj, names) {
  const expected = names.split(' ');
  need(object(obj) && Object.keys(obj).length === expected.length &&
    expected.every(k => Object.hasOwn(obj,k)), 'unexpected or missing fields');
}
function identity(ctx) {
  const {project,deviceId,peerId} = ctx;
  need(valid(id,project) && valid(id,deviceId) && valid(id,peerId) &&
    !same(deviceId,peerId), 'invalid project or paired device IDs');
  return {project,deviceId,peerId};
}
function pathAllowed(path) {
  if (typeof path !== 'string' || path.length > 240) return false;
  const parts = path.split('/');
  // Exact relative files or terminal /**. Reject Windows aliases, backslashes,
  // ADS, short names, device names and private metadata on every platform.
  if (parts.at(-1) === '**') parts.pop();
  return parts.length > 0 && parts.every(p => /^[a-z0-9_.@+-]+$/i.test(p) &&
    !p.endsWith('.') && !/^(?:\.git|\.delegator|\.worktrees|\.workbuddy-ai|\.env(?:\..*)?|(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?)$/i.test(p));
}
function validateOffer(d, pair) {
  fields(d,'taskId assignmentId revision deviceId agent authorId branch baseSha paths tests prerequisitesConfirmed');
  need(valid(ticket,d.taskId) && valid(ticket,d.assignmentId) &&
    Number.isSafeInteger(d.revision) && d.revision > 0, 'invalid task or assignment revision');
  need(pair.includes(d.deviceId) && valid(id,d.agent) && valid(id,d.authorId), 'invalid owner identity');
  need(valid(sha,d.baseSha) && valid(/^[a-z0-9][a-z0-9_.\/-]{0,159}$/i,d.branch) &&
    !/^(?:main|master|HEAD|refs\/.*)$/i.test(d.branch) && !d.branch.includes('..') &&
    d.branch.split('/').every(x => x && !x.startsWith('.') && !/(\.lock|\.)$/i.test(x)), 'invalid branch or base SHA');
  need(Array.isArray(d.paths) && d.paths.length > 0 && d.paths.length <= 64 &&
    d.paths.every(pathAllowed), 'invalid or unsafe write paths');
  need(d.prerequisitesConfirmed === true && Array.isArray(d.tests) &&
    d.tests.length > 0 && d.tests.length <= 32 && d.tests.every(test =>
      typeof test === 'string' && test.trim() && test.length <= 512 &&
      !/[\x00-\x1f]|[a-z]:[\\/]|(?:\/home\/|\/Users\/)|(?:gh[pousr]_|github_pat_|sk-)[a-z0-9_]{12,}/i.test(test)),
  'confirmed prerequisites and sanitized test descriptions required');
}
// A file or branch cannot coexist with its own child on a Git filesystem.
function nested(a,b) {
  a=a.toLowerCase();
  b=b.toLowerCase();
  return a===b || a.startsWith(b+'/') || b.startsWith(a+'/');
}
function overlaps(a,b) {
  return same(a.taskId,b.taskId) || same(a.assignmentId,b.assignmentId) ||
    nested(a.branch,b.branch) || a.paths.some(x => b.paths.some(y =>
      nested(x,y) || globsOverlap(x.toLowerCase(),y.toLowerCase())));
}
function actorIsAuthor(row,agent,authorId) {
  return [agent,authorId].some(value=>same(row.agent,value) || same(row.authorId,value));
}
function intersects(rows, row) {
  return [...rows.values()].filter(r => r !== row && active(r) && overlaps(r,row));
}

function validateLog(stream) {
  need(Array.isArray(stream) && stream.length <= 8192 &&
    Buffer.byteLength(JSON.stringify(stream)) <= 2 * 1024 * 1024, 'invalid event stream size');
}

// The pair of integer positions is a vector clock. The rank of every operation
// is greater than both of its predecessors, including in a reordered envelope.
// A receiver with a missing or forked prefix must resynchronize before acting.
function replay(s) {
  const pair = [s.deviceId,s.peerId];
  const rows = new Map(), at = new Map(), deliveries = [], reviews = [], quarantined = [];
  const hashes = [[ZERO],[ZERO]], entries = [];
  for (const side of [0,1]) {
    const stream=s.logs[side];
    validateLog(stream);
    for (const [i,e] of stream.entries()) {
      fields(e,'seq seen peerHead at action data');
      need(e.seq === i+1 && Number.isSafeInteger(e.seen) && e.seen >= (stream[i-1]?.seen ?? 0) &&
        e.seen <= s.logs[1-side].length && valid(identifier,e.peerHead) &&
        (s.logs[1-side][e.seen-1]?.seen ?? 0) <= i, 'missing or invalid peer history');
      need(valid(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/,e.at) &&
        Number.isFinite(Date.parse(e.at)) && object(e.data),'invalid event');
      const actor=pair[side];
      const hash=digest(canonical([s.project,actor,hashes[side][i],e]));
      hashes[side].push(hash);
      entries.push({e,side,actor,hash,rank:e.seq+e.seen});
    }
  }
  entries.sort((a,b)=>a.rank-b.rank || (a.actor < b.actor ? -1 : 1));
  for (const {e,side,actor,hash} of entries) {
    need(e.peerHead===hashes[1-side][e.seen], 'peer history mismatch');
    const visible = r => at.get(r).side===side || at.get(r).seq <= e.seen;
    const mark = r => at.set(r,{side,seq:e.seq});
    const d=e.data;
    if (e.action==='propose') {
      validateOffer(d,pair);
      // Concurrent successor proposals share a released predecessor. Neither
      // pending proposal can hide the required checkpoint from the other.
      const history=[...rows.values()].filter(r=>same(r.taskId,d.taskId) && r.state!=='withdrawn');
      need(history.every(r=>visible(r) || r.state==='pending'), 'unobserved task transition');
      const previous=history.filter(visible).at(-1);
      if (previous && previous.state==='released') {
        need(d.revision===previous.revision+1 &&
          d.baseSha===previous.checkpointSha, 'successor requires released checkpoint and next revision');
      } else {
        need(!previous, 'task already reserved or accepted');
      }
      const collisions=intersects(rows,d);
      need(collisions.every(r=>!visible(r) && r.state==='pending'), 'overlapping task, assignment, branch or paths');
      const row={...d,reservationId:hash,proposedBy:actor,proposedAt:e.at,state:'pending',intervals:[]};
      if (previous?.state==='released') row.predecessorSha=previous.checkpointSha;
      rows.set(hash,row);
      mark(row);
      continue;
    }
    const row=rows.get(d.reservationId);
    need(row && visible(row), 'unknown or unobserved reservation');
    if (e.action==='confirm' || e.action==='withdraw') {
      fields(d,'reservationId');
      need(row.state==='pending' && actor!==row.proposedBy, 'peer vote required on a pending proposal');
      if (e.action==='confirm') {
        need(!intersects(rows,row).length, 'conflicting votes still pending');
        row.state='confirmed';
        row.confirmedAt=e.at;
      } else row.state='withdrawn';
      mark(row);
      continue;
    }
    if (e.action==='acknowledge') {
      fields(d,'reservationId');
      need(actor===row.proposedBy && awaitingAck(row), 'acknowledgement requires the issuer and a visible peer confirmation');
      row.acknowledgedAt=e.at;
      mark(row);
      continue;
    }
    if (e.action==='review') {
      fields(d,'reservationId sha authorId agent verdict');
      need(row.state==='delivered' && d.sha===row.sha && actor!==row.deviceId &&
        valid(id,d.agent) && valid(id,d.authorId), 'review needs a synchronized current delivery on the other device');
      need(![...rows.values()].some(r => same(r.taskId,row.taskId) &&
        r.state!=='withdrawn' && actorIsAuthor(r,d.agent,d.authorId)), 'independent review required');
      need(d.verdict==='changes_requested' || (d.verdict==='accepted' && row.testResult==='passed'),
        'acceptance requires passing tests');
      reviews.push({...d,deviceId:actor,at:e.at});
      row.state=d.verdict;
      mark(row);
      continue;
    }
    need(actor===row.deviceId,'wrong owner device');
    if (e.action==='start') {
      fields(d, row.predecessorSha ? 'reservationId agent authorId baseSha branch inspectedSha' :
        'reservationId agent authorId baseSha branch');
      need(!awaitingAck(row),'confirmed reservation requires issuer acknowledgement before start');
      need(['confirmed','changes_requested'].includes(row.state) && row.agent===d.agent &&
        row.authorId===d.authorId && row.branch===d.branch && row.baseSha===d.baseSha &&
        row.predecessorSha===d.inspectedSha,'start requires confirmed owner, branch and verified base');
      row.state='working';
      row.startedAt??=e.at;
      row.intervals.push({start:e.at,end:null});
    } else if (e.action==='deliver') {
      // The sender hashes JSON.stringify([sha,testResult,testCommand,untested,
      // summary]) with SHA-256. Keep only that commitment on the shared ledger.
      const hasEvidence=Object.hasOwn(d,'evidenceHash');
      fields(d,hasEvidence?'reservationId sha testResult evidenceHash':'reservationId sha testResult');
      need(!hasEvidence || valid(identifier,d.evidenceHash),'invalid evidence hash');
      need(valid(sha,d.sha) && ['passed','failed','not_run'].includes(d.testResult), 'invalid delivery evidence');
      if (row.state==='released') {
        quarantined.push({...d,deviceId:actor,at:e.at,reason:'released_revision'});
        continue;
      }
      need(row.state==='working' && !deliveries.some(x=>x.reservationId===row.reservationId && x.sha===d.sha),
        'a new delivery needs a working reservation and a fresh SHA');
      row.intervals.at(-1).end=e.at;
      row.state='delivered';
      row.deliveredAt=e.at;
      row.sha=d.sha;
      row.testResult=d.testResult;
      if(hasEvidence)row.evidenceHash=d.evidenceHash;
      else delete row.evidenceHash;
      deliveries.push({...d,deviceId:actor,at:e.at});
    } else if (e.action==='checkpoint' || e.action==='release') {
      const release=e.action==='release';
      fields(d,release?'reservationId checkpointSha yielded':'reservationId checkpointSha');
      need(valid(sha,d.checkpointSha) && (row.state==='working' ||
        (release && row.state==='changes_requested')),'checkpoint requires active work');
      row.checkpointSha=d.checkpointSha;
      if (release) {
        need(d.yielded===true,'explicit release required');
        if (row.state==='working') row.intervals.at(-1).end=e.at;
        row.state='released';
        row.releasedAt=e.at;
      }
    } else throw Error('Unknown reservation event');
    mark(row);
  }
  return {rows,deliveries,reviews,quarantined,peerHead:hashes[1].at(-1)};
}

function sessionKey(value) {
  need(valid(ticket,value),'private session ID required');
  return digest(value);
}
function status(s,ledger,options={}) {
  const reservations=[...ledger.rows.values()].map(r=>{
    const local = r.deviceId===s.deviceId;
    const sessionOwned = !!(local && options.sessionId && s.sessions[r.reservationId]===sessionKey(options.sessionId));
    const blocked = r.state==='pending' && intersects(ledger.rows,r).length>0;
    const canConfirm = r.state==='pending' && !blocked && r.proposedBy!==s.deviceId;
    const awaitingAcknowledgement = awaitingAck(r);
    const canStart = local && r.state==='confirmed' && !awaitingAcknowledgement;
    return {...r,state:blocked?'conflict':r.state,canStart,canConfirm,sessionOwned,awaitingAcknowledgement};
  });
  const pending=reservations.filter(r=>['pending','conflict'].includes(r.state));
  const next=reservations.filter(r=>(!options.agent || r.agent===options.agent) &&
    (!options.authorId || r.authorId===options.authorId) &&
    (r.canStart || (r.sessionOwned && ['working','changes_requested'].includes(r.state))))
    .sort((a,b)=>Number(b.sessionOwned)-Number(a.sessionOwned));
  const {deliveries,reviews,quarantined}=ledger;
  return {reservations,pending,next,deliveries,reviews,quarantined};
}

function append(s,ledger,action,data) {
  const [own,peer]=s.logs;
  own.push({seq:own.length+1,seen:peer.length,peerHead:ledger.peerHead,
    at:new Date().toISOString(),action,data});
  return replay(s);
}
function receive(s,payload) {
  fields(payload,'project deviceId peerId events');
  need(payload.project===s.project && payload.deviceId===s.peerId && payload.peerId===s.deviceId,
    'unpaired project or peer');
  const incoming=payload.events;
  validateLog(incoming);
  const stored=s.logs[1];
  const prefix=Math.min(stored.length,incoming.length);
  for(let i=0;i<prefix;i++)need(equal(stored[i],incoming[i]),'conflicting event replay');
  const imported=Math.max(0,incoming.length-stored.length);
  if (imported) s.logs[1]=incoming;
  let result=replay(s);
  // Commit each acknowledgement in the transaction that saves the incoming
  // vote. Exporting the committed history again safely retries a lost reply.
  for(const row of result.rows.values()) {
    if(row.proposedBy===s.deviceId && awaitingAck(row))
      result=append(s,result,'acknowledge',{reservationId:row.reservationId});
  }
  // Simultaneous offers cannot both be confirmed. Only the other voter
  // can reject an offer. The smaller proposal hash wins each collision.
  // The losing voter must receive the rejection before confirming a winner.
  for(const row of result.rows.values()) {
    if (row.state!=='pending' || row.proposedBy!==s.peerId)continue;
    if(intersects(result.rows,row).some(r=>r.proposedBy===s.deviceId &&
        r.state==='pending' && r.reservationId < row.reservationId))
      result=append(s,result,'withdraw',{reservationId:row.reservationId});
  }
  return {imported,...status(s,result)};
}
function invoke(s,action,input) {
  if(action==='import') return receive(s,input);
  const ledger=replay(s);
  if(action==='export')return {...identity(s),events:s.logs[0]};
  if(action==='status')return status(s,ledger,input);
  const {sessionId,...d}=input;
  const row=ledger.rows.get(d.reservationId);
  if (action==='propose') {
    validateOffer(d,[s.deviceId,s.peerId]);
    const existing=s.logs[0].find(e=>e.action==='propose' && equal(e.data,d));
    if (existing) {
      const previous=[...ledger.rows.values()].find(r=>r.proposedBy===s.deviceId &&
        r.state!=='withdrawn' && Object.keys(d).every(k=>equal(r[k],d[k])));
      if(previous) return {...previous,duplicate:true};
    }
  } else {
    need(valid(identifier,d.reservationId) && row,'unknown reservation');
    const result={...row,duplicate:true};
    if(action==='confirm' && row.confirmedAt && row.proposedBy!==s.deviceId)return result;
    if(action==='withdraw' && row.state==='withdrawn' && row.proposedBy!==s.deviceId)return result;
    if(['start','checkpoint','release','deliver'].includes(action)) {
      need(row.deviceId===s.deviceId,'wrong owner device');
      const key=sessionKey(sessionId);
      const current=s.sessions[d.reservationId];
      if(action==='start' && !current) s.sessions[d.reservationId]=key;
      else need(current===key,'session mismatch or missing start');
      if(action==='start' && row.state==='working') {
        const prior=s.logs[0].find(e=>e.action==='start' && e.data.reservationId===d.reservationId);
        need(equal(prior?.data,d),'session start details changed');
        return result;
      }
      if(action==='release' && row.state==='released' && d.checkpointSha===row.checkpointSha && d.yielded===true)return result;
      if(action==='checkpoint' && row.state==='working' && d.checkpointSha===row.checkpointSha)return result;
    }
    if(action==='deliver' || action==='review') {
      const past=s.logs[0].find(e=>e.action===action && e.data.reservationId===row.reservationId && e.data.sha===d.sha);
      if(past) {
        need(equal(past.data,d),'conflicting receipt');
        return {...result,quarantined:ledger.quarantined.some(q=>q.reservationId===d.reservationId && q.sha===d.sha)};
      }
    }
  }
  const updated=append(s,ledger,action,d);
  if(action==='propose')return [...updated.rows.values()].at(-1);
  const record=updated.rows.get(d.reservationId);
  if(action==='deliver' && record.state==='released')return {...record,quarantined:true};
  return record;
}

const info=p=>lstatSync(p,{throwIfNoEntry:false});
function location(root,write) {
  need(typeof root==='string' && isAbsolute(root) && !/^[\\/]{2}/.test(root) &&
    info(root)?.isDirectory(),'local repository required');
  const bus=join(root,'.delegator'),dir=join(bus,'devices');
  for(const p of [bus,dir]){
    if(!info(p) && write)mkdirSync(p,{recursive:true,mode:0o700});
    need(!info(p) || info(p).isDirectory(),'unsafe state directory');
  }
  const file=join(dir,'reservations.sqlite');
  for(const suffix of ['','-journal','-wal','-shm']) {
    const f=info(file+suffix);
    need(!f || (f.isFile() && f.nlink===1),'unsafe state database');
  }
  return file;
}

// One durable local transaction serializes IDEs across processes. The database
// itself is machine private. Session secrets and hashes are never transferred.
function transaction(ctx,write,fn) {
  const file=location(ctx.repoRoot,write);
  if(!write && !info(file))return fn(null);
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(file,{readOnly:!write});
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000;');
    db.exec(write?'PRAGMA synchronous=FULL; BEGIN IMMEDIATE;':'BEGIN');
    if(write)db.exec('CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY, json TEXT NOT NULL)');
    const stored=db.prepare('SELECT json FROM ledger WHERE id=1').get();
    const s=stored?JSON.parse(stored.json):write?{...identity(ctx),logs:[[],[]],sessions:{}}:null;
    if(s)need(s.project===ctx.project && (ctx.deviceId===undefined || equal(identity(s),identity(ctx))),
      'ledger belongs to another project or device pair');
    const result=fn(s);
    if(write)db.prepare('INSERT OR REPLACE INTO ledger (id,json) VALUES (1,?)').run(JSON.stringify(s));
    db.exec('COMMIT');
    return result;
  } finally {db.close()}
}

export function readDeviceReservations(ctx) {
  return transaction(ctx,false,s=>s?[...replay(s).rows.values()]:[]);
}

export async function reservationCommand(ctx,action,data={}) {
  const pair=identity(ctx);
  need(['export','import','status','propose','confirm','withdraw','start','deliver',
    'review','checkpoint','release'].includes(action),'unknown command');
  need(object(data),'expected command data');
  const write=!['status','export'].includes(action);
  return transaction(ctx,write,s=>invoke(s??{...pair,logs:[[],[]],sessions:{}},action,data));
}
