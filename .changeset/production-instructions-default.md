---
"@upstash/context7-mcp": patch
---

Stdio and self-hosted servers now serve the current server instructions, and `resolve-library-id`, `query-docs` and `submit-docs-feedback` set `_meta["anthropic/alwaysLoad"]`, so Claude Code loads them up front. This was the treatment of the hosted instructions A/B test, where it doubled the share of Claude Code users who query docs. The previous instructions are removed. On the hosted server, the control arm of a future test gets this production text, and a test changes only the treatment arm.
