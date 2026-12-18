import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { McpServer } from "@modelcontextprotocol/server";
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

test("serveStdio installs its message handler before the roots filter starts", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new Context7StdioTransport(input, output);
  const start = transport.start.bind(transport);
  const installed = vi.fn();
  transport.start = async () => {
    installed(typeof transport.onmessage);
    await start();
  };
  const handle = serveStdio(() => new McpServer({ name: "test", version: "1" }), { transport });
  try {
    await vi.waitFor(() => expect(installed).toHaveBeenCalledWith("function"));
    input.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/roots/list_changed" }) + "\n"
    );
    input.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      }) + "\n"
    );
    await vi.waitFor(() => expect(output.readableLength).toBeGreaterThan(0));
    expect(JSON.parse(output.read().toString())).toMatchObject({
      id: 1,
      result: { serverInfo: { name: "test" } },
    });
  } finally {
    await handle.close();
  }
});
