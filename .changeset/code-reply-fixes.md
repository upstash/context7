---
"@upstash/context7-mcp": patch
---

Code tool fixes: a code task whose final answer is a 404, such as a path that is not indexed, now returns that answer instead of "Unknown task". `head_limit` 0 returns the largest page instead of one result. The "being indexed" answer no longer says that every code tool call gives the same result. The CLI syntax in the API's hints is removed.
