/**
 * `delegator install-hooks`: connect the IDEs of the team to TheDelegator.
 * bin/delegator.mjs mounts it, like contract-cli.mjs.
 */

import { join } from "node:path";
import { findRea, learnLabels } from "../real-tools.mjs";
import { agentShell, displayName, findMember, memberNames, rememberTeam, supervisionOf } from "../team.mjs";
import { listed } from "../words.mjs";
import { allIdeInfo, applyPlan, connectionDiagnostics, dshRows, ideLabel, isTemporaryCopy, planHooks, resolveIde, resolveIdeName } from "./install.mjs";

const plain = { dim: (s) => s, bold: (s) => s, red: (s) => s, green: (s) => s, yellow: (s) => s, cyan: (s) => s };

/** What you do once in each IDE. No program can or should do it for you. */
export const YOUR_PART = Object.freeze({
  claude_code: 'Start a new session in this folder. It asks once about the server "thedelegator": allow it.',
  codex: "Open this folder as a trusted project and start a new chat. Then trust the new hooks: type /hooks, or in the app Settings > Hooks.",
  antigravity: "Open this folder as a trusted workspace and start a new conversation.",
  cursor: 'Restart Cursor. Under Settings > MCP, switch on "thedelegator".',
  zcode: "Open this folder and trust its new hooks under Settings > Hooks.",
  workbuddy: "Restart WorkBuddy, type /hooks and approve them. This one isn't tested yet.",
  dsh: "Add these rows to ~/.dsh/cordis.patch.yml and restart it. This one isn't tested yet.",
  opencode: 'Restart OpenCode (opencode). It reads "thedelegator" from opencode.json. It has no native command-hook config, so poll with delegator next / delegator_wait.',
});

const DOES = { hooks: "listens and is guided", tools: "TheDelegator's tools", rules: "the team's rules" };
const DONE = { write: "written", delete: "removed", same: "already right" };
const WOULD = { write: "would be written", delete: "would be removed", same: "already right" };
const SIGN = { write: "+", delete: "-", same: "=" };
const WHY = { tracked: (f) => f.why ?? "git tracks this file, so it belongs to everybody and wasn't changed", unreadable: (f) => `wasn't changed: ${f.why}`, failed: (f) => `couldn't be written: ${f.why}` };

