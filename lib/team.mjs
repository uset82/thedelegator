/**
 * Who leads, who backs up, who reviews, and who does what.
 *
 * The person at the PC decides that, and this is the only file that reads or
 * changes it. No name is built in. With nobody chosen, judgement calls go to
 * the person. An agent can propose a change; it takes effect when the person
 * accepts it.
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { MessageBus } from "./bus.mjs";
import { assertDisjoint, globsOverlap } from "./lanes.mjs";
import { lastModel } from "./presence.mjs";
import { createOnce, ensureGitExcluded, keepOutOfGit, listJson, readJson, stamp, stateDir, writeJson, writeText } from "./store.mjs";

export const TEAM_FILE = "agents.manifest.json";
export const LOCAL_TEAM_FILE = ".delegator/agents.manifest.json";

/** Where this project's team file lives: .delegator/ first, legacy root fallback, .delegator/ for new projects. */
export function teamFilePath(repoRoot) {
  const local = join(repoRoot, ".delegator", TEAM_FILE);
  if (existsSync(local)) return local;
  const legacy = join(repoRoot, TEAM_FILE);
  if (existsSync(legacy)) return legacy;
  return local;
}
/** The name used wherever a message or a decision belongs to the person. */
export const HUMAN = "human";
/** The program's own name, for announcements and corrections. */
export const PROGRAM = "delegator";

export const CONTROL_MODES = Object.freeze(["off", "guide", "block"]);
export const SUPERVISION_DEFAULTS = Object.freeze({
  mode: "off",
  answerMinutes: 15,
  reviewMinutes: 45,
  leadSilentMinutes: 30,
  listenMinutes: 10,
  loopMessages: 6,
});

/** The IDEs TheDelegator knows how to talk to. Any other name works too, without hooks. */
export const IDES = Object.freeze({
  claude_code: { label: "Claude Code", names: ["claude", "claudecode"] },
  codex: { label: "Codex", names: ["codex"] },
  antigravity: { label: "Antigravity", names: ["antigravity", "agy"] },
  cursor: { label: "Cursor", names: ["cursor"] },
  opencode: { label: "OpenCode", names: ["opencode"] },
  zcode: { label: "ZCode", names: ["zcode"] },
  workbuddy: { label: "WorkBuddy", names: ["workbuddy", "codebuddy"] },
  dsh: { label: "DeepSeek", names: ["deepseek", "dsh"] },
  stepcode: { label: "StepCode", names: ["stepcode"] },
});

const RESERVED = new Set([HUMAN, PROGRAM, "thedelegator", "all", "everyone", "you", "me", "owner", "user", "lead", "team"]);
/** Base words that always refer to the human participant. */
const HUMAN_WORDS = Object.freeze([HUMAN, "you", "user", "owner"]);
/** Words a human display name may not claim so routing stays unambiguous. */
const HUMAN_RESERVED = new Set([
  ...RESERVED,
  "todos",
  "supervisor",
  "leader",
  "second-lead",
  "second-leader",
  "segundo-lider",
  "secondlead",
  "system",
  "orchestrator",
  "program",
]);
/** Roles that only the person's choice gives. Joining never does. */
const LEADING = new Set(["architect", "lead", "leader", "boss", "delegator", "backup", "reviewer", "coleader", "co-leader", "co-lead", "supervisor", "human", "owner"]);
const IGNORED = Symbol.for("thedelegator.team.ignored");
const PRESERVED_UNSPECIFIED_LEAD = Symbol.for("thedelegator.team.preservedLead");

const clean = (v) => String(v ?? "").trim().toLowerCase();
const squash = (s) => clean(s).replace(/[^a-z0-9]/g, "");
const has = (o, k) => Object.prototype.hasOwnProperty.call(o ?? {}, k);

// ── names ────────────────────────────────────────────────────────────────────

