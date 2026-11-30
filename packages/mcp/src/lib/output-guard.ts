export const DEFAULT_MAX_RESULT_CHARS = 80_000;

export type GuardedTool = "query-docs" | "resolve-library-id" | "code-tools" | "get-upgrade-guide";

const SEPARATORS: Partial<Record<GuardedTool, string>> = {
  "query-docs": "\n\n--------------------------------\n\n",
  "resolve-library-id": "\n----------\n",
};

const NARROWING_HINTS: Record<GuardedTool, string> = {
  "query-docs":
    "Narrow the request: scope `query` to one specific concept, or pass `language` and `version`.",
  "resolve-library-id": "Narrow the request: use a more specific `libraryName` and `query`.",
  "code-tools":
    'Narrow the request: pass `path` or `glob`, lower `head_limit`, or use `output_mode: "files_with_matches"`.',
  "get-upgrade-guide":
    "Narrow the request: read one `page` at a time or fetch targeted topics with `query-docs`.",
};

// Space reserved for repairing an interrupted `<library-source>` block and/or markdown fence.
const REPAIR_RESERVE_CHARS = 32;

/**
 * Parses `CONTEXT7_MAX_RESULT_CHARS`. `"0"` disables truncation (`null`); missing or invalid
 * values fall back to `DEFAULT_MAX_RESULT_CHARS`.
 */
export function resolveMaxResultChars(
  raw: string | undefined = process.env.CONTEXT7_MAX_RESULT_CHARS
): number | null {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return DEFAULT_MAX_RESULT_CHARS;
  const parsed = Number(trimmed);
  if (parsed === 0) return null;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_RESULT_CHARS;
}

function findUnclosedFence(text: string): string | null {
  let open: { char: string; len: number } | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (!open) {
      const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (!match) continue;
      const [, marker, info] = match;
      if (marker[0] === "`" && info.includes("`")) continue;
      open = { char: marker[0], len: marker.length };
    } else {
      const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (match && match[1][0] === open.char && match[1].length >= open.len) {
        open = null;
      }
    }
  }
  return open ? open.char.repeat(open.len) : null;
}

function hasUnclosedLibrarySource(text: string): boolean {
  const opens = text.match(/<library-source>/g)?.length ?? 0;
  const closes = text.match(/<\/library-source>/g)?.length ?? 0;
  return opens > closes;
}

function endsAtEmptyWrapper(candidate: string): boolean {
  const trimmed = candidate.trimEnd();
  if (trimmed.endsWith("<library-source>")) return true;
  const lastNewline = trimmed.lastIndexOf("\n");
  const lastLine = lastNewline === -1 ? trimmed : trimmed.slice(lastNewline + 1);
  return /^ {0,3}(?:`{3,}|~{3,})/.test(lastLine) && findUnclosedFence(trimmed) !== null;
}

function sliceToCleanBoundary(text: string, tool: GuardedTool, budget: number): string {
  const separator = SEPARATORS[tool];
  if (separator) {
    const sepIdx = text.lastIndexOf(separator, budget);
    if (sepIdx > 0) return text.slice(0, sepIdx);
  }
  const newlineIdx = text.lastIndexOf("\n", budget);
  if (newlineIdx > 0 && newlineIdx >= budget / 2) {
    const candidate = text.slice(0, newlineIdx);
    if (candidate.trim().length > 0 && !endsAtEmptyWrapper(candidate)) {
      return candidate;
    }
  }
  return text.slice(0, budget);
}

/**
 * Bounds oversized MCP tool results at a clean snippet or line boundary, repairs split fences or
 * `<library-source>` blocks, and appends a tool-specific narrowing hint. Results at or below
 * `maxChars` are returned byte-identical.
 */
export function guardToolOutput(
  text: string,
  tool: GuardedTool,
  maxChars: number | null = resolveMaxResultChars()
): string {
  if (maxChars === null || text.length <= maxChars) return text;

  const approxTokens = Math.round(maxChars / 4);
  const footer = `[Output cut at ${maxChars.toLocaleString("en-US")} characters (about ${approxTokens.toLocaleString("en-US")} tokens). ${NARROWING_HINTS[tool]}]`;
  const budget = maxChars - footer.length - 2 - REPAIR_RESERVE_CHARS;
  if (budget <= 0) return footer;

  let body = sliceToCleanBoundary(text, tool, budget).replace(/\s+$/, "");
  if (!body) return footer;

  const openFence = findUnclosedFence(body);
  if (openFence && openFence.length < REPAIR_RESERVE_CHARS - 18) {
    body += `\n${openFence}`;
  }
  if (tool === "code-tools" && hasUnclosedLibrarySource(body)) {
    body += "\n</library-source>";
  }

  return `${body}\n\n${footer}`;
}
