// A project can have a report of its own next to TheDelegator's files. Git leaves
// it out, so the hub has to work the same without one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { createBridgeServer } from "../lib/server.mjs";

async function openHub(t, createReport) {
  const repoRoot = mkdtempSync(join(tmpdir(), "delegator-report-"));
  const orchestrator = { repoRoot, manifest: { project: "demo", agents: {} }, on() {}, bus: { on() {}, messages: [] } };
  const server = createBridgeServer({ orchestrator, createReport });
  const url = await server.listen(0);
  let closing = null;
  const close = () => (closing ??= server.close());
  t.after(async () => {
    await close();
    rmSync(repoRoot, { recursive: true, force: true });
  });
  return { get: (path) => fetch(new URL(path, url)), close, repoRoot };
}

/** A small report with one page, that notes what the hub does with it. */
function hoursReport(noted) {
  return ({ root, project, usage }) => {
    noted.push({ root, project, measured: usage().project });
    return {
      links: [{ href: "./hours.html", name: "Hours" }],
      serves: (path) => path === "/hours.html",
      handle(req, res) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("12 hours");
      },
      start: () => noted.push("started"),
      stop: () => noted.push("stopped"),
    };
  };
}

/** Runs the tokens page without a browser, and gives back its elements by id. */
async function openTokensPage(data) {
  const html = readFileSync(new URL("../templates/ui/tokens.html", import.meta.url), "utf8");
  const make = () => ({
    children: [], style: { setProperty() {} }, dataset: {}, value: "",
    setAttribute(name, value) { this[name] = value; },
    append(...added) { this.children.push(...added); },
    prepend(...added) { this.children.unshift(...added); },
    replaceChildren(...now) { this.children = now; },
    focus() {},
  });
  const byId = new Map([...html.matchAll(/id="(\w+)"/g)].map((found) => [found[1], make()]));
  let refresh = null;
  await runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document: { createElement: make, getElementById: (id) => byId.get(id), querySelectorAll: () => [], addEventListener() {} },
    location: { href: "http://localhost/" },
    URL, URLSearchParams, AbortController,
    setTimeout() {}, clearTimeout() {}, setInterval(again) { refresh = again; },
    fetch: async () => ({ ok: true, json: async () => data }),
  });
  return { element: (id) => byId.get(id), refresh: () => refresh() };
}

test("without a report of its own, a project has no report page and no link to one", async (t) => {
  const { get } = await openHub(t, null);
  assert.equal((await get("/hours.html")).status, 404);
  const usage = await (await get("/api/usage")).json();
  assert.ok(!("reporting" in usage) && !("reports" in usage));
  const page = await openTokensPage(usage);
  assert.equal(page.element("project").textContent, "demo");
  assert.equal(page.element("reports").children.length, 0);
});

test("a report that belongs to another project stays closed", async (t) => {
  const asked = [];
  const { get } = await openHub(t, ({ project }) => {
    asked.push(project);
    return null;
  });
  assert.deepEqual(asked, ["demo"]);
  assert.equal((await get("/hours.html")).status, 404);
  assert.ok(!("reporting" in (await (await get("/api/usage")).json())));
});

test("a project's own report is served and linked, and it stops with the hub", async (t) => {
  const noted = [];
  const { get, close, repoRoot } = await openHub(t, hoursReport(noted));
  assert.deepEqual(noted, [{ root: repoRoot, project: "demo", measured: "demo" }, "started"]);
  assert.equal(await (await get("/hours.html")).text(), "12 hours");
  const usage = await (await get("/api/usage")).json();
  assert.equal(usage.reporting, true);

  const page = await openTokensPage(usage);
  const [link, ...others] = page.element("reports").children;
  assert.equal(others.length, 0);
  assert.equal(link.href, "./hours.html");
  assert.equal(link.textContent, "Hours");
  await page.refresh();
  assert.equal(page.element("reports").children[0], link, "the link stays while the page refreshes");

  await close();
  assert.equal(noted.at(-1), "stopped");
});
