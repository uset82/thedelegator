/**
 * FS-04A: disposable loopback server for the balloon fixture.
 *
 * Serves only balloons.html on 127.0.0.1 and records real browser clicks that
 * the page reports. There is no click automation here: a real flight must
 * produce the events through the approved document and its three controls.
 */
import { createServer } from "node:http";
import { readFileSync } from "node:fs";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);
const PEER = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const EXPECTED = [2, 1, 3];
const PAGE = readFileSync(new URL("./balloons.html", import.meta.url), "utf8");

const LABELS = new Map([
  [1, "Globo rojo 1"],
  [2, "Globo amarillo 2"],
  [3, "Globo azul 3"],
]);

function resultOf(order) {
  if (order.length === 3 && order.every((b, i) => b === EXPECTED[i])) return "2 1 3";
  return order.length === 3 ? "wrong-order" : "incomplete";
}

export async function startBalloons({ host = "127.0.0.1", port = 0 } = {}) {
  if (!LOOPBACK.has(host)) throw new Error("The balloon fixture only serves on loopback.");

  let round = 1;
  let events = [];
  const rounds = [];

  const state = () => {
    const order = events.map((e) => e.button);
    return {
      round,
      events: events.map((e) => ({ ...e })),
      order,
      count: order.length,
      expected: [...EXPECTED],
      done: resultOf(order) === "2 1 3",
      result: resultOf(order),
      rounds: rounds.map((r) => ({ ...r, order: [...r.order] })),
    };
  };

  const send = (res, status, data, type = "application/json; charset=utf-8") => {
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", Connection: "close" });
    res.end(typeof data === "string" ? data : JSON.stringify(data));
  };

  const server = createServer((req, res) => {
    const peer = req.socket.remoteAddress ?? "";
    if (!PEER.has(peer)) {
      send(res, 403, { error: "The balloon fixture only accepts loopback peers." });
      return;
    }
    let url;
    try { url = new URL(req.url ?? "/", "http://127.0.0.1"); } catch { send(res, 400, { error: "The address is not readable." }); return; }
    if (req.method === "GET" && url.pathname === "/") {
      send(res, 200, PAGE, "text/html; charset=utf-8");
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/state") {
      send(res, 200, state());
      return;
    }
    if (req.method === "POST" && (url.pathname === "/api/event" || url.pathname === "/api/reset")) {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        let parsed;
        try { parsed = JSON.parse(body || "{}"); } catch { send(res, 400, { error: "The event is not readable." }); return; }
        if (url.pathname === "/api/reset") {
          if (events.length) rounds.push({ round, order: events.map((e) => e.button), result: resultOf(events.map((e) => e.button)), at: new Date().toISOString() });
          round += 1;
          events = [];
          send(res, 200, state());
          return;
        }
        const button = Number(parsed.button);
        const name = String(parsed.name ?? "");
        if (!LABELS.has(button) || LABELS.get(button) !== name || Number(parsed.round) !== round) {
          send(res, 400, { error: "Only the three approved controls of this round are accepted." });
          return;
        }
        events.push({ button, name, round, at: new Date().toISOString() });
        send(res, 200, state());
      });
      return;
    }
    send(res, 404, { error: "There is no approved page here." });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  return {
    origin: "http://127.0.0.1:" + server.address().port,
    url: "http://127.0.0.1:" + server.address().port + "/",
    state,
    reset: () => fetch("http://127.0.0.1:" + server.address().port + "/api/reset", { method: "POST" }).then((r) => r.json()),
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    }),
  };
}
