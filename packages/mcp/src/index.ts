#!/usr/bin/env node

import { toNodeHandler } from "@modelcontextprotocol/node";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  McpServer,
  PROTOCOL_VERSION_META_KEY,
  createMcpHandler,
  type McpRequestContext,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { searchLibraries, fetchLibraryContext, fetchExperimentalTools } from "./lib/api.js";
import type { ClientContext } from "./lib/types.js";
import {
  formatSearchResults,
  extractClientInfoFromUserAgent,
  envelopeClientInfo,
} from "./lib/utils.js";
import express from "express";
import { Command, InvalidArgumentError, Option } from "commander";
import { AsyncLocalStorage } from "async_hooks";
import { randomUUID } from "node:crypto";
import {
  SERVER_VERSION,
  RESOURCE_URL,
  OAUTH_AUTH_SERVER_URL,
  OPENAI_APPS_CHALLENGE_TOKEN,
  SERVER_ICONS,
  SERVER_TITLE,
  mcpServerCard,
} from "./lib/constants.js";
import { maybeElicitAuthSignIn } from "./lib/auth/auth-prompt.js";
import {
  EXPERIMENTAL_TOOL_NAMES,
  CODE_TOOLS,
  QUERY_DOCS_TOOL,
  RESOLVE_LIBRARY_ID_TOOL,
  SUBMIT_DOCS_FEEDBACK_TOOL,
  type ExperimentalTool,
} from "./lib/tool-names.js";
import {
  createInstructionsExperiment,
  loadInstructionsExperiment,
} from "./lib/instructions-experiment.js";
import { aliasArgs, GLOBAL_ALIASES, QUERY_DOCS_ALIASES } from "./lib/tool-args.js";
import { registerExperimentalTools } from "./lib/experimental-tools.js";
import { serverInstructions } from "./lib/server-instructions.js";
import { TASKS_EXTENSION } from "./lib/code-task.js";
import { installProcessShutdown } from "./lib/process-shutdown.js";
import { isSnapshotEnabled, snapshotExperimentalTools } from "./lib/experimental-tools-snapshot.js";
import {
  forceFlushTelemetry,
  initializeTelemetry,
  observeAuthentication,
  observeUpstreamRequest,
  recordAuthenticationEvent,
  recordSelfCancellingBatch,
} from "./lib/telemetry-runtime.js";
import { mcpBodyErrorHandler } from "./lib/mcp-body-error-handler.js";
import {
  observeCredentialedInitialize,
  recordToolCallTelemetry,
} from "./lib/auth-lifecycle-telemetry.js";
import {
  canonicalMcpEndpoint,
  classifyOAuthClientRegistration,
  effectiveMcpAuthMode,
  evaluateMcpAuthentication,
  parseMcpAuthMode,
  parseEmaDiscoveryCidrs,
  protectedResourceMetadata,
  protectedResourceUrl,
  type McpEndpoint,
  setBearerChallenge,
  usableApiKey,
} from "./lib/mcp-http-auth.js";
import { mcpRouteFromUrl } from "./lib/mcp-route.js";
import { attachSkills } from "./lib/skills.js";
import {
  isTeamSkillsSnapshotEnabled,
  teamMemberOf,
  type TeamMember,
} from "./lib/team-skills-snapshot.js";
import { flushTeamSkillsUsage } from "./lib/team-skills-usage.js";
import { startAppSync } from "./lib/app-sync.js";
import { parseOAuthAudienceEnforcement } from "./lib/oauth-audience.js";

/** Default HTTP server port */
const DEFAULT_PORT = 3000;
const OAUTH_METADATA_TIMEOUT_MS = 10_000;
const CLAUDE_CODE_PLUGIN = "claude-code-plugin";
const STATIC_CACHE_HINT = { ttlMs: 3_600_000, cacheScope: "public" } as const;
// A signed-in caller's tools follow their dashboard choice. The hosted server reads it from memory
// (refreshed every 15 s), so a short hint lets a change show within about a minute.
const PRIVATE_CACHE_HINT = { ttlMs: 60_000, cacheScope: "private" } as const;
type McpInstrumentation = NonNullable<Awaited<ReturnType<typeof initializeTelemetry>>>;
let mcpInstrumentation: McpInstrumentation | undefined;

function getPluginFromRequest(req: express.Request): typeof CLAUDE_CODE_PLUGIN | undefined {
  return req.query.client === CLAUDE_CODE_PLUGIN ? CLAUDE_CODE_PLUGIN : undefined;
}

function isEnabledFlag(value: unknown): boolean {
  return value === "1" || value === "true";
}

/** `?experimental=1` turns on every experimental tool; `?research_preview=1` is its old name. */
function experimentalFromQuery(query: express.Request["query"]): boolean {
  return isEnabledFlag(query.experimental) || isEnabledFlag(query.research_preview);
}

