#!/usr/bin/env node
/**
 * the delegator — coordination-free parallelism for multiple AI coding agents.
 *
 * Zero dependencies. Node built-ins only. Read the whole thing in ten minutes.
 *
 *   delegator doctor    is every agent actually able to work?
 *   delegator check     did anyone write outside their lane?   (CI gate)
 *   delegator status    what moved, what is stuck, what needs you
 *   delegator prompts   generate each agent's prompt from the manifest
 *   delegator init      scaffold a manifest and the worktrees
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname, resolve, relative } from "node:path";
import { resolveWorktree } from "../lib/worktree-layout.mjs";
import { fileURLToPath } from "node:url";
import { findViolations, assertDisjoint } from "../lib/lanes.mjs";
import { probeAgents } from "../lib/tools.mjs";
import { buildBoardSnapshot, containsSecret, resolveArchitectName } from "../lib/board.mjs";
import { createAutoOrchestrator } from "../lib/orchestrator.mjs";
import { createBridgeServer } from "../lib/server.mjs";
import { joinChatRoom } from "../lib/client.mjs";
import { createMcpServer } from "../lib/mcp.mjs";
import { createMcpStdioHandler, startMcpStdio } from "../lib/mcp-stdio.mjs";
import { buildTelemetrySnapshot, recordHeartbeat, recordTelemetrySample } from "../lib/telemetry.mjs";
import { DEFAULT_HOST, exposureWarning, isLoopback } from "../lib/security.mjs";
import { projectPerformance, projectUsage, recordProjectUsage } from "../lib/project-usage.mjs";
import { collectUsage } from "../lib/usage-collector.mjs";
import { buildAttention } from "../lib/assignments.mjs";
import { assertSlotOperator } from "../lib/zcode-operator.mjs";
import { createContractCommands, renderAttention } from "../lib/contract-cli.mjs";
import { findProject, noProjectMessage, rootFlag } from "../lib/project-root.mjs";
import { buildPrompt, cliCommand } from "../lib/prompts.mjs";
import { HUMAN, agentShell, applyApproved, displayName, findMember, isYourTerminal, leadershipOf, loadTeam, memberNames, supervisionOf, teamFilePath, validNames } from "../lib/team.mjs";
import { askForTeam, createTeamCommands, writeEmptyTeam } from "../lib/team-cli.mjs";
import { createSupervisionCommands } from "../lib/supervision-cli.mjs";
import { createHookCommands } from "../lib/hooks/cli.mjs";
import { readArgs } from "../lib/args.mjs";
import { signer, thisShell } from "../lib/shell.mjs";
import { freePort, openInBrowser, placeToJoin, runningHub } from "../lib/browser.mjs";
import { ensureGitExcluded, keepOutOfGit, stateDir } from "../lib/store.mjs";
import { checkAgentScope } from "../lib/verifier.mjs";
import { inspectTeamStatus, stageAgentLane } from "../lib/status-check.mjs";
import { previewIntegration, pushVerifiedCandidate, readIntegrationTarget, setIntegrationTarget, verifyCandidateInIsolation } from "../lib/integration.mjs";
import { VERSION } from "../lib/version.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MANIFEST = "agents.manifest.json";

/* ── tiny helpers ─────────────────────────────────────────────────────────── */

const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
};

const git = (args, cwd = process.cwd()) => {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    return "";
  }
};

const gh = (args) => {
  try {
    return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    return "";
  }
};

/* ── where the servers listen ─────────────────────────────────────────────── */

/**
 * The `--host=` value, or loopback. chat and mcp have no authentication, so
 * this machine only is the default and anything wider is asked for by name.
 */
function hostFlag(argv) {
  if (argv.includes("--host")) {
    console.error(C.red("--host needs a value: --host=<address>, for example --host=0.0.0.0"));
    process.exit(2);
  }
  const arg = argv.find((a) => a.startsWith("--host="));
  if (arg === undefined) return DEFAULT_HOST;
  const host = arg.slice("--host=".length).trim();
  if (!host) {
    // An empty host would make Node listen on every interface.
    console.error(C.red(`--host= is empty. Leave it out to stay on ${DEFAULT_HOST}, or name an address.`));
    process.exit(2);
  }
  return host;
}

/** Listen, or say why not and exit, rather than die on an unhandled rejection. */
async function listenOrExit(server, port, host) {
  try {
    return await server.listen(port, host);
  } catch (err) {
    console.error(C.red(`Could not listen on ${host}:${port}: ${err.message}`));
    process.exit(1);
  }
}

function warnIfExposed(server, { host, what, allowTurns = false }) {
  const warning = exposureWarning({ host, port: server.server.address().port, what, allowTurns });
  if (warning) console.warn(C.yellow(`\n⚠  ${warning.split("\n").join("\n   ")}\n`));
}

/* ── manifest ─────────────────────────────────────────────────────────────── */

function findRepoRoot(start = process.cwd()) {
  const top = git(["rev-parse", "--show-toplevel"], start);
  return top ? resolve(top) : start;
}

/**
 * The team file and the project folder. Everybody in a project must read the
 * same mailbox, so without a team file this refuses: the old fallback to the
 * starter team gave a lost process a private mailbox nobody else reads.
 * Only `chat` may start a new team, and says so.
 */
function loadManifest({ create = false } = {}) {
  const project = findProject({ root: rootFlag(process.argv.slice(2)) });
  if (!project.root) {
    if (!create) {
      console.error(C.red(noProjectMessage(project)));
      process.exit(2);
    }
    const root = resolve(rootFlag(process.argv.slice(2)) ?? findRepoRoot());
    const m = writeEmptyTeam(root, { defaultBranch: git(["symbolic-ref", "--short", "HEAD"], root) || "main" });
    const manifestPath = teamFilePath(root);
    console.log(`${C.green("✓")} New team in ${manifestPath}. Add your IDEs on the Team screen.`);
    console.log(C.dim(`  Wrong folder? Stop this, delete that file, and add --root=<project folder>.`));
    return { manifest: m, manifestPath, root, folder: root };
  }
  const { root, manifestPath, folder } = project;
  const m = JSON.parse(readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, ""));
  validate(m, manifestPath);
  return { manifest: applyApproved(m, { repoRoot: root }), manifestPath, root, folder };
}

/** The same for a server that must not exit: null without a readable team. */
function findTeam(folder = null) {
  const { root } = findProject({ root: folder ?? rootFlag(process.argv.slice(2)) });
  const manifest = root ? loadTeam({ repoRoot: root }) : null;
  return manifest ? { repoRoot: root, manifest, storageDir: join(root, ".delegator", "messages") } : null;
}

function validate(m, path) {
  const fail = (msg) => {
    console.error(C.red(`Invalid ${path}: ${msg}`));
    process.exit(2);
  };
  if (!m.agents || typeof m.agents !== "object") fail("missing `agents`");
  if (!m.defaultBranch) fail("missing `defaultBranch`");

  // The property this whole system rests on: lanes must not overlap.
  const problems = assertDisjoint(m);
  if (problems.length) fail(problems.join("; ") + ". Lanes must be disjoint.");
}

/* ── commands ─────────────────────────────────────────────────────────────── */

