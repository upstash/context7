import { AsyncLocalStorage } from "node:async_hooks";
import { expect, test, vi } from "vitest";
import type { ClientContext } from "../src/lib/types.js";
import { withQuotaChallenge } from "../src/lib/auth/hosted-quota.js";

vi.mock("../src/lib/auth/quota-discovery.js", () => ({
  hostedSignIn: () => ({ arm: "offered", policy: { kind: "http" } }),
}));

const contexts = new AsyncLocalStorage<ClientContext>();
const parsedBody = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "query-docs", arguments: {} },
};

function dispatch(stream: ReadableStream<Uint8Array>, capture?: (ctx: ClientContext) => void) {
  const handler = withQuotaChallenge(async () => {
    capture?.(contexts.getStore()!);
    return new Response(stream, {
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    });
  }, contexts);
  const request = new Request("https://example.com/mcp", { method: "POST" });
  return contexts.run({ mcpAuthMode: "observe" }, () => handler(request, { parsedBody }));
}
const encoder = new TextEncoder();
const prelude =
  ': keepalive\r\n\r\nid: 42\ndata: \n\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\ndata: {"id":"1","result":{}}\n\n';

test("a keepalive, progress and an unrelated result cannot commit a 200 before the quota reply", async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let context!: ClientContext;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      c.enqueue(encoder.encode(prelude));
    },
  });
  const pending = dispatch(stream, (ctx) => {
    context = ctx;
  });
  // Dispatch can run after HTTP headers and several complete SSE messages.
  await new Promise((resolve) => setTimeout(resolve, 20));
  context.hostedQuota!.challenge();
  for (const byte of encoder.encode('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n'))
    controller.enqueue(Uint8Array.of(byte));
  const response = await pending;
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toContain("Bearer");
  expect(await response.json()).toMatchObject({ id: 1, error: { code: -32001 } });
});

test.each([
  prelude + 'data: {"id":1,"error":{"message":"✋"}}\n\n',
  'data: {"id":1,"result":{}}\n\n',
])("passes through original bytes without awaiting SSE closure (%#)", async (wire) => {
  const bytes = encoder.encode(wire);
  const response = await dispatch(
    new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
      },
    })
  );
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect((await reader.read()).value).toEqual(bytes);
  await reader.cancel();
});

test.each([
  ["data: private-test-content\n\n", "Malformed JSON"],
  [prelude, "without a matching reply"],
])("warns once without logging the response body (%#)", async (wire, reason) => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const response = await dispatch(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(wire));
          if (wire === prelude) controller.close();
        },
      })
    );
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(reason));
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-test-content");
    const reader = response.body!.getReader();
    expect((await reader.read()).value).toEqual(encoder.encode(wire));
    await reader.cancel();
  } finally {
    warn.mockRestore();
  }
});
