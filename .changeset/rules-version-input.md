---
"ctx7": patch
---

The rules `ctx7 setup` installs, and the copies bundled for when GitHub is unreachable, tell agents to pass a library version as its own input (`version` on `query-docs`, `--tag` on `ctx7 docs`) instead of as a suffix of the library ID. MCP's `resolve-library-id` no longer lists versions to build such an ID from, and `--tag` also takes versions that `ctx7 library` does not list, as the `find-docs` skill already says.
