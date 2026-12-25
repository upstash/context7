---
"@upstash/context7-mcp": patch
---

An unset variable such as `${CONTEXT7_API_KEY}` or an example key such as `YOUR_API_KEY` counts as no API key over HTTP and stdio, instead of failing every call with "Invalid API key". `resolve-library-id` tells the user to replace or remove the placeholder.
