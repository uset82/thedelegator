/**
 * Your page: its files, what it shows, and what you can do on it.
 *
 * The hub asks this first for every request and goes on with its older routes
 * when it answers false. Reading is open to programs on this PC. Writing is
 * for the page alone: there you are always yourself, and no program can sign
 * for you. Programs use the delegator_* tools.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { clearLogo, ensureLocalTeamLogos, ensureTeamLogos, logoFile, logoType, logoUrl, needsTeamLogos, rememberLogo, rememberLogos } from "./logos.mjs";
import { loadPlans, markPhase, planForecast } from "./plans.mjs";
import { localDir, projectUsage } from "./project-usage.mjs";
import { syncPromptFiles } from "./prompts.mjs";
import { resolveTelemetryDir } from "./telemetry.mjs";
import { usageDir } from "./usage.mjs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { changesOf, commitOf, folderOf, buildRepoAttachments, isExcludedRepoPath, readRepoImagePreview, searchProjectAttachments } from "./changes.mjs";
import { bootstrapProject, listSwarms, readProjectBlueprintView } from "./bootstrap.mjs";
import { cachedReaEngineStatus, reaEngineStatus } from "./rea-engine.mjs";
import { EVERYONE, cancelRequest, findMessage, markChatRead, mentionsIn, postMessage, readReceivers, routeMessage, teamNow } from "./chat.mjs";
import { chatView, findMessages, forYou } from "./chat-view.mjs";
import { detailsView, messagesOf } from "./details.mjs";
import { assignmentStates, resolveAssignmentRequest } from "./assignments.mjs";
import { allowAsked, decideCase, release, switchControl, withdraw } from "./guidance.mjs";
import { previewIntegration, readIntegrationTarget, setIntegrationTarget } from "./integration.mjs";
import { answerMeans } from "./permissions.mjs";
import { assignmentFromMessage, receiptsDir } from "./receipts.mjs";
import { connectionDiagnostics, connections, findRea, setupCommand } from "./real-tools.mjs";
import { stateDir, watchFolder } from "./store.mjs";
import { readWindows } from "./presence.mjs";
import { HUMAN, IDES, acceptTeamFile, changeTeam, findMember, humanOf, isHumanAlias, isYourPage, keepApprovedTeam, loadTeam, memberNames, parseHumanLeadershipDirective, teamHistory, undoTeamChange } from "./team.mjs";
import { answerProposal } from "./takeover.mjs";
import { ownSkywakeOn, readConsent, readWakeMode, setOwnSkywake, setWakeMode } from "./consent.mjs";
import { pulseIdleAgents } from "./supervisor.mjs";
import { askFirstWaits, taskIdOf } from "./threads.mjs";
import {
  canWake,
  formatWakeSummary,
  lastWakeTierOf,
  readWakeRecord,
  skywakeEngineStatus,
  stopSkywakeFlight,
  verifyPendingWakes,
  wake,
  wakeFlights,
} from "./wake.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const UI = join(HERE, "..", "templates", "ui");

/** Newest change time under lib/**, remembering what code this hub loaded at start. */
function newestCodeMtime(dir = HERE) {
  let newest = 0;
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return newest;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const inside = newestCodeMtime(path);
      if (inside > newest) newest = inside;
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      try {
        const t = statSync(path).mtimeMs;
        if (t > newest) newest = t;
      } catch {}
    }
  }
  return newest;
}
const HUB_CODE_LOADED_AT = newestCodeMtime();
let hubOldCheckedAt = 0;
let hubOldValue = false;
/** True when the folder holds newer lib code than the hub loaded; checked at most every 30 seconds. */
function hubIsOld(now = Date.now()) {
  if (hubOldCheckedAt && now - hubOldCheckedAt < 30_000) return hubOldValue;
  hubOldCheckedAt = now;
  hubOldValue = newestCodeMtime() > HUB_CODE_LOADED_AT;
  return hubOldValue;
}
async function skywakeEngineForPage(opts = {}) {
  const status = await skywakeEngineStatus(opts);
  return { ...(status ?? {}), hubIsOld: hubIsOld() };
}

/** The honest last-wake fields each member shows, or null when there was no wake. */
function lastWakeView(rec) {
  if (!rec || !rec.state) return null;
  return {
    state: rec.state,
    reason: rec.reason ?? null,
    reasonSay: rec.reasonSay ?? null,
    way: rec.way ?? null,
    pc: rec.pc ?? null,
    system: rec.system ?? null,
    pointerFlown: Boolean(rec.pointerFlown),
    at: rec.at ?? rec.sentAt ?? null,
    nextTryAt: rec.nextTryAt ?? null,
    detail: rec.detail ?? null,
    until: rec.until ?? null,
  };
}
const TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
};
/** Only files that belong to the page, by name. */
const PAGE_FILE = /^(?:[\w-]+\.(?:js|css|svg|txt)|fonts\/[\w-]+\.woff2|logos\/[\w-]+\.svg)$/;
/** Nothing from elsewhere, and no script or style inside the text of a page. */
const PAGE_RULES = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const MOST_BODY = 300_000;

class Refused extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

