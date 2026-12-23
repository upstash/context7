---
"ctx7": patch
---

The find-docs and context7-cli skills and the CLI rule run an installed `ctx7` first, then the project's package manager (`pnpm dlx`, `bunx` or `npx`), so lookups also work in projects that do not allow npm.
