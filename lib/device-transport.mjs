// One-shot sync independent of the unauthenticated local MCP/dashboard. No
// HTTP routes, shell commands, file paths or remote task execution. Only the
// authenticated application payload reaches the caller's import function.
import { randomBytes } from "node:crypto";
import { BlockList, createConnection, createServer, isIP } from "node:net";
import { decrypt, encrypt, MAX_ENVELOPE, peerCard } from "./device-envelope.mjs";
export { initDevice, deviceCard, pairDevice, peerCard, MAX_ENVELOPE } from "./device-envelope.mjs";

export function sealEnvelope({ dir, payload }) {
  return encrypt(dir, payload, "file", "");
}

export function openEnvelope({ dir, envelope }) {
  return decrypt(dir, envelope, "file", "");
}

const allowed = new BlockList();
for (const [base, mask] of [["127.0.0.0", 8], ["10.0.0.0", 8], ["192.168.0.0", 16], ["172.16.0.0", 12]])
  allowed.addSubnet(base, mask);
allowed.addAddress("::1", "ipv6");
allowed.addSubnet("fc00::", 7, "ipv6");

function privateIp(ip) {
  return typeof ip === "string" && !ip.includes("%") && isIP(ip) &&
    allowed.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");
}

function validate(host, port, timeout, listen) {
  if (!privateIp(host)) throw new Error("Use a numeric loopback or private LAN address");
  if (!Number.isInteger(port) || port < (listen ? 0 : 1) || port > 65535) throw new Error("Invalid port");
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300_000) throw new Error("Invalid timeout");
}

function frame(obj) {
  const data = Buffer.from(JSON.stringify(obj));
  if (data.length > MAX_ENVELOPE) throw new Error("Device envelope too large");
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  return Buffer.concat([size, data]);
}

// At most one inbound frame per direction after the server challenge. Allocate
// only after the fixed-length prefix is available and has passed its bound.
function readFrame(socket, limit = MAX_ENVELOPE) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(4), prefix = true, offset = 0;
    function finish(err, result) {
      socket.pause();
      socket.off("data", consume);
      socket.off("close", closed);
      socket.off("end", closed);
      socket.off("error", closed);
      if (err) reject(err);
      else resolve(result);
    }
    function closed() { finish(new Error("Device connection interrupted")); }
    function invalid() { finish(new Error("Invalid device frame")); }
    function consume(chunk) {
      while (chunk.length) {
        const count = chunk.copy(buffer, offset);
        offset += count;
        chunk = chunk.subarray(count);
        if (offset !== buffer.length) return;
        if (prefix) {
          const size = buffer.readUInt32BE();
          if (size === 0 || size > limit) return invalid();
          buffer = Buffer.alloc(size);
          offset = 0;
          prefix = false;
        } else {
          if (chunk.length) return invalid();
          try { finish(null, JSON.parse(buffer.toString("utf8"))); }
          catch { invalid(); }
          return;
        }
      }
    }
    if (socket.destroyed || socket.readableEnded) return closed();
    socket.once("error", closed);
    socket.once("close", closed);
    socket.once("end", closed);
    socket.on("data", consume);
    socket.resume();
  });
}

export async function receiveOnce({
  dir, onPayload, host = "127.0.0.1", port = 0, timeoutMs = 30_000,
}) {
  validate(host, port, timeoutMs, true);
  if (typeof onPayload !== "function") throw new TypeError("Missing payload handler");
  const peer = peerCard({ dir });
  const server = createServer();
  let socket, complete, fail, timer, finished = false;
  const done = new Promise((resolve, reject) => { complete = resolve; fail = reject; });
  // The user may close a listener before attaching a consumer to done.
  done.catch(() => {});
  function finish(err) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (server.listening) server.close();
    socket?.destroy();
    if (err) fail(err);
    else complete({ deviceId: peer.deviceId });
  }
  server.on("connection", async client => {
    if (socket || finished || !privateIp(client.remoteAddress)) return client.destroy();
    socket = client;
    server.close();
    socket.on("error", finish);
    try {
      const challenge = randomBytes(32).toString("base64url");
      socket.write(frame(challenge));
      const request = await readFrame(socket);
      const payload = decrypt(dir, request, "request", challenge);
      const reply = await onPayload(payload);
      if (finished) return;
      const response = encrypt(dir, reply, "reply", request.signature);
      socket.end(frame(response), () => finish());
    } catch (err) { finish(err); }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port, exclusive: true, backlog: 1 }, () => {
      server.off("error", reject);
      server.on("error", finish);
      resolve();
    });
  });
  timer = setTimeout(() => finish(new Error("Device listener timed out")), timeoutMs);
  return {
    port: server.address().port, done,
    close: () => finish(new Error("Device listener closed")),
  };
}

export async function exchangeOnce({
  dir, payload, host = "127.0.0.1", port, timeoutMs = 30_000,
}) {
  validate(host, port, timeoutMs, false);
  peerCard({ dir });
  const client = createConnection({ host, port });
  const timer = setTimeout(() => client.destroy(new Error("Device exchange timed out")), timeoutMs);
  // Keep the underlying error handled between the two frame reads.
  client.on("error", () => {});
  try {
    const challenge = await readFrame(client, 64);
    if (typeof challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(challenge))
      throw new Error("Invalid device challenge");
    const request = encrypt(dir, payload, "request", challenge);
    client.write(frame(request));
    const reply = await readFrame(client);
    return decrypt(dir, reply, "reply", request.signature);
  } finally {
    clearTimeout(timer);
    client.destroy();
  }
}
