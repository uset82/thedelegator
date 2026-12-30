# TheDelegator v2 — the contract

How tracked work is proven, from the assignment to the review. For the chat, the
team you choose and the control, read [supervisor.md](supervisor.md). Since then
"the lead" in this file means the delegator you chose, or you while nobody leads.
A Second Leader you appoint on **#team**, with delegator team second-lead, or
with a natural chat line such as "ahora tú serás el segundo leader", runs
parallel project tracks. Unaddressed questions on that track go to the Second
Leader. Idle-lane leases open an available teammate's files for that track.
Each leader reviews and closes out only their own track.

One document for the two improvement plans written after the StrudelAI run:

- **Antigravity's plan** (`thedelegator_v2_plan.md`): native MCP over stdio, a hub
  that hot-reloads, a task ledger, token telemetry and the Mission Control UI.
  Landed on `main` in `526ddb7`.
- **Codex's plan**: prove that an assignment reached the right chat and the model
  started, start turns only with the owner's permission, put blockers first on
  the board, count tokens honestly, and close the review loop on an exact commit.

They do not compete. Antigravity's plan is how the team *looks*; Codex's plan is
what the board is allowed to *claim*. Where they disagree, this file decides.

## What we keep from StrudelAI

Branch + commit let the lead verify what was integrated after a leadership
hand-off without re-reading reports. Everything below keeps that property:
every claim on the board points at a message id, a turn id or a SHA.

What was missing: opening the board, `join`, or marking the inbox read does not
prove an IDE received a specific assignment, nor that a model started on it.

## Identifiers

| Name | What it is | Where it comes from |
| --- | --- | --- |
| `taskId` | The task, stable across rework (`G1`, `C10`) | Whoever assigns it |
| `revision` | Which version of the task this assignment asks for | `metadata.revision`, default 1 |
| `assignmentId` | One concrete assignment = the id of its `task_assign` message | The bus |
| `eventId` | One receipt event; the idempotency key | Derived: `<assignmentId>__<kind>__<suffix>` |
| `instanceId` | The connector / IDE instance that handled the event | The connector |
| `turnId` | The model turn in the IDE (Codex: UUIDv7) | The IDE |
| `deliveryId` | One delivery for review = the id of its `review_request` | The bus |
| `decisionId` | The lead's decision = the id of its `review_decision` | The bus |

## Assignment receipts (`lib/receipts.mjs`)

Receipts live in `.delegator/receipts/`, one JSON file per event, created with
an exclusive write (`wx`). The file name **is** the event id, so:

- recording the same event twice is a no-op, from any process;
- reserving a turn start is atomic: two instances, a reconnect, or the same
  message delivered twice cannot create two turns — only one `wx` wins;
- after a reconnect, reading the folder replays every event in order.

Receipts are not chat messages. The stream stays readable; the board reads both.

Tracking is opt-in per message: a `task_assign` is an assignment when it carries
`metadata.receipts: true`, a `taskId` and exactly one addressee. `delegator assign`,
the MCP tools, and `delegator_send` with a task id set it; every older message keeps
meaning exactly what it meant, so past runs never light up as "needs you".

Deliveries and decisions are not copied into receipts: they are the structured
`review_request` / `review_decision` messages themselves (`assignmentId`, `sha`,
`tests`, `deliveryId`, `verdict`), read straight from the bus.

### States

```
assigned ─► received ─► starting ─► working ─► delivered ─► accepted ─► integrated
               │            │           │           │
               │            │           │           └─► changes_requested ─► (new delivery)
               │            └─► unconfirmed ─► (reconcile) ─► working | needs_intervention
               └─► needs_intervention (permission off, wrong thread, IDE cannot start…)
```

`waitingOn` says who can unblock it: `agent`, `lead`, `owner` (the human) or nobody.

### Rules

1. **A decision is bound to one delivery and its SHA.** It names the
   `deliveryId`; a decision on a superseded delivery, or naming another commit
   than the one delivered, is kept in the history but changes nothing. The latest
   decision on the latest delivery is the one that counts. Requesting changes on
   one of two open deliveries never reopens the other.
   A delivery resolves `HEAD` or the given SHA once in that checkout and refuses
   a missing object. The same SHA with the same tests, while the review is open,
   returns the first delivery. An older ancestor of the latest SHA is refused
   unless the sender passes replace and a reason. A `preview` is not a delivery
   and cannot be accepted.
   Only the lead, a co-lead, the owner, or whoever assigned the task can close a
   review; an agent's decision on its own delivery never counts.
2. **Three different greens.** *Tests passed* is part of the delivery,
   *review accepted* is the lead's decision, *integrated* is git: the accepted
   SHA is an ancestor of the integration branch. The board never merges them.
   An agent can finish without integrating; only the lead's decision closes the review.