// Parse CLI arguments using commander
const program = new Command()
  .version(SERVER_VERSION, "-v, --version", "output the current version")
  .option("--transport <stdio|http>", "transport type", "stdio")
  .option(
    "--port <number>",
    "port for HTTP transport",
    (value: string) => {
      // 0 is valid and means "let the OS pick", which #3000 made reportable.
      // Everything else is a plain integer inside the TCP port range.
      if (!/^\d+$/.test(value) || Number(value) > 65535) {
        throw new InvalidArgumentError("Must be an integer 0-65535.");
      }
      return Number(value);
    },
    DEFAULT_PORT
  )
  .option("--api-key <key>", "API key for authentication (or set CONTEXT7_API_KEY env var)")
  .option(
    "--experimental",
    "show every experimental tool, stdio only (or set CONTEXT7_EXPERIMENTAL=1 env var). Without it, a signed-in API key lists the tools turned on at context7.com/dashboard?tab=settings"
  )
  .addOption(new Option("--research-preview", "old name of --experimental").hideHelp())
  .allowUnknownOption() // let MCP Inspector / other wrappers pass through extra flags
  .parse(process.argv);

const cliOptions = program.opts<{
  transport: string;
  port: number;
  apiKey?: string;
  experimental?: boolean;
  researchPreview?: boolean;
}>();
const experimentalFlag = cliOptions.experimental === true || cliOptions.researchPreview === true;

// Validate transport option
const allowedTransports = ["stdio", "http"];
if (!allowedTransports.includes(cliOptions.transport)) {
  console.error(
    `Invalid --transport value: '${cliOptions.transport}'. Must be one of: stdio, http.`
  );
  process.exit(1);
}

// Transport configuration
const TRANSPORT_TYPE = (cliOptions.transport || "stdio") as "stdio" | "http";

// Disallow incompatible flags based on transport
const passedPortFlag = program.getOptionValueSource("port") === "cli";
const passedApiKeyFlag = program.getOptionValueSource("apiKey") === "cli";

if (TRANSPORT_TYPE === "http" && passedApiKeyFlag) {
  console.error(
    "The --api-key flag is not allowed when using --transport http. Use header-based auth at the HTTP layer instead."
  );
  process.exit(1);
}

if (TRANSPORT_TYPE === "http" && experimentalFlag) {
  console.error(
    "The --experimental flag is not allowed when using --transport http. Clients add ?experimental=1 to the MCP URL instead."
  );
  process.exit(1);
}

if (TRANSPORT_TYPE === "stdio" && passedPortFlag) {
  console.error("The --port flag is not allowed when using --transport stdio.");
  process.exit(1);
}

const requestContext = new AsyncLocalStorage<ClientContext>();
// Server instructions A/B test; HTTP only, and off unless the env sets a control share.
// No test until main() loads the config: stdio keeps this, the HTTP server replaces it before
// it listens.
let instructionsExperiment = createInstructionsExperiment(undefined);

// Global state for stdio mode only
let stdioApiKey: string | undefined;
let stdioClientInfo: { ide?: string; version?: string } | undefined;
// One session ID per stdio process.
let stdioSessionId: string | undefined;
let stdioExperimentalTools: readonly ExperimentalTool[] = [];

/**
 * Get the effective client context
 */
function getClientContext(toolCtx: ServerContext): ClientContext {
  const ctx = requestContext.getStore();
  const requestClientInfo = envelopeClientInfo(toolCtx.mcpReq.envelope);

  // Use protocol client info when available; fall back to the HTTP User-Agent.
  if (ctx) {
    return { ...ctx, clientInfo: requestClientInfo ?? ctx.clientInfo };
  }

  // stdio mode: envelope (modern clients) or globals (legacy initialize)
  return {
    apiKey: stdioApiKey,
    clientInfo: requestClientInfo ?? stdioClientInfo,
    transport: "stdio",
    sessionId: stdioSessionId,
    experimentalTools: stdioExperimentalTools,
  };
}

type JsonRpcId = string | number;

function jsonRpcRequestId(message: unknown): JsonRpcId | undefined {
  if (!message || typeof message !== "object") return undefined;

  const candidate = message as Record<string, unknown>;
  if (
    candidate.jsonrpc === "2.0" &&
    typeof candidate.method === "string" &&
    (typeof candidate.id === "string" || typeof candidate.id === "number")
  ) {
    return candidate.id;
  }
}

function cancellationRequestId(message: unknown): JsonRpcId | undefined {
  if (!message || typeof message !== "object") return undefined;

  const candidate = message as Record<string, unknown>;
  if (
    candidate.jsonrpc !== "2.0" ||
    candidate.method !== "notifications/cancelled" ||
    "id" in candidate ||
    !candidate.params ||
    typeof candidate.params !== "object"
  ) {
    return undefined;
  }

  const requestId = (candidate.params as Record<string, unknown>).requestId;
  if (typeof requestId === "string" || typeof requestId === "number") return requestId;
}

/** True for a 2026-07-28 message: its `params._meta` names a protocol version. */
function hasProtocolVersionClaim(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const params = (message as Record<string, unknown>).params;
  if (!params || typeof params !== "object") return false;
  const meta = (params as Record<string, unknown>)._meta;
  return !!meta && typeof meta === "object" && PROTOCOL_VERSION_META_KEY in meta;
}

