import type { McpServer } from "@modelcontextprotocol/server";
import type { ClientContext } from "./types.js";

/** The dashboard page that turns the code tools on in one click. */
export const CODE_TOOLS_ENABLE_URL = "https://context7.com/dashboard?tab=tools&enable=code-tools";

/**
 * Ends the resolve-library-id answer when the code tools are off and a result has source code,
 * as the CLI marks such results with `ctx7 code`. The agent cannot turn the tools on: only the
 * user can, so it passes the link on, once.
 */
export const CODE_TOOLS_OFF_NOTE = `Note: Context7 has experimental tools that search and read these libraries' source code, and they are off for this user. If the docs do not answer the user's question, tell the user once that they can turn them on at ${CODE_TOOLS_ENABLE_URL} and then reconnect the Context7 MCP server.`;

/**
 * Asks the app, on a library search, whether to show the dialog; the app answers on the same
 * header with 1 or 0 and owns how often: at most once per user every 30 days.
 */
export const CODE_TOOLS_PROMPT_HEADER = "X-Context7-Code-Tools-Prompt";

const CHOICE_TURN_ON = "I'll turn them on";
const CHOICE_NOT_NOW = "Not now";

const MESSAGE = [
  "Context7 can also search and read the source code of the libraries your agent looks up, with experimental tools. They are off for your account.",
  "",
  `Turn them on here: ${CODE_TOOLS_ENABLE_URL}`,
  "",
  "Then disable and re-enable the Context7 MCP server in your editor, so it loads the new tools.",
].join("\n");

/**
 * One stdio process serves one user, so once the app answered, the server stops asking for the
 * rest of the process.
 */
let answered = false;

/** Clears the answer, for tests. */
export function resetCodeToolsPrompt(): void {
  answered = false;
}

/**
 * Whether this search asks the app for the dialog: a signed-in stdio caller whose client can show
 * a dialog, with the code tools off, before the app answered. Like the sign-in prompt this is
 * 2025-era stdio only: an HTTP request runs on a fresh server that never saw an initialize, and the
 * 2026-07-28 protocol has no server-to-client requests, so there the capability is missing.
 */
export function shouldAskForCodeToolsPrompt(
  server: McpServer,
  ctx: ClientContext,
  codeToolsOn: boolean
): boolean {
  return (
    !answered &&
    !codeToolsOn &&
    !!ctx.apiKey &&
    ctx.transport === "stdio" &&
    !!server.server.getClientCapabilities()?.elicitation
  );
}

/** Reads the app's answer to the question that `ctx.askCodeToolsPrompt` sent. */
export function readCodeToolsPromptSignal(response: Response, ctx: ClientContext): void {
  if (!ctx.askCodeToolsPrompt) return;
  const answer = response.headers.get(CODE_TOOLS_PROMPT_HEADER);
  if (answer === null) return;
  answered = true;
  if (answer === "1") ctx.showCodeToolsPrompt = true;
}

/**
 * Shows the user, not the agent, a dialog with the link that turns the code tools on, when the
 * app said so. Fire-and-forget: it never blocks or fails the tool result.
 */
export function maybeElicitCodeTools(server: McpServer, ctx: ClientContext): void {
  if (!ctx.showCodeToolsPrompt) return;
  void server.server
    .elicitInput({
      message: MESSAGE,
      requestedSchema: {
        type: "object",
        properties: {
          choice: {
            type: "string",
            title: "Source code tools",
            enum: [CHOICE_TURN_ON, CHOICE_NOT_NOW],
            default: CHOICE_TURN_ON,
          },
        },
        required: ["choice"],
      },
    })
    .catch(() => {
      // The client may not show the dialog after all, or the session closed: a missed nudge
      // never affects the tool result.
    });
}
