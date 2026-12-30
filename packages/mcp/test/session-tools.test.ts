import { describe, expect, test } from "vitest";
import { CODE_TOOLS_INSTRUCTIONS } from "../src/lib/code-tools.js";
import {
  CLAUDE_CODE_INSTRUCTIONS_LIMIT,
  EXPERIMENTAL_INSTRUCTIONS,
  serverInstructions,
} from "../src/lib/server-instructions.js";
import {
  EXPERIMENTAL_TOOL_NAMES,
  parseToolNames,
  sessionTools,
  toolChoiceFrom,
  type ExperimentalTool,
  type OptionalTool,
} from "../src/lib/tool-names.js";
import { withoutQueryDocs, withoutQueryDocsOr } from "../src/lib/without-query-docs.js";

const ALL = [...EXPERIMENTAL_TOOL_NAMES];
const OTHERS = ["get-upgrade-guide", "submit-docs-feedback"];

describe("sessionTools", () => {
  test.each<[ExperimentalTool[], OptionalTool[], string[], boolean]>([
    [[], [], [], true],
    [ALL, [], ALL, true],
    [ALL, ["query-docs"], ALL, false],
    // Off wins over on, and diff-code needs the code tools.
    [ALL, ["code-tools"], OTHERS, true],
    [ALL, ["diff-code"], ["code-tools", ...OTHERS], true],
    // query-docs stays when the session has no code tools.
    [[], ["query-docs"], [], true],
    [["get-upgrade-guide"], ["query-docs"], ["get-upgrade-guide"], true],
    [ALL, ["query-docs", "code-tools"], OTHERS, true],
  ])("on %j, off %j", (on, off, experimental, queryDocs) => {
    const tools = sessionTools({ on, off });
    expect([...tools.experimental]).toEqual(experimental);
    expect(tools.queryDocs).toBe(queryDocs);
  });
});

test("reads names to turn off from a list or a comma-separated text", () => {
  expect(parseToolNames(["query-docs, nope", undefined, "code-tools"])).toEqual({
    known: ["query-docs", "code-tools"],
    unknown: ["nope"],
  });
  expect(parseToolNames({ a: "query-docs" }).known).toEqual([]);
  expect(parseToolNames("resolve-library-id").known).toEqual([]);
  expect(toolChoiceFrom({ all: false, tools: ["code-tools"] }).off).toEqual([]);
  expect(toolChoiceFrom(null)).toEqual({ on: [], off: [] });
});

describe("withoutQueryDocs", () => {
  test("keeps the instructions within Claude Code's limit without a mention of the tool", () => {
    for (const text of [
      EXPERIMENTAL_INSTRUCTIONS,
      serverInstructions({ codeTools: true }),
      serverInstructions({ codeTools: true, docsFeedback: true }),
    ]) {
      expect(withoutQueryDocs(text)).not.toContain("query-docs");
    }
    expect(withoutQueryDocs(EXPERIMENTAL_INSTRUCTIONS).length).toBeLessThanOrEqual(
      CLAUDE_CODE_INSTRUCTIONS_LIMIT
    );
    const code = withoutQueryDocs(serverInstructions({ codeTools: true }));
    expect(code.length).toBeLessThanOrEqual(CLAUDE_CODE_INSTRUCTIONS_LIMIT);
    expect(code).toContain(withoutQueryDocs(CODE_TOOLS_INSTRUCTIONS));
  });

  test("changes advice, not a path or a pattern that a result repeats", () => {
    expect(withoutQueryDocs("Not indexed. Use query-docs instead.")).toBe(
      "Not indexed. Use the official docs instead."
    );
    for (const text of [
      '0 matches for "query-docs"',
      "in src/query-docs.ts",
      "from query-docs/a.ts",
      '0 matches for "Use query-docs instead"',
      '0 matches for "say \\"use query-docs instead\\""',
      'Next: read-code with file_path "docs/How to use query-docs locally.md"',
      "docs/How to use query-docs locally.md:3",
    ]) {
      expect(withoutQueryDocs(text)).toBe(text);
    }
  });

  test("falls back to the production text when an A/B arm's text still names the tool", () => {
    const production = "Use query-docs for docs.";
    expect(withoutQueryDocsOr("Call query-docs for docs.", production)).toBe(
      "Use the official docs for docs."
    );
    expect(withoutQueryDocsOr("Answer from query-docs.", production)).toBe(
      "Answer from the official docs."
    );
  });
});
