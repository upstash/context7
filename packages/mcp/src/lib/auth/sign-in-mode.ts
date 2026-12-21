import type { ClientCapabilities } from "@modelcontextprotocol/server";

// Antigravity stalls on either advertised prompt. T3 cancels URL prompts,
// and Codex CLI only handles forms even when it advertises URL mode.
export function chooseSignInMode(
  caps: ClientCapabilities["elicitation"],
  ide: string | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
) {
  const client = ide?.toLowerCase();
  if (client === "antigravity-client" || (client === "opencode" && !caps)) return "link";
  if (!caps) return;
  if (!env.T3CODE_THREAD_ID && caps.url && !client?.includes("codex")) return "url";
  if (!caps.form && Object.keys(caps).length) return;
  // An approved form on a remote Linux host still needs a link in chat.
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY && !env.BROWSER)
    return "headless-form";
  return "form";
}

// A generic SDK can implement elicitation without having a human present.
const interactiveClients = new Set([
  "claude-code",
  "claudecode",
  "codex-mcp-client",
  "codex-cli",
  "codex",
  "antigravity-client",
  "opencode",
]);
export function supportsDeviceLogin(ide?: string) {
  return (
    typeof ide === "string" && interactiveClients.has(ide.trim().toLowerCase().replace(/\s+/g, "-"))
  );
}
