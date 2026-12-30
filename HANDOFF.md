# Handoff

TheDelegator is a helper for several IDEs. It does not belong to the project
being built. Its own files stay in `.delegator/`.

## Page

- **Tasks**: two folders at the top, **Main Task** and **IDE / Model Tasks**.
  Tracked deliveries stay underneath. Each plan shows markable phases, who
  finished them, the model, and a collapsible personal prompt with Copy prompt.
  **Tasks** and **Home** also show a live execution mercury. Each collaborating
  IDE moves it with `delegator_phase` or `delegator phase <p1> --agent=<name>`.
  `--undo` or `done=false` reopens a phase and lowers the mercury. Standby
  plans with no build work stay out of the denominator. `#tasks/plan/main` shows only actively working IDEs; an idle IDE needs no placeholder standby plan. The Main Plan overlay
  stays lead-verified
  after the exact SHA and tests are checked. Divergence means review is
  pending. Phase percent is not remote Git integration. Elapsed, time left
  after two `doneAt` values, and the token forecast
  `tokensSpent / (mercuryPercent / 100)` are labeled estimates, tokens only,
  with `no data` or `partial` when usage is missing or incomplete.
  When an IDE finishes every personal-plan phase, **Tasks** and **Home** show
  green **Done** on the personal-plan card, the per-IDE thermometer row, and
  the Home chip. A one-shot CSS confetti burst plays only on unfinished to
  finished. Reload keeps **Done** and does not replay the burst. Reopening a
  phase hides **Done**. Reduced motion keeps **Done** and skips the burst.
  This is plan completion, not Git integration.
- **Team**: type any name. Hook compatibility defaults to None / MCP only.
  A member row can edit the display name, hook compatibility and logo URL, and
  can ask to find the logo online. The page only shows logos served from this PC.
  When a proposal is accepted, official IDE logos, including VS Code, sync automatically.
  The **#team** dropdown appoints a Second Leader. The same choice is
  delegator team second-lead, or a chat line such as
  "ahora tú serás el segundo leader".

## Work

- Ask for planned work with `delegator request-assignment`. The delegator groups
  requests with `delegator resolve-request`.
- Check only your lane: `delegator check --staged|--working-tree|--sha=<commit>`
  and `delegator stage --lane`.
- `delegator preview` asks for WIP notes. It cannot be accepted.
- Deliver a real commit. An older ancestor of the latest delivery is refused
  unless you pass replace and a reason.
- Guidance (`--type=guidance`) opens no reply duty. `@supervisor` reaches the
  delegator you chose. `@second-lead`, `@second-leader` and `@segundo-lider`
  reach the Second Leader. Unaddressed builder questions on that leader's
  track go there too.
- Parallel project tracks keep Track A with the main delegator and Track B with
  the Second Leader. Automatic idle-lane leases open an idle teammate's files
  for a Track B task. Each leader closes out only their own track.
- After acceptance the builder sees **Accepted · you can stop**. Integration is
  a separate fast-forward of the approved development branch. `main` stays put.
- Check with the built-in REA engine: `delegator rea` or `delegator_rea`.
  Reading is free; a tool that acts waits for your permission. A read-only call
  records `checked` evidence. `install-hooks` can register REA next to
  TheDelegator.
- Start from an idea with `delegator bootstrap` or `delegator_bootstrap`.
  Default blueprint files stay in `.delegator/blueprint/`. `--track-blueprint`
  mirrors the five SETTINGUP files at the root. `--worktrees` adds per-IDE
  worktrees. `delegator swarm` and `delegator_swarm` inspect confined workers.
- **Continue** resumes from the next open personal phase and the assigned
  folder boundary. Marking that phase done is what moves the execution mercury.
- WorkBuddy's end hook uses `decision: "block"` so a remaining step continues
  the session. OpenCode loads `.opencode/plugins/thedelegator.mjs`, which
  watches mail on `session.idle` and wakes that session in process.
- SkyWake 1.0 wakes a sleeping or stuck IDE on Windows, Mac, and Linux.
  [Opensky](https://github.com/saadkamal/opensky) is the hands. TheDelegator
  stays the planner. Wake uses Opensky when it is installed. It is not vendored.
  Drive types the wake line, then presses Enter so the composer is submitted.
  `opensky-cli` is not a wake path. Auto-Wake is on by default: pure-code
  first, then Opensky, then Windows SkyWake on `win32`. Mac and Linux require
  Opensky. A working IDE silent for 3 minutes is stuck and is woken.
  **Manual only** on **#team** is the explicit opt-out. The owner grants OS
  privileges once: Windows UI Automation and screen capture; macOS
  Accessibility and Screen Recording for Opensky.app; Linux X11/Hyprland
  `xdotool` / AT-SPI or Hyprland tools; Linux GNOME Wayland desktop portal
  share with remote interaction. A missing privilege keeps wake in dry-run
  and **#team** shows what is missing. Wake uses allowlisted IDE process names,
  `sameTarget` window id or HWND plus PID, user mouse or key abort,
  and zero approval clicks. **#team** shows the original SkyWake logo from
  `templates/ui/logos/skywake.svg` on the SkyWake card and next to last-wake
  chips for Opensky or SkyWake. Win32 SkyWake and the Opensky Windows overlay
  fly a click-through original pointer. The overlay hides when drive ends or
  you move the mouse. Wake receipts store `pointerFlown` and the wake tier.
  Dry-run, abort, and failed wakes keep `pointerFlown` false. The Second
  Leader watches its own track and leaves the Main Plan with the main
  delegator.

## Storage

Plans, fetched logos and other hub files stay in `.delegator/`. Put that folder
in `.gitignore`. Do not copy TheDelegator into the project being built.
