/**
 * TheDelegator presentation overview (`#home`), opened by clicking the logo.
 *
 * Keeps the exact calm editorial style, surface hierarchy, and token system of
 * the rest of the workspace: shows what TheDelegator is, how your live team
 * connects, how the workflow operates, and quick-start commands.
 */

import { face, h, icon } from "./chat-dom.js";
import { command, doneBadge, lookButton, many, menuButton, parallelTracks } from "./chat-screens.js";

const BUILTIN_IDES = [
  { ide: "claude_code", show: "Claude Code" },
  { ide: "cursor", show: "Cursor" },
  { ide: "codex", show: "Codex" },
  { ide: "antigravity", show: "Antigravity" },
  { ide: "dsh", show: "DeepSeek" },
  { ide: "workbuddy", show: "WorkBuddy" },
  { ide: "zcode", show: "ZCode" },
];

const STEPS = [
  {
    n: "1",
    pic: "users",
    title: "Add any IDE and choose who leads",
    body: "Type any IDE or agent name on Team, such as OpenCode, Grok, or Cursor. TheDelegator finds its real logo online, lets you pick the delegator, backup, and reviewer, and keeps the conversation in one chat for you and them.",
  },
  {
    n: "2",
    pic: "folder",
    title: "Keep every IDE in its own files",
    body: "Assign disjoint file lanes per IDE so two agents never overwrite the same file. In Guide or Block mode, hooks explain mistakes or stop edits outside a member's lane before conflicts start.",
  },
  {
    n: "3",
    pic: "checklist",
    title: "Track main and per-IDE plans",
    body: "On Tasks, the delegator writes the Main Task plan alongside a personal prompt and markable phases for each IDE and model. Every IDE ticks off phases as it completes them, and you can tick them too.",
  },
  {
    n: "4",
    pic: "git-commit",
    title: "Verify on exact commits",
    body: "Deliveries attach the tested commit and diff so another IDE or you can review before merging. Nobody accepts their own work, and everything stays local to this PC.",
  },
];

const PILLARS = [
  {
    pic: "circle-check",
    tone: "is-done",
    title: "Zero-footprint repository",
    body: "Team config, plans, prompts, and logos live inside .delegator/ and are hidden via .git/info/exclude — never combined into or pushed to the project you are building.",
  },
  {
    pic: "device-desktop",
    tone: "is-working",
    title: "Localhost only",
    body: "Runs strictly on 127.0.0.1 with no cloud accounts, external scripts, or extra API keys. Messages render as plain text.",
  },
  {
    pic: "tool",
    tone: "",
    title: "Hooks, MCP, and CLI",
    body: "Connects automatically through IDE hooks and native MCP tools, or works with any custom IDE and model straight from the terminal.",
  },
];

function workspaceSummary(v) {
  const members = v.team?.members ?? [];
  if (!members.length) return "No IDEs added yet";
  const lead = members.find((m) => m.name === v.team.leads);
  const parts = [`${v.human?.show ?? "You"} and ${many(members.length, "IDE")}`, lead ? `Delegator: ${lead.show}` : "You decide"];
  if (v.plans?.main?.total) parts.push(`${v.plans.main.done}/${v.plans.main.total} main phases`);
  const forecast = v.plans?.forecast;
  if (forecast && Number(forecast.mercuryTotal ?? 0) > 0) parts.push(`Execution: ${forecast.mercuryPercent}%`);
  return parts.join(" · ");
}

function ideTargets(v) {
  const members = v.team?.members ?? [];
  if (!members.length) {
    return h(
      "div",
      { class: "home-ides" },
      BUILTIN_IDES.map((p) => h("span", { class: "home-ide", key: p.ide }, face(p, "small"), h("span", null, p.show))),
      h("a", { class: "home-ide home-ide-add", href: "#team" }, icon("plus"), h("span", null, "Add any custom IDE")),
    );
  }
  return h(
    "div",
    { class: "home-ides" },
    members.map((m) => {
      const done = doneBadge(v, { who: m.name });
      return h(
        "a",
        { class: "home-ide", key: m.name, href: `#chat/${m.name}`, title: m.files.length ? m.files.join(", ") : "No files assigned yet", ...(done ? { data: { doneFor: m.name } } : {}) },
        face(m, "small"),
        h("span", { class: "home-ide-name" }, m.show),
        done,
        m.role && h("span", { class: "badge" }, m.role),
        !m.role && (m.running || m.model) && h("small", null, m.running || m.model),
      );
    }),
    h("a", { class: "home-ide home-ide-add", href: "#team" }, icon("plus"), h("span", null, "Add IDE")),
  );
}

