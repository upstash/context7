---
"@upstash/context7-sdk": patch
---

Cancel the timeout timer and detach sibling abort listeners as soon as a caller `AbortSignal` aborts or a timeout fires in `createAbortState`, preventing cancelled requests from being misclassified as retryable `request_timeout` errors, and reject immediately in `wait()` when `signal` is already aborted even for non-positive delays.
