/**
 * CLI for the v2 contract: assign, deliver, decide, receipts, consent, connect.
 * bin/delegator.mjs mounts these; each takes argv and a context that knows how
 * to load the manifest. See docs/v2-contract.md.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readArgs } from "./args.mjs";
import {
  assignTask,
  buildAttention,
  cancelAssignment,
  decideDelivery,
  deliverAssignment,
  releaseAssignment,
} from "./assignments.mjs";
import { grantConsent, pauseConsent, readConsent, resumeConsent, revokeConsent } from "./consent.mjs";
import { CODEX_CONNECTOR, createCodexAppServerConnector } from "./connectors/codex-app-server.mjs";
import { startConnectLoop } from "./dispatch.mjs";
import {
  inspectRecoveryState,
  reassignTask,
  reconcileAgentBeforeTakeover,
  saveTaskCheckpoint,
  transferSharedLeadership,
} from "./recovery.mjs";
import { reportTask } from "./guidance.mjs";
import { signer } from "./shell.mjs";
import { HUMAN, onlyYou } from "./team.mjs";

const plain = { dim: (s) => s, bold: (s) => s, red: (s) => s, green: (s) => s, yellow: (s) => s, cyan: (s) => s };

const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

// stdin only when asked for: an agent's shell often leaves stdin open, and an
// implicit read would wait for input that never comes.
function textFrom(flags) {
  if (str(flags.text)) return flags.text;
  if (str(flags.file)) return readFileSync(flags.file, "utf8");
  if (flags.stdin === true) return readFileSync(0, "utf8");
  return "";
}

const clock = (iso) => (iso ? new Date(iso).toLocaleTimeString("en-GB", { hour12: false }) : "—");
const short = (sha) => (sha ? sha.slice(0, 7) : "—");

function checksLine(a) {
  const c = a.checks || {};
  if (!a.delivery) return "";
  const tests = { passed: "tests passed", failed: "tests FAILED", not_run: "tests not run", unknown: "tests unknown" }[c.tests] || "tests unknown";
  const review = { accepted: "review accepted", changes_requested: "changes requested", pending: "review pending" }[c.review] || "review pending";
  return `${tests} · ${review} · ${c.integrated ? "integrated" : "not integrated"}`;
}

/** Human-readable board of assignments: the owner's list first. */
export function renderAttention(view, C = plain) {
  const lines = [];
  // Nobody leads: then what a delegator would decide is already in your own list.
  const lead = view.lead === HUMAN ? null : view.lead || "the lead";
  lines.push(C.bold(`Needs you · ${view.needsYou.length}`));
  if (!view.needsYou.length) lines.push(C.dim("  nothing is waiting for you"));
  for (const a of view.needsYou) {
    lines.push(`  ${C.red("!")} ${C.bold(a.taskId)} ${a.agent} — ${a.nextStep}`);
    lines.push(C.dim(`      last signal: ${a.lastSignal?.text} · ${clock(a.lastSignal?.at)}  (${a.assignmentId})`));
  }
  lines.push("");
  if (lead) lines.push(C.bold(`Waiting for ${lead} · ${view.waitingOnLead.length}`));
  for (const a of view.waitingOnLead) {
    lines.push(`  ${C.yellow("…")} ${C.bold(a.taskId)} ${a.agent} @ ${short(a.delivery?.sha)} — ${a.nextStep}`);
  }
  if (lead || view.waitingOnLead.length) lines.push("");
  lines.push(C.bold("Team"));
  for (const t of view.team) {
    if (t.agent === HUMAN) continue;
    const who = `${t.agent}${t.role === "lead" ? " (lead)" : t.role === "co-lead" ? " (co-lead)" : ""}${t.autoStart ? " ⚡" : ""}`.padEnd(22);
    const a = t.assignment;
    if (!a) {
      lines.push(`  ${who} ${C.dim("no tracked assignment")}`);
      continue;
    }
    lines.push(`  ${who} ${C.bold(a.taskId)} ${a.state.padEnd(18)} ${checksLine(a)}`);
    lines.push(C.dim(`  ${"".padEnd(22)} last signal: ${a.lastSignal?.text} · ${clock(a.lastSignal?.at)} · usage: ${a.usage?.label}${a.usage?.detail ? ` (${a.usage.detail})` : ""}`));
  }
  lines.push("");
  lines.push(C.dim("⚡ = may be started from here (delegator consent). Tests, review and integration are reported separately."));
  return lines.join("\n");
}