function sendFile(res, file, headers = {}) {
  if (!existsSync(file)) return send(res, 404, { error: "There is no such file." });
  const type = extname(file);
  const lasts = type === ".woff2" || /[\\/]templates[\\/]ui[\\/]logos[\\/]/.test(file);
  res.writeHead(200, { "Content-Type": TYPES[type] ?? logoType(file), "Cache-Control": lasts ? "public, max-age=86400" : "no-cache", ...headers });
  res.end(readFileSync(file));
}

function readBody(req) {
  return new Promise((done, fail) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      // The rest is let go, not cut off: a closed line would never bring the reason to the page.
      if (text.length <= MOST_BODY) text += chunk;
      if (text.length > MOST_BODY) fail(new Refused(413, "That is too much text for one message. Put it in a file and name the file."));
    });
    req.on("error", fail);
    req.on("end", () => {
      try {
        const body = JSON.parse(text || "{}");
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
        done(body);
      } catch {
        fail(new Refused(400, "That isn't readable."));
      }
    });
  });
}

// ── what you can do ──────────────────────────────────────────────────────────

function openAskFirstWaits(ctx) {
  const work = assignmentStates({
    repoRoot: ctx.repoRoot,
    storageDir: ctx.storageDir,
    manifest: ctx.manifest,
    messages: ctx.bus.messages,
  });
  return askFirstWaits(ctx.bus.messages, { ...teamNow(ctx.manifest, ctx), work });
}

function assertSingleAskFirstTarget(ctx, { text, chat, to, replyTo }) {
  const room = String(chat ?? "").trim().toLowerCase();
  const listed = Array.isArray(to) ? to : to ? [to] : [];
  const given = listed.length ? readReceivers(listed, ctx.manifest, ctx) : null;
  const named = mentionsIn(String(text ?? ""), ctx.manifest, ctx);
  if (given?.all || named.all) throw new Refused(400, "Ask me first works with one IDE. Name one.");

  if (room && room !== EVERYONE && room !== HUMAN && !isHumanAlias(room, ctx.manifest)) {
    const member = findMember(room, ctx.manifest);
    if (!member) throw new Refused(400, `There is no chat with "${chat}".`);
    const extras = [...new Set([...(given?.names ?? []), ...named.names])].filter((n) => n !== HUMAN && n !== member);
    if (extras.length) throw new Refused(400, "Ask me first works with one IDE. Name one.");
    return member;
  }

  const targets = [...new Set([...(given?.names ?? []), ...named.names])].filter((n) => n !== HUMAN);
  if (!targets.length && replyTo) {
    const orig = findMessage(ctx.bus.messages, replyTo);
    const origMember = orig ? findMember(orig.sender, ctx.manifest) : null;
    if (origMember) targets.push(origMember);
  }
  if (targets.length !== 1) throw new Refused(400, "Ask me first works with one IDE. Name one.");
  return targets[0];
}

/** A task of its own for one IDE, with receipts. */
async function giveTask(ctx, { text, to, files, askFirst = false }) {
  const list = Array.isArray(to) ? to.filter(Boolean) : to ? [to] : [];
  if (askFirst && list.length !== 1) throw new Refused(400, "Ask me first works with one IDE. Name one.");
  const who = findMember(list[0], ctx.manifest);
  if (!who) throw new Refused(400, askFirst ? "Ask me first works with one IDE. Name one." : "Say which IDE gets the task: name one with @.");
  const rawList = (Array.isArray(files) ? files : files ? [files] : []).slice(0, 20);
  const existingPaths = [];
  const plannedNewPaths = [];
  for (const raw of rawList) {
    const asked = typeof raw === "string" ? raw.trim().replace(/^\/+/, "").replace(/\/+$/, "") : "";
    if (!asked || isExcludedRepoPath(asked)) throw new Refused(400, `There is no project file or folder "${raw}".`);
    if (existsSync(join(ctx.repoRoot, asked))) existingPaths.push(asked);
    else plannedNewPaths.push(asked);
  }
  const attachments = existingPaths.length ? await buildRepoAttachments(ctx, existingPaths) : [];
  const names = [
    ...attachments.map((a) => (a.kind === "folder" ? `${a.path}/ (${a.fileCount} files)` : a.path)),
    ...plannedNewPaths,
  ];
  const content = `${String(text ?? "").trim()}${names.length ? `\n\nFiles: ${names.join(", ")}` : ""}`;
  const { message, assignment } = routeMessage(
    ctx,
    { type: "task_assign", receiver: who, content, ...(askFirst ? { askFirst: true } : {}), ...(attachments.length ? { attachments } : {}) },
    { by: "page" },
  );
  return { id: message?.id ?? assignment.assignmentId, taskId: assignment.taskId, to: [who] };
}

/** You can accept anything, or say what should change. */
function decide(ctx, { id, accept, text }) {
  const delivery = ctx.bus.messages.find((m) => m.id === String(id));
  if (!delivery) throw new Refused(404, "That delivery isn't there any more.");
  const words = String(text ?? "").trim();
  if (!accept && !words) throw new Refused(400, "Write what should change, so it knows what to do.");
  const task = assignmentFromMessage(ctx.bus.messages.find((m) => m.id === delivery.metadata?.assignmentId) ?? null);
  const { message } = routeMessage(
    ctx,
    { type: "review_decision", receiver: delivery.sender, taskId: task?.taskId ?? taskIdOf(delivery), deliveryId: delivery.id, assignmentId: delivery.metadata?.assignmentId, verdict: accept ? "accepted" : "changes_requested", content: words || "Approved." },
    { by: "page" },
  );
  return { id: message?.id ?? null };
}

