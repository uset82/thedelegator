/**
 * One-command Multi-IDE Project Bootstrap & Confined Swarm Orchestrator (RE-08).
 *
 * Turns a project idea (and optional REA engine inspection) into:
 *   1. Validated, 100% disjoint physical assigned folders (and optional .worktrees/<ide>)
 *   2. Confined per-IDE swarm topologies (worker.owns subset of agent.owns)
 *   3. Native git-excluded per-IDE swarm subagents & hooks (when swarms-dialect is present)
 *   4. Full SETTINGUP.md 5-document Project Blueprint (.delegator/blueprint/ or --track-blueprint)
 *   5. Governed team proposal (proposeTeamChange for delegator agent; changeTeam only for the user)
 *   6. Markable Main Task Plan, Personal IDE Plans, and synced Handoff Prompts
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MessageBus } from "./bus.mjs";
import { ChatError } from "./chat.mjs";
import { applyPlan, planHooks } from "./hooks/install.mjs";
import { assertDisjoint, globsOverlap } from "./lanes.mjs";
import { writePlan } from "./plans.mjs";
import { syncPromptFiles } from "./prompts.mjs";
import { invokeReaTool, reaEngineStatus } from "./rea-engine.mjs";
import { ensureGitExcluded, keepOutOfGit, readJson, stateDir, writeJson } from "./store.mjs";
import { buildSwarmTopology, scaffoldAssignedFolders, validateFolderAssignments } from "./swarms.mjs";
import {
  HUMAN,
  TEAM_FILE,
  activeLead,
  agentShell,
  changeTeam,
  cleanFiles,
  displayName,
  findMember,
  loadTeam,
  memberNames,
  proposeTeamChange,
  rememberTeam,
} from "./team.mjs";

const clean = (v) => String(v ?? "").trim();

async function loadBlueprintModule() {
  try {
    return await import("./blueprint.mjs");
  } catch (err) {
    if (err?.code === "ERR_MODULE_NOT_FOUND") return null;
    throw err;
  }
}

async function loadSwarmsDialectModule() {
  try {
    return await import("./hooks/swarms-dialect.mjs");
  } catch (err) {
    if (err?.code === "ERR_MODULE_NOT_FOUND") return null;
    throw err;
  }
}

function normalizeMembersSpec(rawMembers = {}) {
  const entries = [];
  if (Array.isArray(rawMembers)) {
    for (const item of rawMembers) {
      if (!item || typeof item !== "object") continue;
      const name = clean(item.name ?? item.agent).toLowerCase();
      if (!name) continue;
      entries.push([name, item]);
    }
  } else if (rawMembers && typeof rawMembers === "object") {
    for (const [rawName, cfg] of Object.entries(rawMembers)) {
      const name = clean(rawName).toLowerCase();
      if (!name || !cfg || typeof cfg !== "object") continue;
      entries.push([name, cfg]);
    }
  }
  return entries;
}

function defaultHandoffPrompt({ agentName, cfg, folders, lanes, lead, reviewer, projectName }) {
  const folderList = folders.length ? folders.join(", ") : "(read-only / reviewer)";
  const laneList = lanes.length ? lanes.join(", ") : "(none)";
  const phases = Array.isArray(cfg.phases) && cfg.phases.length ? cfg.phases : [`Implement assigned scope in ${folderList}`];
  return [
    "READ AND ANSWER YOUR MESSAGES FIRST: when you start, before you finish, and whenever one arrives.",
    `Project: ${projectName} | Identity: ${agentName} | Main Delegator: ${lead || "the user"}${reviewer ? ` | Reviewer: ${reviewer}` : ""}`,
    `Assigned Folders (exclusive): ${folderList}`,
    `Owned File Globs: ${laneList}`,
    `First step: run delegator_next({ agent: "${agentName}" }) and review MASTER_TASK_PLAN.md + your personal plan.`,
    "Phases:",
    ...phases.map((p, idx) => `  p${idx + 1}. ${p}`),
    ` checks & delivery: use delegator_rea for inspection evidence, run project tests, stage ONLY your lane (delegator stage --lane --agent=${agentName}), verify check --staged, mark each completed phase with delegator_phase, and deliver the exact tested commit SHA.`,
  ].join("\n");
}

function writeFallbackBlueprint(ctx, spec) {
  const dir = join(stateDir(ctx), "blueprint");
  const ideDir = join(dir, "ide-plans");
  mkdirSync(ideDir, { recursive: true });
  const projectName = clean(spec.projectName) || "Untitled Project";
  const idea = clean(spec.idea) || "Multi-IDE software project managed by TheDelegator.";
  const sections = [
    ["1. Project Name", projectName],
    ["2. Core Idea & Purpose", idea],
    ["3. Main Problem It Solves", clean(spec.problem) || `Coordinates modular delivery for ${projectName} without cross-IDE file conflicts.`],
    ["4. Target Users", clean(spec.targetUsers) || "End users and developers working with the application."],
    ["5. Expected User Experience", clean(spec.userExperience ?? spec.ux) || "Fast, predictable workflow with clear feedback."],
    ["6. Core Features", Array.isArray(spec.coreFeatures) ? spec.coreFeatures.map((x) => `- ${x}`).join("\n") : clean(spec.coreFeatures) || `- Core implementation of ${projectName}`],
    ["7. Advanced or Optional Features", Array.isArray(spec.advancedFeatures) ? spec.advancedFeatures.map((x) => `- ${x}`).join("\n") : clean(spec.advancedFeatures) || "- Optional iterative enhancements"],
    ["8. Technical Requirements", clean(spec.technicalRequirements ?? spec.techRequirements) || "Automated tests, modular folder boundaries, and reproducible builds."],
    ["9. Suggested Technology Stack", clean(spec.stack) || "Modular modern stack matching repository conventions."],
    ["10. System Architecture Overview", clean(spec.architecture) || "Disjoint folder-per-IDE architecture with confined subagent swarms."],
    ["11. UI / UX Direction", clean(spec.uiUx ?? spec.uiDirection) || "Clean, accessible interface with high contrast."],
    ["12. Development Priorities", clean(spec.priorities) || "1) Core contracts, 2) Parallel folder implementation, 3) Independent verification."],
    ["13. Potential Risks, Limitations, or Challenges", clean(spec.risks) || "Cross-module interface drift mitigated via TheDelegator contracts and independent reviews."],
    ["14. Suggested Implementation Strategy", clean(spec.implementationStrategy ?? spec.strategy) || "Wave-based parallel execution across disjoint assigned folders."],
    ["15. Final Project Objective", clean(spec.objective) || `Deliver a verified, tested ${projectName} release.`],
  ];
  if (spec.reaFindings) {
    const reaText = typeof spec.reaFindings === "string" ? spec.reaFindings : JSON.stringify(spec.reaFindings, null, 2);
    sections.push(["16. REA Inspection Findings", reaText]);
  }
  const mainideaMd = `# ${projectName} — Main Idea\n\n${sections.map(([h, b]) => `## ${h}\n\n${b}`).join("\n\n")}\n`;
  const agentsRows = (spec.agents ?? [])
    .map((a) => `| \`${a.name}\` | ${a.ide || "mcp"} | ${a.model || "any"} | ${(a.folders || []).join(", ") || "—"} | ${(a.workers || []).map((w) => w.name || w).join(", ") || "—"} | ${a.reviewer || "delegator"} |`)
    .join("\n");
  const agentsMd = `# Agents & Assigned Folders (${projectName})\n\nMain Delegator: \`${spec.lead || "user-chosen"}\`\n\n| Agent | IDE | Model | Assigned Folders | Confined Swarm | Reviewer |\n| --- | --- | --- | --- | --- | --- |\n${agentsRows}\n`;
  const skillsMd = `# AgentSkills (${projectName})\n\n- \`delegator_next\`: Read obligations, incoming questions, and your next open Continue phase.\n- \`delegator_rea\`: Search and invoke built-in REA tools with automatic \`checked\` evidence.\n- \`delegator_stage_lane\` / \`delegator_check_lane\`: Keep commits strictly inside your assigned folder.\n- \`delegator_phase\` / \`delegator_deliver\`: Tick completed phases and deliver tested commit SHAs.\n`;
  const rulesMd = `# Governance Rules (${projectName})\n\n1. Never edit outside your assigned folder.\n2. Run \`delegator_next\` at the start and end of every turn and when told "Continue".\n3. Never mark untested phases done; deliver exact tested commit SHAs.\n4. Only an independent reviewer (\`author !== reviewer\`) closes a delivery.\n5. Only the user changes leadership, approves team proposals, or authorizes pushes.\n`;
  const mainPhasesMd = (spec.mainPhases ?? []).map((p, i) => `- [ ] **p${i + 1}**: ${p}`).join("\n");
  const masterMd = `# MASTER TASK PLAN — ${projectName}\n\n## Main Phases\n\n${mainPhasesMd || "- [ ] **p1**: Project bootstrap & verification"}\n`;

  const filesMap = {
    "mainidea.md": mainideaMd,
    "agents.md": agentsMd,
    "skills.md": skillsMd,
    "rules.md": rulesMd,
    "MASTER_TASK_PLAN.md": masterMd,
  };
  for (const [name, content] of Object.entries(filesMap)) {
    writeFileSync(join(dir, name), content, "utf8");
    if (spec.trackBlueprint && ctx.repoRoot) {
      writeFileSync(join(ctx.repoRoot, name), content, "utf8");
    }
  }
  for (const a of spec.agents ?? []) {
    const idePhases = (a.phases ?? []).map((p, i) => `- [ ] **p${i + 1}**: ${p}`).join("\n");
    writeFileSync(
      join(ideDir, `${a.name}.md`),
      `# ${a.name} Plan — ${projectName}\n\nAssigned Folders: ${(a.folders || []).join(", ") || "none"}\n\n${idePhases}\n`,
      "utf8",
    );
  }
  const updatedAt = new Date().toISOString();
  const record = {
    version: 1,
    projectName,
    idea,
    trackBlueprint: Boolean(spec.trackBlueprint),
    updatedAt,
    lead: spec.lead || null,
    agents: spec.agents ?? [],
  };
  writeJson(join(dir, "blueprint.json"), record);
  keepOutOfGit(stateDir(ctx));
  if (ctx.repoRoot) ensureGitExcluded(ctx.repoRoot);
  return {
    exists: true,
    projectName,
    trackBlueprint: Boolean(spec.trackBlueprint),
    updatedAt,
    files: Object.entries(filesMap).map(([name, content]) => ({
      name,
      path: spec.trackBlueprint ? name : `.delegator/blueprint/${name}`,
      tracked: Boolean(spec.trackBlueprint),
      content,
    })),
  };
}

/** List all persisted per-IDE swarm records under `<stateDir>/swarms/`. */
export function listSwarms(ctx = {}) {
  const dir = join(stateDir(ctx), "swarms");
  if (!existsSync(dir)) return {};
  const out = {};
  let entries = [];
  try {
    entries = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return {};
  }
  for (const file of entries) {
    const data = readJson(join(dir, file));
    if (data?.agentName) out[data.agentName] = data;
  }
  return out;
}

