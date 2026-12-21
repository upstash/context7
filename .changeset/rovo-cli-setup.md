---
"ctx7": minor
---

Add `--rovo` to `ctx7 setup` and `ctx7 remove` for Atlassian Rovo CLI. Setup writes the MCP server to `~/.rovo/mcp.json`, the rule to `~/.rovo/AGENTS.md` (or the project `AGENTS.md` with `--project`), and the skill to `~/.rovo/skills` (or `.agents/skills`). The setup picker and auto-detection do not list Rovo CLI, so use the flag.
