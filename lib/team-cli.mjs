/**
 * `delegator team`: see and change who does what, from your own terminal.
 * bin/delegator.mjs mounts these commands, like contract-cli.mjs.
 */

import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { ensureGitExcluded, keepOutOfGit, writeJson } from "./store.mjs";
import {
  CONTROL_MODES,
  HUMAN,
  IDES,
  TEAM_FILE,
  acceptTeamFile,
  activeLead,
  agentShell,
  changeTeam,
  displayName,
  findMember,
  humanOf,
  ideOf,
  isYourTerminal,
  keepApprovedTeam,
  leadershipOf,
  loadTeam,
  memberNames,
  proposeTeamChange,
  supervisionOf,
  teamFileNotice,
  undoTeamChange,
} from "./team.mjs";
import { isConnected } from "./hooks/install.mjs";
import { ensureTeamLogos, rememberLogos } from "./logos.mjs";
import { answerProposal, proposalWords, questionsIn } from "./takeover.mjs";
import { listed } from "./words.mjs";

const plain = { dim: (s) => s, bold: (s) => s, red: (s) => s, green: (s) => s, yellow: (s) => s, cyan: (s) => s };

export const TEAM_USAGE = `delegator team                          who is in the team and what each one does
  team lead <name>                      choose the delegator (none = nobody)
  team second-lead <name>               choose a second leader for parallel tracks (none = nobody)
  team backup <name>                    who takes over while the delegator is silent
  team reviewer <name>                  who reviews, if it isn't the delegator
  team job <name> <text>                what this IDE does
  team files <name> <paths...>          the files it edits, for example src/pages/**
  team model <name> <model>             the model it should run (any = no preference)
  team shared <name>                    who edits the shared files
  team add <name> [--files=...] [--job=...] [--ide=...] [--model=...] [--label=...]
  team remove <name>
  team human [--name=...] [--role=...] [--avatar=...] [--clear]
  team control ${CONTROL_MODES.join("|")}           whether mistakes are explained, blocked, or neither
  team undo                             put back what the last change replaced
  team accept|decline <proposal>        answer a proposal
  team accept-file | keep               the team file was edited by hand: use it, or keep yours`;

/** Words after a name: `team files codex src/** tests/**`. */
const tail = (words) => words.join(" ").trim();

/** Turn `team ...` words into a change for team.mjs. Used by the terminal and by `team:` lines in a chat. */
export function parseTeamWords(words, manifest = {}, flags = {}) {
  const [what, ...rest] = words;
  const verb = String(what ?? "").toLowerCase();
  const none = (v) => (["", "none", "nobody", "any", "-"].includes(String(v ?? "").trim().toLowerCase()) ? "" : String(v).trim());
  // A name may have two words ("Claude Code"): take the longest that matches.
  const nameFirst = () => {
    for (let n = Math.min(3, rest.length); n > 0; n--) {
      const found = findMember(rest.slice(0, n).join(" "), manifest);
      if (found) return [found, rest.slice(n)];
    }
    return [rest[0] ?? "", rest.slice(1)];
  };
  const whole = () => none(tail(rest));
  switch (verb) {
    case "lead":
    case "delegator":
      return { lead: whole() };
    case "second-lead":
    case "second-leader":
    case "segundo-lider":
    case "secondlead":
      return { secondLead: whole() };
    case "backup":
      return { backup: whole() };
    case "reviewer":
    case "review":
      return { reviewer: whole() };
    case "shared":
      return { sharedOwner: whole() };
    case "control":
      return { supervision: { mode: whole().toLowerCase() } };
    case "job":
    case "files":
    case "model": {
      const [name, more] = nameFirst();
      if (!name) return null;
      const value = verb === "files" ? more.flatMap((w) => w.split(",")).filter(Boolean) : verb === "model" ? none(tail(more)) : tail(more);
      return { members: { [name]: { [verb === "files" ? "owns" : verb]: value } } };
    }
    case "add":
    case "remove": {
      const name = tail(rest);
      if (!name) return null;
      if (verb === "remove") return { members: { [name]: { remove: true } } };
      const patch = {};
      if (typeof flags.files === "string") patch.owns = flags.files;
      for (const key of ["job", "ide", "model", "worktree", "branch", "label"]) if (typeof flags[key] === "string") patch[key] = flags[key];
      if (typeof flags.logo === "string") patch.logoSource = flags.logo;
      if (typeof flags["logo-source"] === "string") patch.logoSource = flags["logo-source"];
      if (!patch.label && !ideOf(name, {})) patch.label = name;
      return { members: { [name]: patch } };
    }
    case "human": {
      const hasFlag = ["name", "role", "avatar", "logo", "logo-source"].some((k) => typeof flags[k] === "string");
      const rawTail = tail(rest);
      if (flags.clear || (!hasFlag && ["none", "clear", "reset", "-"].includes(rawTail.toLowerCase()))) {
        return { human: null };
      }
      const patch = {};
      if (typeof flags.name === "string") patch.name = none(flags.name);
      else if (rawTail) patch.name = none(rawTail);
      if (typeof flags.role === "string") patch.role = none(flags.role);
      if (typeof flags.avatar === "string") patch.logoSource = none(flags.avatar);
      else if (typeof flags.logo === "string") patch.logoSource = none(flags.logo);
      else if (typeof flags["logo-source"] === "string") patch.logoSource = none(flags["logo-source"]);
      return Object.keys(patch).length ? { human: patch } : null;
    }
    default:
      return null;
  }
}

