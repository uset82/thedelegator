/**
 * Start & Wake permission — the owner's prior, per-agent permission to start a turn
 * or wake an idle IDE window.
 *
 * Kept in `.delegator/consent.json`: git-ignored, on this machine only, written
 * by the owner through `delegator consent …` or the `#team` Auto-Wake selector.
 * A connector reads it before it reserves a turn and refuses to start anything
 * it does not cover.
 *
 * Permission to start/wake is only that. It never widens an agent's lane, nor
 * grants integration or publishing: the turn runs with the conversation's own
 * sandbox and approval settings, under the same manifest.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const NAME_RE = /^[a-z0-9_-]{1,40}$/;
export const WAKE_MODES = Object.freeze(["off", "pure-code", "skywake"]);
export const DEFAULT_WAKE_MODE = "skywake";

export function consentPath({ repoRoot = process.cwd(), storageDir = null } = {}) {
  return join(storageDir ? dirname(storageDir) : join(repoRoot, ".delegator"), "consent.json");
}

export function readConsent(opts = {}) {
  const file = consentPath(opts);
  if (!existsSync(file)) return { version: 1, agents: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return { version: 1, agents: parsed && typeof parsed.agents === "object" && parsed.agents ? parsed.agents : {} };
  } catch {
    // An unreadable permission file grants nothing.
    return { version: 1, agents: {}, unreadable: true };
  }
}

function writeConsent(opts, consent) {
  const file = consentPath(opts);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ version: 1, agents: consent.agents }, null, 2), "utf8");
  renameSync(tmp, file);
  return consent;
}

/** A path compared the way the filesystem compares it. */
export function sameProject(a, b) {
  if (!a || !b) return false;
  const norm = (p) => {
    const abs = resolve(String(p)).replace(/\\/g, "/").replace(/\/+$/, "");
    return process.platform === "win32" ? abs.toLowerCase() : abs;
  };
  return norm(a) === norm(b);
}

function agentName(agent) {
  const name = String(agent || "").trim().toLowerCase();
  if (!NAME_RE.test(name)) throw new Error(`Invalid agent name '${agent}'.`);
  return name;
}

export function grantConsent({
  repoRoot = process.cwd(),
  storageDir = null,
  agent,
  connector = null,
  threadId = null,
  mode = null,
  project = repoRoot,
  by = "owner",
  now = new Date(),
} = {}) {
  const name = agentName(agent);
  const wakeMode = mode ? String(mode).trim().toLowerCase() : null;
  if (wakeMode && (!WAKE_MODES.includes(wakeMode) || wakeMode === "off")) {
    throw new Error(`Invalid wake mode '${mode}'. Choose pure-code or skywake.`);
  }
  const effectiveConnector = connector ? String(connector) : wakeMode ?? null;
  if (!effectiveConnector) throw new Error("Say which connector may start turns (for Codex: codex-app-server, or --mode=pure-code|skywake).");
  const effectiveThread = threadId ? String(threadId) : wakeMode && effectiveConnector !== "codex-app-server" ? "auto" : null;
  if (!effectiveThread) throw new Error("Say which conversation may be started (--thread=<id>). Auto-start never picks one by itself.");
  const consent = readConsent({ repoRoot, storageDir });
  const prev = consent.agents[name] ?? null;
  consent.agents[name] = {
    autoStart: true,
    wakeMode: wakeMode || (effectiveConnector === "skywake" ? "skywake" : "pure-code"),
    connector: effectiveConnector,
    project: resolve(project),
    threadId: effectiveThread,
    grantedAt: new Date(now).toISOString(),
    grantedBy: String(by),
    pausedAt: null,
    revokedAt: null,
    ...(prev?.ownSkywake !== undefined ? { ownSkywake: prev.ownSkywake, ownSkywakeAt: prev.ownSkywakeAt, ownSkywakeBy: prev.ownSkywakeBy } : {}),
  };
  writeConsent({ repoRoot, storageDir }, consent);
  return consent.agents[name];
}

/**
 * One-step owner setting for `#team` Auto-Wake (`off` | `pure-code` | `skywake`).
 */