export function createContractCommands({ loadManifest, C = plain }) {
  const ctx = () => {
    const { manifest, root } = loadManifest();
    return { manifest, root, storageDir: join(root, ".delegator", "messages") };
  };
  const fail = (msg, code = 2) => {
    console.error(C.red(msg));
    process.exit(code);
  };
  const guard = (fn) => async (argv) => {
    try {
      await fn(argv);
    } catch (err) {
      fail(err.message);
    }
  };

  return {
    assign: guard((argv) => {
      const { manifest, root, storageDir } = ctx();
      const { flags } = readArgs(argv);
      const res = assignTask({
        repoRoot: root,
        storageDir,
        manifest,
        sender: signer(flags.from, { manifest, root, storageDir }),
        receiver: str(flags.to),
        taskId: str(flags.task),
        content: textFrom(flags),
        revision: flags.revision,
        threadId: str(flags.thread),
        reviewer: str(flags.reviewer),
      });
      console.log(`assigned ${C.bold(res.taskId)} (rev ${res.revision}) to ${res.receiver} — assignment ${res.assignmentId}`);
    }),

    deliver: guard((argv) => {
      const { manifest, root, storageDir } = ctx();
      const { flags } = readArgs(argv);
      const res = deliverAssignment({
        repoRoot: root,
        storageDir,
        manifest,
        agent: signer(flags.agent ?? flags.from, { manifest, root, storageDir }, "agent"),
        assignmentId: str(flags.assignment),
        taskId: str(flags.task),
        sha: str(flags.sha),
        branch: str(flags.branch),
        tests: { command: str(flags["test-cmd"]), result: str(flags["test-result"]) || "not_run", untested: str(flags.untested) },
        checked: str(flags.checked),
        content: textFrom(flags),
      });
      console.log(`delivered ${C.bold(res.taskId)} @ ${short(res.sha)} to ${res.receiver} — delivery ${res.deliveryId}`);
    }),

    decide: guard((argv) => {
      const { manifest, root, storageDir } = ctx();
      const { flags } = readArgs(argv);
      const res = decideDelivery({
        repoRoot: root,
        storageDir,
        manifest,
        sender: signer(flags.from, { manifest, root, storageDir }),
        assignmentId: str(flags.assignment),
        taskId: str(flags.task),
        agent: str(flags.agent),
        deliveryId: str(flags.delivery),
        verdict: str(flags.verdict),
        checked: str(flags.checked),
        content: textFrom(flags),
      });
      console.log(`${res.verdict === "accepted" ? C.green("accepted") : C.yellow("changes requested")} ${res.deliveryId} @ ${short(res.sha)} — not integrated until git says so`);
    }),

    receipts: guard((argv) => {
      const { manifest, root, storageDir } = ctx();
      const { flags, words: positional } = readArgs(argv, argv[0] === "ack" ? 1 : 2);
      const sub = positional[0];
      if (sub === "ack") {
        const res = reportTask({
          repoRoot: root,
          storageDir,
          manifest,
          agent: signer(flags.agent, { manifest, root, storageDir }, "agent"),
          assignmentId: str(flags.assignment),
          taskId: str(flags.task),
          state: str(flags.state),
          note: str(flags.note),
          inspectedSha: str(flags["inspected-sha"]),
          key: str(flags.key),
          source: "cli",
        });
        console.log(res.recorded ? `recorded ${res.event.kind} for ${res.event.assignmentId}` : C.dim("already recorded"));
        if (res.help) console.log(res.help);
        return;
      }
      if (sub === "release") {
        onlyYou("allow another start");
        const res = releaseAssignment({ repoRoot: root, storageDir, manifest, assignmentId: positional[1] || str(flags.assignment) });
        console.log(res.recorded ? `released ${res.event.assignmentId}: one more start is allowed` : C.dim("already released"));
        return;
      }
      if (sub === "cancel") {
        const res = cancelAssignment({ repoRoot: root, storageDir, assignmentId: positional[1] || str(flags.assignment) });
        console.log(res.recorded ? `cancelled ${res.event.assignmentId}` : C.dim("already cancelled"));
        return;
      }
      if (sub) fail(`Unknown: receipts ${sub}. Use: receipts | receipts ack | receipts release <id> | receipts cancel <id>`);
      const view = buildAttention({ repoRoot: root, storageDir, manifest });
      const who = str(flags.agent)?.toLowerCase();
      if (flags.json) {
        console.log(JSON.stringify(view, null, 2));
        return;
      }
      if (who) {
        const mine = (l) => l.filter((a) => a.agent === who);
        console.log(renderAttention({ ...view, needsYou: mine(view.needsYou), waitingOnLead: mine(view.waitingOnLead), team: view.team.filter((t) => t.agent === who) }, C));
        return;
      }
      console.log(renderAttention(view, C));
    }),

    consent: guard((argv) => {
      const { root, storageDir } = ctx();
      const { flags, words: positional } = readArgs(argv, 2);
      const [sub = "list", agent] = positional;
      const opts = { repoRoot: root, storageDir, agent };
      if (sub === "list") {
        const c = readConsent({ repoRoot: root, storageDir });
        const names = Object.keys(c.agents);
        if (!names.length) {
          console.log(C.dim("No agent may be started from here. Grant one with: delegator consent grant <agent> --thread=<conversation id>"));
          return;
        }
        for (const n of names) {
          const g = c.agents[n];
          const state = g.revokedAt ? "revoked" : g.pausedAt ? "paused" : g.autoStart ? "on" : "off";
          console.log(`${n.padEnd(14)} ${state.padEnd(8)} ${g.connector}  thread ${g.threadId}  since ${g.grantedAt}`);
        }
        return;
      }
      if (!agent) fail(`consent ${sub}: which agent?`);
      if (sub === "grant" || sub === "resume") onlyYou("let an agent be started from here");
      if (sub === "grant") {
        const g = grantConsent({ ...opts, connector: str(flags.connector) || CODEX_CONNECTOR, threadId: str(flags.thread), by: "owner" });
        console.log(`${agent} may now be started in thread ${g.threadId} through ${g.connector}, for assignments made from now on.`);
        console.log(C.dim("This does not widen its lane, and grants no integration or publishing. Pause: delegator consent pause " + agent));
        return;
      }
      if (sub === "pause") return void (pauseConsent(opts), console.log(`${agent}: auto-start paused; running turns are not interrupted.`));
      if (sub === "resume") return void (resumeConsent(opts), console.log(`${agent}: auto-start resumed.`));
      if (sub === "revoke") return void (revokeConsent(opts), console.log(`${agent}: auto-start revoked.`));
      fail(`Unknown: consent ${sub}. Use: list | grant | pause | resume | revoke`);
    }),

    connect: guard(async (argv) => {
      const { manifest, root, storageDir } = ctx();
      const { flags, words: positional } = readArgs(argv, 2);
      const agent = (positional[0] || str(flags.agent) || "").toLowerCase();
      if (!agent) fail("connect: which agent? e.g. delegator connect codex");
      const connectorName = str(flags.connector) || CODEX_CONNECTOR;
      if (connectorName !== CODEX_CONNECTOR) fail(`No connector named ${connectorName}. Available: ${CODEX_CONNECTOR}.`);
      const grant = readConsent({ repoRoot: root, storageDir }).agents?.[agent];
      if (!grant?.autoStart) {
        fail(`${agent} has no start permission. The owner grants it with:\n  delegator consent grant ${agent} --thread=<conversation id>`);
      }
      const command = str(flags.codex) || undefined;
      const connector = createCodexAppServerConnector({ ...(command ? { command } : {}), cwd: root });
      connector.on("stderr", (line) => {
        if (flags.verbose) process.stderr.write(C.dim(line));
      });
      const loop = startConnectLoop({
        repoRoot: root,
        storageDir,
        manifest,
        agent,
        connector,
        log: (line) => console.log(`${C.dim(new Date().toLocaleTimeString("en-GB", { hour12: false }))} ${line}`),
      });
      console.log(`${C.bold(agent)} connected through ${connectorName} — thread ${grant.threadId}.`);
      console.log(C.dim("New assignments start one turn at a time. Ctrl+C stops; nothing is lost — the inbox still has every assignment."));
      const stop = async () => {
        await loop.stop();
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      await new Promise(() => {}); // until stopped
    }),

    checkpoint: guard((argv) => {
      const { manifest, root, storageDir } = ctx();
      const { flags } = readArgs(argv);
      const splitSemi = (v) =>
        typeof v === "string"
          ? v
              .split(";")
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      const tests =
        flags["test-cmd"] || flags["test-result"] || flags.untested
          ? {
              command: str(flags["test-cmd"]),
              result: str(flags["test-result"]) || "not_run",
              untested: str(flags.untested),
            }
          : null;
      const ckpt = saveTaskCheckpoint({
        repoRoot: root,
        storageDir,
        manifest,
        agent: str(flags.agent) || str(flags.from),
        taskId: str(flags.task),
        sha: str(flags.sha),
        branch: str(flags.branch),
        acceptanceCriteria: splitSemi(flags.criteria),
        summary: textFrom(flags) || str(flags.summary) || "",
        remainingWork: splitSemi(flags.remaining),
        tests,
        decisions: splitSemi(flags.decisions),
        blockers: splitSemi(flags.blockers),
        unavailableReason: str(flags.reason),
        yielded: Boolean(flags.yield),
      });
      if (flags.json) {
        console.log(JSON.stringify(ckpt, null, 2));
        return;
      }
      console.log(
        `saved checkpoint ${C.bold(ckpt.checkpointId)} for ${C.bold(ckpt.taskId)} (${ckpt.agent}${ckpt.commitSha ? ` @ ${short(ckpt.commitSha)}` : ""})${ckpt.yielded ? C.yellow(" [yielded]") : ""}`,
      );
    }),

    recover: guard((argv) => {
      const { manifest, root, storageDir } = ctx();
      const { flags, words: positional } = readArgs(argv, 2);
      const taskId = str(flags.task) || positional.find((p) => p !== "inspect");
      const inspection = inspectRecoveryState({
        repoRoot: root,
        storageDir,
        manifest,
        taskId,
        agent: str(flags.agent),
      });
      const reconciliation = reconcileAgentBeforeTakeover({
        inspection,
        approvedByOwner: Boolean(flags["approve-takeover"]),
      });
      const payload = { ...inspection, reconciliation };
      if (flags.json) {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }
      console.log(`${C.bold(inspection.taskId)} · incumbent: ${C.cyan(inspection.incumbent || "unowned")}`);
      console.log(`  last verified: ${inspection.lastVerifiedBranch || "—"} @ ${short(inspection.lastVerifiedSha)}`);
      console.log(
        `  worktree:      ${inspection.git?.isGit ? `${inspection.git.path} (${inspection.git.dirtyCount} dirty)` : "not a git worktree"}`,
      );
      console.log(
        `  takeover safe: ${reconciliation.ok ? C.green(`YES (${reconciliation.mode})`) : C.red(`NO — ${reconciliation.blockers.join("; ")}`)}`,
      );
      if (inspection.checkpoint?.summary) console.log(`  checkpoint:    ${inspection.checkpoint.summary}`);
      if (inspection.checkpoint?.remainingWork?.length) {
        console.log(`  remaining:     ${inspection.checkpoint.remainingWork.join("; ")}`);
      }
    }),

    reassign: guard((argv) => {
      const { manifest, root, storageDir } = ctx();
      const { flags } = readArgs(argv);
      const manifestPath = join(root, "agents.manifest.json");
      const lanes =
        typeof flags.lanes === "string"
          ? flags.lanes
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      const res = reassignTask({
        repoRoot: root,
        storageDir,
        manifestPath,
        manifest,
        taskId: str(flags.task),
        fromAgent: str(flags.from),
        toAgent: str(flags.to),
        by: str(flags.by) || (flags["approve-takeover"] ? "owner" : str(flags.to) || "owner"),
        lanes,
        reason: str(flags.reason) || "temporary_unavailable",
        approvedByOwner: Boolean(flags["approve-takeover"]),
        summary: textFrom(flags) || str(flags.summary) || "",
      });
      if (flags.json) {
        const { manifest: _omitted, ...clean } = res;
        console.log(JSON.stringify(clean, null, 2));
        return;
      }
      console.log(
        `reassigned ${C.bold(res.taskId)} (rev ${res.revision}): ${res.fromAgent} → ${C.green(res.toAgent)} [${res.reconciliationMode}]${res.movedLanes.length ? ` · moved lanes: ${res.movedLanes.join(", ")}` : ""}`,
      );
    }),

    "transfer-lead": guard((argv) => {
      const { manifest, root, storageDir } = ctx();
      const { flags } = readArgs(argv);
      const manifestPath = join(root, "agents.manifest.json");
      const res = transferSharedLeadership({
        repoRoot: root,
        storageDir,
        manifestPath,
        manifest,
        fromAgent: str(flags.from),
        toAgent: str(flags.to),
        by: str(flags.by) || (flags["approve-takeover"] ? "owner" : str(flags.to) || "owner"),
        reason: str(flags.reason) || "stewardship_rotation",
        approvedByOwner: Boolean(flags["approve-takeover"]),
      });
      if (flags.json) {
        const { manifest: _omitted, ...clean } = res;
        console.log(JSON.stringify(clean, null, 2));
        return;
      }
      console.log(
        `shared stewardship: ${res.previousOwner} → ${C.green(res.newOwner)} (${res.reason})`,
      );
    }),
  };
}
