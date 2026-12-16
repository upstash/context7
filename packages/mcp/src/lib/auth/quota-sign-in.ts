import type { McpHttpHandler } from "@modelcontextprotocol/server";
import { quotaSignInEnabled } from "../experimental-tools-snapshot.js";
import { findJsonRpcMessage } from "../json-rpc.js";
import { bearerChallenge, oauthScopes } from "../mcp-http-auth.js";
import { recordAuthenticationEvent } from "../telemetry-runtime.js";
import { QUERY_DOCS_TOOL, RESOLVE_LIBRARY_ID_TOOL } from "../tool-names.js";
import type { ClientContext } from "../types.js";
import { envelopeClientInfo } from "../utils.js";

// Only the anonymous endpoint supports quota sign-in. Keep both challenge URLs in sync with it.
const quotaEndpoint = "/mcp";

export function quotaSignInState(ctx: ClientContext, body: unknown): ClientContext["quotaSignIn"] {
  if (
    ctx.apiKey ||
    ctx.mcpEndpoint !== quotaEndpoint ||
    ctx.mcpAuthMode !== "observe" ||
    !quotaSignInEnabled()
  ) {
    return undefined;
  }
  // Discovery stays uniform for anonymous callers. Never challenge a legacy plugin
  // with an empty key or ask a client to replay a batch with successful siblings.
  return { canChallenge: !ctx.plugin && !Array.isArray(body), blocked: false };
}

// ChatGPT discovers the choice at tools/list. Anonymous calls stay available.
export const optionalAuth = {
  securitySchemes: [{ type: "noauth" }, { type: "oauth2", scopes: oauthScopes }],
};

const limit = "Anonymous monthly limit reached. Sign in to Context7. No paid plan is required.";

// Codex and ChatGPT can present OAuth without losing the tool error. Keep the API's
// fallback for clients that ignore the challenge or omit their identity.
export function quotaToolError(fallback: string, ctx: ClientContext, meta: unknown) {
  // Count either kind of challenge once. HTTP clients get the 401 below instead of this result.
  recordAuthenticationEvent({
    enforcementMode: "observe",
    event: "challenge_issued",
    method: "none",
    route: "anonymous",
    outcome: "missing",
  });
  const client = ctx.clientInfo?.ide ?? "";
  let text = fallback;
  if (/^(codex|codex-cli|codex-mcp-client)$/i.test(client)) {
    text = `${limit} Choose Reconnect if shown, or run \`codex mcp login context7\` in your terminal. Use your configured server name if different. Then retry.`;
  } else if (
    /^chatgpt$/i.test(client) ||
    (meta && typeof meta === "object" && "openai/session" in meta)
  ) {
    text = `${limit} After you approve access, retry the lookup if needed.`;
  }
  return {
    isError: true,
    content: [{ type: "text" as const, text }],
    _meta: {
      "mcp/www_authenticate": [
        `${bearerChallenge(quotaEndpoint)}, error="insufficient_scope", error_description="${limit}"`,
      ],
    },
  };
}

// Client identity only chooses the presentation. Legacy stateless calls have no
// initialize context, so use their User-Agent when the envelope has no client name.
function needsHttpChallenge(meta: unknown, userAgent: string | null) {
  const name = envelopeClientInfo(meta)?.ide;
  const client = typeof name === "string" && name.trim() ? name.trim() : userAgent?.split("/")[0];
  return (
    /^(?:claude(?:[ .-]?(?:ai|code|desktop|user))?|opencode)$/i.test(client ?? "") ||
    (meta !== null &&
      typeof meta === "object" &&
      !("openai/session" in meta) &&
      ("com.anthropic/session" in meta || "ai.opencode/sessionID" in meta))
  );
}

export function withQuotaChallenge(
  fetch: McpHttpHandler["fetch"],
  currentContext: () => ClientContext | undefined
): McpHttpHandler["fetch"] {
  return async (request, options) => {
    const quota = currentContext()?.quotaSignIn;
    const body = options?.parsedBody;
    if (
      !quota?.canChallenge ||
      request.method !== "POST" ||
      !body ||
      typeof body !== "object" ||
      !("id" in body) ||
      (typeof body.id !== "string" && typeof body.id !== "number")
    ) {
      return fetch(request, options);
    }
    const params = findJsonRpcMessage(body, ["tools/call"])?.params;
    if (
      (params?.name !== RESOLVE_LIBRARY_ID_TOOL && params?.name !== QUERY_DOCS_TOOL) ||
      !needsHttpChallenge(params._meta, request.headers.get("user-agent"))
    ) {
      return fetch(request, options);
    }

    const response = await fetch(request, options);
    if (response.status !== 200) return response;
    // The legacy SDK returns headers before the tool finishes. Only these two
    // single lookups have one finite SSE result. Never wait on a subscription.
    const result = response.headers.get("content-type")?.startsWith("text/event-stream")
      ? new Response(await response.arrayBuffer(), response)
      : response;
    if (!quota.blocked) return result;

    return Response.json(
      {
        jsonrpc: "2.0",
        id: body.id,
        error: {
          code: -32001,
          message: `${limit} Then retry the lookup in your client.`,
        },
      },
      {
        status: 401,
        headers: {
          "WWW-Authenticate": bearerChallenge(quotaEndpoint),
          "Cache-Control": "no-store",
        },
      }
    );
  };
}
