# @upstash/context7-mcp

## 4.9.23

### Patch Changes

- b289978: Keep each library title, description and source on one line in `resolve-library-id` results, so text from a library cannot add lines that look like the tool's own output. When the Context7 API cannot be reached, does not answer in time or returns an invalid response, tools now say which of these happened, and the raw exception text goes only to the server log.

## 4.9.22

### Patch Changes

- 69838ce: grep-code sends several paths as paths, so the answer names each path that is not in the repository.
- 32d8b25: The default server instructions ask agents to call Context7 when they are not sure of a detail or a version is named, instead of before all library code. The instructions and tool descriptions also say that Context7 covers apps, servers, developer tools and small projects.

## 4.9.21

### Patch Changes

- 0140d29: Add `query` to `get-upgrade-guide`: the tool returns only the changes that match it, or a short overview of the whole upgrade, instead of long pages.
- 0787f1a: The hosted instructions A/B test leaves out callers with experimental tools: they keep the instructions of those tools.
- b7915d6: The hosted server can give an experimental tool to a percentage of the callers who did not turn on any. Each tool's percentage starts at 0.

## 4.9.20

### Patch Changes

- bcba361: Show the native sign-in prompt in the Claude Code CLI (2.1.349 and later) when an anonymous caller reaches the hosted monthly limit.
- 6bbb0fa: Start sign-in in GitHub Copilot CLI when an anonymous caller reaches the hosted monthly limit.
- abd1e4b: The experimental `grep-code` tool accepts up to 100 lines for `-A`, `-B` and `-C`, and `ctx7 code -C` accepts up to 100 for a grep, instead of 10. The API must accept more than 10 lines first: Context7 Cloud and any custom `CONTEXT7_API_URL`.
- 767eb78: The experimental `grep-code` tool takes `-o` (only the matching text) and `-v` (the lines that do not match), and accepts a list of up to 4 paths, as ripgrep does.
- f7c1049: Match the file lists of ripgrep 15.1 for every `type` of `grep-code`, add the types `sh`, `toml`, `html`, `css` and `vue`, and accept the argument names of other agents' grep tools, flags sent as text, and lists of globs.
- c8bbefa: The hosted server logs the argument names, never the values, of an experimental code tool call that it refuses.
- 3408924: The experimental `read-code` tool accepts a line range in `file_path` together with a different `limit`. It reads the shorter of the two and says so, instead of refusing the call. Its description now states the 8,000-character limit of a read without a line range.
- 65169f9: Read client names with spaces from the user agent, so hosted VS Code requests carry their client name.

## 4.9.19

### Patch Changes

- abb51f9: Show the native sign-in button in Claude Code Desktop when an anonymous caller reaches the monthly limit.
- 1fbc427: The experimental `submit-docs-feedback` tool now asks agents to describe the result in their own words and avoid quoting the user.
- 4dd5c28: Start native sign-in in OpenCode 2 and Oh My Pi when an anonymous caller reaches the monthly limit.

## 4.9.18

### Patch Changes

- aa8e2fc: With the experimental source code tools on, `grep-code`, `glob-code` and `read-code` load up front in Claude Code, and the server instructions and tool descriptions say more clearly when to read source, when to use the docs, and when to use the agent's own tools. Sessions without experimental tools do not change.
- 74e0f83: Keep the full Context7 lookup rule before upgrade guidance and clarify when to compare version numbers alone.

## 4.9.17

### Patch Changes

- 6b5d6f7: Clients that support MCP Tasks get the result of a first source index sooner. The first call waits up to 25 seconds, as it does for other clients, and each task poll waits for the index at the API for up to 30 seconds instead of returning at once.

## 4.9.16

### Patch Changes

- fd821b0: Gradually offer sign-in to supported clients when a hosted documentation lookup hits the monthly anonymous limit. Compatible clients can prompt for OAuth, and terminal users get instructions for their client.
- 9d04126: Offer browser sign-in on supported local clients when a documentation lookup reaches the anonymous monthly limit. All local MCP clients sharing the saved teamspace key can reuse it for tool discovery and calls.
- 5f04eb8: Code tool fixes: a code task whose final answer is a 404, such as a path that is not indexed, now returns that answer instead of "Unknown task". `head_limit` 0 returns the largest page instead of one result. The "being indexed" answer no longer says that every code tool call gives the same result. The CLI syntax in the API's hints is removed.
- 6ec8a6d: Agents can identify the tool they rate in submit-docs-feedback.
- 17923a3: Clarify when to narrow a short or symbol-only `grep-code` search and when to request the next page with `offset`.
- eb3cdad: Allow `glob-code` to follow file list offsets above 10,000 without repeating a page. Reject invalid offsets before sending a request.
- 23753b3: The code tools wait up to 25 seconds, instead of 5, for a library source that is indexed on first use, so most first calls return the source instead of "being indexed". A client that supports MCP Tasks still gets its task within 5 seconds. When the API limits a caller's code requests, the answer now says how long to wait before a call can succeed.
- a35e380: Source tasks respect the retry delay when the API limits polling.

## 4.9.15

### Patch Changes

