# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### SkyWake 2.0

SkyWake 2.0 is TheDelegator's own hands on Windows, Mac and Linux; nothing extra
is installed for it on Windows or on a Mac. Every IDE flies its own pointer,
with its name and colour, and your mouse, keyboard and front window stay yours.

- **Waking** goes through SkyWake first, for every IDE; code is only the reserve
  for a closed IDE window. Tries come after 1, 2, 5 and 10 minutes, then every
  15 minutes while the task is open; after three failed tries you get one plain
  warning. Awake only when the IDE read or answered.
- **A closed IDE is opened by itself**, behind your window, never one that is
  set to **Manual only**. After three failed tries in a row, an open question
  or a review goes to your delegator.
- **The Team page** shows whether SkyWake can fly here, who is flying and why,
  Stop and Stop all, each IDE's own SkyWake switch, wake-up choice, last wake
  and last flight, Wake now and Show me. "Manual only" stops waking; old wake
  receipts stay readable and show as SkyWake.
- **Each IDE's own hands:** look at a window, act by numbered controls; risky
  steps ask you first and some are never done. `delegator skywake look`, `act`,
  `stop` and `status` do the same for an IDE without tools.
- **Limits:** no IDE has been woken on a real Mac yet. The Mac hands passed
  their tests with real windows on GitHub's Mac, but animations are switched
  off there, so nobody has seen the pointer fly on a real Mac, and a Retina
  screen wasn't tried. The hands on Linux with X11 passed with real windows
  there too. GNOME and Hyprland were tried with simulated answers only, and the
  GNOME portal helper hasn't run against a real portal yet. WorkBuddy shows its
  chat box only when started with one option.

### The + menu

- **Files & folders** and **Project images** attach something from your project
  to a message. The IDE gets the exact path. Files with passwords or keys, such
  as `.env`, are never offered.
- **Ask me first:** the IDE sends you its plan and waits. You choose **Yes, go
  ahead**, **Stop here** or **Reply**. An IDE whose hook is connected can't edit
  or commit before your yes. The others are only told to wait, but they can't
  hand in their work before it.
- **Plugins & tools** shows what your IDEs can use here.

### One chat for you and your IDEs, and more

- **You are in the chat**, with your own name and picture. A line you write
  without a name can be read by every IDE, and your delegator owes the answer.
- **A Second Leader** you appoint runs a project of its own beside the main
  plan, on its own track, and writes its own plans.
- **Plans with phases to tick:** one main plan, and a personal plan with a
  handoff prompt for each IDE that collaborates.
- **A whole project from one idea:** `delegator bootstrap` writes the blueprint
  files, the folders each IDE owns and the workers inside them.
- **REA built in**, for checking with real tools: web pages, installed apps,
  packages, builds, databases and screenshots. `delegator rea` shows it and
  asks you before anything changes.

## [0.4.0] — 2026-12-25

The first version on npm with the team chat: one page where you write to your IDEs
and they answer, and where you choose which one leads.

### If you come from 0.3.0

- `init`, `doctor`, `check`, `status` and `prompts` still work, and your manifest
  works as it is. `check` gives the same answers with the same exit codes.
- **The lane check on GitHub works now.** If you copied `templates/lane-check.yml`,
  it failed every pull request, the good ones too. You don't have to change it: it
  fetches the newest version by itself, unless you pinned one.
- `prompts` writes a new text for each agent, and one for the leader too. Run it again.
- The new commands keep their files in `.delegator/`. Git leaves that folder out.
- To begin: `npx thedelegator open`, then `npx thedelegator install-hooks`.

### Added — one chat, the team you choose, and control (docs/supervisor.md)

- **You choose the delegator**, the backup and who does what: on the Team screen,
  with `delegator team`, or with `team: lead codex` in a connected IDE's chat.
  Nothing is preset. An IDE can only propose a change. Every change is announced
  and can be undone.
