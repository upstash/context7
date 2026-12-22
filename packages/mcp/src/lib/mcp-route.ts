export type McpRoute = "anonymous" | "oauth" | "stdio";
export type McpHttpRoute = Exclude<McpRoute, "stdio">;

export function mcpRouteFromUrl(url: string): McpHttpRoute {
  const pathname = new URL(url, "http://localhost").pathname.replace(/\/+$/, "").toLowerCase();
  // The HTTP adapter sees paths relative to the Express router mounted at /mcp.
  return pathname === "/mcp/oauth" || pathname === "/oauth" ? "oauth" : "anonymous";
}
