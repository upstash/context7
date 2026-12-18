import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  inputRequired,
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

/** The key of the dialog in an `input_required` result and in the retried call's answers. */
const CODE_TOOLS_INPUT = "codeTools";

const URL_MESSAGE =
  "Context7 can also search and read the source code of the libraries your agent looks up, with experimental tools. They are off for your account. Open this page to turn them on, then disable and re-enable the Context7 MCP server in your editor, so it loads the new tools.";

/** The parts of the tool call's request that decide whether to ask. */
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
 * Whether this search asks the app for the dialog: a signed-in caller with the code tools off,
 * whose 2026-07-28 client declares URL elicitation in its request, on any transport, hosted HTTP
 * included. The server shows the dialog as an `input_required` result; the client shows it and
 * calls the tool again with the answer, and that call returns the results and never asks again.
 * A 2025-era client gets only the note.
 */
export function shouldAskForCodeToolsDialog(
  request: PromptRequest,
  ctx: ClientContext,
  codeToolsOn: boolean
): boolean {
  if (codeToolsOn || !ctx.apiKey || wasAnswered(ctx.apiKey)) return false;
  const meta = envelopeMeta(request.envelope);
  if (!meta || !(PROTOCOL_VERSION_META_KEY in meta)) return false;
  if (request.inputResponses && CODE_TOOLS_INPUT in request.inputResponses) return false;
  return declaresUrlElicitation(meta);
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
 * turns the code tools on.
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
