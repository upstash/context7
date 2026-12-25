---
"@upstash/context7-mcp": patch
"ctx7": patch
---

The experimental `grep-code` tool accepts up to 100 lines for `-A`, `-B` and `-C`, and `ctx7 code -C` accepts up to 100 for a grep, instead of 10. The API must accept more than 10 lines first: Context7 Cloud and any custom `CONTEXT7_API_URL`.
