---
"@upstash/context7-sdk": patch
---

`getContext()` returns a text response instead of throwing a `TypeError` when the API answers with a non-JSON body, whatever `type` was requested: the HTTP layer already reads such a body as text, and the method's result type allows a string.
