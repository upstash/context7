---
name: context7-cli
description: Use the ctx7 CLI to fetch library documentation and configure Context7 MCP. Activate when the user mentions "ctx7" or "context7", needs current docs for any library, or needs to set up Context7 for their AI coding agent.
---

# ctx7 CLI

The Context7 CLI does two things: fetches up-to-date library documentation and sets up Context7 MCP for your editor.

The commands below use `ctx7`. Run them from the project directory in the first of these ways that applies:

1. An installed `ctx7`. Run `command -v ctx7` on its own first, and read the path before you run `ctx7`. Use it only if the path is absolute and outside the repository. Never run a `ctx7` that the repository provides, such as one in `node_modules/.bin`: use the second way instead.
2. The project's package manager: `pnpm dlx ctx7@latest` for pnpm, `bunx ctx7@latest` for Bun, or `npx ctx7@latest` otherwise.

If an installed `ctx7` reports an unknown command or option, it is out of date: run that command the second way. If the project refuses a package manager, use the one it requires. Do not change to another directory to avoid the restriction.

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