function filterBatchSelfCancellations(body: unknown): {
  body: unknown;
  removedSelfCancellation: boolean;
} {
  if (!Array.isArray(body)) return { body, removedSelfCancellation: false };
  // The SDK answers 400 to a batch with a 2026-07-28 element. Leave such a
  // batch whole, so removing a pair cannot hide that element from the SDK.
  if (body.some(hasProtocolVersionClaim)) return { body, removedSelfCancellation: false };

  const requestIds = new Set(body.map(jsonRpcRequestId).filter((id) => id !== undefined));
  const selfCancelledIds = new Set(
    body
      .map(cancellationRequestId)
      .filter((id): id is JsonRpcId => id !== undefined && requestIds.has(id))
  );
  if (selfCancelledIds.size === 0) return { body, removedSelfCancellation: false };

  return {
    body: body.filter((message) => {
      const requestId = jsonRpcRequestId(message);
      if (requestId !== undefined && selfCancelledIds.has(requestId)) return false;

      const cancelledId = cancellationRequestId(message);
      return cancelledId === undefined || !selfCancelledIds.has(cancelledId);
    }),
    removedSelfCancellation: true,
  };
}

/**
 * Builds the server for one request (HTTP) or one connection (stdio). `experimentalTools` are
 * the experimental tools to list; `signedIn` says the caller sent a credential, whose dashboard
 * choice can change the list; `teamMember` is the caller in its teamspace, whose skills it serves.
 */
