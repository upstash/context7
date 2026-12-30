export const QUERY_DOCS_TOOL = "query-docs" as const;
export const RESOLVE_LIBRARY_ID_TOOL = "resolve-library-id" as const;
export const SUBMIT_DOCS_FEEDBACK_TOOL = "submit-docs-feedback" as const;
export const GREP_CODE_TOOL = "grep-code" as const;
export const GLOB_CODE_TOOL = "glob-code" as const;
export const READ_CODE_TOOL = "read-code" as const;
export const FIND_SYMBOL_TOOL = "find-symbol" as const;
export const GET_UPGRADE_GUIDE_TOOL = "get-upgrade-guide" as const;
export const DIFF_CODE_TOOL = "diff-code" as const;

/** The source code tools, listed together under the experimental tool `code-tools`. */
export const CODE_TOOL_NAMES = [
  GREP_CODE_TOOL,
  GLOB_CODE_TOOL,
  READ_CODE_TOOL,
  FIND_SYMBOL_TOOL,
] as const;
export type CodeTool = (typeof CODE_TOOL_NAMES)[number];

/** The experimental tool that lists the source code tools. */
export const CODE_TOOLS = "code-tools" as const;
/**
 * Old experimental names that turn on the code tools: `query-code`, the name while one tool did
 * all of it, and `code-navigation`, a removed group that included the code tools. A stored
 * dashboard choice or an older app may still send them.
 */
const LEGACY_CODE_TOOLS = ["query-code", "code-navigation"];

/**
 * Experimental tools (see experimental-tools.ts). Each is listed only when it is turned on: all
 * of them with `--experimental`, `CONTEXT7_EXPERIMENTAL=1` or `?experimental=1`, or the ones the
 * signed-in user turned on at context7.com/dashboard?tab=settings. "All experimental tools"
 * there turns on every name in this list, also one the app does not list yet. Keep in step with
 * the app's `EXPERIMENTAL_TOOLS` (context7app `lib/mcp/experimentalTools.ts`).
 */
export const EXPERIMENTAL_TOOL_NAMES = [
  CODE_TOOLS,
  DIFF_CODE_TOOL,
  GET_UPGRADE_GUIDE_TOOL,
  SUBMIT_DOCS_FEEDBACK_TOOL,
] as const;

export type ExperimentalTool = (typeof EXPERIMENTAL_TOOL_NAMES)[number];

/** The tools a user can turn off. resolve-library-id always stays: the others need its IDs. */
export const OPTIONAL_TOOL_NAMES = [QUERY_DOCS_TOOL, ...EXPERIMENTAL_TOOL_NAMES] as const;
export type OptionalTool = (typeof OPTIONAL_TOOL_NAMES)[number];

/** The tools a user turned on, and the ones they turned off. Neither means the defaults apply. */
export interface ToolChoice {
  on: readonly ExperimentalTool[];
  off: readonly OptionalTool[];
}
export const NO_TOOL_CHOICE: ToolChoice = { on: [], off: [] };

/** The experimental tools of a session: the dashboard choice or the flag. */
export type ExperimentalToolSet = ReadonlySet<ExperimentalTool>;

/**
 * Known experimental tool names in catalog order, without duplicates. diff-code turns on the code
 * tools too: its results point to read-code, and resolve-library-id marks the libraries it can
 * compare with "Source code" only with the code tools on.
 */
export function experimentalToolsFrom(values: unknown): ExperimentalTool[] {
  if (!Array.isArray(values)) return [];
  return EXPERIMENTAL_TOOL_NAMES.filter(
    (name) =>
      values.includes(name) ||
      (name === CODE_TOOLS &&
        (LEGACY_CODE_TOOLS.some((legacy) => values.includes(legacy)) ||
          values.includes(DIFF_CODE_TOOL)))
  );
}

/** The tools the server can list. `code-tools` is not one: it lists CODE_TOOL_NAMES. */
export const MCP_TOOL_NAMES = [
  QUERY_DOCS_TOOL,
  RESOLVE_LIBRARY_ID_TOOL,
  GET_UPGRADE_GUIDE_TOOL,
  SUBMIT_DOCS_FEEDBACK_TOOL,
  ...CODE_TOOL_NAMES,
  DIFF_CODE_TOOL,
] as const;

export type McpTool = (typeof MCP_TOOL_NAMES)[number];
/**
 * A tool call's telemetry outcome. Only `error` marks the MCP operation as failed and is shown to
 * the agent as `isError`; `invalid` (a request the API refused, such as a page past the last) and
 * `unavailable` (a guide that could not be prepared and is not tried again before a wait) are
 * answers the agent acts on. A guide still being prepared is `success`.
 */
export type ToolCallOutcome =
  "sign_in_prompt" | "error" | "invalid" | "not_found" | "success" | "unavailable";

/**
 * The tools a stored dashboard choice `{ all, tools }` turns on. `all` is every experimental tool
 * this server has, also ones the app does not know yet; anything malformed turns on none.
 */
export function experimentalToolsFromChoice(choice: unknown): ExperimentalTool[] {
  if (!choice || typeof choice !== "object") return [];
  const { all, tools } = choice as { all?: unknown; tools?: unknown };
  return all === true ? [...EXPERIMENTAL_TOOL_NAMES] : experimentalToolsFrom(tools);
}

/** A stored dashboard choice `{ all, tools, off }`. An app without `off` sends none. */
export function toolChoiceFrom(choice: unknown): ToolChoice {
  const off = choice && typeof choice === "object" && "off" in choice ? choice.off : undefined;
  return { on: experimentalToolsFromChoice(choice), off: parseToolNames(off).known };
}

/** Tool names to turn off, from a list or a comma-separated text (`disable=query-docs`). */
export function parseToolNames(value: unknown): { known: OptionalTool[]; unknown: string[] } {
  const names = [value]
    .flat()
    .flatMap((entry) => (typeof entry === "string" ? entry.split(",") : []))
    .map((name) => name.trim())
    .filter(Boolean);
  const isKnown = (name: string) => (OPTIONAL_TOOL_NAMES as readonly string[]).includes(name);
  return {
    known: OPTIONAL_TOOL_NAMES.filter((name) => names.includes(name)),
    unknown: names.filter((name) => !isKnown(name)),
  };
}

/**
 * The tools of a session. Off wins over on, wherever each comes from, and diff-code goes with the
 * code tools. query-docs stays off only while the session has the code tools: without them the
 * server would find libraries and have nothing to read them with.
 */
export function sessionTools({ on, off }: ToolChoice): {
  experimental: ExperimentalToolSet;
  queryDocs: boolean;
} {
  const noCode = off.includes(CODE_TOOLS);
  const experimental = new Set(
    on.filter((name) => !off.includes(name) && !(noCode && name === DIFF_CODE_TOOL))
  );
  return {
    experimental,
    queryDocs: !off.includes(QUERY_DOCS_TOOL) || !experimental.has(CODE_TOOLS),
  };
}