function cmdCheck(argv) {
  // Compare the checkout this runs in, not the main folder the team file is in.
  const { manifest: m, folder: checkDir } = loadManifest();
  const agentArg = argv.find((a) => a.startsWith("--agent="))?.split("=")[1];
  const rawBase = argv.find((a) => a.startsWith("--base="))?.split("=")[1];
  const defaultOriginBase = `origin/${m.defaultBranch}`;
  const base = rawBase ?? (git(["rev-parse", "--verify", "--quiet", defaultOriginBase], checkDir) ? defaultOriginBase : m.defaultBranch);

  // GitHub checks out a pull request without a branch, and says somewhere else where it came from.
  const here = git(["rev-parse", "--abbrev-ref", "HEAD"], checkDir);
  const branch = here === "HEAD" ? process.env.GITHUB_HEAD_REF || here : here;
  const agent = agentArg ?? Object.entries(m.agents).find(([, a]) => a.branch === branch)?.[0];

  if (!agent) {
    console.error(C.red(`Cannot tell which agent owns branch "${branch}".`));
    console.error(`Pass ${C.cyan("--agent=<name>")} or add the branch to ${MANIFEST}.`);
    process.exit(2);
  }
  if (!m.agents[agent]) {
    console.error(C.red(`Unknown agent "${agent}". Known: ${Object.keys(m.agents).join(", ")}`));
    process.exit(2);
  }

  const shaArg = argv.find((a) => a.startsWith("--sha="))?.slice("--sha=".length) || null;
  const stagedFlag = argv.includes("--staged");
  const wtFlag = argv.includes("--working-tree");
  const mineFlag = argv.includes("--mine") || argv.includes("--only-mine");
  if (stagedFlag || wtFlag || shaArg || mineFlag) {
    const mode = stagedFlag ? "staged" : wtFlag ? "working-tree" : shaArg ? "sha" : "branch";
    const scoped = checkAgentScope({ agentName: agent, manifest: m, cwd: checkDir, mode, sha: shaArg, base, mine: mineFlag });
    if (argv.includes("--json")) {
      console.log(JSON.stringify(scoped, null, 2));
    } else {
      console.log(scoped.summary);
      if (scoped.unclaimed?.length) {
        console.log(C.yellow(`  unclaimed (${scoped.unclaimed.length}): ${scoped.unclaimed.slice(0, 10).join(", ")}`));
      }
    }
    if (!scoped.passed) process.exit(1);
    return;
  }

  const mergeBase = git(["merge-base", base, "HEAD"], checkDir) || base;
  const changed = git(["diff", "--name-only", `${mergeBase}...HEAD`], checkDir)
    .split("\n")
    .filter(Boolean);

  if (changed.length === 0) {
    console.log(C.dim(`No changes against ${base}.`));
    return;
  }

  const { violations, unclaimed } = findViolations(changed, agent, m);

  console.log(`${C.bold("the delegator")} · lane check`);
  console.log(`  agent   ${C.cyan(agent)}   branch ${branch}`);
  console.log(`  base    ${base}`);
  console.log(`  files   ${changed.length}\n`);

  if (unclaimed.length) {
    console.log(C.yellow(`  ${unclaimed.length} unclaimed path(s) — no agent owns these:`));
    unclaimed.slice(0, 15).forEach((p) => console.log(`    ? ${p}`));
    if (unclaimed.length > 15) console.log(C.dim(`    …and ${unclaimed.length - 15} more`));
    console.log(C.dim("  Add them to a lane in the manifest, or they are nobody's job.\n"));
  }

  if (violations.length === 0) {
    console.log(C.green(`  ✓ every changed file is inside ${agent}'s lane`));
    return;
  }

  console.log(C.red(`  ✗ ${violations.length} file(s) outside ${agent}'s lane:\n`));
  for (const v of violations) {
    const why = v.reserved
      ? `${v.agent}'s claim slot — you may only write your own`
      : v.shared
        ? `SHARED, ${v.agent ? `owned by ${v.agent}` : "nobody was chosen to edit it: ask the user"}`
        : `owned by ${v.agent}`;
    console.log(`    ${C.red("✗")} ${v.path}`);
    console.log(`      ${C.dim(why)}`);
  }
  console.log(
    `\n  ${C.dim("Request the change in your PR body instead. The owner applies it; you rebase.")}`,
  );
  process.exit(1);
}

function cmdStage(argv) {
  const { manifest: m, root, folder } = loadManifest();
  const kv = parseKv(argv);
  const agent = whose(kv.agent, m, "agent", root);
  if (agent === HUMAN) {
    console.error(C.red("stage --lane needs an IDE name: --agent=<name>"));
    process.exit(2);
  }
  const res = stageAgentLane({ cwd: folder, agentName: agent, manifest: m, dryRun: Boolean(kv["dry-run"]) });
  if (kv.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log((res.ok ? C.green : C.red)(res.summary));
    if (res.staged.length) res.staged.forEach((f) => console.log(`  + ${f}`));
    if (res.skipped.length) res.skipped.slice(0, 15).forEach((s) => console.log(C.dim(`  · skipped ${s.path} (${s.owner ?? s.reason})`)));
  }
  if (!res.ok) process.exit(1);
}

