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
import { REASONS } from "../lib/skywake/flights.mjs";
import { SKYWAKE_TOOLS } from "../lib/skywake/tools.mjs";
import {
  ASKS_REASON_WARN_MS,
  BLOCKED_REASON_WARN_MS,
  DEFERRED_RETRY_MS,
  EVEN_BUSY_MS,
  FAILED_TRIES_BEFORE_WARNING,
  OUT_RETRY_MS,
  SILENT_AFTER_AWAKE_MS,
  TOOL_RUNNING_STUCK_MS,
  WAKE_SCHEDULE_MS,
} from "../lib/wake.mjs";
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

test("CM-02: the + menu explains attachment limits, approval and hook coverage", () => {
  const menu = read("docs/supervisor.md").split("### The + menu")[1]?.split("\n## ")[0] ?? "";
  const text = menu.replace(/\s+/g, " ");
  for (const promise of [
    /Files & folders.*Git.*metadata only.*no edit rights/i,
    /Project images.*raster.*5 MB.*same-origin/i,
    /Plugins & tools.*read-only/i,
    /Ask me first.*one IDE.*plan card.*Yes, go ahead.*plain .*yes/i,
    /Stop here.*withdraw.*cancel/i,
    /connected hooks.*without hooks.*paused/i,
  ]) assert.match(text, promise);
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

test("operating docs describe the human in the chat", () => {
  for (const doc of ["docs/supervisor.md", "docs/v2-contract.md", "taskplan.md", "HANDOFF.md"]) {
    const text = read(doc);
    assert.match(text, /Update 19/, doc);
    assert.match(text, /@human/, doc);
    assert.match(text, /configured human name/, doc);
    assert.match(text, /#chat\/human/, doc);
    assert.match(text, /Delegator chat/, doc);
    assert.doesNotMatch(text, /carlos|PROYECTOS|C:[\\/]Users/i, `${doc} names no path of this PC or person`);
  }
});

test("operating docs describe the 2-Tier Hybrid Test-First Gate", () => {
  for (const doc of ["docs/supervisor.md", "docs/v2-contract.md", "taskplan.md", "HANDOFF.md"]) {
    const text = read(doc);
    assert.match(text, /Tier 0/, doc);
    assert.match(text, /0-token/, doc);
    assert.match(text, /Tier 1/, doc);
    assert.match(text, /Ship-or-Review/, doc);
    assert.match(text, /Tier 2/, doc);
    assert.match(text, /independent review/, doc);
    assert.match(text, /three separate greens|Three different greens/, doc);
    assert.match(text, /zero self-approval|never counts/i, doc);
    assert.doesNotMatch(text, /Claude must review|preset boss/i, `${doc} names no preset reviewer`);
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

// ── SkyWake 2.0 ──────────────────────────────────────────────────────────────

const GUIDE = "docs/supervisor.md";
const OTHER_GUIDES = ["docs/v2-contract.md", "taskplan.md", "HANDOFF.md"];
const SKYWAKE_GUIDES = [GUIDE, ...OTHER_GUIDES];

// The tree says which hands exist. The guides may only name those systems.
const HANDS = [
  { dir: "windows", name: "Windows" },
  { dir: "mac", name: "Mac" },
  { dir: "linux", name: "Linux" },
];
const handsInTree = HANDS.filter((hand) => existsSync(join(ROOT, "lib", "skywake", hand.dir)));
const expectedHands = handsInTree.map((hand) => hand.name).sort();
/** The systems a guide names after "hands on ...", sorted. */
const namedHands = (text) => {
  const list = /hands on ([A-Z][A-Za-z]*(?:(?:, | and )[A-Z][A-Za-z]+)*)/.exec(text)?.[1];
  return list ? list.split(/, | and /).sort() : [];
};

test("the guides say SkyWake 2.0, name exactly the hands the tree has, and leave the details to the supervisor guide", () => {
  const guide = read(GUIDE);
  assert.match(guide, /SkyWake 2\.0/, GUIDE);
  assert.ok(handsInTree.length > 0, "the tree has hands in lib/skywake");
  // The changelog tells somebody who only knows 0.4.0 what SkyWake is now.
  const log = read("CHANGELOG.md");
  const unreleased = /## \[Unreleased\]([\s\S]*?)## \[0\.4\.0\]/.exec(log)?.[1] ?? "";
  const guides = new Map(SKYWAKE_GUIDES.map((doc) => [doc, read(doc)]));
  guides.set("CHANGELOG.md [Unreleased]", unreleased);
  for (const [doc, text] of guides) {
    assert.deepEqual(
      namedHands(text),
      expectedHands,
      `${doc} names exactly the systems whose hands are in the tree (${expectedHands.join(", ")})`,
    );
    for (const hand of handsInTree) {
      assert.doesNotMatch(
        text,
        new RegExp(`no ${hand.name} hands|(?:a )?${hand.name} hub cannot fly`, "i"),
        `${doc} does not deny the ${hand.name} hands the tree has in lib/skywake/${hand.dir}`,
      );
    }
  }
  assert.match(guide, /\[skywake\.md\]\(skywake\.md\)/, "the guide links the agreement");
  const toolNames = SKYWAKE_TOOLS.map((tool) => tool.name);
  for (const name of toolNames) assert.ok(guide.includes("`" + name + "`"), `${name} in ${GUIDE}`);
  for (const doc of OTHER_GUIDES) {
    const text = read(doc);
    assert.match(text, /SkyWake 2\.0/, doc);
    assert.match(text, /\]\((?:docs\/)?supervisor\.md#skywake-20\)/, `${doc} links the guide`);
    for (const name of toolNames) assert.ok(!text.includes(name), `${doc} leaves ${name} to the guide`);
    assert.ok(!text.includes("Tries come after"), `${doc} leaves the waking numbers to the guide`);
  }
  for (const doc of SKYWAKE_GUIDES) {
    const text = read(doc);
    assert.doesNotMatch(text, /SkyWake 1\.0|opensky-cli|opensky_required|Opensky when it is installed|pure-code\s+first|require(?:s|d)? Opensky|Opensky is the hands/i, doc);
    assert.doesNotMatch(text, /carlos|PROYECTOS|C:[\\/]Users/i, `${doc} names no path of this PC or person`);
  }
  assert.match(unreleased, /### SkyWake 2\.0/, "CHANGELOG: SkyWake 2.0 is under [Unreleased]");
  assert.doesNotMatch(unreleased, /SkyWake 1\.0|opensky_required|pure-code\s+first/i);
});

test("the SkyWake 2.0 guide keeps the numbers of waking as the code has them", () => {
  const guide = read(GUIDE);
  const one = guide.replace(/\s+/g, " ");
  const minutes = WAKE_SCHEDULE_MS.map((ms) => Math.round(ms / 60000));
  const first = minutes.slice(0, 4).join(", ").replace(/, (\d+)$/, " and $1");
  assert.ok(one.includes(`${first} minutes`), `the retry schedule from lib/wake.mjs (${first} minutes)`);
  assert.ok(one.includes(`every ${minutes[4]} minutes`), "then the same delay for every later try");
  assert.match(one, new RegExp(`after ${FAILED_TRIES_BEFORE_WARNING} failed tries`, "i"), "one warning after failed tries in a row");
  assert.ok(one.includes(`silent again for ${SILENT_AFTER_AWAKE_MS / 60000} minutes`), "awake, then silent again");
  assert.ok(one.includes(`the warning comes after ${BLOCKED_REASON_WARN_MS / 60000} minutes`), "a non-counting reason that holds a task warns once");
  assert.ok(one.includes(`you get a warning after ${ASKS_REASON_WARN_MS / 60000} minutes`), "a question waiting in its window warns after 5 minutes");
  assert.ok(one.includes(`SkyWake checks again after ${OUT_RETRY_MS / 3600000} hours`), "an IDE that is out is looked at again after 6 hours");
  assert.ok(one.includes(`\`screen_locked\` after ${DEFERRED_RETRY_MS.screen_locked / 60000} minutes`), "locked screen retry");
  assert.ok(one.includes(`\`user_active\` after ${DEFERRED_RETRY_MS.user_active / 60000} minute`), "user-active retry");
  assert.ok(one.includes(`\`busy\` and \`draft_waiting\` after ${DEFERRED_RETRY_MS.busy / 60000} minutes`), "busy and draft retry");
  assert.ok(one.includes(`A running tool gets ${TOOL_RUNNING_STUCK_MS / 60000} minutes first`), "a running tool is not stuck at once");
  assert.ok(one.includes(`${EVEN_BUSY_MS / 60000} minutes without a sign of life`), "a window that still looks busy");
  const stuck = /DEFAULT_STUCK_WORKING_MS\s*=\s*(\d+)\s*\*\s*MINUTE/.exec(read("lib/supervisor.mjs"));
  assert.ok(stuck, "DEFAULT_STUCK_WORKING_MS is a number in lib/supervisor.mjs");
  assert.ok(one.includes(`silent for ${stuck[1]} minutes`), "the stuck-working threshold");
  for (const way of ["own", "direct", "front"]) assert.ok(one.includes("`" + way + "`"), `the ${way} way`);
  for (const mode of ["SkyWake", "Code only", "Manual only"]) assert.ok(one.includes(mode), mode);
  assert.match(one, /SkyWake is tried first/);
});

test("the guide gives every reason its meaning and what helps, as the code words them", () => {
  const guide = read(GUIDE);
  for (const [reason, entry] of Object.entries(REASONS)) {
    assert.ok(guide.includes("`" + reason + "`"), `reason ${reason} in the guide`);
    assert.ok(guide.includes(entry.say), `${reason}: its meaning from lib/skywake/flights.mjs`);
    assert.ok(guide.includes(entry.help), `${reason}: what helps, from lib/skywake/flights.mjs`);
  }
});

test("the guide says what you allow once, the limits, and whose code was adapted", () => {
  const guide = read(GUIDE);
  for (const phrase of [
    "Nothing extra",
    "AT-SPI",
    "xdotool",
    "hyprctl",
    "wtype",
    "desktop portal",
    "Hyprland",
    "WorkBuddy",
    "one option",
    "simulated answers only",
    "Mac hands",
    "osascript",
    "Screen Reader Optimized",
    "AI provider",
    "Opensky",
    "cua-driver",
    "Nimwing",
    "OpenSkydive",
    "lib/skywake/LICENSES.txt",
    "templates/ui/logos/skywake.svg",
    "pointerFlown",
    "`delegator skywake stop`",
  ]) {
    assert.ok(guide.includes(phrase), phrase);
  }
  assert.match(guide, /receipts[^.]*Opensky[^.]*stay readable/i);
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