- b7ede8a: Allow experimental `grep-code` users to set `include_owner` to show enclosing declarations for matching lines when available.
- bc644c3: Keep experimental source tools on the requested repository, revision and file. Report conflicting selectors and unsupported grep options. Preserve full read ranges so the API can suggest the next page after 200 lines.
- 4bdf23e: Remove the experimental code navigation tools: `find-calls`, `find-callers`, `find-callees`, `trace-call-path`, `search-code`, `analyze-impact` and `get-repo-map`. The source code tools `grep-code`, `glob-code`, `read-code` and `find-symbol` stay. The `behavior` search of `grep-code` and the `implementations` operation of `find-symbol` came only with code navigation, so they go too. A saved `code-navigation` choice now turns on these source code tools.
- 368e827: Describe a bare major or major.minor `fromVersion` and `toVersion` of the upgrade guide as the newest release of that line, as the API reads them
- 5d81787: Reject invalid repository selectors and conflicting revisions before a code lookup. The experimental `grep-code` tool now rejects line ranges in `path` and directs callers to `read-code`.

## 4.9.14

### Patch Changes

- 42c2d12: Measure MCP code request latency with finer Prometheus buckets between 50 ms and 2.5 seconds.
- c2b859d: Guide agents to the right tool for each question when the full experimental catalog is enabled.

## 4.9.13

### Patch Changes

- 902ba20: Report successful tool listings and the known tools they contain in Prometheus.
- 699edbf: Use `view: "sites"` on experimental `analyze-impact` to inspect individual calls. Set `include_targets: true` on `search-code` to follow graph links from lexical results.
- c224571: Attribute MCP requests on /mcp/oauth to the OAuth route in telemetry.
- 5b93b67: Validate find-symbol options and let agents select a reference target independently of the files they search.

## 4.9.12

### Patch Changes

- 8982579: Report stale navigation targets, expired pages and unavailable operations with guidance for the next request.
- 3593c09: Report code requests by operation and result in Prometheus. Separate empty searches, index waits, live polls and stored task results.
- 3c1078e: Use the experimental `find-calls` tool to get direct callers and callees in one request when the server enables it.
- e20a7cf: Log the User-Agent product name and version with each rejected HTTP request
- 11c5d6b: Find implementations and overrides reported by SCIP with the experimental `find-symbol` operation `implementations` and `ctx7 code --op implementations`.
- 11c5d6b: Find ranked source excerpts for a question with `behavior: true` on experimental `grep-code` or `ctx7 code --op behavior`.

## 4.9.11

### Patch Changes

- 770b7bc: Remove `antigravity/alwaysLoad` from tool `_meta`. When Antigravity's prompt budget is tight it evicts alwaysLoad tools from both `Eager:` and `Lazy:` instead of falling back, so `resolve-library-id` and `query-docs` become uncallable. `anthropic/alwaysLoad` is unchanged.

## 4.9.10

### Patch Changes

- eced010: While a repository's source is being indexed, the code tools keep the server's note on how long indexing has run, and say when to call again and for how long, instead of asking for exactly one more call.
- 6c38baf: Add call navigation, impact analysis, behavior search and module maps to the experimental tools. Enable Code navigation in the dashboard or use the existing experimental flag. Documentation defaults stay unchanged.
- 9ff8295: Add the experimental `diff-code` MCP tool and the `ctx7 diff` command: compare a library's source code between two git tags (changed exported symbols, changed files or the unified diff).

## 4.9.9

### Patch Changes

- ab2af75: Send the client's conversation ID (from a tool call's `_meta`) to the Context7 API, so calls from one agent conversation can be grouped in usage analytics.

## 4.9.8

### Patch Changes

- f190b6a: Set `antigravity/alwaysLoad` on the tools that already set `anthropic/alwaysLoad`, so Antigravity loads them up front instead of showing the model only their names.

## 4.9.7

### Patch Changes

- 605fce7: Make the directive first line and the "when to call" tool descriptions the default for every server, including stdio and self-hosted installs, so Codex and other agents call Context7 more often before they write library code.
- 54d76b9: The hosted server can take the instructions A/B treatment text from the experiment config at startup, so a new prompt can be tested without a release. Stdio and self-hosted servers are not affected.

## 4.9.6

### Patch Changes

- 25091db: The instructions A/B test's treatment arm now starts with a first line that says when to call Context7 and when to skip it, which Codex shows for deferred tools.

## 4.9.5

### Patch Changes

- 67e9334: The hosted HTTP server counts a team skill as loaded (`load`) when an agent reads its `SKILL.md`, which is how hosts load a listed skill. Reads of the skill's other files are still file reads (`read`), and `skills/get` calls are still counted as `get`.
- 12a2f20: The treatment arm of the hosted instructions A/B test also gets new first sentences in the `resolve-library-id` and `query-docs` descriptions. They say when to call the tool and when to skip it, so clients that hide the server instructions (Copilot CLI, Cursor, Antigravity) still see when to call. The control arm, stdio and self-hosted servers keep the current descriptions.

## 4.9.4

### Patch Changes

