import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync,
  realpathSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, parse, resolve } from "node:path";
import {
  deviceCard, peerCard, sealEnvelope, openEnvelope, receiveOnce, exchangeOnce, MAX_ENVELOPE,
} from "./device-transport.mjs";
import { reservationCommand } from "./device-reservations.mjs";
import {
  exportDeviceUsage, validateDeviceUsage, importDeviceUsage, deviceUsageCursor, ackDeviceUsage, validateDeviceAck,
} from "./device-usage.mjs";

const format = "thedelegator.device-sync.v1";
const keys = ["format", "project", "deviceId", "peerId", "reservations", "usage", "usageAck"];
const remote = (ctx, obj) => obj?.project === ctx.project &&
  obj.deviceId === ctx.peerId && obj.peerId === ctx.deviceId;

const samePath = (a, b) => (process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));

function checkPair(ctx) {
  const local = deviceCard(ctx);
  if (ctx.project !== ctx.manifest?.project || local.project !== ctx.project ||
      local.deviceId !== ctx.deviceId || peerCard(ctx).deviceId !== ctx.peerId ||
      !samePath(ctx.dir, join(ctx.repoRoot, ".delegator", "devices", "identity")))
    throw Error("Device sync requires the paired project and both pinned device IDs");
  if (ctx.authority !== undefined && ![ctx.deviceId, ctx.peerId].includes(ctx.authority))
    throw Error("Device sync authority must be a paired device ID");
}

// Paths originate only from the local operator. Resolve junctions in the parent
// and keep control state out of the exchange, including Windows alternate streams.
function exchangePath(path) {
  if (typeof path !== "string" || !path || path.includes("\0") || /^[\\/]{2}/.test(path))
    throw Error("Expected a local device exchange file");
  const file = resolve(path);
  const target = join(realpathSync(dirname(file)), basename(file));
  for (const name of [file, target]) {
    if (/^[\\/]{2}/.test(name) || /(?:^|[\\/])\.(?:delegator|git)(?:[\\/]|$)/i.test(name) ||
        (process.platform === "win32" && name.slice(parse(name).root.length).includes(":")))
      throw Error("Use a local exchange file outside private state");
  }
  return target;
}

function readEnvelope(file) {
  const path = exchangePath(file);
  const before = lstatSync(path);
  if (!before.isFile() || before.nlink !== 1 || !before.size || before.size > MAX_ENVELOPE)
    throw Error("Invalid device envelope file or size");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev ||
        stat.ino !== before.ino || stat.size !== before.size) throw Error("Device file changed");
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const n = readSync(fd, data, offset, data.length - offset);
      if (!n) break;
      offset += n;
    }
    if (offset !== stat.size) throw Error("Device file changed");
    try {
      return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(data.subarray(0, offset)));
    } catch { throw Error("Malformed device envelope file"); }
  } finally { closeSync(fd); }
}

function writeEnvelope(path, envelope) {
  const data = Buffer.from(JSON.stringify(envelope));
  if (data.length > MAX_ENVELOPE) throw Error("Device envelope too large");
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

async function outgoing(ctx) {
  const { project, deviceId, peerId } = ctx;
  const reservations = await reservationCommand(ctx, "export");
  return { format, project, deviceId, peerId, reservations,
    ...(ctx.authority === undefined ? {} : { authority: ctx.authority }),
    usage: exportDeviceUsage(ctx), usageAck: deviceUsageCursor(ctx) };
}

// Call only after envelope authentication. Each independent ledger handles
// duplicate deliveries, including a retry in a fresh envelope after a lost reply.
async function incoming(ctx, payload) {
  // Both peers must opt in to the same authority before either ledger changes.
  const configured = ctx.authority !== undefined;
  if (!payload || Object.hasOwn(payload, "authority") !== configured ||
      (configured && payload.authority !== ctx.authority))
    throw Error("Device sync authority mismatch");
  if (!remote(ctx, payload) || payload.format !== format ||
      Object.keys(payload).length !== keys.length + Number(configured) ||
      !keys.every(k => Object.hasOwn(payload, k)) ||
      !remote(ctx, payload.reservations) ||
      (payload.usageAck !== null &&
       (typeof payload.usageAck !== "string" || !/^[0-9a-f]{64}$/.test(payload.usageAck))))
    throw Error("Invalid device sync payload or wrong project/peer");
  const page = { ...ctx, batch: payload.usage };
  validateDeviceUsage(page);
  if (payload.usageAck) validateDeviceAck({ ...ctx, cursor: payload.usageAck });
  const ledger = await reservationCommand(ctx, "import", payload.reservations);
  const ack = payload.usageAck && ackDeviceUsage({ ...ctx, cursor: payload.usageAck });
  const usage = importDeviceUsage(page);
  return { ledger, usage, acknowledged: !!ack?.acknowledged };
}

export async function syncDevice(pair, action, opts = {}) {
  checkPair(pair);
  // "dir" denotes private keys here and a usage log override in local telemetry.
  const { dir, ...ctx } = pair;
  const { deviceId, peerId } = ctx;
  const { host, port, timeoutMs } = opts;
  let sent, received;
  switch (action) {
    case "export": {
      const path = exchangePath(opts.out);
      sent = await outgoing(ctx);
      writeEnvelope(path, sealEnvelope({ dir, payload: sent }));
      break;
    }
    case "import":
      received = await incoming(ctx, openEnvelope({ dir, envelope: readEnvelope(opts.file) }));
      break;
    case "sync": {
      sent = await outgoing(ctx);
      const reply = await exchangeOnce({ dir, host, port, timeoutMs, payload: sent });
      received = await incoming(ctx, reply);
      break;
    }
    case "listen": {
      const receiver = await receiveOnce({ dir, host, port, timeoutMs, onPayload: async payload => {
        received = await incoming(ctx, payload);
        sent = await outgoing(ctx);
        return sent;
      } });
      try {
        await opts.onListening?.(receiver.port);
        await receiver.done;
      } finally { receiver.close(); }
      break;
    }
    default: throw Error("Unknown device sync action");
  }
  const status = received?.ledger ?? await reservationCommand(ctx, "status");
  return {
    action, deviceId, peerId, sentEvents: sent?.reservations.events.length ?? 0,
    sentSamples: sent?.usage.events.length ?? 0, importedEvents: received?.ledger.imported ?? 0,
    recordedSamples: received?.usage.recorded ?? 0, duplicateSamples: received?.usage.duplicates ?? 0,
    reservations: status.reservations.length, pending: status.pending.length,
    quarantined: status.quarantined.length, acknowledged: !!received?.acknowledged,
    hasMore: !!(sent?.usage.hasMore || received?.usage.hasMore),
    // A reply page or a file transfer needs another exchange to send its ACK.
    ackPending: (action === "listen" || action === "export") ? !!sent.usage.events.length :
      !!(received.usage.recorded || received.usage.duplicates),
  };
}