export function createHookCommands({ loadManifest, C = plain }) {
  return {
    "install-hooks": async (argv) => {
      const flag = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
      const dry = argv.includes("--dry-run");
      const remove = argv.includes("--remove");
      const fail = (text) => {
        console.error(C.red(text));
        process.exitCode = 2;
      };

      const { root, manifest } = loadManifest();
      const ctx = { repoRoot: root, storageDir: join(root, ".delegator", "messages") };
      const names = memberNames(manifest);
      const show = (list) => listed(list.map((n) => displayName(n, manifest)));
      if (!names.length) return fail("The team is empty. Add your IDEs first, for example: delegator team add codex --files=src/**");
      if (remove && !dry && agentShell()) return fail("Only the user takes the hooks out, in a terminal of their own.");
      if (!remove && isTemporaryCopy()) return fail("This copy of TheDelegator belongs to npx, which deletes it after a while. Install it first (npm install --save-dev thedelegator), then run: npx thedelegator install-hooks");

      const wanted = flag("ide");
      const known = allIdeInfo();
      const ide = wanted ? resolveIdeName(wanted) : null;
      if (wanted && !ide) return fail(`Unknown IDE "${wanted}". Known: ${Object.values(known).map((i) => i.names[0]).join(", ")}.`);
      const agent = flag("agent") && findMember(flag("agent"), manifest);
      if (flag("agent") && !agent) return fail(`Nobody here is called "${flag("agent")}". The team is: ${names.join(", ")}.`);

      let plan;
      try {
        plan = planHooks({ ...ctx, manifest, ide, agent, remove });
        if (!dry) {
          rememberTeam(ctx);
          applyPlan({ ...ctx, plan });
        }
      } catch (err) {
        return fail(err.message);
      }
      if (!plan.jobs.length) return fail(`${wanted || agent ? "Nobody in this team works in that IDE" : "None of the team's names is an IDE that TheDelegator knows"}. Say which one it is: delegator team add <name> --ide=<ide>`);

      const diag = connectionDiagnostics(manifest, { repoRoot: root, storageDir: ctx.storageDir });
      for (const job of plan.jobs) {
        const label = ideLabel(job.ide);
        const team = show(job.members);
        console.log(`\n${C.bold(label)}${C.dim(`  ${team === label ? "" : `${team} `}in ${job.folder.replaceAll("\\", "/")}`)}`);
        if (job.missing) {
          console.log(C.yellow("  This folder doesn't exist yet. Create it, then run this again."));
          continue;
        }
        for (const f of job.files.map((abs) => plan.files.find((x) => x.abs === abs))) {
          if (WHY[f.state]) {
            console.log(C.yellow(`  ! ${f.path}: ${WHY[f.state](f)}.`));
            if (remove) console.log("    Take out the entries that start hook.mjs or delegator.mjs yourself.");
            else if (f.snippet) console.log(`    To connect it, add this yourself:\n\n${f.snippet.trimEnd().replace(/^/gm, "    ")}\n`);
          } else {
            const color = f.state === "write" ? C.green : f.state === "delete" ? C.yellow : C.dim;
            console.log(`  ${color(SIGN[f.state])} ${f.path.padEnd(32)} ${(dry ? WOULD : DONE)[f.state]}${remove ? "" : C.dim(` (${f.what.map((w) => DOES[w]).join(", ")})`)}`);
          }
        }
        if (job.toolsState === "tracked-missing") console.log(C.yellow(`  ! toolsState: tracked-missing. ${job.remediation}`));
        if (remove && job.ide === "dsh") console.log("  Take its two rows out of ~/.dsh/cordis.patch.yml yourself.");
        if (remove) continue;
        const states = job.members.map((n) => diag[n]).filter(Boolean);
        if (states.length) {
          const status = [...new Set(states.map((d) => d.status))].join(" / ");
          const wake = [...new Set(states.map((d) => `${d.wake.mode}${d.wake.canAutoWake ? "" : ` (fallback: ${d.wake.fallbackCommand})`}`))].join(" / ");
          console.log(`  ${C.dim(`Status: ${status}; wake: ${wake}. Long-running tool calls defer hook delivery until the turn or tool boundary.`)}`);
        }
        if (dry) continue;
        console.log(`  ${C.cyan("You, once:")} ${YOUR_PART[job.ide]}`);
        if (job.ide === "dsh") console.log(`\n${dshRows(root).replace(/^/gm, "    ")}`);
      }

      const unknown = names.filter((n) => !resolveIde(n, manifest.agents[n]));
      if (!wanted && !agent && !remove && unknown.length) {
        console.log(`\n${show(unknown)}: which IDE is that? Say it with "delegator team add <name> --ide=<ide>". Until then it sees messages only when it calls TheDelegator's tools.`);
      }
      if (dry) return console.log("\nNothing was changed.");
      if (plan.files.some((f) => f.state === "failed")) process.exitCode = 1;
      if (remove) return console.log(`\nTheDelegator's entries are out. Backups stay in .delegator/backups/.`);

      // So the first call of one of REA's tools doesn't have to wait for it.
      if (findRea({ repoRoot: root })) await learnLabels(ctx).catch(() => null);
      const { mode } = supervisionOf(manifest);
      console.log(`\n${mode === "off" ? `Control is off, so wrong edits aren't stopped or explained yet. To begin: delegator team control guide` : `Control: ${mode}.`}`);
      console.log(C.dim("What was there before is in .delegator/backups/. To take it all out: delegator install-hooks --remove"));
    },
  };
}