function createMcpServer(
  mcpContext: McpRequestContext,
  experimentalTools: readonly ExperimentalTool[],
  signedIn: boolean,
  teamMember?: TeamMember
) {
  const enabled: ReadonlySet<ExperimentalTool> = new Set(experimentalTools);
  const session = instructionsExperiment.sessionConfig(requestContext.getStore()?.instructionsArm);
  // The lists also differ by arm while the instructions A/B test runs.
  const callerHint =
    signedIn || enabled.size > 0 || session.privateLists ? PRIVATE_CACHE_HINT : STATIC_CACHE_HINT;
  const serverInfo = {
    name: "Context7",
    title: SERVER_TITLE,
    version: SERVER_VERSION,
    websiteUrl: "https://context7.com",
    description:
      "Context7 provides up-to-date documentation and code examples for libraries and frameworks.",
    icons: SERVER_ICONS,
  };
  const serverOptions = {
    // The collections are static for the process lifetime. Explicitly disabling
    // change notifications prevents clients from opening subscriptions/listen
    // streams for events this server never publishes. Declaring prompts still
    // installs its empty list handler for clients that call it unconditionally;
    // resources carry the skill files.
    capabilities: {
      tools: { listChanged: false },
      prompts: { listChanged: false },
      resources: { listChanged: false, subscribe: false },
      // While a code index is built, a code tool call can answer with a task (code-task.ts).
      ...(enabled.has(CODE_TOOLS) ? { extensions: { [TASKS_EXTENSION]: {} } } : {}),
    },
    // These results change only on deploy, so clients may reuse them for an hour.
    // The tools and the instructions (server/discover) depend on the caller's
    // experimental tools, so with a credential or an experimental tool they are
    // private and kept 5 minutes. After a deploy that changes a tool schema,
    // clients can still call with the old schema for that hour: keep old
    // argument names accepted (aliasArgs).
    cacheHints: {
      "tools/list": callerHint,
      "prompts/list": STATIC_CACHE_HINT,
      "resources/list": STATIC_CACHE_HINT,
      "resources/templates/list": STATIC_CACHE_HINT,
      "server/discover": callerHint,
    },
    instructions: serverInstructions({
      base: session.instructions,
      codeTools: enabled.has(CODE_TOOLS),
      feedbackRequest: enabled.has(SUBMIT_DOCS_FEEDBACK_TOOL),
    }),
  };
  const server = mcpInstrumentation
    ? mcpInstrumentation.createServer(serverInfo, serverOptions, mcpContext)
    : new McpServer(serverInfo, serverOptions);
  // Where the snapshot is polled, any signed-in caller can gain team skills at the next poll (a
  // first install, a choice the snapshot has not seen, recovery after an outage), so they get the
  // short private hint. Elsewhere (stdio, no assertion key) everyone gets the public one.
  attachSkills(
    server,
    teamMember,
    signedIn && isTeamSkillsSnapshotEnabled() ? PRIVATE_CACHE_HINT : STATIC_CACHE_HINT
  );

  server.registerTool(
    RESOLVE_LIBRARY_ID_TOOL,
    {
      title: "Resolve Context7 Library ID",
      ...(session.toolMeta && { _meta: session.toolMeta }),
      description: `Resolves a package/product name to a Context7-compatible library ID and returns matching libraries.

You MUST call this function before 'Query Documentation' tool to obtain a valid Context7-compatible library ID UNLESS the user explicitly provides a library ID in the format '/org/project' or '/org/project/version' in their query.

Each result includes:
- Library ID: Context7-compatible identifier (format: /org/project)
- Name: Library or package name
- Description: Short summary
- Code Snippets: Number of available code examples
- Source Reputation: Authority indicator (High, Medium, Low, or Unknown)
- Benchmark Score: Quality indicator (100 is the highest score)${
        enabled.has(CODE_TOOLS)
          ? `
- Source code: present when 'grep-code', 'glob-code', 'read-code' and 'find-symbol' can usually search the library's source. '/websites/...' and '/llmstxt/...' IDs have docs only.`
          : ""
      }

For best results, select libraries based on name match, source reputation, snippet coverage, benchmark score, and relevance to your use case.

Selection Process:
1. Analyze the query to understand what library/package the user is looking for
2. Return the most relevant match based on:
- Name similarity to the query (exact matches prioritized)
- Description relevance to the query's intent
- Documentation coverage (prioritize libraries with higher Code Snippet counts)
- Source reputation (consider libraries with High or Medium reputation more authoritative)
- Benchmark Score: Quality indicator (100 is the highest score)

Response Format:
- Return the selected library ID in a clearly marked section
- Provide a brief explanation for why this library was chosen
- If multiple good matches exist, acknowledge this but proceed with the most relevant one
- If no good matches exist, clearly state this and suggest query refinements

For ambiguous queries, request clarification before proceeding with a best-guess match.

IMPORTANT: Do not call this tool more than 3 times per question. If you cannot find what you need after 3 calls, use the best result you have.`,
      inputSchema: z.preprocess(
        aliasArgs(GLOBAL_ALIASES),
        z.object({
          query: z
            .string()
            .describe(
              "What to look up in the library's documentation. This is used to rank library results by relevance to what the user is trying to accomplish. The query is sent to the Context7 API for processing. Do not include any sensitive or confidential information such as API keys, passwords, credentials, personal data, or proprietary code in your query."
            ),
          libraryName: z
            .string()
            .describe(
              "Library name to search for and retrieve a Context7-compatible library ID. Use the official library name with proper punctuation — e.g., 'Next.js' instead of 'nextjs', 'Customer.io' instead of 'customerio', 'Three.js' instead of 'threejs'."
            ),
        })
      ),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
        idempotentHint: true,
      },
    },
    async ({ query, libraryName }: { query: string; libraryName: string }, toolCtx) => {
      const ctx = getClientContext(toolCtx);
      const searchResponse = await searchLibraries(query, libraryName, ctx);

      if (!searchResponse.results || searchResponse.results.length === 0) {
        const text = searchResponse.error ?? formatSearchResults(searchResponse);
        maybeElicitAuthSignIn(server, ctx);
        recordToolCallTelemetry(ctx, searchResponse.error ? "error" : "not_found");
        return {
          content: [
            {
              type: "text" as const,
              text,
            },
          ],
          // Same rule as query-docs: an upstream failure is an error, an empty match is not.
          ...(searchResponse.error ? { isError: true } : {}),
        };
      }

      const resultsText = formatSearchResults(searchResponse, {
        sourceCode: enabled.has(CODE_TOOLS),
      });
      const responseText = `Available Libraries:\n\n${resultsText}`;
      maybeElicitAuthSignIn(server, ctx);
      recordToolCallTelemetry(ctx, "success");
      return {
        content: [
          {
            type: "text" as const,
            text: responseText,
          },
        ],
      };
    }
  );

  server.registerTool(
    QUERY_DOCS_TOOL,
    {
      title: "Query Documentation",
      ...(session.toolMeta && { _meta: session.toolMeta }),
      description: `Retrieves and queries up-to-date documentation and code examples from Context7 for any programming library or framework.

You must call 'Resolve Context7 Library ID' tool first to obtain the exact Context7-compatible library ID required to use this tool, UNLESS the user explicitly provides a library ID in the format '/org/project' or '/org/project/version' in their query.

Do not call this tool more than 3 times per question.

If you know the programming language the user is working in, pass it as \`language\` so the results match their setup.

If the user's project or question names a version of the library (package.json, a lockfile, "Next.js 14"), pass it as \`version\`. Context7 serves that version's documentation, or the closest version it has, and says which one it served.`,
      inputSchema: z.preprocess(
        aliasArgs({ ...GLOBAL_ALIASES, ...QUERY_DOCS_ALIASES }),
        z.object({
          libraryId: z
            .string()
            .describe(
              "Exact Context7-compatible library ID (e.g., '/mongodb/docs', '/vercel/next.js', '/supabase/supabase') retrieved from 'resolve-library-id' or directly from user query in the format '/org/project' or '/org/project/version'."
            ),
          query: z
            .string()
            .describe(
              "What to look up in the library's documentation, scoped to a single concept. Be specific and include relevant details, but keep each query to one topic — if the user's question spans multiple distinct concepts, make a separate call per concept instead of combining them, unless the question is about how the concepts interact. Good: 'How to set up authentication with JWT in Express.js' or 'React useEffect cleanup function examples'. Bad (too vague): 'auth' or 'hooks'. Bad (too broad): 'routing and auth and caching in Next.js'. The query is sent to the Context7 API for processing. Do not include any sensitive or confidential information such as API keys, passwords, credentials, personal data, or proprietary code in your query."
            ),
          // No length limit here: the API trims long values instead of rejecting the call.
          language: z
            .string()
            .optional()
            .describe(
              "Programming language the user is writing code in, such as 'Python', 'TypeScript', 'Go', or 'C#'. Ranks code examples in that language first. Leave it out when the language is unknown or does not apply."
            ),
          version: z
            .string()
            .optional()
            .describe(
              "Version of the library the user's project uses or the question names, as written there, such as '15.4.3', '^15.4.3' or '14'. Pass it here, not as a suffix of libraryId. Leave it out for the latest documentation."
            ),
        })
      ),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
        idempotentHint: true,
      },
    },
    async (
      {
        query,
        libraryId,
        language,
        version,
      }: { query: string; libraryId: string; language?: string; version?: string },
      toolCtx
    ) => {
      const ctx = getClientContext(toolCtx);
      const response = await fetchLibraryContext({ query, libraryId, language, version }, ctx);
      maybeElicitAuthSignIn(server, ctx);
      recordToolCallTelemetry(ctx, response.outcome);
      return {
        content: [
          {
            type: "text" as const,
            text: response.data,
          },
        ],
        // Flag failures at the protocol level. Without this an unset `isError`
        // defaults to success, so a caller that branches on `isError` treats an
        // error message (invalid ID, upstream failure) as documentation.
        // "No documentation found" is a valid answer, not an error.
        ...(response.outcome === "error" ? { isError: true } : {}),
      };
    }
  );

  registerExperimentalTools(server, getClientContext, enabled, session.toolMeta);

  return server;
}

