---
"ctx7": patch
---

`ctx7 setup --project` and `ctx7 remove --project` no longer follow a symbolic link that leads out of the project. A step whose path resolves outside the current folder is skipped and reported as failed; links that stay inside the project work as before. Reported by Sunny Raghvendra Singh.
