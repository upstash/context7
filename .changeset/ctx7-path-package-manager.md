---
"ctx7": patch
---

The find-docs and context7-cli skills and the CLI rule run a `ctx7` installed outside the project first, then the project's package manager (`pnpm dlx`, `bunx` or `npx`), so lookups also work in projects that do not allow npm.

In Codex, only a `ctx7` installed outside the project runs outside the sandbox. Without one, install it once with `npm install -g ctx7@latest`, because the default sandbox blocks the network for `pnpm dlx`, `bunx` and `npx`.
