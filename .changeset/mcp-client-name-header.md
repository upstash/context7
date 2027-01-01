---
"@upstash/context7-mcp": patch
"@upstash/context7-admin-mcp": patch
---

Tool calls work for MCP clients whose name or version has characters outside Latin-1, such as a Chinese name or "™". Before, every call from such a client failed with "the Context7 API could not be reached".
