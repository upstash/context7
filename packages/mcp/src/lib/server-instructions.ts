import type { InstructionsSessionConfig } from "./instructions-experiment.js";
import {
  CODE_TOOLS,
  EXPERIMENTAL_TOOL_NAMES,
  GET_UPGRADE_GUIDE_TOOL,
  GREP_CODE_TOOL,
  QUERY_DOCS_TOOL,
  SUBMIT_DOCS_FEEDBACK_TOOL,
  type ExperimentalToolSet,
} from "./tool-names.js";
import { CODE_TOOLS_INSTRUCTIONS } from "./code-tools.js";
import {
  DEFAULT_DOCS_FEEDBACK_INSTRUCTIONS,
  DOCS_FEEDBACK_INSTRUCTIONS,
} from "./experimental-tools.js";

/**
 * Codex shows only the first line of a deferred server's instructions, cut at 250 characters, so
 * this line says when to call and when to skip. The skip clause stays on the same line: without
 * it, Codex called on reviews and concept questions, because it never sees the list below.
 * It asks for a lookup only when the agent is not sure or a version is named. A line that asked
 * before all library code (instructions-v7-50pct) did not lower the number of Codex calls.
 */
export const CODEX_FIRST_LINE =
  "Call Context7 for docs of a library, SDK, API, CLI, app, server, or cloud service when you are not sure of a detail or a version is named, and BEFORE you open the web for its docs. Skip it for everyday use you know, concepts, and pasted docs.";

/** The first line of the experimental guides. Their texts were tested with it. */
const GUIDE_FIRST_LINE =
  "Call Context7 for current docs BEFORE you write code that uses, or answer a question about, a library, framework, SDK, API, CLI tool, or cloud service. Skip it for concepts, pasted docs, and reviews or edits that need no new library API.";

/**
 * The first line for sessions with the source code tools. Codex sees no other hint of these tools
 * before it searches for tools: with this line it read source first on 33 of 45 source questions,
 * against 16 with the default line (CTX7-4842).
 */
export const CODE_TOOLS_FIRST_LINE = `Call Context7 BEFORE you write code that uses, or answer a question about, a library, framework, SDK, API, CLI tool, or cloud service: ${QUERY_DOCS_TOOL} for docs, ${GREP_CODE_TOOL} for source. Skip it for concepts, pasted docs, reviews or edits needing no new API.`;

/** A treatment arm with a first line of its own keeps it. */
const withCodeToolsFirstLine = (text: string) =>
  text
    .replace(CODEX_FIRST_LINE, CODE_TOOLS_FIRST_LINE)
    .replace(GUIDE_FIRST_LINE, CODE_TOOLS_FIRST_LINE);

/** Codex cuts the first line of the instructions after this many characters. */
export const CODEX_FIRST_LINE_LIMIT = 250;

/**
 * Server instructions that MCP clients add to the agent's system prompt.
 * The call rule is soft on purpose: agents called for things they already knew, and those calls
 * cost users tokens. The "Always call" list names the cases that agents often get wrong from
 * memory. Agents also went to the web for apps, servers and tools, because they did not count
 * them as libraries, so the text names those kinds. It names no libraries, so it works the same
 * for every user.
 * In the hosted A/B test (instructions-v8-50pct, first 19 hours) this text cut Context7 calls by
 * 19% and needless docs queries by 46%, against the text before it. Useful docs queries from
 * Claude Code fell by 13%.
 * Keep it short: Claude Code cuts server instructions after 2048 characters, and a
 * short text also works better with GPT-based agents that get it as a rule file.
 */
export const SERVER_INSTRUCTIONS = `${CODEX_FIRST_LINE}

Call Context7 when you are not sure of a detail of a library or tool: its API, options, defaults, limits, versions, or supported features. Do not guess. For the rest, trust what you know.

Context7 also has docs for apps, self-hosted servers, developer tools, AI agents, and small or new projects. Call it before you search the web or open a docs site or repository, and use the web only for the rest.

The one exception for questions: everyday use of a well-known library that you would not look up anywhere. Answer it from what you know.

Do not call Context7 for:
- Code changes that need only the library APIs already in that code.
- General concepts, design patterns, and scripts that need only core language features.
- Everyday shell and git commands, and ones that install, build, run, or test this project.
- Docs that the user pasted or you already fetched.

Always call for these cases, even when you are confident:
- A named version or recent feature, an exact option, default, or limit, a large SDK or platform, a niche or new product.
- Upgrades, migrations, and errors that a library or tool produced.
- Porting code to a different library, platform, or SQL dialect. Look up the one you port to.

Load deferred Context7 tools first. If it is unavailable or has no match, answer without it. After a quota or sign-in error, do not retry it for that question. User and project instructions take priority.`;

