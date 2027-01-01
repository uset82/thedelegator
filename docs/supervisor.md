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
- [SkyWake 2.0](#skywake-20)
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

## 2-Tier Hybrid Test-First Gate

Update 21 checks work before it spends review tokens.

- **Tier 0** is a 0-token isolated gate on the delivered SHA and its tests.
- **Tier 1** is human Ship-or-Review. A green Tier 1 delivery waits for you.
  It does not wake Claude or another LLM reviewer unless you asked for one.
- **Tier 2** still needs mandatory independent review.

Keep the three separate greens: tests passed, review accepted, git integrated.
Zero self-approval: nobody accepts their own delivery.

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

Update 19 puts the human in the chat.

- **Write without a name** and every IDE can read it. Your delegator owes the answer.
- **`@name`** and that IDE has to answer. **`@all`** asks each one for a short
  answer. The box always shows who gets your message.
- **`@supervisor`**, **`@delegator`** and **`@lead`** reach whoever you chose as
  delegator. If a member is actually named one of those words, that member gets
  it. **`@human`**, **`@you`**, **`@user`**, **`@owner`**, and the configured human name stay with you. An IDE can write `@` plus that name, or `delegator say --to=` that name, and the duty is yours. Nobody signs as you.
- **`#chat/human`** (`chat:human`) opens **Everyone**. An IDE writing there
  still addresses you. You writing there reach the IDEs you name, or every IDE
  can read it when you name nobody, and the delegator owes the answer. Private
  IDE chats stay as they were.
- An IDE that finished its turn reads the next line in the Delegator chat.
- **`@second-lead`**, **`@second-leader`** and **`@segundo-lider`** reach the
  Second Leader you appointed.
- **`--type=guidance`** (or `delegator say --type=guidance`) is news: it opens
  no reply duty and closes no open question. A linked answer can close only the
  questions it names with `--resolves=<id>,<id>`.
- **Under each request** you see one line per IDE: not seen yet, working, done,
  needs you, or stopped.
- **What an IDE asks you** waits above the box. What you write there answers it.
- **From any connected IDE** you can write to the team too: start the line with
  `team:`, for example `team: @cursor use the blue logo`.

A delivery shows the files that changed, its tests, and the buttons to approve
it or ask for changes.

### The + menu

Open **+** beside the message box to make a task for one IDE or choose an option.

- **Files & folders** uses exact paths from Git. Attachments share
  metadata only and grant no edit rights.
- **Project images** previews raster images up to 5 MB. The same-origin
  preview loads from the project page's own server.
- **Plugins & tools** shows a read-only list of connections.
- **Ask me first** works with one IDE at a time. Open its private chat or
  name it in Everyone. The IDE sends a plan card before editing. Choose
  **Yes, go ahead** on the card or reply directly to it with a plain
  `yes` to approve. Give feedback to request a revised plan. **Stop here**
  withdraws a task or cancels a chat request.

Connected hooks can block edits and commits until you approve. For IDEs
without hooks or with checks paused, the chat instruction alone cannot
prevent local changes. Their work can't be handed in before your yes.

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

## SkyWake 2.0

SkyWake 2.0 is TheDelegator's own pair of hands on Windows, Mac and Linux.
Nothing extra is installed for it on Windows or on a Mac: PowerShell 5 and UI
Automation come with Windows, and `osascript` comes with macOS. Every IDE has a
pointer of its own, with its name and colour, for example "OpenCode → Edge".
Several can fly at once. Your mouse, keyboard and front window stay yours.
Waking is the one exception: the `front` way brings the sleeping IDE's window to
the front for one step and gives the front back. The mouse never moves. If you
work in the same window, SkyWake stops there and answers `user_active`.

The agreement between all parts is [skywake.md](skywake.md). This page is what
you use and see.

### Three ways into a window

- `own`: our own hand. On Windows, messages to that window only. On a Mac,
  events for that one app. On Linux X11, a second pointer and keyboard of our
  own. The real mouse and keyboard are not used.
- `direct`: the accessibility service does it. UI Automation on Windows,
  Accessibility on a Mac, AT-SPI on Linux. It presses, fills, scrolls and reads
  back.
- `front`: only for waking. SkyWake waits until you pause, brings the window to
  the front for one step, and gives the front back. On GNOME it goes through
  the desktop portal.

`delegator skywake status` shows the ways in their order for this PC. On
Windows it is `own`, `direct`, `front`. On a Mac and on Linux X11 it is
`direct`, `own`, `front`. GNOME and Hyprland have no `own`. The helper tries
the ways in that order, checks the result, and says which one worked. If none
does, the answer is `no_way`, and nothing was touched. On Windows `direct` also
waits for your pause, because UI Automation can bring a window to the front for
a moment.

### Waking a sleeping IDE

An IDE that is listening reads its messages by itself and is not woken. An IDE
that is idle or stuck with work still open is woken, unless you chose **Manual
only**. SkyWake opens a closed IDE by itself, behind the user's window, at most
once in 15 minutes, and never one that is set to Manual only. A working IDE
that has been silent for 3 minutes counts as stuck. A
running tool gets 15 minutes first, because hooks speak only at the edges of a
tool. After 15 minutes without a sign of life, SkyWake writes the wake line
even if the window still shows a Stop button; if the IDE is really working, the
line waits in its queue.

On the Team page each IDE has a **Wake-up** choice:

- **SkyWake** (the default): SkyWake is tried first; code is the reserve for a
  closed window.
- **Code only**: never touches a window. The IDE's own hooks or command line
  start the turn.
- **Manual only**: nobody wakes it. **Show me** stays; **Wake now** is hidden.

SkyWake normally wakes Codex through its window like the other IDEs. If the
window is closed or you chose **Code only**, Codex can use its own connection
as a fallback only if you granted permission to start it for this project.
Without that permission, nothing starts and the result is `window_closed`.
For every IDE, if its window is there but SkyWake can't work in it, no hidden
copy is started. OpenCode's own
local server can take the line directly, because it reaches the visible window.

The wake line is one fixed text: ASCII, at most 260 characters, never a secret.
`[TheDelegator] Wake up <name>: resume <task>. Call delegator_next with agent
"<name>" and handle your next step.` Before typing, SkyWake looks at the IDE's
chat box:

- Text in the box that is not its own grey hint, and is not a line of ours, is
  your half-written text. Nothing is typed: `draft_waiting`. Send it or clear
  the box.
- A line of ours from an earlier try stands in the box? Its Send button is
  pressed, and nothing is typed again.
- A Stop button beside the box means the IDE is working: `busy`, and nothing is
  typed. The line waits in its queue.

A wake counts as sent only when the line has left the chat box. It counts as
`verified_awake` only when the IDE read that task (`delegator_next` showed it),
confirmed it with a receipt, or answered it after the wake. Coming online, or
any other sign of life, does not count.

Tries come after 1, 2, 5 and 10 minutes, then every 15 minutes while the task
is open. The schedule lives in the wake record, so a restart of the hub goes on
where it stopped. A reason that does not count as a failed try has its own
wait: `screen_locked` after 5 minutes, `user_active` after 1 minute, `busy` and
`draft_waiting` after 2 minutes; the other non-counting reasons after 2 minutes
too.

After 3 failed tries in a row, the delegator takes over a public question or
review once. SkyWake stops calling that IDE for it. A private question stays
in its private chat. Assigned work stays with the IDE. You get one warning
in the chat for that task. An already answered step waits for a new sign of
life without warning you.

If an IDE is waiting for you to answer a question in its window (`asks`),
you get a warning after 5 minutes. For other reasons that don't count as
failed tries, except `out`, the warning comes after 30 minutes. An IDE that is
out is different: your delegator is told at once (see "Reasons, and what
helps"). An IDE that was awake and is silent again for 10 minutes while the
task is open is woken again, with a fresh sequence.

### Your IDE's own SkyWake

Every IDE can use the same hands for work outside its own window. It looks at a
window, then acts by the numbers of the last look. There are two tools for the
Delegator's IDE connection, `delegator_skywake_look` and
`delegator_skywake_act`, and one command for an IDE without tools:

```text
delegator skywake look [window]
delegator skywake act click 3 --why="save the form"
delegator skywake act type 1 "a@example.com" --why="fill in the form" [--clear] [--enter]
delegator skywake act press tab --why="move on"      act scroll down --why="show more"
delegator skywake act open msedge https://example.com/form --why="open the form"
delegator skywake stop
delegator skywake status
```

`look` lists the open windows. With a window it numbers its controls: the
page's own controls first, then the browser's. Each line says when a control
asks you first or is never touched. A box without a name is not listed. `act`
does up to five steps and stops at the first surprise. It looks again before
every further step, and gives a fresh look with what is new in the window.
`open` is a call of its own, and a browser opens a page in its own window.

**Go, ask, never.** Everything else goes. **Ask** waits for your click on the
question card in the chat (Allow once, Allow for this task, Deny): delete,
send, publish, buy, install, sign in, and every control without a name. Also
"OK" in a window that is about one of those, fields for money or identity, the
settings of the computer, files outside the project and files that run.
**Never**: TheDelegator's own page (the ports 4141 to 4160 are closed as a
whole), permission prompts and every Allow button, windows of IDEs (except
waking), terminals and every other place where commands are typed, password
managers, password fields, and texts with a password or key in them.

Nothing is done before you answer, not even the harmless steps of that call.
Only one risky step fits into a call. "Allow once" holds for the same steps with
the same texts in a window with the same title. When the IDE's SkyWake is
switched off, the answer is `denied`.

**Stop.** On the Team page every flight has a Stop button, and Stop all when
two or more are in the air. `delegator skywake stop` stops the IDE's own flight.
A flight ends by itself after a minute and a half without a step. One IDE has
one flight, and two IDEs never fly in the same window.

**The switch for each IDE.** On the Team page, under each IDE, **Own SkyWake**
is on by default. On: "May work in other programs on its own. Risky steps ask
you first." Off: "Stays inside its own window." It is separate from the wake-up
choice: **Manual only** stops waking; this switch stops the IDE's own flights.
What an IDE sees through SkyWake goes to that IDE's AI provider. The Team page
says so.

**The Team page.** The SkyWake 2.0 card says whether SkyWake can fly on this PC,
or what is missing and what to run. "In the air now" lists each flight with its
pointer colour, where it flies, why, since when, and Stop. Each IDE shows its
wake-up choice, the Own SkyWake switch, its last wake and its last flight.
**Wake now** wakes it. **Show me** only flies the pointer; it touches nothing.
While either runs, its button says "Flying..." and can't be pressed again. The
toast after Show me follows the answer: it says "is flying its pointer" only
when `flew` or `pointerFlown` is true; otherwise it shows the hub's detail (for
example that animations are off), or that it got there without a pointer. The
original SkyWake mark, `templates/ui/logos/skywake.svg`, stands on the card and
beside a last wake only when the pointer really flew (`pointerFlown` in the wake
receipt). Old wake receipts stay readable and show as SkyWake.

