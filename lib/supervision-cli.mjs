/**
 * The same as the supervision tools, as commands: for an IDE without the
 * tools, and for you in a terminal. bin/delegator.mjs mounts them.
 */

import { join } from "node:path";
import { readArgs } from "./args.mjs";
import { MessageBus } from "./bus.mjs";
import { isPaused } from "./cases.mjs";
import { renderWatch, switchControl } from "./guidance.mjs";
import { createMcpStdioHandler } from "./mcp-stdio.mjs";
import { findRea, learnLabels, readLabels, renderTools } from "./real-tools.mjs";
import { signer, thisShell } from "./shell.mjs";
import { pulseIdleAgents, superviseOnce } from "./supervisor.mjs";
import { agentShell, displayName, findMember, isLeader, isYourTerminal, memberNames, onlyYou, supervisionOf } from "./team.mjs";
import { wake } from "./wake.mjs";
import { listed } from "./words.mjs";

const plain = { dim: (s) => s, bold: (s) => s, red: (s) => s, green: (s) => s, yellow: (s) => s, cyan: (s) => s };

export const SUPERVISION_USAGE = `delegator next --agent=<name>           an IDE's one next step (from you it is only a look)
  reply <message id> --agent=<name> --text="..." [--checked="..."]
  watch <name>                          what an IDE is doing, and what it owes
  correct <name> --text="..." [--hold] [--files=...]   tell it the right next step
  withdraw <name> --task=<id> [--text="..."]   take a task back from it
  release <name> [--text="..."]         end a hold
  allow <name> <files...> [--minutes=60] [--reason="..."]   open somebody else's files to it
  plan --for=main|<name> --title="..." --phases="a|b|c" [--text="..."] [--prompt="..."]   the delegator writes a plan; a personal plan takes --prompt
  phase <p1> [--plan=main|<name>] [--undo]   mark one phase done (or reopen it)
  plans [--for=<name>]                  the main plan and each personal plan
  pause [name] | resume [name]          the off switch: only you
  wake <name> [--dry-run] [--tier=auto|pure-code|skywake]   wake an idle consented IDE (pure code first, SkyWake fallback)
  supervise [--watch]                   look once, or every 30 seconds
  tools                                 which IDE can check things with REA, and how to add it`;

const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const clock = (iso) => (iso ? new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false }) : "");

/** `delegator next` in words. */
export function renderNext(r, C = plain) {
  const lines = [];
  for (const m of r.news ?? []) lines.push(`${C.cyan("---")} ${clock(m.at)} ${C.bold(m.from)}${m.answers ? " answered you" : " wrote to you"}:`, m.text, ...(m.do ? [`Do this: ${m.do}`] : []), "");
  if (!r.step) return [...lines, r.text, ...(r.team ? ["", ...r.team.map((l) => `  ${l}`)] : [])].join("\n");
  lines.push(C.bold(r.step.text), ...(r.step.before ? [r.step.before] : []), ...(r.step.do ? [`Do this: ${r.step.do}`] : []));
  if (r.message && !r.step.text.includes(r.message.text)) lines.push("", `${C.cyan("---")} ${clock(r.message.at)} ${C.bold(r.message.from)} wrote (${r.message.id}):`, r.message.text);
  if (r.message?.options) lines.push(`Answers to pick from: ${r.message.options.join(" | ")}`);
  for (const c of r.checked ?? []) lines.push("", `Already checked by ${c.by} at ${clock(c.at)}: ${[c.tool, c.source, c.result].filter(Boolean).join(" · ")}`);
  if (r.then) lines.push("", `Then: ${r.then.join("; ")}`);
  for (const plan of r.plans ?? []) {
    lines.push("", `${plan.plan === "main" ? "Main plan" : "Your plan"}: ${plan.title}`);
    for (const p of plan.left) lines.push(`  [ ] ${p.id} ${p.text}`);
  }
  return lines.join("\n");
}

