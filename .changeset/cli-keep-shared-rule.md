---
"ctx7": patch
---

`ctx7 remove` no longer deletes the Context7 rule from a shared context file (such as a project's `AGENTS.md` or `GEMINI.md`) while another agent that reads the file still has the Context7 MCP server. This includes Antigravity when it is set up for the project, since its MCP server is in the global config. A CLI rule is not kept for these agents, because it tells them to run `ctx7` instead of using the MCP server.
