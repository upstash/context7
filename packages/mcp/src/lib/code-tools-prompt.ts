import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  inputRequired,
  type McpServer,
} from "@modelcontextprotocol/server";
import { createHash } from "node:crypto";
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

/** The key of the dialog in an `input_required` result and in the retried call's answers. */
const CODE_TOOLS_INPUT = "codeTools";

const URL_MESSAGE =
  "Context7 can also search and read the source code of the libraries your agent looks up, with experimental tools. They are off for your account. Open this page to turn them on, then disable and re-enable the Context7 MCP server in your editor, so it loads the new tools.";

/**
 * How the server shows the dialog:
 * - `push`: a 2025-era stdio client that declared elicitation gets a fire-and-forget dialog next
 *   to the tool result.
 * - `inline`: a 2026-07-28 client that declares URL elicitation in its request gets the dialog as
 *   an `input_required` result, on any transport, hosted HTTP included. The client shows it and
 *   calls the tool again with the answer, and that call returns the results. A 2025-era HTTP
 *   request cannot get either: it runs on a fresh server that never saw an initialize.
 */
export type CodeToolsPromptMode = "push" | "inline";

/** The parts of the tool call's request that decide the mode. */
export interface PromptRequest {
  envelope?: unknown;
  inputResponses?: Record<string, unknown>;
}

/**
 * The credentials the app already answered for. The app owns how often a user sees the dialog
 * (once every 30 days), so this only keeps its check off the hot path: a stdio process serves one
 * user and stops asking for good, and a hosted pod asks again for a credential after a day.
 */
const answered = new Map<string, number>();
const HOSTED_ANSWER_MS = 24 * 60 * 60 * 1000;
const MAX_ANSWERED = 100_000;

const credentialKey = (apiKey: string) => createHash("sha256").update(apiKey).digest("hex");

function wasAnswered(apiKey: string): boolean {
  const key = credentialKey(apiKey);
  const until = answered.get(key);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  answered.delete(key);
  return false;
}

function rememberAnswer(ctx: ClientContext): void {
  if (!ctx.apiKey) return;
  if (answered.size >= MAX_ANSWERED) answered.clear();
  const until = ctx.transport === "stdio" ? Infinity : Date.now() + HOSTED_ANSWER_MS;
  answered.set(credentialKey(ctx.apiKey), until);
}

/** Clears the answers, for tests. */
export function resetCodeToolsPrompt(): void {
  answered.clear();
}

function envelopeMeta(envelope: unknown): Record<string, unknown> | undefined {
  return envelope && typeof envelope === "object"
    ? (envelope as Record<string, unknown>)
    : undefined;
}

function declaresUrlElicitation(meta: Record<string, unknown>): boolean {
  const capabilities = meta[CLIENT_CAPABILITIES_META_KEY] as
    { elicitation?: { url?: unknown } } | undefined;
  return !!capabilities?.elicitation?.url;
}

/**
 * Whether this search asks the app for the dialog, and how the server would show it: only for a
 * signed-in caller with the code tools off whose client can show it. A retried call that already
 * carries the answer never asks again.
 */
export function codeToolsPromptMode(
  server: McpServer,
  request: PromptRequest,
  ctx: ClientContext,
  codeToolsOn: boolean
): CodeToolsPromptMode | undefined {
  if (codeToolsOn || !ctx.apiKey || wasAnswered(ctx.apiKey)) return undefined;
  const meta = envelopeMeta(request.envelope);
  if (meta && PROTOCOL_VERSION_META_KEY in meta) {
    if (request.inputResponses && CODE_TOOLS_INPUT in request.inputResponses) return undefined;
    return declaresUrlElicitation(meta) ? "inline" : undefined;
  }
  return ctx.transport === "stdio" && server.server.getClientCapabilities()?.elicitation
    ? "push"
    : undefined;
}

/** Reads the app's answer to the question that `ctx.askCodeToolsPrompt` sent. */
export function readCodeToolsPromptSignal(response: Response, ctx: ClientContext): void {
  if (!ctx.askCodeToolsPrompt) return;
  const answer = response.headers.get(CODE_TOOLS_PROMPT_HEADER);
  if (answer === null) return;
  rememberAnswer(ctx);
  if (answer === "1") ctx.showCodeToolsPrompt = true;
}

/**
 * The `input_required` result that shows the user, not the agent, a dialog with the link that
 * turns the code tools on, for the `inline` mode.
 */
export function codeToolsInputRequired() {
  return inputRequired({
    inputRequests: {
      [CODE_TOOLS_INPUT]: inputRequired.elicitUrl({
        url: CODE_TOOLS_ENABLE_URL,
        message: URL_MESSAGE,
      }),
    },
  });
}

/**
 * Shows the user, not the agent, a dialog with the link that turns the code tools on, when the
 * app said so, for the `push` mode. Fire-and-forget: it never blocks or fails the tool result.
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
