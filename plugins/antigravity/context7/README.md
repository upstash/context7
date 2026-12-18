# Context7 Plugin for Antigravity

Context7 solves a common problem with AI coding agents: outdated training data and hallucinated APIs. Instead of relying on stale knowledge, Context7 fetches current documentation directly from source repositories.

## What's Included

- **MCP Server** — Connects Antigravity to Context7's documentation service
- **Skills** — A `context7-mcp` skill with instructions on resolving libraries and fetching documentation

## Authentication

Adding the plugin opens the Context7 sign-in in your browser. Sign in, and if the page shows a code, paste it into Antigravity. To check the connection or sign out later, open the plugin and go to **Accounts**.

## Available Tools

### resolve-library-id

Searches for libraries and returns Context7-compatible identifiers.

```
Input: "next.js"
Output: { id: "/vercel/next.js", name: "Next.js", ... }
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

Name the version in your question (for example "Next.js 15"), or let the agent read it from your project. The agent passes it to `query-docs` as `version`, and Context7 serves that version's documentation or the closest one it has.