/** The human participant's optional profile in `manifest.human`, defaulting cleanly to "You". */
export function humanOf(manifest = {}) {
  const raw = manifest?.human && typeof manifest.human === "object" && !Array.isArray(manifest.human) ? manifest.human : {};
  const name = String(raw.name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
  const role = String(raw.role ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
  const logoSource = String(raw.logoSource ?? raw.avatar ?? "").trim().slice(0, 300);
  return {
    id: HUMAN,
    name,
    show: name || "You",
    role,
    logoSource,
    configured: Boolean(name || role || logoSource),
  };
}

/** Normalized aliases that resolve to HUMAN ("human", "you", "user", "owner", plus configured name). */
export function humanAliases(manifest = {}) {
  const out = [...HUMAN_WORDS];
  const { name } = humanOf(manifest);
  if (name) {
    const lower = clean(name);
    if (lower && !out.includes(lower) && !findMember(lower, manifest)) out.push(lower);
    const sq = squash(name);
    if (sq && !out.includes(sq) && !findMember(sq, manifest)) out.push(sq);
  }
  return out;
}

/** True when `text` refers to the human participant by reserved alias or configured human name. */
export function isHumanAlias(text, manifest = {}) {
  const wanted = clean(text).replace(/^@/, "");
  if (!wanted) return false;
  if (findMember(wanted, manifest)) return false;
  if (humanAliases(manifest).includes(wanted)) return true;
  const { name } = humanOf(manifest);
  if (!name) return false;
  const sq = squash(wanted);
  return Boolean(sq) && sq === squash(name);
}

/** Which IDE a member runs in: what the team file says, or what its name says. */
export function ideOf(name, cfg = {}) {
  if (has(IDES, cfg?.ide)) return cfg.ide;
  const first = clean(name).split(/[-_ .]/)[0];
  const whole = clean(name).replace(/[-_ .]/g, "");
  for (const [id, ide] of Object.entries(IDES)) if (ide.names.includes(whole)) return id;
  for (const [id, ide] of Object.entries(IDES)) if (ide.names.includes(first)) return id;
  return null;
}

/** A name in a text: "Claude Code", "Claude Code (fast)", "Ada". You are your configured name or "the user" there: IDEs read these texts too. */
export function displayName(name, manifest = {}) {
  const id = clean(name);
  if (id === HUMAN) return humanOf(manifest).name || "the user";
  if (id === PROGRAM) return "TheDelegator";
  if (id === "all") return "Everyone";
  const cfg = manifest.agents?.[id];
  if (typeof cfg?.label === "string" && cfg.label.trim()) return cfg.label.trim().slice(0, 40);
  const plain = id.replace(/[-_]+/g, " ").trim();
  const ide = ideOf(id, cfg);
  if (!ide) return plain ? plain[0].toUpperCase() + plain.slice(1) : "Unknown";
  const { label, names } = IDES[ide];
  if (names.includes(plain.replace(/[ .]/g, ""))) return label;
  const known = names.find((n) => plain.startsWith(`${n} `));
  const rest = known ? plain.slice(known.length).trim() : plain;
  // "claude-code-fast": the second word is part of the IDE's own name.
  const extra = ide === "claude_code" ? rest.replace(/^code\b\s*/, "") : rest;
  return extra ? `${label} (${extra})` : label;
}

export const memberNames = (manifest = {}) => Object.keys(manifest.agents ?? {});

/** The member somebody means: by name, by the label on screen, or by the IDE's name. */
export function findMember(text, manifest = {}) {
  const wanted = clean(text).replace(/^@/, "");
  if (!wanted) return null;
  const names = memberNames(manifest);
  if (names.includes(wanted)) return wanted;
  const squash = (s) => clean(s).replace(/[^a-z0-9]/g, "");
  const same = names.filter((n) => squash(displayName(n, manifest)) === squash(wanted) || squash(n) === squash(wanted));
  return same.length === 1 ? same[0] : null;
}

/** For error messages: every name that would have worked. */
export function validNames(manifest = {}) {
  return [...memberNames(manifest), HUMAN].join(", ");
}

/** Does the model an IDE reports satisfy the one asked for? Unknown counts as yes. */
export function modelMatches(wanted, running) {
  const words = clean(wanted).split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length || !clean(running)) return true;
  const have = clean(running).split(/[^a-z0-9]+/).filter(Boolean);
  return words.every((w) => have.includes(w));
}

// ── who leads ────────────────────────────────────────────────────────────────

const member = (manifest, name) => (has(manifest.agents, clean(name)) ? clean(name) : null);

/**
 * The team as its file states it. Your choice (`leadership.lead`) wins, even
 * when you chose nobody. Without a choice, older team files still count:
 * whoever owns the shared files, then the first architect.
 */
export function leadershipOf(manifest = {}) {
  if (manifest?.[PRESERVED_UNSPECIFIED_LEAD]) {
    const p = manifest[PRESERVED_UNSPECIFIED_LEAD];
    const lead = member(manifest, p.lead);
    const secondLead = member(manifest, p.secondLead);
    const backup = member(manifest, p.backup);
    return {
      lead,
      secondLead: secondLead === lead ? null : secondLead,
      backup: backup === lead ? null : backup,
      reviewer: member(manifest, p.reviewer),
      chosen: false,
    };
  }
  const set = manifest.leadership && typeof manifest.leadership === "object" ? manifest.leadership : {};
  const reviewerByRole = () => memberNames(manifest).find((n) => manifest.agents[n]?.role === "reviewer") ?? null;
  if (has(set, "lead")) {
    const lead = member(manifest, set.lead);
    const secondLead = member(manifest, set.secondLead);
    const backup = member(manifest, set.backup);
    return {
      lead,
      secondLead: secondLead === lead ? null : secondLead,
      backup: backup === lead ? null : backup,
      reviewer: has(set, "reviewer") ? member(manifest, set.reviewer) : null,
      chosen: true,
    };
  }
  const architect = memberNames(manifest).find((n) => manifest.agents[n]?.role === "architect") ?? null;
  const lead = member(manifest, manifest.shared?.owner) ?? architect;
  const secondLead = member(manifest, set.secondLead);
  const backup = member(manifest, set.backup);
  return {
    lead,
    secondLead: secondLead === lead ? null : secondLead,
    backup: backup === lead ? null : backup,
    reviewer: reviewerByRole(),
    chosen: false,
  };
}

/** The member who leads, or null when that is the person's job for now. */
export const leadOf = (manifest = {}) => leadershipOf(manifest).lead;

/** The member chosen as Second Leader for parallel extra tracks, or null. */
export const secondLeadOf = (manifest = {}) => leadershipOf(manifest).secondLead;

/** The delegator explicitly chosen by the user (`chosen: true`), or null when only suggested or vacant. */
export function chosenLeadOf(manifest = {}) {
  const { lead, chosen } = leadershipOf(manifest);
  return chosen ? lead : null;
}

/** Inherited legacy suggestion (`shared.owner` or first `architect`) when the user hasn't chosen yet. */
export function suggestedLeadOf(manifest = {}) {
  const { lead, chosen } = leadershipOf(manifest);
  return chosen ? null : lead;
}

export function supervisionOf(manifest = {}) {
  const set = manifest.supervision && typeof manifest.supervision === "object" ? manifest.supervision : {};
  const out = { ...SUPERVISION_DEFAULTS };
  if (CONTROL_MODES.includes(set.mode)) out.mode = set.mode;
  for (const key of Object.keys(SUPERVISION_DEFAULTS)) {
    if (key === "mode") continue;
    const n = Number(set[key]);
    // Zero turns listening off; nothing else makes sense at zero.
    if (Number.isFinite(n) && (n > 0 || (n === 0 && key === "listenMinutes")) && n <= 1440) out[key] = n;
  }
  return out;
}

// ── what you approved ────────────────────────────────────────────────────────

export const teamDir = (ctx = {}) => join(stateDir(ctx), "team");
const approvedFile = (ctx) => join(teamDir(ctx), "current.json");
const standInFile = (ctx) => join(teamDir(ctx), "stand-in.json");

export const readApproved = (ctx = {}) => readJson(approvedFile(ctx));

const sameChoice = (a, b) => ["lead", "secondLead", "backup", "reviewer"].every((k) => (a?.[k] ?? null) === (b?.[k] ?? null));
const sameControl = (a, b) => Object.keys(SUPERVISION_DEFAULTS).every((k) => a[k] === b[k]);
const sameHuman = (a, b) => {
  const ha = humanOf({ human: a });
  const hb = humanOf({ human: b });
  return ha.name === hb.name && ha.role === hb.role && ha.logoSource === hb.logoSource;
};
const cleanHumanRecord = (raw) => {
  const h = humanOf({ human: raw });
  if (!h.configured) return null;
  return {
    ...(h.name ? { name: h.name } : {}),
    ...(h.role ? { role: h.role } : {}),
    ...(h.logoSource ? { logoSource: h.logoSource } : {}),
  };
};

/**
 * The team file with the leadership and the control you approved. Any agent
 * can write files, so a choice in the file only counts when it is the one you
 * made: none of them becomes the boss, or switches its own control off, by
 * editing it. A difference is kept aside for `teamFileNotice`. While you
 * haven't chosen a lead, older settings keep working as they always did.
 */
export function applyApproved(manifest, ctx = {}) {
  const approved = readApproved(ctx);
  if (!manifest || !approved) return manifest;
  const says = { ...leadershipOf(manifest), control: supervisionOf(manifest), human: cleanHumanRecord(manifest.human) };
  const pinned = { lead: says.lead, secondLead: says.secondLead, backup: says.backup, reviewer: says.reviewer, control: says.control, human: says.human };
  let next = manifest;

  // Always pin the remembered leadership against unapproved manifest edits
  // (including edits to shared.owner or architect ordering when chosen=false).
  const { lead: _lead, secondLead: _secondLead, backup: _backup, reviewer: _reviewer, ...rest } = manifest.leadership ?? {};
  const lead = member(manifest, approved.lead);
  const secondLead = member(manifest, approved.secondLead);
  const backup = member(manifest, approved.backup);
  const reviewer = member(manifest, approved.reviewer);
  const normalizedSecond = secondLead === lead ? null : secondLead;
  const normalizedBackup = backup === lead ? null : backup;
  if (!sameChoice(says, { lead, secondLead: normalizedSecond, backup: normalizedBackup, reviewer }) || Boolean(says.chosen) !== Boolean(approved.chosen)) {
    Object.assign(pinned, { lead, secondLead: normalizedSecond, backup: normalizedBackup, reviewer });
    if (approved.chosen) {
      next = {
        ...next,
        leadership: {
          ...rest,
          lead: lead ?? "",
          ...(normalizedSecond ? { secondLead: normalizedSecond } : {}),
          backup: normalizedBackup ?? "",
          ...(reviewer ? { reviewer } : {}),
        },
      };
    } else {
      next = { ...next, leadership: { ...rest, ...(normalizedSecond ? { secondLead: normalizedSecond } : {}) } };
      Object.defineProperty(next, PRESERVED_UNSPECIFIED_LEAD, {
        value: { lead, secondLead: normalizedSecond, backup: normalizedBackup, reviewer },
        enumerable: false,
      });
    }
  }
  if (approved.control && !sameControl(says.control, approved.control)) {
    pinned.control = supervisionOf({ supervision: approved.control });
    next = { ...next, supervision: { ...(manifest.supervision ?? {}), ...pinned.control } };
  }
  if (has(approved, "human") && !sameHuman(says.human, approved.human)) {
    pinned.human = cleanHumanRecord(approved.human);
    next = { ...next };
    if (pinned.human) next.human = pinned.human;
    else delete next.human;
  }
  if (next !== manifest) Object.defineProperty(next, IGNORED, { value: { says, approved: pinned }, enumerable: false });
  return next;
}

/** What the team file says that you haven't approved, or null. */
export const teamFileNotice = (manifest) => manifest?.[IGNORED] ?? null;

export function readTeamFile(repoRoot) {
  const file = teamFilePath(repoRoot);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && parsed.agents && typeof parsed.agents === "object" ? parsed : null;
  } catch {
    return null; // half-saved; the caller keeps what it had
  }
}