function validateExtraOwns({ agentName, extraOwns, sharedPaths = [] }) {
  if (!Array.isArray(extraOwns) || !extraOwns.length) return [];
  const normalized = cleanFiles(extraOwns);
  for (const glob of normalized) {
    const segments = glob.split("/").filter(Boolean);
    for (const seg of segments) {
      const low = seg.toLowerCase();
      if (low === ".git" || low === ".delegator") {
        throw new ChatError(`Invalid owns glob "${glob}" for "${agentName}": "${seg}" is reserved and cannot be assigned.`);
      }
    }
    for (const sharedPath of sharedPaths) {
      if (typeof sharedPath === "string" && sharedPath.trim() && globsOverlap(glob, sharedPath.trim())) {
        throw new ChatError(`Invalid owns glob "${glob}" for "${agentName}": collides with shared path "${sharedPath}".`);
      }
    }
  }
  return normalized;
}

/** Combined Blueprint + Swarms + REA Engine snapshot for `/api/blueprint` and UI. */
export async function readProjectBlueprintView(ctx = {}, { where = {} } = {}) {
  const manifest = ctx.manifest ?? loadTeam(ctx) ?? {};
  const bpMod = await loadBlueprintModule();
  let blueprint = { exists: false, projectName: manifest.project ?? null, trackBlueprint: false, updatedAt: null, files: [] };
  if (bpMod?.blueprintView) {
    blueprint = bpMod.blueprintView(ctx, manifest);
  } else {
    const raw = readJson(join(stateDir(ctx), "blueprint", "blueprint.json"));
    if (raw) {
      const dir = join(stateDir(ctx), "blueprint");
      const names = ["mainidea.md", "agents.md", "skills.md", "rules.md", "MASTER_TASK_PLAN.md"];
      const files = names
        .filter((n) => existsSync(join(dir, n)))
        .map((name) => ({
          name,
          path: raw.trackBlueprint ? name : `.delegator/blueprint/${name}`,
          tracked: Boolean(raw.trackBlueprint),
          content: readFileSync(join(dir, name), "utf8"),
        }));
      blueprint = {
        exists: true,
        projectName: raw.projectName ?? manifest.project ?? null,
        trackBlueprint: Boolean(raw.trackBlueprint),
        updatedAt: raw.updatedAt ?? null,
        files,
      };
    }
  }
  const swarms = listSwarms(ctx, manifest);
  const reaEngine = await reaEngineStatus(ctx, { where });
  return { blueprint, swarms, reaEngine };
}

