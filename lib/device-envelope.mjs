// Local-only key material. Never commit, publish or replicate the identity
// directory. Each operator checks the other device's full pin independently.
import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey,
  diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign, verify,
} from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const VERSION = 1;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
const MAX_PAYLOAD = 4 * 1024 * 1024;
export const MAX_ENVELOPE = 6 * 1024 * 1024;
const hash = value => createHash("sha256").update(value).digest("hex");
const bytes = value => Buffer.from(JSON.stringify(value));
const b64 = buf => buf.toString("base64url");

function check(ok, message = "Invalid device envelope") {
  if (!ok) throw new Error(message);
}

function fields(obj, names) {
  check(obj && typeof obj === "object" && !Array.isArray(obj) &&
    Object.keys(obj).length === names.length && names.every(k => Object.hasOwn(obj, k)),
    "Invalid device record");
}

function decode(s, size) {
  check(typeof s === "string" && s.length === Math.ceil(size * 4 / 3));
  const part = Buffer.from(s, "base64url");
  check(part.length === size && b64(part) === s);
  return part;
}

// All filenames are local constants or a SHA-256 digest. Reject links, including
// dangling links, in the identity path. Never create files on an incoming path.
function folder(path, create = false) {
  check(typeof path === "string" && path.length > 0, "Missing device storage");
  const dir = resolve(path);
  const parent = dirname(dir);
  check(parent !== dir && basename(dir) !== ".git", "Invalid device storage");
  // The caller chooses the trusted absolute ancestor, including the system
  // temp directory on platforms where /tmp itself can be an alias.
  const chain = [dir];
  for (let p = parent; p !== dirname(p) && chain.length < 4; p = dirname(p)) chain.push(p);
  for (const p of chain.reverse()) {
    if (create && !lstatSync(p, { throwIfNoEntry: false })) {
      try { mkdirSync(p, { mode: 0o700 }); } catch (e) { if (e.code !== "EEXIST") throw e; }
    }
    check(lstatSync(p, { throwIfNoEntry: false })?.isDirectory(), "Missing or unsafe device directory");
  }
  return dir;
}

function readRecord(path) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  check(file?.isFile() && file.nlink === 1 && file.size <= 4096, "Missing or unsafe device file");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.nlink === 1 && stat.size <= 4096 && stat.ino === file.ino, "Unsafe device file");
    if (process.platform !== "win32" && basename(path) === "identity.json")
      check((stat.mode & 0o077) === 0, "Device private key permissions must be 0600");
    try { return JSON.parse(readFileSync(fd, "utf8")); }
    catch { throw new Error("Invalid device state"); }
  } finally { closeSync(fd); }
}

// Exclusive creation also serializes simultaneous imports by distinct IDEs.
// An interrupted write stays reserved and cannot authorize a replay.
function writeOnce(path, record) {
  let fd;
  try { fd = openSync(path, "wx", 0o600); }
  catch (e) { if (e.code === "EEXIST") return false; throw e; }
  try {
    writeFileSync(fd, bytes(record));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  return true;
}

function validateId(id) {
  check(typeof id === "string" && ID.test(id), "Invalid project or device ID");
}

const asPublic = key => b64(key.export({ format: "der", type: "spki" }));
const asPrivate = key => b64(key.export({ format: "der", type: "pkcs8" }));

function publicKey(value, type) {
  const key = createPublicKey({ key: decode(value, 44), format: "der", type: "spki" });
  check(key.asymmetricKeyType === type && asPublic(key) === value, "Invalid public device key");
  return key;
}

function pin(card) {
  return hash(bytes(["thedelegator/pair/v1", card.v, card.project, card.deviceId, card.signKey, card.exchangeKey]));
}

function validateCard(card) {
  fields(card, ["v", "project", "deviceId", "signKey", "exchangeKey", "fingerprint"]);
  check(card.v === VERSION, "Unsupported device version");
  validateId(card.project);
  validateId(card.deviceId);
  publicKey(card.signKey, "ed25519");
  publicKey(card.exchangeKey, "x25519");
  check(card.fingerprint === pin(card), "Invalid card fingerprint");
  return card;
}

function loadIdentity(dir) {
  const state = readRecord(join(folder(dir), "identity.json"));
  fields(state, ["v", "project", "deviceId", "signPrivate", "exchangePrivate"]);
  const { v, project, deviceId } = state;
  const key = value => createPrivateKey({ key: decode(value, 48), format: "der", type: "pkcs8" });
  const signer = key(state.signPrivate), exchange = key(state.exchangePrivate);
  const card = { v, project, deviceId, signKey: asPublic(createPublicKey(signer)), exchangeKey: asPublic(createPublicKey(exchange)) };
  card.fingerprint = pin(card);
  return { card: validateCard(card), signer, exchange };
}

export function initDevice({ dir, project, deviceId }) {
  validateId(project);
  validateId(deviceId);
  const path = join(folder(dir, true), "identity.json");
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    check(!lstatSync(join(dir, "peer.json"), { throwIfNoEntry: false }), "Missing original device identity");
    writeOnce(path, {
      v: VERSION, project, deviceId,
      signPrivate: asPrivate(generateKeyPairSync("ed25519").privateKey),
      exchangePrivate: asPrivate(generateKeyPairSync("x25519").privateKey),
    });
  }
  const card = deviceCard({ dir });
  check(card.project === project && card.deviceId === deviceId, "Device identity already initialized");
  return card;
}

