---
"@upstash/context7-mcp": patch
---

Keep each library title, description and source on one line in `resolve-library-id` results, so text from a library cannot add lines that look like the tool's own output. When the Context7 API cannot be reached or does not answer in time, tools now say which of the two happened, and the raw exception text goes only to the server log.
