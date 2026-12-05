---
"@upstash/context7-mcp": patch
---

The hosted HTTP server counts a team skill as loaded (`load`) when an agent reads its `SKILL.md`, which is how hosts load a listed skill. Reads of the skill's other files are still file reads (`read`), and `skills/get` calls are still counted as `get`.
