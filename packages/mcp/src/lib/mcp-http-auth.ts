import type { Request, Response as ExpressResponse } from "express";
import type { McpHttpHandler } from "@modelcontextprotocol/server";
import { QUERY_DOCS_TOOL, RESOLVE_LIBRARY_ID_TOOL } from "./tool-names.js";
import { envelopeClientInfo } from "./utils.js";
import { findJsonRpcMessage } from "./json-rpc.js";
import { recordAuthenticationEvent } from "./telemetry-runtime.js";
import type { ClientContext } from "./types.js";
import { EMA_ISSUER, OAUTH_AUTH_SERVER_URL, RESOURCE_URL } from "./constants.js";
import { isClerkOAuthJwt, isJWT, oauthClientId, validateJWT } from "./jwt.js";
import { createPerTokenLogWindow } from "./log-throttle.js";
import {
  EXPIRED_OAUTH_TOKEN_ERROR,
  isOAuthTokenRememberedInvalid,
  isOpaqueOAuthToken,
  isOpaqueOAuthTokenValidationEnabled,
  validateOpaqueOAuthToken,
} from "./oauth-token-validation.js";
import type {
  AuthenticationObservation,
  AuthenticationMethod,
  OAuthClientRegistration,
} from "./telemetry-contracts.js";

export type McpAuthMode = "observe" | "required";
export type McpEndpoint = "/mcp" | "/mcp/oauth";

export type McpAuthDecision = AuthenticationObservation &
  ({ allowed: true } | { allowed: false; error: string });

// A JWT from a grant authorized before Clerk's "Include Audience" setting was
// on has no `aud` on every refresh, so its warning would repeat on every MCP
// request (millions of lines a day). One line per token per window is enough
// to collect the (clientId, aud, outcome) triples; a Clerk access token lives
// about an hour, so an hour's window is about one line per token per pod.
export const JWT_WARNING_WINDOW_MS = 60 * 60_000;
const jwtWarningLog = createPerTokenLogWindow(JWT_WARNING_WINDOW_MS);

/** Test hook: forget which tokens have had their warning logged. */
export function resetJwtWarningLog(): void {
  jwtWarningLog.reset();
}

/**
 * A Clerk OAuth JWT counts as `oauth` like the opaque `oat_` token it replaces,
 * so OAuth telemetry stays continuous across the switch to JWT access tokens.
 * `jwt` is left for Entra, EMA, Vercel Marketplace and unrecognised JWTs.
 */
export function classifyAuthMethod(token: string | undefined): AuthenticationMethod {
  if (!token) return "none";
  if (isOpaqueOAuthToken(token) || isClerkOAuthJwt(token)) return "oauth";
  if (isJWT(token)) return "jwt";
  return "api_key";
}

/**
 * How an OAuth client registered, read from the unverified `client_id` claim
 * of a Clerk OAuth JWT. Telemetry only: it tracks the move from Dynamic Client
 * Registration to Client ID Metadata Documents. Undefined for non-OAuth tokens.
 */
export function classifyOAuthClientRegistration(
  token: string | undefined
): OAuthClientRegistration | undefined {
  if (!token) return undefined;
  if (isOpaqueOAuthToken(token)) return "unknown";
  if (!isClerkOAuthJwt(token)) return undefined;
  const clientId = oauthClientId(token);
  if (!clientId) return "unknown";
  return clientId.startsWith("https://") ? "cimd" : "registered";
}

const UNRESOLVED_PLACEHOLDER = /^\$(\{[^}]*\}|[A-Za-z_]\w*)$/;

/**
 * The trimmed key, or undefined for an empty value or an unexpanded `${VAR}` /
 * `$VAR`. Gemini CLI passes `${CONTEXT7_API_KEY}` through unchanged when the
 * user skips the extension's API key prompt; sent as a key, it gets a 401 on
 * every call.
 */
export function usableApiKey(value: string | undefined): string | undefined {
  const key = value?.trim();
  return key && !UNRESOLVED_PLACEHOLDER.test(key) ? key : undefined;
}

export function parseMcpAuthMode(raw = process.env.MCP_AUTH_ENFORCEMENT): McpAuthMode {
  const value = raw?.trim().toLowerCase();
  if (!value) return "required";
  if (value === "observe" || value === "required") return value;
  throw new Error(`MCP_AUTH_ENFORCEMENT must be "observe" or "required"; received "${raw}"`);
}