3. **No second turn on doubt.** If the start was requested and the confirmation
   was lost, look for the original turn (Codex: the `clientId` we sent). Found → bind
   it. Not found → `needs_intervention`. Never start another one automatically.
4. **No empty commits** to justify a test. The delivery names the tested SHA.
5. **The name fits the caller** (`lib/caller.mjs`). Tools and commands refuse the
   name of a member that works in another IDE than the one that calls. When it isn't
   certain who calls, a checkpoint with `yielded` (`sure: false`) or a receipt that
   says `blocked` (`unsure: true`) doesn't free the task: the owner is asked.
6. **A yield ends when that agent goes on** with the task, or gets it again.

## Start permission (`lib/consent.mjs`)

Kept in `.delegator/consent.json` — git-ignored, on this machine only, written by
the owner (`delegator consent …`), never by an agent.

```json
{ "agents": { "codex": {
  "autoStart": true, "connector": "codex-app-server",
  "project": "C:/Users/carlos/PROYECTOS/thedelegator",
  "threadId": "019…", "grantedAt": "…", "pausedAt": null, "revokedAt": null } } }
```

Before reserving a turn the connector checks: permission on, not paused, not
revoked, same project, same thread, the IDE can start turns, and the assignment
was created after permission was granted (old assignments never auto-start).
Starting never widens anything: the turn runs with the thread's own sandbox and
approval settings, inside the agent's lane, with no integration or publish rights.

## Connectors (`lib/connectors/`)

A connector declares what it can prove before the board claims anything:

```js
capabilities() → { canStartTurn, canFindTurn, usage: "live" | "final" | "none", usageScope }
```

**Codex (`codex-app-server`)** — verified against `codex-cli 0.153.4`:

| Need | Codex App Server | Status |
| --- | --- | --- |
| Start in an existing thread | `thread/resume` + `turn/start { threadId, input }` | ✓ in the schema |
| Idempotency key | `turn/start.clientUserMessageId` → `userMessage.clientId` | ✓ in the schema |
| Find the turn after a lost reply | `thread/turns/list { itemsView: "full" }`, match `clientId` | ✓ in the schema |
| Start / end signals | `turn/started`, `turn/completed { turn.status }` | ✓ in the schema |
| Token counts | `thread/tokenUsage/updated { total, last }` — `total` is cumulative per thread | ✓ in the schema |
| Join the IDE's own running server | `app-server daemon` / `proxy` | ✗ Unix only — on Windows we run our own `codex app-server` on the same thread |

Whether a turn started by our own app-server shows up live in the Codex window,
and how two writers on one thread behave, is the pilot's job to verify — not a
capability we claim.

Agents without a connector (Antigravity, DeepSeek, Cursor…) acknowledge through
MCP (`delegator_receipt`) or the CLI. The board labels the source: *the executor
confirmed the start* is a stronger signal than *the model acknowledged it*.

## Token usage (`lib/usage.mjs`)

| What the IDE gives | During the turn | At the end |
| --- | --- | --- |
| Reliable, attributable samples | Last count, source, time, and a rate with its interval | Input and output separately, observed duration |
| Only a final report | "This IDE reports at the end" | The totals it sent — no invented curve |
| Nothing / partial | "No data" / "Partial since connection", plus the last activity signal | Result and times kept; never a default zero |

Accounting rules, each one tested:

- Cumulative counters are differenced per stream (Codex: per thread) against a
  base taken when the task attached: `100 → 130 → 130 → 160` with base 100 is **60**.
- A repeated sample adds nothing. A new session starts from its own zero and never
  inherits the previous balance. A counter that goes down starts a new segment.
- The session's history before the task attached is not the task's. When the
  first sample says how much it added (`last`), base = `total − last`; otherwise
  the task is marked *partial*.
- A rate needs two comparable samples of the same turn at least one second apart:
  120 → 240 output tokens over 30 s is shown as "240 output tokens/min over the
  last 30 s" — an interval average, not the model's instantaneous speed. Waiting
  for review is never part of a rate.
- A late final total updates the summary without reopening the task.
- Only ids, timestamps, scope, source and counters are stored. Never prompts,
  replies, keys or private traces.

## The board

Opening the board must answer, without opening any chat: who is working, who is
waiting for the lead, and who needs the owner.

