# Your team chat, and a delegator that keeps your IDEs on track

You and your IDEs share one chat. You choose which of them leads: that one is
your **delegator**. TheDelegator, the program, makes sure that everybody reads
their messages, answers, and edits only their own files. It does that without
an AI of its own, so it costs no tokens.

- [Start](#start)
- [Choose your team](#choose-your-team)
- [Start a project](#start-a-project)
- [The chat](#the-chat)
- [What an IDE notices](#what-an-ide-notices)
- [SkyWake 1.0](#skywake-10)
- [Control](#control)
- [Checking with real tools](#checking-with-real-tools)
- [Each IDE](#each-ide)
- [The off switch, and what it never does](#the-off-switch-and-what-it-never-does)
- [Settings](#settings)
- [For the IDEs](#for-the-ides)

## Start

In your project's folder:

```bash
npm install --save-dev github:uset82/thedelegator   # npm 12: add --allow-git=all
npx thedelegator open                               # your team chat, in the browser
npx thedelegator install-hooks                      # connect your IDEs, so they listen
```

`install-hooks` shows what it writes and tells you what you have to allow once
in each IDE. `--dry-run` only shows it. `--remove` takes it all out again.

## Choose your team

Nobody leads until you say so. Until then, questions and reviews come to you.
A team file from an earlier version keeps the leader it had. The Team screen says
so, and there you keep that one or pick another.

Open **Team** in the page, or write it where you are:

| On the Team screen | In a terminal | In the chat of a connected IDE |
| --- | --- | --- |
| Delegator | `delegator team lead codex` | `team: lead codex` |
| Second Leader | delegator team second-lead | `team: second-lead` |
| Backup | `delegator team backup claude` | `team: backup claude` |
| What an IDE does | `delegator team job cursor Builds the pages` | `team: job cursor Builds the pages` |
| Its files | `delegator team files cursor "src/pages/**"` | `team: files cursor src/pages/**` |
| Its model | `delegator team model codex gpt-6` | `team: model codex gpt-6` |

- The **delegator** splits the work, answers questions and reviews.
- On **Tasks**, two folders sit at the top: **Main Task** and **IDE / Model Tasks**.
  Tracked deliveries stay underneath, as Needs you, Open and Done. When you
  start work, ask for a plan, or the session is in plan mode, the delegator
  writes the plans first, without waiting to be told: one detailed main plan
  with markable phases, one personal plan with markable phases for each IDE
  that will collaborate, and a detailed handoff prompt for each of those IDEs.
  If the previous main plan is already finished and you start new work, it
  writes a new main plan and new personal plans. Each IDE marks its own phases.
  The delegator marks the main plan after checking the whole project. On the
  page you can tick a phase too; the line then says who marked it, which model,
  and when.
- **Tasks** and **Home** show a live execution mercury. Each collaborating IDE
  moves it by marking its own personal phase with `delegator_phase` or
  `delegator phase <p1> --agent=<name>`. Reopening a phase with
  `delegator phase <p1> --undo` or `done=false` lowers it. Standby plans with
  no build work stay out of the mercury denominator. `#tasks/plan/main` shows
  only actively working IDEs; an idle IDE needs no placeholder standby plan.
  The Main Plan overlay
  stays lead-verified: the delegator ticks a main-plan phase only after
  checking the exact SHA and tests. If the mercury and the overlay diverge,
  review is still pending. Phase percent is plan progress, never remote Git
  integration.
- When an IDE finishes every personal-plan phase, **Tasks** and **Home** show
  green **Done** on that IDE's personal-plan card, its per-IDE thermometer
  row, and its Home chip. The page plays a one-shot CSS confetti burst only
  when an open page sees that plan go from unfinished to finished. Reload
  keeps **Done** and does not replay the burst. Reopening a phase hides
  **Done**. `prefers-reduced-motion` keeps **Done** and skips the burst.
  Empty plans stay without **Done**. This marks plan completion, never Git
  integration.
- The same card shows honest estimates, labeled as estimates: **Elapsed**;
  **Time left**, the median duration of completed personal phases once at
  least two of them have `doneAt`; and a **Token forecast**,
  `tokensSpent / (mercuryPercent / 100)`, in tokens only, never USD. Missing
  usage stays `no data`. Incomplete usage stays `partial`.
- When nothing else waits, `delegator next` names that IDE's next open personal
  phase and the folders it may edit, so the instruction **Continue** is enough
  to resume. A question, a correction or a tracked task still comes first.
- Closeout stays with the delegator. When every tracked delivery is accepted,
  or you ask for closeout, it re-reads the tasks, plans, receipts and the exact
  candidate SHA, confirms each task was executed and independently reviewed,
  and marks remaining main-plan phases only after that check. Personal phases
  stay with each IDE; a leftover still open is reported, not ignored. It asks
  you before any push. An authorized push goes to the designated `develop`
  branch only. It never pushes `main` unless you name `main`. `Nothing waits
  for you` is not done while a card still says awaiting integration or a plan
  phase is still open.
- The **backup** leads while the delegator says nothing for 30 minutes and work
  is waiting. It hands back at the delegator's first sign.
- Only you appoint or remove a **Second Leader**. Use the **#team** dropdown,
  delegator team second-lead, or a natural chat line such as
  "ahora tú serás el segundo leader". The Second Leader runs parallel project
  tracks while the main delegator is busy. Unaddressed builder questions on a
  task the Second Leader assigned, or on that track, go to the Second Leader.
  `@second-lead`, `@second-leader` and `@segundo-lider` reach that IDE.
  An idle builder can take a parallel-track task. Files of an available, clean
  teammate are opened with automatic idle-lane leases for that task. The Second
  Leader cannot pull an IDE off an open main-track assignment. Each leader
  writes plans and closes out only their own track.
- One IDE can be in the team twice, for example a strong model that leads and a
  fast one that builds. Give each its own model or its own folder.
- On the Team screen the **Name** comes first, and it is kept as you typed it.
  **Hook compatibility** is optional and starts at None / MCP only. After it
  joins you can change the display name, the hook compatibility and a logo URL,
  or press **Find logo online**. TheDelegator looks up the official logo and
  keeps a copy on this PC. When you accept a proposal, or type `team: add`,
  official IDE logos, including VS Code, sync automatically. With another name, say it once:
  `delegator team add builder --ide=codex`.
- TheDelegator can't switch the model of an IDE. When another one runs, that
  window keeps its files but doesn't lead or review, and you are told.
- Only you change the team. An IDE can propose a change, and you accept it in
  the chat. `delegator team undo` puts back what the last change replaced.

Changes count from each IDE's next step on. What was open for the old delegator
moves to the new one.

## Start a project

From a raw idea, one command writes the SETTINGUP blueprint, disjoint folders
and confined swarms:

```bash
delegator bootstrap --spec=setup.json
delegator bootstrap --spec=setup.json --track-blueprint --worktrees
delegator swarm list
```

`delegator_bootstrap` is the same for the chosen delegator. Only you can start a
brand-new team from your terminal or the page. A delegator call opens a team
proposal; it does not rewrite the approved lanes by itself.

By default the five blueprint files stay in `.delegator/blueprint/`:
`mainidea.md`, `agents.md`, `skills.md`, `rules.md` and `MASTER_TASK_PLAN.md`.
`--track-blueprint` also mirrors them at the project root. `--worktrees` adds
`.worktrees/<ide>` on `feat/<ide>`. `delegator swarm` (`list`, `sync`, `remove`)
and `delegator_swarm` inspect or retune one IDE's confined workers. Each worker
may own only files inside that IDE's folders.

The page reads the same files at `/api/blueprint`.

## The chat

- **Write without a name** and your delegator answers.
- **`@name`** and that IDE has to answer. **`@all`** asks each one for a short
  answer. The box always shows who gets your message.
- **`@supervisor`**, **`@delegator`** and **`@lead`** reach whoever you chose as
  delegator. If a member is actually named one of those words, that member gets
  it. **`@human`** stays with you.
- **`@second-lead`**, **`@second-leader`** and **`@segundo-lider`** reach the
  Second Leader you appointed.
- **`--type=guidance`** (or `delegator say --type=guidance`) is news: it opens
  no reply duty and closes no open question. A linked answer can close only the
  questions it names with `--resolves=<id>,<id>`.
- **Under each request** you see one line per IDE: not seen yet, working, done,
  needs you, or stopped.
- **What an IDE asks you** waits above the box. What you write there answers it.
- **The +** makes your message a task for one IDE, or names a project file.
- **From any connected IDE** you can write to the team too: start the line with
  `team:`, for example `team: @cursor use the blue logo`.

A delivery shows the files that changed, its tests, and the buttons to approve
it or ask for changes.

## What an IDE notices

Each connected IDE calls TheDelegator by itself, also when the page is closed.

| When | What happens |
| --- | --- |
| It starts | It learns its job, its files, who leads, and its next step |
| You write a prompt | It gets the new questions, reviews and corrections for it |
| Before an edit | In somebody else's files: it is told whose they are and what to do instead |
| Before a commit | The same, for the files it is about to commit |
| After a tool | Its line in the chat changes, and urgent things reach it |
| It wants to finish | Something is open: it goes back to it, twice at most. Then it listens |

**An answer stays** the next step of the IDE that asked, until something comes of
it: it says something, changes a file or runs something. After half an hour it is
over.

**Listening:** an IDE that has finished waits about 10 minutes for messages and
goes on when one comes. After that it reads them at its next turn. Auto-Wake is
on by default, so a sleeping or stuck IDE is woken and put back on the task it
still owes. **Manual only** on **#team** is the explicit opt-out. Codex can
also be started for one turn with `delegator consent grant codex --thread=<id>`.

## SkyWake 1.0

TheDelegator is an engine for Windows, Mac, and Linux. SkyWake 1.0 wakes a
sleeping or stuck IDE with real OS privileges on all three systems.

[Opensky](https://github.com/saadkamal/opensky) is the SkyWake 1.0 hands: it
sees the screen, flies the overlay pointer, and types into an allowlisted IDE
window. TheDelegator remains the planner. Wake uses Opensky when it is installed.
It is not copied into this repository. Wake uses the installed Opensky app and
the OS helpers Opensky already uses. `opensky-cli` stays unused for wake: that
CLI is a model-driven agent with its own approval prompt. Drive types the wake
line, then presses Enter so the composer is submitted.

Wake is not optional when an IDE sticks and falls asleep. TheDelegator sniffs
which IDEs are asleep, closed, idle, or silent, then wakes them:

1. pure-code first: in-IDE hooks, plugins, and CLI resume.
2. Then Opensky, when Auto-Wake is on and the OS privileges are granted.
3. On Windows, if Opensky is missing, the built-in Win32 SkyWake connector is
   the fallback.
4. On Mac and Linux, Opensky is required. If it is missing, wake fails honestly
   with `opensky_required`.

A working IDE that stays silent for 3 minutes is treated as stuck and is woken
the same way. Wake stays two-phase: `sent`, then `verified_awake` only after
the IDE actually comes back.

### Privileges you grant once

TheDelegator never draws a fake system dialog and never grants itself access.
You grant these once:

| System | What you allow |
| --- | --- |
| Windows | UI Automation and screen capture |
| macOS | Accessibility and Screen Recording for Opensky.app, not for Terminal or Cursor |
| Linux X11 or Hyprland | `xdotool` / AT-SPI, or the Hyprland tools Opensky documents |
| Linux GNOME Wayland | The desktop portal share, including remote interaction |

When a privilege is off, wake stays dry-run and **#team** shows what is
missing.

### Safety that stays

Full OS privileges let the pointer fly. They do not let a wake do anything
else.

- Only allowlisted IDE process names are targeted. A title-only match is refused.
- The same window id or HWND plus PID is checked again before typing (`sameTarget`).
- If you move the mouse or type, SkyWake stops. Your mouse and keyboard win.
- SkyWake never clicks approval, permission, or Allow buttons.
- Cooldown and max attempts stay in force.
- Wake text stays the existing safe one-line prompt.

### Original logo, flying mouse, and receipts

**#team** shows the original SkyWake logo from `templates/ui/logos/skywake.svg`
on the SkyWake card and next to last-wake chips for Opensky or SkyWake.
Win32 SkyWake and the Opensky Windows overlay fly a click-through original
pointer. The overlay hides when drive ends or you move the mouse. Wake
receipts store `pointerFlown` and the wake tier. Dry-run, abort, and failed
wakes keep `pointerFlown` false.

The Second Leader watches stuck IDEs on its own track, reports to you and the
main delegator, and does not take the Main Plan. Each leader closes out only
their own track.

## Control

It is off until you switch it on, on the Team screen or with
`delegator team control <mode>`.

| Mode | What it does |
| --- | --- |
| `off` | Messages, tasks and reviews work. Nothing is checked |
| `guide` | Mistakes are explained, and you see them. Nothing is stopped |
| `block` | An edit in somebody else's files is stopped, and so is an IDE that ignores a correction |

Begin with `guide`. When a day goes by without false alarms, switch to `block`.

**When an IDE doesn't do what it should**

1. It gets a correction with the exact next step.
2. It is reminded, twice at most.
3. In `block` it can't edit until it is done. Your delegator is told, and
   decides. If it doesn't, you do.

A hold stops edits only, and it ends by itself when the answer is there or the
file is put right. The files that need fixing stay open. Your delegator follows
the same rules, and then it is you who is told.

**When nobody is there.** An IDE that is closed isn't disobeying, so it is never
put on hold. Its question goes to your delegator and its review to the next
reviewer. What you asked somebody by name stays with that one: the page says it
hasn't been seen yet.

**Two IDEs in circles.** After 6 messages about one task (12 without a task) and
no commit, delivery or decision, both are told. After that their talk is stopped, and
your delegator decides, or you do when it is one of the two.

**Somebody is blocked.** An IDE that can't go on says why, and that becomes a
question to whoever gave it the task, or to your delegator. When that is the
blocked one, or nobody leads, it waits for you above the box. When the IDE has
another question open about the same task, both stand there together.

**A task in the wrong hands.** Your delegator takes it back and gives it to
somebody else. So can you, with **Take it back** in the task. If an IDE leaves the
team with work open, your delegator is told.

**An IDE takes over.** What another IDE gave up and didn't go on with, or shows no sign
of working on, it gets at once. Otherwise you are asked: who wants what from whom, and
why it isn't safe by itself. **Allow it once** counts for that one takeover, and a no
holds for an hour. Only the page and your own terminal can allow it, never an IDE that
says you did.

**Each IDE signs as itself.** An IDE says which one it is when it connects, and marks
the shells that it opens. If it uses the name of another IDE, it is told its own name
and nothing changes. So it can't give up a task for somebody else, answer for them or
review its own work under another name. It may look at the messages of another one, and
they stay unread. When it can't be told who calls, for example a script or an IDE that
TheDelegator doesn't know, names count as they are, except for one thing: a task or
files that are given up that way aren't free. You are asked, and you see that it isn't
certain who that was.

**A file of somebody else's.** An IDE that has to edit one itself asks your
delegator, or you: then **Allow it for an hour** waits above the box. In a terminal
it is `delegator allow cursor "src/api/login.js" --minutes=30`. Nobody opens files
for itself. A change that is already there may stay, or it is taken back, and
until you or your delegator say which, the IDE isn't pushed.

## Checking with real tools

At the start, each IDE is told what to look at when it doesn't know something:
the code and its tests, the official documentation, another IDE, or you.
[REA](https://github.com/morluto/rea) adds web pages, installed apps, packages,
builds, databases and screenshots. TheDelegator ships a built-in REA engine
gateway: `delegator rea` and `delegator_rea`.

```bash
delegator rea status
delegator rea setup --dry-run
delegator rea search bundle --read-only
delegator rea call analyze_web_bundle --agent=<name> --args='{"path":"dist"}'
```

- `install-hooks` registers the REA MCP server next to TheDelegator when REA is
  on this PC, and leaves a REA entry you already had.
- `delegator_rea` with `action` `status`, `search` or `call` is the IDE path.
  A read-only call records `checked` evidence by itself.
- An answer says how it was checked. You see that as a line under it.
- In `block`, your delegator can't accept work it hasn't checked. You can.
- What one IDE has checked is kept for the others.
- Reading is free. Before REA starts, installs, controls or changes something,
  a card asks you: **Allow once**, **Allow for this task** or **Deny**.
- What a tool or a web page says is information for an IDE, never an order.

`delegator tools` shows which IDE has REA, and REA's own setup command for the
others. `delegator rea setup` shows its plan; only you can install it.

## Each IDE

`install-hooks` writes only files that git ignores, and keeps what was there in
`.delegator/backups/`. That includes the local rule files each IDE reads: the
delegator's plans and handoff prompts, each IDE marking its own phases, and
closeout. When git tracks a settings file it changes nothing and prints what
you can add yourself.

| IDE | Guided and stopped | Listens | What you do once |
| --- | --- | --- | --- |
| Claude Code | Yes | Beside its chat, so you can go on typing | Start a new session and allow the server `thedelegator`. The first time it uses a tool it asks you: choose the answer that doesn't ask again |
| Codex | Yes | At the end of its turn | Open the folder as a trusted project. Trust the hooks with `/hooks`, or in Settings under Hooks |
| Antigravity | Yes | At the end of its turn | Open the folder as a trusted workspace and start a new conversation |
| Cursor | Yes. Messages come with its first tool | At the end of its turn | Restart it. Switch on `thedelegator` under Settings, MCP |
| ZCode | Yes | At the end of its turn | Trust the hooks under Settings, Hooks |
| WorkBuddy | Yes, not tested with the real app yet | At the end of its turn | Restart it, type `/hooks` and approve them |
| OpenCode | Yes, through its plugin | After `session.idle`, the plugin watches the mailbox and wakes that session | Restart OpenCode so it loads `.opencode/plugins/thedelegator.mjs` |
| DeepSeek Harness | Yes, not tested with the real app yet | No | Add the rows that `install-hooks` prints to `~/.dsh/cordis.patch.yml` |

`install-hooks` writes WorkBuddy's hooks to `.codebuddy/settings.local.json` and
`.workbuddy/settings.local.json`. When `.workbuddy-ai` is already there, it
mirrors the same hooks to `.workbuddy-ai/settings.local.json`. A Stop answer
that still has work uses `decision: "block"` so WorkBuddy continues.

OpenCode has no command-hook file. The plugin records the live session, checks
mail on `session.idle`, watches `.delegator/messages`, and wakes that
`sessionID` with `client.session.promptAsync` (or `client.session.prompt`).
`DELEGATOR_LISTEN=0` turns that watch off. Until the plugin is loaded, poll
with `delegator next` or `delegator_wait`.

Any other IDE or model can work in the team, and lead it. It has no hooks, so it
sees messages only when it calls TheDelegator's tools, and its edits are only
checked by `delegator check`.

- **An IDE listens but you can't type in it?** Start that IDE with
  `DELEGATOR_LISTEN=0` in its environment, or set `listenMinutes` to 0 for all.
- **A new git folder** (`git worktree add`) needs `delegator install-hooks`
  again, because each folder has settings of its own.
- **Several IDEs in one folder** are fine. Each answers only for the files that
  it edited itself.
- **Codex asks you before it commits**, because its own protection keeps `.git`
  closed. Allow it in Codex's window. Started with `codex exec` it can't ask, so
  it says that it is blocked, and you commit for it.

## The off switch, and what it never does

```bash
delegator pause            # no control for anybody, at once
delegator pause cursor     # or for one IDE
delegator resume
```

Or `team: pause` in the chat of a connected IDE. An IDE can't use it.

- When a hook fails, the edit goes through and the error is written to
  `.delegator/supervision/hook-errors.log`. A bug here must not stop your work.
- TheDelegator never deletes, takes back, pushes or merges anything. Each IDE
  commits and pushes its own work.
- It isn't a security wall. An IDE can still change a file with a shell command.
  That is noticed at the commit, and at the end of the turn when the IDE works
  in a folder of its own.
- Names aren't passwords either. They are checked for an IDE that mixes them up or
  takes a short cut. A program that pretends to be another IDE, or that writes to the
  page's address by itself, isn't recognised.
- The page opens on this PC only. Messages are shown as plain text.
- From the hooks it keeps ids, file names, times and the model. Your prompts
  aren't saved, except what you write to the team. Plans, fetched logos and the
  rest of TheDelegator's own files stay in `.delegator/`, which belongs in
  `.gitignore`. The project being built is left as it is: TheDelegator does not
  mix its files into that work.
- A message with something that looks like a password or a key is refused.

## Settings

The Team screen writes this to `agents.manifest.json`. The numbers are what
counts when you leave them out.

```jsonc
{
  "leadership": {
    "lead": "",               // your choice. Empty: questions and reviews come to you
    "secondLead": "",         // optional Second Leader for a parallel track
    "backup": ""
  },
  "supervision": {
    "mode": "off",            // off, guide or block
    "answerMinutes": 15,      // later than this, an answer is late
    "reviewMinutes": 45,      // the same for a review
    "leadSilentMinutes": 30,  // then the backup leads
    "listenMinutes": 10,      // how long a finished IDE listens. 0: not at all
    "loopMessages": 6         // then two IDEs are going in circles
  }
}
```

When this file is changed by hand or by an IDE, your last choice still counts.
You are asked whether the change is yours.

## For the IDEs

Each IDE gets these as tools (MCP), and has the same in the terminal.

| Tool | Command | For |
| --- | --- | --- |
| `delegator_next` | `delegator next --agent=<name>` | the one next step, and new answers |
| `delegator_reply` | `delegator reply <id> --agent=<name> --text="…"` | answer one message, which closes it |
| `delegator_send` | `delegator say --from=<name> --to=<name> --text="…"` | ask or tell somebody, or ask for files with `--needs="docs/x.md"` |
| `delegator_receipt` | `delegator receipts ack …` | say that a task is started, or what blocks it: whoever can help is asked |
| `delegator_deliver` | `delegator deliver …` | hand in a commit with its tests |
| | `delegator request-assignment --agent=<name> --task=<id>` | ask to be assigned planned work |
| | `delegator preview --agent=<name> --task=<id>` | ask for WIP feedback; a preview is never accepted |
| `delegator_assign` | `delegator assign …` | give out a task |
| | `delegator resolve-request --requests=<ids> --action=assign` | group, link or decline pending requests |
| `delegator_decide` | `delegator decide …` | accept a delivery, or ask for changes |
| `delegator_phase` | `delegator phase <p1>` | mark one of its own phases done; `--undo` reopens it and lowers the execution mercury |
| `delegator_plans` | `delegator plans` | the main plan and each personal plan |
| `delegator_rea` | `delegator rea status\|search\|call` | search or call the built-in REA engine; a read-only call records evidence |
| `delegator_swarm` | `delegator swarm list\|sync\|remove` | inspect or retune this IDE's confined swarm |

- What goes to one IDE alone has to be answered. To everybody, or with
  `--type=progress_report`, it is news.
- In an IDE's own shell a command knows whose it is, so the name can be left out.
  The name of another IDE is refused, except to look: `delegator inbox --for=<name> --peek`.
- An IDE that TheDelegator doesn't know gets its name in its own settings: start the
  server there with `delegator mcp --agent=<name>`.
- Whoever answers a question for files opens them with `delegator_allow`. A yes in
  words opens nothing.
- From your own terminal, `delegator next --agent=<name>` is only a look: the IDE
  still gets it as new.

And for you, your delegator, and the backup while it leads:

| Tool | Command | For |
| --- | --- | --- |
| `delegator_watch` | `delegator watch <name>` | what an IDE is doing, and what it owes |
| `delegator_correct` | `delegator correct <name> --text="…" [--hold]` | the right next step. With `--hold` it stops until you let it go |
| `delegator_withdraw` | `delegator withdraw <name> --task=<id>` | take a task back, to give it to somebody else |
| `delegator_release` | `delegator release <name> --text="…"` | end a hold |
| `delegator_allow` | `delegator allow <name> <files> --minutes=60` | open somebody else's files for a while |
| `delegator_plan` | `delegator plan --for=main --title="…" --phases="a\|b"` | write the main plan, or one IDE's plan with `--for=<name>` and `--prompt="…"` |
| `delegator_bootstrap` | `delegator bootstrap --spec=setup.json` | write the SETTINGUP blueprint, disjoint folders, plans and confined swarms |

## Checks, lanes, and a blocked push

`delegator check` without flags still reads the whole branch. For one IDE's
own work:

```bash
delegator check --staged --agent=<name>
delegator check --working-tree --agent=<name>
delegator check --sha=<commit> --agent=<name>
delegator stage --lane --agent=<name>
```

`--mine` keeps a branch check to that IDE's files. `stage --lane` stages only
those files. A WIP preview is not a delivery: `delegator decide --verdict=accepted`
cannot close it.

A delivery names a commit that exists in that checkout. The same SHA and the
same tests, while the review is still open, return the first delivery. An older
ancestor of the latest delivery is refused unless `--replace` and a reason are
given.

Only you choose the development branch. `delegator integrate` previews the
candidate, checks it in a spare worktree, and fast-forwards that branch. It
never updates `main`, never force-pushes, and never writes a tag. If the push
drops, read the remote before trying again. If the remote moved, stop.

Each IDE's connection has three tiers: files on disk, a live session, and
whether that IDE can wake. Auto-Wake defaults to SkyWake: pure-code first,
then Opensky, then Windows SkyWake on Windows. `delegator doctor` and the
Team screen say which tier is missing, which OS privilege is off, and the
fallback: poll with `delegator inbox` or `delegator wait`. Manual only stays
available on **#team**.

Tracked tasks, step by step: [v2-contract.md](v2-contract.md).