function cmdIntegrate(argv) {
  const { manifest: m, root } = loadManifest();
  const kv = parseKv(argv);
  const storageDir = join(root, ".delegator", "messages");
  const ctx = { repoRoot: root, storageDir, manifest: m };
  try {
    if (typeof kv.target === "string") {
      if (!isYourTerminal()) {
        console.error(C.red("Only the user chooses the integration branch, in their own terminal or on the Team screen."));
        process.exit(2);
      }
      const out = setIntegrationTarget(ctx, { branch: kv.target, remote: typeof kv.remote === "string" ? kv.remote : "origin", enabled: kv.disable !== true, via: "terminal" });
      console.log(kv.json ? JSON.stringify(out, null, 2) : C.green(`Integration branch set to ${out.branch} (remote: ${out.remote}).`));
      return;
    }
    const candidateRef = typeof kv.sha === "string" ? kv.sha : "HEAD";
    const taskIds = typeof kv.tasks === "string" ? kv.tasks.split(",").map((s) => s.trim()).filter(Boolean) : null;
    const testCommand = typeof kv["test-cmd"] === "string" ? kv["test-cmd"] : null;
    if (kv.status) {
      const out = readIntegrationTarget(ctx);
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    if (kv.verify) {
      const out = verifyCandidateInIsolation(ctx, { candidateRef, testCommand });
      console.log(JSON.stringify(out, null, 2));
      if (!out.verified) process.exit(1);
      return;
    }
    if (kv.push) {
      const agent = whose(kv.agent ?? kv.by, m, "agent", root);
      if (agent === HUMAN && !isYourTerminal()) {
        console.error(C.red("Only the user integrates as the user, in their own terminal or on the Team screen."));
        process.exit(2);
      }
      const out = pushVerifiedCandidate(ctx, { agent, candidateRef, taskIds, testCommand });
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    const out = previewIntegration(ctx, { candidateRef, taskIds });
    console.log(JSON.stringify(out, null, 2));
  } catch (err) {
    console.error(C.red(`integrate: ${err.message}`));
    process.exit(1);
  }
}

function cmdStatus(argv = []) {
  const { manifest: m, root } = loadManifest();
  git(["fetch", "origin", "--quiet", "--prune"], root);

  const staleMs = (m.checks?.staleAfterHours ?? 12) * 3600_000;
  const openPrs = (() => {
    const raw = gh(["pr", "list", "--state", "open", "--json", "number,title,headRefName,isDraft"]);
    try {
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  })();

  const moved = [];
  const stuck = [];

  const localView = inspectTeamStatus({ root, manifest: m, openPrs });
  for (const [name, a] of Object.entries(m.agents)) {
    const ref = `origin/${a.branch}`;
    const exists = git(["rev-parse", "--verify", "--quiet", ref], root);
    if (!exists) {
      const loc = localView.agents?.[name];
      if (loc && !loc.neverStarted) {
        const line = `${name} — local ${loc.ref || a.branch} (${loc.ahead} local commit(s), ${loc.agentFiles.length} lane file(s), state: ${loc.state})`;
        (loc.ahead > 0 || loc.localDirty.length > 0 ? moved : stuck).push(line);
      } else {
        stuck.push(`${name} — branch ${a.branch} does not exist on origin. Never started.`);
      }
      continue;
    }

    const ahead = Number(git(["rev-list", "--count", `origin/${m.defaultBranch}..${ref}`], root) || 0);
    const lastIso = git(["log", "-1", "--format=%cI", ref], root);
    const ageMs = lastIso ? Date.now() - new Date(lastIso).getTime() : Infinity;
    const rel = git(["log", "-1", "--format=%cr", ref], root);
    const pr = openPrs.find((p) => p.headRefName === a.branch);

    // Attribute work by the paths actually touched — no self-reporting.
    const files =
      ahead > 0
        ? git(["diff", "--name-only", `origin/${m.defaultBranch}...${ref}`], root).split("\n").filter(Boolean)
        : [];
    // Same rule the CI gate applies, so status and check can never disagree.
    const strays = findViolations(files, name, m).violations.map((v) => v.path);

    if (ahead === 0) {
      stuck.push(`${name} — 0 commits ahead, last activity ${rel || "unknown"}. Idle or never started.`);
    } else if (pr && pr.isDraft) {
      stuck.push(`${name} — PR #${pr.number} is a DRAFT and will not merge. Mark it ready.`);
    } else if (!pr) {
      // The branch resolved on origin above, so what is missing is the PR, not the push.
      const stale = ageMs > staleMs ? "STALE, " : "";
      stuck.push(`${name} — ${ahead} commit(s) on origin, no open PR (${stale}${rel}). Not delivered.`);
    } else {
      moved.push(`${name} — PR #${pr.number} "${pr.title}" · ${ahead} commit(s) · ${rel}`);
    }

    if (strays.length) {
      stuck.push(
        `${name} — ${strays.length} file(s) outside its lane: ${strays.slice(0, 3).join(", ")}${strays.length > 3 ? "…" : ""}`,
      );
    }
  }

  const p = (title, items, colour) => {
    console.log(C.bold(title));
    if (!items.length) console.log(C.dim("  none"));
    else items.forEach((i) => console.log(`  ${colour(i)}`));
    console.log("");
  };

  console.log(`${C.bold("the delegator")} · status · ${new Date().toISOString().slice(0, 16).replace("T", " ")}\n`);
  p("MOVED", moved, C.green);
  p("STUCK", stuck, C.yellow);

  const storageDir = join(root, ".delegator", "messages");
  const orchestrator = createAutoOrchestrator({ manifest: m, repoRoot: root, storageDir, watch: false });
  const snap = buildBoardSnapshot({ orchestrator });
  const needsYou = [
    ...snap.pendingReviews.map(
      (r) => `review_request from ${r.sender}${r.taskId ? ` (${r.taskId})` : ""}${r.commit ? ` @ ${r.commit}` : ""} — ${r.preview}`,
    ),
    ...snap.openQuestions.map((q) => `question from ${q.sender} — ${q.preview}`),
  ];
  p("NEEDS YOU", needsYou, C.cyan);
}

function cmdBoard(argv) {
  const { manifest: m, root } = loadManifest();
  const storageDir = join(root, ".delegator", "messages");
  const orchestrator = createAutoOrchestrator({ manifest: m, repoRoot: root, storageDir, watch: false });
  const snap = buildBoardSnapshot({ orchestrator });
  const attention = buildAttention({ repoRoot: root, storageDir, manifest: m, messages: orchestrator.bus.messages });

  if (argv.includes("--json")) {
    console.log(JSON.stringify({ ...snap, assignments: attention }, null, 2));
    return;
  }

  console.log(
    `\n${C.bold("⚡ TheDelegator — Command Board")} · ${C.cyan(snap.project)} ${C.dim(`(integration: ${snap.integrationBranch})`)}\n`,
  );
  // What needs the owner comes first; then the rest of the team.
  if (attention.assignments.length) console.log(`${renderAttention(attention, C)}\n`);
  for (const [name, a] of Object.entries(snap.agents)) {
    const roleBadge = a.isArchitect ? C.yellow("[BOSS]") : a.isCoLead ? C.cyan("[2ND] ") : C.dim("[EXEC]");
    const gitPart = a.git.isGit
      ? `${C.cyan(a.git.branch)} @ ${C.bold(a.git.headSha)}${
          a.git.aheadCount > 0 ? C.yellow(` (+${a.git.aheadCount} ahead)`) : C.green(" (synced)")
        }${a.git.dirtyCount > 0 ? C.red(` [${a.git.dirtyCount} dirty]`) : ""}`
      : C.red("worktree unavailable");
    const inboxPart =
      a.inbox.unreadCount > 0 ? C.yellow(`${a.inbox.unreadCount} unread`) : C.dim("0 unread");
    const stateColor =
      a.lifecycle.status === "needs_review"
        ? C.yellow
        : a.lifecycle.status === "blocked"
          ? C.red
          : a.lifecycle.status === "working"
            ? C.cyan
            : C.green;

    console.log(`  ${roleBadge} ${C.bold((a.displayName || name).padEnd(12))} ${stateColor(a.lifecycle.statusLabel.padEnd(28))} │ ${gitPart} │ inbox: ${inboxPart}`);
  }

  console.log("");
  if (snap.pendingReviews.length) {
    console.log(C.bold(C.yellow(`PENDING REVIEWS (${snap.pendingReviews.length})`)));
    for (const r of snap.pendingReviews) {
      console.log(`  • ${C.bold(r.sender)}${r.taskId ? ` [${r.taskId}]` : ""}${r.commit ? ` @ ${C.cyan(r.commit)}` : ""}: ${r.preview}`);
    }
    console.log("");
  } else {
    console.log(C.green("✓ Zero pending review requests.\n"));
  }
}

function cmdDoctor() {
  const { manifest: m, root } = loadManifest();
  let problems = 0;
  const bad = (s) => {
    problems++;
    console.log(`  ${C.red("✗")} ${s}`);
  };
  const ok = (s) => console.log(`  ${C.green("✓")} ${s}`);

  console.log(`${C.bold("the delegator")} · doctor\n`);

  console.log(C.bold("git"));
  git(["rev-parse", "--is-inside-work-tree"], root) ? ok("inside a git repository") : bad("not a git repository");
  git(["rev-parse", "--verify", "--quiet", `origin/${m.defaultBranch}`], root)
    ? ok(`origin/${m.defaultBranch} exists`)
    : bad(`origin/${m.defaultBranch} missing — fetch first`);

  console.log(`\n${C.bold("gh")}`);
  gh(["auth", "status"]) ? ok("authenticated") : bad("not authenticated — run: gh auth login");

  console.log(`\n${C.bold("worktrees")}`);
  const wt = git(["worktree", "list"], root);
  for (const [name, a] of Object.entries(m.agents)) {
    if (!a.worktree) continue;
    const path = resolveWorktree(root, m, a);
    if (!existsSync(path)) {
      bad(`${name}: ${a.worktree} missing — git worktree add ${join(m.worktreeRoot ?? "..", a.worktree)} -b ${a.branch}`);
      continue;
    }
    if (!wt.includes(a.worktree)) {
      bad(`${name}: ${a.worktree} exists on disk but is not a registered worktree`);
      continue;
    }
    const behind = Number(git(["rev-list", "--count", `HEAD..origin/${m.defaultBranch}`], path) || 0);
    if (behind > 0) bad(`${name}: ${behind} commit(s) behind ${m.defaultBranch} — needs a rebase`);
    else ok(`${name}: ${a.worktree} present and current`);
  }

  console.log(`\n${C.bold("agents")}`);
  const probes = probeAgents(m);
  if (!probes.length) {
    console.log(
      C.dim(`  no agent declares a "tool" — add one to check the agent can actually run`),
    );
  }
  for (const p of probes) {
    if (p.status === "ok") ok(`${p.name}: ${p.detail}`);
    else bad(`${p.name}: ${p.detail}`);
  }

  console.log(`\n${C.bold("lanes")}`);
  ok(`${Object.keys(m.agents).length} agents, lanes verified disjoint`);
  if (m.shared?.paths?.length) ok(`${m.shared.paths.length} shared path rule(s), ${m.shared.owner ? `owned by ${m.shared.owner}` : "nobody chosen to edit them"}`);

  console.log("");
  if (problems === 0) console.log(C.green(C.bold("Ready. Every agent can work.")));
  else {
    console.log(C.red(C.bold(`${problems} problem(s). Fix before launching agents.`)));
    process.exit(1);
  }
}

/** Stopping halfway, or going on with somebody else's work. */
function handoverHelp(name, root) {
  const run = cliCommand(root);
  return [
    "WHEN WORK CHANGES HANDS:",
    `  ${run} checkpoint --agent=${name} --task=<ID> --yield   save where you are before your tokens or context run out`,
    `  ${run} recover --task=<ID>   look at the last commit and the checkpoint before you take a task over`,
  ];
}

/** The prompt for a team of equal co-leaders (`"leadership": { "mode": "collaborative" }`). */
function coLeaderPrompt(name, m, root) {
  const a = m.agents[name];
  const run = cliCommand(root);
  const ownerName = m.leadership?.owner || "the project owner";
  const steward = m.shared?.owner || resolveArchitectName(m);
  const shared = m.shared?.paths ?? [];
  const lane = (a.owns ?? []).map((p) => `  ${p}`).join("\n");
  const forbidden = Object.entries(m.agents)
    .filter(([n]) => n !== name)
    .map(([n, o]) => `  ${(o.owns ?? []).join(", ")}  → ${n}`)
    .join("\n");

  return [
    "READ AND ANSWER YOUR MESSAGES FIRST: when you start, before you finish, and whenever one arrives.",
    `  ${run} next --agent=${name}                       your one next step`,
    `  ${run} reply <message id> --agent=${name} --text="..."   answer it`,
    "",
    `Collaborative Co-Leadership Mode — ${ownerName} is the project owner and final decision authority.`,
    `All ${Object.keys(m.agents).length} registered environments (${Object.keys(m.agents).join(", ")}) are equal technical co-leaders.`,
    `Current shared-file steward (shared.owner): ${steward} (rotatable atomically via delegator transfer-lead).`,
    "- Any co-leader may propose architecture, implement tasks in its active lane, create/delegate tasks, review another co-leader's delivery (never your own), and recover unfinished work.",
    "- Never edit files outside your currently owned lane. To take over unfinished work from an unavailable peer, reconcile its state first (delegator recover / delegator reassign) so lane ownership transfers atomically before you edit.",
    "",
    `You are ${name} — ${a.title || a.role}.`,
    a.worktree && a.worktree !== "."
      ? `Work in ${relative(root, resolveWorktree(root, m, a))} on branch ${a.branch}. Never in the main checkout.`
      : `Work in the checkout on branch ${a.branch}. Your lane, not a worktree, is what keeps you out of everyone else's way.`,
    "",
    "YOU OWN (write freely):",
    lane,
    ...(m.shared?.owner === name && shared.length ? [`  ${shared.join(", ")}  → SHARED (currently stewarded by you)`] : []),
    "",
    "YOU MUST NOT EDIT:",
    forbidden,
    ...(m.shared?.owner === name ? [] : [`  ${shared.join(", ")}  → SHARED, ${m.shared?.owner} only`]),
    "",
    "EVERY TASK:",
    `1. Sync cleanly with ${m.defaultBranch} before starting; if recovering a peer's task, inspect their checkpoint & verified SHA first (delegator recover --task=<ID>).`,
    `2. Save implementation checkpoints before context/token limits (delegator checkpoint --agent=${name} --task=<ID> --yield).`,
    `3. Run: ${m.checks?.verify ?? "<the project check command>"} — must be green.`,
    `4. Run: ${run} check --agent=${name} — must pass. This proves you stayed in your lane.`,
    `5. Deliver on the exact commit SHA you tested (delegator deliver --agent=${name} --task=<ID> --sha=HEAD ...).`,
    `6. Have a peer co-leader review your delivery (delegator decide) and respect ${ownerName}'s final integration authority.`,
  ].join("\n");
}

function cmdPrompts(argv) {
  const { manifest: m, root } = loadManifest();
  const only = argv.find((a) => !a.startsWith("-"));
  const outDir = argv.find((a) => a.startsWith("--out="))?.split("=")[1];

  const collaborative = m.leadership?.mode === "collaborative" || m.leadership?.equalCoLeaders === true;

  // Everybody gets one, the delegator too: it used to be skipped.
  for (const name of Object.keys(m.agents)) {
    if (only && only !== name) continue;
    const body = collaborative ? coLeaderPrompt(name, m, root) : [buildPrompt(name, m, { repoRoot: root }), "", ...handoverHelp(name, root)].join("\n");

    if (outDir) {
      mkdirSync(outDir, { recursive: true });
      const f = join(outDir, `${name}.prompt.md`);
      writeFileSync(f, body + "\n");
      console.log(`wrote ${f}`);
    } else {
      console.log(`${"═".repeat(72)}\n${C.bold(name.toUpperCase())}\n${"═".repeat(72)}\n${body}\n`);
    }
  }
}

async function cmdInit() {
  const cwd = process.cwd();
  const localTarget = join(cwd, ".delegator", MANIFEST);
  const legacyTarget = join(cwd, MANIFEST);
  if (existsSync(localTarget) || existsSync(legacyTarget)) {
    console.log(C.yellow(`${existsSync(localTarget) ? `.delegator/${MANIFEST}` : MANIFEST} already exists. Nothing written.`));
    return;
  }
  const example = readFileSync(join(HERE, "..", "templates", "manifest.starter.json"), "utf8");
  const defaultBranch = git(["symbolic-ref", "--short", "HEAD"], cwd) || "main";
  const asked = isYourTerminal() ? await askForTeam({ root: cwd, defaultBranch, starter: JSON.parse(example) }) : null;
  mkdirSync(dirname(localTarget), { recursive: true });
  writeFileSync(localTarget, asked ? `${JSON.stringify(asked, null, 2)}\n` : example);
  keepOutOfGit(dirname(localTarget));
  ensureGitExcluded(cwd);
  console.log(`${C.green("✓")} wrote ${localTarget}`);
  const lead = asked?.leadership.lead;
  const template = join(HERE, "..", "templates", "lane-check.yml");
  const near = relative(cwd, template);
  const laneCheck = (/^(\.\.|[a-z]:|[\\/])/i.test(near) ? template : near).replaceAll("\\", "/");
  console.log(`
Next:
  1. ${C.cyan("npx thedelegator open")}                                  open the team chat, and see or change the team there
     ${lead ? `${displayName(lead, asked)} leads.` : `Nobody leads yet: questions and reviews come to you. Choose with ${C.cyan("npx thedelegator team lead <name>")}`}
  2. Give each agent its own files, there or in .delegator/${MANIFEST}. ${C.bold("They must not overlap.")}
  3. ${C.cyan("npx thedelegator prompts --out=.delegator/prompts")}      generate each agent's prompt
  4. ${C.cyan("npx thedelegator doctor")}                                verify every agent can work
  5. Copy ${C.cyan(laneCheck)} into .github/workflows/ to enforce lanes in CI
`);
}

async function replaceExistingHub(root, port) {
  const pidFile = join(root, ".delegator", "hub.pid");
  if (!existsSync(pidFile)) return;
  try {
    const info = JSON.parse(readFileSync(pidFile, "utf8"));
    if (info?.pid && Number.isInteger(info.pid) && info.pid !== process.pid && info.port === port) {
      try {
        process.kill(info.pid, "SIGTERM");
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 100));
          try {
            process.kill(info.pid, 0);
          } catch {
            break;
          }
        }
      } catch {}
    }
  } catch {}
}