1. **What needs you comes first**: every assignment whose `waitingOn` is the
   owner, with the reason and the next step ("DeepSeek has D7. Its IDE cannot
   start the turn. Next: open the task in the IDE.").
2. **Team**: stable order (lead first), each agent with its task, state and its
   *last verifiable signal* — what proves it and when.
3. **Detail**: next step and who owns it first; then timed events, tests, branch
   and SHA; usage last. "Waiting for the delegator" and "Needs you" are different labels.
   Text and icons, not color alone; keyboard reachable; a reconnect never moves focus.
   A next step carries no running age ("after 7 min"): the last signal's time says
   how long, and text that changes every minute is re-announced by screen readers.
4. **Narrow windows** keep the same order, with the list of chats folded into a menu.

## Using it

```powershell
# owner: may Codex be started from here, and in which conversation?
delegator consent grant codex --thread=<codex thread id>
delegator connect codex            # leave running: starts Codex's assigned turns, one at a time

# the delegator adds --from=<its name>; without it, you sign in your own terminal
delegator assign --to=codex --task=G1 --text="verify in Chromium that restoring a favourite keeps the bass draft"
delegator decide --task=G1 --agent=codex --verdict=accepted

# a builder who finished planned groundwork asks to be assigned
delegator request-assignment --agent=codex --task=G1 --phase=<phase uid>
delegator resolve-request --requests=<id>,<id> --action=assign --task=G1 --to=codex

# early feedback, not a delivery
delegator preview --agent=codex --task=G1 --text="draft of the restore path"

# agent (or the MCP tools delegator_receipt / delegator_deliver)
delegator deliver --agent=codex --task=G1 --sha=HEAD --test-cmd="npx playwright test garden" --test-result=passed --untested="Firefox"

# anyone
delegator receipts                 # needs you · waiting for the delegator · team, with the last signal of each

# built-in REA engine: status, catalog search, and a gated tool call
delegator rea status
delegator rea search inspect --read-only
delegator rea call analyze_web_bundle --agent=codex --args='{"path":"dist"}' --task=G1

# SETTINGUP bootstrap and confined swarms
delegator bootstrap --spec=setup.json
delegator bootstrap --spec=setup.json --track-blueprint --worktrees
delegator swarm list
```

`delegator_rea`, `delegator_bootstrap` and `delegator_swarm` are the same
operations over MCP. A read-only `delegator_rea` call records `checked`
evidence. In `block`, a tool that acts waits for your permission card.
`install-hooks` can register REA next to TheDelegator.

## Always-awake hooks

WorkBuddy's end hook answers `{ decision: "block", reason }` when the turn is
not finished. `continue: false` stopped the session.

OpenCode is woken by `.opencode/plugins/thedelegator.mjs`, written by
`install-hooks`. The plugin calls `bin/hook.mjs --ide=opencode` on
`session.created`, `session.idle`, `session.deleted`, and tool execute
before/after. On idle it watches `.delegator/messages` unless
`DELEGATOR_LISTEN=0`, then wakes that session with
`client.session.promptAsync`.

WorkBuddy hooks are written to `.codebuddy/settings.local.json` and
`.workbuddy/settings.local.json`, and to `.workbuddy-ai/settings.local.json`
when that folder exists.

## SkyWake 1.0

SkyWake 1.0 is the cross-platform wake contract for Windows, Mac, and Linux.
TheDelegator stays the planner. [Opensky](https://github.com/saadkamal/opensky)
is the hands: overlay pointer, screen, click, and type. Wake uses Opensky when it is installed.
It is not vendored into this repository. Wake uses the installed Opensky app and
its OS helpers. `opensky-cli` is not a wake path. Drive types the wake line, then
presses Enter so the composer is submitted.

Auto-Wake defaults on (`skywake`). Escalation is pure-code first, then
Opensky, then the built-in Win32 SkyWake connector on Windows. Mac and Linux
require Opensky and fail honestly with `opensky_required` when it is absent.
A working IDE silent for 3 minutes is stuck and is woken. Explicit
**Manual only** (`wakeMode` `off`), pause, revoke, and an unreadable consent
file stay off.

Privileges are granted once by the owner:

- Windows: UI Automation and screen capture
- macOS: Accessibility and Screen Recording for Opensky.app, not Terminal or Cursor
- Linux X11 or Hyprland: `xdotool` / AT-SPI or the Hyprland tools Opensky documents
- Linux GNOME Wayland: desktop portal share with remote interaction

When a privilege is off, wake stays dry-run and **#team** shows the missing
grant. TheDelegator never grants itself access.

Safety invariants:

- allowlisted IDE process names only; title-only matches are refused
- `sameTarget` re-checks window id or HWND plus PID before typing
- User mouse or key takeover abort
- Zero approval, permission, or Allow clicks
- Cooldown and max attempts
- Honest `sent` then `verified_awake`

**#team** shows the original SkyWake logo from `templates/ui/logos/skywake.svg`
on the SkyWake card and next to last-wake chips for Opensky or SkyWake.
Win32 SkyWake and the Opensky Windows overlay fly a click-through original
pointer. The overlay hides when drive ends or the user moves the mouse.
Wake receipts store `pointerFlown` and the wake tier. Dry-run, abort, and
failed wakes keep `pointerFlown` false.

The Second Leader watches its own track, reports stuck IDEs, and leaves the
Main Plan with the main delegator.

## Plan thermometer

**Tasks** and **Home** show plan progress as an execution mercury. The live
percent comes from collaborating IDEs marking their own personal phases:

```powershell
delegator phase p1 --agent=codex
delegator phase p1 --agent=codex --undo
```

`delegator_phase` is the same mark over MCP. A done phase raises the mercury.
Reopening it with `--undo` or `done=false` lowers the mercury. Standby plans
with no build work stay out of the denominator. `#tasks/plan/main` shows only
actively working IDEs; an idle IDE needs no placeholder standby plan. When a
proposal is accepted, official IDE logos, including VS Code, sync automatically.

The Main Plan overlay is a second number. The delegator marks a main-plan
phase only after checking the exact SHA and tests. If the mercury and that
overlay diverge, review is pending. Neither percent is remote Git integration.

When an IDE finishes every personal-plan phase (`complete` on that
`planForecast().perIde` row: `total > 0` and `done === total`), **Tasks** and
**Home** show green **Done** on the personal-plan card, the per-IDE
thermometer row, and the Home chip. A one-shot CSS confetti burst plays only
when an open page sees unfinished become finished. Reload keeps **Done** and
does not replay the burst. Reopening a phase with `--undo` or `done=false`
hides **Done**. `prefers-reduced-motion` keeps **Done** and skips the burst.
Empty plans stay without **Done**. This is plan completion, never Git
integration.

Estimates stay labeled as estimates:

- **Elapsed** is wall time since the plan started, or until the last `doneAt`
  when execution is complete.
- **Time left** is the median duration of completed personal phases times the
  remaining phases, and only after at least two phases have `doneAt`.
- **Token forecast** is `tokensSpent / (mercuryPercent / 100)` when the mercury
  is above 0. It counts tokens only, never USD. Missing usage is `no data`.
  Incomplete usage is `partial`.

The assigned forecast helper is `planForecast`, with `mercuryPercent`,
`verifiedPercent`, `tokensSpent`, `tokensForecast` and `coverage`.

## Review of v2 (`526ddb7`, `928c901`)

Fixed on `feat/claude`, each with a regression test that fails on the old code
(`test/review-fixes.test.mjs`):

- An approval was shown as a merge (`review_decision` → `merged`). Now it is
  `accepted`; `merged` comes from git (`integrationCheck`) or an explicit update.
- A decision naming no task reopened every open delivery of its receiver. Now it
  applies only when exactly one delivery is open.
- `delegator_wait` with `types`, or an inbox read over its limit, marked unseen
  messages as read — the cursor jumped to the newest file in the folder, which
  also swallowed messages arriving mid-read. Now `types` only decides when to wake
  up, reads return oldest first, and the cursor stops at the last message returned.
- The top bar drew `0 tok/s` when no IDE reports tokens. It now says "no data".
- At phone width the 264 px roster squeezed the workspace into a sliver. It is a
  drawer there now.

Left as they are, for the owner to decide:

- Local log collectors read `~/.claude/projects` and `~/.codex/sessions` by default
  (numeric fields only; `--no-telemetry-logs` turns them off).
- `delegator say` reads stdin when `--text` is missing; in an agent's shell stdin
  can stay open and the command waits forever. The new commands read stdin only
  with `--stdin`.
- The hub watches `.delegator/telemetry/` only if it existed at start-up.

## Who did what

This is who built v2. It gives nobody a role: who leads today is what the user
chose on the Team screen.

| Area | Built by |
| --- | --- |
| Contract (this file, protocol, receipts, usage rules), review, integration | Claude |
| Hub delivery and recovery: hot reload, server routes, ledger, telemetry | Antigravity |
| The Codex connector in its own IDE and the board UI | Codex |
| Sample events, counter tests, diagnosis guide | DeepSeek |

## The pilot (Claude Code → Codex, case "Garden")

Claude assigns Codex: *verify in Chromium that restoring a favourite does not
change the bass draft*. One assignment links the authorized thread, the turn, the
test command, its result and Claude's review. Pass when:

- no prompt is copied by hand and no turn is duplicated;
- a disconnect after the start request, permission switched off, and missing
  metrics each end in an explained intervention;
- disabling the connector falls back to the manual inbox without losing tasks or reviews.

Simulated tests and the real two-IDE run are reported separately.
