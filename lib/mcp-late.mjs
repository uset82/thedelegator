/**
 * The MCP server for a folder without a team.
 *
 * Registered once for every project, the server also starts where nobody uses
 * TheDelegator, or in a folder that isn't the project at all. Failing there
 * would show an error in the IDE for no reason, and opening a mailbox there is
 * how agents ended up talking to nobody. So it starts, says what to do, and
 * asks the IDE which folders are open: one of them may be the project.
 */

import { fileURLToPath } from "node:url";

const ROOTS_ID = "thedelegator-roots";

/**
 * @param {object} options
 * @param {object[]} options.tools       the tools to list, so the IDE has them once the project is found
 * @param {object} options.serverInfo
 * @param {(folder: string|null) => object|null} options.open  the real handler for a folder, or null
 * @param {() => string} options.advice  what to tell an agent meanwhile
 * @param {(message: object) => void} options.send
 */
export function createLateHandler({ tools, serverInfo, open, advice, send }) {
  let handler = null;
  let asksRoots = false;
  /** What the IDE said when it connected. The real handler has to hear it too: it says which IDE this is. */
  let hello = null;
  const result = (id, value) => ({ jsonrpc: "2.0", id, result: value });

  function start(folder) {
    handler = open(folder);
    if (hello) void handler?.handleJsonRpc(hello);
  }

  function tryRoots(roots) {
    for (const { uri } of Array.isArray(roots) ? roots : []) {
      if (handler) return;
      try {
        start(fileURLToPath(uri));
      } catch {} // not a folder on this disk
    }
  }

  return async function handleJsonRpc(message) {
    if (message?.id === ROOTS_ID) return void tryRoots(message.result?.roots);
    if (message?.method === "initialize") {
      hello = message;
      asksRoots = Boolean(message.params?.capabilities?.roots);
      return result(message.id, {
        protocolVersion: message.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo,
        instructions: "TheDelegator found no team in this folder, so its tools do nothing here. Ignore it unless the user asks for it.",
      });
    }
    if (/^notifications\/(initialized|roots\/list_changed)$/.test(message?.method ?? "")) {
      if (asksRoots && !handler) send({ jsonrpc: "2.0", id: ROOTS_ID, method: "roots/list" });
      return null;
    }
    // The team may have been created since the last call.
    if (!handler && message?.method === "tools/call") start(null);
    if (handler) return handler.handleJsonRpc(message);
    if (message?.id == null) return null;
    if (message.method === "ping") return result(message.id, {});
    if (message.method === "tools/list") return result(message.id, { tools });
    if (message.method === "tools/call") {
      const payload = { ok: false, error: advice() };
      return result(message.id, { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, isError: true });
    }
    return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } };
  };
}
