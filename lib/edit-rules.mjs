/**
 * May this IDE change this file?
 *
 * Asked before every edit, so it reads a few small files and starts no
 * program. The answer always says whose file it is and what to do instead.
 * Only files of this project count; everything else on the PC is none of
 * TheDelegator's business.
 */

import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { MessageBus } from "./bus.mjs";
import { allowedNow, isAllowed, isPaused, listCases } from "./cases.mjs";
import { findViolations } from "./lanes.mjs";
import { gitHome } from "./project-root.mjs";
import { buildAssignmentsSnapshot } from "./receipts.mjs";
import { HUMAN, LOCAL_TEAM_FILE, TEAM_FILE, activeLead, displayName, memberNames, secondLeadOf, supervisionOf } from "./team.mjs";
import { askFirstFor } from "./threads.mjs";
import { howText, listed, way } from "./words.mjs";

// ── where a path is ──────────────────────────────────────────────────────────

/** A path as the disk spells it, so C:\Repo\LIB and c:/repo/lib are one place. A new file keeps its own last part. */
export function realPath(path) {
  const rest = [];
  for (let dir = resolve(path); ; dir = dirname(dir)) {
    try {
      return join(realpathSync.native(dir), ...rest);
    } catch {
      if (dirname(dir) === dir) return resolve(path);
      rest.unshift(basename(dir));
    }
  }
}

/** `path` as seen from `folder`, with forward slashes, or null when it isn't in there. */
export function within(folder, path) {
  const rel = relative(folder, path);
  return rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel.replaceAll("\\", "/") : null;
}

export const samePlace = (a, b) => relative(a, b) === "";

/** The folder a member works in when it has one of its own, else null: it shares the main one. */
export function ownFolder(name, manifest, repoRoot) {
  const worktree = manifest.agents?.[name]?.worktree;
  return worktree && worktree !== "." ? resolve(repoRoot, manifest.worktreeRoot ?? "..", worktree) : null;
}

/**
 * Which folder of the project a path is in, and its path from there: the main
 * folder, a member's own one, or another git folder of the same project.
 * Null for a path outside the project.
 */
export function placeOf(path, { repoRoot, manifest }) {
  const abs = realPath(path);
  const folders = memberNames(manifest)
    .map((name) => ({ name, folder: ownFolder(name, manifest, repoRoot) }))
    .filter((f) => f.folder && existsSync(f.folder))
    .map((f) => ({ ...f, folder: realPath(f.folder) }));
  const nearest = folders.filter((f) => within(f.folder, abs)).sort((a, b) => b.folder.length - a.folder.length)[0];
  if (nearest) return { abs, top: nearest.folder, path: within(nearest.folder, abs), holders: folders.filter((f) => samePlace(f.folder, nearest.folder)).map((f) => f.name), main: false };

  const root = realPath(repoRoot);
  const git = gitHome(dirname(abs));
  if (git?.linked) {
    const home = gitHome(root);
    const top = realPath(git.top);
    if (home && samePlace(realPath(git.main), realPath(home.main)) && !samePlace(top, root)) return { abs, top, path: within(top, abs), holders: [], main: false };
  }
  const inside = within(root, abs);
  return inside ? { abs, top: root, path: inside, holders: [], main: true } : null;
}

// ── what is wrong with it ────────────────────────────────────────────────────

const askFor = (agent, receiver, path) =>
  way("delegator_send", { sender: agent, receiver, type: "question", content: `Please change ${path}: …` }, `say --from=${agent} --to=${receiver} --type=question --text="Please change ${path}: …"`);

export function wrongFolder(place, { agent, manifest, repoRoot, show }) {
  const mine = ownFolder(agent, manifest, repoRoot);
  const home = mine && existsSync(mine) ? realPath(mine) : null;
  const yours = home ? `Yours is ${home.replaceAll("\\", "/")}` : "You work in the main folder";
  if (place.holders.length && !place.holders.includes(agent)) return { kind: "folder", owner: place.holders[0], text: `That is ${show(place.holders[0])}'s folder. ${yours}: make the change there, if the file is yours.` };
  if (place.main && home) return { kind: "folder", owner: null, text: `That is the main folder. ${yours}: make the change there.` };
  return null;
}

export function wrongFile(path, { agent, manifest, allowed, show }) {
  const [bad] = findViolations([path], agent, manifest).violations;
  if (!bad || isAllowed(allowed, path)) return null;
  const owner = bad.agent || null;
  const whose = !owner ? `${path} is a shared file, and nobody was chosen to edit it.` : bad.shared ? `${path} is a shared file, and only ${show(owner)} edits it.` : `${path} is ${show(owner)}'s file.`;
  return { kind: "lane", owner, text: whose, how: askFor(agent, owner ?? HUMAN, path) };
}

/** What only the user or TheDelegator itself writes. No permission opens these. */
function keptFile(path) {
  const low = String(path ?? "").toLowerCase();
  if (low === TEAM_FILE.toLowerCase() || low === LOCAL_TEAM_FILE.toLowerCase()) return { kind: "team", owner: HUMAN, text: `Only the user changes the team. Propose it instead, and the user answers.`, how: way(null, {}, `team files <name> <paths> --why="…"`) };
  if (low === ".delegator" || low.startsWith(".delegator/")) return { kind: "records", owner: null, text: `${path.split("/").slice(0, 2).join("/")} holds the team's messages and records. Use the delegator_* tools instead of editing it.` };
  return null;
}