- **One chat for you and your IDEs** (`delegator open`). `@name` has to answer,
  `@all` asks each one, and without a name your delegator answers. Under each
  request the page shows who has seen it and what came of it. What an IDE asks you
  waits above the message box. Works offline, in light and dark, on narrow windows
  and with the keyboard.
- **The IDEs listen by themselves** (`delegator install-hooks`): Claude Code, Codex,
  Antigravity, Cursor and ZCode, and prepared but untested with the real apps,
  WorkBuddy and DeepSeek. They get their messages at each turn, can't forget an open
  question when they finish, and go on listening for about 10 minutes.
- **Any other IDE or agent can join** with one command (`delegator join`), or through
  the MCP server (`delegator mcp`). The first one to join opens the room.
- **A supervisor without AI tokens.** Late answers and reviews, edits in somebody
  else's files, the same task with two IDEs, and two IDEs in circles: a correction
  with the exact next step, two reminders, then a hold, then your delegator, then you.
  `off` by default, `guide` explains, `block` stops. `delegator pause` ends it at once.
- **Check before guessing.** Answers, deliveries and reviews say how they were
  checked. In `block` the delegator can't accept work it hasn't checked. With REA
  installed, its reading tools are free and the ones that start or change something
  ask you first. `delegator tools` shows who has it.
- For IDEs: `delegator_next`, `delegator_reply`, and for the one who leads
  `delegator_watch`, `delegator_correct`, `delegator_release`, `delegator_allow`,
  with the same commands in the terminal.

### Added — tracked work (docs/v2-contract.md)

- **Assignment receipts.** `delegator assign` (or the MCP tool `delegator_assign`)
  creates an assignment tied to one message. Each step after it — received,
  queued, start requested, started (by whom confirmed), delivered on a SHA,
  decided — is an event in `.delegator/receipts/`, one exclusively created file
  per event: repeating one changes nothing, from any process, and a reconnect
  replays them.
- **Delivery and review close on an exact commit.** `delegator deliver` names the
  tested SHA, the command, its result and what was not tested; `delegator decide`
  binds to that delivery. Tests passed, review accepted and integrated (asked of
  git) are reported separately. An agent's decision on its own delivery never counts.