/**
 * Clients of `/mcp/oauth` and the Claude Code plugin start OAuth only after a
 * 401, so they keep that challenge in observe mode and observation covers only
 * the plain `/mcp` route. An empty plugin Authorization header comes from older
 * plugin versions that expanded an unset API key; it stays anonymous until
 * enforcement is required.
 */
export function effectiveMcpAuthMode(
  mode: McpAuthMode,
  endpoint: McpEndpoint,
  plugin: string | undefined,
  authorizationHeader: string | undefined,
  requestOAuth = false
): McpAuthMode {
  // OpenCode keys sign-in by the exact server URL. Challenge only the explicit
  // login process on /mcp, not ordinary connections from the same client.
  if (requestOAuth || mode === "required" || endpoint === "/mcp/oauth") return "required";
  return plugin && authorizationHeader !== "" ? "required" : "observe";
}

/**
 * Decide whether the HTTP request may reach the MCP transport. JWTs are
 * verified at this boundary. Opaque OAuth tokens are checked against the
 * Context7 API (cached per token) so an expired sign-in gets the HTTP 401 that
 * makes MCP clients refresh it; the check fails open. A Clerk OAuth JWT is
 * verified locally (signature, issuer, type, audience) with no API call, and
 * only a rejection the Context7 API returned on an earlier data request can
 * still turn it away. API keys are recorded as present, then authoritatively
 * validated by the Context7 API before data is returned.
 */
export async function evaluateMcpAuthentication(
  token: string | undefined,
  mode: McpAuthMode,
  now = Date.now()
): Promise<McpAuthDecision> {
  const method = classifyAuthMethod(token);
  if (!token) {
    return mode === "observe"
      ? { allowed: true, method, event: "credential_missing", outcome: "missing" }
      : {
          allowed: false,
          method,
          error: "Authentication required. Please authenticate to use this MCP server.",
          event: "challenge_issued",
          outcome: "missing",
        };
  }

  if (isOpaqueOAuthToken(token) && isOpaqueOAuthTokenValidationEnabled()) {
    const verdict = await validateOpaqueOAuthToken(token);
    if (verdict === "invalid") {
      return {
        allowed: false,
        method,
        error: EXPIRED_OAUTH_TOKEN_ERROR,
        event: "credential_rejected",
        outcome: "expired",
      };
    }
    return verdict === "valid"
      ? { allowed: true, method, event: "credential_validated", outcome: "accepted" }
      : { allowed: true, method, event: "credential_present", outcome: "unverified" };
  }

  if (!isJWT(token)) {
    return {
      allowed: true,
      method,
      event: "credential_present",
      outcome: "accepted",
    };
  }

  if (isClerkOAuthJwt(token) && isOAuthTokenRememberedInvalid(token)) {
    return {
      allowed: false,
      method,
      error: EXPIRED_OAUTH_TOKEN_ERROR,
      event: "credential_rejected",
      outcome: "expired",
    };
  }

  const validation = await validateJWT(token);
  if (validation.warning) {
    // Names the OAuth client and the audience, never the token. The verdict
    // below is still applied on every request; only the line is deduplicated.
    const suppressed = jwtWarningLog.admit(token, now);
    if (suppressed !== undefined) {
      console.error(`[Context7] ${validation.warning} suppressedSincePrevious=${suppressed}`);
    }
  }
  if (!validation.valid) {
    return {
      allowed: false,
      method,
      error: validation.error || "Invalid token. Please re-authenticate.",
      event: "credential_rejected",
      // An expired Clerk access token is the JWT form of an expired `oat_`:
      // the client refreshes it after this 401.
      outcome: method === "oauth" && validation.error === "Token expired" ? "expired" : "invalid",
    };
  }

  return {
    allowed: true,
    method,
    event: "credential_validated",
    outcome: "accepted",
  };
}

export function canonicalMcpEndpoint(req: Request): McpEndpoint {
  return `${req.baseUrl}${req.path}`.replace(/\/$/, "") === "/mcp/oauth" ? "/mcp/oauth" : "/mcp";
}

export function protectedResourceUrl(endpoint: McpEndpoint): string {
  return new URL(endpoint, new URL(RESOURCE_URL).origin).toString();
}

function protectedResourceMetadataUrl(endpoint: McpEndpoint): string {
  return new URL(`/.well-known/oauth-protected-resource${endpoint}`, RESOURCE_URL).toString();
}