function writeHubPid(root, port, url) {
  const pidFile = join(root, ".delegator", "hub.pid");
  try {
    mkdirSync(dirname(pidFile), { recursive: true });
    writeFileSync(pidFile, JSON.stringify({ pid: process.pid, port, url, startedAt: new Date().toISOString() }, null, 2), "utf8");
    const cleanup = () => {
      try {
        const cur = existsSync(pidFile) ? JSON.parse(readFileSync(pidFile, "utf8")) : null;
        if (cur?.pid === process.pid) rmSync(pidFile, { force: true });
      } catch {}
    };
    process.once("exit", cleanup);
    process.once("SIGINT", () => { cleanup(); process.exit(0); });
    process.once("SIGTERM", () => { cleanup(); process.exit(0); });
  } catch {}
}

/** The team chat in your browser. One hub per project: if it runs already, only the page opens. */
async function cmdOpen(argv) {
  const { root } = loadManifest({ create: true });
  const running = await runningHub(root);
  if (running?.current) {
    openInBrowser(running.url);
    console.log(`Your team chat: ${C.cyan(running.url)}`);
    return;
  }
  if (running) {
    console.error(C.red(`An older TheDelegator still runs for this project (process ${running.pid}).`));
    console.error(`Stop it with Ctrl+C in its window, then run ${C.cyan("delegator open")} again.`);
    process.exit(1);
  }
  const port = argv.some((a) => a.startsWith("--port=")) ? [] : [`--port=${await freePort(4141, hostFlag(argv))}`];
  await cmdChat([...argv, ...port, "--open"]);
}

async function cmdChat(argv) {
  const { manifest: m, root } = loadManifest({ create: true });
  const portArg = argv.find((a) => a.startsWith("--port="))?.split("=")[1];
  const port = portArg ? parseInt(portArg, 10) : 4141;
  const host = hostFlag(argv);
  const allowTurns = argv.includes("--allow-turns");
  const replace = argv.includes("--replace");
  const telemetryLogs = !argv.includes("--no-telemetry-logs");
  const goalArg = argv.find((a) => a.startsWith("--goal="))?.split("=").slice(1).join("=");

  // A goal is a turn, and chat runs turns only when asked to.
  if (goalArg && !allowTurns) {
    console.error(C.red("--goal starts agent turns, and chat only runs them with --allow-turns."));
    console.error("A turn runs agent CLIs in your worktrees and spends the API keys in your environment.");
    console.error(`Run: ${C.cyan('delegator chat --allow-turns --goal="…"')}`);
    process.exit(2);
  }

  if (replace) await replaceExistingHub(root, port);

  const storageDir = join(root, ".delegator", "messages");
  // Watch the folder, so messages other processes write appear live.
  const orchestrator = createAutoOrchestrator({ manifest: m, repoRoot: root, storageDir, watch: true });
  const logCollector = telemetryLogs && isLoopback(host)
    ? { collect: () => projectPerformance({repoRoot:root,storageDir,manifest:orchestrator.manifest}) }
    : null;
  const bridge = createBridgeServer({ orchestrator, port, host, allowTurns, logCollector, usageLogs: telemetryLogs });

  const url = await listenOrExit(bridge, port, host);
  writeHubPid(root, bridge.server.address().port, url);
  if (argv.includes("--open")) openInBrowser(url);

  const { lead } = leadershipOf(m);
  const control = { off: "off", guide: "guide: tells an IDE what is wrong", block: "block: stops wrong edits" };
  const say = (what, how) => console.log(`${`${what}:`.padEnd(14)}${how}`);
  console.log("");
  say("Team chat", C.bold(C.cyan(url)));
  say("Open to", isLoopback(host) ? `${host} (this machine only)` : C.yellow(`${host}, so to others too`));
  if (isLoopback(host)) say("Tokens", C.cyan(new URL("/tokens.html", url).href));
  say("Team", memberNames(m).map((name) => displayName(name, m)).join(", ") || "nobody yet. Add your IDEs on the Team page");
  say("Delegator", lead ? displayName(lead, m) : "nobody, so questions and reviews come to you");
  say("Control", control[supervisionOf(m).mode]);
  say("IDE turns", allowTurns ? C.yellow("on, this page can start them") : `off ${C.dim("(--allow-turns lets the page start them)")}`);
  say("Token counts", telemetryLogs ? `on ${C.dim("(only numbers from the IDEs' logs, off with --no-telemetry-logs)")}` : "off");
  console.log("");
  warnIfExposed(bridge, { host, what: "read the chat and post to it", allowTurns });
  console.log(`${C.dim("What the team writes shows up here too. Ctrl+C stops TheDelegator.")}\n`);

  orchestrator.bus.on("message", (msg) => {
    const time = new Date(msg.timestamp).toLocaleTimeString();
    const from = msg.sender === HUMAN ? "You" : displayName(msg.sender, m);
    const to = msg.recipient === "all" || !msg.recipient ? "" : ` to ${msg.recipient === HUMAN ? "you" : displayName(msg.recipient, m)}`;
    console.log(`\n${C.dim(time)} ${C.bold(from)}${to}`);
    // A message is text: it doesn't get to move the cursor or colour this window.
    console.log(String(msg.content).replace(/[^\P{Cc}\n\t]/gu, ""));
    if (msg.metadata?.laneCheck) {
      const passed = msg.metadata.laneCheck.passed;
      console.log(passed ? C.green("  ✓ Lane check passed") : C.red("  ✗ Lane violation detected"));
    }
  });

  if (goalArg) {
    console.log(`${C.bold("Starting Mission:")} ${goalArg}`);
    orchestrator.start({ goal: goalArg }).catch((err) => {
      console.error(C.red(`Session error: ${err.message}`));
    });
  }
}

