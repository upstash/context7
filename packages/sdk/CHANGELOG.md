# @upstash/context7-sdk

## 0.7.2

### Patch Changes

- 98a38b7: Library search results show each title and description on one line, also when the text contains line breaks.

## 0.7.1

### Patch Changes

- 4087030: The SDK now reads a JSON response when the server sends a mixed-case `Content-Type`, such as `Application/Json`. Before, `searchLibrary()` threw a `TypeError` on such a response. Lookalike types such as `application/jsonp` stay on the text path.

## 0.7.0

### Minor Changes

- bdd9bf7: `searchLibrary` returns an empty list (or, with `type: "txt"`, a "No libraries found" message) when nothing matches, instead of throwing a 404 `Context7Error`. Text results label the trust score as "Source Reputation", the same as the MCP server.

## 0.6.0

### Minor Changes

- 158ad26: `search()` JSON results now type the `rank` field on each code and info snippet: the snippet's 1-based place in the reranked order shared by both lists. Sort `codeSnippets` and `infoSnippets` together by `rank` to read the results in the order the text response gives them.

## 0.5.1

### Patch Changes

- 8861808: Honor request timeouts and cancellation while waiting for an asynchronous authentication token provider.

## 0.5.0

### Minor Changes

- 2c6c8e7: Add a typed `search` method that finds relevant documentation without a separate library resolution request.

## 0.4.1

### Patch Changes

- 5a7039b: Add per-request bearer-token providers and Vercel Marketplace resource OIDC validation.

## 0.4.0

### Minor Changes

- 4eff2b9: Fix response type inference for runtime-selected formats, honor disabled retries, and separate deterministic SDK tests from live API integration tests. Calls that forward options whose response format is selected at runtime now correctly return an array-or-string union and may require result narrowing.

  Add production HTTP controls while keeping API-key authentication required: client and per-request timeouts, abort signals, configurable transient HTTP retries, native fetch cache settings, custom fetch/base URL/header/keepalive support, URL validation, response metadata hooks, and structured `Context7Error` fields for status, code, request ID, rate limits, retryability, malformed JSON, and cause.

  Requests now time out after 30 seconds by default. Set `timeout: false` on the client or an individual request to disable the timeout.

## 0.3.1

### Patch Changes

- f327589: Avoid throwing a raw `SyntaxError` when the server returns a non-JSON error body. `HttpClient.request()` now wraps the error-path `res.json()` in a `.catch`, so non-JSON responses (HTML 502s, plain-text 429s, Cloudflare challenge pages) fall back to `res.statusText` and always surface as a typed `Context7Error`.

## 0.3.0

### Minor Changes

- 9412e62: feat: Change SDK default response type from "txt" to "json" for both searchLibrary and getContext methods. AI SDK tools now explicitly use type: "txt" for LLM-friendly text responses.

## 0.2.0

### Minor Changes

- b3cd38a: feat: Simplify SDK API
  - Replace `getDocs()` with `getContext(query, libraryId, options)` - now takes a query parameter for relevance-based retrieval
  - Update `searchLibrary(query, libraryName)` to take both query and libraryName parameters
  - Replace response types: `Library` and `Documentation` instead of `SearchResult`, `CodeDocsResponse`, `InfoDocsResponse`, etc.
  - Remove pagination, mode, topic, and limit options from context retrieval
  - Simplify `GetContextOptions` to only include `type: "json" | "txt"`

## 0.1.0

### Minor Changes

- 5e11d35: Initial release of the Context7 TypeScript SDK
  - HTTP/REST client for the Context7 API
  - `searchLibrary()` - Search for libraries in the Context7 database
  - `getDocs()` - Retrieve documentation with filtering options
  - Environment variable support for API key configuration
