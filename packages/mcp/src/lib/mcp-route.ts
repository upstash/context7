export type McpRoute = "anonymous" | "oauth" | "stdio";
export type McpHttpRoute = Exclude<McpRoute, "stdio">;

// Routes that always require authentication: the /mcp/oauth alias and the
// Enterprise-Managed Auth connector URL, full or relative to the /mcp router.
const OAUTH_PATHS = new Set(["/mcp/oauth", "/oauth", "/mcp/ema", "/ema"]);

export function mcpRouteFromUrl(url: string): McpHttpRoute {
  const pathname = new URL(url, "http://localhost").pathname.replace(/\/+$/, "").toLowerCase();
  // The HTTP adapter sees paths relative to the Express router mounted at /mcp.
  return OAUTH_PATHS.has(pathname) ? "oauth" : "anonymous";
}
