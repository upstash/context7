---
"@upstash/context7-mcp": patch
---

The code tools wait up to 25 seconds, instead of 5, for a library source that is indexed on first use, so most first calls return the source instead of "being indexed". A client that supports MCP Tasks still gets its task within 5 seconds.
