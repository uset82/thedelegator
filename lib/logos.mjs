/**
 * The logo of an IDE, from its official website or icon catalog, kept on this PC.
 *
 * The page only shows files from here, so a fetched logo is saved under
 * `.delegator/logos/` and served from there. Wide social preview banners are
 * skipped in favour of square icons. A shipped logo stays when the name is the
 * IDE's own unless a custom logo URL is given.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureGitExcluded, keepOutOfGit, stateDir } from "./store.mjs";
import { HUMAN, IDES, displayName, humanOf, ideOf } from "./team.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_DIR = resolve(HERE, "..", "templates", "ui");
const MOST_BYTES = 512_000;
const WAIT_MS = 6000;
const MIN_RATIO = 0.74;
const MAX_RATIO = 1.35;

const TYPES = {
  "image/svg+xml": ".svg",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/x-icon": ".ico",
  "image/vnd.microsoft.icon": ".ico",
};

/** Official sites for products people add by name. */
export const OFFICIAL = Object.freeze({
  opencode: "https://opencode.ai",
  vsc: "https://code.visualstudio.com",
  vscode: "https://code.visualstudio.com",
  visualstudiocode: "https://code.visualstudio.com",
  grok: "https://grok.com",
  xai: "https://x.ai",
  cursor: "https://cursor.com",
  claude: "https://claude.ai",
  claudecode: "https://claude.ai",
  anthropic: "https://www.anthropic.com",
  codex: "https://openai.com",
  openai: "https://openai.com",
  chatgpt: "https://chatgpt.com",
  antigravity: "https://antigravity.google",
  gemini: "https://gemini.google.com",
  deepseek: "https://www.deepseek.com",
  windsurf: "https://windsurf.com",
  codeium: "https://codeium.com",
  cline: "https://cline.bot",
  roo: "https://roocode.com",
  roocode: "https://roocode.com",
  aider: "https://aider.chat",
  copilot: "https://github.com/features/copilot",
  github: "https://github.com",
  zcode: "https://zcode.ai",
  workbuddy: "https://www.workbuddy.ai",
  codebuddy: "https://www.workbuddy.ai",
  trae: "https://www.trae.ai",
  kiro: "https://kiro.dev",
  zed: "https://zed.dev",
  continue: "https://www.continue.dev",
  replit: "https://replit.com",
  bolt: "https://bolt.new",
  lovable: "https://lovable.dev",
  v0: "https://v0.dev",
  void: "https://voideditor.com",
  pearai: "https://trypear.ai",
  tabnine: "https://www.tabnine.com",
  cody: "https://sourcegraph.com",
  sourcegraph: "https://sourcegraph.com",
  qwen: "https://chat.qwen.ai",
  mistral: "https://mistral.ai",
  perplexity: "https://www.perplexity.ai",
  llama: "https://www.llama.com",
});

/** Square vector slugs in Simple Icons (jsDelivr CDN). */
const SIMPLE_ICONS = Object.freeze({
  claude: "anthropic",
  claudecode: "anthropic",
  anthropic: "anthropic",
  codex: "openai",
  openai: "openai",
  chatgpt: "openai",
  gemini: "googlegemini",
  copilot: "githubcopilot",
  github: "github",
  cursor: "cursor",
  zed: "zedindustries",
  replit: "replit",
  windsurf: "windsurf",
  codeium: "codeium",
  cody: "sourcegraph",
  sourcegraph: "sourcegraph",
  mistral: "mistralai",
  perplexity: "perplexity",
  xai: "x",
  llama: "meta",
});

/** GitHub organizations whose avatars are clean square logos. */
const GITHUB_ORGS = Object.freeze({
  opencode: "opencode-ai",
  vsc: "microsoft",
  vscode: "microsoft",
  visualstudiocode: "microsoft",
  cline: "cline",
  roo: "RooCodeInc",
  roocode: "RooCodeInc",
  aider: "Aider-AI",
  continue: "continuedev",
  zed: "zed-industries",
  void: "voideditor",
  deepseek: "deepseek-ai",
  grok: "xai-org",
  xai: "xai-org",
  anthropic: "anthropics",
  openai: "openai",
});

