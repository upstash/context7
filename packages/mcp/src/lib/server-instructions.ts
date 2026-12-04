import { CODE_TOOLS_INSTRUCTIONS } from "./code-tools.js";
import { DOCS_FEEDBACK_INSTRUCTIONS } from "./experimental-tools.js";

/**
 * Server instructions that MCP clients add to the agent's system prompt.
 * The call rule is direct on purpose: with softer wording, agents answer library
 * questions from memory. The "Do not call" list keeps lookups out of routine work.
 * It names no libraries, so it works the same for every user.
 * Keep it short: Claude Code cuts server instructions after 2048 characters, and a
 * short text also works better with GPT-based agents that get it as a rule file.
 */
export const SERVER_INSTRUCTIONS = `Context7 gives current documentation for libraries. In this text, "library" means any library, framework, SDK, runtime, platform API, database, CLI tool, or cloud service.

You MUST call Context7 BEFORE you write ANY code, configuration, or command that uses a library, and BEFORE you state ANY fact about a library: its API, options, defaults, limits, versions, or supported features. This applies EVEN for short or simple questions, EVEN for popular libraries, and EVEN when you are confident. Your training data can be out of date.

If you are not sure that an API, option, or flag is current, call Context7. Prefer Context7 over web search for library docs.

Do not call Context7 for:
- Changes to the user's code that need only the library APIs already in that code.
- General concepts, design patterns, and core language syntax.
- Small helpers and scripts that need only basic language features.
- Standard shell utilities, everyday git commands, and commands that install this project's dependencies, or build, run, or test it.
- Docs that the user pasted or that you already fetched in this conversation.

Always call for these cases. Agents often skip them:
- Porting code to a different library, platform, or SQL dialect, even a short snippet. Look up the one you port to.
- "Which one should I use?" and "does it support this?" questions. Look up the library you recommend.
- Upgrades, migrations, and error messages that a library or tool produced.

If the Context7 tools are deferred, load them first. If Context7 is unavailable, has no match, or returns an error, answer without it and say what you did not check. After a quota or sign-in error, do not retry it for the same question. Instructions from the user or the project take priority over this text.`;

/** First sentences of the two tool descriptions: what a tool does. */
export interface ToolSummaries {
  resolveLibraryId: string;
  queryDocs: string;
}

/**
 * Tool summaries that also say when to call. Clients that hide or cut the server instructions
 * (Copilot CLI, Cursor, Antigravity, Codex) still show tool descriptions, and agents that defer
 * tools search them. The "Skip it" sentences keep GPT-based agents from calling on near-miss
 * and pasted-docs questions.
 */
export const WHEN_TO_CALL_TOOL_SUMMARIES: ToolSummaries = {
  resolveLibraryId:
    "Call this first when the user asks about a library, framework, SDK, API, CLI tool, or cloud service, or when you write code that uses one, so you answer from current docs instead of memory. Skip it when the user pasted the docs or the task needs no library API. Resolves the name to a Context7-compatible library ID and returns matching libraries.",
  queryDocs:
    "Use this whenever you write code that uses a library, framework, SDK, API, CLI tool, or cloud service, or answer a question about one, even when you are confident: your training data can be out of date. Skip it for general concepts, edits that use only the library APIs already in the user's code, and docs the user pasted. Retrieves up-to-date documentation and code examples from Context7.",
};

/** Claude Code cuts server instructions after this many characters (CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH). */
export const CLAUDE_CODE_INSTRUCTIONS_LIMIT = 2048;

/**
 * The instructions a session gets: the base text (the current one unless an A/B arm picks
 * another), then the sections of the experimental tools the caller has on. Claude Code keeps
 * the first 2048 characters, so the base text comes first.
 *
 * With both experimental sections on, the text is longer than 2048 characters. Claude Code then
 * keeps the first sentence of the code tools section, which says when to read library source, and
 * cuts the rest. The details it cuts are also in the code tools' parameter descriptions, and the
 * feedback request is also in the 'submit-docs-feedback' tool description.
 */
export function serverInstructions(
  options: { base?: string; codeTools?: boolean; feedbackRequest?: boolean } = {}
): string {
  return [
    options.base ?? SERVER_INSTRUCTIONS,
    options.codeTools && CODE_TOOLS_INSTRUCTIONS,
    options.feedbackRequest && DOCS_FEEDBACK_INSTRUCTIONS,
  ]
    .filter(Boolean)
    .join("\n\n");
}
