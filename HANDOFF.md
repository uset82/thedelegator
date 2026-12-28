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

## Storage

Plans, fetched logos and other hub files stay in `.delegator/`. Put that folder
in `.gitignore`. Do not copy TheDelegator into the project being built.
