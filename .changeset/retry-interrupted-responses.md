---
"@upstash/context7-sdk": patch
---

Retry GET requests when the connection drops while reading a successful response. Report interrupted reads as `Context7Error` with the response metadata and original cause.
