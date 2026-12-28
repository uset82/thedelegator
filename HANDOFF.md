# Handoff

TheDelegator is a helper for several IDEs. It does not belong to the project
being built. Its own files stay in `.delegator/`.

## Page

- **Tasks**: two folders at the top, **Main Task** and **IDE / Model Tasks**.
  Tracked deliveries stay underneath. Each plan shows markable phases, who
  finished them, the model, and a collapsible personal prompt with Copy prompt.
- **Team**: type any name. Hook compatibility defaults to None / MCP only.
  A member row can edit the display name, hook compatibility and logo URL, and
  can ask to find the logo online. The page only shows logos served from this PC.

## Work

- Ask for planned work with `delegator request-assignment`. The delegator groups
  requests with `delegator resolve-request`.
- Check only your lane: `delegator check --staged|--working-tree|--sha=<commit>`
  and `delegator stage --lane`.
- `delegator preview` asks for WIP notes. It cannot be accepted.
- Deliver a real commit. An older ancestor of the latest delivery is refused
  unless you pass replace and a reason.
- Guidance (`--type=guidance`) opens no reply duty. `@supervisor` reaches the
  delegator you chose.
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
  folder boundary.

## Storage

Plans, fetched logos and other hub files stay in `.delegator/`. Put that folder
in `.gitignore`. Do not copy TheDelegator into the project being built.
