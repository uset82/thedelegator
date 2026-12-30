# Task plan

TheDelegator keeps this work on its own page. Plans, prompts and phases live in
`.delegator/`, not in the project being built.

## Main Task

The delegator writes the main plan. On **Tasks** it sits in the **Main Task**
folder. Phases can be ticked on the page. A done phase shows who marked it, the
model, and the time.

## IDE / Model Tasks

Each IDE has a personal plan in the **IDE / Model Tasks** folder, with its model
badge, markable phases, and a **Personal Prompt** card with **Copy prompt**.

A builder who finished planned groundwork asks with `delegator request-assignment`.
The request stays `requested` until the delegator assigns, links or declines it.
A phase keeps a stable `uid` when the plan is reordered.

**Tasks** and **Home** show a live execution mercury. Each collaborating IDE
moves it by marking its own personal phase with `delegator_phase` or
`delegator phase <p1> --agent=<name>`. Reopening a phase with `--undo` or
`done=false` lowers it. Standby plans with no build work stay out of the
denominator. `#tasks/plan/main` shows only actively working IDEs; an idle IDE
needs no placeholder standby plan. The Main Plan overlay stays lead-verified after the delegator
checks the exact SHA and tests. If the two percents diverge, review is pending.
Phase percent is plan progress, never remote Git integration.

When an IDE finishes every personal-plan phase, **Tasks** and **Home** show
green **Done** on that IDE's personal-plan card, its per-IDE thermometer row,
and its Home chip. A one-shot CSS confetti burst plays only when an open page
sees unfinished become finished. Reload keeps **Done** and does not replay
the burst. Reopening a phase hides **Done**. Reduced motion keeps **Done**
and skips the burst. Empty plans stay without **Done**. This is plan
completion, never Git integration.

The same view shows labeled estimates: elapsed time, time left from the median
phase duration once at least two phases have `doneAt`, and a token forecast
`tokensSpent / (mercuryPercent / 100)`. Tokens only, never USD. Missing usage
stays `no data`. Incomplete usage stays `partial`.

`delegator bootstrap` writes the SETTINGUP blueprint (`.delegator/blueprint/` by
default, or the project root with `--track-blueprint`), disjoint folders,
optional `--worktrees`, Main and Personal plans, and confined swarm files.
When an IDE says **Continue**, `delegator next` names its next open personal
phase and the folders it may edit.

WorkBuddy continues from a Stop hook that answers `decision: "block"`.
OpenCode stays awake through `.opencode/plugins/thedelegator.mjs`: on
`session.idle` the plugin watches the team mailbox and wakes that session.

## SkyWake 1.0

SkyWake 1.0 wakes a sleeping or stuck IDE on Windows, Mac, and Linux.
[Opensky](https://github.com/saadkamal/opensky) is the hands. TheDelegator
stays the planner. Wake uses Opensky when it is installed. It is not vendored.
Drive types the wake line, then presses Enter so the composer is submitted.
`opensky-cli` is not used for wake.

Auto-Wake is on by default. Escalation is pure-code first, then Opensky, then
Windows SkyWake on `win32`. Mac and Linux require Opensky. A working IDE
silent for 3 minutes is stuck and is woken. **Manual only** on **#team** is
the explicit opt-out.

The owner grants OS privileges once: Windows UI Automation and screen
capture; macOS Accessibility and Screen Recording for Opensky.app; Linux
X11/Hyprland `xdotool` / AT-SPI or Hyprland tools; Linux GNOME Wayland
desktop portal share with remote interaction. A missing privilege keeps wake
in dry-run and **#team** shows what is missing.

Wake targets allowlisted IDE process names only, re-checks `sameTarget`
window id or HWND plus PID, abort when the user moves the mouse or types, and
never clicks approval buttons. **#team** shows the original SkyWake logo from
`templates/ui/logos/skywake.svg` on the SkyWake card and next to last-wake
chips for Opensky or SkyWake. Win32 SkyWake and the Opensky Windows overlay
fly a click-through original pointer. The overlay hides when drive ends or
you move the mouse. Wake receipts store `pointerFlown` and the wake tier.
Dry-run, abort, and failed wakes keep `pointerFlown` false. The Second Leader
watches its own track and leaves the Main Plan with the main delegator.

## Parallel tracks

The user may appoint a Second Leader on **#team**, with delegator team second-lead,
or by writing "ahora tú serás el segundo leader" in chat. That IDE writes a
parallel project track. The Main Plan stays with the main delegator. An idle
builder can take work on the second track. Automatic idle-lane leases open an
available teammate's files for that task. Unaddressed questions on the second
track go to the Second Leader, so the busy main delegator is not interrupted.

## Team

On **Team**, the name you type is kept as you wrote it. Hook compatibility is
optional and starts at None / MCP only. Each member can change the display name,
hook compatibility and logo URL, or ask TheDelegator to find the logo online.
When a proposal is accepted, official IDE logos, including VS Code, sync automatically.
