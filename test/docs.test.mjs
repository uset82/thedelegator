/**
 * What the documents promise exists: the commands, the files they link to and
 * the numbers. And none of them names a boss for you.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SUPERVISION_TOOLS } from "../lib/supervision-tools.mjs";
import { CONTROL_MODES, SUPERVISION_DEFAULTS } from "../lib/team.mjs";
import { cli, makeProject } from "./team-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** Windows checkouts end lines in \r\n. */
const read = (path) => readFileSync(join(ROOT, path), "utf8").replace(/\r\n/g, "\n");
const DOCS = ["README.md", "CONNECT.md", "DELEGATION-PROMPT.md", "docs/supervisor.md", "docs/v2-contract.md"];
const plain = (text) => text.replace(/\x1b\[\d+m/g, "");

test("every command in the documents exists", (t) => {
  const { root } = makeProject(t, { manifest: null });
  const help = plain(cli(root, ["--help"]).out);
  const usage = plain(cli(makeProject(t).root, ["team", "help"]).out);
  const known = new Set([...help.matchAll(/^ {2}delegator ([a-z-]+)/gm)].map((m) => m[1]));
  assert.ok(known.size > 20, "the help lists the commands");
  for (const doc of DOCS) {
    // Only code: "the delegator reads" in a sentence is no command.
    for (const [code] of read(doc).matchAll(/```(?:bash|powershell|text)[\s\S]*?```|`[^`\n]+`/g)) {
      const typed = code.replace(/(^|\s)# .*$/gm, "");
      for (const [, name, word] of typed.matchAll(/(?:^|[\s`])(?:the)?delegator ([a-z][a-z-]*)(?: ([a-z-]+))?/g)) {
        if (/^(?:for|on)$/.test(name)) continue;
        const real = known.has(name) || (["pause", "resume"].includes(name) && known.has("pause"));
        assert.ok(real, `${doc}: delegator ${name}`);
        if (name === "team" && word) assert.match(usage, new RegExp(`\\bteam (?:[a-z-]+\\|)*${word}\\b`), `${doc}: delegator team ${word}`);
      }
    }
  }
});

test("asking a command for help does nothing else", (t) => {
  const { root } = makeProject(t, { manifest: null });
  for (const args of [["init", "--help"], ["pause", "--help"], ["help"]]) {
    const r = cli(root, args);
    assert.equal(r.code, 0);
    assert.match(plain(r.out), /delegator open/);
  }
  assert.equal(existsSync(join(root, "agents.manifest.json")), false);
});

test("the guide names the real settings, modes and tools", () => {
  const guide = read("docs/supervisor.md");
  const block = /```jsonc\n([\s\S]*?)```/.exec(guide)[1];
  const { supervision, leadership } = JSON.parse(block.replace(/\s*\/\/.*$/gm, ""));
  assert.deepEqual(supervision, { ...SUPERVISION_DEFAULTS });
  assert.equal(leadership.lead, "");
  assert.equal(leadership.backup, "");
  if ("secondLead" in leadership) assert.equal(leadership.secondLead, "");
  for (const mode of CONTROL_MODES) assert.match(guide, new RegExp(`\\| \`${mode}\` \\|`));
  for (const { name } of SUPERVISION_TOOLS) assert.match(guide, new RegExp(`\`${name}\``), name);
  for (const name of ["delegator_rea", "delegator_bootstrap", "delegator_swarm"]) {
    assert.match(guide, new RegExp(`\`${name}\``), name);
  }
  for (const command of ["rea", "bootstrap", "swarm"]) {
    assert.match(guide, new RegExp(`delegator ${command}\\b`), command);
  }
});

