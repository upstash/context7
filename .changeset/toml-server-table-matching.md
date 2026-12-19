---
"ctx7": patch
---

Match a Context7 server in Codex TOML configs by its parsed table key instead of a raw substring, in `ctx7 setup` and `ctx7 remove`. Quoted or spaced spellings such as `[mcp_servers."context7"]` are now detected, replaced and removed, and a commented-out header no longer counts as an installed server.
