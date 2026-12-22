import type { DeviceLogin } from "./device-login.js";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { ClientContext, ContextResponse, SearchResponse } from "../types.js";
import { recordToolCallTelemetry } from "../auth-lifecycle-telemetry.js";
import { formatSearchResults, type FormatOptions } from "../utils.js";
import { quotaToolError } from "./quota-sign-in.js";
import { maybeElicitAuthSignIn } from "./auth-prompt.js";

export function searchAnswer(response: SearchResponse, options: FormatOptions): ContextResponse {
  const { signIn, error, results } = response;
  if (!results?.length)
    return {
      signIn,
      data: error ?? formatSearchResults(response),
      outcome: error ? "error" : "not_found",
    };
  return {
    signIn,
    data: `Available Libraries:\n\n${formatSearchResults(response, options)}`,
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
    const initial = context(tool);
    const answer = device
      ? await device.lookup(initial, tool.mcpReq, server.server, (ctx) => lookup(args, ctx))
      : { ctx: initial, result: await lookup(args, initial) };
    if (answer.reply) {
      recordToolCallTelemetry(answer.ctx, answer.outcome);
      return answer.reply;
    }
    const { ctx, result } = answer;
    const hosted = ctx.hostedQuota;
    if (result.signIn === "quota" && hosted) {
      recordToolCallTelemetry(ctx, "sign_in_prompt");
      if (hosted.policy.kind === "http") hosted.challenge();
      return quotaToolError(hosted.policy);
    }
    recordToolCallTelemetry(ctx, result.outcome);
    maybeElicitAuthSignIn(server, ctx, result.signIn);
    return {
      content: [{ type: "text" as const, text: result.data }],
      ...(result.outcome === "error" && { isError: true }),
    };
  };
}