export function setBearerChallenge(
  res: ExpressResponse,
  endpoint: McpEndpoint,
  errorDescription?: string
): void {
  res.set("WWW-Authenticate", bearerChallenge(endpoint, errorDescription));
}

function bearerChallenge(endpoint: McpEndpoint, errorDescription?: string): string {
  const parameters = [`resource_metadata="${protectedResourceMetadataUrl(endpoint)}"`];
  if (errorDescription) {
    const description = errorDescription.replace(/["\\]/g, "");
    parameters.unshift(`error="invalid_token"`, `error_description="${description}"`);
  }
  return `Bearer ${parameters.join(", ")}`;
}

const oauthScopes = ["profile", "email"];

// ChatGPT discovers optional account linking at tools/list, before we know which
// client will call the tool. Keep the public tool list identical for all clients.
export const hostedToolAuth = {
  securitySchemes: [{ type: "noauth" }, { type: "oauth2", scopes: oauthScopes }],
};

const limit =
  "Sign in free for 1,000 API calls/month. You've reached Context7's anonymous limit. No paid subscription required.";
const fallback = `${limit} Sign in through your MCP client or configure an API key from https://context7.com/dashboard, then retry.`;

const serverHint = "Use your configured server name if it differs from context7.";

function cliSignIn(command: string, knownServer = false) {
  const steps = knownServer ? command : `${command} ${serverHint}`;
  return { message: `${limit} ${steps} Approve in your browser, then reply “retry”.` };
}

// A client name is only a presentation hint, never a reason to grant access.
// Modern clients identify themselves per call. Older, stateless HTTP calls
// only have the User-Agent and sometimes client-specific session metadata.
function quotaSignIn(meta: unknown, ctx: ClientContext, userAgent: string | null) {
  const info = envelopeClientInfo(meta);
  if (userAgent && /^Claude-User(?:[\s/]|$)/i.test(userAgent)) {
    // Desktop Cloud cannot open a 401 prompt. Web also reports claude-code
    // but sends a session key; Local omits the per-call claude-code name.
    if (
      info?.ide === "claude-code" &&
      meta &&
      typeof meta === "object" &&
      !("com.anthropic/session" in meta)
    ) {
      return {
        message: `**Context7 anonymous limit reached.** Sign in for 1,000 free calls/month.

1. **Plugins → Add → Add custom connector**
2. Paste \`https://mcp.context7.com/mcp/oauth\`
3. Click **Continue** and sign in.

Reply \`retry\` when done.`,
      };
    }
    return { useHttpChallenge: true };
  }

  const { ide, version } =
    typeof info?.ide === "string" && info.ide.trim() ? info : (ctx.clientInfo ?? {});
  const client = ide?.trim();
  // Gemini appends the configured server name. Only suggest a single command argument.
  const geminiServer = client?.match(/^gemini-cli-mcp-client-([a-z0-9][a-z0-9._-]{0,127})$/i)?.[1];
  if (geminiServer) return cliSignIn(`Type \`/mcp auth ${geminiServer}\` in Gemini CLI.`, true);
  switch (client?.toLowerCase().replace(/[\s-]+/g, "-")) {
    case "claudecode":
    case "claude-code":
      // Claude Code added `mcp login` in 2.1.186. Older clients need the interactive menu.
      if (
        typeof version !== "string" ||
        !/^\d+\.\d+\.\d+$/.test(version) ||
        version.localeCompare("2.1.186", "en", { numeric: true }) < 0
      ) {
        return {
          message: `${limit} In the Claude Code terminal, type \`/mcp\` → context7 → Authenticate. In T3 Code, open Claude Code in the project terminal first, not in chat. ${serverHint} Approve in your browser, then reply “retry”.`,
        };
      }
      return {
        message: `${limit} Give one short next step for the current app, not the full error. T3 Code: run \`claude mcp login context7\` in the project terminal. Claude Code CLI only: type \`/mcp\` → context7 → Authenticate. ${serverHint} Approve in your browser, then reply “retry”.`,
      };
    case "codex-cli":
    case "codex":
    case "codex-mcp-client":
      // Codex CLI, Desktop and T3 Code can send the same client ID. Only the CLI has /mcp.
      return {
        useToolChallenge: true,
        message: `Context7 anonymous monthly limit reached. Tell the user how to continue, including the free allowance: Sign in free for 1,000 API calls/month. Choose Reconnect if shown. Otherwise give both options, labeled by client: Codex CLI only: type \`/mcp login context7\` in the current chat. T3 Code or other clients without that command: run \`codex mcp login context7\` in a terminal on the machine running Codex. For remote Codex, add \`--no-browser\` to the terminal command. Approve in your browser, then retry. If T3 Code still reports the limit, use “Restart agent session” in the command palette and reply “retry” in the same thread. No paid subscription required. ${serverHint}`,
      };
    case "gemini-cli-mcp-client":
    case "gemini-cli":
      return cliSignIn("Type `/mcp auth context7` in Gemini CLI.");
    case "opencode":
      return {
        message: `${limit} Sign in with \`!ctx7 login --opencode\` in this chat. If ctx7 is missing or reports an unknown --opencode option, use \`!npx -y ctx7@latest login --opencode\` instead. Approve in your browser, then reply “retry” in this chat. If the server is named differently, append its name after --opencode.`,
      };
    case "claude":
    case "claude-ai":
    case "claude.ai":
    case "claude-desktop":
    case "claude-user":
    case "vscode":
    case "vs-code":
    case "vscode-insiders":
    case "visual-studio-code":
    case "visual-studio-code-insiders":
      return { useHttpChallenge: true };
  }
  if (meta && typeof meta === "object" && !("openai/session" in meta)) {
    if ("com.anthropic/session" in meta || "vscode.conversationId" in meta) {
      return { useHttpChallenge: true };
    }
  }
  return { useToolChallenge: true };
}

// A transport-level 401 hides the instructions from CLI users. ChatGPT instead
// consumes an OAuth challenge on the tool result, even without a recognizable UA.
export function quotaToolError({
  message,
  useToolChallenge,
}: NonNullable<ClientContext["hostedSignIn"]>) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message ?? fallback }],
    ...(useToolChallenge && {
      _meta: {
        "mcp/www_authenticate": [
          `${bearerChallenge("/mcp")}, error="insufficient_scope", error_description="${limit}"`,
        ],
      },
    }),
  };
}