- 67cc4fd: The hosted server sends instructions A/B test exposures as one batch a minute, with each caller and client once a day, instead of one request per initialize.
- 7f55f9d: The code tools take a GitHub repository in a new `repo` parameter, as `owner/repo` or its URL, and read any public GitHub repository. `libraryId` still works as an alias.
- 6053b95: Stdio and self-hosted servers now serve the current server instructions, and `resolve-library-id`, `query-docs` and `submit-docs-feedback` set `_meta["anthropic/alwaysLoad"]`, so Claude Code loads them up front. This was the treatment of the hosted instructions A/B test, where it doubled the share of Claude Code users who query docs. The previous instructions are removed. On the hosted server, the control arm of a future test gets this production text, and a test changes only the treatment arm.

## 4.9.3

### Patch Changes

- 30a0391: A code tool task ends as soon as the Context7 API reports its final answer. Before, a task whose index failed kept the agent waiting for up to 30 minutes.
- 750cd0e: The server instructions now tell the agent to call Context7 before it writes any answer with code, configuration, commands, or API details from a library, runtime, tool, or service. They list the cases that agents often answer from memory and name no specific libraries. They also say when not to call (routine commands and edits, docs already fetched), what to do when Context7 has no match or returns an error, and that user and project instructions come first. `resolve-library-id` and `query-docs` now set `_meta["anthropic/alwaysLoad"]`, so Claude Code loads them up front instead of deferring them behind tool search.
- 16e5f28: The hosted server can run an A/B test of the server instructions. With `CONTEXT7_INSTRUCTIONS_EXPERIMENT=remote`, it reads the test's config (experiment ID and control share, kept in context7app's Redis) once at startup from `/api/v2/mcp/instructions-experiment`, so a change needs only a restart. The control share of callers gets the previous instructions without `alwaysLoad`; the rest get the current ones. Without the config, or when the app cannot be reached, everyone gets the previous instructions. An HMAC of the caller's own credential (the API key hash, or the user ID of an OAuth token or JWT) with `MCP_CLIENT_IP_ASSERTION_KEY` keeps each person in one arm across sessions and token refreshes. Anonymous callers get no arm. While the test runs, `tools/list` and `server/discover` are not shared across callers, API calls carry the arm as an encrypted `X-Context7-Instructions-Assertion`, and each instructions request is reported to context7app as an exposure. Stdio and self-hosted servers without the variable are not part of it. Until the rollout ends, they and every caller the test cannot place keep the previous instructions without `alwaysLoad`, so only the treatment arm of the hosted test gets the new instructions.

## 4.9.2

### Patch Changes

- 1783909: While a library's source is being indexed, the code tools answer with an MCP task for clients that declare the Tasks extension (`io.modelcontextprotocol/tasks`). The client waits for the index and the agent gets the real result. The Context7 API keeps the task, so the server needs no new setup. Other clients get the same answer as before.
- 91bd0aa: The hosted HTTP server reports team skill calls (skills/list, skills/get and file reads) to the Context7 app once a minute and at shutdown, with pseudonymous caller IDs, for the Skills over MCP admin page.

## 4.9.1

### Patch Changes

- 41f84a1: The hosted HTTP server sends the version of the snapshots it holds in `X-Context7-Snapshot-Version`, so polls without a change skip the download again.

## 4.9.0

### Minor Changes

- 4c98769: The hosted HTTP server serves the Agent Skills a teamspace installed in the Context7 dashboard over the MCP skills extension, next to the `context7-mcp` skill.

## 4.8.0

### Minor Changes

- 3e98f32: Serve the context7-mcp skill through the MCP skills extension (SEP-2640).
- 32dccfd: Agents pass the version a project uses as its own value, not as a suffix of the library ID. `query-docs` (MCP and pi) takes a `version` input and `ctx7 docs` a `--tag` option, sent to `/v2/context` as `version`; Context7 serves that version or the closest one it has. `resolve-library-id` no longer lists versions.

## 4.7.3

### Patch Changes

- 159156f: Replace the experimental `query-code` tool with `grep-code`, `glob-code`, `read-code` and `find-symbol`. `query-code` is removed; a dashboard choice that turned it on now turns on the new tools. They take the parameters of the Grep, Glob and Read tools that coding agents have, so agents search the library instead of the local project.

## 4.7.2

### Patch Changes

- f5f2e4e: Serve the dashboard's experimental tools choice without a lookup per request. The hosted HTTP server (with `MCP_CLIENT_IP_ASSERTION_KEY`) keeps every user's choice in memory, refreshed from the Context7 app's snapshot endpoint every 15 seconds. Other servers ask the Context7 API at most once per credential every five minutes (two minutes after a failure), with at most 32 lookups in flight.

## 4.7.1

### Patch Changes

