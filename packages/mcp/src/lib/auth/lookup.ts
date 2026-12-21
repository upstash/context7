import { supportsDeviceLogin } from "./sign-in-mode.js";
import type { DeviceLogin } from "./device-login.js";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { ClientContext, ContextResponse, SearchResponse } from "../types.js";
import { recordToolCallTelemetry } from "../auth-lifecycle-telemetry.js";
import { formatSearchResults } from "../utils.js";
import { maybeElicitAuthSignIn } from "./auth-prompt.js";

export function searchAnswer(response: SearchResponse, sourceCode: boolean): ContextResponse {
  const { signIn, error, results } = response;
  if (!results?.length)
    return {
      signIn,
      data: error ?? formatSearchResults(response),
      outcome: error ? "error" : "not_found",
    };
  return {
    signIn,
    data: `Available Libraries:\n\n${formatSearchResults(response, { sourceCode })}`,
    outcome: "success",
  };
}

// Only the two read-only lookups participate in monthly quota sign-in.
export function withQuotaSignIn<Args>(
  server: McpServer,
  context: (tool: ServerContext) => ClientContext,
  lookup: (args: Args, ctx: ClientContext) => Promise<ContextResponse>,
  device?: DeviceLogin
) {
  return async (args: Args, tool: ServerContext) => {
    // All local clients can reuse a saved key. Only interactive clients can start or resume login.
    const login = device && supportsDeviceLogin(context(tool).clientInfo?.ide) ? device : undefined;
    const stopped = await login?.resume(tool.mcpReq);
    if (stopped) return stopped;
    const current = () => {
      const ctx = context(tool);
      if (login) ctx.lazyAuth = !!login.promptMode(ctx, tool.mcpReq, server.server).mode;
      return ctx;
    };
    let ctx = current();
    let result = await lookup(args, ctx);
    // At most one attempt per effective key. A revoked device key can require
    // both an anonymous lookup and a final lookup after approval.
    if (device) {
      const tried = new Set([ctx.apiKey]);
      while (tried.size < 3) {
        if (result.signIn === "invalid-key" && ctx.apiKey) device.rejectKey(ctx.apiKey);
        else if (result.signIn === "quota" && login && !login.key) {
          const reply = await login.prompt(ctx, tool.mcpReq, server.server);
          if (reply) {
            recordToolCallTelemetry(ctx, "error");
            return reply;
          }
        }
        if (!result.signIn || result.signIn === "nudge" || tried.has(device.key)) break;
        ctx = current();
        tried.add(ctx.apiKey);
        result = await lookup(args, ctx);
      }
    }
    recordToolCallTelemetry(ctx, result.outcome);
    if (result.signIn === "quota" && ctx.onQuota) return ctx.onQuota();
    if (result.signIn === "nudge") maybeElicitAuthSignIn(server, { ...ctx, shouldPrompt: true });
    return {
      content: [{ type: "text" as const, text: result.data }],
      ...(result.outcome === "error" && { isError: true }),
    };
  };
}