/** Active Ask me first wait for `agent`, or null when none is open. */
export function activeAskFirstLock({ repoRoot, storageDir = null, manifest = {}, agent }) {
  const who = String(agent ?? "").trim().toLowerCase();
  if (!who || who === HUMAN || !repoRoot) return null;
  const dir = storageDir || join(repoRoot, ".delegator", "messages");
  if (!existsSync(dir)) return null;
  const messages = new MessageBus({ storageDir: dir, persist: true, watch: false }).messages;
  if (!messages.length) return null;
  const team = {
    lead: activeLead(manifest, { repoRoot, storageDir }).name,
    secondLead: secondLeadOf(manifest),
    members: memberNames(manifest),
  };
  const initial = askFirstFor(messages, who, team);
  if (!initial.length) return null;
  if (!initial.some((w) => w.isTask)) return initial[0];
  const { assignments } = buildAssignmentsSnapshot({ repoRoot, storageDir: dir, messages });
  return askFirstFor(messages, who, { ...team, work: assignments })[0] ?? null;
}

/**
 * @param {object} p  { repoRoot, storageDir, manifest, agent, cwd, paths, now }
 * @returns {{ ok: boolean, mode: string, problems: object[], places: object[] }}
 *   `places` are the project's files among `paths`; `ok` false means block it,
 *   or in guide mode, say what would have been blocked.
 */
export function judgeEdit({ repoRoot, storageDir = null, manifest = {}, agent, cwd = repoRoot, paths = [], now = Date.now() }) {
  const ctx = { repoRoot, storageDir };
  const { mode } = supervisionOf(manifest);
  const places = [];
  const askLock = activeAskFirstLock({ repoRoot, storageDir, manifest, agent });
  if (askLock) {
    const baseAbout = { agent, manifest, repoRoot };
    for (const raw of paths) {
      const place = placeOf(isAbsolute(raw) ? raw : resolve(cwd, raw), baseAbout);
      if (place) places.push(place);
    }
    if (!places.length) return { ok: true, mode: "block", problems: [], places };
    const text = askLock.waitingOnUser
      ? 'Ask me first is waiting for the user\'s yes on your plan. Do not edit files until the user clicks "Yes, go ahead" or replies yes.'
      : "Ask me first is on: send your plan in chat first and wait for the user's yes before editing files.";
    const how = askLock.waitingOnUser
      ? null
      : way("delegator_reply", { agent, messageId: askLock.askFirstId, text: "Plan: …" }, `reply ${askLock.askFirstId} --agent=${agent} --text="Plan: …"`);
    return {
      ok: false,
      mode: "block",
      places,
      problems: places.map((pl) => ({ path: pl.path, kind: "hold", askFirst: true, owner: null, text, how })),
    };
  }
  if (mode === "off" || isPaused(ctx, agent)) return { ok: true, mode: "off", problems: [], places };

  const show = (name) => displayName(name, manifest);
  const mine = listCases(ctx, { agent });
  const fixing = new Set(mine.flatMap((c) => c.files ?? []));
  const hold = mine.find((c) => c.held);
  const about = { agent, manifest, repoRoot, show, allowed: allowedNow(ctx, agent, now) };
  const problems = [];
  for (const raw of paths) {
    const place = placeOf(isAbsolute(raw) ? raw : resolve(cwd, raw), about);
    if (!place) continue;
    places.push(place);
    // Undoing a wrong change needs an edit in that same file.
    if (fixing.has(place.path)) continue;
    const problem =
      keptFile(place.path) ??
      wrongFolder(place, about) ??
      wrongFile(place.path, about) ??
      (hold && mode === "block" ? { kind: "hold", owner: null, text: hold.text, how: hold.how ?? null, caseId: hold.id } : null);
    if (problem) problems.push({ path: place.path, ...problem });
  }
  return { ok: !problems.length, mode, problems, places };
}

/** What the IDE is told about it. */
export function refusal(judged, { agent, manifest = {}, repoRoot, what = "edit" } = {}) {
  const [first] = judged.problems;
  if (!first) return "";
  const lead = activeLead(manifest, { repoRoot }).name;
  const boss = lead && lead !== agent ? lead : HUMAN;
  const lines = [
    judged.mode === "block"
      ? first.kind === "hold"
        ? `TheDelegator stopped this ${what}: you are on hold until this is done.`
        : `TheDelegator stopped this ${what}.`
      : `TheDelegator only explains for now, so this ${what} goes through. With control on "block" it would be stopped. Put it right yourself.`,
  ];
  const texts = [...new Set(judged.problems.map((p) => p.text))];
  lines.push(...texts.slice(0, 6), ...(texts.length > 6 ? [`…and ${texts.length - 6} more.`] : []));
  if (first.shell) lines.push(`Commit only your own files: ${first.shell}`);
  else if (first.how) lines.push(`Do this: ${howText(first.how, repoRoot)}`);
  if (first.kind === "lane") {
    const owns = manifest.agents?.[agent]?.owns ?? [];
    const files = [...new Set(judged.problems.filter((p) => p.kind === "lane").map((p) => p.path))].slice(0, 8);
    lines.push(`If you have to do it yourself, send your question to ${displayName(boss, manifest)} instead: receiver "${boss}", needs ${JSON.stringify(files)}. A yes opens ${files.length > 1 ? "them" : "it"} to you. ${owns.length ? `Your own files: ${listed(owns, 6)}.` : "You have no files of your own yet: ask for them."}`);
  }
  return lines.join("\n");
}