- d80a84c: While a library's source is being indexed, `ctx7 code` and `query-code` now say to call again for up to 3 minutes instead of at most twice: a first index usually takes 1 to 3 minutes. When the server message already gives this rule, the clients no longer repeat it.
- d53d88d: The research preview is now called experimental tools. Each signed-in user picks the experimental tools to list at Settings > MCP Tools in the Context7 dashboard, where "All experimental tools" also includes tools added later. The old flags (`--research-preview`, `CONTEXT7_RESEARCH_PREVIEW=1`, `?research_preview=1`) and the new `--experimental`, `CONTEXT7_EXPERIMENTAL=1` and `?experimental=1` still turn on every experimental tool.
- 6e469e3: Update `@modelcontextprotocol/node` to 2.1.2 and `@modelcontextprotocol/server` to 2.4.0, which bring in security fixes for `@hono/node-server`, `hono` and their dependencies.
- 0718ba8: `query-code` no longer greps a docs-style `query` of several words, which matched nothing: it answers with a correction that `pattern` is a regex matched within one line. A one-word `query`, or a phrase with `fixed_strings`, still works as the pattern. `pattern` now takes up to 1000 characters, like the server.
- c5e26f6: Describe query-code references as name matches, resolved only for libraries with a SCIP index

## 4.7.0

### Minor Changes

- d451493: Add a `page` argument to the `get-upgrade-guide` research preview tool: a long guide now comes in pages, each in full detail. Page 1 starts with everything needed to migrate (summary, before you start, codemods, breaking changes, deprecations), which continues on the next pages when it is longer than one page; behavior, config and API changes follow. A guide is served only once it is complete, so its pages always fit together; until then the tool says it is being prepared and when to call again, or that it could not be prepared.

### Patch Changes

- f2daacb: `get-upgrade-guide` no longer tells the agent never to retry a guide that could not be prepared: the agent uses `query-docs` now and calls again only after the time the answer gives. Telemetry records an unavailable guide as `unavailable` and a page past the last as `invalid`, instead of `not_found`; neither is shown to the agent as an error.

## 4.6.0

### Minor Changes

- 2111b92: Add the `query-code` MCP tool and the `ctx7 code` command. They search and read a library's source code at the version its docs describe: `grep` with ripgrep's options, plus `definition`, `references`, `outline`, `read` and `list`. `ctx7 library` marks the libraries whose source is searchable, and `resolve-library-id` does so with the research preview on. The MCP tool is part of the research preview: it is listed only with `--research-preview`, `CONTEXT7_RESEARCH_PREVIEW=1` or `?research_preview=1`.
- 7765f35: Add the `get-upgrade-guide` research preview tool: everything that changes between two versions of a library in one response, from the release notes and guides of every release in between and the public API diff of both versions.

## 4.5.1

### Patch Changes

- fc65a5a: Keep the teamspace library-filter notice in resolve-library-id results when no libraries match.

## 4.5.0

### Minor Changes

- 7836c58: Research preview: a `submit-docs-feedback` tool sends feedback on the documentation that `query-docs` returned: a score from 0 to 5, what was wrong, and a short comment. It is listed only with research preview on: `--research-preview` or `CONTEXT7_RESEARCH_PREVIEW=1` for stdio, and `?research_preview=1` on the MCP URL for the hosted server. With research preview on, the server instructions also ask the agent to send this feedback after it answers. API calls carry `X-Context7-Research-Preview: 1`, so Context7 can count how many people use the research preview.

### Patch Changes

- 5f41ea5: Record whether an OAuth client uses a Client ID Metadata Document or a registered client ID in MCP authentication telemetry.
- c964733: In stdio mode, an API key that is an unset variable placeholder (`${CONTEXT7_API_KEY}` or `$CONTEXT7_API_KEY`) now counts as no key: the server falls back to `CONTEXT7_API_KEY`, and when that is not usable either it logs one warning and runs without a key. Before, it sent the placeholder as the key and every tool call failed with 401. Gemini CLI passes the placeholder through when the user skips the Context7 extension's API key prompt. API keys are now trimmed, so a key with surrounding spaces is sent without them. The HTTP transport is unchanged.

## 4.4.4

### Patch Changes

- 66e4771: Reject `--port=<n>` and `--api-key=<key>` with incompatible transports, matching the space-separated forms.
- 6a54ec3: `--port` rejects values that are not an integer from 0 to 65535, and the port-in-use retry stops at 65535 instead of crashing.
- 5a2b651: Narrow the "Do not use for" line in the server instructions and rule templates so agents use Context7 when they port code between libraries, platforms, or SQL dialects.

## 4.4.3

### Patch Changes

- 1b00727: Update the MCP SDK to `@modelcontextprotocol/server` 2.3.1 and `@modelcontextprotocol/node` 2.1.1, which converts tool schemas lazily, so each per-request server costs less to build. On the 2026-07-28 protocol, `tools/list`, `prompts/list`, `resources/list`, `resources/templates/list` and `server/discover` now return `ttlMs: 3600000` and `cacheScope: "public"`, so clients can reuse them for an hour instead of listing on every request. `resolve-library-id` now sets `isError: true` when the library search fails; a search with no matches is still a normal result.

  On SIGTERM the HTTP server now finishes the requests on open connections before it closes the MCP handler, and answers them with `Connection: close`. Before, those requests got HTTP 499 or 500 from the closed handler, and the shutdown hit its 5 s limit and exited with code 1. The SDK's rejections of malformed client requests are now logged as one line without a stack trace.