export function createSupervisionCommands({ loadManifest, C = plain, yours = isYourTerminal }) {
  const open = () => {
    const { manifest, root } = loadManifest();
    const storageDir = join(root, ".delegator", "messages");
    const seen = { ...thisShell(), yours: yours() };
    const handler = createMcpStdioHandler({ repoRoot: root, manifest, storageDir, caller: agentShell() ? "agent" : "terminal", seen });
    return { manifest, root, storageDir, call: handler.callTool, peek: handler.peek, sign: (flags) => signer(flags.from, { manifest, root, storageDir }, "from", seen) };
  };
  const control = ({ root, storageDir, manifest }, change) =>
    switchControl({ repoRoot: root, storageDir, manifest, bus: new MessageBus({ storageDir, persist: true }) }, { ...change, sure: isYourTerminal(), at: "in a terminal" });
  /** `own` words come first: a name or a message id. A decision that names its case has none. */
  const guard = (fn, own = 1) => async (argv) => {
    try {
      await fn(readArgs(argv, argv.some((a) => a.startsWith("--case=")) ? 0 : own));
    } catch (err) {
      console.error(C.red(err.message));
      process.exitCode = 2;
    }
  };
  const print = (flags, value, text) => console.log(flags.json ? JSON.stringify(value, null, 2) : text);
  const after = (r) => (r.next ? `\n${C.dim("Next:")} ${r.next}` : "");
  const who = (name, manifest, usage) => {
    const found = findMember(name, manifest);
    if (!found) throw new Error(`${name ? `Nobody here is called "${name}".` : "Say who."} The team is: ${memberNames(manifest).join(", ") || "empty"}.\n${usage}`);
    return found;
  };

  return {
    next: guard(async ({ flags, words }) => {
      const { call, peek, manifest, sign } = open();
      const agent = who(str(flags.agent) ?? words[0] ?? (agentShell() ? sign(flags) : undefined), manifest, "delegator next --agent=<name>");
      // When you look, the IDE still has to read it itself.
      const look = yours();
      const r = look ? peek(agent) : await call("delegator_next", { agent });
      print(flags, r, `${renderNext(r, C)}${look ? `\n\n${C.dim(`You only looked: this is still new for ${displayName(agent, manifest)}.`)}` : ""}`);
    }),

    reply: guard(async ({ flags, words }) => {
      const { call, sign } = open();
      const r = await call("delegator_reply", { agent: str(flags.agent) ?? sign(flags), messageId: words[0] ?? str(flags.to), text: str(flags.text) ?? words.slice(1).join(" "), checked: str(flags.checked), files: str(flags.files)?.split(",") });
      print(flags, r, `answered ${r.answered}${after(r)}`);
    }),

    watch: guard(async ({ flags, words }) => {
      const { call, manifest, root, sign } = open();
      const r = await call("delegator_watch", { sender: sign(flags), agent: who(words[0] ?? str(flags.agent), manifest, "delegator watch <name>") });
      print(flags, r, renderWatch(r, { repoRoot: root }));
    }),

    correct: guard(async ({ flags, words }) => {
      const { call, manifest, sign } = open();
      const r = await call("delegator_correct", { sender: sign(flags), agent: who(words[0] ?? str(flags.agent), manifest, 'delegator correct <name> --text="..."'), text: str(flags.text) ?? words.slice(1).join(" "), hold: Boolean(flags.hold), files: str(flags.files)?.split(","), taskId: str(flags.task) });
      print(flags, r, `${displayName(r.agent, manifest)} was told${r.held ? ", and can't edit files until you release it" : ""}.${r.note ? `\n${r.note}` : ""}${after(r)}`);
    }),

    withdraw: guard(async ({ flags, words }) => {
      const { call, sign } = open();
      const r = await call("delegator_withdraw", { sender: sign(flags), agent: words[0] ?? str(flags.agent), taskId: str(flags.task), text: str(flags.text) ?? words.slice(1).join(" ") });
      print(flags, r, `${r.name} no longer has ${r.taskId}.${after(r)}`);
    }),

    release: guard(async ({ flags, words }) => {
      const { call, manifest, sign } = open();
      const r = await call("delegator_release", { sender: sign(flags), agent: words[0] ?? str(flags.agent), case: str(flags.case), text: str(flags.text) ?? words.slice(1).join(" ") });
      print(flags, r, `${listed(r.agents.map((n) => displayName(n, manifest)))} can go on.${after(r)}`);
    }),

    allow: guard(async ({ flags, words }) => {
      const { call, manifest, sign } = open();
      const files = [...words.slice(1).flatMap((w) => w.split(",")), ...(str(flags.files)?.split(",") ?? [])].filter(Boolean);
      const r = await call("delegator_allow", { sender: sign(flags), agent: who(words[0] ?? str(flags.agent), manifest, "delegator allow <name> <files...>"), files, minutes: flags.minutes === undefined ? undefined : Number(flags.minutes), reason: str(flags.reason) });
      print(flags, r, `${displayName(r.agent, manifest)} may edit ${listed(r.files)} until ${clock(r.until)}.${after(r)}`);
    }),

    plan: guard(async ({ flags }) => {
      const { call, sign } = open();
      const phases = str(flags.phases)?.split(/\s*\|\s*/).filter(Boolean) ?? [];
      const r = await call("delegator_plan", { sender: sign(flags), for: str(flags.for) ?? "main", title: str(flags.title), detail: str(flags.text) ?? "", ...(flags.prompt !== undefined ? { prompt: str(flags.prompt) ?? "" } : {}), ...(str(flags.track) ? { track: str(flags.track) } : {}), phases });
      print(flags, r, `Wrote the ${r.for === "main" ? "main plan" : `plan for ${r.for}`}${r.track && r.track !== "main" ? ` [track: ${r.track}]` : ""}: ${r.title} (${r.phases.length} phases).`);
    }, 0),

    phase: guard(async ({ flags, words }) => {
      const { call, sign } = open();
      const agent = str(flags.agent) ?? sign(flags.from);
      const done = flags.undo ? false : flags.done === "false" ? false : true;
      const r = await call("delegator_phase", { agent, plan: str(flags.plan), phase: words[0] ?? str(flags.phase), done, ...(str(flags.track) ? { track: str(flags.track) } : {}) });
      print(flags, r, r.already ? `${r.phase.id} was already ${done ? "done" : "open"}.` : `${done ? "Marked" : "Reopened"} ${r.phase.id}${done ? " done" : ""}: ${r.phase.text}`);
    }),

    plans: guard(async ({ flags }) => {
      const { call } = open();
      const r = await call("delegator_plans", { agent: str(flags.for) ?? str(flags.agent), ...(str(flags.track) ? { track: str(flags.track) } : {}) });
      const lines = [];
      const show = (plan, heading) => {
        lines.push(`${heading}${plan.title ? `: ${plan.title}` : ""} (${plan.done}/${plan.total})`);
        if (plan.detail) lines.push(`  ${plan.detail}`);
        for (const p of plan.phases) lines.push(`  [${p.done ? "x" : " "}] ${p.id} ${p.text}`);
        if (!plan.total) lines.push("  no phases yet");
      };
      show(r.main, "Main plan");
      for (const m of r.members) {
        lines.push("");
        show(m, m.show);
      }
      print(flags, r, lines.join("\n"));
    }, 0),

    pause: guard(({ words }) => {
      onlyYou("pause the control");
      const project = open();
      const { manifest } = project;
      const agent = words[0] ? who(words[0], manifest, "delegator pause [name]") : null;
      control(project, { agent, paused: true });
      console.log(`${agent ? `${displayName(agent, manifest)} isn't controlled` : "The control is off for everybody"} until you run: delegator resume${agent ? ` ${agent}` : ""}`);
    }),

    resume: guard(({ words }) => {
      onlyYou("switch the control on again");
      const project = open();
      const { manifest, root, storageDir } = project;
      const agent = words[0] ? who(words[0], manifest, "delegator resume [name]") : null;
      control(project, { agent, paused: false });
      const { mode } = supervisionOf(manifest);
      const still = agent && isPaused({ repoRoot: root, storageDir }) ? " The control is still paused for everybody: delegator resume" : mode === "off" ? " Control is off in the team settings: delegator team control guide" : "";
      console.log(`${agent ? `${displayName(agent, manifest)} is controlled again.` : "The control is on again."}${still}`);
    }),

    tools: guard(async ({ flags }) => {
      const { root, storageDir, manifest } = open();
      const where = { repoRoot: root };
      const rea = findRea(where);
      let labels = readLabels({ repoRoot: root, storageDir });
      // Asking REA for its tools takes some seconds. Once per version is enough.
      if (rea && (flags.refresh || !labels || (rea.version && labels.version !== rea.version))) {
        if (!flags.json) console.log(C.dim("Asking REA which tools it has…"));
        labels = await learnLabels({ repoRoot: root, storageDir }, { where, force: true }).catch((err) => (console.error(C.yellow(`REA didn't answer: ${err.message}`)), labels));
      }
      print(flags, { rea, tools: labels?.tools ?? null }, renderTools({ manifest, rea, labels, where }));
    }),

    wake: guard(async ({ flags, words }) => {
      const { manifest, root, storageDir, sign } = open();
      const target = who(words[0] ?? str(flags.agent), manifest, "delegator wake <name> [--dry-run] [--tier=auto|pure-code|skywake]");
      const dryRun = Boolean(flags["dry-run"] || flags.dryRun);
      if (!dryRun && !yours()) {
        const caller = sign(flags);
        if (!isLeader(caller, manifest, { repoRoot: root, storageDir })) {
          throw new Error("Only the user or an active delegator may wake an IDE (and only after the user granted Auto-Wake consent).");
        }
      }
      const res = await wake(
        { repoRoot: root, storageDir, manifest },
        target,
        {
          dryRun,
          ...(str(flags.tier) ? { tier: str(flags.tier) } : {}),
        },
      );
      if (dryRun) {
        const priv = res.privileges;
        const privSay = !priv
          ? "unknown"
          : priv.ok
            ? `ok (${(priv.granted ?? []).join(", ") || "ready"})`
            : `missing: ${(priv.missing ?? []).join(", ")}`;
        const summary = [
          `${displayName(target, manifest)} wake dry-run (${res.osLabel ?? process.platform}, mode: ${res.wakeMode}, recommended: ${res.recommendedTier})`,
          `  Tier 1 (in-IDE): ${res.tier1?.listeningNow ? "listening now" : res.tier1?.openCodePluginOnDisk ? "OpenCode plugin installed" : `state=${res.tier1?.presenceState ?? "unknown"}`}`,
          `  Tier 2 (pure code): ${res.pureCode?.ok ? res.pureCode.detail : res.pureCode?.detail ?? "unavailable"}`,
          `  Tier 3a (Opensky): ${res.opensky?.ok ? `window found (${res.opensky.windowTitle}, composer=${res.opensky.composerFound})` : res.opensky?.installed ? res.opensky?.detail ?? res.opensky?.reason : "not installed"} · privileges: ${privSay}`,
          `  Tier 3b (Win32 SkyWake): ${res.skywake?.ok ? `window found (${res.skywake.windowTitle}, composer=${res.skywake.composerFound})` : res.skywake?.reason ?? "unavailable"}`,
        ].join("\n");
        print(flags, res, summary);
        return;
      }
      print(
        flags,
        res,
        `${displayName(target, manifest)}: ${res.detail ?? (res.turnId ? `started turn ${res.turnId}` : `wake ${res.state ?? "sent"} via ${res.connector ?? res.tier}`)}`,
      );
    }),

    supervise: guard(async ({ flags }) => {
      const once = async () => {
        const { manifest, root } = loadManifest();
        const storageDir = join(root, ".delegator", "messages");
        const run = superviseOnce({ repoRoot: root, storageDir, manifest });
        const pulsed = await pulseIdleAgents({ repoRoot: root, storageDir, manifest });
        if (flags.json) console.log(JSON.stringify({ ran: run.ran, said: run.said, woken: pulsed.woken }, null, 2));
        else if (!run.ran && !pulsed.woken.length) console.log(C.dim(supervisionOf(manifest).mode === "off" ? "Control is off. Switch it on with: delegator team control guide" : "Control is paused. Switch it on with: delegator resume"));
        else {
          if (run.said.length) run.said.forEach((m) => console.log(`${C.dim(clock(m.timestamp))} ${m.content}`));
          if (pulsed.woken.length) pulsed.woken.forEach((w) => console.log(`${C.cyan("⚡")} ${w.agent}: ${w.detail ?? w.error ?? w.state}`));
          if (!run.said.length && !pulsed.woken.length && !flags.watch) console.log(C.dim("Nothing to do: nobody is late."));
        }
        return run.ran || pulsed.woken.length > 0;
      };
      if (!(await once()) || !flags.watch) return;
      const timer = setInterval(() => {
        once().catch(() => {});
      }, 30_000);
      process.once("SIGINT", () => (clearInterval(timer), process.exit(0)));
      await new Promise(() => {}); // until stopped
    }),
  };
}
