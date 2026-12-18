---
"@upstash/context7-mcp": patch
---

Reject invalid repository selectors and conflicting revisions before a code lookup. The experimental `grep-code` tool now rejects line ranges in `path` and directs callers to `read-code`.