## 4.4.2

### Patch Changes

- e824044: Advertise a server title and scalable icons (SVG and a 512x512 PNG) in the MCP handshake and the server card.

## 4.4.1

### Patch Changes

- 7cbd5fd: Consume request/cancellation pairs contained in the same JSON-RPC batch before dispatch. This prevents the legacy stateless HTTP transport from leaving the response stream open when cancellation suppresses the terminal protocol response.

## 4.4.0

### Minor Changes

- 2d57b23: Add a `foreign` mode to the OAuth audience check on the hosted HTTP transport. `MCP_OAUTH_AUDIENCE_ENFORCEMENT=foreign` answers HTTP 401 (`WWW-Authenticate: Bearer error="invalid_token"`, "This token was issued for another server. If you connect through a gateway or proxy, use a Context7 API key instead.") to a Clerk OAuth JWT whose `aud` names another server, and still admits a token with no `aud`, which grants authorized before Clerk's "Include Audience" setting carry on every refresh. `observe` (the default) and `required` are unchanged. The query string of an audience on an allowed host is ignored, since Cursor writes the configured MCP URL (`https://mcp.context7.com/mcp?client=codex`) into `resource`; on any other host it is kept. The `audienceMismatch` log line now carries `outcome=accepted|rejected` and is written at most once per token per hour instead of every ten minutes.

### Patch Changes

- 2882596: Verify Microsoft Entra token signatures before looking up the audience, and cap the Entra config cache.
- 615e72b: Update the Next.js examples in the tool descriptions, the CLI rule and the bundled skill: the version example is now `/vercel/next.js/v16.2.9`, and the prompts use Next.js 16.

## 4.3.0

### Minor Changes

- 2c0f362: Add an optional `language` argument to `query-docs`. When the agent knows the programming language the user writes in, Context7 ranks code examples in that language first.

## 4.2.1

### Patch Changes

- c30f279: Verify OAuth JWT access tokens from the authorization server (Clerk) strictly on the hosted HTTP transport: signature, issuer, a `typ` of `at+jwt`, expiry with a minute of clock tolerance, and the token's `aud`. Clerk ID tokens and session JWTs, which share the issuer, now get HTTP 401. The audience is compared against the `RESOURCE_URL` origin, `/mcp` and `/mcp/oauth` (override with `MCP_OAUTH_ALLOWED_AUDIENCES`); `MCP_OAUTH_AUDIENCE_ENFORCEMENT` defaults to `observe`, which admits a mismatch and logs the OAuth client ID and audience (once per token every ten minutes), and `required` answers 401. These JWTs count as `oauth` in authentication telemetry, a token the Context7 API rejects on a tool call is challenged on the next request, and a rejected OAuth token now stays rejected in the per-replica cache for ten minutes instead of thirty seconds.
- dd48abc: query-docs now sets `isError` on its result when the documentation request fails (invalid library ID, API or network error), so clients that branch on `isError` no longer treat the error text as documentation.
- 6116042: Report the actual assigned HTTP port when `--port 0` requests an ephemeral port.

## 4.2.0

### Minor Changes

- 48eb9f0: Require credentials on the HTTP `/mcp` endpoint by default. Set `MCP_AUTH_ENFORCEMENT=observe` to keep anonymous `/mcp` access and record privacy-safe authentication migration events; `/mcp/oauth` and Claude Code plugin requests keep their challenge in both modes. `/mcp/oauth` stays as a compatibility alias, each endpoint publishes its own OAuth protected-resource metadata, an empty or scheme-only `Authorization: Bearer` header counts as a missing credential, and CORS responses expose `WWW-Authenticate` and `MCP-Session-Id`.

### Patch Changes

- 126379b: Answer an expired or revoked OAuth access token (`oat_…`) on the hosted HTTP transport with an HTTP 401 and a `WWW-Authenticate: Bearer error="invalid_token"` challenge, so MCP clients refresh the token instead of showing a tool error. The server checks the token against the Context7 API before serving the request, caches the verdict in memory per token hash for about a minute on each replica, and fails open when the check is unavailable. Set `MCP_OAUTH_TOKEN_VALIDATION=off` to disable the check. When the Context7 API still rejects an OAuth token on a tool call, the tool text now says the sign-in expired instead of describing API keys.

## 4.1.3

### Patch Changes

- afdd129: Over HTTP, answer `subscriptions/listen` with an acknowledgement and an immediate `complete` result instead of a "Subscription limit reached" error, and stop logging those refusals. Context7 has no change notifications, so the stream closes at once. Stdio subscriptions stay disabled. Removes the `MCP_MAX_SUBSCRIPTIONS` setting.
- 2b7c4f0: Update the undici dependency to 7.30.

## 4.1.2

### Patch Changes

- 16095a9: Update CLI prompt, terminal display, and browser launch dependencies. The CLI now declares Node.js 22.13 or later, which its dependencies already need. Update the MCP server JWT and OpenTelemetry dependencies.
- 72181dd: Serve a SEP-2127 server card at `/mcp/server-card`.

## 4.1.1

### Patch Changes

