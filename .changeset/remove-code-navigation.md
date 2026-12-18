---
"@upstash/context7-mcp": patch
---

Remove the experimental code navigation tools: `find-calls`, `find-callers`, `find-callees`, `trace-call-path`, `search-code`, `analyze-impact` and `get-repo-map`. The source code tools `grep-code`, `glob-code`, `read-code` and `find-symbol` stay. The `behavior` search of `grep-code` and the `implementations` operation of `find-symbol` came only with code navigation, so they go too. A saved `code-navigation` choice now turns on these source code tools.
