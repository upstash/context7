import { bearerChallenge } from "../mcp-http-auth.js";
import { RESOURCE_URL } from "../constants.js";
import { clientKind, type SignInClient } from "./client.js";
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
2. Paste \`${new URL("/mcp/oauth", RESOURCE_URL).href}\`
3. Click **Continue** and sign in.

Reply \`retry\` when done.`);
// CLI, Desktop and T3 share a Codex identity. Include both routes when Reconnect is unavailable.
const codex = tool(
  `${LIMIT} Choose Reconnect if shown. Codex CLI only: type \`/mcp login context7\` in the current chat. T3 Code or other clients without that command: run \`codex mcp login context7\` in a terminal on the machine running Codex. For remote Codex, add \`--no-browser\` to the terminal command. Approve in your browser, then retry. If T3 Code still reports the limit, use “Restart agent session” in the command palette and reply “retry” in the same thread. ${serverHint}`,
  true
);

function atLeast(version: string | undefined, minimum: string) {
  return (
    typeof version === "string" &&
    /^\d+\.\d+\.\d+$/.test(version) &&
    version.localeCompare(minimum, "en", { numeric: true }) >= 0
  );
}

function claudeCode(version?: string) {
  // Earlier versions only offer the interactive menu.
  const login = atLeast(version, "2.1.186");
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

interface SignInPolicy {
  hosted?: (client: SignInClient) => QuotaSignIn;
  local?: "auto" | "form" | "link" | "auto-or-link";
}

const policies: Record<SignInClient["kind"], SignInPolicy> = {
  "claude-code": { hosted: ({ version }) => claudeCode(version), local: "auto" },
  "claude-cloud": { hosted: () => cloud },
  claude: { hosted: () => http },
  vscode: { hosted: () => http },
  codex: { hosted: () => codex, local: "form" },
  gemini: { hosted: ({ server }) => gemini(server) },
  // Earlier OpenCode versions do not offer sign-in when a connected server answers a call with 401.
  opencode: {
    hosted: ({ version }) => (atLeast(version, "2.4.3") ? http : tool(fallback)),
    local: "auto-or-link",
  },
  "copilot-cli": { hosted: () => http },
  chatgpt: { hosted: () => tool(fallback, true) },
  "oh-my-pi": { hosted: () => tool(fallback, true) },
  antigravity: { local: "link" },
};

export function quotaSignIn(client: SignInClient) {
  return policies[client.kind].hosted?.(client);
}

export function localSignIn(ide?: string) {
  const kind = clientKind(ide);
  return kind && policies[kind].local;
}

export function quotaToolError(policy: QuotaSignIn) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: policy.kind === "http" ? fallback : policy.message }],
    ...(policy.kind === "tool" &&
      policy.challenge && {
        _meta: {
          "mcp/www_authenticate": [
            `${bearerChallenge("/mcp")}, error="insufficient_scope", error_description="${LIMIT}"`,
          ],
        },
      }),
  };
}
