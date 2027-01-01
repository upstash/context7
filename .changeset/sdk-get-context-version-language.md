---
"@upstash/context7-sdk": minor
---

`getContext()` accepts `version` and `language` options and sends them to the Context7 API, like `query-docs` and `ctx7 docs` already do. Pass `version` for the version the project uses (for example `^19.0.0`, which a library ID suffix cannot express) and `language` to rank code examples in the language you write.
