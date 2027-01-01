# Context7 Plugin for OpenCode

Context7 solves a common problem with AI coding agents: outdated training data and hallucinated APIs. Instead of relying on stale knowledge, Context7 fetches current documentation directly from source repositories.

## What's Included

Installing the plugin adds two things to OpenCode:

- **MCP Server** - The hosted Context7 server, with `context7_resolve-library-id` and `context7_query-docs`
- **Skill** - `context7-mcp` auto-triggers documentation lookups when you ask about libraries

## Installation

On OpenCode v2:

```bash
opencode plugin add @upstash/context7-opencode
```

On OpenCode v1 (1.18.29 or newer):

```bash
opencode plugin @upstash/context7-opencode
```

The command installs the plugin and adds it to your OpenCode config. On OpenCode v2 this is the global config. To enable the plugin for a single project only, add it to that project's `opencode.json` by hand. OpenCode v2 uses the `plugins` key:

```json opencode.json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@upstash/context7-opencode"]
}
```

OpenCode v1 uses `plugin`:

```json opencode.json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["@upstash/context7-opencode"]
}
```

Restart OpenCode after installing. On the first documentation lookup, OpenCode opens a browser window so you can log in to Context7 via OAuth, which gives you your account's rate limits.

## API Key

OAuth is the default and needs no configuration. If you would rather use an API key, for example on a headless machine, create one in the [Context7 dashboard](https://context7.com/dashboard?tab=settings) and export it before launching OpenCode:

```bash
# e.g. in ~/.zshrc or ~/.bashrc
export CONTEXT7_API_KEY="your-api-key"
```

The plugin picks up `CONTEXT7_API_KEY` automatically and sends it as an `Authorization` header instead of running the OAuth flow. You can also pass the key through the plugin options. On OpenCode v2:

```json opencode.json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "@upstash/context7-opencode", "options": { "apiKey": "your-api-key" } }]
}
```

On OpenCode v1:

```json opencode.json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [["@upstash/context7-opencode", { "apiKey": "your-api-key" }]]
}
```

## Overriding What the Plugin Adds

Both entries are additive, and an entry you configure yourself always wins. If your `opencode.json` already defines an MCP server named `context7`, the plugin leaves it untouched.

## Usage

The skill triggers on its own when you ask about a library:

- "How do I set up authentication in Next.js 16?"
- "Show me React Server Components examples"
- "What's the Prisma syntax for relations?"

## Available Tools

### context7_resolve-library-id

Searches for libraries and returns Context7-compatible identifiers.

```
Input: { libraryName: "Next.js", query: "app router proxy" }
Output (excerpt):
- Title: Next.js
- Context7-compatible library ID: /vercel/next.js
```

### context7_query-docs

Fetches documentation for a specific library, ranked by relevance to your question.

```
Input: { libraryId: "/vercel/next.js", query: "app router proxy" }
Output: Relevant documentation snippets with code examples
```

## Version Pinning

To get documentation for a specific version, pass it to `context7_query-docs` as `version`:

```
{ libraryId: "/vercel/next.js", query: "app router proxy", version: "16.2.9" }
```

Use the version your project depends on, as written in your package file (`16.2.9`, `^16.2.9`, `15`). Context7 serves that version's documentation or the closest one it has.

## License

MIT