### What you allow once on each system

SkyWake never grants itself access, draws a system dialog or installs anything.
You allow these once:

| System | What you allow once |
| --- | --- |
| Windows | Nothing extra. PowerShell 5 and UI Automation come with Windows. |
| macOS | Nothing extra to install: `osascript` comes with macOS. In System Settings, Privacy & Security, Accessibility, switch on the app that runs the hub. A picture of a window needs Screen Recording; waking and acting do not. |
| Linux X11 | The accessibility service (AT-SPI), `python3-xlib`, and `xdotool` for the `front` way. |
| Linux Hyprland | AT-SPI, `hyprctl` and `wtype`. |
| Linux GNOME Wayland | AT-SPI, `python3-dbus` and GNOME's desktop portal. GNOME asks you once through the portal to allow keyboard control; the permission is remembered in the project's `.delegator/supervision/wake-meta/`. There is no `own` way. |
| Other Wayland | AT-SPI only, for the `direct` way. |

When something is off, `delegator skywake status` and the Team page name it and
say what helps. A locked screen is no failed try: SkyWake tries again when the
screen is unlocked.

### Reasons, and what helps

These are the words in an answer, on a last-wake line and on the Team page.
Which reasons count as a failed try is in [skywake.md](skywake.md), "The
reasons".

