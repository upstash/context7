import { CLIENT_INFO_META_KEY } from "@modelcontextprotocol/server";
import { MAX_CLIENT_FIELD_LENGTH } from "./constants.js";
import { SearchResponse, SearchResult } from "./types.js";

/**
 * Maps numeric source reputation score to an interpretable label for LLM consumption.
 *
 * @returns One of: "High", "Medium", "Low", or "Unknown"
 */
function getSourceReputationLabel(
  sourceReputation?: number
): "High" | "Medium" | "Low" | "Unknown" {
  if (sourceReputation === undefined || sourceReputation < 0) return "Unknown";
  if (sourceReputation >= 7) return "High";
  if (sourceReputation >= 4) return "Medium";
  return "Low";
}

/**
 * Libraries built from a Git repository have source that the code tools can search.
 * This is a client-side guess from the ID and the branch: the server decides
 * with sourceRepo() in its /api/v2/code route and answers 422 "no_source".
 * Keep the rule the same as hasSourceCode in packages/cli/src/utils/api.ts.
 */
export function hasSourceCode(result: Pick<SearchResult, "id" | "branch">): boolean {
  return !/^\/(websites|llmstxt)\//.test(result.id) && !result.branch?.startsWith("_");
}

/**
 * Library titles, descriptions and sources come from whoever added the library, so they are
 * untrusted. Each one goes on a single "- Label: value" line: line breaks and control characters
 * become spaces, so the text cannot add result fields, separators, headings or other lines that
 * the agent would read as part of the tool's own output.
 */
export function singleLine(value: string | null | undefined): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
}

/** Options for formatSearchResult and formatSearchResults. */
export interface FormatOptions {
  /** Mark the results whose source code the code tools can search. */
  sourceCode?: boolean;
}

/**
 * Formats a search result into a human-readable string representation.
 * Only shows code snippet count and GitHub stars when available (not equal to -1).
 *
 * @param result The SearchResult object to format
 * @returns A formatted string with library information
 */
export function formatSearchResult(result: SearchResult, options: FormatOptions = {}): string {
  // Always include these basic details
  const formattedResult = [
    `- Title: ${singleLine(result.title)}`,
    `- Context7-compatible library ID: ${result.id}`,
    `- Description: ${singleLine(result.description)}`,
  ];

  // Only add code snippets count if it's a valid value
  if (result.totalSnippets !== -1 && result.totalSnippets !== undefined) {
    formattedResult.push(`- Code Snippets: ${result.totalSnippets}`);
  }

  // Always add categorized source reputation
  const reputationLabel = getSourceReputationLabel(result.trustScore);
  formattedResult.push(`- Source Reputation: ${reputationLabel}`);

  // Only add benchmark score if it's a valid value
  if (result.benchmarkScore !== undefined && result.benchmarkScore > 0) {
    formattedResult.push(`- Benchmark Score: ${result.benchmarkScore}`);
  }

  if (result.source) {
    formattedResult.push(`- Source: ${singleLine(result.source)}`);
  }

  if (options.sourceCode && hasSourceCode(result)) {
    formattedResult.push(`- Source code: searchable with grep-code, glob-code and read-code`);
  }

  // Join all parts with newlines
  return formattedResult.join("\n");
}

/**
 * Formats a search response into a human-readable string representation.
 * Each result is formatted using formatSearchResult.
 *
 * @param searchResponse The SearchResponse object to format
 * @returns A formatted string with search results
 */
export function formatSearchResults(
  searchResponse: SearchResponse,
  options: FormatOptions = {}
): string {
  const parts: string[] = [];

  if (searchResponse.searchFilterApplied) {
    parts.push(
      "**Note:** Your results only include libraries matching your teamspace's library filters. To adjust quality thresholds or blocked libraries, update your filters at https://context7.com/dashboard?tab=policies"
    );
  }

  if (!searchResponse.results || searchResponse.results.length === 0) {
    parts.push("No documentation libraries found matching your query.");
  } else {
    const formattedResults = searchResponse.results.map((result) =>
      formatSearchResult(result, options)
    );
    parts.push(formattedResults.join("\n----------\n"));
  }

  return parts.join("\n\n");
}