function changeYourTeam(ctx, body) {
  const at = { repoRoot: ctx.repoRoot, storageDir: ctx.storageDir, via: "page", bus: ctx.bus };
  if (body.file === "accept") return acceptTeamFile(at);
  if (body.file === "keep") return { manifest: keepApprovedTeam(at), changed: [] };
  if (body.undo) return undoTeamChange(at);
  if (body.proposal) return answerProposal({ ...at, id: body.proposal, accept: Boolean(body.accept), yours: true });
  if (body.change && typeof body.change === "object") return changeTeam({ ...at, change: body.change });
  throw new Refused(400, "Nothing to change was named.");
}

/** What the Team screen shows besides the team: which tools each IDE has, and what can be undone. */
function teamExtras(ctx) {
  const rea = findRea({ repoRoot: ctx.repoRoot });
  const has = connections(ctx.manifest, { repoRoot: ctx.repoRoot });
  // Read the windows once: the diagnostics ask for them member by member.
  const diagnostics = connectionDiagnostics(ctx.manifest, { repoRoot: ctx.repoRoot, presence: readWindows(ctx) });
  const consent = readConsent(ctx);
  const history = teamHistory(ctx);
  const undone = new Set(history.map((h) => h.undoes).filter(Boolean));
  const last = history.filter((h) => !h.undoes && !undone.has(h.id)).at(-1);
  return {
    ides: Object.entries(IDES).map(([id, { label }]) => ({ id, label })),
    human: { ...humanOf(ctx.manifest), logo: logoUrl(ctx, HUMAN) },
    rea: rea ? { version: rea.version } : null,
    skywakeFlights: wakeFlights(ctx).now,
    tools: Object.fromEntries(
      memberNames(ctx.manifest).map((n) => {
        const rec = readWakeRecord(ctx, n);
        return [
          n,
          {
            rea: has[n]?.rea ?? null,
            add: rea && has[n]?.ide && has[n].rea === false ? setupCommand(rea, has[n].ide) : null,
            wake: canWake(ctx, n),
            wakeMode: readWakeMode(consent, n),
            lastWake: formatWakeSummary(rec),
            lastWakeTier: lastWakeTierOf(rec),
            connection: diagnostics[n] ?? null,
          },
        ];
      }),
    ),
    diagnostics,
    integration: readIntegrationTarget(ctx, ctx.manifest),
    undo: last ? { said: forYou(last.said.join(" ")), at: last.at } : null,
  };
}

// The usage ledger reads the IDEs' big usage logs on every page refresh. Its
// answer only changes when one of its inputs does, so keep it under a
// fingerprint of them; a new sample, receipt or message asks again at once.
const USAGE_KEPT_MS = 60_000;
const usageKept = new Map();

function fileStamps(dir) {
  try {
    return readdirSync(dir)
      .sort()
      .map((name) => {
        try {
          const s = statSync(join(dir, name));
          return `${name}:${s.isFile() ? s.size : "d"}:${s.mtimeMs}`;
        } catch {
          return `${name}:-`;
        }
      })
      .join("|");
  } catch {
    return "-";
  }
}

function usageFingerprint(ctx, startedAt) {
  const msgs = ctx.bus?.messages ?? [];
  const last = msgs.at(-1);
  const state = stateDir(ctx);
  const devices = join(state, "devices");
  let zcode = "-";
  try {
    const s = statSync(join(state, "zcode.json"));
    zcode = `${s.size}:${s.mtimeMs}`;
  } catch {}
  return [
    ctx.repoRoot,
    ctx.storageDir ?? "",
    startedAt ?? "",
    String(ctx.manifest?.project ?? ""),
    Object.keys(ctx.manifest?.agents ?? {}).sort().join(","),
    msgs.length,
    last?.id ?? "",
    last?.timestamp ?? "",
    fileStamps(usageDir(ctx)),
    fileStamps(localDir(ctx)),
    fileStamps(resolveTelemetryDir(ctx.repoRoot, ctx.storageDir ?? null)),
    fileStamps(receiptsDir(ctx)),
    fileStamps(devices),
    fileStamps(join(devices, "identity")),
    zcode,
  ].join("\u0000");
}

/** Token usage scoped to the active plan wave when plans exist, with honest "none" fallback. */
function planUsageFor(ctx) {
  let startedAt = null;
  try {
    startedAt = planForecast({ plans: loadPlans(ctx), manifest: ctx.manifest }).startedAt ?? null;
  } catch {
    startedAt = null;
  }
  const key = usageFingerprint(ctx, startedAt);
  const now = Date.now();
  const kept = usageKept.get(key);
  if (kept && now >= kept.at && now - kept.at < USAGE_KEPT_MS) return kept.value;
  const base = { repoRoot: ctx.repoRoot, storageDir: ctx.storageDir, manifest: ctx.manifest, messages: ctx.bus?.messages };
  let value;
  try {
    const usage = projectUsage(startedAt ? { ...base, from: startedAt } : base);
    value = { usage, startedAt };
  } catch {
    try {
      value = { usage: projectUsage(base), startedAt: null };
    } catch {
      value = { usage: null, startedAt };
    }
  }
  usageKept.set(key, { at: now, value });
  if (usageKept.size > 16) usageKept.delete(usageKept.keys().next().value);
  return value;
}

