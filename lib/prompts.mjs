/**
 * The text you paste into an IDE so it knows its place in the team. Every one
 * starts with the messages: an IDE that never reads them can't listen.
 */

import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { planForPrompt } from "./plans.mjs";
import { ensureGitExcluded, fileKey, keepOutOfGit, stateDir, writeText } from "./store.mjs";
import { displayName, humanOf, leadershipOf, memberNames } from "./team.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGE = resolve(HERE, "..");
const slash = (p) => p.replaceAll("\\", "/");

/** What leading means, for whoever you chose. */
export const LEAD_JOB = [
  "- Turn what the user asks, here or in the team's chat, into tasks. Each goes to the one IDE",
  "  that has the files, and you tell the user who does what. Do only your own files yourself.",
  "- When the user starts work, asks for a plan, or the session is in plan mode, write",
  "  the plans first. Do not wait to be told.",
  "- Write one detailed main plan with markable phases, using delegator_plan with",
  "  for main, so the Tasks page can tick them.",
  "- Write one personal plan with markable phases for each IDE that will collaborate.",
  "  Put a detailed handoff prompt in each personal plan: that IDE's files, tasks,",
  "  checks, and how to deliver. On the command line, pass --prompt.",
  "- If the previous main plan is already finished and the user starts new work,",
  "  write a new main plan and new personal plans.",
  "- Mark a main-plan phase with delegator_phase only after you have checked that it is done.",
  "- Answer the team's questions. Ask the user only what is really theirs to decide.",
  "- Review every delivery on the exact commit, and check it yourself before you accept it:",
  "  run the tests or use a real tool. Never accept your own work.",
  "- When an IDE goes the wrong way, tell it the next correct step. Hold it only if it goes on.",
  "- Follow the same rules as everybody else, your own files included.",
  "- When every tracked delivery is accepted, or the user asks for closeout, stay alert.",
  "  Re-read the tasks, plans, receipts and the exact candidate SHA. Confirm each task was",
  "  executed and independently reviewed. Mark remaining main-plan phases only after that",
  "  check. Leave each IDE's personal phases to that IDE; if a leftover phase is still open,",
  "  say so instead of going idle. Ask the user before any push. If the user authorizes a",
  "  push, use the guarded integrate path to the designated develop branch only. Never push",
  "  main unless the user names main. Do not treat Nothing waits for you as done while cards",
  "  still say awaiting integration or a plan phase is still open.",
];

/**
 * The command that really starts this copy of TheDelegator from the project's
 * folder. After npx it has to be the name of the package. The short one is
 * somebody else's on npm, and npx fetches that where ours isn't installed.
 */
export function cliCommand(repoRoot = process.cwd(), pkg = PACKAGE) {
  if (slash(pkg).includes("/node_modules/")) return "npx thedelegator";
  const inside = relative(resolve(repoRoot), join(pkg, "bin", "delegator.mjs"));
  if (inside && !inside.startsWith("..") && !/^[a-z]:/i.test(inside)) return `node ${slash(inside)}`;
  return `node "${slash(join(pkg, "bin", "delegator.mjs"))}"`;
}

const files = (globs) => ((globs ?? []).length ? globs.map((g) => `  ${g}`).join("\n") : "  nothing yet. Ask for files in the chat before you edit.");

