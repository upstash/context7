---
"@upstash/context7-sdk": patch
---

`searchLibrary` with `type: "txt"` now labels a library that has no trust score yet as "Source Reputation: Unknown" instead of "Low". A real score of 0 still reads as "Low".