function usageSummaryOf(usage, startedAt = null) {
  const totals = usage?.totals ?? null;
  return {
    totalTokens: totals?.totalTokens ?? null,
    inputTokens: totals?.inputTokens ?? null,
    outputTokens: totals?.outputTokens ?? null,
    cachedInputTokens: totals?.cachedInputTokens ?? null,
    reasoningOutputTokens: totals?.reasoningOutputTokens ?? null,
    estimatedTokens: totals?.estimatedTokens ?? 0,
    samples: totals?.samples ?? 0,
    coverage: totals?.coverage ?? "none",
    from: startedAt ?? null,
    lastAt: totals?.lastAt ?? null,
  };
}

/**
 * @param {object} hub
 * @param {() => object} hub.context      { repoRoot, storageDir, manifest, bus } as they are now
 * @param {(manifest: object) => void} hub.teamChanged
 * @param {() => void} [hub.heardFromHuman]
 * @param {(data: object) => void} hub.broadcast
 * @param {() => Record<string, object[]>} [hub.samples]  token samples from the IDEs' own logs
 */
export function createPage({ context, teamChanged, heardFromHuman = () => {}, broadcast, samples = () => ({}), engine = null }) {
  const told = () => broadcast({ type: "chat_updated" });
  /** Never wait for the slow status check: the page must not stand still for it. */
  const pageSkywake = () => skywakeEngineForPage({ wait: false, ...(engine ? { engine } : {}) });
  let warmingRea = false;
  let warmingLogos = false;
  const attemptedLogos = new Set();
  const logoAttemptKey = (name, cfg) => `${name}:${String(cfg?.label ?? cfg?.name ?? "").trim()}:${String(cfg?.logoSource ?? "").trim()}`;
  const hasUntriedMissingLogo = (ctx, manifest) => {
    if (Object.entries(manifest?.agents ?? {}).some(([name, cfg]) => !logoFile(ctx, name) && !attemptedLogos.has(logoAttemptKey(name, cfg)))) return true;
    const h = humanOf(manifest);
    return Boolean(h.logoSource && !logoFile(ctx, HUMAN) && !attemptedLogos.has(logoAttemptKey(HUMAN, h)));
  };
  const markLogosAttempted = (ctx, manifest) => {
    for (const [name, cfg] of Object.entries(manifest?.agents ?? {})) {
      if (!logoFile(ctx, name)) attemptedLogos.add(logoAttemptKey(name, cfg));
    }
    const h = humanOf(manifest);
    if (h.logoSource && !logoFile(ctx, HUMAN)) attemptedLogos.add(logoAttemptKey(HUMAN, h));
  };

  const syncLogosInBackground = (ctx, manifest = ctx.manifest, change = null) => {
    for (const name of Object.keys(change?.members ?? {})) {
      for (const key of [...attemptedLogos]) if (key.startsWith(`${name}:`)) attemptedLogos.delete(key);
    }
    if (change && Object.prototype.hasOwnProperty.call(change, "human")) {
      for (const key of [...attemptedLogos]) if (key.startsWith(`${HUMAN}:`)) attemptedLogos.delete(key);
    }
    ensureLocalTeamLogos({ ...ctx, manifest }, manifest);
    const jobs = [];
    if (change?.members || (change && Object.prototype.hasOwnProperty.call(change, "human"))) jobs.push(rememberLogos({ ...ctx, manifest }, change));
    if (needsTeamLogos(ctx, manifest)) jobs.push(ensureTeamLogos({ ...ctx, manifest }, manifest));
    if (!jobs.length) return;
    Promise.all(jobs)
      .then((lists) => {
        markLogosAttempted(ctx, manifest);
        if (lists.some((saved) => Array.isArray(saved) && saved.length > 0)) told();
      })
      .catch(() => {
        markLogosAttempted(ctx, manifest);
      });
  };

  const reading = {
    "/api/chat": async (url, ctx) => {
      ctx.bus?.syncFromDisk?.();
      const asked = (name) => url.searchParams.get(name);
      const limit = Math.min(Math.max(Number(asked("limit")) || 60, 1), 2000);
      if (needsTeamLogos(ctx, ctx.manifest)) {
        ensureLocalTeamLogos(ctx, ctx.manifest);
        if (!warmingLogos && needsTeamLogos(ctx, ctx.manifest) && hasUntriedMissingLogo(ctx, ctx.manifest)) {
          warmingLogos = true;
          ensureTeamLogos(ctx, ctx.manifest)
            .then((saved) => {
              markLogosAttempted(ctx, ctx.manifest);
              if (saved.length) told();
            })
            .catch(() => {
              markLogosAttempted(ctx, ctx.manifest);
            })
            .finally(() => {
              warmingLogos = false;
            });
        }
      }
      const { usage, startedAt } = planUsageFor(ctx);
      verifyPendingWakes(ctx, { messages: ctx.bus?.messages ?? null });
      const consent = readConsent(ctx);
      const skyEngine = await pageSkywake();
      const flights = wakeFlights(ctx);
      const wakeStatus = Object.fromEntries(
        memberNames(ctx.manifest).map((n) => {
          const rec = readWakeRecord(ctx, n);
          return [
            n,
            {
              wakeMode: readWakeMode(consent, n),
              skywakeOwn: ownSkywakeOn(consent, n),
              lastWake: lastWakeView(rec),
              lastWakeTier: lastWakeTierOf(rec),
            },
          ];
        }),
      );
      wakeStatus._engine = skyEngine;
      // One connections answer for this request: the view uses it for each member's
      // REA mode instead of asking the disk again. Diagnostics are Team-screen
      // only (/api/team); the chat doesn't ask for them.
      const has = connections(ctx.manifest, { repoRoot: ctx.repoRoot });
      const view = chatView(ctx, { chat: asked("chat") ?? EVERYONE, task: asked("task"), from: asked("from"), earlier: asked("earlier") === "1", around: asked("around"), limit, usage, wakeStatus, connections: has });
      view.usageSummary = usageSummaryOf(usage, startedAt);
      if (view.plans?.forecast && view.plans.forecast.tokensSpent === null && view.usageSummary.totalTokens !== null) {
        const spent = view.usageSummary.totalTokens;
        const pct = view.plans.forecast.mercuryPercent;
        view.plans.forecast = {
          ...view.plans.forecast,
          tokensSpent: spent,
          coverage: view.usageSummary.coverage,
          tokensForecast: pct > 0 ? Math.round(spent / (pct / 100)) : null,
        };
      }
      const engine = cachedReaEngineStatus(ctx);
      if (engine.available && engine.catalogCount === 0 && !warmingRea) {
        warmingRea = true;
        reaEngineStatus(ctx)
          .then((fresh) => {
            if (fresh?.catalogCount) told();
          })
          .catch(() => {})
          .finally(() => {
            warmingRea = false;
          });
      }
      if (view.team) {
        view.team.reaEngine = {
          available: engine.available,
          version: engine.version,
          mode: engine.mode,
          catalogCount: engine.catalogCount,
          readOnlyCount: engine.readOnlyCount,
          gatedCount: engine.gatedCount,
        };
        view.team.skywakeEngine = skyEngine;
        view.team.skywakeFlights = flights.now;
        view.team.human ??= { ...humanOf(ctx.manifest), logo: logoUrl(ctx, HUMAN) };
      }
      view.human ??= { ...humanOf(ctx.manifest), logo: logoUrl(ctx, HUMAN) };
      for (const m of view.team.members) {
        const rec = readWakeRecord(ctx, m.name);
        m.wake = canWake(ctx, m.name);
        m.wakeMode = readWakeMode(consent, m.name);
        m.lastWake = lastWakeView(rec);
        m.lastWakeTier = lastWakeTierOf(rec);
        m.skywakeOwn = ownSkywakeOn(consent, m.name);
        m.lastFlight = flights.last?.[m.name] ?? null;
      }
      const target = readIntegrationTarget(ctx);
      if (target) view.integration = target;
      return view;
    },
    "/api/team/integration": (url, ctx) => {
      const target = readIntegrationTarget(ctx);
      const candidateRef = url.searchParams.get("sha") || "HEAD";
      const preview = previewIntegration({ repoRoot: ctx.repoRoot, storageDir: ctx.storageDir, manifest: ctx.manifest, bus: ctx.bus }, { candidateRef });
      return { ...(target ?? {}), preview };
    },
    "/api/chat/find": (url, ctx) => ({ items: findMessages(ctx, url.searchParams.get("q")) }),
    "/api/chat/files": async (url, ctx) =>
      searchProjectAttachments(ctx, {
        q: url.searchParams.get("q"),
        kind: url.searchParams.get("kind") ?? "all",
        limit: url.searchParams.get("limit"),
      }),
    "/api/chat/changes": (url, ctx) => changesOf(ctx, url.searchParams.get("id")),
    "/api/team": async (_url, ctx) => ({
      ...teamExtras(ctx),
      reaEngine: await reaEngineStatus(ctx),
      skywakeEngine: await pageSkywake(),
      swarms: listSwarms(ctx, ctx.manifest),
    }),
    "/api/blueprint": (_url, ctx) => readProjectBlueprintView(ctx),
    "/api/details": (_url, ctx) => detailsView(ctx, samples()),
    "/api/details/messages": (url, ctx) => {
      const asked = (name) => url.searchParams.get(name) ?? "";
      return messagesOf(ctx, { who: asked("who"), kind: asked("kind"), words: asked("q"), most: asked("most") });
    },
    "/api/details/folder": async (url, ctx) => {
      const folder = await folderOf(ctx, url.searchParams.get("of"));
      return { ...folder, owes: folder.owes.map(({ short, late }) => ({ say: forYou(short), late })) };
    },
    "/api/details/commit": (url, ctx) => commitOf(ctx, { sha: url.searchParams.get("sha"), agent: url.searchParams.get("of") }),
  };

  const writing = {
    "/api/chat": async (body, ctx) => {
      const targetHint = body.chat && body.chat !== EVERYONE && body.chat !== HUMAN ? body.chat : Array.isArray(body.to) && body.to.length === 1 ? body.to[0] : typeof body.to === "string" ? body.to : null;
      const directive = parseHumanLeadershipDirective(body.text, { targetAgent: targetHint, manifest: ctx.manifest });
      let activeCtx = ctx;
      let teamUpdated = null;
      if (directive) {
        const done = changeTeam({ repoRoot: ctx.repoRoot, storageDir: ctx.storageDir, change: directive.change, via: "page", bus: ctx.bus });
        if (done.manifest) {
          teamChanged(done.manifest);
          activeCtx = { ...ctx, manifest: done.manifest };
          syncPromptFiles(activeCtx, done.manifest);
        }
        teamUpdated = (done.changed ?? []).map(forYou);
      }
      const askFirst = Boolean(body.askFirst);
      if (askFirst) assertSingleAskFirstTarget(activeCtx, body);
      const attachments = body.files ? await buildRepoAttachments(activeCtx, body.files) : [];
      const filePaths = attachments.filter((a) => a.kind !== "folder").map((a) => a.path);
      let approvedAskFirst = null;
      if (body.replyTo && answerMeans(body.text) === "once") {
        const waits = openAskFirstWaits(activeCtx);
        const wantedReply = String(body.replyTo).trim();
        const hit = waits.find((w) => w.plan && w.plan.id === wantedReply);
        if (hit) approvedAskFirst = hit.askFirstId;
      }
      const extraMeta = {
        ...(askFirst ? { askFirst: true } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(approvedAskFirst ? { approvedAskFirst } : {}),
      };
      const message = postMessage(activeCtx, {
        from: HUMAN,
        text: body.text,
        chat: body.chat,
        to: body.to,
        replyTo: body.replyTo,
        taskId: body.taskId,
        files: filePaths,
        ...(askFirst ? { askFirst: true } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(Object.keys(extraMeta).length ? { metadata: extraMeta } : {}),
      });
      heardFromHuman();
      return { id: message.id, to: message.metadata.to, chat: message.metadata.chat, ...(teamUpdated ? { changed: teamUpdated } : {}) };
    },
    "/api/chat/task": async (body, ctx) => (heardFromHuman(), await giveTask(ctx, body)),
    "/api/chat/decide": (body, ctx) => decide(ctx, body),
    "/api/chat/cancel": (body, ctx) => ({ id: cancelRequest(ctx, { by: HUMAN, id: body.id }).id }),
    // When it is your call: what you type is what has to happen, and a button lets it go on.
    "/api/chat/case": (body, ctx) => decideCase(ctx, { by: HUMAN, id: body.case, text: body.text ?? "" }),
    "/api/chat/release": (body, ctx) => release(ctx, { by: HUMAN, id: body.case ?? null, agent: body.agent ?? null, text: body.text ?? "" }),
    "/api/chat/allow": (body, ctx) => {
      if (body.askFirstId) {
        const wanted = String(body.askFirstId).trim().toLowerCase();
        const waits = openAskFirstWaits(ctx);
        const hit = waits.find((w) => String(w.askFirstId).trim().toLowerCase() === wanted);
        if (!hit) throw new Refused(404, "That Ask me first request is already settled or missing.");
        const planMsg = body.id ? findMessage(ctx.bus.messages, body.id) : null;
        const replyTo = planMsg?.id ?? hit.plan?.id ?? hit.askFirstId;
        const message = postMessage(ctx, {
          from: HUMAN,
          text: String(body.text ?? "").trim() || "Yes, go ahead.",
          chat: hit.chat,
          to: [hit.agent],
          replyTo,
          ...(hit.taskId ? { taskId: hit.taskId } : {}),
          ...(hit.isTask ? { asks: false } : {}),
          metadata: { approvedAskFirst: hit.askFirstId },
        });
        heardFromHuman();
        return { id: message.id, askFirstId: hit.askFirstId, agent: hit.agent };
      }
      return allowAsked(ctx, { by: HUMAN, id: body.id });
    },
    "/api/chat/withdraw": (body, ctx) => withdraw(ctx, { by: HUMAN, agent: body.agent, taskId: body.task, text: body.text ?? "" }),
    "/api/chat/read": (body, ctx) => markChatRead(ctx, { chat: body.chat, upTo: body.upTo }),
    "/api/chat/pause": (body, ctx) => {
      const agent = body.agent ? findMember(body.agent, ctx.manifest) : null;
      if (body.agent && !agent) throw new Refused(400, `Nobody here is called "${body.agent}".`);
      switchControl(ctx, { agent, paused: Boolean(body.paused) });
      return { agent, paused: Boolean(body.paused) };
    },
    "/api/chat/wake": (body, ctx) =>
      wake(ctx, findMember(body.agent, ctx.manifest) ?? String(body.agent ?? ""), {
        dryRun: Boolean(body.dryRun),
        demo: Boolean(body.demo),
      }),
    "/api/chat/skywake": (body, ctx) => {
      // Stop one flight or all of them (the user on the page only; the handler already ensures that).
      if (body.stop !== undefined && body.stop !== null) {
        const all = body.stop === "all";
        const flight = all ? null : String(body.stop).trim();
        if (!all && !flight) throw new Refused(400, "Say which flight to stop, or all.");
        const done = stopSkywakeFlight(ctx, { flight, all, by: HUMAN });
        broadcast({ type: "skywake_flights" });
        return { stopped: done.stopped, stop: all ? "all" : flight };
      }
      // The switch for one IDE's own SkyWake, separate from its wake mode.
      const who = findMember(body.agent ?? body.name, ctx.manifest);
      if (!who) throw new Refused(404, `Nobody here is called "${body.agent ?? body.name ?? ""}".`);
      if (typeof body.on !== "boolean") throw new Refused(400, "Say on: true or false.");
      setOwnSkywake({ repoRoot: ctx.repoRoot, storageDir: ctx.storageDir, agent: who, on: body.on, by: HUMAN });
      return { agent: who, skywakeOwn: ownSkywakeOn(readConsent(ctx), who) };
    },
    "/api/team/wake-mode": (body, ctx) => {
      const who = findMember(body.agent ?? body.name, ctx.manifest);
      if (!who) throw new Refused(404, `Nobody here is called "${body.agent ?? body.name ?? ""}".`);
      const saved = setWakeMode({
        repoRoot: ctx.repoRoot,
        storageDir: ctx.storageDir,
        agent: who,
        mode: body.mode,
        threadId: typeof body.threadId === "string" && body.threadId.trim() ? body.threadId.trim() : null,
        by: HUMAN,
      });
      return {
        agent: who,
        mode: readWakeMode(readConsent(ctx), who),
        autoStart: Boolean(saved.autoStart),
      };
    },
    "/api/chat/phase": (body, ctx) => {
      const done = markPhase(ctx, { agent: HUMAN, plan: body.plan, phase: body.phase, done: body.done !== false, ...(body.track ? { track: body.track } : {}) });
      syncPromptFiles(ctx, ctx.manifest);
      return done;
    },
    "/api/chat/resolve-request": (body, ctx) => {
      heardFromHuman();
      return resolveAssignmentRequest({
        repoRoot: ctx.repoRoot,
        storageDir: ctx.storageDir,
        manifest: ctx.manifest,
        sender: HUMAN,
        requestIds: body.requestIds ?? body.requests ?? [],
        action: body.action || "assign",
        taskId: body.taskId || null,
        receiver: body.receiver ?? body.to ?? null,
        assignmentId: body.assignmentId || null,
        reviewer: body.reviewer || null,
        reason: body.reason || null,
        content: body.content ?? body.text ?? "",
      });
    },
    "/api/team/integration": (body, ctx) =>
      setIntegrationTarget(
        { repoRoot: ctx.repoRoot, storageDir: ctx.storageDir, manifest: ctx.manifest, bus: ctx.bus },
        { branch: body.branch ?? body.targetBranch, remote: body.remote || "origin", baseBranch: body.baseBranch || null, enabled: body.enabled !== false, via: "page" },
      ),
    "/api/team/logo": async (body, ctx) => {
      const rawName = String(body.name ?? "").trim();
      const who = rawName.toLowerCase() === HUMAN || isHumanAlias(rawName, ctx.manifest) ? HUMAN : findMember(rawName, ctx.manifest);
      if (!who) throw new Refused(404, `Nobody here is called "${body.name ?? ""}".`);
      if (who === HUMAN) {
        let manifest = ctx.manifest;
        const hasUrl = typeof body.url === "string";
        const nextUrl = hasUrl ? body.url.trim() : humanOf(manifest).logoSource;
        if (hasUrl && nextUrl !== humanOf(manifest).logoSource) {
          const done = changeTeam({ repoRoot: ctx.repoRoot, storageDir: ctx.storageDir, change: { human: { logoSource: nextUrl } }, via: "page", bus: ctx.bus });
          if (done.manifest) {
            manifest = done.manifest;
            teamChanged(manifest);
            syncPromptFiles({ ...ctx, manifest }, manifest);
          }
        }
        if (!nextUrl) {
          clearLogo(ctx, HUMAN);
          return { name: HUMAN, logo: null };
        }
        const logo = await rememberLogo({ ...ctx, manifest }, HUMAN, { manifest, logoSource: nextUrl, force: true });
        return { name: HUMAN, logo };
      }
      const logo = await rememberLogo(ctx, who, {
        manifest: ctx.manifest,
        ...(typeof body.url === "string" && body.url.trim() ? { logoSource: body.url.trim() } : {}),
        force: true,
      });
      return { name: who, logo };
    },
    "/api/blueprint": async (body, ctx) => {
      heardFromHuman();
      const done = await bootstrapProject(ctx, { ...body, sender: HUMAN, via: "page" });
      if (done.teamChange?.mode === "applied") {
        const updated = loadTeam(ctx);
        if (updated) {
          teamChanged(updated);
          syncLogosInBackground(ctx, updated);
        }
      }
      return done;
    },
    "/api/team": async (body, ctx) => {
      const done = changeYourTeam(ctx, body);
      const manifest = done.manifest ?? ctx.manifest;
      if (done.manifest) teamChanged(done.manifest);
      syncPromptFiles({ ...ctx, manifest }, manifest);
      const logoChange = body.change ?? (body.undo || body.file ? { human: { logoSource: humanOf(manifest).logoSource } } : null);
      syncLogosInBackground(ctx, manifest, logoChange);
      return { changed: (done.changed ?? []).map(forYou) };
    },
  };

  async function handle(req, res, url) {
    const path = url.pathname;
    if (req.method === "GET") {
      const page = { "/": "chat.html", "/chat": "chat.html", "/index.html": "index.html", "/tokens.html": "tokens.html" }[path];
      if (page) return sendFile(res, join(UI, page), { "Content-Security-Policy": PAGE_RULES, "Referrer-Policy": "no-referrer" }), true;
      if (path === "/ui/mentions.mjs") return sendFile(res, join(HERE, "mentions.mjs")), true;
      if (path.startsWith("/ui/") && PAGE_FILE.test(path.slice(4))) return sendFile(res, join(UI, path.slice(4))), true;
      const logo = /^\/logo\/([\w-]+)$/.exec(path);
      if (logo) {
        const file = logoFile(context(), logo[1]);
        if (!file) return send(res, 404, { error: "There is no such file." }), true;
        return sendFile(res, file, { "Content-Security-Policy": PAGE_RULES, "Referrer-Policy": "no-referrer" }), true;
      }
      if (path === "/api/chat/preview") {
        try {
          const preview = await readRepoImagePreview(context(), url.searchParams.get("path"));
          res.writeHead(200, {
            "Content-Type": preview.mime,
            "Content-Length": String(preview.bytes.length),
            "Cache-Control": "no-cache",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "Referrer-Policy": "no-referrer",
          });
          res.end(preview.bytes);
        } catch (err) {
          send(res, err.status ?? 404, { error: err.message || "There is no image preview for that path." });
        }
        return true;
      }
    }
    const act = Object.hasOwn(req.method === "POST" ? writing : reading, path) && ["GET", "POST"].includes(req.method) ? (req.method === "POST" ? writing : reading)[path] : null;
    if (!act) return false;
    try {
      if (req.method === "GET") return send(res, 200, await act(url, context())), true;
      if (!isYourPage(req)) throw new Refused(403, "Only the user does this, on the page. Programs use the delegator_* tools.");
      const body = await readBody(req);
      const done = await act(body, context());
      send(res, 200, done ?? {});
      told();
    } catch (err) {
      if (!res.headersSent) send(res, err.status ?? 400, { error: isYourPage(req) ? forYou(err.message) : err.message });
    }
    return true;
  }

  /** Who has seen what, and what an IDE is doing, changes without any message. */
  function follow() {
    const ctx = context();
    const dir = stateDir(ctx);
    const folders = [
      ...new Set(
        ["sessions", "seen", "cases", "permissions", "wakes", "wake-meta", "skywake/flights", "skywake/record", "skywake/stop"]
          .map((n) => join(dir, "supervision", n))
          .concat(
            join(dir, "team"),
            join(dir, "logos"),
            join(dir, "blueprint"),
            join(dir, "swarms"),
            join(dir, "supervision"),
            usageDir(ctx),
            localDir(ctx),
            resolveTelemetryDir(ctx.repoRoot, ctx.storageDir),
            dir,
          ),
      ),
    ];
    const watchers = [];
    let timer = null;
    const soon = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        told();
      }, 250);
      timer.unref?.();
    };
    let pulsing = false;
    const pulseDisabled = process.env.DELEGATOR_DISABLE_PULSE === "1" || Boolean(process.env.NODE_TEST_CONTEXT);
    const pulseTimer = setInterval(() => {
      if (pulsing || pulseDisabled) return;
      const live = context();
      if (!live?.repoRoot || !live?.manifest) return;
      pulsing = true;
      pulseIdleAgents(live)
        .then((res) => {
          if (res?.woken?.length) told();
        })
        .catch(() => {})
        .finally(() => {
          pulsing = false;
        });
    }, 20_000);
    pulseTimer.unref?.();
    // An open page shows a starting or ending flight within two seconds: the
    // flights live under supervision/skywake, so watch them and compare a small
    // snapshot twice a second; broadcast only when it changes.
    let flightsKey = JSON.stringify(wakeFlights(context()));
    const flightTimer = setInterval(() => {
      let key = "";
      try {
        key = JSON.stringify(wakeFlights(context()));
      } catch {
        return;
      }
      if (key === flightsKey) return;
      flightsKey = key;
      broadcast({ type: "skywake_flights" });
    }, 500);
    flightTimer.unref?.();
    // The SkyWake status is asked with wait: false: the first answer may be
    // "looking" while the real check runs behind it. Compare a small snapshot
    // and broadcast when it changes, so an open page shows the real state
    // within two seconds. hubIsOld is about the hub, not part of the status.
    let engineKey = null;
    let engineBusy = false;
    const engineTimer = setInterval(async () => {
      if (engineBusy) return;
      engineBusy = true;
      try {
        const status = await pageSkywake();
        const { hubIsOld: _hubOld, ...known } = status ?? {};
        const key = JSON.stringify(known);
        if (key === engineKey) return;
        engineKey = key;
        broadcast({ type: "skywake_engine" });
      } catch {
        // the page still looks again by itself
      } finally {
        engineBusy = false;
      }
    }, 500);
    engineTimer.unref?.();
    for (const folder of folders) {
      try {
        mkdirSync(folder, { recursive: true });
        watchers.push(watchFolder(folder, soon));
      } catch {} // the page still looks again by itself
    }
    return () => {
      clearTimeout(timer);
      clearInterval(pulseTimer);
      clearInterval(flightTimer);
      clearInterval(engineTimer);
      for (const w of watchers) w.close();
    };
  }

  return { handle, follow };
}