export function deviceCard({ dir }) {
  return loadIdentity(dir).card;
}

function validatePeer(own, card) {
  validateCard(card);
  check(card.project === own.project, "Wrong peer project");
  check(card.deviceId.toLowerCase() !== own.deviceId.toLowerCase() &&
    card.signKey !== own.signKey && card.exchangeKey !== own.exchangeKey, "Peer must be another device");
  return card;
}

export function pairDevice({ dir, card, fingerprint }) {
  const own = loadIdentity(dir);
  validatePeer(own.card, card);
  check(typeof fingerprint === "string" && card.fingerprint === fingerprint, "Verify the complete peer fingerprint");
  // Reject unusable peer exchange keys before creating a permanent pin.
  diffieHellman({ privateKey: own.exchange, publicKey: publicKey(card.exchangeKey, "x25519") });
  writeOnce(join(dir, "peer.json"), card);
  const peer = peerCard({ dir });
  check(peer.fingerprint === fingerprint, "Another peer is already paired");
  return peer;
}

export function peerCard({ dir }) {
  return validatePeer(deviceCard({ dir }), readRecord(join(dir, "peer.json")));
}

function payloadBytes(payload) {
  const visit = (value, depth) => {
    check(depth <= 64, "Device payload too deep");
    if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) return;
    check(typeof value === "object" && (Array.isArray(value) ||
      Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null), "Invalid JSON payload");
    for (const key of Object.keys(value)) {
      check(!["__proto__", "prototype", "constructor"].includes(key), "Invalid payload key");
      visit(value[key], depth + 1);
    }
  };
  visit(payload, 0);
  const raw = bytes(payload);
  check(raw.length <= MAX_PAYLOAD, "Device payload too large");
  return raw;
}

function headerFor(e, purpose, context) {
  return bytes(["thedelegator/envelope", e.v, purpose, context, e.from, e.to, e.ephemeral, e.iv]);
}

function secret(privateKey, peer, header) {
  const shared = diffieHellman({ privateKey, publicKey: publicKey(peer, "x25519") });
  return hkdfSync("sha256", shared, Buffer.from(hash(header), "hex"), "thedelegator/device/aes-256-gcm/v1", 32);
}

// Supported entrypoints in device-transport.mjs assign disjoint contexts to
// files, network requests and replies. No wire field selects the context.
export function encrypt(dir, payload, purpose, context) {
  const clear = payloadBytes(payload);
  const { card, signer } = loadIdentity(dir);
  const peer = validatePeer(card, readRecord(join(dir, "peer.json")));
  const ephemeral = generateKeyPairSync("x25519");
  const envelope = {
    v: VERSION, from: card.fingerprint, to: peer.fingerprint,
    ephemeral: asPublic(ephemeral.publicKey), iv: b64(randomBytes(12)),
  };
  const header = headerFor(envelope, purpose, context);
  const cipher = createCipheriv("aes-256-gcm", secret(ephemeral.privateKey, peer.exchangeKey, header), decode(envelope.iv, 12));
  cipher.setAAD(header);
  const ciphertext = Buffer.concat([cipher.update(clear), cipher.final()]);
  const tag = cipher.getAuthTag();
  const signature = sign(null, Buffer.concat([header, tag, ciphertext]), signer);
  return { ...envelope, ciphertext: b64(ciphertext), tag: b64(tag), signature: b64(signature) };
}

export function decrypt(dir, envelope, purpose, context) {
  const e = envelope;
  fields(e, ["v", "from", "to", "ephemeral", "iv", "ciphertext", "tag", "signature"]);
  const { card, exchange } = loadIdentity(dir);
  const peer = validatePeer(card, readRecord(join(dir, "peer.json")));
  check(e.v === VERSION && e.to === card.fingerprint && e.from === peer.fingerprint, "Unexpected device or project");
  const iv = decode(e.iv, 12), tag = decode(e.tag, 16), signature = decode(e.signature, 64);
  check(typeof e.ephemeral === "string" && e.ephemeral.length === 59);
  check(typeof e.ciphertext === "string" && e.ciphertext.length > 0 && e.ciphertext.length <= Math.ceil(MAX_PAYLOAD * 4 / 3), "Invalid ciphertext size");
  const ciphertext = decode(e.ciphertext, Math.floor(e.ciphertext.length * 3 / 4));
  const header = headerFor(e, purpose, context);
  const signed = Buffer.concat([header, tag, ciphertext]);
  check(verify(null, signed, publicKey(peer.signKey, "ed25519"), signature), "Invalid device signature");
  const decipher = createDecipheriv("aes-256-gcm", secret(exchange, e.ephemeral, header), iv);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  const clear = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const payload = JSON.parse(clear.toString("utf8"));
  payloadBytes(payload);
  const inbox = folder(join(dir, "received"), true);
  check(writeOnce(join(inbox, hash(signed)), { v: VERSION }), "Device envelope replay");
  return payload;
}
