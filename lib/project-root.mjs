/**
 * Which project does this process belong to, and where is its one mailbox?
 *
 * An IDE often works in its own git folder (a linked worktree). That folder
 * has its own copy of the team file, and reading that copy first gave the IDE
 * a private mailbox nobody else ever opened. The main folder comes first now.
 *
 * Only files are read, no git process: hooks run this before every edit.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { TEAM_FILE } from "./team.mjs";

const read = (file) => {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
};

/**
 * The git checkout around a path: `top` is the folder it is checked out in,
 * `main` the project's main folder. They differ in a linked worktree.
 */
export function gitHome(start) {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    const dot = join(dir, ".git");
    let kind = null;
    try {
      const s = statSync(dot);
      kind = s.isDirectory() ? "dir" : "file";
    } catch {}
    if (kind === "dir") return { top: dir, main: dir, gitDir: dot, linked: false };
    if (kind === "file") {
      const target = /^gitdir:\s*(.+)$/m.exec(read(dot) ?? "")?.[1];
      const gitDir = target ? resolve(dir, target.trim()) : null;
      const shared = gitDir ? read(join(gitDir, "commondir")) : null;
      // A submodule points into its parent's .git and shares nothing.
      if (!shared) return { top: dir, main: dir, gitDir: gitDir ?? dot, linked: false };
      const common = resolve(gitDir, shared);
      // A bare repository has no main folder; its parent holds the worktrees.
      return { top: dir, main: dirname(common), gitDir, linked: true, bare: basename(common) !== ".git" };
    }
    if (dirname(dir) === dir) return null;
  }
}

function lookIn(start) {
  const git = gitHome(start);
  const home = resolve(homedir());
  const folders = [
    ...(git?.linked ? [git.main] : []),
    start,
    ...(git ? [git.top, join(git.top, "thedelegator")] : []),
    // Teams that keep the team file in the folder that holds every worktree.
    dirname(start),
    ...(git ? [dirname(git.top), dirname(git.main)] : []),
  ];
  // A team file in the home folder would swallow every project below it.
  const dirs = [...new Set(folders)].filter((dir) => dir !== home || dir === start);
  const tried = dirs.flatMap((dir) => [join(dir, ".delegator", TEAM_FILE), join(dir, TEAM_FILE)]);
  const manifestPath = tried.find(existsSync) ?? null;
  if (!manifestPath) return { tried, git };
  const parent = dirname(manifestPath);
  const holder = basename(parent) === ".delegator" ? dirname(parent) : parent;
  const root = git && holder === join(git.top, "thedelegator") ? git.top : holder;
  return { tried, git, manifestPath, root };
}

/**
 * Find the project. `root` (the --root flag) or DELEGATOR_ROOT decide alone;
 * otherwise the current folder, then the folder Claude Code says it opened.
 * With nothing found, `root` is null: the caller refuses instead of making up
 * a team with a mailbox of its own.
 */
export function findProject({ cwd = process.cwd(), root = null, env = process.env } = {}) {
  const asked = root || env.DELEGATOR_ROOT || null;
  const starts = asked ? [asked] : [cwd, env.CLAUDE_PROJECT_DIR].filter(Boolean);
  const tried = [];
  for (const start of starts) {
    const found = lookIn(resolve(cwd, start));
    tried.push(...found.tried);
    if (found.root) return { ...found, tried, folder: found.git?.top ?? found.root };
  }
  return { root: null, manifestPath: null, git: null, folder: null, tried: [...new Set(tried)] };
}

/** What to tell somebody who isn't in a project. */
export function noProjectMessage({ tried = [] } = {}) {
  return [
    `This folder doesn't belong to a team: no ${TEAM_FILE} found.`,
    `Looked in:`,
    ...tried.map((file) => `  ${file}`),
    `Start it inside the project, or add --root=<project folder>. New project? Run "delegator init" there.`,
  ].join("\n");
}

/** `--root=<dir>` or `--root <dir>` anywhere in the arguments. */
export function rootFlag(argv = []) {
  const at = argv.findIndex((a) => a === "--root" || a.startsWith("--root="));
  if (at < 0) return null;
  const value = argv[at].includes("=") ? argv[at].slice("--root=".length) : argv[at + 1];
  return value && !value.startsWith("--") ? value : null;
}
