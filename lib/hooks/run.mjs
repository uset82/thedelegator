/**
 * What TheDelegator does at each moment of an IDE. bin/hook.mjs calls run()
 * with what the IDE said and prints what comes back.
 *
 *   start    who you are in the team, and what waits for you
 *   prompt   what is new for you, or your `team:` line on its way to the team
 *   before   may this edit, commit or real tool happen?
 *   after    what can't wait until the end of the turn
 *   end      is something open? If not, listen for a while
 *
 * Before an edit this has to be quick. So only small files are read there, and
 * the rest of TheDelegator is loaded when it is needed.
 */

import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { MessageBus } from "../bus.mjs";
import { firstTime, isPaused } from "../cases.mjs";
import { judgeEdit, ownFolder, realPath, refusal, samePlace, within } from "../edit-rules.mjs";
import { giveBack, noteTouched, noteWindow, readWindow } from "../presence.mjs";
import { findProject, gitHome } from "../project-root.mjs";
import { contentKey, fileKey, readJson, stateDir, writeJson } from "../store.mjs";
import { PROGRAM, displayName, findMember, ideOf, loadTeam, memberNames, modelMatches, rememberTeam, supervisionOf } from "../team.mjs";
import { listed } from "../words.mjs";
import { readInput, takesText, writeAnswer } from "./dialects.mjs";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** Between two looks at the whole situation while an IDE works. */
const LOOK_EVERY = 20 * SECOND;
/** Long enough to click Allow, short enough not to look stuck. */
const WAIT_FOR_YOU = 25 * SECOND;
/** Hooks are given an hour to listen, so this has to end before. */
const MOST_LISTENING = 55 * MINUTE;

/**
 * How an IDE listens once it finished: beside its chat, or inside the end of
 * its turn. Null switches it off for that IDE; it gets its messages next turn.
 */
export const LISTENS = Object.freeze({ claude_code: "beside", codex: "inside", antigravity: "inside", cursor: "inside", zcode: "inside", workbuddy: "inside", dsh: null, opencode: "plugin" });

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const short = (text) => createHash("sha1").update(String(text)).digest("hex").slice(0, 12);

/** OpenCode works here before team.mjs's IDES table lists it. */
const ideOfMember = (name, cfg) => {
  const known = ideOf(name, cfg);
  if (known) return known;
  if (cfg?.ide === "opencode") return "opencode";
  const clean = String(name ?? "").trim().toLowerCase();
  return /^opencode(?:$|[-_ .])/.test(clean) ? "opencode" : null;
};

// ── who is this? ─────────────────────────────────────────────────────────────

/** Claude Code doesn't say its model in every hook. The end of its log does. */
export function modelInLog(file) {
  if (!file || !existsSync(file)) return null;
  const fd = openSync(file, "r");
  try {
    const { size } = fstatSync(fd);
    const bytes = Buffer.alloc(Math.min(size, 128 * 1024));
    readSync(fd, bytes, 0, bytes.length, size - bytes.length);
    return [...bytes.toString("utf8").matchAll(/"model":"(claude-[\w.-]+)"/g)].at(-1)?.[1] ?? null;
  } finally {
    closeSync(fd);
  }
}

/** Is a folder part of this project: the main one, one below it, or another checkout of it? */
export function isHere(cwd, root) {
  const [at, main] = [realPath(cwd), realPath(root)];
  if (samePlace(at, main) || within(main, at)) return true;
  const git = gitHome(at);
  const home = gitHome(main);
  return Boolean(git && home && samePlace(realPath(git.main), realPath(home.main)));
}

/**
 * Which member of the team a window is. The team file may change at any time,
 * so this is worked out every time and nothing has to be installed again.
 */
