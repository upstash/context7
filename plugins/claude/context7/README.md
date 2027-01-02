# Context7 Plugin for Claude Code

Context7 solves a common problem with AI coding agents: outdated training data and hallucinated APIs. Instead of relying on stale knowledge, Context7 fetches current documentation directly from source repositories.

## What's Included

This plugin connects Claude Code to Context7's hosted MCP server (`https://mcp.context7.com/mcp`), with no local Node.js, npm, or npx required.

## Installation

Add the marketplace and install the plugin:

```bash
claude plugin marketplace add upstash/context7
claude plugin install context7@context7-marketplace
```

## Authentication

After installing the plugin, restart Claude Code and run:

```
/mcp
```

Select Context7 and follow the browser sign-in flow. No API key is required.

The plugin does not read `CONTEXT7_API_KEY`. To use an API key, for example on a headless, SSH, or CI host, run `npx ctx7 setup --claude` or add the MCP server manually as described in [All MCP Clients](https://context7.com/docs/resources/all-clients).

## Data and Privacy

The plugin sends only the tool-call parameters that the model writes, such as the library name and the question, to the Context7 MCP server, together with your Context7 OAuth token. The plugin does not run local commands or hooks. See the [Context7 privacy policy](https://context7.com/privacy) for how Context7 handles this data.

## Available Tools

### resolve-library-id

Searches for libraries and returns Context7-compatible identifiers.

```
Input: "next.js"
Output: { id: "/vercel/next.js", name: "Next.js" }
```

### query-docs

Fetches documentation for a specific library, ranked by relevance to your question.

```
Input: { libraryId: "/vercel/next.js", query: "app router proxy" }
Output: Relevant documentation snippets with code examples
```

## Usage Examples

The plugin works automatically when you ask about libraries:

- "How do I set up authentication in Next.js 16?"
- "Show me React Server Components examples"
- "What's the Prisma syntax for relations?"

## Version Pinning

Keep the base library ID and pass the requested or project-pinned version separately to `query-docs`:

```json
{ "libraryId": "/vercel/next.js", "query": "app router proxy", "version": "16.2.9" }
```

Omit `version` for the latest documentation. Context7 may return the closest available version. Check the source before relying on version-specific behavior.