/**
 * Inspect, configure/sync, or remove confined swarm subagents for one IDE (or list all).
 */
export async function manageAgentSwarm(
  ctx = {},
  {
    sender,
    agent = null,
    action = "inspect",
    folders = null,
    workers = [],
    stack = null,
    reaEnabled = true,
    dryRun = false,
    where = {},
  } = {},
) {
  const repoRoot = resolve(ctx.repoRoot || process.cwd());
  const storageDir = ctx.storageDir || join(repoRoot, ".delegator", "messages");
  const manifest = ctx.manifest ?? loadTeam({ repoRoot, storageDir }) ?? {};
  const act = clean(action).toLowerCase() || "inspect";

  const rawSender = clean(sender);
  const whoCalls = rawSender.toLowerCase() === HUMAN ? HUMAN : findMember(rawSender, manifest);
  if (!whoCalls) throw new ChatError(`Nobody here is called "${sender}".`);

  if (act === "inspect" || act === "list") {
    const all = listSwarms({ repoRoot, storageDir }, manifest);
    if (!agent) return { ok: true, action: act, swarms: all };
    const target = findMember(agent, manifest);
    if (!target) throw new ChatError(`Nobody here is called "${agent}".`);
    return { ok: true, action: act, agent: target, swarm: all[target] ?? null };
  }

  const target = findMember(agent ?? whoCalls, manifest);
  if (!target) throw new ChatError(`Nobody here is called "${agent ?? whoCalls}".`);
  const lead = activeLead(manifest, { repoRoot, storageDir }).name;
  if (whoCalls !== HUMAN && whoCalls !== lead && whoCalls !== target) {
    throw new ChatError(
      `Only ${displayName(target, manifest)}, ${lead ? displayName(lead, manifest) : "the delegator"}, or the user can configure ${displayName(target, manifest)}'s swarm.`,
    );
  }

  const dialectMod = await loadSwarmsDialectModule();

  if (act === "remove") {
    const file = join(stateDir({ repoRoot, storageDir }), "swarms", `${target}.json`);
    if (!dryRun && existsSync(file)) rmSync(file, { force: true });
    let removedFiles = null;
    if (!dryRun && dialectMod?.installSwarmFiles) {
      removedFiles = await dialectMod.installSwarmFiles({
        repoRoot,
        storageDir,
        manifest,
        swarmsByAgent: { [target]: null },
        remove: true,
      });
    }
    return { ok: true, action: "remove", dryRun: Boolean(dryRun), agent: target, removedFiles };
  }

  if (act === "configure" || act === "sync") {
    const reaStatus = await reaEngineStatus({ repoRoot, storageDir }, { where });
    const built = buildSwarmTopology({
      repoRoot,
      storageDir,
      agentName: target,
      ...(Array.isArray(folders) && folders.length ? { assignedFolders: folders } : {}),
      manifest,
      stack,
      reaEnabled: Boolean(reaEnabled && reaStatus.available),
      customWorkers: workers,
      persist: !dryRun,
    });
    let dialectFiles = null;
    if (!dryRun && dialectMod?.installSwarmFiles) {
      dialectFiles = await dialectMod.installSwarmFiles({
        repoRoot,
        storageDir,
        manifest,
        swarmsByAgent: { [target]: built.topology },
        remove: false,
      });
    }
    return {
      ok: true,
      action: act,
      dryRun: Boolean(dryRun),
      agent: target,
      topology: built.topology,
      dialectFiles,
      summary: built.summary,
    };
  }

  throw new ChatError(`Unknown swarm action "${action}". Use inspect, configure, sync, or remove.`);
}

