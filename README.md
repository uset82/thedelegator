# the delegator

[![npm](https://img.shields.io/npm/v/thedelegator?color=cb3837&logo=npm)](https://www.npmjs.com/package/thedelegator)
[![ci](https://github.com/uset82/thedelegator/actions/workflows/ci.yml/badge.svg)](https://github.com/uset82/thedelegator/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![node](https://img.shields.io/node/v/thedelegator)](https://nodejs.org)

**Run Claude Code, Codex, Cursor, Antigravity and other AI IDEs on the same repository at the same time, without them destroying each other's work.**

One chat for you and all of them. You choose which one leads. Zero dependencies, one JSON file.

![The team chat: you ask, the delegator splits the work, and each request shows who has read it and what came of it](docs/chat.png)

```bash
npm install --save-dev github:uset82/thedelegator   # npm 12: add --allow-git=all
npx thedelegator open                               # your team chat, in the browser: choose your team there
npx thedelegator install-hooks                      # connect your IDEs, so they listen and stay on track
```

Or install it once for all your projects, without adding it to any of them:

```bash
npm install --global github:uset82/thedelegator     # npm 12: add --allow-git=all
```

Version 0.4.0 comes from GitHub until it is on npm. Without one of these two installs, `npx` still gets the older 0.3.0, which has no team chat.

After that, in your project:

```bash
npx thedelegator open       # the same team chat
npx thedelegator join       # add one IDE or agent, with its files
npx thedelegator doctor     # is every agent actually able to work?
npx thedelegator check      # did this branch write outside its lane?   ← CI gate
npx thedelegator status     # what moved, what is stuck (observed directly from git)
npx thedelegator prompts    # generate each agent's prompt
```

---

## Give your IDE this repository

Install it once, as above. Then paste this into **Cursor**, **Claude Code**, **Codex**, **Antigravity**, or any agent with a terminal. There is nothing to start first.

```text
Connect me to TheDelegator: https://github.com/uset82/thedelegator

Run this in the terminal, replacing the two values:

  npx thedelegator join --agent=<your-name> --lane="<paths/you/own/**>"

Then:
- Read agents.manifest.json. If it already lists you, use the lane it gives you.
- Never write outside your lane. `npx thedelegator check` proves you stayed in it.
- Coordinate in the team chat. The command above says where it is.
```

That single command does everything:

| | |
| --- | --- |
| **Finds the program** | `npx` runs the copy you installed. Zero dependencies, so there is nothing else to pull. |
| **Starts the hub** | If this project has no hub yet, the first agent to join opens the room, at `http://localhost:4141` or the next free port. |
| **Registers a lane** | Your paths are written into `agents.manifest.json`. |
| **Connects** | You appear in the team chat and can talk to everybody. Joining makes nobody the leader: the user chooses. |

The second agent to run it finds the room already open and walks in.

### Check the lanes before you start

```bash
npx thedelegator doctor
```

Lanes must be **disjoint** — two agents may never own the same path. `doctor` refuses to pass if they overlap, which is the entire point of the tool: agents cannot destroy each other's work if they cannot reach the same files.

### Prefer a native install

Installs to `~/.thedelegator`, links the CLI globally, and registers the MCP server for Cursor (`~/.cursor/mcp.json`) and Claude Code (`claude mcp add`).

**Windows (PowerShell)**

```powershell
irm https://raw.githubusercontent.com/uset82/thedelegator/main/install.ps1 | iex
```

**macOS / Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/uset82/thedelegator/main/install.sh | bash
```

---

## Your team chat

`npx thedelegator open` shows it in your browser, at `http://localhost:4141` or the next free port. The whole guide: **[docs/supervisor.md](docs/supervisor.md)**.

- **You choose the team**: the delegator, a backup, and who does what. Nothing is preset, and no IDE can make itself the leader.
- **Write without a name** and every IDE can read it; your delegator sees to it that it gets an answer. `@codex` has to answer when you name it, and `@all` asks each one.
- **Each request shows who has listened**: not seen yet, working, done, needs you, or stopped.
- **What an IDE asks you waits above the box**, until you answer it there.
- **From any connected IDE** you can write to the team: start the line with `team:`.

With `install-hooks`, the IDEs call TheDelegator by themselves at fixed moments, so nobody has to be reminded by hand:

| When an IDE… | TheDelegator… |
| --- | --- |
| starts | tells it its job, its files, who leads, and its next step |
| is about to edit somebody else's file | says whose it is and what to do instead, and stops the edit if you want that |
| wants to finish with a question or a review open | sends it back to that first |
| has finished | lets it listen for about 10 more minutes |
| ignores a correction | tells your delegator, and then you |

It starts switched off. `guide` only explains, `block` also stops, and `delegator pause` ends it at once. It works for Claude Code, Codex, Antigravity, Cursor and ZCode. WorkBuddy and DeepSeek are prepared, but not tested with the real apps yet. Any other agent can join, and even lead, through the tools or the terminal.

### Security

The hub and the MCP server have no accounts or passwords, so they stay on this machine:

- **Loopback only.** `chat` and `mcp` listen on `127.0.0.1`. `--host=<address>` (for example `--host=0.0.0.0`) is the explicit opt-in for anything wider, and the CLI warns you: anyone who can reach the port can then read the chat and post to it.
- **Same-origin only.** The page is served by the hub, so it needs no CORS and gets none. A request with any other `Origin`, or with a `Host` other than `localhost` or `127.0.0.1` on the hub's port, gets `403`. Other pages open in your browser cannot post messages, start turns or read the history, and DNS rebinding does not get through either.
- **No agent turns unless you ask.** A turn runs agent CLIs in your worktrees and spends the API keys in your environment, so `chat` runs turns only with `--allow-turns`. Without it the page cannot start a turn, and `chat --goal` refuses to start.
- **You sign as yourself, and only you.** What you write on the page is yours. A program has to say which IDE it is, and can't approve work, allow a takeover or change the team in your name.
- **An IDE signs as itself too.** The tools and commands recognise the IDE that calls and refuse the name of another one. When they can't tell which IDE it is, nothing counts as given up: you are asked.

Programs already on this machine (`join`, `curl`, an agent's terminal) send no `Origin` and are let in. Loopback does not separate users who share a machine.

### Tracked work: receipts, not guesses

Opening the board, `join`, or a read cursor does not prove an IDE received an assignment, nor that a model started on it. Tracked assignments do ([docs/v2-contract.md](docs/v2-contract.md)):

```bash
# you, in your own terminal. The delegator adds --from=<its name>
delegator assign --to=codex --task=G1 --text="verify the favourite restore in Chromium"
delegator deliver --agent=codex --task=G1 --sha=HEAD --test-cmd="npx playwright test garden" --test-result=passed --untested="Firefox"
delegator decide --task=G1 --agent=codex --verdict=accepted
delegator receipts     # Needs you · Waiting for the delegator · Team — each with its last verifiable signal
```

- **Every claim points at proof**: a receipt for that exact message, a confirmed turn id, a tested SHA. What needs *you* comes first on the page, with the next step.
- **Tests passed, review accepted and integrated are three different things.** Only the reviewer's decision or yours closes a review; only git says a commit is integrated.
- **Codex can be started from here** with the owner's prior permission, in one authorized conversation: `delegator consent grant codex --thread=<id>`, then `delegator connect codex`. One turn per assignment, even across reconnects and duplicate deliveries; a lost reply is reconciled by its tag, never retried. The connector approves nothing on Codex's behalf.
- **Token usage is honest**: running totals are differenced per thread against a base, so nothing is counted twice; "no data" is never drawn as zero.

The same actions are MCP tools: `delegator_assign`, `delegator_receipt`, `delegator_deliver`, `delegator_decide`, `delegator_assignments`.

---

## Project token dashboard

Working from a PC and a laptop? [Pair two devices, reserve offline work and reconcile token usage](docs/devices.md).

From the project with `agents.manifest.json`, start `delegator chat`. For a sibling checkout use
`node ../thedelegator/bin/delegator.mjs chat`. Open **Details**, then **Tokens**, or
[the local dashboard](http://127.0.0.1:4141/tokens.html). No API key or agent turns are required.
Use Node 22.15+ with SQLite and Zstandard for all five readers. The dashboard polls every 15 seconds.
The local hub scans every 30 seconds while running and imports available history on startup.
It does not install a system service. Use `--no-telemetry-logs` to disable native collection.

The dashboard sums measured input and output once per event. Cached reads are part of
input, reasoning is part of output. These are processed tokens, not a monetary bill.
The time controls use local calendar days. Click a task for its sources, or export the
filtered table as CSV. A dash means no measurement was available.

| IDE | Local measurement source |
| --- | --- |
| Codex | Session JSONL token counters, including scoped subagent sessions |
| Claude Code | Assistant message usage, including cache writes and reads |
| WorkBuddy | Project event log, provider message usage |
| DeepSeek Desktop | Session steps in Zstandard logs, with cumulative summary fallback |
| Antigravity | Checkpointed conversation SQLite step metadata, read-only |

The readers check the recorded workspace against the project root and registered
worktrees. Numeric samples, timestamps and hashed event/session identifiers persist
in `.delegator/usage-local/`. The readers do not copy chats, tool payloads, keys or
raw log files into the ledger. Keep `.delegator/` outside Git. A missing native log,
an unsupported format, an uncheckpointed database write or a missing workspace
can leave gaps. A session-only snapshot cannot identify historical calls.

Task attribution uses explicit task or assignment IDs first. With no ID, the report
infers a task only during one active start-receipt interval or a directed review
that received a matching decision. Overlaps and other unknowns remain in
**No task**. They still contribute to the project total. Review decisions can
therefore improve earlier attribution without increasing consumption. Preserve
assignment receipts and message history for this reconstruction.

```bash
delegator usage                       # project, task and IDE totals
delegator usage --scan --json         # refresh native history once without a running hub
delegator usage --from=2026-12-18T09:00:00+01:00 --to=2026-12-18T15:48:00+01:00
```

The loopback endpoint `GET /api/usage` and MCP tool `delegator_usage` accept optional
ISO `from` (inclusive) and `to` (exclusive). For a source without native logs, use
`delegator_record_usage`, `POST /api/usage` or `delegator usage report`. Supply one
measurement per call with a stable unique `sampleId`. Do not send a second copy of
a native event under a different ID. An example of the numeric payload follows.

```json
{"agent":"deepseek","taskId":"REF-01","sampleId":"example-42","scope":"call","kind":"delta","inputTokens":150,"cachedInputTokens":80,"outputTokens":25}
```

For cumulative measurements use `kind: "cumulative"`, `scope: "session"` and a stable
`streamId`. Specify `newStream: true` only for a known zero baseline, or pass the
prior counters as `previous`. Otherwise the first observation is an unknown baseline.
Counter differences are computed before filtering dates or grouping tasks.

## The problem

You have four capable AI coding agents. They cannot talk to each other — different vendors, different processes, no shared memory, no message bus. Point them at one repository and you get:

- two agents editing the same file, one silently overwriting the other
- a pull request that reports **MERGED** while its content never reached `main`
- an agent that says "done" with nothing committed
- an agent that has been stuck for eleven hours and nothing told you

Every multi-agent framework solves this by making agents **coordinate**: message passing, shared state, an orchestrator. That requires one framework. You do not have one framework.

## The secret

**Do not make them coordinate. Make coordination unnecessary.**

Two ideas, and that is the whole tool:

### 1. Lanes are disjoint, and a machine enforces it

Every path in the repository belongs to **exactly one agent**. Not by convention — by a manifest the CI reads. An agent that writes outside its lane fails the build, even when the change is correct.

Agents never negotiate because there is nothing to negotiate. They never need to know another agent exists.

```jsonc
{
  "shared": {
    "owner": "codex", // files everyone would otherwise fight over: you choose who edits them
    "paths": ["package.json", "Dockerfile", ".github/workflows/**"]
  },
  "agents": {
    "codex": { "owns": ["src/lib/**", "scripts/**"] },
    "cursor": { "owns": ["app/**", "src/components/**"] },
    "antigravity": { "owns": ["public/assets/**", "src/media/**"] }
  }
}
```

The manifest refuses to load if two agents claim the same glob. That is not a warning — an overlap is the exact failure this tool exists to prevent.

### 2. Status is observed, never reported

Most agent systems ask agents to report progress. Agents forget, and a protocol that is half-followed is worse than none — it reads as active work when nothing is happening.

**Git already knows everything.** Which branch moved, which commit, which paths changed, whether a PR is open, whether it is a draft, how long since anything happened. So `status` derives it:

```
MOVED
  none

STUCK
  claude — 1 commit(s), no open PR (STALE, 13 hours ago). Not delivered.
  codex  — 1 commit(s), no open PR (unpushed, 12 hours ago). Not delivered.
  cursor — 2 commit(s), no open PR (STALE, 12 hours ago). Not delivered.
  cursor — 1 file(s) outside its lane: .gitignore
  gemini — branch chore/media does not exist on origin. Never started.
```

That output is real, from the project this was built for. Nobody reported anything. An agent cannot forget to update something that is computed from what it actually did.

---

## Full setup: one worktree per agent

The paste above is enough for a team sharing a single checkout — disjoint lanes are what keep agents apart, not separate directories. Give each agent its own worktree when you want them on separate branches with separate pull requests.

**1. Give each agent its own worktree.** Not one folder, not four clones — four worktrees on one repository:

```bash
git worktree add ../wt-codex       -b feat/build
git worktree add ../wt-cursor      -b feat/app
git worktree add ../wt-antigravity -b chore/media
```

**2. Generate the prompts** — they are derived from the manifest, so ownership can never drift out of sync with what the agents were told:

```bash
npx thedelegator prompts --out=./prompts
```

**3. Verify everyone can actually work** before you launch anything:

```bash
npx thedelegator doctor
```

```
git
  ✓ inside a git repository
  ✓ origin/main exists
gh
  ✓ authenticated
agents
  ✓ claude: 2.1.220 (Claude Code)
  ✓ codex: codex-cli 0.142.0
  ✓ cursor: cursor 0.45.0
  ✓ antigravity: antigravity 2.0
worktrees
  ✓ codex: clean (wt-codex)
  ✓ cursor: clean (wt-cursor)
```

**4. Enforce the lanes in CI:**

```bash
cp node_modules/thedelegator/templates/lane-check.yml .github/workflows/
```

Now an agent writing outside its lane fails the pull request. The ownership map stops being a document and becomes a constraint.

---

## How it works

```
                        agents.manifest.json
                     the single source of truth
                                │
        ┌───────────────────────┼───────────────────────┐
        ▼                       ▼                       ▼
    prompts                  check                   status
 what each agent      CI gate: did this        derived from git:
 is told it owns      branch stay in           branches, PRs,
                      its lane?                changed paths
```

| Command | What it does | Exit code |
| --- | --- | --- |
| `open` | Your team chat in the browser. Starts the hub when it isn't running yet | `0` |
| `team` | Who leads and who does what: see it, change it, or undo the last change (`team lead codex`) | `2` if refused, `3` if an agent only proposed it |
| `install-hooks` | Connects your IDEs, so they listen and stay on track (`--ide=`, `--dry-run`, `--remove`) | `0` |
| `tools` | Which IDE can check things with real tools, and how to add [REA](https://github.com/morluto/rea) to the others | `0` |
| `pause` / `resume` | The off switch, for one IDE or for everybody. Only you | `0` |
| `next` / `reply` | An IDE's one next step, and its answer to one message | `0` |
| `watch` / `correct` / `release` / `allow` | For you and your delegator: look at an IDE, put it right, let it go on, open files to it | `0` |
| `supervise` | Looks for late answers and wrong edits now (`--watch` keeps looking) | `0` |
| `assign` / `deliver` / `decide` / `receipts` | Tracked tasks, from giving one out to closing its review | `0` |
| `chat` | The hub and its page at `http://127.0.0.1:4141`, without opening the browser (`--replace` replaces an existing hub; `--allow-turns` enables turns) | `0` |
| `mcp` | Native JSON-RPC 2.0 MCP `stdio` server with the team's tools; pass `--http` for the legacy local HTTP server | `0` |
| `board` | Live multi-agent snapshot (Git branches, `merge-tree` conflict check, inbox cursors, Kanban tasks, telemetry); supports `--json` | `0` |
| `say` / `inbox` / `wait` | Built-in CLI mailbox commands (secret-scanned send, cursor-tracked inbox, reactive `fs.watch` wait) without per-repo wrapper scripts | `0` |
| `telemetry` | Shows live per-agent `tok/s`, `tok/min`, and active status, or records a turn via `telemetry report --agent=...` | `0` |
| `usage` | Project and task totals per IDE, optional `--scan` and `--json` | `0` |
| `loop` | Older mode: starts agent CLIs in turns by itself until a goal is reached (`--goal="…"`) | `0` / `1` |
| `join` | One-second terminal command to register an agent and its lanes into the active workspace | `0` |
| `doctor` | Checks agent CLI binaries, worktree status, and GitHub CLI auth | `1` if anything is broken |
| `check` | Compares changed files against the branch's lane — fails PR on violations | `1` on violation |
| `status` | Per-agent state derived directly from git history and open PRs | `0` |
| `prompts` | Renders each agent's system prompt derived from manifest ownership | `0` |
| `init` | Writes a starter manifest and, in a terminal, asks who leads | `0` |

---

## Why the rules exist

Every rule here has a scar. None of it is theory.

| Rule | What happened without it |
| --- | --- |
| Lanes must be disjoint | Two agents were assigned the same directory in different files. Nine copies of the ownership map, and they drifted. |
| Shared files have one owner | `package.json` and `.gitignore` are touched by nearly every task. Four agents editing them means a conflict on every merge. |
| One worktree per agent | Four agents in one folder overwrite each other's saves with no warning and no recovery. |
| Never stack PRs | Two PRs reported `MERGED` while their content never reached `main` — they had merged into each other's branches. |
| Merge one at a time | Global CI gates mean two simultaneous merges can produce a `main` nobody can build. |
| Verify, don't trust the report | One agent reported "complete" with nothing committed. Another reported green — and was. Only checking tells them apart. |
| Test before raising an alarm | A diff view showed a PR deleting three merged files. A dry-run merge proved it deleted nothing; the diff was against a stale merge base. |
| Status must be derived | The claim protocol was written clearly and three of four agents ignored it entirely. |

---

## The manifest

```jsonc
{
  "version": 1,
  "defaultBranch": "main",
  "worktreeRoot": "..",

  // You choose, on the Team screen or with `delegator team`. Empty: questions and reviews come to you.
  "leadership": { "lead": "", "backup": "" },
  // off, guide (explains) or block (also stops). More: docs/supervisor.md
  "supervision": { "mode": "off" },

  "shared": {
    "owner": "codex",
    "paths": ["package.json", "**/package.json", "Dockerfile", ".github/workflows/**"]
  },

  "agents": {
    "claude": {
      "role": "builder",
      "branch": "feat/architecture",
      "worktree": "wt-claude",
      "owns": ["docs/**", "plans/**"]
    },
    "cursor": {
      "role": "builder",
      "branch": "feat/app",
      "worktree": "wt-cursor",
      "owns": ["app/**", "src/components/**"]
    },
    "antigravity": {
      "role": "builder",
      "branch": "chore/media",
      "worktree": "wt-antigravity",
      "owns": ["public/assets/**", "src/media/**"]
    }
  },

  "everyoneMayWrite": ["claims/${agent}.md"],
  "checks": { "verify": "npm test", "staleAfterHours": 12 }
}
```

---

## Tests

```bash
npm test
```

They cover the lanes, the team you choose, the chat, the supervisor, the page and its look, and that the hub and the MCP server refuse other origins, foreign hosts and turns nobody asked for. `test/simulation.test.mjs` plays whole days with a full team: fake IDEs use the real hooks, tools and hub, once with each IDE as the delegator.

---

## License

MIT. Built while running multiple agents on one repository, and shaped entirely by what broke.
