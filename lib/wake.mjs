/**
 * Multi-Tier Pulse & SkyWake Engine (`lib/wake.mjs`).
 *
 * Escalates cleanly across three tiers under explicit user consent:
 *   - Tier 1 (Pure Code In-IDE): `.opencode/plugins/thedelegator.mjs` `session.idle` or active `Stop` hook listener
 *   - Tier 2 (Pure Code Headless): OpenCode HTTP/CLI, WorkBuddy CLI `--resume`, ZCode `zcode.cjs`/CLI `--resume`, Codex App Server, Claude CLI
 *   - Tier 3 (SkyWake UIA / Win32): out-of-process `dry-run` -> `background` ValuePattern -> mouse-guarded `drive`
 *
 * Tracks honest BUADive two-phase telemetry (`sent` -> `verified_awake`) in
 * `.delegator/supervision/wakes/<agent>.json` and routes requests through the
 * multi-PC `EngineEnvelope` (`lib/device-engine.mjs`).
 */

import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { CODEX_CONNECTOR, createCodexAppServerConnector } from "./connectors/codex-app-server.mjs";
import { wakeViaPureCode } from "./connectors/ide-wake.mjs";
import { buildSafeWakeText, targetSpecFor, wakeViaSkyWake } from "./connectors/skywake-win32.mjs";
import { checkStartPermission, checkWakePermission, readConsent, readWakeMode } from "./consent.mjs";
import { createEngineEnvelope, dispatchEngineEnvelope } from "./device-engine.mjs";
import { resolveIde } from "./hooks/install.mjs";
import { presenceOf } from "./presence.mjs";
import { recordWakeEvent, wakeSummaries } from "./receipts.mjs";
import { ensureGitExcluded, fileKey, keepOutOfGit, readJson, stateDir, writeJson } from "./store.mjs";
import { displayName, ideOf } from "./team.mjs";

/** A turn that says nothing for this long isn't watched any more. It isn't stopped. */
const LONGEST_MS = 60 * 60_000;

const clean = (v) => String(v ?? "").trim().toLowerCase();
const wakesDir = (ctx) => join(stateDir(ctx), "supervision", "wakes");
const wakeMetaFile = (ctx, agent) => join(stateDir(ctx), "supervision", "wake-meta", `${fileKey(clean(agent))}.json`);

function memberIde(manifest, agent) {
  const cfg = manifest?.agents?.[agent] ?? {};
  return resolveIde(agent, cfg) ?? ideOf(agent, cfg) ?? null;
}

export function isWakeableMember(ctx, agent) {
  const manifest = ctx?.manifest ?? {};
  const ide = memberIde(manifest, agent);
  return Boolean(ide || targetSpecFor(ide, agent));
}

export function readWakeRecord(ctx, agent) {
  if (!agent) return null;
  const who = clean(agent);
  const summary = wakeSummaries(ctx, who)?.[who] ?? null;
  const meta = readJson(wakeMetaFile(ctx, who), null);
  if (!summary && !meta) return null;
  return {
    ...(meta ?? {}),
    ...(summary ?? {}),
    agent: who,
    state: summary?.state ?? meta?.state ?? null,
    tier: meta?.tier ?? summary?.tier ?? null,
    connector: meta?.connector ?? summary?.tier ?? null,
    sentAt: summary?.lastWakeAt ?? summary?.at ?? meta?.sentAt ?? null,
    verifiedAwakeAt: summary?.verifiedAt ?? meta?.verifiedAwakeAt ?? null,
    attempts: summary?.attempts ?? meta?.attempts ?? 0,
  };
}

export function writeWakeRecord(ctx, agent, patch = {}) {
  const who = clean(agent);
  const prevMeta = readJson(wakeMetaFile(ctx, who), null) ?? {};
  const nextMeta = { ...prevMeta, agent: who, ...patch };
  writeJson(wakeMetaFile(ctx, who), nextMeta);

  if (patch.state && ["sent", "verified_awake", "deferred", "failed"].includes(patch.state)) {
    const eventNow =
      patch.state === "verified_awake" && patch.verifiedAwakeAt
        ? Date.parse(patch.verifiedAwakeAt)
        : patch.sentAt
          ? Date.parse(patch.sentAt)
          : Date.now();
    try {
      recordWakeEvent(ctx, {
        agent: who,
        taskId: patch.taskId ?? prevMeta.taskId ?? null,
        assignmentId: patch.assignmentId ?? prevMeta.assignmentId ?? null,
        tier: patch.tier || prevMeta.tier || patch.connector || "pure-code",
        mode: patch.mode ?? prevMeta.mode ?? null,
        state: patch.state,
        detail: patch.detail || patch.reason || "",
        now: Number.isFinite(eventNow) ? eventNow : Date.now(),
      });
    } catch {}
  }
  keepOutOfGit(stateDir(ctx));
  if (ctx?.repoRoot) ensureGitExcluded(ctx.repoRoot);
  return readWakeRecord(ctx, who);
}

