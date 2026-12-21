import type { ClientContext } from "../types.js";
import { envelopeClientInfo } from "../utils.js";
import { LIMIT } from "./quota.js";

export type QuotaSignIn = { kind: "http" } | { kind: "tool"; challenge: boolean; message: string };
const http: QuotaSignIn = { kind: "http" };
function tool(message: string, challenge = false): QuotaSignIn {
  return { kind: "tool", challenge, message };
}
export const fallback = `${LIMIT} Sign in through your MCP client or configure an API key from https://context7.com/dashboard, then retry.`;

const serverHint = "Use your configured server name if it differs from context7.";

const cloud = tool(`**Context7 anonymous limit reached.** Sign in for 1,000 free calls/month.

1. **Plugins → Add → Add custom connector**
2. Paste \`https://mcp.context7.com/mcp/oauth\`
3. Click **Continue** and sign in.

Reply \`retry\` when done.`);
const opencode = tool(
  `${LIMIT} Sign in with \`!ctx7 login --opencode\` in this chat. If ctx7 is missing or reports an unknown --opencode option, use \`!npx -y ctx7@latest login --opencode\` instead. Approve in your browser, then reply “retry” in this chat. If the server is named differently, append its name after --opencode.`
);
// CLI, Desktop and T3 share a Codex identity. Include both routes when Reconnect is unavailable.
const codex = tool(
  `${LIMIT} Choose Reconnect if shown. Codex CLI only: type \`/mcp login context7\` in the current chat. T3 Code or other clients without that command: run \`codex mcp login context7\` in a terminal on the machine running Codex. For remote Codex, add \`--no-browser\` to the terminal command. Approve in your browser, then retry. If T3 Code still reports the limit, use “Restart agent session” in the command palette and reply “retry” in the same thread. ${serverHint}`,
  true
);

function claudeCode(version?: string) {
  // Earlier versions only offer the interactive menu.
  const login =
    typeof version === "string" &&
    /^\d+\.\d+\.\d+$/.test(version) &&
    version.localeCompare("2.1.186", "en", { numeric: true }) >= 0;
  return tool(
    login
      ? `${LIMIT} T3 Code: run \`claude mcp login context7\` in the project terminal. Claude Code CLI only: type \`/mcp\` → context7 → Authenticate. ${serverHint} Approve in your browser, then reply “retry”.`
      : `${LIMIT} In the Claude Code terminal, type \`/mcp\` → context7 → Authenticate. In T3 Code, open Claude Code in the project terminal first, not in chat. ${serverHint} Approve in your browser, then reply “retry”.`
  );
}
function gemini(server?: string) {
  return tool(
    `${LIMIT} Type \`/mcp auth ${server ?? "context7"}\` in Gemini CLI.${server ? "" : ` ${serverHint}`} Approve in your browser, then reply “retry”.`
  );
}

const policies = new Map<string, QuotaSignIn | typeof claudeCode>([
  ["claudecode", claudeCode],
  ["claude-code", claudeCode],
  ["codex-cli", codex],
  ["codex", codex],
  ["codex-mcp-client", codex],
  ["gemini-cli-mcp-client", gemini()],
  ["gemini-cli", gemini()],
  ["opencode", opencode],
  ["claude", http],
  ["claude-ai", http],
  ["claude.ai", http],
  ["claude-desktop", http],
  ["claude-user", http],
  ["vscode", http],
  ["vs-code", http],
  ["vscode-insiders", http],
  ["visual-studio-code", http],
  ["visual-studio-code-insiders", http],
]);

export function isChatGPT(meta: unknown, name?: string, userAgent?: string | null) {
  return (
    (typeof name === "string" && name.toLowerCase() === "chatgpt") ||
    /^ChatGPT(?:-User)?(?:[\s/]|$)/i.test(userAgent ?? "") ||
    !!(meta && typeof meta === "object" && "openai/session" in meta)
  );
}

// Identity only selects presentation. Prefer per-call information to a legacy user agent.
export function quotaSignIn(
  meta: unknown,
  ctx: ClientContext,
  userAgent: string | null
): QuotaSignIn | undefined {
  const info = envelopeClientInfo(meta);
  const hints = meta && typeof meta === "object" ? meta : {};
  const web = "com.anthropic/session" in hints;
  // Desktop Cloud cannot open a 401 prompt. Web sends a session key and Local omits the per-call name.
  if (userAgent && /^Claude-User(?:[\s/]|$)/i.test(userAgent))
    return info?.ide === "claude-code" && !web ? cloud : http;
  const client = typeof info?.ide === "string" && info.ide.trim() ? info : ctx.clientInfo;
  const name = client?.ide?.trim();
  // Only render a safe single command argument. Preserve case for configured server names.
  const server = name?.match(/^gemini-cli-mcp-client-([a-z0-9][a-z0-9._-]{0,127})$/i)?.[1];
  if (server) return gemini(server);
  const policy = policies.get(name?.toLowerCase().replace(/[\s-]+/g, "-") ?? "");
  if (policy) return typeof policy === "function" ? policy(client?.version) : policy;
  if (!("openai/session" in hints) && (web || "vscode.conversationId" in hints)) return http;
  if (isChatGPT(meta, name, userAgent)) return tool(fallback, true);
}