export function whoIs({ ide, agent = null, manifest, ctx, got, model }) {
  const fixed = agent ? findMember(agent, manifest) : null;
  if (fixed) return { name: fixed };
  const all = memberNames(manifest).filter((n) => ideOfMember(n, manifest.agents[n]) === ide);
  if (all.length < 2) return { name: all[0] ?? null };

  // Two members in one IDE. The folder tells which, then the model.
  const cwd = realPath(got.cwd ?? process.cwd());
  const own = new Map(all.map((n) => [n, ownFolder(n, manifest, ctx.repoRoot)]));
  const there = (n) => Boolean(own.get(n)) && existsSync(own.get(n));
  const home = all.filter((n) => there(n) && (samePlace(realPath(own.get(n)), cwd) || within(realPath(own.get(n)), cwd)));
  // Outside those folders it is one that has none, or else one whose folder isn't there yet.
  const without = all.filter((n) => !own.get(n));
  const here = home.length ? home : without.length ? without : all.filter((n) => !there(n));
  if (here.length === 1) return { name: here[0] };
  const running = model();
  if (running) {
    const those = here.length ? here : all;
    const wants = (n) => manifest.agents[n].model;
    const fits = those.filter((n) => wants(n) && modelMatches(wants(n), running));
    const free = those.filter((n) => !wants(n));
    if (fits.length === 1) return { name: fits[0] };
    if (!fits.length && free.length === 1) return { name: free[0] };
  }
  // It can't be told this time, so it is what it was before.
  const before = all.map((n) => readWindow(ctx, n, got.session)).filter(Boolean).sort((a, b) => b.at.localeCompare(a.at))[0];
  return before ? { name: before.agent } : { name: null, unclear: all };
}

// ── small notes for later ────────────────────────────────────────────────────

/** Text for an IDE that takes none at this moment. The next one that does brings it. */
const notesDir = (c) => join(stateDir(c.ctx), "supervision", "notes");
const noteStart = (c) => `${fileKey(c.who)}~${fileKey(c.got.session ?? "tools")}~`;
const leaveNote = (c, text) => writeJson(join(notesDir(c), `${noteStart(c)}${c.now()}-${randomUUID().slice(0, 6)}.json`), { text });

function takeNotes(c) {
  let names;
  try {
    names = readdirSync(notesDir(c)).filter((n) => n.startsWith(noteStart(c)) && n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const file = join(notesDir(c), name);
    const text = readJson(file)?.text;
    rmSync(file, { force: true });
    return text ? [text] : [];
  });
}

// ── what it is doing, for the chat ───────────────────────────────────────────

/** In words of our own. The command itself is never kept: it can hold a password. */
const COMMANDS = [
  [/\bgit\b[^;&|]*\bcommit\b/, "Committing"],
  [/\bgit\b[^;&|]*\bpush\b/, "Pushing"],
  [/\b(?:tests?|vitest|jest|pytest|playwright)\b/, "Running the tests"],
  [/\b(?:build|compile|tsc|make)\b/, "Building"],
  [/\b(?:npm|pnpm|yarn|bun|pip|cargo)\b[^;&|]*\b(?:install|i|add|ci)\b/, "Installing packages"],
];

function doingNow(tool, { root, cwd, places }) {
  if (tool.paths.length) {
    const path = places[0]?.path ?? within(realPath(root), realPath(resolve(cwd, tool.paths[0])));
    return path ? `Editing ${path}${tool.paths.length > 1 ? ` and ${tool.paths.length - 1} more` : ""}` : "Editing a file outside the project";
  }
  return COMMANDS.find(([looks]) => looks.test(tool.command))?.[1] ?? "Running a command";
}

