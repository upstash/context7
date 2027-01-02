---
"@upstash/context7-mcp": patch
---

Keep each library title, description and source on one line in `resolve-library-id` results, so text from a library cannot add lines that look like the tool's own output. When the Context7 API cannot be reached, does not answer in time or returns an invalid response, tools now say which of these happened, and the raw exception text goes only to the server log.