export function renderTeam(manifest, ctx, C = plain) {
  const { lead, secondLead, backup, reviewer, chosen } = leadershipOf(manifest);
  const now = activeLead(manifest, ctx);
  const show = (n) => displayName(n, manifest);
  const human = humanOf(manifest);
  const lines = [];
  if (human.configured) {
    lines.push(`${C.bold(human.show)}${human.role ? C.dim(` (${human.role})`) : ""} is in the chat.`);
  }
  if (!lead) lines.push(C.yellow("Nobody leads. Questions and reviews come to you. Choose with: delegator team lead <name>"));
  else {
    lines.push(`${C.bold(show(lead))} is the delegator${chosen ? "" : C.dim(" (from older settings; you haven't chosen yet)")}.`);
    if (secondLead) lines.push(`${C.bold(show(secondLead))} is the second leader.`);
    if (now.standIn) lines.push(C.yellow(`${show(now.name)} leads for now: ${show(lead)} ${now.reason === "model" ? "runs another model" : "is silent"}.`));
    else if (now.reason) lines.push(C.yellow(`${show(lead)} ${now.reason === "model" ? "runs another model" : "is silent"}, and there is no backup. You decide for now.`));
  }
  lines.push("");
  for (const name of memberNames(manifest)) {
    const a = manifest.agents[name];
    const role = name === lead ? "delegator" : name === secondLead ? "2nd lead" : name === backup ? "backup" : name === reviewer ? "reviewer" : "";
    lines.push(`  ${C.bold(show(name).padEnd(22))} ${C.cyan(role.padEnd(10))} ${a.title ?? ""}${a.model ? C.dim(`  [${a.model}]`) : ""}`);
    lines.push(C.dim(`  ${"".padEnd(22)} ${"".padEnd(10)} ${(a.owns ?? []).join(", ") || "no files of its own"}`));
  }
  const alone = ctx?.repoRoot ? memberNames(manifest).filter((n) => ideOf(n, manifest.agents[n]) && !isConnected({ repoRoot: ctx.repoRoot, manifest, name: n })) : [];
  if (alone.length) lines.push("", C.yellow(`Not connected yet: ${listed(alone.map(show))}. Messages reach them only when they ask. To connect them: delegator install-hooks`));
  if (!memberNames(manifest).length) lines.push(C.dim("  The team is empty. Add an IDE with: delegator team add codex --files=src/**"));
  const shared = manifest.shared?.paths ?? [];
  if (shared.length) lines.push("", `Shared files: ${manifest.shared.owner ? show(manifest.shared.owner) : "ask you first"} ${C.dim(shared.join(", "))}`);
  lines.push(`Control: ${supervisionOf(manifest).mode}`);
  const notice = teamFileNotice(manifest);
  if (notice) {
    const { says, approved } = notice;
    const what = [
      ...(says.lead !== approved.lead ? [`${says.lead ? show(says.lead) : "nobody"} as the delegator`] : []),
      ...(says.secondLead !== approved.secondLead ? [`${says.secondLead ? show(says.secondLead) : "nobody"} as the second leader`] : []),
      ...(says.backup !== approved.backup ? [`${says.backup ? show(says.backup) : "nobody"} as the backup`] : []),
      ...(says.reviewer !== approved.reviewer ? [`${says.reviewer ? show(says.reviewer) : "nobody"} as the reviewer`] : []),
      ...(says.control.mode !== approved.control.mode ? [`control "${says.control.mode}"`] : []),
    ];
    lines.push("", C.yellow(`${TEAM_FILE} was edited by hand${what.length ? ` and names ${what.join(", ")}` : " and has other waiting times"}. You didn't choose that, so it is ignored.`));
    lines.push(`  Use it: delegator team accept-file     Keep yours: delegator team keep`);
  }
  for (const p of questionsIn(ctx, manifest)) {
    const { title, text } = proposalWords(p, manifest);
    lines.push("", C.yellow(`${title}.`), `  ${text}`);
    lines.push(`  delegator team accept ${p.id}     delegator team decline ${p.id}`);
  }
  return lines.join("\n");
}