/** Asking TheDelegator what to do isn't doing anything yet. */
const asksUs = (tool) => !tool.paths.length && /\bdelegator(?:\.mjs)?["']?\s+[a-z]/.test(tool.command);

const note = (c, news) => noteWindow(c.ctx, { agent: c.who, session: c.got.session, now: c.now(), ide: c.ide, model: c.model() ?? undefined, ...news });

// ── looking at the whole team ────────────────────────────────────────────────

/** The situation, after the supervisor took the steps that are due. */
async function look(c) {
  const [{ situation }, { superviseOnce }] = await Promise.all([import("../obligations.mjs"), import("../supervisor.mjs")]);
  const all = { ...c.ctx, manifest: c.manifest, bus: c.bus(), now: c.now() };
  return superviseOnce(all).s ?? situation(all);
}

/** What is new for this window, marked as seen. `s` is the situation when it was just looked at. */
async function whatsNew(c, options, s = null) {
  const { tell } = await import("./texts.mjs");
  const { text, shown } = tell(s ?? (await look(c)), c.who, { session: c.got.session, ...options });
  c.shown.push(...shown);
  return text;
}

const newestMessage = (c) => {
  try {
    return readdirSync(c.ctx.storageDir).filter((n) => n.endsWith(".json")).reduce((top, n) => (n > top ? n : top), "");
  } catch {
    return "";
  }
};

/** What can't wait for the end of the turn. It looks again only when something arrived, or after a while. */
async function urgent(c, { which = "urgent" } = {}) {
  const texts = takeNotes(c);
  const looked = readWindow(c.ctx, c.who, c.got.session)?.looked;
  const newest = newestMessage(c);
  if (newest !== (looked?.newest ?? "") || c.now() - (looked?.at ?? 0) > LOOK_EVERY) {
    const text = await whatsNew(c, { which, head: "TheDelegator: this came in while you work. Do it now, then go on:" });
    note(c, { looked: { at: c.now(), newest: newestMessage(c) } });
    if (text) texts.push(text);
  }
  return texts.length ? { add: texts.join("\n\n") } : {};
}

// ── the moments ──────────────────────────────────────────────────────────────

async function start(c) {
  rememberTeam(c.ctx);
  // A long session shortens its memory in the middle of a turn, and starts again.
  const atWork = readWindow(c.ctx, c.who, c.got.session)?.turn === "working" && c.got.source === "compact";
  note(c, { turn: atWork ? "working" : "idle" });
  const { introText, tell } = await import("./texts.mjs");
  const s = await look(c);
  const { text, shown } = tell(s, c.who, { session: c.got.session, head: "What waits for you:" });
  c.shown.push(...shown);
  return { add: [introText(s, c.who), ...(text ? [text] : [])].join("\n\n") };
}

/** Confirmation for a human leadership directive applied from an IDE's own chat. */
function leadershipNote(dir, c, done, secondLeadOf, was = null) {
  const manifest = done.manifest ?? c.manifest;
  const changed = done.changed.join(" ");
  const current = (key) => (key === "secondLead" ? (secondLeadOf?.(manifest) ?? manifest?.leadership?.secondLead ?? null) : (manifest?.leadership?.lead ?? null));
  const previous = (key) => (key === "secondLead" ? (was ? (secondLeadOf?.(was) ?? was?.leadership?.secondLead ?? null) : null) : (was?.leadership?.lead ?? null));
  const key = dir.kind === "secondLead" ? "secondLead" : "lead";
  const who = dir.agent ?? (dir.action === "revoke" ? previous(key) : current(key));
  const name = who ? displayName(who, manifest) : null;
  if (dir.kind === "secondLead") {
    if (dir.action === "appoint") {
      if (who === c.who) return [changed, "You are now the Second Leader. Use a parallel `track` in `delegator_plan` for your parallel project, stay inside your assigned files, and leave the Main Plan to the main delegator."].filter(Boolean).join(" ");
      return [changed, `${name ?? "Another IDE"} is now the Second Leader and can use a parallel \`track\` in \`delegator_plan\`.`].filter(Boolean).join(" ");
    }
    if (!who) return [changed, "There is no Second Leader now."].filter(Boolean).join(" ");
    return [changed, who === c.who ? "You are no longer the Second Leader. Return to your assigned track and follow the main delegator." : `${name} is no longer the Second Leader.`].filter(Boolean).join(" ");
  }
  if (dir.action === "appoint") return [changed, who === c.who ? "You are now the delegator. Write the plans first, assign work, and review on exact SHAs." : `${name ?? "Another IDE"} is now the delegator.`].filter(Boolean).join(" ");
  if (!who) return [changed, "Nobody is the delegator now."].filter(Boolean).join(" ");
  return [changed, who === c.who ? "You are no longer the delegator." : `${name} is no longer the delegator.`].filter(Boolean).join(" ");
}

async function prompt(c) {
  const team = await import("./team-line.mjs");
  const line = c.got.prompt && /^\s*team:/i.test(c.got.prompt) ? team : null;
  const words = line?.teamLine(c.got.prompt);
  let mine = "";
  let leadership = "";
  if (words) {
    if (!team.youAreThere(c.ide, c.got, c.env)) mine = 'TheDelegator didn\'t send this "team:" line, because no person typed it. The user writes it on the page or in a window of their own.';
    else {
      const sent = team.sendTeamLine({ ...c.ctx, manifest: c.manifest, bus: c.bus }, words, { me: c.who, via: `${c.ide} chat` });
      if (sent.refuse) return { refuse: sent.refuse };
    }
  } else if (c.got.prompt && team.youAreThere(c.ide, c.got, c.env) === true) {
    // Leadership changes are only taken from a person in their own IDE window.
    const { parseHumanLeadershipDirective, changeTeam, secondLeadOf } = await import("../team.mjs");
    const dir = parseHumanLeadershipDirective(c.got.prompt, { targetAgent: c.who, manifest: c.manifest });
    if (dir) {
      try {
        const before = c.manifest;
        const bus = typeof c.bus === "function" ? c.bus() : c.bus;
        const done = changeTeam({ ...c.ctx, change: dir.change, via: `${c.ide} chat`, bus });
        c.manifest = done.manifest;
        leadership = leadershipNote(dir, c, done, secondLeadOf, before);
      } catch (err) {
        leadership = `Leadership directive not applied: ${err.message}`;
      }
    }
  }
  note(c, { turn: "working", doing: null, asked: short(c.got.prompt ?? "") });
  // Cursor takes no text here. It stays new until the first tool, or the end.
  if (!takesText(c.ide, c.event)) {
    if (leadership) leaveNote(c, leadership);
    return {};
  }
  const news = await whatsNew(c, { head: "TheDelegator, from the team's chat. Do what the user asks here, and this before you finish:" });
  const text = [...(leadership ? [leadership] : []), ...takeNotes(c), ...(mine ? [mine] : []), ...(news ? [news] : [])].join("\n\n");
  return text ? { add: text } : {};
}

/** Antigravity has one event for a new prompt and for every step after it. */
async function turn(c) {
  const was = readWindow(c.ctx, c.who, c.got.session);
  const same = was?.turn === "working" && was.asked === short(c.got.prompt ?? "");
  if (!same) return prompt(c);
  note(c, {});
  return urgent(c);
}

/** One line for everybody. It is written without reading the whole history. */
async function announce(c, text, metadata) {
  try {
    const { EVERYONE, postMessage } = await import("../chat.mjs");
    const bus = new MessageBus({ storageDir: c.ctx.storageDir, load: false });
    postMessage({ ...c.ctx, manifest: c.manifest, bus }, { from: PROGRAM, text, chat: EVERYONE, metadata });
  } catch (err) {
    c.log(err); // the edit is still stopped
  }
}

async function before(c) {
  const { tool } = c.got;
  if (tool?.kind === "mcp") return beforeRealTool(c);
  if (tool?.kind !== "edit" && tool?.kind !== "shell") return {};
  const root = c.ctx.repoRoot;
  const cwd = resolve(c.got.cwd ?? root, tool.cwd ?? ".");
  const about = { ...c.ctx, manifest: c.manifest, agent: c.who, cwd, now: c.now() };
  const what = tool.paths.length ? "edit" : "commit";
  let judged = null;
  if (tool.paths.length) judged = judgeEdit({ ...about, paths: tool.paths });
  else if (/\bcommit\b/.test(tool.command)) judged = (await import("../commit-rules.mjs")).judgeCommit({ ...about, command: tool.command });

  const wrong = judged && !judged.ok ? judged : null;
  const stop = wrong?.mode === "block";
  if (!stop && what === "edit") {
    const shared = judged.places.filter((p) => p.main);
    if (shared.length) noteTouched(c.ctx, { agent: c.who, now: c.now(), files: shared.map((p) => ({ path: p.path, before: contentKey(p.abs) })) });
  }
  const at = new Date(c.now()).toISOString();
  note(c, { turn: "working", ...(stop ? {} : { doing: { text: doingNow(tool, { root, cwd, places: judged?.places ?? [] }), at }, did: asksUs(tool) ? undefined : at }) });
  if (!wrong) return {};

  const text = refusal(wrong, { agent: c.who, manifest: c.manifest, repoRoot: root, what });
  const paths = wrong.problems.map((p) => p.path).sort().join("|");
  const day = new Date(c.now()).toISOString().slice(0, 10);
  const { editNews } = await import("./texts.mjs");
  const news = editNews(wrong, { agent: c.who, what, show: (n) => displayName(n, c.manifest) });
  if (news && firstTime(c.ctx, `${wrong.mode}:${what}:${c.who}:${paths}:${day}`, c.now())) await announce(c, news, { kind: stop ? "blocked" : "would-block", about: c.who });
  if (stop) return { deny: text, toUser: news ?? undefined };
  // It goes through, and is explained once.
  return firstTime(c.ctx, `told:${what}:${c.who}:${c.got.session}:${paths}`, c.now()) ? { add: text } : {};
}

async function beforeRealTool(c) {
  const { tool } = c.got;
  const { isRea, judgeTool } = await import("../real-tools.mjs");
  if (!isRea(c.ctx, tool)) return {};
  const at = new Date(c.now()).toISOString();
  note(c, { turn: "working", doing: { text: "Checking with REA", at }, did: at });
  const judge = () => judgeTool({ ...c.ctx, manifest: c.manifest, bus: c.bus }, { agent: c.who, tool: tool.name, args: tool.args, now: c.now() });
  let judged = await judge();
  if (judged.state === "open" && judged.created) {
    // You may be looking at the page right now.
    c.extend(WAIT_FOR_YOU + 10 * SECOND);
    const { readPermission } = await import("../permissions.mjs");
    const until = Date.now() + (c.waitForYou ?? WAIT_FOR_YOU);
    while (Date.now() < until && readPermission(c.ctx, judged.permission.id)?.state === "open") await sleep(300);
    judged = await judge();
  }
  if (!judged.ok) return { deny: judged.text, toUser: `${displayName(c.who, c.manifest)} asks you in the team's chat whether it may use “${judged.title}”.` };
  if (judged.text) return firstTime(c.ctx, `told:rea:${c.who}:${c.got.session}:${tool.name}`, c.now()) ? { add: judged.text } : {};
  if (judged.acts || judged.mode === "off") return {};
  const { earlierUse } = await import("../evidence.mjs");
  const had = earlierUse(c.ctx, judged.key, c.now());
  return had ? { add: `${displayName(had.by, c.manifest)} already checked exactly this today: ${had.check.result || had.check.source}. Look again only if you need something newer.` } : {};
}

async function after(c) {
  const { tool } = c.got;
  if (tool?.kind === "mcp") {
    const { isRea } = await import("../real-tools.mjs");
    if (isRea(c.ctx, tool)) {
      const { noteUse, targetOf, useKey } = await import("../evidence.mjs");
      noteUse(c.ctx, { by: c.who, tool: `REA ${tool.name}`, source: targetOf(tool.args), key: useKey(`rea/${tool.name}`, tool.args), now: c.now() });
    }
  }
  note(c, { turn: "working" });
  if (c.got.helper || !takesText(c.ide, "after")) return {};
  // Cursor takes no text with a prompt, so everything comes with its first tool.
  return urgent(c, { which: takesText(c.ide, "prompt") ? "urgent" : "all" });
}

// ── the end, and listening ───────────────────────────────────────────────────

/** Two hooks of Claude Code hear about the same end at the same moment. This is what both know. */
const endKey = (c) => short(`${c.got.session}|${c.got.turnId ?? ""}|${c.got.lastWords}`);

async function end(c) {
  const done = (turnState, again) => note(c, { turn: turnState, doing: null, ended: { key: endKey(c), again: Boolean(again) } });
  if (c.got.halted) return done("idle"), {};
  const { turnEnd } = await import("../supervisor.mjs");
  const check = turnEnd({ ...c.ctx, manifest: c.manifest, bus: c.bus(), now: c.now(), agent: c.who, session: c.got.session });
  let again = check.again ? `TheDelegator: ${check.again[0].toLowerCase()}${check.again.slice(1)}` : await whatsNew(c, { which: "awaited", head: "TheDelegator: this came in for you while you worked:" }, check.s);
  // Closeout stays owed after the builders finish. Send it back twice, then
  // leave it on delegator_next so a wait for the user cannot loop forever.
  if (!again) {
    const { closeoutFor, plansFor, situation } = await import("../obligations.mjs");
    const look = check.s ?? situation({ ...c.ctx, manifest: c.manifest, bus: c.bus(), now: c.now() });
    const close = closeoutFor(look, c.who);
    const key = `closeout:${c.who}:${c.got.session ?? ""}`;
    if (close && (firstTime(c.ctx, `${key}:1`, c.now()) || firstTime(c.ctx, `${key}:2`, c.now()))) {
      again = `TheDelegator: ${close.text}`;
    }
    // Missing plans stay on delegator_next. Send the lead back twice, then let
    // the turn end so a wait for the user cannot loop forever.
    if (!again) {
      const plans = plansFor(look, c.who);
      const planKey = `plans:${c.who}:${c.got.session ?? ""}`;
      if (plans && (firstTime(c.ctx, `${planKey}:1`, c.now()) || firstTime(c.ctx, `${planKey}:2`, c.now()))) {
        again = `TheDelegator: ${plans.text}`;
      }
    }
  }
  if (again) return done("working", true), { again };

  const { youAreThere } = await import("./team-line.mjs");
  const listens = supervisionOf(c.manifest).listenMinutes > 0 && c.env.DELEGATOR_LISTEN !== "0" && youAreThere(c.ide, c.got, c.env) ? LISTENS[c.ide] : null;
  done(listens ? "listening" : "idle");
  return listens === "inside" ? listening(c) : {};
}

/** Claude Code's second end hook. It runs beside the chat, so you can go on typing. */
async function listen(c) {
  c.extend(30 * SECOND);
  // The first one decides at the same time whether the turn is over.
  for (const until = Date.now() + 20 * SECOND; Date.now() < until; await sleep(200)) {
    const w = readWindow(c.ctx, c.who, c.got.session);
    if (w?.ended?.key === endKey(c)) return w.turn === "listening" && !w.ended.again ? listening(c) : {};
  }
  return {};
}

/** Is the IDE that started this still there? */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/** Wait for something new, and give it to the IDE as its next turn. */
async function listening(c) {
  const wanted = c.listenMs ?? Math.min(supervisionOf(c.manifest).listenMinutes * MINUTE, MOST_LISTENING);
  c.extend(wanted + 30 * SECOND);
  const until = Date.now() + wanted;
  const listener = randomUUID().slice(0, 8);
  note(c, { listener });
  let looked = 0;
  let newest = null;
  for (;;) {
    // You typed something, closed the window, or a newer end listens now.
    const w = readWindow(c.ctx, c.who, c.got.session);
    if (w?.turn !== "listening" || w.listener !== listener) return {};
    const now = newestMessage(c);
    if (now !== newest || Date.now() - looked > LOOK_EVERY) {
      newest = now;
      looked = Date.now();
      note(c, {}); // still here: only the time changes
      c.manifest = loadTeam(c.ctx) ?? c.manifest;
      if (!c.manifest.agents[c.who]) break;
      const again = await whatsNew(c, { which: "awaited", head: "TheDelegator: this came in for you:" });
      if (again) return note(c, { turn: "working", ended: { key: endKey(c), again: true } }), { again };
    }
    // Checked last: what came in at the last moment still counts.
    if (Date.now() >= until || !isAlive(c.parent) || isPaused(c.ctx, c.who)) break;
    await sleep(Math.min(500, Math.max(0, until - Date.now())));
  }
  note(c, { turn: "idle" });
  return {};
}

const MOMENTS = {
  start,
  prompt,
  turn,
  before,
  after,
  end,
  listen,
  stopped: async (c) => (note(c, { turn: "idle", doing: null }), {}),
  close: async (c) => (note(c, { turn: "closed", doing: null }), {}),
};

/**
 * One hook call.
 *
 * @param {object} p
 * @param {string} p.ide       one of IDES in team.mjs
 * @param {string} p.event     one of the moments above
 * @param {string} [p.root]    the project, as install-hooks wrote it
 * @param {string} [p.agent]   the member, when the settings name one
 * @param {object} p.input     what the IDE sent
 * @param {Function} [p.extend]  ask for more time than a hook usually gets
 * @param {Function} [p.taken]   is given the way to undo "seen" when the answer never arrived
 * @returns {Promise<{ stdout: string, stderr: string, code: number }>}
 */
export async function run({ ide, event, root = null, agent = null, input = {}, env = process.env, now = null, extend = () => {}, taken = () => {}, log = () => {}, parent = process.ppid, listenMs, waitForYou }) {
  const quiet = () => writeAnswer(ide, event);
  const moment = MOMENTS[event];
  const got = readInput(ide, input);
  if (!moment || got.foreign) return quiet();
  const project = findProject({ cwd: got.cwd ?? process.cwd(), root, env });
  if (!project.root) return quiet();
  const ctx = { repoRoot: project.root, storageDir: join(project.root, ".delegator", "messages") };
  const manifest = loadTeam(ctx);
  if (!manifest) return quiet();

  let running;
  const model = () => (running === undefined ? (running = got.model ?? (ide === "claude_code" ? modelInLog(got.transcript) : null)) : running);
  const { name: who, unclear } = whoIs({ ide, agent, manifest, ctx, got, model });
  if (!who) {
    const say = unclear && takesText(ide, event) && ["start", "prompt", "turn"].includes(event) && firstTime(ctx, `unclear:${ide}:${got.session}`);
    return say ? writeAnswer(ide, event, { add: `TheDelegator can't tell which member of the team this window is: ${listed(unclear)}. Tell the user to give each of them its own model or its own folder on the Team screen.` }) : quiet();
  }
  if (!readWindow(ctx, who, got.session) && !isHere(got.cwd ?? process.cwd(), ctx.repoRoot)) return quiet();

  let mail = null;
  const c = {
    ide, event, got, ctx, manifest, who, env, extend, log, parent, listenMs, waitForYou,
    now: () => now ?? Date.now(),
    // Only read the log for the model where it matters or is cheap enough: not before every edit.
    model: () => (event === "before" || event === "after" ? (got.model ?? running ?? null) : model()),
    bus: () => (mail ? (mail.syncFromDisk(), mail) : (mail = new MessageBus({ storageDir: ctx.storageDir, persist: true }))),
    shown: [],
  };
  taken(() => giveBack(ctx, { agent: who, ids: c.shown }));
  if (isPaused(ctx, who) && !["stopped", "close"].includes(event)) {
    note(c, { turn: { end: "idle", listen: "idle", start: "idle" }[event] ?? "working" });
    return quiet();
  }

  const answer = await moment(c);
  if (answer.add && !takesText(ide, event)) {
    leaveNote(c, answer.add);
    return writeAnswer(ide, event, { ...answer, add: undefined });
  }
  return writeAnswer(ide, event, answer);
}
