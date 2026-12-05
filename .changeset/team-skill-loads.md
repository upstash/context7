---
"@upstash/context7-mcp": patch
---

The hosted HTTP server counts a team skill as loaded when an agent reads its `SKILL.md`, not when it calls `skills/get`, which hosts do not call for listed skills. Reads of the skill's other files are still counted as file reads.