/**
 * Reads the client name/version that modern (2026-07-28) clients attach to
 * every request's `_meta` envelope. Legacy (2025) clients declare it once in
 * the initialize handshake instead.
 *
 * The envelope is untyped (`RequestMetaEnvelope = {}`) as of SDK 2.0.0, so
 * the shape probed here is not compile-checked against the SDK —
 * utils.test.ts locks it so an SDK bump that changes it fails loudly.
 */
export function envelopeClientInfo(
  envelope: unknown
): { ide?: string; version?: string } | undefined {
  const info = (envelope as Record<string, { name?: string; version?: string }> | undefined)?.[
    CLIENT_INFO_META_KEY
  ];
  return info ? { ide: info.name, version: info.version } : undefined;
}

/** The client a message names: legacy `initialize` in `clientInfo`, modern requests in the envelope. */
export function messageClientName(params: Record<string, unknown> | undefined): string | undefined {
  const name = (params?.clientInfo as { name?: unknown } | undefined)?.name;
  return typeof name === "string" ? name : envelopeClientInfo(params?._meta)?.ide;
}

/**
 * `_meta` keys under which clients name the conversation a tool call belongs to: Claude,
 * ChatGPT, Cursor (OpenTelemetry's name), VS Code and Codex. Key list from PostHog's MIT
 * `@posthog/mcp` (client-conversation.ts). Claude Code and opencode send none.
 */
const CONVERSATION_ID_META_KEYS = [
  "com.anthropic/session",
  "openai/session",
  "gen_ai.conversation.id",
  "vscode.conversationId",
  "sessionId",
] as const;

/**
 * The client's conversation ID from a tool call's `_meta`, for grouping the calls of one agent
 * session in analytics; the hosted server is stateless and has no session of its own. Only a
 * header-safe value (printable ASCII, at most 128 characters) is returned.
 */
export function clientConversationId(meta: unknown): string | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  for (const key of CONVERSATION_ID_META_KEYS) {
    const value = (meta as Record<string, unknown>)[key];
    if (typeof value === "string" && /^[\x21-\x7e]{1,128}$/.test(value)) return value;
  }
  return undefined;
}

/**
 * A client's name or version as a header value. `fetch` throws on a control character or one
 * outside Latin-1, and then no API call of that client is sent, so each of them becomes "?".
 * packages/admin-mcp/src/server.ts has a copy of this function; change both together.
 */
export function clientHeaderValue(value: string): string {
  return value.replace(/[^\x20-\x7e\xa0-\xff]/gu, "?").slice(0, MAX_CLIENT_FIELD_LENGTH);
}

/**
 * Extract client info from User-Agent header.
 * Parses formats like "Cursor/2.2.44 (darwin arm64)" or "claude-code/2.0.71". The product
 * name may contain spaces: VS Code sends its long name ("Visual Studio Code/1.107.0").
 */

export function extractClientInfoFromUserAgent(
  userAgent: string | undefined
): { ide?: string; version?: string } | undefined {
  if (!userAgent) return undefined;
  // OpenCode 2 puts its release channel first: "opencode/latest/2.6.7/cli".
  const opencode = userAgent.match(/^opencode\/[^\/\s]+\/([^\/\s]+)\//i);
  if (opencode) return { ide: "opencode", version: opencode[1] };
  // The name stops at "(", so a comment such as "Claude-User (claude-code/2.0.14; ...)" is not read
  // as a name. admin-mcp/src/server.ts has a copy of this pattern; change both together.
  const match = userAgent.match(/^([^/\s(][^/\r\n(]*?)\s*\/([^\s(;]+)/);
  if (match) {
    return { ide: match[1], version: match[2] };
  }
  return undefined;
}

/**
 * A client-name label for metrics and logs: the leading product name, lowercased, spaces as
 * hyphens ("claude-code/2.1" gives "claude-code", "Visual Studio Code/1.107.0" gives
 * "visual-studio-code").
 */
export function clientNameLabel(name: string | undefined): string {
  const product = /^[\w. -]{1,40}/
    .exec(name ?? "")?.[0]
    .trim()
    .toLowerCase();
  return product ? product.replace(/[\s-]*\s[\s-]*/g, "-") : "unknown";
}

/** A request's client as "name/version" for a log line, from the same safe characters. */
export function userAgentLabel(client: { ide?: string; version?: string } | undefined): string {
  const version = /^[\w.+-]{1,30}/.exec(client?.version ?? "")?.[0] ?? "unknown";
  return `${clientNameLabel(client?.ide)}/${version}`;
}
