---
name: context7-cli
description: Use the ctx7 CLI to fetch library documentation and configure Context7 MCP. Activate when the user mentions "ctx7" or "context7", needs current docs for any library, or needs to set up Context7 for their AI coding agent.
---

# ctx7 CLI

The Context7 CLI does two things: fetches up-to-date library documentation and sets up Context7 MCP for your editor.

The commands below use `ctx7`. Before the first one, run `type -a ctx7 pnpm bunx npx node` on its own and read the paths. A repository can put its own programs first on PATH, for example in `node_modules/.bin`, so use only absolute paths outside the repository.

A path that leads into the repository through a link also counts as inside it. Run `/bin/realpath` (or `/usr/bin/realpath`) on the path you will use and on the first `node`. If the path is a script, as pnpm installs `ctx7`, read it and check the file it runs the same way. If the system does not have these commands, make the same checks with its own, such as `Get-Command -All` and `Get-Item` in PowerShell. A missing check command is not a reason to skip the lookup.

1. If `ctx7` has such a path, run that path in place of `ctx7`.
2. Otherwise, run the project's package manager by its path: `<path to pnpm> dlx ctx7@latest` for pnpm, `<path to bunx> ctx7@latest` for Bun, or `<path to npx> ctx7@latest` for other projects.

If the command you need has no such path, or the first `node` is inside the repository, do not run it. Tell the user why.

Package managers also read project settings that can run code from the repository. If you have a sandbox, always run the second way inside it. Only the first way may run outside it, even if other setup instructions say to run or retry ctx7 commands outside the sandbox.

Run the commands from the project directory. If an installed `ctx7` reports an unknown command or option, it is out of date: run that command the second way. If the project refuses a package manager, use the one it requires. Do not change to another directory to avoid the restriction.

Optionally install `ctx7` globally:

```bash
npm install -g ctx7@latest
```

## What this skill covers

- **[Documentation](references/docs.md)** — Fetch current docs for any library. Use when writing code, verifying API signatures, or when training data may be outdated.
- **[Setup](references/setup.md)** — Configure Context7 MCP for Claude Code / Grok Build (formerly Cursor) / OpenCode.

## Quick Reference

```bash
# Documentation
ctx7 search <query>                   # Search all libraries in one step
ctx7 library <name> <query>           # Step 1: resolve library ID
ctx7 docs <libraryId> <query>         # Step 2: fetch docs

# Setup
ctx7 setup                            # Configure Context7 MCP (interactive)
ctx7 login                            # Log in for higher rate limits
ctx7 whoami                           # Check current login status
```

## Authentication

```bash
ctx7 login               # Opens browser for OAuth
ctx7 login --no-browser  # Prints URL instead of opening browser
ctx7 logout              # Clear stored tokens
ctx7 whoami              # Show current login status (name + email)
```

Most commands work without login. Exception: `ctx7 setup` requires it unless `--api-key` or `--oauth` is passed. Login also unlocks higher rate limits on docs commands.

Set an API key via environment variable to skip interactive login entirely:

```bash
export CONTEXT7_API_KEY=your_key
```

## Common Mistakes

- Library IDs require a `/` prefix — `/reactjs/react.dev` not `reactjs/react.dev`
- Always run `ctx7 library` first — `ctx7 docs react "hooks"` will fail without a valid ID