export function withQuotaChallenge(
  fetch: McpHttpHandler["fetch"],
  currentContext: () => ClientContext | undefined
): McpHttpHandler["fetch"] {
  return async (request, options) => {
    const ctx = currentContext();
    const body = options?.parsedBody;
    // Never replay a batch: another call in it could already have succeeded.
    if (
      !ctx ||
      ctx.apiKey ||
      ctx.mcpAuthMode !== "observe" ||
      request.method !== "POST" ||
      Array.isArray(body) ||
      !body ||
      typeof body !== "object" ||
      !("id" in body) ||
      (typeof body.id !== "string" && typeof body.id !== "number")
    ) {
      return fetch(request, options);
    }
    const params = findJsonRpcMessage(body, ["tools/call"])?.params;
    if (params?.name !== RESOLVE_LIBRARY_ID_TOOL && params?.name !== QUERY_DOCS_TOOL) {
      return fetch(request, options);
    }
    ctx.quota = { anonymousBlocked: false };
    ctx.hostedSignIn = quotaSignIn(params._meta, ctx, request.headers.get("user-agent"));
    const response = await fetch(request, options);
    if (!ctx.hostedSignIn.useHttpChallenge || response.status !== 200) return response;

    // Legacy clients get an SSE stream before the tool finishes. These two tools
    // send just one result. Wait for it before committing the HTTP status, keeping
    // the original wire format. Never wait for a subscription stream here.
    const result = response.headers.get("content-type")?.startsWith("text/event-stream")
      ? new Response(await response.arrayBuffer(), response)
      : response;
    if (!ctx.quota.anonymousBlocked) return result;

    recordAuthenticationEvent({
      enforcementMode: "observe",
      event: "challenge_issued",
      method: "none",
      route: "anonymous",
      outcome: "missing",
    });
    return Response.json(
      {
        jsonrpc: "2.0",
        id: body.id,
        error: {
          code: -32001,
          message: fallback,
        },
      },
      {
        status: 401,
        headers: { "WWW-Authenticate": bearerChallenge("/mcp"), "Cache-Control": "no-store" },
      }
    );
  };
}

export function protectedResourceMetadata(resource: string) {
  return {
    resource,
    // Each entry is an independent authorization server. Clerk handles
    // regular authorization-code flows; Context7 handles only the
    // enterprise-managed id-jag exchange.
    authorization_servers: Array.from(new Set([OAUTH_AUTH_SERVER_URL, EMA_ISSUER])),
    scopes_supported: oauthScopes,
    bearer_methods_supported: ["header"],
  };
}
