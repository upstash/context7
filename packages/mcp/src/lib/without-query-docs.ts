/** Adapts a text for the agent to the tools its session lists. */
export type Wording = (text: string) => string;

/** For a session that lists query-docs: every text stays exactly as written. */
export const asWritten: Wording = (text) => text;

const REPLACEMENTS: [RegExp, string][] = [
  [/query-docs for docs, grep-code for source/g, "grep-code for source"],
  [
    /Prefer Context7 over web search for library docs\./g,
    "No docs tool here: read the source, or the official docs.",
  ],
  [
    /resolve-library-id unless given an ID, then query-docs with the requested version/g,
    "the official docs",
  ],
  [/After using docs, submit-docs-feedback/g, "After using a result, submit-docs-feedback"],
  [/with documentation from 'query-docs'/g, "with a Context7 result"],
  [/before 'Query Documentation' tool/g, "before another Context7 tool"],
  // Advice such as "answer from query-docs". Not a path, a file name or a double-quoted pattern
  // that a result repeats.
  [
    /(?<=\b(?:use|from|with|or|and) )(?:'query-docs'|query-docs(?!["/\w-]|\.\w))/gi,
    "the official docs",
  ],
];

/**
 * For a session that turned query-docs off: the server instructions, tool descriptions and
 * results, also the ones the Context7 API writes, without their advice to call it. The texts are
 * written once, for sessions with query-docs, and this is the only place that changes them.
 */
export const withoutQueryDocs: Wording = (text) =>
  REPLACEMENTS.reduce((result, [from, to]) => result.replace(from, to), text);