/** A team file with nobody in it and nobody preset. */
export function emptyTeam(root, { defaultBranch = "main", agents = {} } = {}) {
  return {
    version: 1,
    project: basename(root) || "my-project",
    defaultBranch,
    worktreeRoot: "..",
    leadership: { lead: "", backup: "" },
    shared: { owner: "", paths: ["package.json", "**/package.json", ".github/workflows/**", ".gitignore"] },
    agents,
    everyoneMayWrite: ["claims/${agent}.md"],
    checks: { verify: "npm test", staleAfterHours: 12 },
  };
}

export function writeEmptyTeam(root, options) {
  const local = join(root, ".delegator", TEAM_FILE);
  const legacy = join(root, TEAM_FILE);
  if (existsSync(local) || existsSync(legacy)) return null;
  const team = emptyTeam(root, options);
  writeJson(local, team);
  keepOutOfGit(join(root, ".delegator"));
  ensureGitExcluded(root);
  return team;
}

/** `delegator init` in a real terminal: who works here, who leads. Enter skips. */
export async function askForTeam({ root, defaultBranch, starter, input = process.stdin, output = process.stdout }) {
  const rl = createInterface({ input, output });
  try {
    const known = Object.values(IDES).map((i) => i.names[0]).join(", ");
    const answer = await rl.question(`Which IDEs or agents work here? For example: ${known}\n> `);
    const names = [...new Set(answer.split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))];
    if (!names.length) return null;
    const agents = {};
    for (const name of names) {
      const from = starter.agents?.[name];
      agents[name] = { role: "builder", title: from?.title ?? "", branch: from?.branch ?? `feat/${name}`, owns: from?.owns ?? [`src/${name}/**`] };
    }
    const manifest = emptyTeam(root, { defaultBranch, agents });
    const pick = async (question) => {
      for (;;) {
        const said = (await rl.question(question)).trim();
        if (!said) return "";
        const found = findMember(said, manifest);
        if (found) return found;
        output.write(`Nobody here is called "${said}". Choose from: ${names.join(", ")}\n`);
      }
    };
    manifest.leadership.lead = await pick("Who is the delegator? Enter = decide later\n> ");
    if (manifest.leadership.lead) {
      const backup = await pick("Who takes over while it is silent? Enter = nobody\n> ");
      manifest.leadership.backup = backup === manifest.leadership.lead ? "" : backup;
      manifest.shared.owner = manifest.leadership.lead;
    }
    return manifest;
  } finally {
    rl.close();
  }
}

