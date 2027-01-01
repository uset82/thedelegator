/**
 * CLI for the v2 contract: assign, deliver, decide, receipts, consent, connect.
 * bin/delegator.mjs mounts these; each takes argv and a context that knows how
 * to load the manifest. See docs/v2-contract.md.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readArgs } from "./args.mjs";
import { mustBe } from "./caller.mjs";
import {
  assignTask,
  buildAttention,
  cancelAssignment,
  decideDelivery,
  deliverAssignment,
  releaseAssignment,
  requestAssignment,
  requestPreview,
  resolveAssignmentRequest,
} from "./assignments.mjs";
import { grantConsent, pauseConsent, readConsent, resumeConsent, revokeConsent } from "./consent.mjs";
import { CODEX_CONNECTOR, createCodexAppServerConnector } from "./connectors/codex-app-server.mjs";
import { startConnectLoop } from "./dispatch.mjs";
import {
  NEEDS_THE_USER,
  inspectRecoveryState,
  reassignTask,
  reconcileAgentBeforeTakeover,
  saveTaskCheckpoint,
  transferSharedLeadership,
  yieldNote,
} from "./recovery.mjs";
import { reportTask } from "./guidance.mjs";
import { memberHere, signer, thisShell } from "./shell.mjs";
import { against, askerIn, requestShared, requestTask, whyNot } from "./takeover.mjs";
import { HUMAN, agentShell, isYourTerminal, onlyYou } from "./team.mjs";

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

export function createContractCommands({ loadManifest, C = plain, yours = isYourTerminal }) {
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
  const seen = () => ({ ...thisShell(), yours: yours() });
  const sign = (given, flag = "from") => signer(given, ctx(), flag, seen());
  /** Is it certain that this one runs the command itself? */
  const sure = (name, { manifest, root, storageDir }) => mustBe(name, seen(), { manifest, ctx: { repoRoot: root, storageDir } });

  /**
   * A task, or the shared files, for somebody else. In a terminal of your own
   * you can allow what isn't safe by itself. From anywhere else, you are asked.
   *
   * @returns what was done, or null when there is nothing more to print
   */
  const handOver = (flags, what, { act, request }) => {
    const { manifest, root, storageDir } = ctx();
    const p = { repoRoot: root, storageDir, manifestPath: join(root, "agents.manifest.json"), manifest, fromAgent: str(flags.from), toAgent: str(flags.to), reason: str(flags.reason), ...what };
    const approved = Boolean(flags["approve-takeover"]);
    let res;
    if (yours()) {
      const by = str(flags.by) || (approved ? HUMAN : str(flags.to));
      try {
        res = act({ ...p, reason: p.reason ?? undefined, by, sure: true, approved: approved ? {} : null });
      } catch (err) {
        if (err.code !== NEEDS_THE_USER) throw err;
        throw new Error(`${against({ ...err.takeover, why: whyNot(err.takeover, manifest) })} Nothing changed. To do it anyway, run it again with --approve-takeover.`);
      }
    } else {
      const instead = "The user does it on the page, or in a terminal of their own. An IDE leaves --approve-takeover out and says who it is: --by=<your name>.";
      const me = memberHere({ manifest, ctx: { repoRoot: root, storageDir } });
      const by = askerIn(str(flags.by) || me || str(flags.to), manifest, { approved, instead });
      res = request({ ...p, by, sure: sure(by, { manifest, root, storageDir }) });
    }
    if (res.asked) process.exitCode = 3;
    if (flags.json) {
      const { manifest: _omitted, ...clean } = res;
      console.log(JSON.stringify(clean, null, 2));
    } else if (res.asked) console.log(`${C.yellow(`Asked the user (${res.asked}).`)} ${res.why.join(" ")}\n${res.note}`);
    return flags.json || res.asked ? null : res;
  };

  return {
    assign: guard((argv) => {
      const { manifest, root, storageDir } = ctx();
      const { flags } = readArgs(argv);
      const files = typeof flags.files === "string" ? flags.files.split(",").map((s) => s.trim()).filter(Boolean) : [];
      const res = assignTask({
        repoRoot: root,
        storageDir,
        manifest,
        sender: sign(flags.from),
        receiver: str(flags.to),
        taskId: str(flags.task),
        content: textFrom(flags),
        revision: flags.revision,
        threadId: str(flags.thread),
        reviewer: str(flags.reviewer),
        ...(str(flags.track) ? { track: str(flags.track) } : {}),
        ...(files.length ? { files } : {}),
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
        agent: sign(flags.agent ?? flags.from, "agent"),
        assignmentId: str(flags.assignment),
        taskId: str(flags.task),
        sha: str(flags.sha),
        branch: str(flags.branch),
        tests: { command: str(flags["test-cmd"]), result: str(flags["test-result"]) || "not_run", untested: str(flags.untested) },
        checked: str(flags.checked),
        content: textFrom(flags),
        replace: Boolean(flags.replace),
        replaceReason: str(flags["replace-reason"] ?? flags.reason),
      });
      console.log(`delivered ${C.bold(res.taskId)} @ ${short(res.sha)} to ${res.receiver} — delivery ${res.deliveryId}`);
    }),

    "request-assignment": guard((argv) => {
      const { manifest, root, storageDir } = ctx();
      const { flags } = readArgs(argv);
      const splitComma = (v) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
      const res = requestAssignment({
        repoRoot: root,
        storageDir,
        manifest,
        agent: sign(flags.agent ?? flags.from, "agent"),
        proposedTaskId: str(flags.task ?? flags["proposed-task"]),
        planPhase: str(flags.phase),
        title: str(flags.title),
        sha: str(flags.sha),
        tests: flags["test-cmd"] || flags["test-result"] ? { command: str(flags["test-cmd"]), result: str(flags["test-result"]) || "not_run", untested: str(flags.untested) } : {},
        caveats: str(flags.caveats ?? flags.untested),
        questionIds: splitComma(flags.questions),
        content: textFrom(flags),
      });
      if (flags.json) return void console.log(JSON.stringify(res, null, 2));
      console.log(`requested assignment ${C.bold(res.proposedTaskId)} (${res.requestId})${res.duplicate ? C.dim(" [existing open request]") : ""}`);
    }),

    "resolve-request": guard((argv) => {
      const { manifest, root, storageDir } = ctx();
      const { flags } = readArgs(argv);
      const splitComma = (v) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
      const res = resolveAssignmentRequest({
        repoRoot: root,
        storageDir,
        manifest,
        sender: sign(flags.from),
        requestIds: splitComma(flags.requests ?? flags.request),
        action: str(flags.action) || "assign",
        taskId: str(flags.task),
        receiver: str(flags.to),
        assignmentId: str(flags.assignment),
        reviewer: str(flags.reviewer),
        reason: str(flags.reason),
        content: textFrom(flags),
      });
      if (flags.json) return void console.log(JSON.stringify(res, null, 2));
      console.log(`resolved ${res.requestIds.length} request(s) via ${C.bold(res.action)}${res.assignment ? ` -> ${res.assignment.taskId} (${res.assignment.assignmentId})` : ""}`);
    }),

    preview: guard((argv) => {
      const { manifest, root, storageDir } = ctx();
      const { flags } = readArgs(argv);
      const splitComma = (v) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
      const res = requestPreview({
        repoRoot: root,
        storageDir,
        manifest,
        agent: sign(flags.agent ?? flags.from, "agent"),
        taskId: str(flags.task),
        sha: str(flags.sha),
        files: splitComma(flags.files),
        summary: textFrom(flags) || str(flags.summary) || "",
        tests: flags["test-cmd"] || flags["test-result"] ? { command: str(flags["test-cmd"]), result: str(flags["test-result"]) || "not_run", untested: str(flags.untested) } : {},
      });
      if (flags.json) return void console.log(JSON.stringify(res, null, 2));
      console.log(`posted WIP preview ${C.bold(res.taskId)} (${res.previewId}) — non-approving preview`);
    }),

    decide: guard((argv) => {
      const { manifest, root, storageDir } = ctx();
      const { flags } = readArgs(argv);
      const verdict = str(flags.verdict);
      if (!verdict) {
        if (flags.accept || flags.changes) {
          throw new Error("Use --verdict=accepted or --verdict=changes_requested (not --accept/--changes).");
        }
        throw new Error("Missing --verdict=accepted or --verdict=changes_requested.");
      }
      const assignmentId = str(flags.assignment);
      const agent = str(flags.agent);
      if (!assignmentId && !agent) {
        throw new Error("Name whose delivery you are deciding with --agent=<assignee> or pass --assignment=<id>.");
      }
      const res = decideDelivery({
        repoRoot: root,
        storageDir,
        manifest,
        sender: sign(flags.from),
        assignmentId,
        taskId: str(flags.task),
        agent,
        deliveryId: str(flags.delivery),
        sha: str(flags.sha),
        verdict,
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
        const agent = sign(flags.agent, "agent");
        const res = reportTask({
          repoRoot: root,
          storageDir,
          manifest,
          agent,
          sure: sure(agent, { manifest, root, storageDir }),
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
        onlyYou("cancel a task"); // else an IDE could cancel somebody's task and take it. It has `withdraw`.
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
        const wakeMode = str(flags.mode);
        const g = grantConsent({
          ...opts,
          ...(wakeMode ? { mode: wakeMode, ...(str(flags.connector) ? { connector: str(flags.connector) } : {}) } : { connector: str(flags.connector) || CODEX_CONNECTOR }),
          threadId: str(flags.thread),
          by: "owner",
        });
        console.log(`${agent} may now be started in thread ${g.threadId} through ${g.connector} (mode: ${g.wakeMode || "pure-code"}), for assignments made from now on.`);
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
      const named = str(flags.agent) || str(flags.from);
      const agent = named || agentShell() ? sign(named, "agent") : null;
      const ckpt = saveTaskCheckpoint({
        repoRoot: root,
        storageDir,
        manifest,
        agent,
        sure: sure(agent, { manifest, root, storageDir }),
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
      const note = yieldNote(ckpt, manifest);
      if (note) console.log(note);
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
      const reconciliation = reconcileAgentBeforeTakeover({ inspection });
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
      const { flags } = readArgs(argv);
      const lanes =
        typeof flags.lanes === "string"
          ? flags.lanes
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      const summary = textFrom(flags) || str(flags.summary) || "";
      const res = handOver(flags, { taskId: str(flags.task), lanes, summary }, { act: reassignTask, request: requestTask });
      if (!res) return;
      console.log(
        `reassigned ${C.bold(res.taskId)} (rev ${res.revision}): ${res.fromAgent} → ${C.green(res.toAgent)} [${res.reconciliationMode}]${res.movedLanes.length ? ` · moved lanes: ${res.movedLanes.join(", ")}` : ""}`,
      );
    }),

    "transfer-lead": guard((argv) => {
      const { flags } = readArgs(argv);
      const res = handOver(flags, {}, { act: transferSharedLeadership, request: requestShared });
      if (!res) return;
      console.log(res.transferred ? `shared stewardship: ${res.previousOwner ?? "nobody"} → ${C.green(res.newOwner)} (${res.reason})` : `${res.newOwner} has the shared files already.`);
    }),
  };
}