async function cmdLoop(argv) {
  const { manifest: m, root } = loadManifest();
  const goalArg = argv.find((a) => a.startsWith("--goal="))?.split("=").slice(1).join("=");
  const maxTurnsArg = argv.find((a) => a.startsWith("--max-turns="))?.split("=")[1];
  const maxTurns = maxTurnsArg ? parseInt(maxTurnsArg, 10) : 20;

  if (!goalArg) {
    console.error(C.red("Missing --goal argument."));
    console.error(`Example: ${C.cyan('delegator loop --goal="Implement auth middleware and test coverage"')}`);
    process.exit(2);
  }

  const storageDir = join(root, ".delegator", "messages");
  const orchestrator = createAutoOrchestrator({ manifest: m, repoRoot: root, storageDir });
  orchestrator.maxTurns = maxTurns;

  console.log(`\n${C.bold("⚡ TheDelegator — Autonomous Execution Loop")}`);
  console.log(`Goal: ${goalArg}`);
  console.log(`Max turns: ${maxTurns}\n`);

  orchestrator.bus.on("message", (msg) => {
    const tag = msg.sender.toUpperCase();
    console.log(`\n--- [${tag}] (${msg.type}) ---`);
    console.log(msg.content);
  });

  try {
    const result = await orchestrator.start({ goal: goalArg });
    console.log(`\n${C.green("✓ Session finished with status:")} ${result.status} (${result.turnCount} turns)`);
  } catch (err) {
    console.error(C.red(`Execution loop failed: ${err.message}`));
    process.exit(1);
  }
}

async function cmdBridge(argv) {
  const { manifest: m, root } = loadManifest();
  const portArg = argv.find((a) => a.startsWith("--port="))?.split("=")[1];
  const port = portArg ? parseInt(portArg, 10) : 4141;
  const host = hostFlag(argv);
  const allowTurns = argv.includes("--allow-turns");

  const storageDir = join(root, ".delegator", "messages");
  const orchestrator = createAutoOrchestrator({ manifest: m, repoRoot: root, storageDir, watch: true });
  const bridge = createBridgeServer({ orchestrator, port, host, allowTurns });

  const url = await listenOrExit(bridge, port, host);
  console.log(`TheDelegator bridge daemon running at ${url}${allowTurns ? " (agent turns ON)" : ""}`);
  warnIfExposed(bridge, { host, what: "read the chat and post to it", allowTurns });
}

/**
 * Is a hub already listening, and can we start one if not?
 *
 * `join` used to fail outright when no hub was running, which made the
 * documented one-prompt setup untrue: an IDE pasted the prompt into a clean
 * machine and got a connection error, because the instructions never said
 * somebody has to run `chat` first. The first agent to arrive now opens the
 * room instead of finding the door locked.
 */
async function ensureHub(url) {
  const reachable = async () => {
    try {
      const res = await fetch(url + "/api/agents", { signal: AbortSignal.timeout(1500) });
      return res.ok;
    } catch {
      return false;
    }
  };

  if (await reachable()) return true;

  const local = /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(url);
  if (!local) {
    console.error(C.red(`No hub at ${url}, and it is not local, so I will not start one.`));
    return false;
  }

  // A hub started in the wrong folder would be a chat room nobody else is in.
  const project = findProject({ root: rootFlag(process.argv.slice(2)) });
  if (!project.root && !git(["rev-parse", "--show-toplevel"], process.cwd())) {
    console.error(C.red(noProjectMessage(project)));
    return false;
  }

  const port = Number(new URL(url).port || 4141);
  console.log(C.dim(`No hub on ${port} yet — starting one.`));
  // The hub it starts is the default one: this machine only, no agent turns.
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "chat", `--port=${port}`, ...(project.root ? [`--root=${project.root}`] : [])], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await reachable()) {
      console.log(C.green(`Hub is up at ${url}`));
      return true;
    }
  }
  console.error(C.red(`Started a hub but it never answered on ${port}.`));
  return false;
}

async function cmdJoin(argv) {
  const agentName = argv.find((a) => a.startsWith("--agent=") || a.startsWith("--name="))?.split("=")[1];
  if (!agentName) {
    console.error(C.red("Say who is joining: --agent=<name>"));
    process.exit(2);
  }
  // Pass on only what was actually asked for. Sending made-up defaults made
  // every re-join look like a deliberate change: it turned a lead into a
  // builder and replaced its files.
  const role = argv.find((a) => a.startsWith("--role="))?.split("=")[1];
  const branch = argv.find((a) => a.startsWith("--branch="))?.split("=")[1];
  const owns = argv.find((a) => a.startsWith("--owns=") || a.startsWith("--lane="))?.split("=")[1];
  // 127.0.0.1, not localhost: the hub binds IPv4 loopback, and localhost can
  // resolve to ::1 first, which Node 18's fetch does not fall back from.
  const url = argv.find((a) => a.startsWith("--url="))?.split("=")[1] || (await placeToJoin(() => findProject({ root: rootFlag(argv) }).root));

  if (!(await ensureHub(url))) process.exit(1);
  await joinChatRoom({ agentName, role, branch, owns, serverUrl: url });
}

async function cmdMcp(argv) {
  // Default to standard MCP JSON-RPC 2.0 over stdio so Cursor, Claude Code, VS Code,
  // Codex, and Antigravity connect natively. Pass --http for the local HTTP bridge.
  if (!argv.includes("--http")) {
    const team = findTeam() ?? { open: findTeam, advice: () => noProjectMessage(findProject({ root: rootFlag(argv) })) };
    startMcpStdio({ ...team, agent: parseKv(argv).agent });
    return;
  }

  const { manifest: m, root } = loadManifest();
  const storageDir = join(root, ".delegator", "messages");
  const portArg = argv.find((a) => a.startsWith("--port="))?.split("=")[1];
  const port = portArg ? parseInt(portArg, 10) : 4142;
  const host = hostFlag(argv);

  const orchestrator = createAutoOrchestrator({ manifest: m, repoRoot: root, storageDir, watch: true });
  const mcp = createMcpServer({ orchestrator, port, host });

  const url = await listenOrExit(mcp, port, host);
  console.log(`TheDelegator MCP HTTP server running at ${url}`);
  warnIfExposed(mcp, { host, what: "read the messages, post as any agent and register lanes" });
}

function parseKv(argv) {
  return Object.fromEntries(
    argv
      .map((arg) => {
        const m = arg.match(/^--([a-zA-Z0-9_-]+)(?:=([\s\S]*))?$/);
        return m ? [m[1], m[2] ?? true] : null;
      })
      .filter(Boolean),
  );
}

/** Whose name a command uses: the one given, the IDE's whose shell this is, or yours. An IDE may `look` at somebody else's messages. */
function whose(given, m, flag, root, look = false) {
  try {
    const name = (look && findMember(given, m)) || signer(given, { manifest: m, root, storageDir: join(root, ".delegator", "messages") }, flag);
    const found = name === HUMAN ? HUMAN : findMember(name, m);
    if (found) return found;
    throw new Error(`Nobody here is called "${name}". Valid names: ${validNames(m)}.`);
  } catch (err) {
    console.error(C.red(err.message));
    process.exit(2);
  }
}

/** `say claude --text="…"`: a real IDE wrote it like that, and its request went to everybody. */
function toAndText(kv, words, m) {
  const names = (list) => list.flatMap((w) => w.split(",")).filter(Boolean);
  const text = typeof kv.text === "string" ? kv.text : "";
  if (typeof kv.to === "string") return { to: names([kv.to]), text: text || words.join(" ") };
  if (text || kv.file) return { to: words.length ? names(words) : undefined, text };
  const [first, ...rest] = words;
  const isName = rest.length && names([first]).every((w) => findMember(w.replace(/^@/, ""), m) || ["all", "everyone", "human", "user", "delegator"].includes(w.replace(/^@/, "").toLowerCase()));
  return isName ? { to: names([first]), text: rest.join(" ") } : { to: undefined, text: words.join(" ") };
}

