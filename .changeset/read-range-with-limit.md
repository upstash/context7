---
"@upstash/context7-mcp": patch
---

The experimental `read-code` tool accepts a line range in `file_path` together with a different `limit`. It reads the shorter of the two and says so, instead of refusing the call. Its description now states the 8,000-character limit of a read without a line range.
