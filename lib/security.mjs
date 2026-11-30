/**
 * Who may talk to the hub.
 *
 * `chat` and `mcp` have no accounts and no passwords, so the network is the
 * only boundary they have. Three rules hold it:
 *
 * 1. Listen on loopback. Nothing else on the network can connect unless the
 *    operator opts in with `--host=`, and they are warned when they do.
 * 2. The Host header must name this machine: localhost, a loopback literal,
 *    or the address the hub was told to bind. A DNS-rebinding page reaches
 *    127.0.0.1 under its own hostname, and this is where it stops.
 * 3. A browser request must come from the hub's own origin. The console is
 *    served by the hub, so its requests are same-origin. Any other page that
 *    tries to post, start a turn or read the history carries a foreign Origin
 *    or a cross-site Sec-Fetch-Site, and is refused. There is no CORS.
 *
 * Programs already on the machine (the join client, curl, an agent CLI) send
 * no Origin and pass. They run as the user anyway; loopback was never a
 * boundary between them.
 */

import { isIP } from "node:net";
import { hostname as machineName, networkInterfaces } from "node:os";

export const DEFAULT_HOST = "127.0.0.1";

const bare = (host) => String(host ?? "").trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();

/** An address as a URL or a Host header writes it: IPv6 inside brackets. */
export function urlHost(host) {
  const h = bare(host);
  return isIP(h) === 6 ? `[${h}]` : h;
}

export function isLoopback(host) {
  const h = bare(host);
  return h === "localhost" || h === "::1" || /^(::ffff:)?127(\.\d{1,3}){3}$/.test(h);
}

export function isWildcard(host) {
  const h = bare(host);
  return h === "0.0.0.0" || h === "::";
}

/**
 * The URL to print for a listening server. A wildcard bind is reached through
 * loopback; anything else through the address it actually bound.
 */
export function urlFor(address) {
  const host = isWildcard(address.address) ? DEFAULT_HOST : urlHost(address.address);
  return `http://${host}:${address.port}`;
}

/**
 * Hostnames a Host header may carry. Loopback names always. The bind address
 * when it is a real one. Every address of this machine when it is a wildcard,
 * so `--host=0.0.0.0` can be reached by IP without reopening rebinding.
 */
export function allowedHostnames(bindHost = DEFAULT_HOST) {
  const names = new Set(["localhost", "127.0.0.1", "[::1]"]);
  if (!isWildcard(bindHost)) return names.add(urlHost(bindHost));

  for (const list of Object.values(networkInterfaces())) {
    for (const { address } of list ?? []) names.add(urlHost(address.split("%")[0]));
  }
  const me = machineName().toLowerCase();
  if (me) names.add(me).add(`${me}.local`);
  return names;
}

// host[:port], where host is a bracketed IPv6 literal or a plain name / IPv4.
const HOST_HEADER = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i;

function parseHostHeader(value) {
  const m = HOST_HEADER.exec(String(value ?? "").trim());
  return m ? { hostname: m[1].toLowerCase(), port: m[2] ? Number(m[2]) : 80 } : null;
}

function parseOrigin(value) {
  try {
    const u = new URL(value);
    if (u.protocol !== "http:") return null;
    return { hostname: u.hostname.toLowerCase(), port: u.port ? Number(u.port) : 80 };
  } catch {
    return null; // "null", or not a URL at all
  }
}

/**
 * The check every request passes before it reaches a route.
 *
 * @param {object} options
 * @param {string} [options.host]  address the server was bound to
 * @param {() => number} options.port  port it actually listens on; a function
 *   because `--port=0` is only known once listen() has run
 * @returns {(req: import("node:http").IncomingMessage) => string | null}
 *   null when the request may proceed, otherwise why it may not
 */
export function createRequestGuard({ host = DEFAULT_HOST, port }) {
  const fixed = isWildcard(host) ? null : allowedHostnames(host);

  return function refuse(req) {
    const target = parseHostHeader(req.headers.host);
    // Interfaces come and go (Wi-Fi, VPN), so a wildcard bind re-reads them.
    const names = fixed ?? allowedHostnames(host);
    if (!target || target.port !== port() || !names.has(target.hostname)) {
      return `Host "${req.headers.host ?? ""}" is not this hub. Open it through localhost or 127.0.0.1.`;
    }

    const origin = req.headers.origin;
    if (origin !== undefined) {
      const from = parseOrigin(origin);
      if (!from || from.hostname !== target.hostname || from.port !== target.port) {
        return `Cross-origin request from ${origin} refused. Only the hub's own console may call it.`;
      }
    }

    // An <img> or <script> on another site sends no Origin, but the browser
    // still labels it. Navigations stay allowed: a link may open the console,
    // and the page that followed it cannot read what came back.
    const site = req.headers["sec-fetch-site"];
    if ((site === "cross-site" || site === "same-site") && req.headers["sec-fetch-mode"] !== "navigate") {
      return "Cross-site request refused. Only the hub's own console may call it.";
    }

    return null;
  };
}

/** Sent on every response: no framing, no MIME sniffing, no cross-origin embedding. */
export const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
};

/**
 * What to tell the operator about where a server listens: nothing on
 * loopback, a warning anywhere else, because there is no authentication.
 *
 * @param {object} options
 * @param {string} options.host  the `--host` value
 * @param {number} options.port
 * @param {string} options.what  what a stranger could then do, e.g. "read the chat and post to it"
 * @param {boolean} [options.allowTurns]
 */
export function exposureWarning({ host, port, what, allowTurns = false }) {
  if (isLoopback(host)) return null;
  const where = isWildcard(host) ? `every network interface (${host})` : host;
  return [
    `Listening on ${where}, not only on this machine.`,
    `There is no authentication: anyone who can reach port ${port} can ${what}.`,
    allowTurns ? "With --allow-turns that includes starting agent turns, which run agent CLIs and spend your API keys." : "",
  ]
    .filter(Boolean)
    .join("\n");
}