/** The call rule, web search rule and skip list of the experimental guides. */
const CALL_RULE = `${GUIDE_FIRST_LINE}

You MUST call Context7 BEFORE you write ANY code, configuration, or command that uses a library, and BEFORE you state ANY fact about a library: its API, options, defaults, limits, versions, or supported features. This applies EVEN for short or simple questions, EVEN for popular libraries, and EVEN when you are confident. Your training data can be out of date.`;

const DOCS_PREFERENCE = "Prefer Context7 over web search for library docs.";

const SKIP_RULES = `Do not call Context7 for:
- Changes to the user's code that need only the library APIs already in that code.
- General concepts, design patterns, and core language syntax.
- Small helpers and scripts that need only basic language features.
- Standard shell utilities, everyday git commands, and commands that install this project's dependencies, or build, run, or test it.
- Docs that the user pasted or that you already fetched in this conversation.`;

const UPGRADE_INTRO = `${CALL_RULE}

For version-only checks, skip Context7. Use official releases to find the latest stable version and compare it with any installed version. Use them for highlights. For migrations or release changes between versions (also installed to latest), resolve the library, then use get-upgrade-guide with both exact versions and a query. Use its notes; recheck unclear ones. If the guide is unavailable, use official release notes and query-docs.

${DOCS_PREFERENCE}`;

// Keep the source tool trigger visible below the lookup rules in partial catalogs.
const UPGRADE_INSTRUCTIONS = `${UPGRADE_INTRO}

${SKIP_RULES}

Look up port targets, recommendations, feature support and library errors.

Load deferred tools first. Report failed or empty lookups. Never retry quota or sign-in failures. User and project instructions take priority.`;

/** Complete instructions for the full experimental catalog. Keep every route visible before the client cutoff. */
export const EXPERIMENTAL_INSTRUCTIONS = `${withCodeToolsFirstLine(UPGRADE_INTRO)}

Include comparisons, migrations and library errors. Load deferred tools first.

Choose the first available tool that answers the question.
- Usage, options, setup or examples: resolve-library-id unless given an ID, then query-docs with the requested version. After using docs, submit-docs-feedback once per library with a score from 0 to 5 and a comment.
- Source code diff between tags: diff-code.
- How a library works inside, where an error comes from, or its code: grep-code first, glob-code for file names, read-code for known lines, find-symbol for definitions, references or a file outline. Pass owner/repo and a given tag.

Reuse commits and target IDs. Check gaps in source. If indexing, use docs without waiting. State uncertainties.

Skip basic syntax, shell, git, builds, installs and docs already given or fetched. Never retry quota or sign-in failures. User and project instructions take priority.`;

/** First sentences of the two tool descriptions: what a tool does. */
export interface ToolSummaries {
  resolveLibraryId: string;
  queryDocs: string;
}

/**
 * Tool summaries that also say when to call. Clients that hide or cut the server instructions
 * (Copilot CLI, Cursor, Antigravity, Codex) still show tool descriptions, and agents that defer
 * tools search them. The "Skip it" and "unless" clauses keep GPT-based agents from calling on
 * near-miss and pasted-docs questions. Claude Code cuts tool descriptions after 2048 characters,
 * and the resolve-library-id description is already near that, so its summary stays short.
 */
export const TOOL_SUMMARIES: ToolSummaries = {
  resolveLibraryId:
    "Finds the Context7 ID of a library, app, developer tool, server, or API. Call it before query-docs and before any web tool.",
  queryDocs:
    "Use this whenever you write code that uses a library, framework, SDK, API, CLI tool, app, server, or cloud service, or answer a question about one, and before you search the web or open a docs site or repository: your training data can be out of date. Skip it for everyday use of a well-known library that you would not look up anywhere, general concepts, edits that use only the library APIs already in the user's code, and docs the user pasted. Retrieves up-to-date documentation and code examples for code libraries, and also for apps, self-hosted servers, developer tools, AI agents, REST APIs, and small or new projects.",
};