- 5ed5e9a: Disable unused MCP notification subscriptions so clients do not hold open SSE streams for static tool, prompt, and resource collections.

## 4.1.0

### Minor Changes

- 915abfe: Add bounded OpenTelemetry metrics for MCP requests, tools, authentication, and upstream API calls, exposed for Prometheus on the HTTP server's internal telemetry port.

## 4.0.7

### Patch Changes

- 0087bab: Allow the Claude Code plugin to use anonymous access when its API key header is empty.

## 4.0.6

### Patch Changes

- 5a7039b: Add per-request bearer-token providers and Vercel Marketplace resource OIDC validation.
- 80e681a: Return sanitized JSON-RPC errors for rejected MCP request bodies.

## 4.0.5

### Patch Changes

- 21c3dd4: Require authentication and track usage separately for the Claude Code plugin.
- 4e980f6: Increase the default HTTP subscription capacity and allow deployments to configure it with `MCP_MAX_SUBSCRIPTIONS`.
- 2a851fc: Remove the legacy AES-CBC client-IP header now that authenticated assertions are deployed.

## 4.0.4

### Patch Changes

- 8fa6c6b: Honor the advertised `X-Context7-API-Key` header in HTTP MCP requests.
- 794cc6b: Authenticate hosted MCP client-IP forwarding with short-lived AES-GCM assertions.

## 4.0.3

### Patch Changes

- 769c6cd: Advertise Clerk as the OAuth authorization server so clients validate authorization responses against the issuer that Clerk returns.

## 4.0.2

### Patch Changes

- 67528f2: Add a 60s `AbortSignal.timeout()` to both Context7 API calls in `lib/api.ts`. Without a signal a stalled backend call rides undici's ~300s default before failing. 60s is generous: these are vector queries with p99.9 ~3.2s, and no request exceeded 30s across a full day of production traffic.
- c68104e: Disable SSE keepalive heartbeats on the HTTP handler (`keepAliveMs: 0`). Every tool is a millisecond vector query, so no legitimate exchange needs a heartbeat — but a hung exchange kept alive by heartbeats can never be reaped by a proxy's stream idle timeout. One such hang is deterministic: a 2025-era JSON-RPC batch carrying a request plus its own `notifications/cancelled` gets no response for the cancelled request (per spec), the SDK transport then never closes the stream, and heartbeats kept it alive until the gateway's 1200s hard cap — the dominant source of leaked upstream connections in the 2026-08-11 mcp.context7.com outage. With heartbeats off, silent hangs go idle and the proxy reaps them at its idle timeout.

## 4.0.1

### Patch Changes

- af7e4ad: Stop forcing `responseMode: "sse"` on the HTTP handler and use the SDK default `"auto"` instead. Forcing `"sse"` put every response on an SSE stream, and those streams were not released: concurrent upstream streams went from ~10 before v4.0.0 to over 5000, exhausting the gateway connection pool and returning 503 `reset reason: overflow` on `mcp.context7.com`. Traffic and latency were unchanged over that period, so the growth was not load.

  With `"auto"` a request is answered with a single JSON body unless a handler emits a related message before its result, which upgrades that one exchange to SSE. No tool emits progress today, so modern-protocol responses are now plain JSON. The 2025-era legacy fallback is constructed without a `responseMode` and still streams over SSE, so it is unaffected.

## 4.0.0

### Major Changes

- 8d52608: Migrate the MCP server to the v2 SDK (`@modelcontextprotocol/{node,server,client}` 2.0.0) and the 2026-07-28 protocol revision. HTTP serving is now stateless for both modern and legacy clients, and Redis-backed sessions are removed.

## 3.2.5

### Patch Changes

- beded6c: Bump `undici` to 7 and require Node.js >= 20.18.1. On Node 26+ (internal undici 8) the bundled undici 6 `setGlobalDispatcher` wrote a global-dispatcher symbol the built-in `fetch` no longer reads, so `HTTPS_PROXY` and custom-CA settings were silently ignored and requests failed with `ENOTFOUND` behind CONNECT proxies. undici 7 writes both symbols, restoring proxy and CA support. Node 18 is no longer supported (EOL; undici 7 requires Node >= 20.18.1).
- 1c081df: Improve query prompts so agents request relevant library documentation instead of passing the task to complete.

## 3.2.4

### Patch Changes

- c61a565: Bump jose from 6.1.3 to 6.2.3.

## 3.2.3

### Patch Changes

- 41878ec: Skip loopback (`127.0.0.0/8`), link-local (`169.254.0.0/16`), CGNAT (`100.64.0.0/10`), IPv6 loopback (`::1`), IPv6 link-local (`fe80::/10`), and IPv6 unique-local (`fc00::/7`) addresses when extracting the client IP from `X-Forwarded-For`, so proxy-internal hops no longer pollute the reported client IP.
- 33229cb: Clarify the `query-docs` query description so it asks for a single concept per query. When a question spans multiple distinct topics, callers are now told to make a separate query per concept instead of combining them (unless the question is about how the concepts interact), which avoids diluted, shallow results. Applied consistently across the MCP server, CLI, pi, and AI SDK tools.

