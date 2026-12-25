import type { DeviceLogin } from "./device-login.js";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { ClientContext, ContextResponse, SearchResponse } from "../types.js";
import { recordToolCallTelemetry } from "../auth-lifecycle-telemetry.js";
import { formatSearchResults } from "../utils.js";
import { quotaToolError } from "./quota-sign-in.js";
import { maybeElicitAuthSignIn } from "./auth-prompt.js";

const PLACEHOLDER_KEY_NOTICE =
  "Note for the user: your Context7 configuration has a placeholder instead of an API key, so this request was sent without a key. Replace it with a key from https://context7.com/dashboard, or remove it.";

/**
 * The answer of `resolve-library-id`. Only this tool, which agents call first, carries the
 * placeholder notice, so it does not repeat in every documentation result.
 */
export function searchAnswer(
  response: SearchResponse,
  sourceCode: boolean,
  ctx: ClientContext
): ContextResponse {
  const { signIn, error, results } = response;
  // Over stdio, a key saved by device sign-in can stand in for the placeholder.
  const notice = ctx.placeholderKey && !ctx.apiKey ? `\n\n${PLACEHOLDER_KEY_NOTICE}` : "";
  if (!results?.length)
    return {
      signIn,
      data: `${error ?? formatSearchResults(response)}${notice}`,
      outcome: error ? "error" : "not_found",
    };
  return {
    signIn,
    data: `Available Libraries:\n\n${formatSearchResults(response, { sourceCode })}${notice}`,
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
