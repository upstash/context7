import type { AsyncLocalStorage } from "node:async_hooks";
import type { McpHttpHandler } from "@modelcontextprotocol/server";
import { createParser } from "eventsource-parser";
import { jsonRpcRequestId, type JsonRpcId } from "../json-rpc.js";
import { hostedSignIn } from "./quota-discovery.js";
import { recordAuthenticationEvent } from "../telemetry-runtime.js";
import type { ClientContext } from "../types.js";
import { bearerChallenge } from "../mcp-http-auth.js";
import { fallback } from "./quota-sign-in.js";

// Legacy HTTP opens before dispatch. A keepalive, priming event or notification can
// precede the reply, and the connection can stay open after the reply.
async function waitForReply(response: Response, id: JsonRpcId) {
  const reader = response.clone().body!.pipeThrough(new TextDecoderStream()).getReader();
  let done = false;
  const parser = createParser({
    onEvent({ data }) {
      if (done || !data.trim()) return;
      try {
        const message = JSON.parse(data);
        if (message?.id === id && ("result" in message || "error" in message)) done = true;
      } catch {
        // Pass unrecognized streams through intact. Never log response data or IDs.
        console.warn("[Context7] Malformed JSON in sign-in SSE response");
        done = true;
      }
    },
  });
  try {
    while (!done) {
      const chunk = await reader.read();
      if (chunk.done) {
        console.warn("[Context7] Sign-in SSE stream ended without a matching reply");
        break;
      }
      parser.feed(chunk.value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export function withQuotaChallenge(
  fetch: McpHttpHandler["fetch"],
  contexts: AsyncLocalStorage<ClientContext>
): McpHttpHandler["fetch"] {
  return async (request, options) => {
    const ctx = contexts.getStore();
    const body = options?.parsedBody;
    const id = jsonRpcRequestId(body);
    if (!ctx || request.method !== "POST" || id === undefined) return fetch(request, options);
    const decision = hostedSignIn(body, ctx, request.headers.get("user-agent"));
    if (!decision) return fetch(request, options);
    if ("offerAccountLinking" in decision)
      return contexts.run({ ...ctx, offerAccountLinking: decision.offerAccountLinking }, () =>
        fetch(request, options)
      );

    let challenge = false;
    const hostedQuota = {
      policy: decision.policy,
      challenge: () => {
        challenge = true;
      },
    };
    const response = await contexts.run({ ...ctx, lazyAuth: decision.arm, hostedQuota }, () =>
      fetch(request, options)
    );
    if (decision.arm !== "offered" || decision.policy.kind !== "http") return response;
    if (
      response.status === 200 &&
      response.body &&
      response.headers.get("content-type")?.startsWith("text/event-stream")
    )
      await waitForReply(response, id);
    if (!challenge) return response;
    if (response.status !== 200) {
      console.warn("Context7 sign-in challenge skipped for HTTP status", response.status);
      return response;
    }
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
        id,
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