export function setWakeMode({
  repoRoot = process.cwd(),
  storageDir = null,
  agent,
  mode,
  threadId = null,
  project = repoRoot,
  by = "owner",
  now = new Date(),
} = {}) {
  const name = agentName(agent);
  const cleanMode = String(mode ?? "").trim().toLowerCase();
  if (!WAKE_MODES.includes(cleanMode)) {
    throw new Error(`Invalid wake mode '${mode}'. Choose one of: ${WAKE_MODES.join(", ")}.`);
  }
  const consent = readConsent({ repoRoot, storageDir });
  const prev = consent.agents[name] ?? null;
  const iso = new Date(now).toISOString();

  if (cleanMode === "off") {
    consent.agents[name] = {
      ...(prev ?? { connector: "pure-code", project: resolve(project), threadId: "auto", grantedAt: iso, grantedBy: String(by) }),
      autoStart: false,
      wakeMode: "off",
      revokedAt: iso,
    };
    writeConsent({ repoRoot, storageDir }, consent);
    return consent.agents[name];
  }

  const keepCodex = prev?.connector === "codex-app-server" && prev?.threadId && prev.threadId !== "auto";
  consent.agents[name] = {
    autoStart: true,
    wakeMode: cleanMode,
    connector: keepCodex && cleanMode === "pure-code" ? "codex-app-server" : cleanMode,
    project: resolve(project),
    threadId: threadId ? String(threadId) : prev?.threadId || "auto",
    grantedAt: iso,
    grantedBy: String(by),
    pausedAt: null,
    revokedAt: null,
    ...(prev?.ownSkywake !== undefined ? { ownSkywake: prev.ownSkywake, ownSkywakeAt: prev.ownSkywakeAt, ownSkywakeBy: prev.ownSkywakeBy } : {}),
  };
  writeConsent({ repoRoot, storageDir }, consent);
  return consent.agents[name];
}

export function readWakeMode(consent, agent) {
  const c = consent?.agents?.[String(agent || "").toLowerCase()];
  if (!c || !hasWakeChoice(c)) return consent?.unreadable ? "off" : DEFAULT_WAKE_MODE;
  if (!c.autoStart || c.pausedAt || c.revokedAt || c.wakeMode === "off") return "off";
  if (c.wakeMode === "skywake" || c.connector === "skywake") return "skywake";
  return "pure-code";
}

/** Does this consent entry express a wake choice (as opposed to only the own-SkyWake switch)? */
function hasWakeChoice(c) {
  return Boolean(c) && ["autoStart", "wakeMode", "connector", "pausedAt", "revokedAt"].some((key) => Object.prototype.hasOwnProperty.call(c, key));
}

/**
 * May this IDE fly its own SkyWake (jobs outside its window)? On unless the
 * user switched it off, and separate from the wake mode: "Manual only" stops
 * waking, this switch stops the IDE's own flights.
 */
export function ownSkywakeOn(consent, agent) {
  if (consent?.unreadable) return false;
  const c = consent?.agents?.[String(agent || "").trim().toLowerCase()];
  return !c || c.ownSkywake !== false;
}

/** Owner setting for one IDE's own SkyWake switch. Keeps the wake mode untouched. */
export function setOwnSkywake({ repoRoot = process.cwd(), storageDir = null, agent, on = true, by = "owner", now = new Date() } = {}) {
  const name = agentName(agent);
  const consent = readConsent({ repoRoot, storageDir });
  if (consent.unreadable) {
    throw new Error("The consent file is unreadable; fix or remove it before changing the SkyWake switch.");
  }
  const iso = new Date(now).toISOString();
  const prev = consent.agents[name] ?? {};
  consent.agents[name] = {
    ...prev,
    ownSkywake: Boolean(on),
    ownSkywakeAt: iso,
    ownSkywakeBy: String(by).slice(0, 40),
  };
  writeConsent({ repoRoot, storageDir }, consent);
  return consent.agents[name];
}

function updateConsent(opts, agent, patch) {
  const name = agentName(agent);
  const consent = readConsent(opts);
  if (!consent.agents[name]) throw new Error(`No start permission recorded for ${name}.`);
  consent.agents[name] = { ...consent.agents[name], ...patch };
  writeConsent(opts, consent);
  return consent.agents[name];
}

