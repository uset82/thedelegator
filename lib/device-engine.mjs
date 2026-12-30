/**
 * Multi-PC System Engine Node Envelope (`lib/device-engine.mjs`).
 *
 * Synthesized from `walidboulanouar/freefall` (versioned node protocol),
 * `codeWithNitish01/OpenUltron` (`a2a/protocol.py` JSON-RPC 2.0), and
 * TheDelegator's own Ed25519/X25519/AES-256-GCM LAN transport (`lib/device-transport.mjs`).
 *
 * Zero raw shell execution, zero arbitrary file paths: only allowlisted
 * `engine.capabilities`, `engine.presence`, and `engine.wake` envelopes cross a node boundary.
 */

import { randomUUID } from "node:crypto";
import { exchangeOnce, receiveOnce } from "./device-transport.mjs";

export const ENGINE_PROTOCOL_VERSION = 1;
export const ENGINE_METHODS = Object.freeze(["engine.capabilities", "engine.presence", "engine.wake"]);

const AGENT_RE = /^[a-z0-9_-]{1,40}$/;
const NODE_ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const TIER_ALLOW = new Set(["auto", "pure-code", "skywake"]);

export function createEngineEnvelope({
  method,
  nodeId = "local",
  project = null,
  agent = null,
  params = {},
  id = `eng_${randomUUID().slice(0, 12)}`,
} = {}) {
  if (!ENGINE_METHODS.includes(method)) throw new Error(`Unsupported engine method "${method}".`);
  if (!NODE_ID_RE.test(String(nodeId ?? ""))) throw new Error(`Invalid nodeId "${nodeId}".`);
  if (agent !== null && !AGENT_RE.test(String(agent).toLowerCase())) throw new Error(`Invalid agent "${agent}".`);
  const cleanParams = {};
  if (params && typeof params === "object") {
    if (params.dryRun !== undefined) cleanParams.dryRun = Boolean(params.dryRun);
    if (params.tier !== undefined) {
      const tier = String(params.tier);
      if (!TIER_ALLOW.has(tier)) throw new Error(`Invalid wake tier "${tier}".`);
      cleanParams.tier = tier;
    }
    if (typeof params.reason === "string") cleanParams.reason = params.reason.slice(0, 160);
  }
  return {
    jsonrpc: "2.0",
    version: ENGINE_PROTOCOL_VERSION,
    id: String(id),
    method,
    nodeId: String(nodeId),
    project: project ? String(project).slice(0, 260) : null,
    agent: agent ? String(agent).toLowerCase() : null,
    params: cleanParams,
  };
}

export function validateEngineEnvelope(envelope) {
  if (!envelope || typeof envelope !== "object") throw new Error("Invalid engine envelope.");
  if (envelope.jsonrpc !== "2.0" || envelope.version !== ENGINE_PROTOCOL_VERSION) {
    throw new Error(`Unsupported engine protocol version "${envelope.version}".`);
  }
  if (!ENGINE_METHODS.includes(envelope.method)) {
    throw new Error(`Disallowed engine method "${envelope.method}".`);
  }
  if (!NODE_ID_RE.test(String(envelope.nodeId ?? ""))) {
    throw new Error("Invalid engine nodeId.");
  }
  if (envelope.agent !== null && envelope.agent !== undefined && !AGENT_RE.test(String(envelope.agent))) {
    throw new Error(`Invalid engine agent "${envelope.agent}".`);
  }
  if (envelope.method === "engine.wake" && !envelope.agent) {
    throw new Error("engine.wake requires a target agent.");
  }
  return true;
}

export async function handleEngineEnvelope(envelope, { handlers = {}, remote = false } = {}) {
  try {
    validateEngineEnvelope(envelope);
    const fn = handlers[envelope.method];
    if (typeof fn !== "function") {
      return {
        jsonrpc: "2.0",
        version: ENGINE_PROTOCOL_VERSION,
        id: envelope.id ?? null,
        error: { code: -32601, message: `Handler not registered for ${envelope.method}` },
      };
    }
    const result = await fn({
      agent: envelope.agent,
      project: envelope.project,
      nodeId: envelope.nodeId,
      params: envelope.params ?? {},
      remote,
    });
    return {
      jsonrpc: "2.0",
      version: ENGINE_PROTOCOL_VERSION,
      id: envelope.id,
      result,
    };
  } catch (err) {
    return {
      jsonrpc: "2.0",
      version: ENGINE_PROTOCOL_VERSION,
      id: envelope?.id ?? null,
      error: { code: -32602, message: err.message },
    };
  }
}

/**
 * Dispatch an EngineEnvelope either locally (`target.nodeId === "local"`) or to
 * a paired LAN device over `lib/device-transport.mjs` (`exchangeOnce`).
 */
export async function dispatchEngineEnvelope(
  envelope,
  {
    target = { nodeId: "local" },
    deviceDir = null,
    handlers = {},
    timeoutMs = 15_000,
  } = {},
) {
  validateEngineEnvelope(envelope);
  if (!target || target.nodeId === "local" || (!target.host && !target.port)) {
    const reply = await handleEngineEnvelope(envelope, { handlers, remote: false });
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  }
  if (!deviceDir) throw new Error("Paired device directory is required for remote node wake.");
  const reply = await exchangeOnce({
    dir: deviceDir,
    host: target.host,
    port: target.port,
    payload: envelope,
    timeoutMs,
  });
  if (reply?.error) throw new Error(reply.error.message || "Remote engine node refused request.");
  return reply?.result ?? null;
}

/**
 * Host an authenticated one-shot LAN/loopback System Engine node listener using
 * TheDelegator's encrypted challenge-response `receiveOnce` transport.
 */
export async function listenEngineNodeOnce({
  deviceDir,
  handlers = {},
  host = "127.0.0.1",
  port = 0,
  timeoutMs = 30_000,
} = {}) {
  return receiveOnce({
    dir: deviceDir,
    host,
    port,
    timeoutMs,
    onPayload: (envelope) => handleEngineEnvelope(envelope, { handlers, remote: true }),
  });
}