| Reason | What it means | What helps |
| --- | --- | --- |
| `window_closed` | Its window isn't open. | Open its window. |
| `screen_locked` | The screen is locked. | Unlock the screen. It goes on by itself then. |
| `not_allowed` | This computer doesn't let SkyWake do that. | Run “delegator skywake status”: it names the switch or the program that is missing. |
| `user_active` | You are working in that window. | Nothing. It waits until you pause there. |
| `changed` | The window changed in the middle of it. | Nothing. It looks again and tries again. |
| `no_way` | This program takes no presses from outside. | Write one word in its chat yourself. |
| `not_in_front` | The system kept its window in the background. | Click its window once. |
| `no_chat_box` | Its chat box wasn't found. | Open its chat, so the box to write in can be seen. |
| `draft_waiting` | Your half-written text is in its chat box. | Send that text or clear the box. |
| `not_sent` | The line stayed in its chat box. | Look at its chat: it may be busy or ask you something. |
| `busy` | It is busy right now. | Nothing. It tries again soon. |
| `asks` | It waits for your click. | Answer its question: in its window, or on its card in the chat. |
| `out` | It has reached its limit. | Nothing. It is left in peace until then. |
| `denied` | You said no. | Write to the IDE if you changed your mind. |
| `forbidden` | SkyWake never does that. | Do that step yourself. |
| `stopped` | It was stopped. | Nothing. |
| `failed` | Something went wrong. | Run “delegator skywake status”. |

