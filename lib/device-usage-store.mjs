/** Two-party numeric ledger. Only the device CLI writes it, after the private
 * transport has authenticated the sender. The dashboard opens it read-only.
 * SQLite is optional for a single-device installation. */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { METRICS } from "./usage.mjs";

const require = createRequire(import.meta.url);
const stat = path => lstatSync(path, {throwIfNoEntry:false});
const deviceName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const hash = (...args) => createHash("sha256").update(JSON.stringify(args)).digest("hex");

function paths(ctx, write) {
  const root = ctx.storageDir ? dirname(ctx.storageDir) : join(ctx.repoRoot, ".delegator");
  const dir = join(root, "devices");
  for (const path of [root,dir]) {
    if (write && !stat(path)) mkdirSync(path,{recursive:true,mode:0o700});
    if (stat(path) && !stat(path).isDirectory()) throw Error("Unsafe device state directory");
  }
  const db = join(dir,"usage.sqlite");
  for (const suffix of ["","-journal","-shm","-wal"]) {
    const f = stat(db+suffix);
    if (f && (!f.isFile() || f.nlink!==1)) throw Error("Unsafe device usage database");
  }
  const identity = join(dir,"identity");
  if (stat(identity) && !stat(identity).isDirectory()) throw Error("Unsafe device identity directory");
  return {db,identity};
}

function identities(ctx,identity) {
  let {deviceId,peerId}=ctx;
  const project=ctx.manifest.project;
  if (stat(join(identity,"peer.json"))) {
    // Deferred because single-machine installs do not require the peer service.
    const {deviceCard,peerCard}=require("./device-transport.mjs");
    const local=deviceCard({dir:identity}), remote=peerCard({dir:identity});
    if (local.project!==project || remote.project!==project ||
        (deviceId && deviceId!==local.deviceId) || (peerId && peerId!==remote.deviceId))
      throw Error("Device usage pairing mismatch");
    deviceId=local.deviceId;
    peerId=remote.deviceId;
  }
  if (!deviceId && !peerId) return null;
  if (![project,deviceId,peerId].every(x=>typeof x==="string" && deviceName.test(x)) || deviceId===peerId)
    throw Error("Invalid device usage identities");
  return {project,deviceId,peerId};
}

export function usageState(ctx, write, action) {
  const {db,identity}=paths(ctx,write);
  const pair=identities(ctx,identity);
  if (write && !pair) throw Error("Authenticated peer required");
  if (!write && !stat(db)) return action(null,pair);
  const {DatabaseSync}=require("node:sqlite");
  const sql=new DatabaseSync(db,{readOnly:!write});
  try {
    sql.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000;");
    sql.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
    if (write) sql.exec("CREATE TABLE IF NOT EXISTS usage_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    // A failed first transaction leaves an empty SQLite file. A reader can
    // also see this while the first writer is still initializing the schema.
    if (!write && !sql.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='usage_state'").get())
      return action(null,pair);
    const get=sql.prepare("SELECT value FROM usage_state WHERE key=?");
    const put=write && sql.prepare("INSERT OR REPLACE INTO usage_state (key,value) VALUES (?,?)");
    const state={
      get(key,otherwise=null) {
        const r=get.get(key);
        return r ? JSON.parse(r.value) : otherwise;
      },
      set(key,value) { put.run(key,JSON.stringify(value)); }
    };
    const stored=state.get("pair");
    if (stored && (stored.project!==ctx.manifest.project ||
      (pair && (pair.deviceId!==stored.deviceId || pair.peerId!==stored.peerId))))
      throw Error("Device usage ledger belongs to another project or pairing");
    if (!stored && write) state.set("pair",pair);
    const result=action(state,pair??stored);
    sql.exec("COMMIT");
    return result;
  } finally { sql.close(); }
}

export function peerSummary(ctx) {
  return usageState(ctx,false,(state,pair)=>{
    if (!pair) return null;
    const remote=state?.get("received");
    const lastSync=remote?.lastSync??null;
    const stale=!lastSync || Date.now()-Math.min(Date.parse(lastSync),Date.parse(remote.generatedAt))>15*60_000;
    return {...pair, events:Object.values(remote?.events??{}),lastSync,stale,
      pending:!remote || remote.hasMore, generatedAt:remote?.generatedAt??null};
  });
}

export function readIntervals(ctx,pair) {
  if (!pair || !stat(join(ctx.repoRoot,".delegator","devices","identity","peer.json"))) return [];
  const {readDeviceReservations}=require("./device-reservations.mjs");
  const assignments=readDeviceReservations({repoRoot:ctx.repoRoot,project:pair.project});
  return assignments.filter(a=>a.deviceId===pair.deviceId && Array.isArray(a.intervals));
}

// Native stream IDs already identify sessions on disk. A copied native log
// must never count twice. Other sources often use machine-local counters.
export function eventKey(project,deviceId,s) {
  // The reader hashes the request and retry identity. The same attempt can
  // later gain provider totals, or be mirrored on the second device.
  if (s.agent==="zcode" && s.sampleId &&
      (s.source==="zcode" || s.source==="zcode-estimate" || /^[a-f0-9]{64}$/.test(s.sampleId)))
    return hash(project,s.agent,s.sampleId);
  return hash(project,s.agent,s.source,s.source?.startsWith("native-") ? null : deviceId,s.streamId??null,
    s.sampleId || [s.ts,s.turnId??null,s.kind,metrics(s)]);
}
export function metrics(value) {
  return Object.fromEntries(METRICS.filter(k=>Number.isSafeInteger(value[k]) && value[k]>=0).map(k=>[k,value[k]]));
}