/** The team from disk, as approved. Null when there is no readable team file. */
export const loadTeam = (ctx = {}) => {
  const manifest = readTeamFile(ctx.repoRoot);
  return manifest ? applyApproved(manifest, ctx) : null;
};

/**
 * Remember who leads the first time TheDelegator runs in a project. From then
 * on an edit to the file can't make somebody the boss behind your back.
 */
export function rememberTeam(ctx = {}, { now = new Date() } = {}) {
  if (readApproved(ctx)) return false;
  const manifest = readTeamFile(ctx.repoRoot);
  if (!manifest) return false;
  const { lead, secondLead, backup, reviewer, chosen } = leadershipOf(manifest);
  const at = new Date(now).toISOString();
  writeJson(approvedFile(ctx), { version: 1, lead, secondLead, backup, reviewer, chosen, control: supervisionOf(manifest), controlSince: at, at, by: HUMAN, via: "team file" });
  return true;
}

// ── who leads right now ──────────────────────────────────────────────────────

export function setStandIn(ctx, record) {
  if (record) writeJson(standInFile(ctx), record);
  else writeJson(standInFile(ctx), { ended: true });
}

/** The model a member last ran with doesn't match the one you asked for. */
export function wrongModel(manifest, name, ctx = {}) {
  const wanted = manifest.agents?.[name]?.model;
  if (!wanted) return null;
  const running = lastModel(ctx, name);
  return modelMatches(wanted, running) ? null : { wanted, running };
}

/**
 * Who takes the judgement calls at this moment: the delegator, the backup
 * while the delegator is silent or runs another model, or the person.
 */
export function activeLead(manifest = {}, ctx = {}) {
  const { lead, backup } = leadershipOf(manifest);
  if (!lead) return { name: null, lead: null, backup, standIn: false, reason: null, since: null };
  const model = wrongModel(manifest, lead, ctx);
  const record = readJson(standInFile(ctx));
  const silent = record && !record.ended && record.lead === lead ? record : null;
  if (!model && !silent) return { name: lead, lead, backup, standIn: false, reason: null, since: null };
  const usable = backup && !wrongModel(manifest, backup, ctx) ? backup : null;
  return {
    name: usable,
    lead,
    backup,
    standIn: Boolean(usable),
    reason: model ? "model" : "silent",
    since: silent?.since ?? null,
    ...(model ? { model } : {}),
  };
}

/** Active primary delegator (or stand-in backup) and active Second Leader. */
export function activeLeaders(manifest = {}, ctx = {}) {
  const primary = activeLead(manifest, ctx).name;
  const rawSecond = secondLeadOf(manifest);
  const second = rawSecond && rawSecond !== primary && !wrongModel(manifest, rawSecond, ctx) ? rawSecond : null;
  return { primary, second, all: [primary, second].filter(Boolean) };
}

/** True when `name` is currently leading either the primary track or as Second Leader. */
export function isLeader(name, manifest = {}, ctx = {}) {
  const who = clean(name);
  return Boolean(who) && activeLeaders(manifest, ctx).all.includes(who);
}

/**
 * Parse a direct natural-language leadership directive typed by the human
 * (in Spanish or English, in an IDE's chat or on the web page).
 *
 * Returns null unless the text contains a clear, non-question, non-code-fenced
 * human appointment or revocation directive.
 */
