---
"@upstash/context7-mcp": patch
---

Context7 no longer requests eager loading in Antigravity, reversing the change in 4.9.8. Antigravity can now load tools on demand when its prompt budget is too small for their full definitions. Claude Code still loads them up front.
