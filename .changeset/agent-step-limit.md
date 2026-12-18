---
"@upstash/context7-tools-ai-sdk": patch
---

`Context7Agent` now defaults to `stepCountIs(7)`, so an agent that makes the 3 `resolveLibraryId` and 3 `queryDocs` calls that `AGENT_PROMPT` allows, one per step, still has a step left to write its answer. Previously the 5-step default could stop on a tool call with empty text.