async function main() {
  mcpInstrumentation = await initializeTelemetry({
    allowEmbeddedPrometheus: TRANSPORT_TYPE === "http",
    serviceVersion: SERVER_VERSION,
  });

  if (TRANSPORT_TYPE === "http") {
    instructionsExperiment = await loadInstructionsExperiment(process.env);
    // Commander parsed and range-checked this already; 0 means ephemeral.
    const initialPort = cliOptions.port;

    const app = express();
    // Only private/local infrastructure may supply forwarding headers. Express
    // then walks the chain right-to-left and ignores attacker-added prefixes.
    app.set("trust proxy", ["loopback", "linklocal", "uniquelocal", "100.64.0.0/10"]);

    // Node keeps serving requests on kept-alive sockets after server.close(),
    // so during shutdown every response asks the gateway to reconnect elsewhere.
    let shuttingDown = false;
    // Registered ahead of the MCP router so its error responses carry the CORS
    // headers too; browser clients would otherwise see a CORS failure instead
    // of the status.
    app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (shuttingDown) res.setHeader("Connection", "close");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS,DELETE");
      // Mcp-Method / Mcp-Name are the SEP-2243 standard headers 2026-07-28
      // clients send on every request; without them here, browser-based modern
      // clients fail the CORS preflight. (Mcp-Param-* mirroring is skipped by
      // browser clients, so those are not needed.)
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, MCP-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name, X-Context7-API-Key, Context7-API-Key, X-API-Key, Authorization, If-None-Match"
      );
      // Browser clients can only read these response headers cross-origin when
      // they are exposed; without WWW-Authenticate they cannot start OAuth
      // from the 401 challenge.
      res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, MCP-Session-Id");
      if (req.method === "OPTIONS") {
        res.sendStatus(200);
        return;
      }
      next();
    });

    const extractHeaderValue = (value: string | string[] | undefined): string | undefined => {
      if (!value) return undefined;
      return typeof value === "string" ? value : value[0];
    };

    const extractBearerToken = (authHeader: string | string[] | undefined): string | undefined => {
      const header = extractHeaderValue(authHeader);
      if (!header) return undefined;

      // Node trims header values, so "Bearer " with an unset key arrives as "Bearer".
      const bearer = /^Bearer(?:\s+(.*))?$/i.exec(header);
      if (bearer) return bearer[1]?.trim() || undefined;

      return header;
    };

    const extractApiKey = (req: express.Request): string | undefined => {
      return (
        extractBearerToken(req.headers.authorization) ||
        extractHeaderValue(req.headers["x-context7-api-key"]) ||
        extractHeaderValue(req.headers["context7-api-key"]) ||
        extractHeaderValue(req.headers["x-api-key"]) ||
        extractHeaderValue(req.headers["context7_api_key"]) ||
        extractHeaderValue(req.headers["x_api_key"])
      );
    };

    // Stateless serving: a fresh server instance per request, no Mcp-Session-Id,
    // no session store. The handler serves modern (2026-07-28) traffic natively
    // and 2025-era traffic through its stateless legacy fallback, which answers
    // GET/DELETE (session operations) with 405.
    // keepAliveMs: 0 disables SSE keepalive heartbeats. Every tool here is a
    // millisecond vector query (p100 ~28s), so no legitimate exchange needs a
    // heartbeat to stay alive — but a hung exchange kept "alive" by heartbeats
    // can never be reaped by the gateway's stream idle timeout. A batch
    // carrying a request plus its own notifications/cancelled produced exactly
    // that (the 2026-08-11 outage); handleMcpRequest now consumes such pairs
    // before dispatch. Any other silent hang goes idle and the gateway reaps
    // it at streamIdleTimeout (300s) instead of its 1200s hard cap.
    const rawMcpHandler = createMcpHandler(
      // handleMcpRequest resolved the caller's experimental tools and teamspace before the SDK
      // runs this.
      (mcpContext) => {
        const context = requestContext.getStore();
        return createMcpServer(
          mcpContext,
          context?.experimentalTools ?? [],
          !!context?.apiKey,
          context?.teamMember
        );
      },
      {
        keepAliveMs: 0,
        // The SDK reports each 4xx answer to a malformed client request as a new
        // Error whose stack only names SDK internals, so those log
        // their message alone. If the SDK rewords them, the stacks come back.
        onerror: (error) =>
          console.error(
            "MCP handler error:",
            error instanceof Error && /^(Rejected |Unsupported Media Type)/.test(error.message)
              ? error.message
              : error
          ),
      }
    );
    const mcpHandler = mcpInstrumentation
      ? mcpInstrumentation.instrumentHttpHandler(rawMcpHandler)
      : rawMcpHandler;
    // Without onerror, request-conversion / handler.fetch throws are answered
    // with a bare 500 inside the adapter and never reach our express handler.
    const nodeHandler = toNodeHandler(mcpHandler, {
      onerror: (error) => console.error("MCP node adapter error:", error),
    });
    const authMode = parseMcpAuthMode();
    const emaDiscovery = parseEmaDiscoveryCidrs();
    // Read again per token; parsed here so a typo fails startup, not requests.
    parseOAuthAudienceEnforcement();

    const handleMcpRequest = async (req: express.Request, res: express.Response) => {
      try {
        const plugin = getPluginFromRequest(req);
        const apiKey = extractApiKey(req);
        const endpoint = canonicalMcpEndpoint(req);
        const route = mcpRouteFromUrl(endpoint);
        const enforcementMode = effectiveMcpAuthMode(
          authMode,
          endpoint,
          plugin,
          req.headers.authorization
        );
        const authentication = await observeAuthentication({ enforcementMode, route }, () =>
          evaluateMcpAuthentication(apiKey, enforcementMode)
        );

        if (!authentication.allowed) {
          setBearerChallenge(res, endpoint, apiKey ? authentication.error : undefined);
          res.status(401).json({
            jsonrpc: "2.0",
            error: {
              code: -32001,
              message: authentication.error,
            },
            id: null,
          });
          return;
        }

        // A cancelled request deliberately produces no protocol response, but
        // the SDK's legacy stateless transport still waits for one before it
        // closes the batch's POST stream. Consume request/cancellation pairs
        // that occur in the same batch before SDK dispatch. This applies the
        // cancellation without starting the tool and without leaving an ID in
        // the transport's response accounting. Only POST carries messages;
        // other methods keep the SDK's own method handling (405). A batch that
        // is fully consumed is answered here, before the SDK's Accept check.
        const filteredBody =
          req.method === "POST"
            ? filterBatchSelfCancellations(req.body)
            : { body: req.body, removedSelfCancellation: false };
        if (filteredBody.removedSelfCancellation) {
          recordSelfCancellingBatch(req.headers["user-agent"]);
        }
        if (
          filteredBody.removedSelfCancellation &&
          Array.isArray(filteredBody.body) &&
          filteredBody.body.length === 0
        ) {
          return res.status(202).end();
        }

        const experimental = experimentalFromQuery(req.query);
        const context: ClientContext = {
          clientIp: req.ip,
          apiKey,
          clientInfo: extractClientInfoFromUserAgent(req.headers["user-agent"]),
          mcpAuthMode: enforcementMode,
          mcpEndpoint: endpoint,
          plugin,
          transport: "http",
          instructionsArm: instructionsExperiment.assign({ apiKey }),
        };
        // Count an exposure only when the SDK answered the request, not for a 406 or 500.
        res.once("finish", () => {
          if (res.statusCode < 200 || res.statusCode >= 300) return;
          instructionsExperiment.observeRequest(
            { arm: context.instructionsArm, fallbackClient: context.clientInfo?.ide },
            filteredBody.body
          );
        });
        // Every experimental tool by URL flag; else the signed-in user's dashboard choice, from the
        // in-memory snapshot when the hosted server has one, or else the cached API lookup. Only
        // POST carries MCP messages.
        context.experimentalTools = experimental
          ? EXPERIMENTAL_TOOL_NAMES
          : req.method !== "POST"
            ? []
            : isSnapshotEnabled()
              ? snapshotExperimentalTools(apiKey)
              : await fetchExperimentalTools(context);
        // The caller's teamspace, from the in-memory snapshot: its skills are listed next to
        // context7-mcp. Over stdio, or without the snapshot, there is none.
        context.teamMember = req.method === "POST" ? teamMemberOf(apiKey) : undefined;

        const oauthClientRegistration = classifyOAuthClientRegistration(apiKey);
        observeCredentialedInitialize(res, req.body, {
          enforcementMode,
          method: authentication.method,
          ...(oauthClientRegistration && { oauthClientRegistration }),
          outcome: authentication.outcome,
          route,
        });

        await requestContext.run(context, async () => {
          await nodeHandler(req, res, filteredBody.body);
        });
      } catch (error) {
        console.error("Error handling MCP request:", error);
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal server error" },
            id: null,
          });
        }
      }
    };

    // JSON bodies and JSON-RPC error envelopes are the MCP contract only, so the
    // parser and its error boundary live on the MCP router: every other route
    // stays out of the parser and keeps its own response shape.
    const mcpRouter = express.Router();
    mcpRouter.use(express.json());
    mcpRouter.use(mcpBodyErrorHandler);
    mcpRouter.all("/", (req, res) => handleMcpRequest(req, res));
    // Compatibility alias for clients already configured with /mcp/oauth.
    mcpRouter.all("/oauth", (req, res) => handleMcpRequest(req, res));
    // Enterprise-Managed Auth connector URL: auth required, EMA issuer only.
    mcpRouter.all("/ema", (req, res) => handleMcpRequest(req, res));

    // SEP-2127 reserves `{streamable-http-url}/server-card`. Register it
    // before the /mcp router so it is not answered as MCP JSON-RPC.
    app.get("/mcp/server-card", (_req: express.Request, res: express.Response) => {
      res.setHeader("Content-Type", "application/mcp-server-card+json");
      res.setHeader("Cache-Control", "public, max-age=3600");
      res.setHeader("Access-Control-Expose-Headers", "ETag");
      // Express adds the ETag and answers a matching If-None-Match with 304.
      res.status(200).send(mcpServerCard());
    });
    app.use("/mcp", mcpRouter);

    app.get("/ping", (_req: express.Request, res: express.Response) => {
      res.json({ status: "ok", message: "pong" });
    });

    // OAuth 2.0 Protected Resource Metadata (RFC 9728)
    // Used by MCP clients to discover the authorization server. Claude's hosted
    // connectors get the EMA issuer first (see protectedResourceMetadata), so the
    // document depends on the caller's address and must not be cached by shared
    // caches.
    const sendProtectedResourceMetadata = (
      req: express.Request,
      res: express.Response,
      resource: string,
      endpoint?: McpEndpoint
    ) => {
      res.set("Cache-Control", "private, no-store");
      res.json(
        protectedResourceMetadata(resource, endpoint, {
          emaFirst: emaDiscovery.prefersEma(req.ip),
        })
      );
    };

    app.get(
      "/.well-known/oauth-protected-resource",
      (req: express.Request, res: express.Response) => {
        recordAuthenticationEvent({
          enforcementMode: authMode,
          event: "metadata_requested",
          method: "none",
          route: mcpRouteFromUrl(RESOURCE_URL),
        });
        sendProtectedResourceMetadata(req, res, RESOURCE_URL);
      }
    );

    for (const endpoint of ["/mcp", "/mcp/oauth", "/mcp/ema"] as const) {
      app.get(
        `/.well-known/oauth-protected-resource${endpoint}`,
        (req: express.Request, res: express.Response) => {
          const resource = protectedResourceUrl(endpoint);
          recordAuthenticationEvent({
            enforcementMode: authMode,
            event: "metadata_requested",
            method: "none",
            route: mcpRouteFromUrl(endpoint),
          });
          sendProtectedResourceMetadata(req, res, resource, endpoint);
        }
      );
    }

    app.get(
      "/.well-known/oauth-authorization-server",
      async (_req: express.Request, res: express.Response) => {
        const authServerUrl = OAUTH_AUTH_SERVER_URL;

        try {
          const abortSignal = AbortSignal.timeout(OAUTH_METADATA_TIMEOUT_MS);
          const upstream = await observeUpstreamRequest(
            "oauth_metadata",
            () =>
              fetch(`${authServerUrl}/.well-known/oauth-authorization-server`, {
                signal: abortSignal,
              }),
            async (response) => {
              if (!response.ok) return { ok: false as const, status: response.status };
              return { ok: true as const, metadata: await response.json() };
            },
            { abortSignal }
          );
          if (!upstream.ok) {
            console.error("[OAuth] Upstream error:", upstream.status);
            return res.status(upstream.status).json({
              error: "upstream_error",
              message: "Failed to fetch authorization server metadata",
            });
          }
          res.json(upstream.metadata);
        } catch (error) {
          console.error("[OAuth] Error fetching OAuth metadata:", error);
          res.status(502).json({
            error: "proxy_error",
            message: "Failed to proxy authorization server metadata",
          });
        }
      }
    );

    // OpenAI Apps SDK domain verification challenge
    app.get(
      "/.well-known/openai-apps-challenge",
      (_req: express.Request, res: express.Response) => {
        if (!OPENAI_APPS_CHALLENGE_TOKEN) {
          return res.status(404).json({
            error: "not_found",
            message: "Endpoint not found.",
          });
        }
        res.type("text/plain").send(OPENAI_APPS_CHALLENGE_TOKEN);
      }
    );

    // Catch-all 404 handler - must be after all other routes
    app.use((_req: express.Request, res: express.Response) => {
      res.status(404).json({
        error: "not_found",
        message: "Endpoint not found. Use /mcp for MCP protocol communication.",
      });
    });

    let activeHttpServer: ReturnType<typeof app.listen> | undefined;
    installProcessShutdown(
      {
        close: async () => {
          shuttingDown = true;
          const server = activeHttpServer;
          // Drain HTTP before closing the MCP handler: requests that still
          // arrive on open sockets would otherwise get a 500 from the closed
          // handler.
          if (server) {
            // A response that began before SIGTERM has no Connection: close, so
            // its socket then idles for keepAliveTimeout (5 s by default) and
            // server.close() waits for it. Node reads the timeout when a socket
            // goes idle, so this also covers responses already running.
            server.keepAliveTimeout = 1_000;
            await new Promise<void>((resolve, reject) => {
              server.close((error) => (error ? reject(error) : resolve()));
              server.closeIdleConnections();
            });
          }
          await mcpHandler.close();
        },
      },
      {
        // Calls answered while the server closed are reported before the process exits, even
        // when the telemetry flush fails (the usage and exposure flushes never throw).
        flush: async () => {
          const usage = flushTeamSkillsUsage();
          const exposures = instructionsExperiment.flushExposures();
          try {
            await forceFlushTelemetry();
          } finally {
            await Promise.all([usage, exposures]);
          }
        },
        onerror: (error) => console.error("Failed to close MCP HTTP server:", error),
      }
    );

    const startServer = (port: number, maxAttempts = 10) => {
      const httpServer = app.listen(port);
      activeHttpServer = httpServer;

      httpServer.once("error", (err: NodeJS.ErrnoException) => {
        // Stop at the top of the TCP range: the next listen would be 65536,
        // which throws inside this handler instead of retrying (#3387).
        if (err.code === "EADDRINUSE" && port < 65535 && port < initialPort + maxAttempts) {
          console.warn(`Port ${port} is in use, trying port ${port + 1}...`);
          startServer(port + 1, maxAttempts);
        } else {
          console.error(`Failed to start server: ${err.message}`);
          process.exit(1);
        }
      });

      httpServer.once("listening", () => {
        const address = httpServer.address();
        if (!address || typeof address === "string") {
          console.error("Failed to determine the bound HTTP port");
          process.exit(1);
        }
        console.error(
          `Context7 Documentation MCP Server v${SERVER_VERSION} running on HTTP at http://localhost:${address.port}/mcp`
        );
      });
    };

    await startAppSync();
    startServer(initialPort);
  } else {
    const keySources = [cliOptions.apiKey, process.env.CONTEXT7_API_KEY];
    stdioApiKey = keySources.map(usableApiKey).find((key) => key !== undefined);
    if (!stdioApiKey && keySources.some((value) => value?.trim())) {
      console.error(
        "The API key is an unset variable placeholder such as ${CONTEXT7_API_KEY}. Running without an API key."
      );
    }
    const stdioExperimental =
      experimentalFlag ||
      isEnabledFlag(process.env.CONTEXT7_EXPERIMENTAL) ||
      isEnabledFlag(process.env.CONTEXT7_RESEARCH_PREVIEW);
    stdioSessionId = randomUUID();
    // Read once at start: a dashboard change shows after the client restarts the server.
    stdioExperimentalTools = stdioExperimental
      ? EXPERIMENTAL_TOOL_NAMES
      : await fetchExperimentalTools(
          { apiKey: stdioApiKey, transport: "stdio", sessionId: stdioSessionId },
          (cause) =>
            console.error(
              `Could not read your experimental tools choice: ${cause}. The server lists no experimental tools until it restarts.`
            )
        );
    const rawStdioTransport = new StdioServerTransport();
    const stdioTransport = mcpInstrumentation
      ? mcpInstrumentation.instrumentStdioTransport(rawStdioTransport)
      : rawStdioTransport;

    const stdioHandle = serveStdio(
      (mcpContext) => {
        const server = createMcpServer(mcpContext, stdioExperimentalTools, !!stdioApiKey);

        // Capture client info from MCP initialize handshake (stdio only — HTTP
        // mode plumbs client info through requestContext per request).
        server.server.oninitialized = () => {
          const clientVersion = server.server.getClientVersion();
          if (clientVersion) {
            stdioClientInfo = {
              ide: clientVersion.name,
              version: clientVersion.version,
            };
          }
        };

        return server;
      },
      {
        transport: stdioTransport,
        // The SDK's stdio router keeps a subscription that honors nothing open.
        maxSubscriptions: 0,
        onerror: (error) => console.error("MCP stdio error:", error),
      }
    );
    installProcessShutdown(stdioHandle, {
      flush: forceFlushTelemetry,
      input: process.stdin,
      onerror: (error) => console.error("Failed to close MCP stdio server:", error),
    });

    console.error(`Context7 Documentation MCP Server v${SERVER_VERSION} running on stdio`);
  }
}

main().catch((error) => {
  console.error("Fatal error in main():", error);
  process.exit(1);
});