/**
 * BUADive two-phase check: flip `"sent"` wake records to `"verified_awake"`
 * once live presence shows the IDE actually woke up or entered `working` / `listening`.
 */
export function verifyPendingWakes(ctx, { now = Date.now() } = {}) {
  const dir = wakesDir(ctx);
  if (!existsSync(dir)) return [];
  const verified = [];
  const summaries = wakeSummaries(ctx);
  for (const [who, sum] of Object.entries(summaries)) {
    if (!sum || sum.state !== "sent") continue;
    const rec = readWakeRecord(ctx, who);
    const p = presenceOf(ctx, who, { now });
    const sentMs = Date.parse(rec?.sentAt ?? sum.at ?? "");
    const presMs = Date.parse(p.at ?? "");
    const baseMs = Date.parse(rec?.baselinePresenceAt ?? "");
    // A stale pre-wake "working" timestamp must NEVER falsely verify a wake.
    // Require live presence timestamp advancement at or after sentAt.
    const hasBaseline = Number.isFinite(baseMs);
    const advanced =
      Number.isFinite(presMs) &&
      (hasBaseline ? presMs > baseMs : true) &&
      (!Number.isFinite(sentMs) || presMs >= sentMs);
    if (advanced) {
      const updatedNow = Number.isFinite(sentMs) ? Math.max(now, sentMs + 1) : now;
      const updated = writeWakeRecord(ctx, who, {
        state: "verified_awake",
        verifiedAwakeAt: new Date(updatedNow).toISOString(),
        detail: `Verified awake via ${rec?.connector || sum.tier || "wake"}`,
      });
      verified.push(updated);
    }
  }
  return verified;
}

export function formatWakeSummary(rec) {
  if (!rec || !rec.state) return null;
  const via = rec.connector || rec.tier || "wake";
  if (rec.state === "verified_awake") return `Verified awake via ${via}`;
  if (rec.state === "sent") return `Sent via ${via} (awaiting reply)`;
  if (rec.state === "deferred") return `Deferred (${rec.reason || "user active"})`;
  if (rec.state === "failed") return `Wake failed (${rec.detail || rec.reason || via})`;
  return null;
}

/** Did you allow this one to be started or woken from here? */
export function canWake({ repoRoot, storageDir = null, manifest = {} }, agent) {
  const ctx = { repoRoot, storageDir, manifest };
  if (!isWakeableMember(ctx, agent)) return false;
  const ide = memberIde(manifest, clean(agent));
  const consent = readConsent({ repoRoot, storageDir });
  const grant = consent?.agents?.[clean(agent)];
  if (ide === "codex" && (!grant || grant.connector === CODEX_CONNECTOR)) {
    return checkStartPermission({ consent, agent, project: repoRoot, connector: CODEX_CONNECTOR }).ok;
  }
  return checkWakePermission({ consent, agent, project: repoRoot }).ok;
}

const running = new Set();

function tier1Status(ctx, agent, ide) {
  const p = presenceOf(ctx, agent);
  const pluginPath = join(ctx.repoRoot, ".opencode", "plugins", "thedelegator.mjs");
  const hasOpenCodePlugin = ide === "opencode" && existsSync(pluginPath);
  return {
    listeningNow: p.state === "listening" || p.state === "working",
    presenceState: p.state,
    openCodePluginOnDisk: hasOpenCodePlugin,
  };
}

/**
 * Start one turn (or run a read-only `--dry-run` probe) that wakes an idle IDE
 * through Pure Code first and SkyWake UIA fallback second.
 */
