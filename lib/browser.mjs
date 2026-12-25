/**
 * The page in your browser, and the hub that serves it.
 */

import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { readJson } from "./store.mjs";

/** Open a page in your browser. BROWSER=none keeps it closed, as in other tools. */
export function openInBrowser(url, { platform = process.platform, env = process.env, start = spawn } = {}) {
  if (env.BROWSER === "none") return false;
  const [command, ...args] = platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", url] : platform === "darwin" ? ["open", url] : ["xdg-open", url];
  const child = start(command, args, { stdio: "ignore", detached: true, windowsHide: true });
  child.on("error", () => {}); // no browser here; the address is printed anyway
  child.unref();
  return true;
}

/**
 * The hub of this project, if one runs: { url, pid, current }. `current` is
 * false for a hub that was started by an older TheDelegator.
 */
export async function runningHub(root, { waitMs = 1500 } = {}) {
  const info = readJson(join(root, ".delegator", "hub.pid"));
  if (!info?.port) return null;
  const url = info.url ?? `http://localhost:${info.port}`;
  try {
    const status = await (await fetch(`${url}/api/status`, { signal: AbortSignal.timeout(waitMs) })).json();
    if (status.pid !== undefined && status.pid !== info.pid) return null; // somebody else's, on the same port
    return { url, pid: info.pid, current: status.pid === info.pid };
  } catch {
    return null;
  }
}

/**
 * Where an IDE of this project joins: at the project's own hub, or on a free
 * port where one can start. The usual port may belong to another project, and
 * an IDE that joined there was written into the wrong team.
 *
 * @param {() => string|null} find  the project's folder; looked up again, because
 *   an IDE that joins at the same moment may just be making the team
 */
export async function placeToJoin(find, { from = 4141, host = "127.0.0.1", waitMs = 600 } = {}) {
  const own = async () => {
    const root = find();
    return root ? (await runningHub(root))?.url : null;
  };
  const running = await own();
  if (running) return running;
  const port = await freePort(from, host);
  if (port !== from) await new Promise((done) => setTimeout(done, waitMs));
  return (port !== from && (await own())) || `http://${host}:${port}`;
}

/** The first free port, so two projects can each have their page open. */
export async function freePort(from, host, tries = 20) {
  for (let port = from; port < from + tries; port++) {
    const free = await new Promise((done) => {
      const probe = createServer();
      probe.once("error", () => done(false));
      probe.listen(port, host, () => probe.close(() => done(true)));
    });
    if (free) return port;
  }
  return from;
}
