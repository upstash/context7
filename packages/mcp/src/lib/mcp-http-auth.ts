import { BlockList, isIP } from "node:net";
import type { Request, Response as ExpressResponse } from "express";
import {
  EMA_AUTH_SERVER_URL,
  EMA_ISSUER,
  OAUTH_AUTH_SERVER_URL,
  RESOURCE_URL,
} from "./constants.js";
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
export type McpEndpoint = "/mcp" | "/mcp/oauth" | "/mcp/ema";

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
 * Clients of `/mcp/oauth`, `/mcp/ema` and the Claude Code plugin start OAuth
 * only after a 401, so they keep that challenge in observe mode and observation covers only
 * the plain `/mcp` route. An empty plugin Authorization header comes from older
 * plugin versions that expanded an unset API key; it stays anonymous until
 * enforcement is required.
 */
export function effectiveMcpAuthMode(
  mode: McpAuthMode,
  endpoint: McpEndpoint,
  plugin: string | undefined,
  authorizationHeader: string | undefined
): McpAuthMode {
  if (mode === "required" || endpoint === "/mcp/oauth" || endpoint === "/mcp/ema") {
    return "required";
  }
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
  const path = `${req.baseUrl}${req.path}`.replace(/\/$/, "");
  if (path === "/mcp/oauth" || path === "/mcp/ema") return path;
  return "/mcp";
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

export function bearerChallenge(endpoint: McpEndpoint, errorDescription?: string): string {
  const parameters = [`resource_metadata="${protectedResourceMetadataUrl(endpoint)}"`];
  if (errorDescription) {
    const description = errorDescription.replace(/["\\]/g, "");
    parameters.unshift(`error="invalid_token"`, `error_description="${description}"`);
  }
  return `Bearer ${parameters.join(", ")}`;
}

const oauthScopes = ["profile", "email"];

// ChatGPT discovers optional account linking at tools/list, before we know which
// client will call the tool. A list with this hint is private.
export const hostedToolAuth = {
  securitySchemes: [{ type: "noauth" }, { type: "oauth2", scopes: oauthScopes }],
};

/**
 * Anthropic's published egress range for Claude's hosted connectors
 * (claude.ai, Desktop, mobile, Cowork). Claude's backend fetches protected
 * resource metadata from these addresses; Claude Code and other local clients
 * fetch it from the user's own machine.
 */
const DEFAULT_EMA_DISCOVERY_CIDRS = "160.79.104.0/21";

export interface EmaDiscovery {
  /** Whether metadata for this client IP should list the EMA issuer first. */
  prefersEma(ip: string | undefined): boolean;
}

/**
 * Parse `EMA_DISCOVERY_CIDRS` (comma-separated IPv4/IPv6 CIDRs). Unset means
 * Anthropic's range; an empty value turns the behaviour off. Throws on a
 * malformed entry so a typo fails startup, not discovery.
 */
export function parseEmaDiscoveryCidrs(
  raw: string | undefined = process.env.EMA_DISCOVERY_CIDRS
): EmaDiscovery {
  const list = new BlockList();
  const entries = (raw ?? DEFAULT_EMA_DISCOVERY_CIDRS)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const entry of entries) {
    const [network, prefixText] = entry.split("/");
    const family = isIP(network);
    const prefix = Number(prefixText);
    const max = family === 4 ? 32 : 128;
    if (!family || !/^\d+$/.test(prefixText ?? "") || prefix > max) {
      throw new Error(`EMA_DISCOVERY_CIDRS has an invalid CIDR: "${entry}"`);
    }
    list.addSubnet(network, prefix, family === 4 ? "ipv4" : "ipv6");
  }
  return {
    prefersEma(ip) {
      if (!ip || entries.length === 0) return false;
      // Express reports IPv4 peers on a dual-stack socket as ::ffff:a.b.c.d.
      const address = ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
      const family = isIP(address);
      if (!family) return false;
      return list.check(address, family === 4 ? "ipv4" : "ipv6");
    },
  };
}

export function protectedResourceMetadata(
  resource: string,
  endpoint?: McpEndpoint,
  options: { emaFirst?: boolean } = {}
) {
  return {
    resource,
    // Claude uses only the first entry, and only the EMA issuer offers what
    // Claude's Enterprise-Managed Auth needs (the jwt-bearer grant and Client
    // ID Metadata Documents). So `/mcp/ema`, and any route when Claude's hosted
    // connectors ask (`emaFirst`), list it first. Other clients keep Clerk
    // first for interactive sign-in; the Context7 entry there serves clients
    // that run the id-jag exchange without Claude.
    authorization_servers:
      endpoint === "/mcp/ema"
        ? [EMA_AUTH_SERVER_URL]
        : options.emaFirst
          ? [EMA_AUTH_SERVER_URL, OAUTH_AUTH_SERVER_URL]
          : Array.from(new Set([OAUTH_AUTH_SERVER_URL, EMA_ISSUER])),
    scopes_supported: oauthScopes,
    bearer_methods_supported: ["header"],
  };
}