export function parseHumanLeadershipDirective(text, { targetAgent = null, manifest = {} } = {}) {
  if (typeof text !== "string" || !text.trim()) return null;
  const stripped = text.replace(/```[\s\S]*?```/g, " ").trim();
  if (!stripped) return null;
  const norm = (s) =>
    String(s ?? "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();

  const fallback = targetAgent ? findMember(targetAgent, manifest) : null;
  const PRONOUNS = new Set(["tu", "usted", "vos", "you", "el", "ella", "quien", "who", "alguien", "somebody", "someone", "nobody", "none", "nadie"]);

  const mentionedMember = (rawLine) => {
    const hits = [];
    for (const m of rawLine.matchAll(/@([a-zA-Z0-9._-]+)/g)) {
      const found = findMember(m[1], manifest);
      if (found && !hits.includes(found)) hits.push(found);
    }
    return hits.length === 1 ? hits[0] : null;
  };

  const lines = stripped
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith(">"))
    .slice(0, 6);

  for (const rawLine of lines) {
    if (/\?\s*$/.test(rawLine)) continue;
    const line = norm(rawLine).replace(/[.!;]+$/g, "").trim();
    if (!line || line.length > 180) continue;

    // 1. Revoke Second Leader
    if (
      /^(?:@?[a-z0-9._-]+\s*[,:]?\s*)?(?:ya no eres|dejas de ser|no eres mas|you are no longer|you're no longer|stop being)\s+(?:el\s+|la\s+|the\s+)?(?:segundo|second)\s+(?:leader|lider|lead)$/.test(line) ||
      /^(?:quita|elimina|remueve|remove|clear|unset|drop)\s+(?:al\s+|el\s+|the\s+)?(?:segundo|second)\s+(?:leader|lider|lead)(?:\s+@?[a-z0-9._-]+)?$/.test(line) ||
      /^(?:sin|no)\s+(?:segundo|second)\s+(?:leader|lider|lead)$/.test(line)
    ) {
      return { kind: "secondLead", action: "revoke", agent: null, change: { secondLead: "" } };
    }

    // 2. Explicit named Second Leader ("make grace second leader", "@grok sera el segundo leader")
    const namedMake = /^(?:make|set|appoint|name|haz(?:\s+a)?|nombra(?:\s+a)?|pon(?:\s+a)?)\s+(@?[a-z0-9 ._-]+?)\s+(?:as\s+|como\s+)?(?:the\s+|el\s+|la\s+)?(?:segundo|second)\s+(?:leader|lider|lead)(?:\s+(?:now|ahora))?$/.exec(line);
    if (namedMake) {
      const candidate = namedMake[1].replace(/^@/, "").trim();
      const who = !PRONOUNS.has(candidate) ? findMember(candidate, manifest) : null;
      if (who) return { kind: "secondLead", action: "appoint", agent: who, change: { secondLead: who } };
      return null;
    }

    const namedIs = /^(@?[a-z0-9 ._-]+?)\s+(?:ahora\s+)?(?:sera|va a ser|will be|is now|es ahora|shall be)\s+(?:el\s+|la\s+|the\s+)?(?:segundo|second)\s+(?:leader|lider|lead)(?:\s+(?:ahora|now))?$/.exec(line);
    if (namedIs) {
      const candidate = namedIs[1].replace(/^@/, "").trim();
      if (!PRONOUNS.has(candidate)) {
        const who = findMember(candidate, manifest);
        if (who) return { kind: "secondLead", action: "appoint", agent: who, change: { secondLead: who } };
        return null;
      }
    }

    // 3. Direct 2nd-person Second Leader ("ahora tu seras el segundo leader", "you are the second leader")
    if (
      /^(?:@[a-z0-9._-]+\s*[,:]?\s*)?(?:(?:desde|a partir de)\s+ahora\s+|ahora\s+)?(?:tu\s+|usted\s+)?(?:seras|eres|vas a ser|actua como|actuaras como|se|toma)\s+(?:el\s+|la\s+)?(?:segundo\s+(?:leader|lider|lead|mando)|second\s+(?:leader|lead))(?:\s+ahora)?$/.test(line) ||
      /^(?:@[a-z0-9._-]+\s*[,:]?\s*)?(?:from now on\s+|now\s+)?(?:you(?:\s+are|'re|\s+will\s+be)|be|act\s+as|take(?:\s+over\s+as|\s+the)?)\s+(?:the\s+|our\s+)?second\s+(?:leader|lead)(?:\s+now)?$/.test(line)
    ) {
      const who = mentionedMember(rawLine) ?? fallback;
      if (who) return { kind: "secondLead", action: "appoint", agent: who, change: { secondLead: who } };
    }

    // 4. Main Delegator direct human appointment ("you are the main delegator now", "ahora tu seras el main delegator")
    const namedMain = /^(?:make|set|appoint|haz(?:\s+a)?|nombra(?:\s+a)?)\s+(@?[a-z0-9 ._-]+?)\s+(?:as\s+|como\s+)?(?:the\s+|el\s+|la\s+)?(?:main\s+(?:delegator|leader|lead)|delegator\s+principal|lider\s+principal)(?:\s+(?:now|ahora))?$/.exec(line);
    if (namedMain) {
      const candidate = namedMain[1].replace(/^@/, "").trim();
      const who = !PRONOUNS.has(candidate) ? findMember(candidate, manifest) : null;
      if (who) return { kind: "lead", action: "appoint", agent: who, change: { lead: who } };
      return null;
    }

    if (
      /^(?:@[a-z0-9._-]+\s*[,:]?\s*)?(?:(?:desde\s+)?ahora\s+)?(?:tu\s+)?(?:seras|eres|vas a ser)\s+(?:el\s+|la\s+)?(?:main\s+(?:delegator|leader|lead)|delegator\s+principal|lider\s+principal)(?:\s+ahora)?$/.test(line) ||
      /^(?:@[a-z0-9._-]+\s*[,:]?\s*)?(?:now\s+)?you(?:\s+are|'re|\s+will\s+be)\s+(?:the\s+)?main\s+(?:delegator|leader|lead)(?:\s+now)?$/.test(line)
    ) {
      const who = mentionedMember(rawLine) ?? fallback;
      if (who) return { kind: "lead", action: "appoint", agent: who, change: { lead: who } };
    }
  }
  return null;
}

/**
 * Who reviews a delivery. In this order: the reviewer named in the task, the
 * one you chose, the IDE that gave the task, your delegator, its backup, you.
 * Never the author. `skip` leaves out whoever can't be reached.
 */
export function reviewerFor({ manifest = {}, ctx = {}, author, assignedBy = null, named = null, skip = [] } = {}) {
  const { lead, secondLead, backup, reviewer, chosen } = leadershipOf(manifest);
  const out = new Set([clean(author), ...skip.map(clean)]);
  const able = (name) => name && !out.has(name) && !wrongModel(manifest, name, ctx);
  // A "reviewer" role in an older team file is a hint. Your choice is not.
  const order = [member(manifest, named), chosen && reviewer, member(manifest, assignedBy), activeLead(manifest, ctx).name, secondLead, lead && backup, reviewer];
  return order.find(able) ?? HUMAN;
}

// ── changing it ──────────────────────────────────────────────────────────────

export class TeamError extends Error {}

const GLOB = /^[^\0\\:"|<>]{1,200}$/;

export function cleanFiles(value) {
  const list = (Array.isArray(value) ? value : String(value ?? "").split(",")).map((s) => String(s).trim().replaceAll("\\", "/").replace(/^\.\//, "")).filter(Boolean);
  for (const glob of list) {
    if (!GLOB.test(glob) || glob.startsWith("/") || glob.split("/").includes("..")) {
      throw new TeamError(`"${glob}" is not a path inside this project. Write it like src/pages/**.`);
    }
  }
  return [...new Set(list)];
}

function checkNewName(name) {
  const id = clean(name);
  if (!/^[a-z0-9][a-z0-9 ._-]{0,39}$/.test(id)) throw new TeamError(`"${name}" can't be used as a name. Use letters, numbers, spaces, dots and dashes.`);
  if (RESERVED.has(id)) throw new TeamError(`"${id}" is a reserved name. Pick another one.`);
  return id;
}

function mustBeMember(manifest, value, what) {
  const text = clean(value);
  if (!text || ["none", "nobody", "-"].includes(text)) return null;
  const found = findMember(text, manifest);
  if (!found) throw new TeamError(`${what}: nobody here is called "${value}". The team is: ${memberNames(manifest).join(", ") || "empty"}.`);
  return found;
}

/** Keep the file's own line endings and last newline, so a change shows as a change. */
function saveTeamFile(repoRoot, manifest) {
  const file = teamFilePath(repoRoot);
  let old = "";
  try {
    old = readFileSync(file, "utf8");
  } catch {}
  let text = JSON.stringify(manifest, null, 2);
  if (!old || /\n$/.test(old)) text += "\n";
  if (/\r\n/.test(old)) text = text.replace(/\n/g, "\r\n");
  if (text !== old) writeText(file, text);
  if (file === join(repoRoot, ".delegator", TEAM_FILE)) {
    keepOutOfGit(join(repoRoot, ".delegator"));
    ensureGitExcluded(repoRoot);
  }
}

function approveAndSave(ctx, manifest, { at, via, preserveLead = null }) {
  const was = readApproved(ctx);
  const current = preserveLead ?? leadershipOf(manifest);
  const { lead, secondLead, backup, reviewer, chosen } = current;
  const control = supervisionOf(manifest);
  // Waiting times start when control starts, not in the weeks before.
  const controlSince = was?.control?.mode === control.mode ? (was.controlSince ?? at) : at;
  const trackHuman = has(manifest, "human") || has(was, "human");
  const human = trackHuman ? cleanHumanRecord(manifest.human) : undefined;
  writeJson(approvedFile(ctx), { version: 1, lead, secondLead, backup, reviewer, chosen, control, controlSince, ...(trackHuman ? { human } : {}), at, by: HUMAN, via });
  try {
    saveTeamFile(ctx.repoRoot, manifest);
  } catch (err) {
    if (was) writeJson(approvedFile(ctx), was);
    throw err;
  }
}

const list = (words) => (words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : (words[0] ?? ""));

function validateLogoSource(rawValue, label = "Logo URL") {
  const rawUrl = String(rawValue ?? "").trim().slice(0, 300);
  if (rawUrl) {
    const isLocal = /^\/ui\/[\w./-]+$/.test(rawUrl) && !rawUrl.includes("..");
    let isHttps = false;
    if (!isLocal) {
      try {
        isHttps = new URL(rawUrl).protocol === "https:";
      } catch {}
    }
    if (!isLocal && !isHttps) throw new TeamError(`${label} must be an https:// link or a local /ui/ asset path.`);
  }
  return rawUrl;
}

function collidesWithHuman(rawValue, manifest) {
  const { name } = humanOf(manifest);
  if (!name) return false;
  const wanted = clean(rawValue);
  if (!wanted) return false;
  if (wanted === clean(name)) return true;
  const sq = squash(wanted);
  return Boolean(sq) && sq === squash(name);
}

function assertHumanDistinct(manifest) {
  const { name } = humanOf(manifest);
  if (!name) return;
  const lower = clean(name);
  const sq = squash(name);
  if (HUMAN_RESERVED.has(lower) || (sq && HUMAN_RESERVED.has(sq))) {
    throw new TeamError(`"${name}" is a reserved name. Pick another display name for the human profile.`);
  }
  const conflict = memberNames(manifest).find((n) => {
    const dn = displayName(n, manifest);
    return clean(n) === lower || clean(dn) === lower || (sq && (squash(n) === sq || squash(dn) === sq));
  });
  if (conflict) throw new TeamError(`"${name}" is already used by ${displayName(conflict, manifest)}. Pick another name.`);
  const matched = findMember(name, manifest);
  if (matched) throw new TeamError(`"${name}" is already used by ${displayName(matched, manifest)}. Pick another name.`);
}

/**
 * Apply a change the person asked for. `change` may hold:
 *   lead, backup, reviewer, sharedOwner   a member, or "" for nobody
 *   members: { name: { owns, job, model, ide, label, worktree, branch, remove } }
 *   human: { name, role, logoSource } (or null to clear)
 *   supervision: { mode, answerMinutes, ... }
 */
function applyChange(manifest, change) {
  const next = structuredClone(manifest);
  const show = (n) => displayName(n, next);
  const said = [];
  const touched = new Set();
  next.agents ??= {};

  // A name the file still has for somebody who isn't here is no choice of
  // yours: who joins under it later gets no role by that.
  for (const k of ["lead", "secondLead", "backup", "reviewer"]) if (next.leadership?.[k] && !member(next, next.leadership[k])) next.leadership[k] = "";
  if (next.shared?.owner && !member(next, next.shared.owner)) next.shared.owner = "";

  for (const [raw, patch] of Object.entries(change.members ?? {})) {
    const known = findMember(raw, next);
    if (patch?.remove) {
      if (!known) throw new TeamError(`Nobody here is called "${raw}".`);
      said.push(`${show(known)} left the team.`);
      if (leadershipOf(next).lead === known) said.push("There is no delegator now. Questions and reviews go to the user.");
      delete next.agents[known];
      if (next.shared?.owner === known) next.shared.owner = "";
      for (const k of ["lead", "secondLead", "backup", "reviewer"]) if (clean(next.leadership?.[k]) === known) next.leadership[k] = "";
      touched.add(`agents.${known}`).add("shared").add("leadership");
      continue;
    }
    const id = known ?? checkNewName(raw);
    if (!known && collidesWithHuman(id, next)) throw new TeamError(`"${raw}" is already used by the human profile. Pick another name.`);
    const beforeShow = known ? show(id) : null;
    if (!known) {
      next.agents[id] = { role: "builder", branch: `feat/${id.replace(/[ .]+/g, "-")}`, owns: [] };
    }
    const cfg = next.agents[id];
    if (has(patch, "label")) {
      const value = String(patch.label ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
      if (value && collidesWithHuman(value, next)) throw new TeamError(`"${value}" is already used by the human profile. Pick another name.`);
      if (value !== (cfg.label ?? "")) {
        if (value) cfg.label = value;
        else delete cfg.label;
        if (known) said.push(value ? `${beforeShow} is now named ${show(id)}.` : `${beforeShow} uses its default name now.`);
      }
    }
    if (!known) said.push(`${show(id)} joined the team.`);
    if (has(patch, "ide")) {
      if (patch.ide && !has(IDES, patch.ide)) throw new TeamError(`Unknown IDE "${patch.ide}". Known: ${Object.keys(IDES).join(", ")}.`);
      const was = ideOf(id, cfg);
      if (patch.ide) cfg.ide = patch.ide;
      else delete cfg.ide;
      const now = ideOf(id, cfg);
      if (known && now !== was) said.push(now ? `${id} works in ${IDES[now].label} now.` : `Nobody said which IDE ${id} works in.`);
    }
    if (has(patch, "logoSource")) {
      const rawUrl = validateLogoSource(patch.logoSource, "Logo URL");
      if (rawUrl !== (cfg.logoSource ?? "")) {
        if (rawUrl) cfg.logoSource = rawUrl;
        else delete cfg.logoSource;
        if (known) said.push(rawUrl ? `${show(id)}'s logo URL updated.` : `${show(id)}'s custom logo URL cleared.`);
      }
    }
    if (has(patch, "owns")) {
      const owns = cleanFiles(patch.owns);
      if (JSON.stringify(owns) !== JSON.stringify(cfg.owns ?? [])) {
        cfg.owns = owns;
        said.push(owns.length ? `${show(id)} now edits ${list(owns)}.` : `${show(id)} edits no files of its own now.`);
      }
    }
    if (has(patch, "job")) {
      const job = String(patch.job ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
      if (job !== (cfg.title ?? "")) {
        cfg.title = job;
        said.push(job ? `${show(id)}'s job: ${job}` : `${show(id)} has no job written down now.`);
      }
    }
    if (has(patch, "model")) {
      const model = String(patch.model ?? "").trim().slice(0, 60);
      if (model !== (cfg.model ?? "")) {
        if (model) cfg.model = model;
        else delete cfg.model;
        said.push(model ? `${show(id)} should run ${model}.` : `${show(id)} may run any model.`);
      }
    }
    for (const key of ["worktree", "branch"]) {
      if (!has(patch, key)) continue;
      const value = String(patch[key] ?? "").trim().slice(0, 200);
      if (value) cfg[key] = value;
      else if (key !== "branch") delete cfg[key];
    }
    touched.add(`agents.${id}`);
  }

  const before = leadershipOf(next);
  const wants = ["lead", "secondLead", "backup", "reviewer"].filter((k) => has(change, k));
  if (wants.length) {
    const lead = has(change, "lead") ? mustBeMember(next, change.lead, "Delegator") : before.lead;
    let secondLead = has(change, "secondLead") ? mustBeMember(next, change.secondLead, "Second leader") : before.secondLead;
    let backup = has(change, "backup") ? mustBeMember(next, change.backup, "Backup") : before.backup;
    let reviewer = has(change, "reviewer") ? mustBeMember(next, change.reviewer, "Reviewer") : before.reviewer;
    if (lead && secondLead === lead) {
      if (has(change, "secondLead") && has(change, "lead")) throw new TeamError(`${show(lead)} can't be both the delegator and the second leader.`);
      if (has(change, "secondLead")) throw new TeamError(`${show(lead)} is already the delegator, so pick another second leader, or none.`);
      secondLead = null; // the second leader was promoted
    }
    if (lead && backup === lead) {
      if (has(change, "backup") && has(change, "lead")) throw new TeamError(`${show(lead)} can't back itself up. Pick another backup, or none.`);
      if (has(change, "backup")) throw new TeamError(`${show(lead)} is the delegator, so it can't be the backup too.`);
      backup = null; // the backup was promoted
    }
    if (reviewer && reviewer === lead && !has(change, "reviewer")) reviewer = null; // it reviews anyway
    const { mode, equalCoLeaders, ...rest } = next.leadership ?? {};
    next.leadership = {
      ...rest,
      ...(lead ? {} : { mode, equalCoLeaders }),
      lead: lead ?? "",
      ...(secondLead ? { secondLead } : { secondLead: "" }),
      backup: backup ?? "",
      ...(reviewer ? { reviewer } : { reviewer: "" }),
    };
    for (const k of ["mode", "equalCoLeaders"]) if (next.leadership[k] === undefined) delete next.leadership[k];
    if (!before.chosen && !has(change, "lead")) delete next.leadership.lead;
    if (!secondLead) delete next.leadership.secondLead;
    if (!reviewer) delete next.leadership.reviewer;
    // Older readers look at roles, so roles say the same thing.
    for (const [name, cfg] of Object.entries(next.agents)) {
      const role = name === lead ? "architect" : name === secondLead ? "coleader" : name === reviewer ? "reviewer" : LEADING.has(clean(cfg.role)) || !cfg.role ? "builder" : cfg.role;
      if (role !== cfg.role) {
        cfg.role = role;
        touched.add(`agents.${name}`);
      }
    }
    if (lead !== before.lead) said.push(lead ? `${show(lead)} is the delegator now.` : "There is no delegator now. Questions and reviews go to the user.");
    if (secondLead !== before.secondLead) said.push(secondLead ? `${show(secondLead)} is the second leader now.` : "There is no second leader.");
    if (backup !== before.backup) said.push(backup ? `${show(backup)} is the backup.` : "There is no backup.");
    if (reviewer !== before.reviewer) said.push(reviewer ? `${show(reviewer)} reviews the work.` : "Nobody was picked just for reviews.");
    if (!before.chosen && !said.length) said.push(lead ? `${show(lead)} stays the delegator.` : "There is still no delegator. Questions and reviews go to the user.");
    touched.add("leadership");
  }

  if (has(change, "sharedOwner")) {
    const owner = mustBeMember(next, change.sharedOwner, "Shared files");
    if ((owner ?? "") !== (next.shared?.owner ?? "")) {
      next.shared = { ...(next.shared ?? { paths: [] }), owner: owner ?? "" };
      said.push(owner ? `${show(owner)} edits the shared files.` : "Nobody edits the shared files without asking.");
      touched.add("shared");
    }
  }

  if (change.supervision) {
    const was = supervisionOf(next);
    const patch = change.supervision;
    if (has(patch, "mode") && !CONTROL_MODES.includes(patch.mode)) throw new TeamError(`Control is one of: ${CONTROL_MODES.join(", ")}.`);
    const merged = { ...was };
    for (const key of Object.keys(SUPERVISION_DEFAULTS)) {
      if (!has(patch, key)) continue;
      if (key === "mode") merged.mode = patch.mode;
      else {
        const n = Number(patch[key]);
        if (!Number.isFinite(n) || n < 0 || n > 1440 || (n === 0 && key !== "listenMinutes")) throw new TeamError(`${key} must be a number of ${key === "loopMessages" ? "messages" : "minutes"} between 1 and 1440.`);
        merged[key] = n;
      }
    }
    if (JSON.stringify(merged) !== JSON.stringify(was) || !next.supervision) {
      next.supervision = { ...(next.supervision ?? {}), ...merged };
      if (merged.mode !== was.mode) {
        said.push({ off: "Control is off.", guide: "Control is on: it explains mistakes and blocks nothing.", block: "Control is on: it explains mistakes and blocks edits in somebody else's files." }[merged.mode]);
      } else if (JSON.stringify(merged) !== JSON.stringify(was)) said.push("The waiting times changed.");
      touched.add("supervision");
    }
  }

  if (has(change, "human")) {
    const beforeHuman = humanOf(next);
    const patch = change.human === null ? { name: "", role: "", logoSource: "" } : change.human;
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new TeamError("Human profile change must be an object or null.");
    let name = beforeHuman.name;
    let role = beforeHuman.role;
    let logoSource = beforeHuman.logoSource;
    if (has(patch, "name")) {
      const candidate = String(patch.name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
      if (candidate) {
        const lower = clean(candidate);
        const sq = squash(candidate);
        if (HUMAN_RESERVED.has(lower) || (sq && HUMAN_RESERVED.has(sq))) {
          throw new TeamError(`"${candidate}" is a reserved name. Pick another display name for the human profile.`);
        }
        const conflict = memberNames(next).find((n) => {
          const dn = displayName(n, next);
          return clean(n) === lower || clean(dn) === lower || (sq && (squash(n) === sq || squash(dn) === sq));
        });
        if (conflict) throw new TeamError(`"${candidate}" is already used by ${displayName(conflict, next)}. Pick another display name.`);
      }
      name = candidate;
    }
    if (has(patch, "role")) {
      role = String(patch.role ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
    }
    if (has(patch, "logoSource") || has(patch, "avatar")) {
      logoSource = validateLogoSource(has(patch, "logoSource") ? patch.logoSource : patch.avatar, "Avatar URL");
    }
    const updated = cleanHumanRecord({ name, role, logoSource });
    if (!sameHuman(beforeHuman, updated)) {
      if (updated) next.human = updated;
      else delete next.human;
      if (name !== beforeHuman.name) said.push(name ? `The user's name in chat is now ${name}.` : "The user's custom chat name was cleared.");
      if (role !== beforeHuman.role) said.push(role ? `The user's role is now ${role}.` : "The user's custom role was cleared.");
      if (logoSource !== beforeHuman.logoSource) said.push(logoSource ? "The user's avatar URL updated." : "The user's custom avatar URL cleared.");
      touched.add("human");
    }
  }

  const problems = assertDisjoint(next, show);
  if (problems.length) throw new TeamError(`Two IDEs can't edit the same files: ${problems.join("; ")}.`);
  assertHumanDistinct(next);
  return { next, said, touched: [...touched] };
}

const pick = (manifest, path) => {
  const [head, ...rest] = path.split(".");
  return rest.length ? (manifest.agents?.[rest.join(".")] ?? null) : (manifest[head] ?? null);
};

function announce(ctx, content, metadata = {}, bus = null) {
  const target = bus ?? new MessageBus({ storageDir: ctx.storageDir || join(ctx.repoRoot, ".delegator", "messages"), persist: true });
  return target.publish({
    sender: PROGRAM,
    receiver: "all",
    role: "system",
    type: "system_event",
    content,
    metadata: { chat: "everyone", kind: "team", to: [], ...metadata },
  });
}

/**
 * Change the team. Callers must have made sure it is the person asking: the
 * page (same-origin browser request), a real terminal, or a `team:` line typed
 * in an IDE's chat. Agents go through `proposeTeamChange`.
 */
export function changeTeam({ repoRoot, storageDir = null, change = {}, via = "page", bus = null, now = stamp() } = {}) {
  const ctx = { repoRoot, storageDir };
  const onDisk = readTeamFile(repoRoot);
  if (!onDisk) throw new TeamError(`No readable ${TEAM_FILE} in ${repoRoot}. Run "delegator init" there first.`);
  const manifest = applyApproved(onDisk, ctx);
  const priorLeadership = leadershipOf(manifest);
  const { next, said, touched } = applyChange(manifest, change);
  const touchesPrimaryLead = has(change, "lead");
  const removedPriorLead = priorLeadership.lead && !member(next, priorLeadership.lead);
  const after = leadershipOf(next);
  // Keep file ownership (sharedOwner) and secondary roles separate from primary lead choice until lead is explicitly chosen or removed.
  const preserveLead = !touchesPrimaryLead && !removedPriorLead && !priorLeadership.chosen
    ? {
        lead: member(next, priorLeadership.lead),
        secondLead: member(next, after.secondLead),
        backup: member(next, after.backup),
        reviewer: member(next, after.reviewer),
        chosen: false,
      }
    : null;
  const at = new Date(now).toISOString();
  const id = `${at.replace(/[:.]/g, "-")}_${randomUUID().slice(0, 6)}`;

  if (!said.length && JSON.stringify(next) === JSON.stringify(onDisk)) return { changed: [], manifest: applyApproved(next, ctx), id: null };
  // The approval first: whoever reads between the two writes sees your choice.
  approveAndSave(ctx, next, { at, via, preserveLead });
  const effective = applyApproved(next, ctx);
  // You chose again, so nobody counts as silent from before.
  if (has(change, "lead") || has(change, "backup")) setStandIn(ctx, null);
  writeJson(join(teamDir(ctx), "history", `${id}.json`), {
    id,
    at,
    by: HUMAN,
    via,
    said,
    before: Object.fromEntries(touched.map((path) => [path, pick(manifest, path)])),
    after: Object.fromEntries(touched.map((path) => [path, pick(next, path)])),
  });
  if (said.length) announce(ctx, said.join(" "), { change: id }, bus);
  return { changed: said, manifest: effective, id };
}

export const teamHistory = (ctx = {}) => listJson(join(teamDir(ctx), "history"));

/** Put back what the last change (or the given one) replaced, and nothing else. */
export function undoTeamChange({ repoRoot, storageDir = null, id = null, via = "page", bus = null, now = stamp() } = {}) {
  const ctx = { repoRoot, storageDir };
  const all = teamHistory(ctx);
  const undone = new Set(all.map((h) => h.undoes).filter(Boolean));
  const entry = id ? all.find((h) => h.id === id) : all.filter((h) => !h.undoes && !undone.has(h.id)).at(-1);
  if (!entry) throw new TeamError("There is no team change to undo.");
  const onDisk = readTeamFile(repoRoot);
  if (!onDisk) throw new TeamError(`No readable ${TEAM_FILE} in ${repoRoot}.`);
  const next = structuredClone(applyApproved(onDisk, ctx));
  const before = {};
  for (const [path, value] of Object.entries(entry.before)) {
    before[path] = pick(next, path);
    const [head, ...rest] = path.split(".");
    if (!rest.length) {
      if (value === null) delete next[head];
      else next[head] = value;
    } else if (value === null) delete next.agents[rest.join(".")];
    else next.agents[rest.join(".")] = value;
  }
  const problems = assertDisjoint(next);
  if (problems.length) throw new TeamError(`Undoing that would give two IDEs the same files: ${problems.join("; ")}.`);
  assertHumanDistinct(next);
  const at = new Date(now).toISOString();
  const newId = `${at.replace(/[:.]/g, "-")}_${randomUUID().slice(0, 6)}`;
  const { lead } = leadershipOf(next);
  approveAndSave(ctx, next, { at, via });
  const said = [`Undone: ${entry.said.join(" ")} ${lead ? `${displayName(lead, next)} is the delegator.` : "There is no delegator."}`];
  writeJson(join(teamDir(ctx), "history", `${newId}.json`), { id: newId, at, by: HUMAN, via, said, undoes: entry.id, before, after: entry.before });
  announce(ctx, said.join(" "), { change: newId }, bus);
  return { changed: said, manifest: next, id: newId };
}

/** The person accepts what somebody wrote into the team file by hand. */
export function acceptTeamFile({ repoRoot, storageDir = null, via = "page", bus = null } = {}) {
  const ctx = { repoRoot, storageDir };
  const notice = teamFileNotice(loadTeam(ctx));
  if (!notice) return { changed: [], manifest: loadTeam(ctx), id: null };
  const { lead, secondLead, backup, reviewer, control, human } = notice.says;
  const change = sameChoice(notice.says, notice.approved) ? {} : { lead: lead ?? "", secondLead: secondLead ?? "", backup: backup ?? "", reviewer: reviewer ?? "" };
  if (!sameControl(control, notice.approved.control)) change.supervision = control;
  if (!sameHuman(human, notice.approved.human)) change.human = human ?? null;
  return changeTeam({ repoRoot, storageDir, change, via, bus });
}

/** Keep the approved team and put it back into the file. */
export function keepApprovedTeam({ repoRoot, storageDir = null } = {}) {
  const team = loadTeam({ repoRoot, storageDir });
  if (team && teamFileNotice(team)) saveTeamFile(repoRoot, team);
  return team;
}

// ── proposals ────────────────────────────────────────────────────────────────

const proposalFile = (ctx, id, end = "json") => join(teamDir(ctx), "proposals", `${id}.${end}`);
export const NOT_OPEN = "That proposal is no longer open.";

export const readProposal = (ctx, id) => (/^p[a-z0-9]{6,24}$/.test(String(id)) ? readJson(proposalFile(ctx, id)) : null);
export const saveProposal = (ctx, p) => writeJson(proposalFile(ctx, p.id), p);
export const listProposals = (ctx = {}) => listJson(join(teamDir(ctx), "proposals"));
export const openProposals = (ctx = {}) => listProposals(ctx).filter((p) => p.state === "open");

/** Put something to the person. It stands in the chat and waits there for a yes or a no. */
export function putToUser(ctx, what, text, { taskId = null, bus = null, now = new Date() } = {}) {
  const id = `p${new Date(now).getTime().toString(36)}${randomUUID().slice(0, 4)}`;
  saveProposal(ctx, { id, at: new Date(now).toISOString(), ...what, state: "open" });
  announce(ctx, text, { kind: "team-proposal", proposal: id, to: [HUMAN], ...(taskId ? { taskId } : {}) }, bus);
  return id;
}

/** Close a proposal, once: of two answers at the same moment, the first one counts and the other one is refused. */
export function closeProposal(ctx, p, { state, via = null, now = new Date() }) {
  const answer = { state, via, settledAt: new Date(now).toISOString() };
  const claim = proposalFile(ctx, p.id, "answer");
  if (!createOnce(claim, answer)) throw new TeamError(NOT_OPEN);
  try {
    saveProposal(ctx, { ...p, ...answer });
  } catch (err) {
    rmSync(claim, { force: true }); // nothing was done yet, so it can be answered again
    throw err;
  }
}

/** An agent asks for a change. It is checked now and waits for the person. */
export function proposeTeamChange({ repoRoot, storageDir = null, by, change = {}, reason = "", bus = null, now = new Date() } = {}) {
  const ctx = { repoRoot, storageDir };
  const manifest = loadTeam(ctx);
  if (!manifest) throw new TeamError(`No readable ${TEAM_FILE} in ${repoRoot}.`);
  if (has(change, "human")) throw new TeamError("Only the user sets their own name, role, and avatar.");
  const { said } = applyChange(manifest, change);
  if (!said.length) throw new TeamError("That changes nothing.");
  const who = findMember(by, manifest) ?? clean(by);
  const why = String(reason ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
  const id = putToUser(ctx, { by: who, change, said, reason: why }, `${displayName(who, manifest)} proposes a team change: ${said.join(" ")}${why ? ` Why: ${why}` : ""}`, { bus, now });
  return { id, said };
}

/** Accept or decline a team change. takeover.mjs answers the others, and calls this for a team change. */
export function settleProposal({ repoRoot, storageDir = null, id, accept, via = "page", bus = null, now = new Date() } = {}) {
  const ctx = { repoRoot, storageDir };
  const p = readProposal(ctx, id);
  if (!p?.change || p.state !== "open") throw new TeamError(NOT_OPEN);
  const done = accept ? changeTeam({ repoRoot, storageDir, change: p.change, via, bus, now }) : null;
  saveProposal(ctx, { ...p, state: accept ? "accepted" : "declined", settledAt: new Date(now).toISOString() });
  if (!accept) announce(ctx, `The user kept the team as it is: ${displayName(p.by, loadTeam(ctx) ?? {})}'s proposal was declined.`, { proposal: id }, bus);
  return { accepted: Boolean(accept), ...(done ?? { changed: [] }) };
}

// ── joining ──────────────────────────────────────────────────────────────────

/**
 * An agent arrives. New ones become plain members. Known ones keep the role
 * and the files you gave them, whatever they ask for.
 */
export function joinTeam(manifest, { name, role = null, branch = null, owns = [], worktree, title, color, icon } = {}) {
  const asked = cleanFiles(owns);
  const known = findMember(name, manifest);
  if (known) {
    const cfg = manifest.agents[known];
    const agent = {
      ...cfg,
      branch: branch || cfg.branch || `feat/${known}`,
      owns: cfg.owns ?? [],
      ...(worktree !== undefined && !cfg.worktree ? { worktree } : {}),
    };
    const kept = [];
    if (role && clean(role) !== clean(cfg.role)) kept.push("role");
    if (asked.length && JSON.stringify(asked) !== JSON.stringify(agent.owns)) kept.push("files");
    return { name: known, agent, known: true, kept };
  }
  const id = checkNewName(name);
  if (collidesWithHuman(id, manifest)) throw new TeamError(`"${name}" is already used by the human profile. Pick another name.`);
  const wanted = clean(role);
  const agent = {
    role: wanted && !LEADING.has(wanted) ? wanted.slice(0, 30) : "builder",
    branch: branch || `feat/${id}`,
    owns: asked.length ? asked : [`src/${id}/**`],
    title: title ? String(title).slice(0, 160) : `${String(name).trim()} Agent`,
    color: color || "blue",
    icon: icon || "🤖",
    ...(worktree !== undefined ? { worktree } : {}),
  };
  const conflicts = [];
  for (const [other, cfg] of Object.entries(manifest.agents ?? {})) {
    for (const mine of agent.owns) for (const theirs of cfg.owns ?? []) if (globsOverlap(mine, theirs)) conflicts.push(`"${mine}" overlaps ${other}'s "${theirs}"`);
  }
  if (conflicts.length) {
    const err = new TeamError("Lane overlaps an agent already registered. Lanes must be disjoint.");
    err.conflicts = conflicts;
    throw err;
  }
  return { name: id, agent, known: false, kept: wanted && LEADING.has(wanted) ? ["role"] : [] };
}

/** Save one member that joined, on top of whatever the file says by now. */
export function saveJoined({ repoRoot, manifest, name, agent }) {
  const onDisk = readTeamFile(repoRoot);
  const base = onDisk ?? manifest;
  saveTeamFile(repoRoot, { ...base, agents: { ...(base.agents ?? {}), [name]: agent } });
}

// ── is it you? ───────────────────────────────────────────────────────────────

/** Set by IDEs in the shells their agents use. */
export const AGENT_ENV = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CODEX_SANDBOX",
  "CODEX_SANDBOX_NETWORK_DISABLED",
  "CODEX_THREAD_ID",
  "CURSOR_AGENT",
  "GEMINI_CLI",
  "ANTIGRAVITY_AGENT",
  "ZCODE_AGENT",
  "CODEBUDDY_AGENT",
  "AI_AGENT",
  "DELEGATOR_AGENT",
];

export const agentShell = (env = process.env) => AGENT_ENV.find((k) => env[k]) ?? null;

/** Refuse what only the person decides, when an agent's shell asks for it. */
export function onlyYou(what, env = process.env) {
  if (agentShell(env)) throw new TeamError(`Only the user can ${what}: on the page, or in a terminal of their own. This shell belongs to an agent (${agentShell(env)}).`);
}

/** A person typing in a terminal, as far as a program can tell. */
export const isYourTerminal = (env = process.env, { stdin = process.stdin, stdout = process.stdout } = {}) =>
  Boolean(stdin?.isTTY && stdout?.isTTY && !agentShell(env));

/** The hub's own page in a browser. Programs send neither header. */
export const isYourPage = (req) => Boolean(req?.headers?.origin) || req?.headers?.["sec-fetch-site"] === "same-origin";
