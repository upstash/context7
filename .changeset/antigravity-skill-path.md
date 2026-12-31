---
"ctx7": patch
---

Install the Antigravity skill in `~/.gemini/config/skills` (global) or `.agents/skills` (project), where Antigravity loads skills. Setup and `ctx7 remove` delete skills left in the old `.agent/skills` folder. With `--project`, Antigravity setup writes the MCP server to the workspace config `.agents/mcp_config.json` instead of the global one. Global Cursor setup now notes that Cursor loads rule files only from a project.