An IDE that is out is left in peace until the day that its window names.
If the window gives no reset time, SkyWake checks again after 6 hours. Your
delegator is told at once, with its open tasks, questions and reviews.

### Limits, said openly

- **WorkBuddy** shows its chat box only when it is started with one option.
  Without it SkyWake finds no chat box and types nothing. It never types blind.
- **The Mac hands and the Linux hands with X11 passed their tests with real
  windows**, on GitHub's Mac and on GitHub's Ubuntu, on 1 January. Animations
  are switched off on GitHub's Mac, so nobody has seen the pointer fly on a real
  Mac yet, and a Retina screen wasn't tried. No IDE has been woken on a real Mac
  yet. GNOME and Hyprland were tried with simulated answers only, and the GNOME
  portal helper has not been run against a real portal yet. Neither GNOME nor
  Hyprland has the `own` way.
- **VS Code and Cursor show "Screen Reader Optimized"** while SkyWake looks at
  them. That is harmless.
- When animations are switched off in the system, the pointer does not fly on
  Windows, Mac or Linux, and the step reports `flew` false. **Show me**
  follows `flew` and `pointerFlown`, so it says what really happened.
- What an IDE sees through SkyWake goes to that IDE's AI provider. The Team
  page says so, and you can switch SkyWake off for each IDE.

Parts of SkyWake were adapted from open code named in
`lib/skywake/LICENSES.txt`: Opensky, cua-driver, Nimwing/Freefall and
OpenSkydive. None of them is needed to run SkyWake. Wake receipts from older
versions that say Opensky or Win32 stay readable and show as SkyWake.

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
whether that IDE can wake. Auto-Wake is on by default with **SkyWake**; each IDE
can be set to SkyWake, Code only or Manual only on **#team**. `delegator doctor`,
`delegator skywake status` and the Team screen say what is missing and what
helps. Manual only stays available on **#team**. Where waking isn't possible,
polling with `delegator inbox` or `delegator wait` still works.

Tracked tasks, step by step: [v2-contract.md](v2-contract.md).
