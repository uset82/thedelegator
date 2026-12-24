import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

const stat = path => lstatSync(path, { throwIfNoEntry: false });
const regular = file => {
  const info = stat(file);
  if (!info?.isFile() || info.size > 8192 || info.nlink !== 1)
    throw new Error("Invalid local worktree file: " + basename(file));
  return readFileSync(file, "utf8").trimEnd();
};
function directory(path) {
  if (!stat(path)?.isDirectory()) throw new Error("Invalid worktree directory: " + basename(path));
  return path;
}

// A local placement is independent of the reviewed ownership map. The marker
// can only select .worktrees directly under the primary Git checkout. It never
// supplies a path, an executable, a new agent, a new branch or any permissions.
export function resolveWorktree(repoRoot, manifest = {}, cfg = {}) {
  const name = cfg.worktree;
  if (!name || name === ".") return repoRoot;
  const parent = manifest.worktreeRoot ?? "..";
  const declared = resolve(repoRoot, parent, name);
  if (parent !== "..") return declared;
  const base = resolve(repoRoot, ".worktrees");
  const marker = join(base, "layout.json");
  if (!stat(marker)) return declared;
  directory(base);
  const layout = JSON.parse(regular(marker));
  if (!manifest.project || layout?.format !== "thedelegator.local-worktrees.v1" ||
      layout.project !== manifest.project || typeof cfg.branch !== "string" ||
      !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(name) || /[. ]$/.test(name))
    throw new Error("Invalid local worktree layout");
  const path = directory(join(base, name));
  const gitfile = join(path, ".git");
  const match = /^gitdir: ([^\r\n]+)$/.exec(regular(gitfile));
  if (!match) throw new Error("Invalid worktree Git pointer");
  const admin = resolve(path, match[1]);
  const registry = directory(join(directory(resolve(repoRoot, ".git")), "worktrees"));
  if (relative(registry, dirname(admin)) !== "") throw new Error("Foreign Git registry");
  directory(admin);
  const back = resolve(admin, regular(join(admin, "gitdir")));
  if (relative(gitfile, back) !== "" || realpathSync(back) !== realpathSync(gitfile) ||
      regular(join(admin, "HEAD")) !== "ref: refs/heads/" + cfg.branch)
    throw new Error("Worktree registration or branch mismatch for " + name);
  return path;
}
