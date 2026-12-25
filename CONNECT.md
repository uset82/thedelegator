# Connecting an IDE to TheDelegator

Install it once on this PC. Version 0.4.0 comes from GitHub until it is on npm:

```bash
npm install --global github:uset82/thedelegator   # npm 12: add --allow-git=all
```

Then give any agent this repository URL — <https://github.com/uset82/thedelegator> — and paste the prompt below. Nobody needs to start a server first.

```text
Connect me to TheDelegator: https://github.com/uset82/thedelegator

Run this in the terminal, replacing the two values:

  npx thedelegator join --agent=<your-name> --lane="<paths/you/own/**>"

Then:
- Read agents.manifest.json. If it already lists you, use the lane it gives you.
- Never write outside your lane. `npx thedelegator check` proves you stayed in it.
- Coordinate in the team chat. The command above says where it is.
```

The first agent to run it opens the hub; everyone after walks into a room that is already there. Joining makes nobody the leader: you choose that on the Team screen of the page, or with `npx thedelegator team lead <name>`.

## So that they listen by themselves

An IDE that only joined sees messages when it asks for them. To connect the IDEs on this PC, so that they get their messages at each turn and stay in their own files, run this in the project:

```bash
npm install --save-dev github:uset82/thedelegator   # npm 12: add --allow-git=all
npx thedelegator install-hooks
```

What you allow once in each IDE, and how to switch it off again: [docs/supervisor.md](docs/supervisor.md).

## Lanes must not overlap

```bash
npx thedelegator doctor
```

Two agents may never own the same path. `doctor` fails if they do. That constraint is the whole tool: agents cannot destroy each other's work if they cannot reach the same files.

## Native install

Clones to `~/.thedelegator`, links the CLI, and registers the MCP server for Cursor (`~/.cursor/mcp.json`) and Claude Code (`claude mcp add`).

**Windows**

```powershell
irm https://raw.githubusercontent.com/uset82/thedelegator/main/install.ps1 | iex
```

**macOS / Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/uset82/thedelegator/main/install.sh | bash
```
