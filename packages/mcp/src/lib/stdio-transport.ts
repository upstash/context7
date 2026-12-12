import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

export class Context7StdioTransport extends StdioServerTransport {
  override async start() {
    const deliver = this.onmessage;
    this.onmessage = (message) => {
      // Antigravity can send an unversioned roots change between discovery and
      // tools/list. The SDK would select the legacy protocol and lose sign-in
      // support. Context7 never requests roots, so these changes are irrelevant.
      if (
        "method" in message &&
        !("id" in message) &&
        message.method === "notifications/roots/list_changed"
      )
        return;
      deliver?.(message);
    };
    await super.start();
  }
}
