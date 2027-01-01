/**
 * What would this command commit, and is all of it this IDE's own?
 *
 * Several IDEs often work in one folder, so `git add -A && git commit` by one
 * of them takes in what the others have half finished. A hook sees the command
 * before it runs; this works out which files it is about.
 *
 * When a command can't be read, nothing is said: the end of the turn looks again.
 */

import { execFileSync } from "node:child_process";
import { basename, join, resolve } from "node:path";
import { allowedNow, isAllowed, isPaused } from "./cases.mjs";
import { activeAskFirstLock, placeOf, realPath, samePlace, wrongFile, wrongFolder } from "./edit-rules.mjs";
import { findViolations } from "./lanes.mjs";
import { touched } from "./presence.mjs";
import { displayName, supervisionOf } from "./team.mjs";
import { checkAgentScope, diffNameStatusPaths, uncommittedFiles } from "./verifier.mjs";
import { way } from "./words.mjs";

// ── reading a command line ───────────────────────────────────────────────────

/** Long messages written in place: `$(cat <<'EOF' … EOF)` and PowerShell's @' … '@. Their text isn't a command. */
const withoutHereDocs = (line) =>
  line.replace(/\$\(\s*cat\s+<<-?\s*(["']?)(\w+)\1[\s\S]*?\n\s*\2\s*\)/g, "TEXT").replace(/@(["'])\r?\n[\s\S]*?\n\1@/g, '"TEXT"');

/** The simple commands in a line, each as its words. */
export function commandsIn(line) {
  const text = withoutHereDocs(String(line ?? ""));
  const all = [[]];
  let word = null;
  let quote = null;
  const end = () => {
    if (word !== null) all.at(-1).push(word);
    word = null;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && /["\\$`]/.test(text[i + 1] ?? "")) word += text[++i];
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= "";
    } else if (/[;&|\n]/.test(c)) {
      end();
      if (all.at(-1).length) all.push([]);
    } else if (/\s/.test(c)) end();
    // A backslash is part of a Windows path, unless it hides a space or a quote.
    else if (c === "\\" && /[\s"']/.test(text[i + 1] ?? "")) word = (word ?? "") + text[++i];
    else word = (word ?? "") + c;
  }
  end();
  return all.filter((words) => words.length);
}

/** Git Bash writes C:\x as /c/x. */
const folderFrom = (cwd, path) => resolve(cwd, process.platform === "win32" ? path.replace(/^\/([a-z])(?=\/|$)/i, "$1:/") : path);

/** `git -C dir -c a=b add x` → { folder, name: "add", args: ["x"] } */
function gitCommand(words, cwd) {
  const at = words.findIndex((w) => !/^\w+=/.test(w));
  if (at < 0 || !/^git(?:\.exe)?$/i.test(basename(words[at].replaceAll("\\", "/")))) return null;
  let folder = cwd;
  for (let i = at + 1; i < words.length; i++) {
    if (words[i] === "-C") folder = folderFrom(folder, words[++i] ?? ".");
    else if (words[i] === "-c") i++;
    else if (!words[i].startsWith("-")) return { folder, name: words[i], args: words.slice(i + 1) };
  }
  return null;
}

const TAKES_A_VALUE = new Set(["--message", "--file", "--author", "--date", "--template", "--fixup", "--squash", "--cleanup", "--trailer", "--reuse-message", "--reedit-message", "--pathspec-from-file"]);

/** The paths a git command names, and which of the `wanted` flags it has. */
function readArgs(args, wanted) {
  const paths = [];
  const flags = new Set();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      paths.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      if (wanted[a]) flags.add(wanted[a]);
      else if (TAKES_A_VALUE.has(a)) i++;
    } else if (/^-[A-Za-z]/.test(a)) {
      // `-am "text"`: letters can share one dash, and the last may need a value.
      for (let j = 1; j < a.length; j++) {
        if (wanted[`-${a[j]}`]) flags.add(wanted[`-${a[j]}`]);
        else if ("mFCct".includes(a[j])) {
          if (j === a.length - 1) i++;
          break;
        }
      }
    } else paths.push(a);
  }
  return { paths, flags };
}

const names = (args, cwd) => {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, timeout: 5000, maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).split("\0").filter(Boolean);
  } catch {
    return [];
  }
};

/** { folder, top, files } of the first commit in a line, files from the top of that checkout. Null without a commit. */
export function commitIn(line, cwd) {
  if (!/\bcommit\b/.test(line)) return null;
  let here = cwd;
  const added = [];
  for (const words of commandsIn(line)) {
    if (/^(?:cd|chdir|pushd|set-location|sl)$/i.test(words[0]) && words[1]) {
      here = folderFrom(here, words.slice(1).find((w) => !w.startsWith("-")) ?? ".");
      continue;
    }
    const git = gitCommand(words, here);
    if (!git) continue;
    if (git.name === "add" || git.name === "stage") {
      const { paths, flags } = readArgs(git.args, { "-A": "all", "--all": "all", "-u": "tracked", "--update": "tracked" });
      if (flags.has("tracked")) added.push(...(diffNameStatusPaths(["HEAD", ...(paths.length ? ["--", ...paths] : [])], git.folder) ?? []));
      else added.push(...(paths.length || flags.has("all") ? uncommittedFiles(git.folder, paths) : []));
    }
    if (git.name !== "commit") continue;
    const { paths, flags } = readArgs(git.args, { "-a": "all", "--all": "all", "-i": "too", "--include": "too" });
    const named = paths.length ? uncommittedFiles(git.folder, paths) : [];
    const only = paths.length && !flags.has("too");
    const files = only
      ? named
      : [
          ...(diffNameStatusPaths(["--cached"], git.folder) ?? []),
          ...added,
          ...named,
          ...(flags.has("all") ? (diffNameStatusPaths([], git.folder) ?? []) : []),
        ];
    const [top] = names(["rev-parse", "--show-toplevel"], git.folder);
    return top ? { folder: git.folder, top: top.trim(), files: [...new Set(files)] } : null;
  }
  return null;
}

// ── is it all its own? ───────────────────────────────────────────────────────

const shell = (path) => (/^[\w./@+-]+$/.test(path) ? path : `"${path}"`);

/** The same answer as judgeEdit, for the files a command would commit. Null when it commits nothing. */
export function judgeCommit({ repoRoot, storageDir = null, manifest = {}, agent, cwd = repoRoot, command = "", now = Date.now() }) {
  const ctx = { repoRoot, storageDir };
  const commit = commitIn(command, cwd);
  if (!commit) return null;
  const askLock = activeAskFirstLock({ repoRoot, storageDir, manifest, agent });
  if (askLock) {
    const baseAbout = { agent, manifest, repoRoot };
    const inProject = commit.files[0]
      ? placeOf(join(commit.top, commit.files[0]), baseAbout)
      : samePlace(realPath(commit.top), realPath(repoRoot)) || placeOf(commit.top, baseAbout);
    if (!inProject) return null;
    const text = 'Ask me first is waiting for the user\'s yes. Send your plan in chat and wait for approval before committing.';
    const targets = commit.files.length ? commit.files : ["."];
    return {
      ok: false,
      mode: "block",
      places: [],
      problems: targets.map((p) => ({ path: p, kind: "hold", askFirst: true, owner: null, text, how: null })),
    };
  }
  const { mode } = supervisionOf(manifest);
  if (mode === "off" || isPaused(ctx, agent)) return null;

  const show = (name) => displayName(name, manifest);
  const about = { agent, manifest, repoRoot, show, allowed: allowedNow(ctx, agent, now) };
  const notes = touched(ctx);
  const own = [];
  const problems = [];
  let place = null;
  for (const path of commit.files) {
    place = placeOf(join(commit.top, path), about);
    if (!place) return null; // another project
    const folder = wrongFolder(place, about);
    if (folder) return { ok: false, mode, places: [place], problems: [{ path: place.path, ...folder }] };
    let problem = wrongFile(place.path, about);
    if (!problem && place.main) {
      // Nobody's file, but somebody else is working on it.
      const by = notes.filter((t) => t.path === place.path).map((t) => t.agent);
      if (by.length && !by.includes(agent)) problem = { kind: "lane", owner: by[0], text: `${place.path} was changed by ${show(by[0])}, not by you.` };
    }
    if (problem) problems.push({ path: place.path, ...problem });
    else own.push(path);
  }

  // Rename-aware lane gate: both source and destination of a cross-owner
  // `git mv` must be inside this agent's lane. Same check as
  // checkAgentScope({ mode: "staged" }), so the hook and the CI gate agree.
  if (manifest.agents && Object.keys(manifest.agents).length) {
    const key = (p) => String(p).replaceAll("\\", "/").toLowerCase();
    const staged = checkAgentScope({
      agentName: agent,
      manifest,
      cwd: commit.folder,
      repoRoot,
      storageDir,
      now,
      allowed: about.allowed,
      mode: "staged",
    });
    const wouldCommit = findViolations(commit.files, agent, manifest);
    // `git commit -- <paths>` commits only those paths, leaving other staged
    // files untouched: judge staged violations only for paths in this commit.
    const committing = new Set(commit.files.map(key));
    const seen = new Set(problems.map((p) => key(p.path)));
    for (const v of [
      ...staged.violations.filter((x) => committing.has(key(x.path))),
      ...wouldCommit.violations,
    ]) {
      if (seen.has(key(v.path)) || isAllowed(about.allowed, v.path)) continue;
      seen.add(key(v.path));
      problems.push({
        path: v.path,
        kind: "lane",
        owner: v.agent,
        text: v.reserved
          ? `${v.path} is ${show(v.agent)}'s claim slot — you may only write your own.`
          : v.shared
            ? `${v.path} is SHARED, owned by ${v.agent ? show(v.agent) : "nobody yet: ask the user"}.`
            : `${v.path} is ${v.agent ? `${show(v.agent)}'s` : "nobody's"} file.`,
      });
    }
    for (let i = own.length - 1; i >= 0; i--) if (seen.has(key(own[i]))) own.splice(i, 1);
  }

  const how = own.length
    ? { how: null, shell: `git commit -m "…" -- ${own.slice(0, 8).map(shell).join(" ")}${own.length > 8 ? " …" : ""}` }
    : { how: way("delegator_next", { agent }, `next --agent=${agent}`) };
  return { ok: !problems.length, mode, places: [], problems: problems.map((p) => ({ ...p, ...how })) };
}
