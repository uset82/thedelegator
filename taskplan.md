# Task plan

TheDelegator keeps this work on its own page. Plans, prompts and phases live in
`.delegator/`, not in the project being built.

Update 19 puts the human in the chat: `@human` and the configured human name
reach you, `#chat/human` opens Everyone, and an idle IDE reads the Delegator chat.
An unaddressed human line in Everyone is readable by every IDE, and the delegator
owes the answer.

Update 21 adds a 2-Tier Hybrid Test-First Gate. Tier 0 is a 0-token isolated
gate. Tier 1 is human Ship-or-Review and does not wake an LLM reviewer unless
you asked for one. Tier 2 keeps mandatory independent review. The three separate greens stay separate, and zero self-approval still holds.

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

## SkyWake 2.0

SkyWake 2.0 is TheDelegator's own hands on Windows, Mac and Linux. Every IDE
has its own pointer, and your mouse, keyboard and front window stay yours.
Waking tries SkyWake first and keeps code only for a closed window; **Manual
only** on **#team** stops waking. What you allow once on each system, and what
the reasons mean, is in [docs/supervisor.md](docs/supervisor.md#skywake-20);
the agreement is [docs/skywake.md](docs/skywake.md).

The Second Leader watches its own track and leaves the Main Plan with the main delegator.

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
