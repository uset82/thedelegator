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

## Storage

Plans, fetched logos and other hub files stay in `.delegator/`. Put that folder
in `.gitignore`. Do not copy TheDelegator into the project being built.
