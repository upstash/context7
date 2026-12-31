/** Adapts a text for the agent to the tools its session lists. */
export type Wording = (text: string) => string;

/** For a session that lists query-docs: every text stays exactly as written. */
export const asWritten: Wording = (text) => text;

const REPLACEMENTS: [RegExp, string][] = [
  [/query-docs for docs, grep-code for source/g, "grep-code for source"],
  [
    /Prefer Context7 over web search for library docs\.|Context7 also has docs for apps,[^\n]*/g,
    "No docs tool here: read the source, or the official docs.",
  ],
  [/before query-docs and before any web tool/g, "before another Context7 tool"],
  [
    /resolve-library-id unless given an ID, then query-docs with the requested version/g,
    "the official docs",
  ],
  [/After using docs, submit-docs-feedback/g, "After using a result, submit-docs-feedback"],
  [/with documentation from 'query-docs'/g, "with a Context7 result"],
  [/before 'Query Documentation' tool/g, "before another Context7 tool"],
  // Advice such as "answer from query-docs", with the words that follow it in our texts. Other
  // words can be a path with spaces that a result lists, such as "How to use query-docs locally.md".
  [
    /(?<=\b(?:use|from|with|or|and) )(?:'query-docs'|query-docs)(?=[.,;)]?(?:\s*$|\n)|[.,;)] | (?:for|instead|in the meantime|meanwhile|now|only|until|while)\b)/gi,
    "the official docs",
  ],
];

/** A double-quoted pattern or path that a result repeats, which stays as it is. */
const QUOTED = /("(?:\\.|[^"\\\n])*")/;

/**
 * For a session that turned query-docs off: the server instructions, tool descriptions and
 * results, also the ones the Context7 API writes, without their advice to call it. The texts are
 * written once, for sessions with query-docs, and this is the only place that changes them.
 */
export const withoutQueryDocs: Wording = (text) =>
  text
    .split(QUOTED)
    .map((part) =>
      part.startsWith('"')
        ? part
        : REPLACEMENTS.reduce((result, [from, to]) => result.replace(from, to), part)
    )
    .join("");
