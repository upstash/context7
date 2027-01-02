---
description: Look up documentation for any library
---

# /context7:docs

Fetches up-to-date documentation and code examples for a library.

## Usage

```
/context7:docs <library> [query]
```

- **library**: The library name, or a Context7 ID starting with `/`
- **query**: What you're looking for (optional but recommended; run the command once per distinct concept, unless asking how they interact)

## Examples

```
/context7:docs react hooks
/context7:docs next.js authentication
/context7:docs prisma relations
/context7:docs /vercel/next.js 16.2.9 app router
/context7:docs /supabase/supabase row level security
```

## How It Works

1. If the library starts with `/`, it's used directly as the Context7 ID
2. Otherwise, `resolve-library-id` finds the best matching library
3. `query-docs` fetches documentation relevant to your query
4. Results include code examples and explanations

## Version-Specific Lookups

Keep the base library ID and include the version in the question:

```
/context7:docs /vercel/next.js 16.2.9 proxy
/context7:docs react 19.2.8 use hook
```

Pass the requested or project-pinned version as the separate `version` input to `query-docs`. For the first example, use `libraryId: "/vercel/next.js"` and `version: "16.2.9"`. Omit `version` for the latest documentation. Context7 may return the closest available version.
