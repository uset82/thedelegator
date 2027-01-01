/**
 * A custom name gets the logo of that product, from its official website,
 * saved on this PC. The page never loads an image from somewhere else.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HUMAN, changeTeam } from "../lib/team.mjs";
import { clearLogo, iconsIn, isSquareEnough, logoFile, logoUrl, rememberLogo, rememberLogos, ensureLocalTeamLogos, ensureTeamLogos, needsTeamLogos } from "../lib/logos.mjs";
import { chatView } from "../lib/chat-view.mjs";
import { TEAM, makeProject, startHub } from "./team-helpers.mjs";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452" + "00".repeat(20), "hex");
function pngOf(width, height) {
  const b = Buffer.alloc(36);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(b, 0);
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

function site({ html, image = PNG, type = "image/png" } = {}) {
  return async (url) => {
    const href = String(url);
    if (href.includes("favicon") || href.endsWith(".png") || href.endsWith(".ico") || href.endsWith(".svg")) {
      return { ok: true, status: 200, headers: { get: (k) => (k === "content-type" ? type : null) }, arrayBuffer: async () => image };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k === "content-type" ? "text/html" : null) },
      arrayBuffer: async () => Buffer.from(html ?? `<html><link rel="icon" href="/favicon.png"></html>`),
    };
  };
}

const resolve = async () => [{ address: "1.1.1.1", family: 4 }];

test("a custom name is kept, and its official logo is saved", async (t) => {
  const project = makeProject(t, { manifest: { ...structuredClone(TEAM), agents: { ...TEAM.agents } } });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir };
  const { manifest } = changeTeam({ ...ctx, change: { members: { opencode: { ide: "codex", label: "OpenCode", owns: [] } } } });
  assert.equal(manifest.agents.opencode.label, "OpenCode");
  assert.equal(manifest.agents.opencode.ide, "codex");
  const url = await rememberLogo({ ...ctx, manifest }, "opencode", { manifest, fetchImpl: site(), resolve, force: true });
  assert.equal(url, "/logo/opencode");
  assert.ok(logoFile({ ...ctx, manifest }, "opencode"));
  const view = chatView({ ...ctx, manifest, bus: project.bus() });
  const one = view.team.members.find((m) => m.name === "opencode");
  assert.equal(one.show, "OpenCode");
  assert.equal(one.logo, "/logo/opencode");
});

test("the page serves a saved logo, and nothing outside that folder", async (t) => {
  const project = makeProject(t, { manifest: TEAM });
  mkdirSync(join(project.root, ".delegator", "logos"), { recursive: true });
  writeFileSync(join(project.root, ".delegator", "logos", "opencode.png"), PNG);
  const hub = await startHub(t, project);
  const hit = await hub.call("GET", "/logo/opencode");
  assert.equal(hit.status, 200);
  assert.match(hit.headers["content-type"], /image\/png/);
  assert.equal((await hub.call("GET", "/logo/../package")).status, 404);
  assert.equal(logoUrl({ repoRoot: project.root, storageDir: project.storageDir }, "opencode"), "/logo/opencode");
  assert.equal(existsSync(join(project.root, ".delegator", "logos", "opencode.png")), true);
});

test("a private address is never fetched", async (t) => {
  const project = makeProject(t, { manifest: TEAM });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir, manifest: project.manifest() };
  const url = await rememberLogo(ctx, "ada", {
    manifest: { agents: { ada: { label: "Secret", ide: "codex" } } },
    fetchImpl: site(),
    resolve: async () => [{ address: "127.0.0.1", family: 4 }],
    force: true,
  });
  assert.equal(url, null);
  assert.equal(logoFile(ctx, "ada"), null);
});

test("wide social banners are rejected in favor of square icons, and custom logo URLs work", async (t) => {
  const wide = pngOf(1200, 630);
  const square = pngOf(128, 128);
  assert.equal(isSquareEnough(wide, ".png"), false);
  assert.equal(isSquareEnough(square, ".png"), true);

  const html = `<html>
    <meta property="og:image" content="/banner-1200x630.png">
    <link rel="icon" href="/wide-logo.png">
    <link rel="apple-touch-icon" href="/square-icon.png">
  </html>`;
  const links = iconsIn(html, "https://opencode.ai");
  assert.equal(links.some((u) => u.includes("banner-1200x630")), false, "og:image is skipped");
  assert.equal(links[0], "https://opencode.ai/square-icon.png", "apple-touch-icon ranks before generic icon");

  const project = makeProject(t, { manifest: { ...structuredClone(TEAM), agents: { ...TEAM.agents } } });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir };
  const { manifest } = changeTeam({ ...ctx, change: { members: { opencode: { ide: "codex", label: "OpenCode", owns: [] } } } });

  // Before any logo is downloaded, OpenCode keeps its exact name and hookIde=codex without borrowing Codex's avatar.
  const beforeView = chatView({ ...ctx, manifest, bus: project.bus() });
  const memberBefore = beforeView.team.members.find((m) => m.name === "opencode");
  assert.equal(memberBefore.show, "OpenCode");
  assert.equal(memberBefore.ide, null, "never shows Codex's logo for OpenCode");
  assert.equal(memberBefore.hookIde, "codex", "preserves hook compatibility in editor");

  // Fetch rejects a wide PNG and accepts the square icon.
  const fetched = await rememberLogo({ ...ctx, manifest }, "opencode", {
    manifest,
    resolve,
    force: true,
    fetchImpl: async (url) => {
      const href = String(url);
      if (href.includes("wide-logo")) return { ok: true, status: 200, headers: { get: () => "image/png" }, arrayBuffer: async () => wide };
      if (href.includes("square-icon")) return { ok: true, status: 200, headers: { get: () => "image/png" }, arrayBuffer: async () => square };
      return { ok: true, status: 200, headers: { get: () => "text/html" }, arrayBuffer: async () => Buffer.from(html) };
    },
  });
  assert.equal(fetched, "/logo/opencode");

  // Custom /ui/ asset override via logoSource saves locally and survives offline.
  const updated = changeTeam({ ...ctx, change: { members: { grok: { label: "Grok", logoSource: "/ui/grok.png", owns: [] } } } });
  const grokUrl = await rememberLogo({ ...ctx, manifest: updated.manifest }, "grok", { manifest: updated.manifest });
  assert.equal(grokUrl, "/logo/grok");
  const hub = await startHub(t, project);
  const res = await hub.call("POST", "/api/team/logo", { name: "grok", url: "/ui/grok.png" }, { as: "page" });
  assert.equal(res.status, 200);
  assert.equal(res.json.logo, "/logo/grok");
  const served = await hub.call("GET", "/logo/grok");
  assert.equal(served.status, 200);
  assert.equal(served.headers["cache-control"], "no-cache");
});

test("VSC and VS Code members automatically get the official square VS Code vector logo via ensureTeamLogos", async (t) => {
  const base = {
    ...structuredClone(TEAM),
    agents: {
      antigravity: { role: "builder", branch: "feat/antigravity", owns: ["lib/**"] },
      cursor: { role: "builder", branch: "feat/cursor", owns: ["docs/**"] },
    },
    leadership: { lead: "antigravity", backup: "cursor" },
  };
  const project = makeProject(t, { manifest: base });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir };
  assert.equal(needsTeamLogos(ctx, project.manifest()), false, "built-in shipped IDEs need no extra logo download");

  const { manifest } = changeTeam({
    ...ctx,
    change: {
      members: {
        vsc: { label: "VSC", model: "grok", owns: [] },
      },
      reviewer: "vsc",
    },
  });

  assert.equal(needsTeamLogos(ctx, manifest), true);
  const savedLocal = ensureLocalTeamLogos(ctx, manifest);
  assert.deepEqual(savedLocal, ["vsc"]);
  assert.equal(needsTeamLogos(ctx, manifest), false);
  assert.equal(logoUrl(ctx, "vsc"), "/logo/vsc");

  const savedAll = await ensureTeamLogos(ctx, manifest);
  assert.deepEqual(savedAll, []);

  const view = chatView({ ...ctx, manifest, bus: project.bus() });
  const vsc = view.team.members.find((m) => m.name === "vsc");
  assert.equal(vsc.show, "VSC");
  assert.equal(vsc.logo, "/logo/vsc");

  const hub = await startHub(t, project);
  const hit = await hub.call("GET", "/logo/vsc");
  assert.equal(hit.status, 200);
  assert.match(hit.headers["content-type"], /image\/svg\+xml/);
  assert.match(hit.text, /<svg\b/);
});

test("the original SkyWake mark ships as a bundled square logo and is served with the page", async (t) => {
  const file = join(dirname(fileURLToPath(import.meta.url)), "..", "templates", "ui", "logos", "skywake.svg");
  assert.ok(existsSync(file), "templates/ui/logos/skywake.svg is bundled");
  const svg = readFileSync(file, "utf8");
  assert.match(svg, /viewBox="0 0 24 24"/);
  assert.match(svg, /<title>SkyWake<\/title>/);
  assert.doesNotMatch(svg, /gradient|filter|<script|href="http/i, "flat, self-contained vector mark");
  assert.doesNotMatch(svg, /chatgpt|openai|grok|xai|opensky|nimwing/i, "original art, not a borrowed product logo");

  const project = makeProject(t, { manifest: TEAM });
  const hub = await startHub(t, project);
  const hit = await hub.call("GET", "/ui/logos/skywake.svg");
  assert.equal(hit.status, 200);
  assert.match(hit.headers["content-type"], /image\/svg\+xml/);
  assert.match(hit.text, /<title>SkyWake<\/title>/);
});

test("UP19-01: human avatar caches locally under /logo/human, clears cleanly, never scrapes without URL, and keeps SSRF guard", async (t) => {
  const project = makeProject(t, { manifest: TEAM });
  const ctx = { repoRoot: project.root, storageDir: project.storageDir };

  // Without an explicit logoSource, rememberLogo for human never hits the network.
  let fetches = 0;
  const noFetch = await rememberLogo(ctx, HUMAN, {
    manifest: project.manifest(),
    force: true,
    fetchImpl: async () => {
      fetches++;
      throw new Error("should not fetch");
    },
  });
  assert.equal(noFetch, null);
  assert.equal(fetches, 0, "human without avatar URL never scrapes the web");

  // Local /ui/ asset caches to .delegator/logos/human.svg and serves at /logo/human.
  const { manifest } = changeTeam({ ...ctx, change: { human: { name: "Alex", logoSource: "/ui/mark.svg" } } });
  assert.equal(needsTeamLogos(ctx, manifest), true);
  const local = ensureLocalTeamLogos(ctx, manifest);
  assert.ok(local.includes(HUMAN));
  assert.equal(logoUrl(ctx, HUMAN), "/logo/human");
  assert.ok(logoFile(ctx, HUMAN)?.endsWith("human.svg"));

  const hub = await startHub(t, project);
  const served = await hub.call("GET", "/logo/human");
  assert.equal(served.status, 200);
  assert.match(served.headers["content-type"], /image\/svg\+xml/);
  assert.match(served.text, /<svg\b/);

  // Clearing human logoSource removes the cached file.
  await rememberLogos({ ...ctx, manifest: project.manifest() }, { human: { logoSource: "" } });
  assert.equal(logoUrl(ctx, HUMAN), null);
  assert.equal(logoFile(ctx, HUMAN), null);

  // Explicit https:// avatar is fetched with SSRF check intact.
  const saved = await rememberLogo(ctx, HUMAN, {
    manifest: project.manifest(),
    logoSource: "https://example.com/avatar.png",
    force: true,
    fetchImpl: site({ image: pngOf(128, 128) }),
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  assert.equal(saved, "/logo/human");
  assert.equal(clearLogo(ctx, HUMAN), true);
  assert.equal(logoUrl(ctx, HUMAN), null);

  const blocked = await rememberLogo(ctx, HUMAN, {
    manifest: project.manifest(),
    logoSource: "https://127.0.0.1/avatar.png",
    force: true,
    fetchImpl: site({ image: pngOf(128, 128) }),
  });
  assert.equal(blocked, null, "private IP avatar URL is still refused");
});