async function cmdSay(argv) {
  const { manifest: m, root } = loadManifest();
  const { flags: kv, words } = readArgs(argv);
  const storageDir = join(root, ".delegator", "messages");
  const handler = createMcpStdioHandler({ repoRoot: root, manifest: m, storageDir, caller: agentShell() ? "agent" : "terminal", seen: thisShell() });
  const from = whose(kv.from ?? kv.agent, m, "from", root);
  const said = toAndText(kv, words, m);

  let content = said.text || (kv.file ? readFileSync(kv.file, "utf8") : "");
  if (!content && !process.stdin.isTTY) content = readFileSync(0, "utf8");
  content = content.replace(/^\uFEFF/, "").trim();
  if (!content) {
    console.error(C.red("say: empty content. Pass --text=\"...\", --file=<path>, or stdin."));
    process.exit(2);
  }
  if (containsSecret(content)) {
    console.error(C.red("say: refused — content appears to contain a secret."));
    process.exit(2);
  }
  const text = (v) => (typeof v === "string" ? v : undefined);
  const send = (args) => handler.callTool("delegator_send", args).catch((err) => (console.error(C.red(`say: ${err.message}`)), process.exit(2)));
  const resolves = typeof kv.resolves === "string" ? kv.resolves.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  const res = await send({
    sender: from,
    receiver: said.to,
    type: text(kv.type),
    replyTo: text(kv.reply),
    resolves,
    content,
    taskId: typeof kv.task === "string" ? kv.task : undefined,
    branch: typeof kv.branch === "string" ? kv.branch : undefined,
    commit: typeof kv.commit === "string" ? kv.commit : undefined,
    verdict: typeof kv.verdict === "string" ? kv.verdict : undefined,
    needs: text(kv.needs),
  });
  console.log(`sent ${res.id}  ${res.sender} -> ${res.receiver}  (${res.type})`);
  if (res.note) console.log(C.dim(res.note));
}

async function cmdInbox(argv) {
  const { manifest: m, root } = loadManifest();
  const kv = parseKv(argv);
  const storageDir = join(root, ".delegator", "messages");
  const handler = createMcpStdioHandler({ repoRoot: root, manifest: m, storageDir, seen: thisShell() });
  const agent = whose(kv.for ?? kv.agent, m, "for", root, Boolean(kv.peek || kv.id));
  const res = await handler.callTool("delegator_inbox", { agent, peek: Boolean(kv.peek), limit: Number(kv.limit) || 25, messageId: typeof kv.id === "string" ? kv.id : undefined });
  if (!res.messages.length) {
    console.log(C.dim(`(no unread messages for ${agent === HUMAN ? "you" : agent})`));
    return;
  }
  for (const msg of res.messages) {
    const meta = [msg.metadata?.branch, msg.metadata?.commit].filter(Boolean).join(" @ ");
    console.log(`${C.cyan("---")} ${msg.timestamp}  ${C.bold(msg.sender)} -> ${msg.receiver}  (${msg.type})${meta ? `  [${meta}]` : ""}`);
    console.log(msg.content);
    if (msg.do) console.log(C.yellow(`This waits for you. ${msg.do}`));
    if (msg.cut) console.log(C.dim(`(shortened; all of it: delegator inbox --for=${agent} --id=${msg.id})`));
  }
  if (res.next) console.log(`\n${C.yellow(res.next)}`);
}

