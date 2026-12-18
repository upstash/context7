import { AsyncLocalStorage } from "node:async_hooks";
import { expect, test } from "vitest";
import type { ClientContext } from "../src/lib/types.js";
import { withQuotaChallenge } from "../src/lib/auth/hosted-quota.js";

test("legacy lookups return the first SSE event without waiting for the stream to close", async () => {
  const contexts = new AsyncLocalStorage<ClientContext>();
  const first = new TextEncoder().encode("data: first\n\n");
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(first);
    },
  });
  const handler = withQuotaChallenge(
    async () => new Response(stream, { headers: { "content-type": "text/event-stream" } }),
    contexts
  );
  const request = new Request("https://example.com/mcp", {
    method: "POST",
    headers: { "user-agent": "Claude-User" },
  });
  const parsedBody = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "query-docs", arguments: {} },
  };
  const response = await contexts.run({ mcpAuthMode: "observe" }, () =>
    handler(request, { parsedBody })
  );
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect((await reader.read()).value).toEqual(first);
  await reader.cancel();
});
