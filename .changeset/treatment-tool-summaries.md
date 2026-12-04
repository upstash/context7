---
"@upstash/context7-mcp": patch
---

The treatment arm of the hosted instructions A/B test also gets new first sentences in the `resolve-library-id` and `query-docs` descriptions. They say when to call the tool and when to skip it, so clients that hide the server instructions (Copilot CLI, Cursor, Antigravity) still see when to call. The control arm, stdio and self-hosted servers keep the current descriptions.
