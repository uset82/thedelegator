import test from "node:test";
import assert from "node:assert/strict";
import {
  globToRegExp,
  matches,
  ownerOf,
  everyoneMayWrite,
  reservedSlotOwner,
  globsOverlap,
  findViolations,
  assertDisjoint,
  leaseIdleFilesForTask,
} from "../lib/lanes.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowedNow, isAllowed } from "../lib/cases.mjs";

/** The real manifest shape, trimmed. Cases below are drawn from actual incidents. */
const m = {
  defaultBranch: "main",
  shared: {
    owner: "claude",
    paths: ["package.json", "**/package.json", "Dockerfile", ".github/workflows/**", ".gitignore"],
  },
  agents: {
    claude: { owns: ["updates/**", "docs/design/**", "site/src/styles/**"] },
    codex: { owns: ["brain/**", "scripts/brain-*.ts", "site/src/app/arcade/**"] },
    grok: { owns: ["site/public/games/**"] },
    gemini: { owns: ["site/public/images/**", "docs/content/*-register.json"] },
  },
  everyoneMayWrite: ["updates/claims/${agent}.md"],
};

test("glob: ** crosses directory separators, * does not", () => {
  assert.ok(globToRegExp("brain/**").test("brain/projects/x/project.json"));
  assert.ok(globToRegExp("brain/**").test("brain/README.md"));
  assert.ok(!globToRegExp("site/public/images/*").test("site/public/images/a/b.png"));
  assert.ok(globToRegExp("site/public/images/**").test("site/public/images/a/b.png"));
});

test("glob: prefixed wildcards match only within a segment", () => {
  assert.ok(globToRegExp("scripts/brain-*.ts").test("scripts/brain-check.ts"));
  assert.ok(!globToRegExp("scripts/brain-*.ts").test("scripts/brain/check.ts"));
  assert.ok(globToRegExp("docs/content/*-register.json").test("docs/content/asset-licensing-register.json"));
});

test("shared paths resolve to the shared owner, not to a lane", () => {
  assert.deepEqual(ownerOf(".gitignore", m), { agent: "claude", shared: true });
  assert.deepEqual(ownerOf("site/package.json", m), { agent: "claude", shared: true });
  assert.equal(ownerOf(".github/workflows/verify.yml", m).shared, true);
});

test("lane paths resolve to their agent", () => {
  assert.equal(ownerOf("brain/projects/ifoundyou/NOTES.md", m).agent, "codex");
  assert.equal(ownerOf("site/public/games/pong/index.html", m).agent, "grok");
  assert.equal(ownerOf("site/public/images/poster.avif", m).agent, "gemini");
  assert.equal(ownerOf("updates/TASKBOARD.md", m).agent, "claude");
});

test("unclaimed paths return null — nobody's job is a signal", () => {
  assert.equal(ownerOf("README.md", m), null);
  assert.equal(ownerOf("site/src/components/hero.tsx", m), null);
});

test("claim files are writable by their own agent only", () => {
  assert.ok(everyoneMayWrite("updates/claims/grok.md", "grok", m));
  assert.ok(!everyoneMayWrite("updates/claims/grok.md", "gemini", m));
});

/* ── regressions: each of these actually happened ─────────────────────────── */

test("REGRESSION: Grok's C.1 edited .gitignore, a shared file", () => {
  const { violations } = findViolations(
    [".gitignore", "site/public/games/C1-MEASUREMENTS.md", "updates/claims/grok.md"],
    "grok",
    m,
  );
  assert.equal(violations.length, 1);
  assert.equal(violations[0].path, ".gitignore");
  assert.equal(violations[0].shared, true);
  assert.equal(violations[0].agent, "claude");
});

test("REGRESSION: Codex requested package.json rather than editing it — that PR passes", () => {
  const { violations } = findViolations(
    ["brain/README.md", "scripts/brain-check.ts", "site/src/app/arcade/page.tsx"],
    "codex",
    m,
  );
  assert.equal(violations.length, 0);
});

test("REGRESSION: Gemini producing assets is clean; wiring them in is not", () => {
  const clean = findViolations(["site/public/images/poster.avif", "docs/content/asset-licensing-register.json"], "gemini", m);
  assert.equal(clean.violations.length, 0);

  const wired = findViolations(["site/public/images/poster.avif", "site/src/styles/tokens.css"], "gemini", m);
  assert.equal(wired.violations.length, 1);
  assert.equal(wired.violations[0].agent, "claude");
});

test("overlapping lanes are fatal, not a warning", () => {
  assert.equal(assertDisjoint(m).length, 0);

  const overlapping = {
    agents: { a: { owns: ["src/**"] }, b: { owns: ["src/**"] } },
  };
  const problems = assertDisjoint(overlapping);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /both own "src\/\*\*"/);
});

test("REGRESSION: nested lanes are an overlap, though the strings differ", () => {
  // Compared with `===`, these read as disjoint. They are not: `src/lib/x.mjs`
  // matched both, and the winner was decided by the order the agents happened to
  // be declared in — a coin flip deciding who owns a file.
  const nested = { agents: { codex: { owns: ["src/**"] }, grok: { owns: ["src/lib/**"] } } };
  const problems = assertDisjoint(nested);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /overlaps/);

  // Declaration order must not change the verdict.
  const flipped = { agents: { grok: nested.agents.grok, codex: nested.agents.codex } };
  assert.equal(assertDisjoint(flipped).length, 1);
});