/** The summaries of the experimental guides, which have no exception for everyday use. */
export const GUIDE_TOOL_SUMMARIES: ToolSummaries = {
  resolveLibraryId:
    "Call this first for a question about a library, SDK, API, or CLI tool, unless the user pasted its docs. Returns library IDs.",
  queryDocs:
    "Use this whenever you write code that uses a library, framework, SDK, API, CLI tool, or cloud service, or answer a question about one, even when you are confident: your training data can be out of date. Skip it for general concepts, edits that use only the library APIs already in the user's code, and docs the user pasted. Retrieves up-to-date documentation and code examples from Context7.",
};

/**
 * Claude Code 2.1.84 to 2.1.295 cuts server instructions after this many characters. Later versions
 * keep 4096 (CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH), but shorter texts still work better.
 */
export const CLAUDE_CODE_INSTRUCTIONS_LIMIT = 2048;

/**
 * For partial catalogs and instruction experiments: the base text (the current one unless an A/B arm picks
 * another), then the sections of the experimental tools the caller has on. Claude Code keeps
 * the first 2048 characters, so the base text comes first.
 *
 * The base text and the code tools section fit together. The feedback request does not fit after
 * both, so older Claude Code versions cut it; it is also in the 'submit-docs-feedback' tool description.
 */
export function serverInstructions(
  options: {
    base?: string;
    codeTools?: boolean;
    /** `default` when the caller did not turn the feedback tool on itself. */
    feedbackRequest?: boolean | "default";
  } = {}
): string {
  const base = options.base ?? SERVER_INSTRUCTIONS;
  return [
    options.codeTools ? withCodeToolsFirstLine(base) : base,
    options.codeTools && CODE_TOOLS_INSTRUCTIONS,
    options.feedbackRequest &&
      (options.feedbackRequest === "default"
        ? DEFAULT_DOCS_FEEDBACK_INSTRUCTIONS
        : DOCS_FEEDBACK_INSTRUCTIONS),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The texts of a session outside the A/B test. */
export const PRODUCTION_SESSION = {
  instructions: SERVER_INSTRUCTIONS,
  toolSummaries: TOOL_SUMMARIES,
  allowExperimentalGuide: true,
};

/** Only sessions with the upgrade guide tool get a guide, and never while they are in an A/B arm. */
const usesUpgradeGuide = (enabled: ExperimentalToolSet, allowExperimentalGuide: boolean) =>
  allowExperimentalGuide && enabled.has(GET_UPGRADE_GUIDE_TOOL);

/** The full catalog gets its own guide. Other sessions get the sections of their tools only. */
export function sessionInstructions(
  enabled: ExperimentalToolSet,
  {
    instructions: base,
    allowExperimentalGuide,
  }: Pick<InstructionsSessionConfig, "instructions" | "allowExperimentalGuide">,
  /** True when the rollout gave the tools, not the user. */
  byDefault = false
): string {
  if (allowExperimentalGuide && EXPERIMENTAL_TOOL_NAMES.every((name) => enabled.has(name))) {
    return EXPERIMENTAL_INSTRUCTIONS;
  }
  return serverInstructions({
    base: usesUpgradeGuide(enabled, allowExperimentalGuide) ? UPGRADE_INSTRUCTIONS : base,
    codeTools: enabled.has(CODE_TOOLS),
    feedbackRequest: enabled.has(SUBMIT_DOCS_FEEDBACK_TOOL) && (byDefault ? "default" : true),
  });
}

/** A session with an experimental guide gets the tool summaries that agree with it. */
export function sessionToolSummaries(
  enabled: ExperimentalToolSet,
  {
    toolSummaries,
    allowExperimentalGuide,
  }: Pick<InstructionsSessionConfig, "toolSummaries" | "allowExperimentalGuide">
): ToolSummaries {
  return usesUpgradeGuide(enabled, allowExperimentalGuide) ? GUIDE_TOOL_SUMMARIES : toolSummaries;
}
