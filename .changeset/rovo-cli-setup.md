---
"ctx7": minor
---

Add `--rovo` to `ctx7 setup` and `ctx7 remove` for Atlassian Rovo CLI. Setup writes the MCP server to `~/.rovo/mcp.json`, the rule to `~/.rovo/AGENTS.md`, and the skill to `~/.rovo/skills`. Rovo CLI reads its MCP config only from the home folder, so `--rovo` does not accept `--project`. The setup picker and auto-detection do not list Rovo CLI, so use the flag.