test("links between the documents lead somewhere", () => {
  for (const doc of DOCS) {
    for (const [, target] of read(doc).matchAll(/\]\((?!https?:|#)([^)#\s]+)(?:#[^)]*)?\)/g)) assert.ok(existsSync(join(ROOT, dirname(doc), target)), `${doc} → ${target}`);
  }
  const guide = read("docs/supervisor.md");
  const slug = (title) => title.toLowerCase().replace(/[^\w\s-]/g, "").trim().replace(/\s/g, "-");
  const heads = [...guide.matchAll(/^#+ (.+)$/gm)].map((m) => slug(m[1]));
  for (const [, anchor] of guide.matchAll(/\]\(#([^)]+)\)/g)) assert.ok(heads.includes(anchor), `#${anchor}`);
});

test("the supervisor guide keeps the delegator on closeout", () => {
  const guide = read("docs/supervisor.md");
  assert.match(guide, /Closeout stays with the delegator/);
  assert.match(guide, /asks\s+you before any push/);
  assert.match(guide, /designated `develop`/);
  assert.match(guide, /never pushes `main` unless you name `main`/);
  assert.match(guide, /Nothing waits\s+for you` is not done/);
  const rule = read(".agents/rules/delegator-closeout.md");
  assert.match(rule, /^---\ntrigger: always_on\n/);
  assert.match(rule, /Stay alert when the builders finish/);
  assert.match(rule, /origin\/develop/);
  for (const name of ["delegator-plans.md", "builder-phases.md", "delegator-closeout.md"]) {
    const text = read(`.agents/rules/${name}`);
    assert.match(text, /^---\ntrigger: always_on\n/, name);
  }
  assert.match(read(".agents/rules/delegator-plans.md"), /detailed handoff prompt/);
  assert.match(read(".agents/rules/delegator-plans.md"), /Do not wait to be told/);
  assert.match(read(".agents/rules/delegator-plans.md"), /each IDE that will collaborate/);
  assert.match(read(".agents/rules/builder-phases.md"), /delegator_phase/);
  assert.match(guide, /detailed handoff prompt/);
  assert.match(guide, /without waiting to be told/);
  assert.match(guide, /each IDE\s+that will collaborate/);
  assert.match(guide, /local rule files each IDE reads/);
});

test("operating docs describe Done, confetti, reopen, reload, and reduced motion", () => {
  for (const doc of ["docs/supervisor.md", "docs/v2-contract.md", "taskplan.md", "HANDOFF.md"]) {
    const text = read(doc);
    assert.match(text, /Done/, doc);
    assert.match(text, /confetti/, doc);
    assert.match(text, /[Rr]eload\s+keeps/, doc);
    assert.match(text, /[Rr]eopen/, doc);
    assert.match(text, /reduced[- ]motion|prefers-reduced-motion/i, doc);
    assert.match(text, /Git\s+integration/, doc);
  }
});

test("operating docs describe working-only Tasks and automatic official logos", () => {
  for (const doc of ["docs/supervisor.md", "docs/v2-contract.md", "taskplan.md", "HANDOFF.md"]) {
    const text = read(doc);
    assert.match(text, /#tasks\/plan\/main/, doc);
    assert.match(text, /actively working IDEs/, doc);
    assert.match(text, /placeholder\s+standby\s+plan/, doc);
    assert.match(text, /official\s+IDE\s+logos/, doc);
    assert.match(text, /VS Code/, doc);
    assert.match(text, /sync\s+automatically/, doc);
  }
});

test("operating docs describe Second Leader appointment, parallel tracks, and idle-lane leases", () => {
  for (const doc of ["docs/supervisor.md", "docs/v2-contract.md", "taskplan.md", "HANDOFF.md"]) {
    const text = read(doc);
    assert.match(text, /Second Leader/, doc);
    assert.match(text, /#team/, doc);
    assert.match(text, /delegator team second-lead/, doc);
    assert.match(text, /ahora t[uú] ser[aá]s el segundo leader/i, doc);
    assert.match(text, /parallel\s+(?:project\s+)?tracks?/i, doc);
    assert.match(text, /idle[- ]lane leases?/i, doc);
  }
});

test("operating docs describe SkyWake 1.0 Opensky hands, privileges, escalation, and safety", () => {
  for (const doc of ["docs/supervisor.md", "docs/v2-contract.md", "taskplan.md", "HANDOFF.md"]) {
    const text = read(doc);
    assert.match(text, /SkyWake 1\.0/, doc);
    assert.match(text, /Opensky/, doc);
    assert.match(text, /github\.com\/saadkamal\/opensky/, doc);
    assert.match(text, /planner/, doc);
    assert.match(text, /opensky-cli/, doc);
    assert.match(text, /when it is\s+installed/, doc);
    assert.match(text, /presses Enter/, doc);
    assert.match(text, /pure-code\s+first/i, doc);
    assert.match(text, /Manual only/, doc);
    assert.match(text, /allowlisted IDE process\s+names/i, doc);
    assert.match(text, /UI Automation/, doc);
    assert.match(text, /screen\s+capture/, doc);
    assert.match(text, /Accessibility/, doc);
    assert.match(text, /Screen Recording/, doc);
    assert.match(text, /Opensky\.app/, doc);
    assert.match(text, /xdotool/, doc);
    assert.match(text, /AT-SPI/, doc);
    assert.match(text, /Hyprland/, doc);
    assert.match(text, /desktop portal/, doc);
    assert.match(text, /remote interaction/, doc);
    assert.match(text, /dry-run/, doc);
    assert.match(text, /#team/, doc);
    assert.match(text, /sameTarget/, doc);
    assert.match(text, /HWND/, doc);
    assert.match(text, /PID/, doc);
    assert.match(text, /approval/, doc);
    assert.match(text, /Second Leader/, doc);
    assert.match(text, /3 minutes/, doc);
  }
});

test("operating docs describe original SkyWake logo, flying mouse, and pointerFlown receipts", () => {
  for (const doc of ["docs/supervisor.md", "docs/v2-contract.md", "taskplan.md", "HANDOFF.md"]) {
    const text = read(doc);
    assert.match(text, /original SkyWake logo/i, doc);
    assert.match(text, /templates\/ui\/logos\/skywake\.svg/, doc);
    assert.match(text, /last-wake/, doc);
    assert.match(text, /click-through/, doc);
    assert.match(text, /Win32 SkyWake/, doc);
    assert.match(text, /Opensky Windows overlay/, doc);
    assert.match(text, /pointerFlown/, doc);
    assert.match(text, /wake\s+tier/, doc);
  }
});

test("no document names a boss for you", () => {
  for (const doc of DOCS) {
    const text = read(doc);
    assert.doesNotMatch(text, /"role": "architect"|"lead": "[a-z]/, doc);
    for (const name of ["Claude", "Codex", "Antigravity", "Cursor", "Gemini"]) {
      assert.doesNotMatch(text, new RegExp(`${name}(?: Code)? (?:is the (?:architect|lead|boss|delegator)|\\((?:second )?lead\\)|merges|assigned you)|(?:Architect|lead) \\(${name}`, "i"), doc);
    }
  }
});