/**
 * Full SETTINGUP.md + REA Engine Project Bootstrap Orchestrator (`delegator_bootstrap` / `delegator bootstrap`).
 */
export async function bootstrapProject(ctx = {}, spec = {}) {
  const repoRoot = resolve(ctx.repoRoot || process.cwd());
  const storageDir = ctx.storageDir || join(repoRoot, ".delegator", "messages");
  const dryRun = Boolean(spec.dryRun);
  const trackBlueprint = Boolean(spec.trackBlueprint);
  const useWorktrees = Boolean(spec.useWorktrees);
  const createReadme = spec.createReadme !== false;
  const where = spec.where ?? {};
  const env = where.env ?? process.env;

  const projectName = clean(spec.projectName);
  const idea = clean(spec.idea);
  if (!projectName) throw new ChatError("bootstrap needs a projectName.");
  if (!idea) throw new ChatError("bootstrap needs an idea description.");

  const bus = ctx.bus ?? new MessageBus({ storageDir, persist: !dryRun });
  let manifest = ctx.manifest ?? loadTeam({ repoRoot, storageDir });

  const rawSender = clean(spec.sender || HUMAN);
  const isHumanCaller =
    rawSender.toLowerCase() === HUMAN && (spec.via === "page" || (spec.via === "terminal" && !agentShell(env)));

  // If bootstrapping a brand-new folder without a team manifest yet, only the user can initialize it directly.
  if (!manifest) {
    if (!isHumanCaller) {
      throw new ChatError(
        `No readable ${TEAM_FILE} in ${repoRoot}. Only the user can initialize a brand-new team from their terminal or the page.`,
      );
    }
    const slug = projectName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
    manifest = {
      version: 1,
      project: slug,
      defaultBranch: "main",
      shared: { owner: "", paths: ["package.json", "**/package.json", ".gitignore"] },
      agents: {},
      checks: { verify: clean(spec.verifyCommand) || "npm test", staleAfterHours: 12 },
      leadership: { lead: "" },
    };
  }
  const initializedBrandNewManifest = !existsSync(join(repoRoot, ".delegator", TEAM_FILE)) && !existsSync(join(repoRoot, TEAM_FILE));

  const caller = isHumanCaller ? HUMAN : findMember(rawSender, manifest);
  if (!caller) throw new ChatError(`Nobody here is called "${rawSender}".`);

  const currentLead = activeLead(manifest, { repoRoot, storageDir }).name;
  if (caller !== HUMAN) {
    if (!currentLead || caller !== currentLead) {
      throw new ChatError(
        currentLead
          ? `Only ${displayName(currentLead, manifest)} (the user-chosen delegator) or the user can run project bootstrap.`
          : "No delegator has been chosen by the user yet. Only the user can run project bootstrap until a delegator is chosen.",
      );
    }
    if (trackBlueprint && manifest.shared?.owner !== caller) {
      throw new ChatError(
        "trackBlueprint writes root markdown files, which requires the user or the shared-files owner.",
      );
    }
  }

  const memberEntries = normalizeMembersSpec(spec.members);
  if (!memberEntries.length) {
    throw new ChatError("bootstrap needs at least one member in `members`.");
  }

  const foldersByAgent = {};
  for (const [name, cfg] of memberEntries) {
    const folders = Array.isArray(cfg.folders) ? cfg.folders : [];
    if (folders.length) foldersByAgent[name] = folders;
  }

  // Validate against peer lanes not being reassigned in this bootstrap spec so resizing an agent's folder is safe,
  // while still blocking any collision with untouched peers or shared.paths.
  const untouchedAgents = Object.fromEntries(
    Object.entries(manifest.agents ?? {}).filter(([name]) => !Object.hasOwn(foldersByAgent, name)),
  );
  const validationManifest = {
    ...manifest,
    project: manifest.project || projectName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || "project",
    agents: untouchedAgents,
  };

  let validatedFolders = { lanesByAgent: {} };
  if (Object.keys(foldersByAgent).length) {
    validatedFolders = validateFolderAssignments({
      repoRoot,
      assignments: foldersByAgent,
      manifest: validationManifest,
    });
  }

  // Pre-validate ALL extraOwns, full proposedManifest disjointness, and swarm confinement BEFORE any disk write.
  const sharedPaths = Array.isArray(manifest.shared?.paths) ? manifest.shared.paths : [];
  const proposedMembersPatch = {};
  const proposedManifest = structuredClone(manifest);
  proposedManifest.agents ??= {};

  for (const [name, cfg] of memberEntries) {
    const existing = manifest.agents?.[name];
    const folderLanes = validatedFolders.lanesByAgent[name] ?? [];
    const extraOwns = validateExtraOwns({
      agentName: name,
      extraOwns: Array.isArray(cfg.owns) ? cfg.owns : [],
      sharedPaths,
    });
    const desiredOwns = folderLanes.length || extraOwns.length
      ? [...new Set([...(cfg.keepExistingOwns ? existing?.owns ?? [] : []), ...folderLanes, ...extraOwns])]
      : existing?.owns ?? [];

    const patch = {};
    if (!existing || JSON.stringify(desiredOwns) !== JSON.stringify(existing.owns ?? [])) {
      patch.owns = desiredOwns;
    }
    if (cfg.job && cfg.job !== existing?.title) patch.job = String(cfg.job);
    if (cfg.ide && cfg.ide !== existing?.ide) patch.ide = String(cfg.ide);
    if (cfg.model && cfg.model !== existing?.model) patch.model = String(cfg.model);
    if (cfg.label && cfg.label !== existing?.label) patch.label = String(cfg.label);
    if (useWorktrees && foldersByAgent[name]?.length) {
      // Bare worktree name required by resolveWorktree / resolveAgentWorktree (.worktrees/layout.json maps name -> .worktrees/<name>)
      patch.worktree = name;
      patch.branch = `feat/${name}`;
    }
    if (!existing || Object.keys(patch).length > 0) {
      proposedMembersPatch[name] = patch;
    }

    proposedManifest.agents[name] = {
      ...(existing ?? { role: "builder", branch: `feat/${name}` }),
      ...(patch.ide ? { ide: patch.ide } : {}),
      ...(patch.model ? { model: patch.model } : {}),
      ...(patch.job ? { title: patch.job } : {}),
      ...(patch.label ? { label: patch.label } : {}),
      ...(patch.worktree ? { worktree: patch.worktree } : {}),
      ...(patch.branch ? { branch: patch.branch } : {}),
      owns: desiredOwns,
    };
  }

  const disjointProblems = assertDisjoint(proposedManifest, (n) => displayName(n, proposedManifest));
  if (disjointProblems.length) {
    throw new ChatError(`Two IDEs cannot edit the same files: ${disjointProblems.join("; ")}.`);
  }

  // Only the user can set lead/reviewer directly during bootstrap (`isHumanCaller`).
  const teamChangePayload = {
    ...(Object.keys(proposedMembersPatch).length ? { members: proposedMembersPatch } : {}),
    ...(isHumanCaller && spec.lead ? { lead: clean(spec.lead) } : {}),
    ...(isHumanCaller && spec.reviewer ? { reviewer: clean(spec.reviewer) } : {}),
  };

  // Step 1: Query REA Engine status & dry-validate confined swarms BEFORE touching disk
  const reaStatus = await reaEngineStatus({ repoRoot, storageDir }, { where });
  for (const [name, cfg] of memberEntries) {
    const folders = foldersByAgent[name] ?? [];
    const effectiveOwns = proposedManifest.agents[name]?.owns ?? [];
    if (!folders.length && !effectiveOwns.length) continue;
    buildSwarmTopology({
      repoRoot,
      storageDir,
      agentName: name,
      ...(folders.length ? { assignedFolders: folders } : {}),
      manifest: proposedManifest,
      stack: spec.stack ?? null,
      reaEnabled: Boolean(reaStatus.available && spec.reaEnabled !== false),
      customWorkers: Array.isArray(cfg.swarmWorkers) ? cfg.swarmWorkers : [],
      persist: false,
    });
  }

  // Now that every validation passed with zero disk mutations, persist starter manifest if brand-new user bootstrap.
  if (!dryRun && initializedBrandNewManifest && isHumanCaller) {
    const localManifest = join(repoRoot, ".delegator", TEAM_FILE);
    writeJson(localManifest, manifest);
    keepOutOfGit(join(repoRoot, ".delegator"));
    ensureGitExcluded(repoRoot);
    rememberTeam({ repoRoot, storageDir });
    manifest = loadTeam({ repoRoot, storageDir }) ?? manifest;
  }

  // Step 2: Apply team change (if verified user) or submit team proposal (`TD-01` when called by Delegator agent)
  let teamOutcome = { mode: "unchanged", proposalId: null, changed: [] };
  let effectiveManifest = manifest;
  if (!dryRun && Object.keys(teamChangePayload).length > 0) {
    if (isHumanCaller) {
      const applied = changeTeam({
        repoRoot,
        storageDir,
        change: teamChangePayload,
        via: spec.via === "page" ? "page" : "terminal",
        bus,
      });
      effectiveManifest = applied.manifest ?? loadTeam({ repoRoot, storageDir }) ?? proposedManifest;
      teamOutcome = { mode: "applied", proposalId: null, id: applied.id, changed: applied.changed };
    } else {
      try {
        const prop = proposeTeamChange({
          repoRoot,
          storageDir,
          by: caller,
          change: teamChangePayload,
          reason: `Bootstrap "${projectName}": configure disjoint folders and lanes.`,
          bus,
        });
        teamOutcome = { mode: "proposed", proposalId: prop.id, changed: prop.said };
      } catch (err) {
        if (!/changes nothing/i.test(err.message)) throw err;
      }
    }
  } else if (dryRun && Object.keys(teamChangePayload).length > 0) {
    teamOutcome = { mode: isHumanCaller ? "dry-run-apply" : "dry-run-propose", proposalId: null, changed: Object.keys(proposedMembersPatch) };
  }

  // Step 3: Optional REA inspection (runs only after validation + proposal succeeded)
  let reaInspection = null;
  let combinedReaFindings = spec.reaFindings ?? null;
  if (spec.reaInspectTarget?.tool && reaStatus.available && !dryRun) {
    reaInspection = await invokeReaTool(
      { repoRoot, storageDir, manifest: effectiveManifest, bus },
      {
        agent: caller,
        tool: spec.reaInspectTarget.tool,
        args: spec.reaInspectTarget.args ?? {},
        taskId: spec.taskId ?? "BOOTSTRAP",
        where,
      },
    );
    if (reaInspection.ok && reaInspection.summary) {
      combinedReaFindings = combinedReaFindings
        ? `${combinedReaFindings}\nREA (${spec.reaInspectTarget.tool}): ${reaInspection.summary}`
        : `REA (${spec.reaInspectTarget.tool}): ${reaInspection.summary}`;
    }
  }

  // Step 4: Scaffold physical folders (worktrees are provisioned on disk only when user-approved or human-invoked)
  const allowWorktreeProvision = Boolean(useWorktrees && (isHumanCaller || teamOutcome.mode === "unchanged"));
  const scaffold = Object.keys(foldersByAgent).length
    ? scaffoldAssignedFolders({
        repoRoot,
        assignments: foldersByAgent,
        manifest: validationManifest,
        useWorktrees: allowWorktreeProvision,
        createReadme,
        dryRun,
      })
    : {
        ok: true,
        dryRun,
        createdFolders: [],
        existingFolders: [],
        folders: [],
        readmes: [],
        worktrees: [],
        lanesByAgent: {},
        layoutPath: null,
        summary: "No folder assignments requested.",
      };

  // Step 5: Persist confined swarms for every folder-owning member
  const swarmsByAgent = {};
  for (const [name, cfg] of memberEntries) {
    const folders = foldersByAgent[name] ?? [];
    const effectiveOwns = proposedManifest.agents[name]?.owns ?? [];
    if (!folders.length && !effectiveOwns.length) continue;
    const built = buildSwarmTopology({
      repoRoot,
      storageDir,
      agentName: name,
      ...(folders.length ? { assignedFolders: folders } : {}),
      manifest: proposedManifest,
      stack: spec.stack ?? null,
      reaEnabled: Boolean(reaStatus.available && spec.reaEnabled !== false),
      customWorkers: Array.isArray(cfg.swarmWorkers) ? cfg.swarmWorkers : [],
      persist: !dryRun,
    });
    swarmsByAgent[name] = built.topology;
  }

  const effectiveLead = activeLead(effectiveManifest, { repoRoot, storageDir }).name || currentLead;

  // Step 6: Write Main Plan + Personal Plans + Handoff Prompts for active manifest members
  const plansWritten = [];
  let promptFiles = [];
  const mainPhases = Array.isArray(spec.mainPhases) && spec.mainPhases.length
    ? spec.mainPhases
    : memberEntries.map(([name, cfg]) => `${name}: ${clean(cfg.job) || (foldersByAgent[name] || []).join(", ") || "assigned tasks"}`);

  if (!dryRun && effectiveLead) {
    const planCtx = { repoRoot, storageDir, manifest: effectiveManifest };
    writePlan(planCtx, {
      sender: effectiveLead,
      for: "main",
      title: `${projectName} — Master Execution Plan`,
      detail: idea,
      phases: mainPhases,
    });
    plansWritten.push("main");

    const specMap = new Map(memberEntries);
    for (const memberName of memberNames(effectiveManifest)) {
      const cfg = specMap.get(memberName) ?? {};
      const folders = foldersByAgent[memberName] ?? [];
      const lanes = effectiveManifest.agents[memberName]?.owns ?? [];
      const phases =
        Array.isArray(cfg.phases) && cfg.phases.length
          ? cfg.phases
          : [`Complete assigned tasks in ${folders.join(", ") || lanes.join(", ") || "assigned role"}`];
      const prompt =
        clean(cfg.prompt) ||
        defaultHandoffPrompt({
          agentName: memberName,
          cfg,
          folders,
          lanes,
          lead: effectiveLead,
          reviewer: cfg.reviewer ?? null,
          projectName,
        });
      writePlan(planCtx, {
        sender: effectiveLead,
        for: memberName,
        title: clean(cfg.job) || `${displayName(memberName, effectiveManifest)} Execution Plan`,
        detail: folders.length ? `Assigned folders: ${folders.join(", ")}` : "Team collaborator",
        prompt,
        phases,
      });
      plansWritten.push(memberName);
    }
    promptFiles = syncPromptFiles(planCtx, effectiveManifest);
  }

  // Step 7: Write SETTINGUP.md 5-file Project Blueprint (using DeepSeek's lib/blueprint.mjs when available)
  const blueprintSpec = {
    projectName,
    idea,
    problem: spec.problem,
    targetUsers: spec.targetUsers,
    userExperience: spec.userExperience ?? spec.ux,
    coreFeatures: spec.coreFeatures,
    advancedFeatures: spec.advancedFeatures,
    technicalRequirements: spec.technicalRequirements ?? spec.techRequirements,
    stack: spec.stack,
    architecture: spec.architecture,
    uiUx: spec.uiUx ?? spec.uiDirection,
    priorities: spec.priorities,
    risks: spec.risks,
    implementationStrategy: spec.implementationStrategy ?? spec.strategy,
    objective: spec.objective,
    testCommands: spec.testCommands ?? [effectiveManifest.checks?.verify ?? "npm test"],
    reaFindings: combinedReaFindings,
    trackBlueprint,
    lead: effectiveLead,
    mainPhases,
    agents: memberEntries.map(([name, cfg]) => ({
      name,
      ide: cfg.ide ?? proposedManifest.agents[name]?.ide ?? null,
      model: cfg.model ?? proposedManifest.agents[name]?.model ?? null,
      role: name === effectiveLead ? "architect" : (proposedManifest.agents[name]?.role ?? "builder"),
      job: cfg.job ?? proposedManifest.agents[name]?.title ?? "",
      folders: foldersByAgent[name] ?? [],
      owns: proposedManifest.agents[name]?.owns ?? [],
      reviewer: cfg.reviewer ?? null,
      phases: Array.isArray(cfg.phases) && cfg.phases.length ? cfg.phases : [`Execute work in ${(foldersByAgent[name] ?? []).join(", ") || name}`],
      workers: swarmsByAgent[name]?.workers ?? [],
    })),
  };

  let blueprint = null;
  if (!dryRun) {
    const bpMod = await loadBlueprintModule();
    const bpCtx = { repoRoot, storageDir, manifest: effectiveManifest };
    if (bpMod?.writeBlueprint) {
      await bpMod.writeBlueprint(bpCtx, blueprintSpec);
      blueprint = bpMod.blueprintView ? bpMod.blueprintView(bpCtx, effectiveManifest) : { exists: true, projectName, trackBlueprint };
    } else {
      blueprint = writeFallbackBlueprint(bpCtx, blueprintSpec);
    }
  }

  // Step 8: Emit native per-IDE swarm files (when OpenCode's swarms-dialect.mjs is present) + install hooks
  let swarmFiles = null;
  let hooksInstalled = null;
  if (!dryRun) {
    const dialectMod = await loadSwarmsDialectModule();
    if (dialectMod?.installSwarmFiles && Object.keys(swarmsByAgent).length) {
      swarmFiles = await dialectMod.installSwarmFiles({
        repoRoot,
        storageDir,
        manifest: proposedManifest,
        swarmsByAgent,
        remove: false,
      });
    }
    if (spec.installHooks) {
      const plan = planHooks({
        repoRoot,
        storageDir,
        manifest: effectiveManifest,
        where,
      });
      hooksInstalled = applyPlan({ repoRoot, storageDir, plan });
    }
  }

  return {
    ok: true,
    dryRun,
    projectName,
    reaEngine: reaStatus,
    reaInspection,
    folders: scaffold,
    swarms: swarmsByAgent,
    swarmFiles,
    hooksInstalled,
    blueprint,
    teamChange: teamOutcome,
    plansWritten,
    promptFilesCount: promptFiles.length,
  };
}
