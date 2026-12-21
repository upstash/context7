import type { AsyncLocalStorage } from "node:async_hooks";
import type { McpHttpHandler } from "@modelcontextprotocol/server";
import { QUERY_DOCS_TOOL, RESOLVE_LIBRARY_ID_TOOL } from "../tool-names.js";
import { findJsonRpcMessage } from "../json-rpc.js";
import { recordAuthenticationEvent } from "../telemetry-runtime.js";
import type { ClientContext } from "../types.js";
import { bearerChallenge } from "../mcp-http-auth.js";
import { fallback, quotaSignIn, type QuotaSignIn } from "./quota-sign-in.js";
import { LIMIT } from "./quota.js";

function quotaToolError(policy: QuotaSignIn) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: policy.kind === "http" ? fallback : policy.message }],
    ...(policy.kind === "tool" &&
      policy.challenge && {
        _meta: {
          "mcp/www_authenticate": [
            `${bearerChallenge("/mcp")}, error="insufficient_scope", error_description="${LIMIT}"`,
          ],
        },
      }),
  };
}

export function withQuotaChallenge(
  fetch: McpHttpHandler["fetch"],
  contexts: AsyncLocalStorage<ClientContext>
): McpHttpHandler["fetch"] {
  return async (request, options) => {
    const ctx = contexts.getStore();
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
    const policy = quotaSignIn(params._meta, ctx, request.headers.get("user-agent"));
    if (!policy) return fetch(request, options);
    let challenge = false;
    const onQuota = () => {
      challenge = policy.kind === "http";
      return quotaToolError(policy);
    };
    const response = await contexts.run({ ...ctx, onQuota, lazyAuth: true }, () =>
      fetch(request, options)
    );
    if (policy.kind !== "http" || response.status !== 200) return response;

    // Legacy SSE opens before dispatch. These two tools emit their result first.
    // Wait only for the first chunk, leaving the original stream intact for the caller.
    if (response.body && response.headers.get("content-type")?.startsWith("text/event-stream")) {
      const reader = response.clone().body!.getReader();
      try {
        await reader.read();
      } finally {
        void reader.cancel().catch(() => {});
      }
    }
    if (!challenge) return response;
    void response.body?.cancel().catch(() => {});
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