test("overlap detection does not cry wolf on real sibling lanes", () => {
  assert.ok(!globsOverlap("src/lib/**", "src/api/**"));
  assert.ok(!globsOverlap("site/public/images/**", "site/public/games/**"));
  assert.ok(!globsOverlap("scripts/brain-*.ts", "scripts/deploy-*.ts"));
  assert.ok(!globsOverlap("docs/content/*-register.json", "docs/content/*-inventory.json"));
  assert.ok(!globsOverlap("a?c/**", "abcd/**"));
});

test("overlap detection catches the shapes that actually collide", () => {
  assert.ok(globsOverlap("src/**", "src/lib/**"));
  assert.ok(globsOverlap("scripts/**", "scripts/brain-*.ts"));
  assert.ok(globsOverlap("**/package.json", "site/package.json"));
  assert.ok(globsOverlap("**/package.json", "package.json"));
  assert.ok(globsOverlap("a/*/c", "a/b/**"));
  assert.ok(globsOverlap("a?c/**", "abc/**"));
});

test("REGRESSION: one agent could overwrite another's claim slot and CI stayed green", () => {
  // Nothing owns `updates/claims/**`, so this resolved to "unclaimed" — a warning
  // the gate does not fail on. codex could rewrite gemini's claim file at will.
  const { violations, unclaimed } = findViolations(["updates/claims/gemini.md"], "codex", m);
  assert.deepEqual(unclaimed, []);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].agent, "gemini");
  assert.equal(violations[0].reserved, true);
});

test("a claim slot outranks a lane that covers its directory", () => {
  // claude owns `updates/**`, but grok's claim file is still grok's alone.
  const { violations } = findViolations(["updates/claims/grok.md"], "claude", m);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].agent, "grok");
  assert.equal(violations[0].reserved, true);
});

test("an agent's own claim slot stays writable", () => {
  const { violations, unclaimed } = findViolations(["updates/claims/grok.md"], "grok", m);
  assert.equal(violations.length, 0);
  assert.deepEqual(unclaimed, []);
});

test("everyoneMayWrite entries without ${agent} belong to nobody in particular", () => {
  const free = { agents: { a: { owns: [] }, b: { owns: [] } }, everyoneMayWrite: ["CHANGELOG.md"] };
  assert.equal(reservedSlotOwner("CHANGELOG.md", free), null);
  assert.equal(findViolations(["CHANGELOG.md"], "a", free).violations.length, 0);
  assert.equal(findViolations(["CHANGELOG.md"], "b", free).violations.length, 0);
});

test("unclaimed paths are reported separately from violations", () => {
  const { violations, unclaimed } = findViolations(["brain/x.md", "README.md"], "codex", m);
  assert.equal(violations.length, 0);
  assert.deepEqual(unclaimed, ["README.md"]);
});

test("leaseIdleFilesForTask writes one shared allowance store and only leases idle peer lanes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "td-lease-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = { repoRoot: root };
  const now = Date.now();

  const first = leaseIdleFilesForTask({
    ...ctx,
    manifest: m,
    taskId: "SL-04",
    agent: "codex",
    owner: "grok",
    files: ["site/public/games/pong/index.html", "site/public/images/poster.avif", "brain/own.md", "README.md", ".delegator/team.json"],
    by: "grok",
    minutes: 30,
    now,
  });
  assert.equal(first.ok, true);
  assert.equal(first.agent, "codex");
  assert.equal(first.taskId, "SL-04");
  assert.deepEqual(first.files, ["site/public/games/pong/index.html"]);
  assert.equal(first.allowance.taskId, "SL-04");
  assert.equal(first.allowance.by, "grok");
  assert.equal(first.allowance.agent, "codex");
  assert.ok(Date.parse(first.allowance.until) > now);
  assert.deepEqual(first.skipped.map((s) => s.reason), ["another owner", "own lane", "unclaimed", "team records"]);

  const active = allowedNow(ctx, "codex", now);
  assert.equal(active.length, 1);
  assert.equal(isAllowed(active, "site/public/games/pong/index.html"), true);
  assert.equal(isAllowed(active, "site/public/images/poster.avif"), false);
  assert.equal(allowedNow(ctx, "grok", now).length, 0);

  // A second call for the same path does not duplicate the lease.
  const again = leaseIdleFilesForTask({ ...ctx, manifest: m, agent: "codex", files: ["site/public/games/pong/index.html"], now });
  assert.deepEqual(again.files, []);
  assert.equal(again.allowance, null);
  assert.equal(again.skipped[0].reason, "already leased");

  // Expired leases are ignored.
  assert.equal(allowedNow(ctx, "codex", Date.parse(first.allowance.until) + 1).length, 0);
});

test("IM-03: Windows lane matching ignores case in globs and paths", () => {
  assert.ok(globToRegExp("Lib/UI/*.mjs", true).test("lib/ui/chat.mjs"));
  assert.ok(globToRegExp("lib/ui/*.mjs", true).test("LIB/UI/CHAT.MJS"));
  assert.equal(globToRegExp("lib/ui/*.mjs", false).test("LIB/UI/CHAT.MJS"), false, "case-sensitive stays available");
  assert.equal(matches("LIB/LANES.MJS", ["lib/lanes.mjs"]), process.platform === "win32");
  const manifest = { agents: { workbuddy: { owns: ["lib/lanes.mjs"] } } };
  assert.deepEqual(ownerOf("LIB/LANES.MJS", manifest), process.platform === "win32" ? { agent: "workbuddy", shared: false } : null);
});
