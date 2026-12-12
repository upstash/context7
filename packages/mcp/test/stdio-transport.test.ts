import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import { Context7StdioTransport } from "../src/lib/stdio-transport.js";

test("a roots notification cannot interrupt modern discovery on stdio", async () => {
  const input = new PassThrough();
  const transport = new Context7StdioTransport(input, new PassThrough());
  const deliver = vi.fn();
  transport.onmessage = deliver;
  await transport.start();
  try {
    const discover = { jsonrpc: "2.0", id: 1, method: "server/discover" };
    const roots = { jsonrpc: "2.0", method: "notifications/roots/list_changed" };
    const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
    const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } };
    for (const msg of [discover, roots, list, cancel]) input.write(JSON.stringify(msg) + "\n");
    expect(deliver.mock.calls).toEqual([[discover], [list], [cancel]]);
  } finally {
    await transport.close();
  }
});
