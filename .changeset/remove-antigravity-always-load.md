---
"@upstash/context7-mcp": patch
---

Remove `antigravity/alwaysLoad` from tool `_meta`. When Antigravity's prompt budget is tight it evicts alwaysLoad tools from both `Eager:` and `Lazy:` instead of falling back, so `resolve-library-id` and `query-docs` become uncallable. `anthropic/alwaysLoad` is unchanged.