/** The main presentation view, opened whenever the user clicks the top-left logo. */
export function homePage(ui, v) {
  const cmd = v?.command || "npx thedelegator";
  const tracks = parallelTracks(v, { compact: true });
  return h(
    "div",
    { class: "sheet home", key: "home" },
    h("header", { class: "sheet-head home-top" }, menuButton(), h("span", { class: "gap" }), lookButton(ui)),

    h(
      "section",
      { class: "home-hero" },
      h(
        "div",
        { class: "home-brand" },
        h("span", { class: "home-mark", "aria-hidden": "true" }, icon("arrows-split-2")),
        h(
          "div",
          { class: "home-wordmark" },
          h("span", { class: "home-name" }, "TheDelegator"),
          h(
            "div",
            { class: "home-badges" },
            v?.version && h("span", { class: "badge" }, `v${v.version}`),
            h("span", { class: "badge" }, "Local only"),
            v?.project && h("span", { class: "chip" }, icon("folder"), h("span", null, v.project)),
          ),
        ),
      ),
      h("h1", { class: "home-title" }, "One chat for you and every AI IDE on your repository"),
      h(
        "p",
        { class: "home-intro" },
        "Talk in one chat with Claude Code, Cursor, Codex, Antigravity, Grok, and any custom IDE, without them destroying each other's work. You choose which one leads, each IDE stays inside its own files, and nothing from TheDelegator is ever pushed to the project you are building.",
      ),
      h(
        "div",
        { class: "acts home-acts" },
        h("a", { class: "button strong", href: "#chat/everyone" }, icon("message-circle"), "Open team chat"),
        h("a", { class: "button", href: "#tasks" }, icon("checklist"), "Open tasks"),
        h("a", { class: "button", href: "#team" }, icon("users"), "Manage team"),
      ),
    ),

    h(
      "section",
      { class: "card home-flow", "aria-label": "How this workspace connects" },
      h("div", { class: "home-flow-head" }, h("b", null, "Workspace flow"), h("span", { class: "sub" }, workspaceSummary(v))),
      h(
        "div",
        { class: "home-flow-grid" },
        h(
          "div",
          { class: "home-node" },
          face({ ide: "human", ...(v?.human ?? v?.people?.human ?? { show: "You" }) }),
          h("div", null, h("b", null, v?.human?.show ?? "You"), h("small", null, "Talk in the chat, pick the delegator, approve key calls.")),
        ),
        icon("chevron-right", "home-arrow"),
        h(
          "div",
          { class: "home-node is-hub" },
          h("span", { class: "face mark", "aria-hidden": "true" }, icon("arrows-split-2")),
          h("div", null, h("b", null, "TheDelegator"), h("small", null, "Shared chat, disjoint file lanes, plans & prompts in .delegator/.")),
        ),
        icon("chevron-right", "home-arrow"),
        h(
          "div",
          { class: "home-node is-ides" },
          h("div", { class: "home-node-title" }, h("b", null, v.team?.members?.length ? "Your team" : "Works with every IDE"), h("small", null, v.team?.members?.length ? "Click any IDE to open its direct chat." : "Shipped hooks plus any custom agent name.")),
          ideTargets(v),
        ),
      ),
    ),

    tracks && h("h2", null, "Parallel tracks"),
    tracks,
    h("h2", null, "How it works"),
    h("p", { class: "lead" }, "Four simple rules that let multiple models build on one codebase without stepping on each other."),
    h(
      "ol",
      { class: "home-steps" },
      STEPS.map((s) =>
        h(
          "li",
          { class: "card home-step", key: s.n },
          h("div", { class: "home-step-head" }, h("span", { class: "home-num" }, s.n), icon(s.pic)),
          h("h3", null, s.title),
          h("p", null, s.body),
        ),
      ),
    ),

    h("h2", null, "One command to set up a project"),
    h(
      "p",
      { class: "lead" },
      "One command starts a project: the blueprint, assigned folders, confined swarms, and the built-in REA engine.",
    ),
    h(
      "div",
      { class: "home-pillars" },
      [
        { pic: "folder", title: "Project Blueprint", body: "mainidea.md, agents.md, skills.md, rules.md and MASTER_TASK_PLAN.md — the whole project, in one place." },
        { pic: "layout-kanban", title: "Assigned Folders", body: "Every IDE works in its own folder, so two agents never touch the same file." },
        { pic: "users", title: "Confined Swarms", body: "Worker roles stay inside the lanes each IDE owns." },
        { pic: "tool", title: "Built-in REA Engine", body: "REA checks every commit with real tools, and asks before it changes anything." },
      ].map((p) =>
        h(
          "section",
          { class: "card home-pillar", key: p.title },
          h("div", { class: "home-pillar-head" }, icon(p.pic), h("h3", null, p.title)),
          h("p", null, p.body),
        ),
      ),
    ),

    h("h2", null, "Built to stay out of your way"),
    h(
      "div",
      { class: "home-pillars" },
      PILLARS.map((p) =>
        h(
          "section",
          { class: "card home-pillar", key: p.title },
          h("div", { class: "home-pillar-head" }, icon(p.pic, p.tone), h("h3", null, p.title)),
          h("p", null, p.body),
        ),
      ),
    ),

    h("h2", null, "Quick start"),
    h(
      "section",
      { class: "card home-start" },
      h("div", { class: "home-cmd" }, h("span", { class: "sub" }, "Open the team chat in any project folder"), command(`${cmd} open`)),
      h("div", { class: "home-cmd" }, h("span", { class: "sub" }, "Connect IDE hooks so agents listen and stay inside their files"), command(`${cmd} install-hooks`)),
    ),

    h(
      "p",
      { class: "help home-foot" },
      h("a", { href: "/index.html" }, "Details & board"),
      " · ",
      h("a", { href: "/tokens.html" }, "Tokens"),
      " · ",
      h("a", { href: "#settings" }, "Settings"),
      " · ",
      h("a", { href: "/ui/LICENSES.txt" }, "Font, icons and logos"),
    ),
  );
}