## 3.2.2

### Patch Changes

- 2253765: Validate Enterprise-Managed Auth (id-jag) access tokens at the MCP server, so MCP clients can authenticate to Context7 through an enterprise IdP (Okta) via the MCP Enterprise-Managed Authorization extension.

## 3.2.1

### Patch Changes

- 8123b51: Restore Node 18 support by pinning undici to ^6.26.0 and commander to ^13.1.0, which dropped the Node 20+ engine requirements that caused a "File is not defined" crash on startup.

## 3.2.0

### Minor Changes

- c921c8b: Replace the in-result sign-in nudge with an MCP form elicitation. When the backend signals (via `X-Context7-Auth-Prompt: 1`) that an anonymous client has crossed the per-IP threshold, the MCP server now fires an `elicitation/create` request instead of appending instructions into the tool result.
  - Surfaces the `npx ctx7 setup --<client> --mcp[ --stdio] -y` command in a client-rendered dialog rather than as model-visible text. The previous text-injection approach was treated as untrusted instruction content by some agents; elicitations are delivered out-of-band to the user so they bypass that path entirely.
  - Gated on the client advertising the `elicitation` capability — clients without it see no nudge, which is a safe no-op.
  - Presents a two-option radio: "I'll run the command to sign in" or "Continue anonymously with smaller limits".
  - The server holds no suppression state: the backend emits the header at most once per MCP session, so the dialog is shown whenever the header is present. Frequency is owned entirely by the backend.
  - Fire-and-forget: the elicitation does not block or alter the surrounding tool response.

### Patch Changes

- cb6aee1: Bump runtime dependencies: `@modelcontextprotocol/sdk` 1.25 -> 1.29, `undici` 6 -> 7, and `zod` 4.3 -> 4.4.
- fcdc36e: Advertise empty `prompts` and `resources` capabilities with no-op `prompts/list`, `resources/list`, and `resources/templates/list` handlers. Some MCP clients (e.g. opencode) call these unconditionally and treat `-32601 Method not found` as a fatal connection error rather than honoring the negotiated capabilities, which previously prevented the server from loading.

## 3.1.0

### Minor Changes

- 1fb2d42: Add multi-tenant Microsoft Entra ID validation for MCP tokens. The server now detects inbound Entra v2 tokens by issuer pattern, fetches per-teamspace configuration (`tenantId`, `audience`, `requiredScope`) from the Context7 app, and verifies the token against the matching tenant's JWKS, enforcing the required scope claim when configured. User resolution happens downstream in the Context7 app against a pre-provisioned user mapping table — the MCP server only validates. Per-tenant JWKS cache and a 5-minute in-memory config cache keyed by JWT audience reduce overhead under load.

## 3.0.0

### Major Changes

- af6a7b5: Convert the stateless MCP implementation to a stateful one using Redis for session management.

### Patch Changes

- 3d73145: Reduce Redis writes on `refresh` by checking the remaining TTL first and only issuing `EXPIRE` when the session is within one day of expiry.

## 2.3.0

### Minor Changes

- 34fda7d: Prompt anonymous users to sign in. After the backend signals (via the `X-Context7-Auth-Prompt: 1` response header on `/v2/libs/search` or `/v2/context`) that an anonymous client has crossed the per-IP threshold, the MCP server appends a one-time sign-in invitation to the tool result.
  - Both **stdio** and **HTTP** transports surface the same nudge: a tool-result notice asking the assistant to run `npx ctx7 setup --<client> --mcp -y` (with `--stdio` appended when the MCP server is running on stdio) after explicit user confirmation. The CLI handles OAuth and writes credentials into the MCP client's config; the user restarts their MCP server / editor to pick up the new credentials.
  - Detects the calling client from `X-Context7-Client-IDE` / User-Agent and selects the matching CLI flag (`--cursor`, `--claude`, `--codex`, `--opencode`, `--gemini`); falls back to interactive setup when unknown.
  - HTTP transport remains stateless — the threshold is tracked by the backend (per-IP, 24h TTL), the MCP server only reacts to the signal.

## 2.2.5

### Patch Changes

- 187287c: Accept hallucinated argument names on `tools/call` requests by rewriting them to the canonical names before validation. `userQuery` and `question` are mapped to `query` on either tool; on `query-docs`, `context7CompatibleLibraryID`, `libraryID`, and `libraryName` are mapped to `libraryId`. Some LLM clients produce these alternative names — likely echoing phrasing from each tool's description — and previously triggered `Invalid input: expected string, received undefined` errors. `libraryName` is only rewritten on `query-docs` calls because it is the canonical arg for `resolve-library-id`. Tool input schemas published via `tools/list` are unchanged: canonical names remain the documented required fields, the rewrite is purely a server-side compatibility shim that runs only on `tools/call` and only when the canonical key is absent.
- 78b9826: Exit the stdio MCP server when the parent process closes its stdio. Previously, if the parent (e.g. Claude Code) was force-killed shortly after a tool call, an idle undici keep-alive socket to the Context7 API would keep libuv's event loop alive past stdin EOF, leaving an orphaned `node` process that consumed memory until the kernel tore the socket down (which on Cloudflare-fronted endpoints can take hours). The server now listens for `end`/`close` on stdin and `SIGHUP` and exits cleanly. Fixes #2542.