export function buildPrompt(name, manifest, { repoRoot = process.cwd(), storageDir = null } = {}) {
  const me = manifest.agents[name];
  const { lead, backup, reviewer } = leadershipOf(manifest);
  const show = (n) => (n ? displayName(n, manifest) : "The user");
  const run = cliCommand(repoRoot);
  const leads = name === lead;
  const main = manifest.defaultBranch || "main";
  const others = memberNames(manifest).filter((n) => n !== name);
  const ownFolder = me.worktree && me.worktree !== ".";
  const shared = manifest.shared?.paths ?? [];
  const sharedOwner = manifest.shared?.owner || null;
  const job = String(me.title ?? "").trim();
  const decides = leads ? "You" : show(lead);
  const human = humanOf(manifest);
  const humanLine = human.name
    ? `The human on this team is ${human.name}${human.role ? ` (${human.role})` : ""}. Talk to them right in the team chat with @${human.name} or @human (delegator_send to "${human.name}" or "human") instead of asking them to type in an IDE window.`
    : "The human works directly in TheDelegator chat: ask questions and report results here via delegator_send / delegator_reply instead of asking them to type in an IDE window.";

  const chain = readFileSync(join(PACKAGE, "templates", "chain-of-command.md"), "utf8").trim();
  const intro = leads
    ? [
        "READ AND ANSWER YOUR MESSAGES FIRST.",
        "Do it when you start, before you finish, and whenever a message arrives.",
        "",
        `You lead this team: you are its delegator. The user chose you, and only the user changes that.`,
        "That means:",
        ...LEAD_JOB,
      ].join("\n")
    : chain.replaceAll("${architect}", decides);

  return [
    intro,
    "",
    `You are ${show(name)} (${name})${job ? `. Your job: ${job}` : ""}.`,
    ownFolder
      ? `Work in ${slash(join(manifest.worktreeRoot ?? "..", me.worktree))} on branch ${me.branch}. Never in the main folder.`
      : `Work in this folder on branch ${me.branch ?? main}. Your files, not a folder of your own, keep you out of everybody else's way.`,
    ...(leads && backup ? [`${show(backup)} takes over while you are silent.`] : []),
    ...(!leads && reviewer && reviewer !== name ? [`${show(reviewer)} reviews deliveries.`] : []),
    humanLine,
    "",
    "YOU OWN (write freely):",
    files([...(me.owns ?? []), ...(sharedOwner === name ? shared.map((p) => `${p}  (shared, yours to edit)`) : [])]),
    "",
    "YOU MUST NOT EDIT:",
    ...others.filter((n) => manifest.agents[n].owns?.length).map((n) => `  ${manifest.agents[n].owns.join(", ")}  → ${show(n)}`),
    ...(shared.length && sharedOwner !== name ? [`  ${shared.join(", ")}  → shared, ${sharedOwner ? `${show(sharedOwner)} only` : "ask the user first"}`] : []),
    "  agents.manifest.json  → the user decides the team",
    "",
    "YOUR MESSAGES. Use your delegator_ tools; if you don't see them, search your tools for \"delegator\".",
    "Without them, these commands do the same. Keep the quotes around the text, and use no quotes, backticks or $ inside it:",
    `  ${run} next --agent=${name}                       your one next step (and next open Continue phase)`,
    `  ${run} reply <message id> --agent=${name} --text="..."   answer it`,
    `  ${run} say --from=${name} --to=<name> --type=question --text="..."   ask somebody`,
    `  ${run} phase <p1> --agent=${name}                 mark one of your phases done`,
    `  ${run} rea search <query>                         search built-in REA engine tools (delegator_rea records checked evidence)`,
    ...(leads
      ? [
          `  ${run} bootstrap --spec=<file>                    scaffold SETTINGUP blueprint, disjoint folders, plans & swarms`,
          `  ${run} plan --from=${name} --for=main --title="..." --phases="a|b|c"   write the main plan`,
          `  ${run} plan --from=${name} --for=<name> --title="..." --phases="a|b|c" --prompt="..."   write one IDE's plan and handoff prompt`,
          `  ${run} phase <p1> --plan=main --agent=${name}     mark a main-plan phase done, after you checked it`,
          `  ${run} assign --from=${name} --to=<name> --task=<ID> --text="..."   give a task`,
          `  ${run} watch <name>                          what an IDE is doing`,
          `  ${run} decide --from=${name} --task=<ID> --agent=<name> --verdict=accepted|changes_requested --checked="..." --text="..."`,
        ]
      : []),
    "",
    ...planForPrompt({ repoRoot, storageDir }, name, manifest),
    ...(planForPrompt({ repoRoot, storageDir }, name, manifest).length ? [""] : []),
    "EVERY TASK:",
    `1. Get the latest ${main} before you start: git fetch origin && git rebase origin/${main}`,
    "2. Build only that task.",
    `3. Run: ${manifest.checks?.verify ?? "<the project check command>"}. It must be green.`,
    `4. Run: ${run} check --agent=${name}. It proves you stayed in your files.`,
    "5. Commit and push your own work.",
    `6. Deliver the exact commit you tested: ${run} deliver --agent=${name} --task=<ID> --sha=<commit> --test-cmd="..." --test-result=passed --text="..."`,
    leads ? "7. Somebody else reviews what you build yourself. Then look at your messages again." : `7. ${reviewer && reviewer !== name ? show(reviewer) : decides} reviews it. Look at your messages again before you stop.`,
  ].join("\n");
}

/** Save every IDE's current personal prompt under `.delegator/prompts/` (never tracked by git). */
export function syncPromptFiles(ctx = {}, manifest = ctx.manifest ?? {}) {
  if (!ctx?.repoRoot && !ctx?.storageDir) return [];
  const dir = join(stateDir(ctx), "prompts");
  const written = [];
  for (const name of memberNames(manifest)) {
    const file = join(dir, `${fileKey(name)}.prompt.md`);
    writeText(file, `${buildPrompt(name, manifest, { repoRoot: ctx.repoRoot, storageDir: ctx.storageDir })}\n`);
    written.push(file);
  }
  keepOutOfGit(stateDir(ctx));
  if (ctx.repoRoot) ensureGitExcluded(ctx.repoRoot);
  return written;
}
