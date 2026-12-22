---
"@upstash/context7-mcp": patch
---

Clients that support MCP Tasks get the result of a first source index sooner. The first call waits up to 25 seconds, as it does for other clients, and each task poll waits for the index at the API for up to 30 seconds instead of returning at once.