export async function wake(
  ctx,
  agent,
  {
    connect = createCodexAppServerConnector,
    dryRun = false,
    tier = "auto",
    dutyKey = null,
    taskId = null,
    dutyText = null,
    now = Date.now(),
    pureCodeOpts = {},
    skywakeOpts = {},
    remoteNode = null,
    deviceDir = null,
  } = {},
) {
  const { repoRoot, storageDir = null, manifest = {} } = ctx;
  const fullCtx = { repoRoot, storageDir, manifest };
  const who = clean(agent);
  const show = displayName(who, manifest);
  const ide = memberIde(manifest, who);

  if (!isWakeableMember(fullCtx, who)) {
    throw new Error(`${show} can't be woken from outside. Write one word in its own window.`);
  }

  const consent = readConsent({ repoRoot, storageDir });
  const grant = consent?.agents?.[who] ?? null;

  // Preserve exact legacy Codex App Server contract when granted with CODEX_CONNECTOR and not dry-running.
  if (!dryRun && ide === "codex" && (!grant || grant.connector === CODEX_CONNECTOR) && tier !== "skywake") {
    const allowed = checkStartPermission({ consent, agent: who, project: repoRoot, connector: CODEX_CONNECTOR });
    if (!allowed.ok) {
      throw new Error(`You haven't allowed ${show} to be started from here (${allowed.detail}). Allow it once: delegator consent grant ${who} --thread=<conversation id>`);
    }
    const key = `${repoRoot} ${who}`;
    if (running.has(key)) throw new Error(`${show} was woken already and is still at work.`);
    running.add(key);

    const connector = connect({ cwd: repoRoot });
    let timer = null;
    const end = () => {
      clearTimeout(timer);
      running.delete(key);
      connector.close().catch(() => {});
    };
    try {
      const turn = await connector.startTurn({
        threadId: allowed.threadId,
        text: `[TheDelegator] The user asks you to read the team's messages. Call delegator_next with agent "${who}", do that step, and answer what waits for you.`,
        clientId: `wake-${randomUUID()}`,
      });
      connector.on("turn_completed", (e) => {
        if (!turn.turnId || !e.turnId || e.turnId === turn.turnId) end();
      });
      connector.on("exit", end);
      timer = setTimeout(end, LONGEST_MS);
      timer.unref?.();
      return { agent: who, turnId: turn.turnId };
    } catch (err) {
      end();
      throw new Error(`${show} couldn't be woken: ${err.message}`);
    }
  }

  const envelope = createEngineEnvelope({
    method: "engine.wake",
    nodeId: remoteNode?.nodeId || "local",
    project: manifest?.project || basename(repoRoot),
    agent: who,
    params: { dryRun: Boolean(dryRun), tier },
  });

  const localWakeHandler = async ({ params }) => {
    const isDry = Boolean(params.dryRun);
    const wantedTier = params.tier || "auto";
    const wakeText = buildSafeWakeText(who, dutyText);
    const projectHint = manifest?.project || basename(repoRoot);

    if (isDry) {
      const t1 = tier1Status(fullCtx, who, ide);
      const pure = await wakeViaPureCode(fullCtx, {
        agent: who,
        ide,
        threadId: grant?.threadId ?? null,
        text: wakeText,
        dryRun: true,
        ...pureCodeOpts,
      });
      const sky = await wakeViaSkyWake({
        agent: who,
        ide,
        projectHint,
        text: wakeText,
        mode: "dry-run",
        ...skywakeOpts,
      });
      const recommendedTier = t1.listeningNow || t1.openCodePluginOnDisk
        ? "tier1-always-awake"
        : pure.ok
          ? "pure-code"
          : sky.ok
            ? "skywake"
            : "manual";
      return {
        agent: who,
        ide,
        dryRun: true,
        tier: recommendedTier === "tier1-always-awake" ? "always-awake" : recommendedTier,
        wakeMode: readWakeMode(consent, who),
        tier1: t1,
        pureCode: pure,
        skywake: sky,
        recommendedTier,
      };
    }

    const allowed = checkWakePermission({ consent, agent: who, project: repoRoot, requestedTier: wantedTier });
    if (!allowed.ok) {
      throw new Error(`You haven't allowed ${show} to be started from here (${allowed.detail}). Allow it once: delegator consent grant ${who} --mode=pure-code`);
    }

    const key = `${repoRoot} ${who}`;
    if (running.has(key)) throw new Error(`${show} was woken already and is still at work.`);
    running.add(key);

    const baselinePresenceAt = presenceOf(fullCtx, who, { now }).at ?? null;
    const prev = readWakeRecord(fullCtx, who);
    const attempts = dutyKey && prev?.dutyKey === dutyKey ? Number(prev.attempts ?? 0) + 1 : 1;
    const sentIso = new Date(now).toISOString();

    let timer = null;
    const releaseRun = () => {
      clearTimeout(timer);
      running.delete(key);
    };

    try {
      // Step 1: Try Pure-Code Tier 2 first (unless caller explicitly escalated to skywake).
      let pureFailure = null;
      if (wantedTier !== "skywake") {
        try {
          const pure = await wakeViaPureCode(fullCtx, {
            agent: who,
            ide,
            threadId: allowed.threadId,
            text: wakeText,
            dryRun: false,
            ...pureCodeOpts,
            onExit: () => releaseRun(),
          });
          if (pure.ok) {
            timer = setTimeout(releaseRun, LONGEST_MS);
            timer.unref?.();
            writeWakeRecord(fullCtx, who, {
              taskId,
              dutyKey,
              tier: "pure-code",
              connector: pure.connector,
              mode: allowed.mode,
              state: "sent",
              reason: null,
              detail: pure.detail,
              sentAt: sentIso,
              verifiedAwakeAt: null,
              attempts,
              baselinePresenceAt,
            });
            return {
              agent: who,
              tier: "pure-code",
              connector: pure.connector,
              state: "sent",
              sessionId: pure.sessionId ?? null,
              detail: pure.detail,
            };
          }
          pureFailure = pure.detail;
        } catch (err) {
          pureFailure = err.message;
        }
      }

      // Step 2: Escalate to SkyWake Tier 3 if consented (`mode === "skywake"`).
      if (allowed.mode === "skywake") {
        const sky = await wakeViaSkyWake({
          agent: who,
          ide,
          projectHint,
          text: wakeText,
          mode: skywakeOpts.mode || "drive",
          ...skywakeOpts,
        });
        releaseRun();
        if (sky.ok) {
          writeWakeRecord(fullCtx, who, {
            taskId,
            dutyKey,
            tier: "skywake",
            connector: "skywake",
            mode: sky.mode || "drive",
            state: "sent",
            reason: null,
            detail: sky.detail || "Sent wake prompt via SkyWake",
            sentAt: sentIso,
            verifiedAwakeAt: null,
            attempts,
            baselinePresenceAt,
          });
          return {
            agent: who,
            tier: "skywake",
            connector: "skywake",
            mode: sky.mode || "drive",
            state: "sent",
            detail: sky.detail || "Sent wake prompt via SkyWake",
          };
        }
        if (sky.deferred) {
          writeWakeRecord(fullCtx, who, {
            taskId,
            dutyKey,
            tier: "skywake",
            connector: "skywake",
            mode: sky.mode || "drive",
            state: "deferred",
            reason: sky.reason || "user_mouse_active",
            detail: sky.detail || "Deferred SkyWake while user is moving mouse",
            sentAt: sentIso,
            attempts: Math.max(0, attempts - 1),
            baselinePresenceAt,
          });
          return {
            agent: who,
            tier: "skywake",
            connector: "skywake",
            state: "deferred",
            reason: sky.reason || "user_mouse_active",
            detail: sky.detail || "Deferred SkyWake while user is moving mouse",
          };
        }
        const why = sky.detail || sky.reason || "target IDE window not found";
        writeWakeRecord(fullCtx, who, {
          taskId,
          dutyKey,
          tier: "skywake",
          connector: "skywake",
          state: "failed",
          reason: sky.reason || "wake_failed",
          detail: why,
          sentAt: sentIso,
          attempts,
          baselinePresenceAt,
        });
        throw new Error(`${show} couldn't be woken via pure code (${pureFailure || "skipped"}) or SkyWake (${why}).`);
      }

      releaseRun();
      const msg = pureFailure || `No pure-code CLI or server available for ${show}`;
      writeWakeRecord(fullCtx, who, {
        taskId,
        dutyKey,
        tier: "pure-code",
        connector: null,
        state: "failed",
        reason: "pure_code_unavailable",
        detail: msg,
        sentAt: sentIso,
        attempts,
        baselinePresenceAt,
      });
      throw new Error(`${show} couldn't be woken: ${msg}. Switch Auto-wake to "Pure code + SkyWake" on Team to allow window wake fallback.`);
    } catch (err) {
      releaseRun();
      throw err;
    }
  };

  return dispatchEngineEnvelope(envelope, {
    target: remoteNode || { nodeId: "local" },
    deviceDir,
    handlers: { "engine.wake": localWakeHandler },
  });
}