export function createTeamCommands({ loadManifest, C = plain, yours: isYou = isYourTerminal }) {
  const parse = (argv) => {
    const flags = {};
    const words = [];
    for (const arg of argv) {
      const m = /^--([a-zA-Z0-9_-]+)(?:=([\s\S]*))?$/.exec(arg);
      if (m) flags[m[1]] = m[2] ?? true;
      else words.push(arg);
    }
    return { flags, words };
  };

  return {
    team: async (argv) => {
      const { root } = loadManifest();
      const ctx = { repoRoot: root, storageDir: join(root, ".delegator", "messages") };
      const { flags, words } = parse(argv);
      const say = (lines) => lines.forEach((line) => console.log(C.green(`✓ ${line}`)));
      try {
        if (flags.help || argv.includes("-h")) return console.log(TEAM_USAGE);
        if (!words.length) {
          const manifest = loadTeam(ctx);
          if (flags.json) {
            const { lead, secondLead, backup, reviewer, chosen } = leadershipOf(manifest);
            console.log(JSON.stringify({ lead, secondLead, backup, reviewer, chosen, human: humanOf(manifest), active: activeLead(manifest, ctx), supervision: supervisionOf(manifest), agents: manifest.agents, proposals: questionsIn(ctx, manifest) }, null, 2));
          } else console.log(renderTeam(manifest, ctx, C));
          return;
        }
        const verb = words[0].toLowerCase();
        if (verb === "help") return console.log(TEAM_USAGE);
        const you = isYou();
        const yours = ["undo", "accept", "decline", "accept-file", "keep"];
        if (yours.includes(verb)) {
          if (!you) throw new Error("Only the user can do that, in their own terminal or on the Team screen.");
          if (verb === "undo") {
            const done = undoTeamChange({ ...ctx, via: "terminal" });
            if (done.manifest) {
              await rememberLogos({ ...ctx, manifest: done.manifest }, { human: { logoSource: humanOf(done.manifest).logoSource } });
              await ensureTeamLogos({ ...ctx, manifest: done.manifest }, done.manifest);
            }
            return say(done.changed);
          }
          if (verb === "accept-file") {
            const done = acceptTeamFile({ ...ctx, via: "terminal" });
            if (done.manifest) {
              await rememberLogos({ ...ctx, manifest: done.manifest }, { human: { logoSource: humanOf(done.manifest).logoSource } });
              await ensureTeamLogos({ ...ctx, manifest: done.manifest }, done.manifest);
            }
            return say(done.changed);
          }
          if (verb === "keep") {
            const kept = keepApprovedTeam(ctx);
            if (kept) await rememberLogos({ ...ctx, manifest: kept }, { human: { logoSource: humanOf(kept).logoSource } });
            return say(["Your team stays, and the file says so again."]);
          }
          const done = answerProposal({ ...ctx, id: words[1], accept: verb === "accept", via: "terminal", yours: true });
          if (done.accepted && done.manifest) await ensureTeamLogos({ ...ctx, manifest: done.manifest }, done.manifest);
          return say(done.accepted ? done.changed : [`Declined. ${done.changed[0] ?? "The team stays as it is."}`]);
        }
        const change = parseTeamWords(words, loadTeam(ctx), flags);
        if (!change) throw new Error(`Not understood: team ${words.join(" ")}\n${TEAM_USAGE}`);
        if (verb === "human" && !you) {
          throw new Error("Only the user sets their own name, role, and avatar, in their own terminal or on the Team screen.");
        }
        if (you) {
          const { changed, manifest } = changeTeam({ ...ctx, change, via: "terminal" });
          if (change.members || Object.prototype.hasOwnProperty.call(change, "human")) await rememberLogos({ ...ctx, manifest }, change);
          await ensureTeamLogos({ ...ctx, manifest }, manifest);
          return changed.length ? say(changed) : console.log("Nothing to change: it was like that already.");
        }
        // An agent, a script or a pipe: ask the user instead of doing it.
        const by = typeof flags.by === "string" ? flags.by : (process.env.DELEGATOR_AGENT ?? agentShell() ?? "somebody");
        const { id, said } = proposeTeamChange({ ...ctx, by, change, reason: typeof flags.why === "string" ? flags.why : "" });
        console.log(`Proposed to the user (${id}): ${said.join(" ")}`);
        console.log("Only the user changes the team. Nothing changed yet.");
        process.exitCode = 3;
      } catch (err) {
        console.error(C.red(err.message));
        process.exitCode = 2;
      }
    },
  };
}