const logosDir = (ctx) => join(stateDir(ctx), "logos");
const slug = (name) => String(name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const fileId = (name) => String(name ?? "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

export function logoFile(ctx, name) {
  const id = fileId(name);
  if (!id) return null;
  const dir = logosDir(ctx);
  if (!existsSync(dir)) return null;
  const hit = readdirSync(dir).find((f) => f.startsWith(`${id}.`));
  return hit ? join(dir, hit) : null;
}

export function logoUrl(ctx, name) {
  return logoFile(ctx, name) ? `/logo/${fileId(name)}` : null;
}

/** Remove any cached logo file for `name` (e.g. when clearing a custom human avatar). */
export function clearLogo(ctx, name) {
  const id = fileId(name);
  if (!id) return false;
  const dir = logosDir(ctx);
  if (!existsSync(dir)) return false;
  let removed = false;
  for (const old of readdirSync(dir)) {
    if (old.startsWith(`${id}.`)) {
      rmSync(join(dir, old), { force: true });
      removed = true;
    }
  }
  return removed;
}

function saveLogo(ctx, name, ext, buf) {
  const dir = logosDir(ctx);
  const id = fileId(name);
  mkdirSync(dir, { recursive: true });
  for (const old of readdirSync(dir)) {
    if (old.startsWith(`${id}.`)) rmSync(join(dir, old), { force: true });
  }
  writeFileSync(join(dir, `${id}${ext}`), buf);
  keepOutOfGit(stateDir(ctx));
  if (ctx.repoRoot) ensureGitExcluded(ctx.repoRoot);
  return `/logo/${id}`;
}

const BUNDLED_ALIASES = Object.freeze({
  vsc: "vscode",
  vscode: "vscode",
  visualstudiocode: "vscode",
  grok: "grok",
  deepseek: "dsh",
  dsh: "dsh",
  workbuddy: "workbuddy",
  codebuddy: "workbuddy",
  zcode: "zcode",
  cursor: "cursor",
  antigravity: "antigravity",
  agy: "antigravity",
  claude: "claude_code",
  claudecode: "claude_code",
  codex: "codex",
});

function bundledAsset(key) {
  if (!key) return null;
  const mapped = BUNDLED_ALIASES[key] ?? key;
  const candidates = [
    join(UI_DIR, "logos", `${mapped}.svg`),
    join(UI_DIR, `${mapped}.svg`),
    join(UI_DIR, `${mapped}.png`),
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

function copyLocalAsset(ctx, name, relPath) {
  const cleanRel = String(relPath ?? "").replace(/^\/ui\//, "");
  if (!cleanRel || cleanRel.includes("..") || !/^[\w./-]+$/.test(cleanRel)) return null;
  const abs = resolve(UI_DIR, cleanRel);
  if (!abs.startsWith(UI_DIR) || !existsSync(abs)) return null;
  const ext = extname(abs).toLowerCase();
  if (!Object.values(TYPES).includes(ext)) return null;
  const dir = logosDir(ctx);
  const id = fileId(name);
  mkdirSync(dir, { recursive: true });
  for (const old of readdirSync(dir)) {
    if (old.startsWith(`${id}.`)) rmSync(join(dir, old), { force: true });
  }
  copyFileSync(abs, join(dir, `${id}${ext}`));
  keepOutOfGit(stateDir(ctx));
  if (ctx.repoRoot) ensureGitExcluded(ctx.repoRoot);
  return `/logo/${id}`;
}

function privateIp(ip) {
  if (!ip) return true;
  if (ip === "::1" || ip === "0.0.0.0") return true;
  if (ip.startsWith("127.") || ip.startsWith("10.") || ip.startsWith("192.168.") || ip.startsWith("169.254.") || ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80:")) return true;
  const m = /^172\.(\d+)\./.exec(ip);
  return Boolean(m && Number(m[1]) >= 16 && Number(m[1]) <= 31);
}

async function allowedHost(hostname, resolveHost = lookup) {
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) return false;
  if (isIP(hostname)) return !privateIp(hostname);
  try {
    const found = await resolveHost(hostname, { all: true });
    return found.length > 0 && found.every((a) => !privateIp(a.address));
  } catch {
    return false;
  }
}

async function get(url, { fetchImpl = fetch, resolve: resolveHost = lookup, hops = 0 } = {}) {
  let current = url;
  for (let n = 0; n <= 3; n++) {
    const parsed = new URL(current);
    if (parsed.protocol !== "https:") throw new Error("Only https.");
    if (!(await allowedHost(parsed.hostname, resolveHost))) throw new Error("That host isn't allowed.");
    const res = await fetchImpl(current, { redirect: "manual", signal: AbortSignal.timeout(WAIT_MS), headers: { Accept: "text/html,image/*;q=0.9,*/*;q=0.1" } });
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get("location");
      if (!next || hops + n >= 3) throw new Error("Too many redirects.");
      current = new URL(next, current).href;
      continue;
    }
    if (!res.ok) throw new Error(`The site answered ${res.status}.`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MOST_BYTES) throw new Error("That file is too large.");
    return { url: current, type: String(res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase(), buf };
  }
  throw new Error("Too many redirects.");
}

/** Measure image dimensions from binary header or SVG attributes; returns null if unreadable/stub. */
export function imageDimensions(buf, ext) {
  if (!buf || buf.length < 16) return null;
  if (ext === ".png" && buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (ext === ".gif" && buf.length >= 10 && buf.subarray(0, 3).toString("ascii") === "GIF") {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if ((ext === ".jpg" || ext === ".jpeg") && buf[0] === 0xff && buf[1] === 0xd8) {
    for (let i = 2; i + 8 < buf.length; ) {
      if (buf[i] !== 0xff) break;
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      if (marker >= 0xc0 && marker <= 0xc3 && i + 8 < buf.length) {
        const height = buf.readUInt16BE(i + 5);
        const width = buf.readUInt16BE(i + 7);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      i += 2 + len;
    }
  }
  if (ext === ".webp" && buf.length >= 30 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X") {
      const width = 1 + buf.readUIntLE(24, 3);
      const height = 1 + buf.readUIntLE(27, 3);
      return { width, height };
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }
  if (ext === ".svg") {
    const head = buf.subarray(0, 2048).toString("utf8");
    const vb = /viewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i.exec(head);
    if (vb) {
      const width = Number(vb[1]);
      const height = Number(vb[2]);
      if (width > 0 && height > 0) return { width, height };
    }
    const w = /\bwidth\s*=\s*["']([\d.]+)/i.exec(head);
    const h = /\bheight\s*=\s*["']([\d.]+)/i.exec(head);
    if (w && h) {
      const width = Number(w[1]);
      const height = Number(h[1]);
      if (width > 0 && height > 0) return { width, height };
    }
  }
  return null;
}

/** Reject wide banners (e.g. 1200x630 social cards) so IDE avatars stay crisp and square. */
export function isSquareEnough(buf, ext) {
  const dims = imageDimensions(buf, ext);
  if (!dims) return true;
  const ratio = dims.width / dims.height;
  return ratio >= MIN_RATIO && ratio <= MAX_RATIO;
}

/** Extract square icon links from an HTML document, skipping wide og:image banners. */
export function iconsIn(html, base) {
  const ranked = [];
  const add = (href, priority) => {
    if (!href) return;
    try {
      ranked.push({ url: new URL(href, base).href, priority });
    } catch {}
  };
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    const rel = /\brel\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]?.toLowerCase() ?? "";
    if (!/(?:apple-touch-icon|icon|shortcut icon)/.test(rel)) continue;
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    const type = /\btype\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]?.toLowerCase() ?? "";
    const priority = type.includes("svg") || /\.svg(?:$|\?)/i.test(href ?? "") ? 0 : rel.includes("apple-touch-icon") ? 1 : 2;
    add(href, priority);
  }
  add("/favicon.svg", 3);
  add("/apple-touch-icon.png", 4);
  add("/favicon.ico", 5);
  ranked.sort((a, b) => a.priority - b.priority);
  return [...new Set(ranked.map((r) => r.url))];
}

function extOf(type, url) {
  if (TYPES[type]) return TYPES[type];
  const path = new URL(url).pathname.toLowerCase();
  if (path.endsWith(".svg")) return ".svg";
  if (path.endsWith(".png")) return ".png";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return ".jpg";
  if (path.endsWith(".webp")) return ".webp";
  if (path.endsWith(".ico")) return ".ico";
  if (path.endsWith(".gif")) return ".gif";
  return null;
}

async function tryImage(ctx, name, href, opts, { requireSquare = true } = {}) {
  try {
    const img = await get(href, opts);
    const ext = extOf(img.type, img.url);
    if (!ext || img.buf.length < 16) return null;
    if (ext === ".svg" && !img.buf.toString("utf8", 0, 512).includes("<svg")) return null;
    if (requireSquare && !isSquareEnough(img.buf, ext)) return null;
    return saveLogo(ctx, name, ext, img.buf);
  } catch {
    return null;
  }
}

async function siteFor(name, opts) {
  const key = slug(name);
  if (!key) return null;
  if (OFFICIAL[key]) return OFFICIAL[key];
  for (const host of [`https://${key}.ai`, `https://${key}.com`, `https://www.${key}.com`, `https://${key}.dev`, `https://${key}.app`]) {
    try {
      await get(host, opts);
      return host;
    } catch {}
  }
  return null;
}

function catalogUrlsFor(key) {
  const urls = [];
  if (SIMPLE_ICONS[key]) urls.push(`https://cdn.jsdelivr.net/npm/simple-icons@latest/icons/${SIMPLE_ICONS[key]}.svg`);
  if (GITHUB_ORGS[key]) urls.push(`https://github.com/${GITHUB_ORGS[key]}.png?size=128`);
  return urls;
}

function shippedFor(name, manifest) {
  const cfg = manifest?.agents?.[name] ?? {};
  const ide = ideOf(name, cfg);
  if (!ide || !existsSync(join(UI_DIR, "logos", `${ide}.svg`))) return false;
  const customLabel = typeof cfg.label === "string" && cfg.label.trim() && slug(cfg.label) !== slug(IDES[ide].label);
  return !customLabel;
}

function tryBundledFor(ctx, name, manifest, { force = false } = {}) {
  const shown = displayName(name, manifest);
  const keys = [...new Set([slug(shown), slug(name)].filter(Boolean))];
  for (const k of keys) {
    const local = bundledAsset(k);
    if (local && (force || !shippedFor(name, manifest))) {
      return saveLogo(ctx, name, extname(local).toLowerCase(), readFileSync(local));
    }
  }
  return null;
}

/**
 * Look up the official square logo for this member and save it under `.delegator/logos/`.
 * Priority: explicit `logoSource` -> official site square icon -> Simple Icons / GitHub catalog -> bundled asset.
 * A shipped logo stays when the name is the IDE's own and no custom logoSource is set.
 */
export async function rememberLogo(
  ctx,
  name,
  { manifest = ctx.manifest ?? {}, fetchImpl = fetch, resolve: resolveHost = lookup, force = false, logoSource = undefined } = {},
) {
  const isHuman = String(name ?? "").trim().toLowerCase() === HUMAN;
  const cfg = isHuman ? humanOf(manifest) : (manifest.agents?.[name] ?? {});
  const explicit = typeof logoSource === "string" ? logoSource.trim() : String(cfg.logoSource ?? "").trim();

  if (isHuman && !explicit) {
    if (logoSource === "" || !cfg.logoSource) clearLogo(ctx, HUMAN);
    return null;
  }

  // Local /ui/ asset override works offline too.
  if (explicit.startsWith("/ui/")) return copyLocalAsset(ctx, isHuman ? HUMAN : name, explicit);

  const allowNet = force || (process.env.DELEGATOR_LOGO_FETCH !== "0" && !process.env.NODE_TEST_CONTEXT);

  // Explicit https:// logo override takes priority whenever set.
  if (explicit) {
    if (!allowNet && !force) return logoUrl(ctx, isHuman ? HUMAN : name);
    return tryImage(ctx, isHuman ? HUMAN : name, explicit, { fetchImpl, resolve: resolveHost }, { requireSquare: false });
  }

  const shown = displayName(name, manifest);
  const keys = [...new Set([slug(shown), slug(name)].filter(Boolean))];

  if (!force && shippedFor(name, manifest)) return null;

  // Instantaneous local vector/PNG match (e.g. vscode.svg for VSC, grok.png for Grok) when no custom fetch mock is injected.
  if (fetchImpl === fetch) {
    const bundled = tryBundledFor(ctx, name, manifest, { force });
    if (bundled) return bundled;
  }

  // Bundled local fallback when network is disabled.
  if (!allowNet) {
    return tryBundledFor(ctx, name, manifest, { force }) ?? logoUrl(ctx, name);
  }

  const opts = { fetchImpl, resolve: resolveHost };

  // 1. Official website square icon (SVG / apple-touch-icon / favicon).
  const site = (await siteFor(shown, opts)) ?? (await siteFor(name, opts));
  if (site) {
    try {
      const page = await get(site, opts);
      const html = page.type.includes("html") || page.buf.subarray(0, 32).toString("utf8").includes("<") ? page.buf.toString("utf8") : "";
      const tries = html ? iconsIn(html, page.url) : [page.url];
      for (const href of tries) {
        try {
          const img = href === page.url && !html ? page : await get(href, opts);
          const ext = extOf(img.type, img.url);
          if (!ext || img.buf.length < 16) continue;
          if (ext === ".svg" && !img.buf.toString("utf8", 0, 512).includes("<svg")) continue;
          if (!isSquareEnough(img.buf, ext)) continue;
          return saveLogo(ctx, name, ext, img.buf);
        } catch {}
      }
    } catch {}
  }

  // 2. Icon catalogs (Simple Icons vector SVG & GitHub org square avatar).
  for (const k of keys) {
    for (const href of catalogUrlsFor(k)) {
      const saved = await tryImage(ctx, name, href, opts, { requireSquare: true });
      if (saved) return saved;
    }
  }

  // 3. Bundled package asset (e.g. templates/ui/logos/vscode.svg or templates/ui/grok.png).
  const bundled = tryBundledFor(ctx, name, manifest, { force: true });
  if (bundled) return bundled;

  return null;
}

/** True when at least one team member (or configured human avatar) has neither a built-in shipped logo nor a saved .delegator/logos file. */
export function needsTeamLogos(ctx, manifest = ctx?.manifest ?? {}) {
  const agents = manifest?.agents ?? {};
  for (const name of Object.keys(agents)) {
    if (logoFile(ctx, name)) continue;
    const explicit = String(agents[name]?.logoSource ?? "").trim();
    if (explicit || !shippedFor(name, manifest)) return true;
  }
  const humanAvatar = humanOf(manifest).logoSource;
  if (humanAvatar && !logoFile(ctx, HUMAN)) return true;
  return false;
}

/** Synchronously populate bundled/local /ui/ logos (like VSC -> vscode.svg or local human avatar) with zero network latency. */
export function ensureLocalTeamLogos(ctx, manifest = ctx?.manifest ?? {}) {
  const agents = manifest?.agents ?? {};
  const saved = [];
  for (const name of Object.keys(agents)) {
    if (logoFile(ctx, name)) continue;
    const explicit = String(agents[name]?.logoSource ?? "").trim();
    if (explicit.startsWith("/ui/")) {
      if (copyLocalAsset(ctx, name, explicit)) saved.push(name);
      continue;
    }
    if (explicit) continue;
    if (shippedFor(name, manifest)) continue;
    if (tryBundledFor(ctx, name, manifest)) saved.push(name);
  }
  const humanAvatar = humanOf(manifest).logoSource;
  if (!humanAvatar) {
    clearLogo(ctx, HUMAN);
  } else if (humanAvatar.startsWith("/ui/") && !logoFile(ctx, HUMAN)) {
    if (copyLocalAsset(ctx, HUMAN, humanAvatar)) saved.push(HUMAN);
  }
  return saved;
}

/** Ensure every team member (and configured human avatar) missing a logo gets its cached image. */
export async function ensureTeamLogos(ctx, manifest = ctx?.manifest ?? {}, opts = {}) {
  const agents = manifest?.agents ?? {};
  const saved = [...(opts.force ? [] : ensureLocalTeamLogos(ctx, manifest))];
  for (const name of Object.keys(agents)) {
    if (!opts.force && logoFile(ctx, name)) continue;
    const cfg = agents[name] ?? {};
    const explicit = typeof cfg.logoSource === "string" && cfg.logoSource.trim() ? cfg.logoSource.trim() : undefined;
    if (!opts.force && !explicit && shippedFor(name, manifest)) continue;
    const url = await rememberLogo({ ...ctx, manifest }, name, {
      ...opts,
      manifest,
      ...(explicit ? { logoSource: explicit } : {}),
    });
    if (url && !saved.includes(name)) saved.push(name);
  }
  const humanAvatar = humanOf(manifest).logoSource;
  if (humanAvatar && (opts.force || !logoFile(ctx, HUMAN))) {
    const url = await rememberLogo({ ...ctx, manifest }, HUMAN, { ...opts, manifest, logoSource: humanAvatar });
    if (url && !saved.includes(HUMAN)) saved.push(HUMAN);
  }
  return saved;
}

export async function rememberLogos(ctx, change, opts = {}) {
  const names = Object.keys(change?.members ?? {}).filter((n) => !change.members[n]?.remove);
  const done = [];
  for (const name of names) {
    const patch = change.members[name] ?? {};
    const explicit = typeof patch.logoSource === "string" ? patch.logoSource.trim() : undefined;
    const shouldRefresh = Boolean(opts.force || explicit !== undefined || patch.label !== undefined || !logoFile(ctx, name));
    if (!shouldRefresh) continue;
    const url = await rememberLogo(ctx, name, { ...opts, manifest: ctx.manifest ?? opts.manifest, ...(explicit ? { logoSource: explicit } : {}) });
    if (url) done.push(name);
  }
  if (change && Object.prototype.hasOwnProperty.call(change, "human")) {
    const patch = change.human === null ? { logoSource: "" } : (change.human ?? {});
    const hasSrc = Object.prototype.hasOwnProperty.call(patch, "logoSource") || Object.prototype.hasOwnProperty.call(patch, "avatar");
    if (hasSrc || opts.force) {
      const raw = Object.prototype.hasOwnProperty.call(patch, "logoSource") ? patch.logoSource : patch.avatar;
      const explicit = typeof raw === "string" ? raw.trim() : "";
      if (!explicit) {
        if (clearLogo(ctx, HUMAN)) done.push(HUMAN);
      } else {
        const url = await rememberLogo(ctx, HUMAN, { ...opts, manifest: ctx.manifest ?? opts.manifest, logoSource: explicit, force: true });
        if (url) done.push(HUMAN);
      }
    }
  }
  return done;
}

export function logoType(file) {
  const ext = file.slice(file.lastIndexOf(".")).toLowerCase();
  return { ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".ico": "image/x-icon" }[ext] ?? "application/octet-stream";
}