export const pauseConsent = ({ now = new Date(), ...opts }) => updateConsent(opts, opts.agent, { pausedAt: new Date(now).toISOString() });
export const resumeConsent = (opts) => updateConsent(opts, opts.agent, { pausedAt: null });
export const revokeConsent = ({ now = new Date(), ...opts }) =>
  updateConsent(opts, opts.agent, { autoStart: false, wakeMode: "off", revokedAt: new Date(now).toISOString() });

/** True when auto-start currently covers this agent at all (for the board's "who will act" guess). */
export function autoStartEnabled(consent, agent) {
  const c = consent?.agents?.[String(agent || "").toLowerCase()];
  return Boolean(c && c.autoStart && !c.pausedAt && !c.revokedAt);
}

/**
 * May a connector start a turn for this assignment, here, in this conversation?
 *
 * @returns {{ ok: true, threadId: string, connector: string } | { ok: false, reason: string, detail: string }}
 */
export function checkStartPermission({ consent, agent, project, assignment = null, connector = null, capabilities = null } = {}) {
  const name = String(agent || "").toLowerCase();
  const c = consent?.agents?.[name];
  const no = (reason, detail) => ({ ok: false, reason, detail });

  if (!c || !c.autoStart) return c?.revokedAt ? no("revoked", `revoked at ${c.revokedAt}`) : no("no_permission", "no start permission for this agent");
  if (c.revokedAt) return no("revoked", `revoked at ${c.revokedAt}`);
  if (c.pausedAt) return no("paused", `paused at ${c.pausedAt}`);
  if (!sameProject(c.project, project)) return no("wrong_project", "permission is for another project");
  if (connector && c.connector !== connector) return no("ide_cannot_start", `permission is for ${c.connector}, not ${connector}`);
  if (capabilities && !capabilities.canStartTurn) return no("ide_cannot_start", "this connector cannot start turns");
  if (!c.threadId) return no("no_thread", "no conversation authorized");
  if (assignment?.threadId && c.threadId !== "auto" && assignment.threadId !== c.threadId) return no("wrong_thread", "the assignment names another conversation");
  if (assignment?.assignedAt && c.grantedAt && new Date(assignment.assignedAt) < new Date(c.grantedAt)) {
    return no("assigned_before_permission", "assigned before permission was granted");
  }
  return { ok: true, threadId: c.threadId, connector: c.connector };
}

/**
 * Check multi-tier wake permission (`pure-code` vs `skywake`).
 * Auto-Wake defaults ON (`DEFAULT_WAKE_MODE = "skywake"`: pure-code first, then
 * SkyWake window fallback) so sleeping or stuck IDEs are woken automatically;
 * explicit `off` ("Manual only"), `paused`, `revoked`, `pure-code`, and
 * `wrong_project` entries remain strictly enforced.
 */
export function checkWakePermission({ consent, agent, project, requestedTier = "auto" } = {}) {
  const name = String(agent || "").toLowerCase();
  const c = consent?.agents?.[name];
  const no = (reason, detail) => ({ ok: false, reason, detail });

  if (!c || !hasWakeChoice(c)) {
    if (consent?.unreadable) return no("unreadable_consent", "consent file is unreadable");
    return {
      ok: true,
      mode: DEFAULT_WAKE_MODE,
      connector: DEFAULT_WAKE_MODE,
      threadId: "auto",
      defaultOn: true,
    };
  }
  if (!c.autoStart || c.wakeMode === "off") return c.revokedAt ? no("revoked", `revoked at ${c.revokedAt}`) : no("disabled", "Auto-Wake is set to Manual only for this agent");
  if (c.revokedAt) return no("revoked", `revoked at ${c.revokedAt}`);
  if (c.pausedAt) return no("paused", `paused at ${c.pausedAt}`);
  if (c.project && project && !sameProject(c.project, project)) return no("wrong_project", "permission is for another project");
  const mode = readWakeMode(consent, name);
  if (requestedTier === "skywake" && mode !== "skywake") {
    return no("skywake_not_consented", "SkyWake window fallback is not enabled (grant Pure code + SkyWake first)");
  }
  return {
    ok: true,
    mode,
    connector: c.connector || mode,
    threadId: c.threadId || "auto",
  };
}