## 2.2.4

### Patch Changes

- d0e4a48: Create a fresh `McpServer` per HTTP request. Sharing one across requests let any concurrent `transport.close` clear the shared `Protocol._transport`, which broke `sendNotification` for in-flight long-running tool calls.
- 1aa3430: Remove research mode entirely from the MCP server and CLI. The `query-docs` MCP tool no longer accepts or forwards a `researchMode` parameter, and the CLI no longer exposes a `--research` flag on `ctx7 docs`.

## 2.2.3

### Patch Changes

- 772da3a: Stream MCP tool responses over SSE so HTTP headers flush before client `fetch` timeouts. Switching `enableJsonResponse` to `false` makes the SDK return the HTTP response synchronously after request validation, so headers are sent in milliseconds instead of being buffered until the tool completes. This fixes clients that cap the underlying `fetch` waiting for headers (e.g., Claude Code's 60s `wrapFetchWithTimeout`).

## 2.2.2

### Patch Changes

- 8274bd0: Add missing tool annotations
- ff6c1be: Remove the `researchMode` parameter from the `query-docs` tool's input schema. The underlying API still supports research mode, but several MCP clients hit per-request timeouts (60s defaults) on long-running research calls in ways that can't always be solved server-side. Hiding the parameter prevents agents from invoking it through MCP until the timeout story is reliable across clients.

## 2.2.1

### Patch Changes

- 1b0c211: Add endpoint for OpenAI Apps SDK domain verification.

## 2.2.0

### Minor Changes

- 17b864f: Expose research mode through the MCP `researchMode` tool and the CLI `docs --research` flag for deep, agent-driven documentation answers.

## 2.1.8

### Patch Changes

- 00833f9: Preserve Node's default trusted CAs when `NODE_EXTRA_CA_CERTS` is configured, and add a regression test for custom CA loading.

## 2.1.7

### Patch Changes

- 658ec67: Add --version/-v flag to MCP CLI
- 8322879: Improve resolve libryar id tool prompt to provide the libraryName query with proper format

## 2.1.6

### Patch Changes

- a667712: Update search filter warning
- be1a39a: Update server metadata and instructions.

## 2.1.5

### Patch Changes

- 2070cb1: Support NODE_EXTRA_CA_CERTS for enterprise MITM proxies by injecting custom CA certificates into undici's global dispatcher at runtime

## 2.1.4

### Patch Changes

- 9de3f06: Display warning when public library access filter is being used to filter libraries.

## 2.1.3

### Patch Changes

- 9523522: Reject GET requests on MCP endpoints with 405 to eliminate idle SSE connection timeouts
- 59d0327: Include source field in search result response

## 2.1.2

### Patch Changes

- 617d8ed: Remove unnecessary warning and update tool descriptions

## 2.1.1

### Patch Changes

- 02148ff: Bump zod from 3.x to 4.x

## 2.1.0

### Minor Changes

- ef82f30: Add OAuth 2.0 authentication support for MCP server
  - Add new `/mcp/oauth` endpoint requiring JWT authentication
  - Implement JWT validation against authorization server JWKS
  - Add OAuth Protected Resource Metadata endpoint (RFC 9728) at `/.well-known/oauth-protected-resource`
  - Include `WWW-Authenticate` header for OAuth discovery

## 2.0.2

### Patch Changes

- 368b143: Collect client and server version metrics

## 2.0.1

### Patch Changes

- 93a2d5b: Adds MCP tool annotations (readOnlyHint) to all tools to help MCP clients better understand tool behavior and make safer decisions about tool execution.

## 2.0.0

### Major Changes

- 66ea0d6: Upgrade MCP server to v2.0.0 with intelligent query-based architecture

  Breaking Changes
  - Removed get-library-docs tool, replaced with new query-docs tool
  - resolve-library-id now requires both query and libraryName parameters
  - Removed mode, topic, page, and limit parameters from documentation fetching
  - Renamed context7CompatibleLibraryID parameter to libraryId

  New Features
  - Intelligent reranked and deduplicated library selection based on user intent
  - Smart snippet selection with relevance-based ranking for documentation retrieval
  - Query-driven context fetching that understands what the user is trying to accomplish
  - Added security warnings for sensitive data in query parameters
  - Added tool call limits (max 3 calls per question) to prevent excessive context window usage

  Improvements
  - Simplified API key header extraction (removed redundant case variants)
  - Removed unused actualPort variable and dead code
  - Cleaner type definitions with new ContextRequest and ContextResponse types
  - Better error messages for library search failures

## 1.0.33

### Patch Changes

- a5228fd: Fix API key not being passed in resolve-library-id tool when using stdio transport

## 1.0.32

### Patch Changes

- ad23996: Remove masked API key display from unauthorized error responses
- aa12390: Improve error message handling by using the responses from the server.

## 1.0.31

### Patch Changes

- 6255e26: Migrate to pnpm monorepo structure
