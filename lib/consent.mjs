/**
 * Start permission — the owner's prior, per-agent permission to start a turn.
 *
 * Kept in `.delegator/consent.json`: git-ignored, on this machine only, written
 * by the owner through `delegator consent …`. A connector reads it before it
 * reserves a turn and refuses to start anything it does not cover.
 *
 * Permission to start is only that. It never widens an agent's lane, nor grants
 * integration or publishing: the turn runs with the conversation's own sandbox
 * and approval settings, under the same manifest.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const NAME_RE = /^[a-z0-9_-]{1,40}$/;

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

export function grantConsent({ repoRoot = process.cwd(), storageDir = null, agent, connector, threadId, project = repoRoot, by = "owner", now = new Date() } = {}) {
  const name = agentName(agent);
  if (!connector) throw new Error("Say which connector may start turns (for Codex: codex-app-server).");
  if (!threadId) throw new Error("Say which conversation may be started (--thread=<id>). Auto-start never picks one by itself.");
  const consent = readConsent({ repoRoot, storageDir });
  consent.agents[name] = {
    autoStart: true,
    connector: String(connector),
    project: resolve(project),
    threadId: String(threadId),
    grantedAt: new Date(now).toISOString(),
    grantedBy: String(by),
    pausedAt: null,
    revokedAt: null,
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
  updateConsent(opts, opts.agent, { autoStart: false, revokedAt: new Date(now).toISOString() });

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
  if (assignment?.threadId && assignment.threadId !== c.threadId) return no("wrong_thread", "the assignment names another conversation");
  if (assignment?.assignedAt && c.grantedAt && new Date(assignment.assignedAt) < new Date(c.grantedAt)) {
    return no("assigned_before_permission", "assigned before permission was granted");
  }
  return { ok: true, threadId: c.threadId, connector: c.connector };
}