- **Codex auto-start, with the owner's permission.** `delegator consent grant codex
  --thread=<id>` and `delegator connect codex` start each new assignment as one turn
  in that conversation through the Codex App Server. Two instances or a duplicate
  delivery cannot start a second turn; a lost reply is matched to the original turn
  by its tag, or handed to the owner. Pause or revoke stops new turns. The connector
  declines every approval Codex asks for.
- `delegator receipts` lists what waits for you (with the next step), what waits for
  the lead, and what is in progress, each with its last verifiable signal.

### Added — tokens, two PCs and hand-overs

- **Tokens per task and IDE**: `delegator usage`, and **Tokens** in Details, at
  `/tokens.html`: who used how many, for which task, in the last days or on one PC,
  and which numbers are estimated or missing. The hub reads the logs your IDEs keep on
  this PC and saves only numbers, never your chats. Nothing is counted twice, and "no
  data" is never drawn as zero. `--no-telemetry-logs` turns it off.
- **Two PCs** (`delegator device`, docs/devices.md): pair them, reserve separate tasks,
  go on without a connection and bring the results together later. Needs Node 22.15.
- **Hand-overs**: `delegator checkpoint`, `recover`, `reassign` and `transfer-lead` pass
  a task or the shared files to another IDE, so that two never own the same files.
  While the other one may still be at work, you are asked first.
- A project can have a report of its own, `lib/report.local.mjs`. Git and the npm
  package leave it out.

### Added — small things

- `delegator --version`, and the address of the guides in `delegator --help`.
- The command has the name of the package too: `thedelegator` and `delegator` are the same.

### Changed

- The starter manifest names no leader. Until you choose one, questions and reviews
  come to you. A manifest that names one keeps it until you choose.
- `status` lists the open questions and reviews under NEEDS YOU.

### Fixed

- `check` didn't know whose pull request it was on GitHub, because git has no branch
  there. It reads the name that GitHub gives.
- `--help` after a command explains it instead of running it: `init --help` wrote a
  manifest.
- `init` shows where the example for GitHub really is.

### Security

- The hub and the MCP server have no accounts, so they stay on this PC: they listen on
  `127.0.0.1`, answer only their own page and programs on this PC, and start no agent
  turns unless you add `--allow-turns`. `--host=<address>` opens them, with a warning.
- Changed files such as `.env` or private keys are listed on the page but never shown.
- What only you decide (the team, permissions, takeovers, the off switch) is refused in
  the shells that IDEs mark as their agents', and each use of the off switch shows in
  the chat. An IDE signs as itself: the name of another one is refused.

### If you ran it from GitHub before

None of this was ever on npm. It matters only if you have a copy from the repository
that is older than this version.

- **Security: update.** The hub and the MCP server listened on every network interface
  and answered any web page. The local network could reach them, and any page open in
  your browser could post as you, start agent turns that spend API keys, clear the
  history, rewrite the manifest, and read the history and the diff. DNS rebinding
  reached them as well.
- Security: an IDE could take over a task or the shared files, close a review or cancel
  a task in your name, or do it in the name of another IDE. Only your click on the page
  or your own terminal counts now, each yes is good for one takeover, and when it can't
  be told who calls, nothing counts as given up. What an IDE gave up also stayed free
  for the others after it went on with it.
- Security: `.delegator/` with the messages wasn't left out of git, unless your project
  did it. The next `git add .` took it along.
- **Breaking:** `chat --goal=…` needs `--allow-turns`.
- Changed: the page at `/` is the team chat. The former console is **Details**, at
  `/index.html`: the board, all messages, the plan and the measured numbers. Its
  message box is gone, because the chat is the one place to write.
- Changed: joining as `architect` no longer makes an IDE the leader, and joining again
  keeps the role and the files you set.
- Changed: a program that posts to the hub signs with a name of the team. Unknown
  senders and receivers are refused with the list of valid names.
- Changed: `join` goes to the hub of its own project. It always went to port 4141, and
  with two projects on one PC it was written into the wrong team.
- Changed: IDEs are told to run `npx thedelegator`. Where it isn't installed,
  `npx delegator` fetches somebody else's package.
- Fixed: an IDE in its own git folder used a private mailbox that nobody else read. All
  folders of a project share one now, and outside a project the tools say so instead of
  starting a new one.
- Fixed: a review could go to its own author, one decision closed all reviews of an
  author, one that named no task reopened every open delivery of its receiver, and a
  "rework" sent with `delegator_send` was filed as accepted.
- Fixed: any message to everyone counted as the answer to a question. Now only a reply
  from the one who was asked closes it.
- Fixed: approving and assigning on the page is tracked, and signed by you instead of
  the lead. An approved review was shown as merged: it is `accepted` now, and `merged`
  comes from git or an explicit update.
- Fixed: messages were marked as read without being read, also by `delegator_wait` and
  by inbox reads past their limit.
- Fixed: task ids such as `PLAN-08` weren't recognised, a checkpoint set the task back
  to "assigned", and the check of uncommitted files read `README.md` as `EADME.md`.
- Fixed: two messages of one process in the same millisecond could change places, and
  the console connected only when the first message arrived.
- Fixed: the console drew `0 tok/s` when no IDE reports tokens, and at phone width its
  roster left no room for the rest.
- Fixed: the installers registered Claude Code in a file it doesn't read.

## [0.3.0] — 2026-08-02

Ships everything in 0.2.0 as well — see below — because 0.2.0 was tagged in the
repository but never reached npm. Anyone still on 0.1.0 is getting a lane gate
with four holes in it, and should upgrade straight to this.

### Added

- **`doctor` now checks the agents themselves.** It verified git, worktrees and
  lanes, then printed "Ready. Every agent can work." without ever establishing
  that the agents existed. A manifest can hand gemini a lane on a machine with
  no gemini installed, and nothing said so — the same false green the lane
  checks used to give.

  Declare a command per agent, as `"tool": "codex"` or
  `"tool": { "cmd": "cursor", "args": ["--version"] }`. `doctor` resolves it on
  PATH, runs it, and reports what came back. Two failure modes are distinguished:
  not installed at all, versus installed but not answering.

  Nothing is hardcoded to a vendor — the manifest names the command, so an agent
  this code has never heard of works without a change here. Agents with no
  `tool` are skipped, so existing manifests are unaffected.

- `tool` declared for all four agents in the starter template and the portfolio
  example.

## [0.2.0] — 2026-08-01

**Never published to npm.** It landed on `main`, an expired auth token stopped
the release, and its contents went out in 0.3.0 instead. Kept here because the
commits are real history; do not go looking for it on the registry.

Four defects in the lane gate itself. Every one of them let a branch through
that should have been stopped, which is the only failure mode that matters in a
tool whose entire job is stopping branches.

Anyone on 0.1.0 should upgrade: that version reports overlapping lanes as
"verified disjoint".

### Fixed

- **Overlapping lanes were accepted whenever the glob strings differed.**
  `assertDisjoint` compared patterns with `===`, so `src/**` and `src/lib/**`
  passed as disjoint while owning the same files. Which agent won a contested
  path came down to the order agents appeared in the JSON — reordering the
  manifest reassigned ownership. `doctor` printed "lanes verified disjoint"
  over the top of it. Overlap is now decided segment by segment, with `**`
  standing for zero or more segments.

- **An agent could overwrite another agent's claim slot with CI green.**
  `everyoneMayWrite: ["claims/${agent}.md"]` scoped writes to self, but nothing
  *owned* `claims/**`, so another agent's slot fell through as "unclaimed" — a
  warning `check` does not fail on. A `${agent}` slot now belongs to its agent,
  and is checked before lanes, so it outranks a glob that merely covers the
  directory it sits in.

- **`status` reported branches as "unpushed" when they were on origin.** That
  line is only reachable after `origin/<branch>` resolves. What is missing in
  that state is the pull request, not the push, so it now says so.

- **`status` and `check` could disagree.** `status` computed lane strays with
  its own inline rule instead of `findViolations`, and so missed the claim-slot
  leak above. Both now apply one rule.

- The "no manifest found" error listed the same candidate path twice whenever
  the working directory was the repository root.

### Changed

- A claim slot now belongs to its agent even against the agent that owns the
  surrounding directory. In `examples/portfolio.manifest.json`, claude owns
  `updates/**` and could previously rewrite any agent's claim file; it no longer
  can. This is the one deliberate behaviour change, rather than a bug fix.

- Overlap detection is conservative by design: it proves two lanes are disjoint
  or reports an overlap. A false alarm costs one manifest edit; a miss hands two
  agents the same file. Sibling lanes in real manifests are unaffected —
  `src/lib/**` vs `src/api/**`, `scripts/brain-*.ts` vs `scripts/deploy-*.ts`,
  and `*-register.json` vs `*-inventory.json` all still read as disjoint.

### Added

- `globsOverlap` and `reservedSlotOwner` are exported from `lib/lanes.mjs`.
- Tests: 18 total, including one regression test per defect above and a case
  asserting that declaration order cannot change an overlap verdict.
- `prepublishOnly` runs the test suite, so a red tree cannot be published.

## [0.1.0] — 2026-08-01

Initial release. `init`, `doctor`, `check`, `status` and `prompts`, disjoint
lanes enforced in CI, and status derived from git rather than self-reported.

[Unreleased]: https://github.com/uset82/thedelegator/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/uset82/thedelegator/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/uset82/thedelegator/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/uset82/thedelegator/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/uset82/thedelegator/releases/tag/v0.1.0
