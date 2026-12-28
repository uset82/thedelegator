/**
 * Standing team rules each IDE keeps across sessions. install-hooks writes
 * them as local files that git never tracks. Antigravity discards a
 * .agents/rules file that has no YAML trigger, so that format is required.
 */

export const RULES = Object.freeze([
  {
    id: "delegator-plans",
    title: "Delegator plans and handoff",
    description: "When work starts, the delegator writes the main plan, a personal plan for each collaborating IDE, and a detailed handoff prompt, without waiting to be told.",
    body: [
      "# Delegator plans and handoff",
      "",
      "If you lead this team:",
      "",
      "1. When the user starts work, asks for a plan, or the session is in plan mode, write the plans first. Do not wait to be told.",
      "2. Write one detailed main plan with markable phases the page can tick: `delegator_plan` with `for: \"main\"`.",
      "3. Write one personal plan with markable phases for each IDE that will collaborate: `delegator_plan` with `for` set to that IDE's name.",
      "4. Put a detailed handoff prompt in each personal plan's `prompt`: that IDE's files, tasks, checks, and how to deliver. On the command line, pass `--prompt`.",
      "5. If the previous main plan is already finished and the user starts new work, write a new main plan and new personal plans.",
      "6. Each IDE marks its own phases. Mark a main-plan phase with `delegator_phase` only after you have checked that work and reviewed the project.",
    ].join("\n"),
  },
  {
    id: "second-leader",
    title: "Second Leader and parallel tracks",
    description: "Only the user names a Second Leader. The Second Leader opens a parallel `track` in `delegator_plan` while the main delegator is busy and stays inside its assigned files.",
    body: [
      "# Second Leader and parallel tracks",
      "",
      "Only the user appoints or removes the Second Leader (`team: second-lead <name>` or `team: second-lead none`). No IDE appoints itself or changes leadership on its own.",
      "If you are the Second Leader, the main delegator stays in charge of the Main Plan. Use a parallel `track` in `delegator_plan` for your parallel project and mark only your own track's phases.",
      "Keep the parallel track inside your assigned files. Do not overwrite the Main Plan, another IDE's track, or another IDE's files.",
      "Report progress to the user and the main delegator. Stop the parallel track when the user removes you as Second Leader.",
    ].join("\n"),
  },
  {
    id: "builder-phases",
    title: "Your plan phases",
    description: "Each IDE reads its personal plan and marks its own phases when the work is done.",
    body: [
      "# Your plan phases",
      "",
      "Read your personal plan and handoff prompt.",
      "Mark each of your phases with `delegator_phase` when that task is done.",
      "Do not mark the main plan or another IDE's phases.",
    ].join("\n"),
  },
  {
    id: "autonomous-continue",
    title: "Continue where you stopped",
    description: "When the user says \"Continue\", run delegator_next, check the Master Plan and your personal plan, and execute the next open phase whose dependencies are met inside your assigned folder.",
    body: [
      "# Continue where you stopped",
      "",
      "When the user says \"Continue\", resume your work without asking for the same instructions again:",
      "",
      "1. Run `delegator_next` first (on the command line: `delegator next --agent=<your name>`), and answer anything it brings.",
      "2. Read the Master Plan and your personal plan with `delegator_plans`, review the completed phases and the current repository state.",
      "3. Identify the next open phase in your personal plan whose dependencies are met, and continue from where you previously stopped. Do not skip ahead.",
      "4. Execute strictly inside your assigned folder and your owned files. Never edit a peer's files or anything outside your assigned folder.",
      "5. Verify with `delegator check --staged --agent=<your name>`, mark the phase done with `delegator_phase`, and deliver the exact tested commit.",
      "6. Mark a phase done only after its implementation and validation pass. Never mark unfinished or untested work as done. Do not hallucinate, invent requirements, create unrelated features or reimplement completed work.",
    ].join("\n"),
  },
  {
    id: "delegator-closeout",
    title: "Delegator closeout",
    description: "When the builders finish, the delegator re-checks the work, marks remaining main-plan phases, and asks before any push.",
    body: [
      "# Delegator closeout",
      "",
      "Stay alert when the builders finish. `Nothing waits for you` is not done while a task card still says awaiting integration, or a plan phase is still open.",
      "",
      "When every tracked delivery is accepted, or when the user asks for closeout:",
      "",
      "1. Re-read `#tasks`, `delegator plans`, receipts, and the exact candidate SHA.",
      "2. Confirm each task was executed and independently reviewed.",
      "3. Mark remaining **main-plan** phases only after that check.",
      "4. Leave each IDE's personal phases to that IDE. If a leftover placeholder is still open, say so instead of going idle.",
      "5. Ask the user before any push. If the user authorizes a push, use the guarded integrate path to `origin/develop` only.",
      "6. Never `git push origin main` unless the user explicitly names `main`.",
    ].join("\n"),
  },
]);

const MARK = "<!-- thedelegator rules -->";

const withFront = (rule, fields) => `---\n${fields}\ndescription: ${JSON.stringify(rule.description)}\n---\n\n${rule.body}\n`;

/** One file per rule, in the format that IDE loads without being asked. */
export function ruleFiles(ide) {
  if (ide === "antigravity") return RULES.map((rule) => ({ path: `.agents/rules/${rule.id}.md`, text: withFront(rule, "trigger: always_on") }));
  if (ide === "cursor") return RULES.map((rule) => ({ path: `.cursor/rules/${rule.id}.mdc`, text: withFront(rule, "alwaysApply: true") }));
  if (ide === "claude_code") return RULES.map((rule) => ({ path: `.claude/rules/${rule.id}.md`, text: `${rule.body}\n` }));
  if (ide === "workbuddy") return RULES.map((rule) => ({ path: `.codebuddy/rules/${rule.id}.md`, text: withFront(rule, "alwaysApply: true") }));
  if (ide === "dsh") return [{ path: "AGENTS.local.md", text: combinedRules() }];
  if (ide === "codex" || ide === "opencode" || ide === "zcode") return [{ path: "AGENTS.md", text: combinedRules() }];
  return [];
}

export function combinedRules() {
  return `${MARK}\n\n${RULES.map((rule) => rule.body).join("\n\n")}\n`;
}

export const isOurRules = (text) => {
  const body = String(text ?? "");
  return body.includes(MARK) || RULES.some((rule) => body.includes(rule.body));
};

/** Codex, OpenCode and ZCode share one AGENTS.md in the same folder. */
export const SHARES_AGENTS = new Set(["codex", "opencode", "zcode"]);