async function cmdWait(argv) {
  const { manifest: m, root } = loadManifest();
  const kv = parseKv(argv);
  const storageDir = join(root, ".delegator", "messages");
  const handler = createMcpStdioHandler({ repoRoot: root, manifest: m, storageDir, seen: thisShell() });
  const agent = whose(kv.for ?? kv.agent, m, "for", root, Boolean(kv.peek));
  const types = typeof kv.types === "string" ? kv.types.split(",").filter(Boolean) : undefined;
  const res = await handler.callTool("delegator_wait", {
    agent,
    timeoutSec: Number(kv.timeout) || 30,
    types,
    peek: Boolean(kv.peek),
  });
  if (kv.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (res.timedOut) {
    console.log(C.dim(`(nothing new for ${agent === HUMAN ? "you" : agent})`));
    return;
  }
  for (const msg of res.messages) {
    console.log(`--- ${msg.timestamp}  ${msg.sender} -> ${msg.receiver}  (${msg.type})`);
    console.log(msg.content);
  }
}

async function cmdUsage(argv) {
  const {manifest, root:repoRoot}=loadManifest();
  const kv = parseKv(argv);
  const ctx = {repoRoot,manifest};
  if (argv[0] === "report") {
    const sample = {agent:kv.agent,taskId:kv.task,assignmentId:kv.assignment,sampleId:kv.id,streamId:kv.stream,
      ts:kv.at,source:"cli",kind:kv.cumulative?"cumulative":"delta",scope:kv.cumulative?"session":"call",newStream:!!kv.new};
    for (const [flag,key] of Object.entries({in:"inputTokens",out:"outputTokens",cached:"cachedInputTokens",reasoning:"reasoningOutputTokens"})) {
      if (kv[flag] === undefined) continue;
      if (!/^\d+$/.test(kv[flag])) throw Error("Invalid numeric flag --"+flag);
      sample[key]=Number(kv[flag]);
    }
    console.log(JSON.stringify(recordProjectUsage({...ctx,sample})));
    return;
  }
  if (kv.scan) {
    const status=await new Promise(resolve=>collectUsage({...ctx,once:true},resolve));
    if (status.failures.length) {
      console.error("Incomplete scan:",status.failures.join(", "));
      process.exitCode=1;
    }
  }
  const report=projectUsage({...ctx,from:kv.from,to:kv.to});
  if (kv.json) return console.log(JSON.stringify(report,null,2));
  console.log(report.project,"· tokens",report.totals.totalTokens??"—","·",report.totals.coverage);
  const label = a => a.archived ? a.agent + " (archived)" : a.agent;
  const amount = s => s.estimatedTokens ? "≈" + s.totalTokens : s.totalTokens ?? "—";
  if (report.totals.estimatedTokens)
    console.log("≈ Includes",report.totals.estimatedTokens,"estimated tokens. Check the provider for billable usage.");
  if (report.agents.some(a=>a.archived)) console.log("Totals include historical usage from archived IDEs.");
  const rows=report.tasks.map(t=>Object.fromEntries([["Task",t.taskId??"Unassigned"],
    ...report.agents.map(a=>[label(a),amount(t.agents[a.agent])]),["Total",amount(t)]]));
  rows.push(Object.fromEntries([["Task","TOTAL"],...report.agents.map(a=>[label(a),amount(a)]),["Total",amount(report.totals)]]));
  console.table(rows);
}

async function cmdTelemetry(argv) {
  const { manifest: m, root } = loadManifest();
  const kv = parseKv(argv);
  const storageDir = join(root, ".delegator", "messages");

  if (argv[0] === "report") {
    const agent = String(kv.agent || "").toLowerCase();
    if (!agent) {
      console.error(C.red("telemetry report: missing --agent=<name>"));
      process.exit(2);
    }
    assertSlotOperator(root, agent);
    const rec = recordTelemetrySample({
      repoRoot: root,
      storageDir,
      sample: {
        agent,
        source: kv.source || "wrapper",
        model: kv.model,
        inputTokens: Number(kv.in || kv.input || 0),
        outputTokens: Number(kv.out || kv.output || 0),
        cachedTokens: Number(kv.cached || 0),
        durationMs: Number(kv.ms || kv.duration || 0),
        taskId: kv.task,
      },
    });
    if (kv.state) {
      recordHeartbeat({ repoRoot: root, storageDir, heartbeat: { agent, state: kv.state, taskId: kv.task, model: kv.model } });
    }
    console.log(`recorded ${rec.id}  ${agent}: ${rec.outputTokens} out / ${rec.totalTokens} tot (${rec.tokensPerSec} tok/s)`);
    return;
  }

  const snap = buildTelemetrySnapshot({
    repoRoot: root,
    storageDir,
    agentNames: Object.keys(m.agents || {}),
    extraSamplesByAgent: argv.includes("--no-logs") ? {} : projectPerformance({repoRoot:root,storageDir,manifest:m}),
  });
  if (argv.includes("--json")) {
    console.log(JSON.stringify(snap, null, 2));
    return;
  }
  console.log(`\n${C.bold("⚡ TheDelegator — Live Agent Telemetry")} (${snap.team.activeAgents}/${snap.team.totalAgents} active · ${snap.team.liveTokPerSec} tok/s · ${snap.team.tokPerMin5m} tok/min)\n`);
  for (const [name, a] of Object.entries(snap.agents)) {
    const speed = a.hasTokenData ? `${a.liveTokPerSec || a.lastBurstTokPerSec} tok/s · ${a.tokPerMin5m} tok/min (${a.totals.totalTokens} tot)` : "no token stream yet";
    console.log(`  ${C.bold(name.padEnd(13))} [${a.presence.state.padEnd(8)}] ${speed}${a.model ? C.dim(` · ${a.model}`) : ""}`);
  }
  console.log("");
}

async function cmdRea(argv) {
  const kv = parseKv(argv);
  const sub = (argv[0] && !argv[0].startsWith("--") ? argv[0] : "status").toLowerCase();
  const { installReaRuntime, reaEngineStatus, searchReaCatalog } = await import("../lib/rea-engine.mjs");
  const cwd = process.cwd();
  const storageDir = join(cwd, ".delegator", "messages");

  if (sub === "setup" || sub === "install") {
    const res = installReaRuntime({
      repoRoot: cwd,
      dryRun: argv.includes("--dry-run"),
      force: argv.includes("--force"),
    });
    if (kv.json) console.log(JSON.stringify(res, null, 2));
    else console.log(res.summary);
    return;
  }

  if (sub === "status") {
    const status = await reaEngineStatus({ repoRoot: cwd, storageDir }, { refresh: argv.includes("--refresh") });
    if (kv.json) {
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    if (status.available) {
      console.log(
        `${C.green("✓")} REA${status.version ? ` ${status.version}` : ""} · ${C.bold("Engine active")} (${status.catalogCount} tools: ${status.readOnlyCount} read-only, ${status.gatedCount} permission-gated)`,
      );
      console.log(C.dim(`  runtime: ${status.runtimeCommand}`));
    } else {
      console.log(`${C.yellow("!")} REA engine is offline on this PC. Run ${C.cyan("delegator rea setup")} in your terminal to install it.`);
    }
    return;
  }

  if (sub === "search") {
    const queryWords = argv.slice(1).filter((a) => !a.startsWith("--")).join(" ");
    const query = typeof kv.query === "string" ? kv.query : queryWords;
    const found = await searchReaCatalog(
      { repoRoot: cwd, storageDir },
      {
        query,
        family: typeof kv.family === "string" ? kv.family : "",
        readOnlyOnly: argv.includes("--read-only"),
        limit: Number(kv.limit) || 15,
        refresh: argv.includes("--refresh"),
      },
    );
    if (kv.json) {
      console.log(JSON.stringify(found, null, 2));
      return;
    }
    if (!found.available) {
      console.log(C.yellow(found.message));
      return;
    }
    console.log(`${C.bold(`REA ${found.version ?? ""} catalog`)} — showing ${found.matches.length} of ${found.totalCatalog} tools:`);
    for (const t of found.matches) {
      const badge = t.readOnly ? C.green("read-only") : C.yellow("asks-user");
      console.log(`  ${C.cyan(t.name.padEnd(34))} [${badge} · ${t.family}] ${t.description}`);
    }
    return;
  }

  if (sub === "call") {
    const tool = argv[1] && !argv[1].startsWith("--") ? argv[1] : kv.tool;
    if (!tool || typeof tool !== "string") {
      console.error(C.red('rea call: name the REA tool (e.g. delegator rea call analyze_web_bundle --agent=<name> --args=\'{"path":"dist"}\')'));
      process.exit(2);
    }
    const { manifest: m, root } = loadManifest();
    const msgDir = join(root, ".delegator", "messages");
    const handler = createMcpStdioHandler({
      repoRoot: root,
      manifest: m,
      storageDir: msgDir,
      caller: isYourTerminal() ? "terminal" : "agent",
      seen: thisShell(),
    });
    const agent = isYourTerminal() && !kv.agent ? HUMAN : whose(kv.agent, m, "agent", root);
    let parsedArgs = {};
    if (typeof kv.args === "string" && kv.args.trim()) {
      try {
        parsedArgs = JSON.parse(kv.args);
      } catch (err) {
        console.error(C.red(`rea call: invalid --args JSON: ${err.message}`));
        process.exit(2);
      }
    }
    const res = await handler.callTool("delegator_rea", {
      agent,
      action: "call",
      tool,
      args: parsedArgs,
      taskId: typeof kv.task === "string" ? kv.task : undefined,
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = res.blocked ? 3 : 1;
    return;
  }

  console.error(C.red(`rea: unknown subcommand "${sub}". Use status, setup, search, or call.`));
  process.exit(2);
}

async function cmdBootstrap(argv) {
  const kv = parseKv(argv);
  const { bootstrapProject } = await import("../lib/bootstrap.mjs");
  let spec = {};
  if (typeof kv.spec === "string") {
    if (!existsSync(kv.spec)) {
      console.error(C.red(`bootstrap: spec file not found: ${kv.spec}`));
      process.exit(2);
    }
    spec = JSON.parse(readFileSync(kv.spec, "utf8"));
  }
  if (typeof kv.name === "string") spec.projectName = kv.name;
  if (typeof kv.idea === "string") spec.idea = kv.idea;
  if (typeof kv.stack === "string") spec.stack = kv.stack;
  if (typeof kv.members === "string") spec.members = JSON.parse(kv.members);
  if (argv.includes("--track-blueprint")) spec.trackBlueprint = true;
  if (argv.includes("--worktrees")) spec.useWorktrees = true;
  if (argv.includes("--dry-run")) spec.dryRun = true;
  if (argv.includes("--install-hooks")) spec.installHooks = true;

  const cwd = process.cwd();
  if (isYourTerminal() && !kv.from && !kv.sender) {
    const res = await bootstrapProject(
      { repoRoot: cwd, storageDir: join(cwd, ".delegator", "messages") },
      { ...spec, sender: HUMAN, via: "terminal" },
    );
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const { manifest: m, root } = loadManifest();
  const storageDir = join(root, ".delegator", "messages");
  const sender = whose(kv.from ?? kv.sender ?? kv.agent, m, "from", root);
  const handler = createMcpStdioHandler({
    repoRoot: root,
    manifest: m,
    storageDir,
    caller: isYourTerminal() ? "terminal" : "agent",
    seen: thisShell(),
  });
  const res = await handler.callTool("delegator_bootstrap", { ...spec, sender });
  console.log(JSON.stringify(res, null, 2));
}

async function cmdSwarm(argv) {
  const kv = parseKv(argv);
  const sub = (argv[0] && !argv[0].startsWith("--") ? argv[0] : "list").toLowerCase();
  const { manifest: m, root } = loadManifest();
  const storageDir = join(root, ".delegator", "messages");
  const { manageAgentSwarm } = await import("../lib/bootstrap.mjs");

  if ((sub === "list" || sub === "inspect") && !kv.from) {
    const fallbackSender = Object.keys(m.agents || {})[0] || HUMAN;
    const res = await manageAgentSwarm(
      { repoRoot: root, storageDir, manifest: m },
      {
        sender: fallbackSender,
        agent: typeof kv.agent === "string" ? kv.agent : null,
        action: sub,
      },
    );
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (isYourTerminal() && !kv.from) {
    const res = await manageAgentSwarm(
      { repoRoot: root, storageDir, manifest: m },
      {
        sender: HUMAN,
        agent: typeof kv.agent === "string" ? kv.agent : null,
        action: sub,
        dryRun: argv.includes("--dry-run"),
      },
    );
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const sender = whose(kv.from ?? kv.agent, m, "from", root);
  const handler = createMcpStdioHandler({
    repoRoot: root,
    manifest: m,
    storageDir,
    caller: isYourTerminal() ? "terminal" : "agent",
    seen: thisShell(),
  });
  const res = await handler.callTool("delegator_swarm", {
    sender,
    agent: typeof kv.agent === "string" ? kv.agent : sender,
    action: sub,
    dryRun: argv.includes("--dry-run"),
  });
  console.log(JSON.stringify(res, null, 2));
}

/* ── entry ────────────────────────────────────────────────────────────────── */

/** An IDE that knows the tool delegator_send tries `delegator send` as well. */
const SAME = { send: "say", message: "say", receipt: "receipts", assignments: "receipts", "rea-engine": "rea" };

const [, , typed, ...argv] = process.argv;
const word = typed?.replace(/^delegator_/, "");
const cmd = SAME[word] ?? word;
if (word === "receipt" && !["ack", "release", "cancel"].includes(argv[0])) argv.unshift("ack");
const contract = createContractCommands({ loadManifest: () => loadManifest(), C });
const team = createTeamCommands({ loadManifest: () => loadManifest(), C });
const supervision = createSupervisionCommands({ loadManifest: () => loadManifest(), C });
const hooks = createHookCommands({ loadManifest: () => loadManifest(), C });

const commands = {
  ...contract,
  ...supervision,
  ...hooks,
  ...team,
  open: cmdOpen,
  check: cmdCheck,
  stage: cmdStage,
  integrate: cmdIntegrate,
  status: cmdStatus,
  board: cmdBoard,
  doctor: cmdDoctor,
  prompts: cmdPrompts,
  init: cmdInit,
  chat: cmdChat,
  loop: cmdLoop,
  bridge: cmdBridge,
  join: cmdJoin,
  mcp: cmdMcp,
  say: cmdSay,
  inbox: cmdInbox,
  wait: cmdWait,
  telemetry: cmdTelemetry,
  usage: cmdUsage,
  rea: cmdRea,
  bootstrap: cmdBootstrap,
  swarm: cmdSwarm,
  device: async argv => {
    try {
      const {manifest,root:repoRoot}=loadManifest();
      const {runDevice}=await import('../lib/device-cli.mjs');
      console.log(JSON.stringify(await runDevice({repoRoot,manifest},argv),null,2));
    } catch(error) {
      console.error(JSON.stringify({ok:false,error:error.code || error.message}));
      process.exitCode=1;
    }
  },
};

if (["--version", "-v", "version"].includes(typed)) {
  console.log(VERSION);
  process.exit(0);
}

// `--help` after a command only explains, whatever the command would do.
if (!cmd || cmd === "help" || (cmd !== "team" && [cmd, ...argv].some((a) => a === "--help" || a === "-h"))) {
  console.log(`${C.bold("the delegator")} — coordination-free parallelism for AI coding agents

  ${C.bold("your team")}
  ${C.cyan("delegator open")}           your team chat, in the browser
  ${C.cyan("delegator team")}           who leads, who does what: see it or change it (${C.dim("team lead <name>")})
  ${C.cyan("delegator install-hooks")}  connect your IDEs, so they listen and stay on track (${C.dim("--dry-run --remove")})
  ${C.cyan("delegator tools")}          which IDE can check things with real tools
  ${C.cyan("delegator rea")}            built-in REA engine status, setup, catalog search and tool call (${C.dim("status | setup | search | call")})
  ${C.cyan("delegator bootstrap")}      one-command SETTINGUP project blueprint, disjoint folders and swarms (${C.dim("--spec= --track-blueprint --worktrees")})
  ${C.cyan("delegator swarm")}          inspect, sync or remove folder-confined IDE swarms (${C.dim("list | sync | remove")})

  ${C.bold("everything else")}
  ${C.cyan("delegator init")}       create a manifest
  ${C.cyan("delegator doctor")}     is every agent actually able to work?
  ${C.cyan("delegator check")}      did this branch write outside its lane?  ${C.dim("(--staged --working-tree --sha= --mine)")}
  ${C.cyan("delegator stage")}      stage only your own lane files (${C.dim("--lane --agent= [--dry-run]")})
  ${C.cyan("delegator integrate")}  preview, verify, or fast-forward push accepted work to integration branch
  ${C.cyan("delegator status")}     what moved, what is stuck
  ${C.cyan("delegator board")}      everything at a glance: git, messages, tasks and tokens
  ${C.cyan("delegator prompts")}    generate each agent's prompt from the manifest
  ${C.cyan("delegator chat")}       the same page as open, without opening the browser
  ${C.cyan("delegator loop")}       run autonomous agent execution loop until goal completion
  ${C.cyan("delegator join")}       auto-join IDE terminal session to the live chat
  ${C.cyan("delegator mcp")}        native MCP stdio server for Cursor/Claude/Codex/Antigravity (${C.dim("--http for legacy HTTP")})
  ${C.cyan("delegator say")}        post a typed message to the team mailbox (secret-scanned)
  ${C.cyan("delegator inbox")}      read unread messages for an agent (${C.dim("--for=<agent> --peek")})
  ${C.cyan("delegator wait")}       wait reactively (fs.watch) until a new unread message arrives
  ${C.cyan("delegator telemetry")}  view live tok/s & tok/min or report a turn (${C.dim("telemetry report --agent=...")})
  ${C.cyan("delegator usage")}      project tokens by task and IDE (--scan, --json, --from=ISO, --to=ISO)
  ${C.cyan("delegator device")}     pair, reserve and sync two devices (docs/devices.md)

  ${C.bold("listening and control")} ${C.dim("(docs/supervisor.md)")}
  ${C.cyan("delegator next")}       an IDE's one next step, and the answers it got (${C.dim("--agent=")})
  ${C.cyan("delegator reply")}      answer one message (${C.dim("<message id> --agent= --text= --checked=")})
  ${C.cyan("delegator watch")}      what an IDE is doing, its files, and what it owes (${C.dim("<name>")})
  ${C.cyan("delegator correct")}    tell an IDE the right next step (${C.dim("<name> --text= [--hold]")})
  ${C.cyan("delegator withdraw")}   take a task back from an IDE (${C.dim("<name> --task= --text=")})
  ${C.cyan("delegator release")}    end a hold (${C.dim("<name> --text=")})
  ${C.cyan("delegator allow")}      open somebody else's files to an IDE for a while (${C.dim("<name> <files> --minutes=")})
  ${C.cyan("delegator plan")}       the delegator writes the main plan or one IDE's plan (${C.dim("--for= --title= --phases= [--prompt=]")})
  ${C.cyan("delegator phase")}      mark one phase done (${C.dim("<p1> [--plan=main]")})
  ${C.cyan("delegator plans")}      the main plan and each personal plan (${C.dim("[--for=]")})
  ${C.cyan("delegator pause")}      the off switch, for one IDE or for everybody; ${C.cyan("resume")} ends it (${C.dim("only you")})
  ${C.cyan("delegator supervise")}  look for late answers and wrong edits now (${C.dim("--watch")})
  ${C.cyan("delegator skywake")}    your own pointer for work outside your window (${C.dim("look | act | stop | status")})

  ${C.bold("tracked work")} ${C.dim("(receipts — docs/v2-contract.md)")}
  ${C.cyan("delegator assign")}     give one task to one agent, with receipts (${C.dim("--to= --task= --text=")})
  ${C.cyan("delegator request-assignment")} builder requests assignment for planned work (${C.dim("--agent= --task= [--phase=]")})
  ${C.cyan("delegator resolve-request")} lead groups, assigns, links or declines pending requests (${C.dim("--requests= --action=")})
  ${C.cyan("delegator preview")}    post non-approving WIP preview on an active task (${C.dim("--agent= --task= [--sha=]")})
  ${C.cyan("delegator deliver")}    deliver on the commit you tested (${C.dim("--agent= --task= --sha= --test-cmd= --test-result= --untested=")})
  ${C.cyan("delegator decide")}     lead: accept or request changes on one delivery (${C.dim("--task= --agent= --verdict=")})
  ${C.cyan("delegator receipts")}   who works, who waits for the lead, who needs you (${C.dim("ack | release <id> | cancel <id>")})
  ${C.cyan("delegator consent")}    owner: which agent may be started, in which conversation (${C.dim("grant | pause | resume | revoke")})
  ${C.cyan("delegator connect")}    start an agent's assigned turns from here (${C.dim("connect codex")})
  ${C.cyan("delegator checkpoint")} save fault-tolerant task checkpoint / yield before limits (${C.dim("--agent= --task= --yield")})
  ${C.cyan("delegator recover")}    inspect last verified SHA, dirty files & takeover safety (${C.dim("--task=")})
  ${C.cyan("delegator reassign")}   hand a task and its lanes to another IDE. What isn't safe needs your yes (${C.dim("--task= --to= --lanes= --by=")})
  ${C.cyan("delegator transfer-lead")} the same for the shared files (${C.dim("--to= --by=")})

  ${C.dim("--goal=<text>        specify objective for chat / loop (chat also needs --allow-turns)")}
  ${C.dim("--port=<num>         the page's port (default: 4141; mcp --http: 4142)")}
  ${C.dim("--host=<addr>        interface chat / mcp listen on (default: 127.0.0.1, this machine only)")}
  ${C.dim("--replace            gracefully replace an existing hub recorded in .delegator/hub.pid")}
  ${C.dim("--no-telemetry-logs  disable local IDE token collection")}
  ${C.dim("--allow-turns        let chat run agent turns: spawns agent CLIs, spends API keys (default: off)")}
  ${C.dim("--max-turns=<n>      safety turn limit for autonomous loop (default: 20)")}
  ${C.dim("--agent=<name>       override branch→agent detection")}
  ${C.dim("--base=<ref>         compare against something other than origin/<default>")}
  ${C.dim("--out=<dir>          write prompts to files instead of stdout")}
  ${C.dim("--version            which version this is")}

  The guides (docs/): https://github.com/uset82/thedelegator/tree/main/docs
`);
  process.exit(0);
}

if (!commands[cmd]) {
  console.error(C.red(`Unknown command "${typed}". Try --help.`));
  process.exit(2);
}
// Not every command opens the mailbox, but whatever it leaves in .delegator/ isn't for git.
process.once("exit", () => {
  if (argv.includes("--dry-run")) return;
  const { root } = findProject({ root: rootFlag(argv) });
  if (root) keepOutOfGit(stateDir({ repoRoot: root }));
});
commands[cmd](argv);
