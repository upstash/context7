import { envelopeClientInfo } from "../utils.js";
import type { ClientContext } from "../types.js";

// A client identity selects how to present sign-in. It never grants access.
const aliases = [
  ["claudecode", "claude-code"],
  ["claude-code", "claude-code"],
  ["codex-cli", "codex"],
  ["codex", "codex"],
  ["codex-mcp-client", "codex"],
  ["gemini-cli-mcp-client", "gemini"],
  ["gemini-cli", "gemini"],
  ["opencode", "opencode"],
  ["copilot-cli", "copilot-cli"],
  ["omp-coding-agent", "oh-my-pi"],
  ["antigravity-client", "antigravity"],
  ["claude", "claude"],
  ["claude-ai", "claude"],
  ["claude.ai", "claude"],
  ["claude-desktop", "claude"],
  ["claude-user", "claude"],
  ["vscode", "vscode"],
  ["vs-code", "vscode"],
  ["vscode-insiders", "vscode"],
  ["visual-studio-code", "vscode"],
  ["visual-studio-code-insiders", "vscode"],
  ["chatgpt", "chatgpt"],
] as const;
const names = new Map<string, (typeof aliases)[number][1]>(aliases);

export function clientKind(ide?: string) {
  const name =
    typeof ide === "string"
      ? ide
          .trim()
          .toLowerCase()
          .replace(/[\s-]+/g, "-")
      : "";
  return names.get(name);
}

export interface SignInClient {
  kind: NonNullable<ReturnType<typeof clientKind>> | "claude-cloud";
  version?: string;
  server?: string;
}

/** Discovery and lookups use the same precedence, including legacy clients without an envelope. */
export function identifyClient(
  meta: unknown,
  fallback: ClientContext["clientInfo"],
  userAgent: string | null
): SignInClient | undefined {
  const info = envelopeClientInfo(meta);
  const hints = meta && typeof meta === "object" ? meta : {};
  const web = "com.anthropic/session" in hints;
  // Desktop Cloud cannot open a 401 prompt. Web sends a session key and Local omits the per-call name.
  if (/^Claude-User(?:[\s/]|$)/i.test(userAgent ?? ""))
    return { kind: clientKind(info?.ide) === "claude-code" && !web ? "claude-cloud" : "claude" };
  const client = typeof info?.ide === "string" && info.ide.trim() ? info : fallback;
  // Preserve case and only render a safe command argument.
  const server = client?.ide
    ?.trim()
    .match(/^gemini-cli-mcp-client-([a-z0-9][a-z0-9._-]{0,127})$/i)?.[1];
  if (server) return { kind: "gemini", server };
  const kind = clientKind(client?.ide);
  // Claude Code in the Desktop app opens its own sign-in on a 401. The CLI and T3 Code name themselves here.
  if (kind === "claude-code" && /^claude-code\/\S+ \(claude-desktop[,)]/i.test(userAgent ?? ""))
    return { kind: "claude" };
  if (kind) return { kind, version: client?.version };
  if ("openai/session" in hints || /^ChatGPT(?:-User)?(?:[\s/]|$)/i.test(userAgent ?? ""))
    return { kind: "chatgpt" };
  if (web) return { kind: "claude" };
  if ("vscode.conversationId" in hints) return { kind: "vscode" };
}
