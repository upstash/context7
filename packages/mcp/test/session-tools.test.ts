import { describe, expect, test } from "vitest";
import { CODE_TOOLS_INSTRUCTIONS } from "../src/lib/code-tools.js";
import {
  CLAUDE_CODE_INSTRUCTIONS_LIMIT,
  EXPERIMENTAL_INSTRUCTIONS,
  GUIDE_TOOL_SUMMARIES,
  serverInstructions,
  TOOL_SUMMARIES,
} from "../src/lib/server-instructions.js";
import {
  EXPERIMENTAL_TOOL_NAMES,
  sessionTools,
  toolChoiceFrom,
  type ExperimentalTool,
  type OptionalTool,
} from "../src/lib/tool-names.js";
import { withoutQueryDocs } from "../src/lib/without-query-docs.js";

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

test("reads the tools turned off from a dashboard choice", () => {
  const off = (value: unknown) => toolChoiceFrom({ all: true, tools: [], off: value }).off;
  expect(off(["code-tools", "nope", "query-docs"])).toEqual(["query-docs", "code-tools"]);
  expect(off(["resolve-library-id"])).toEqual([]);
  expect(off("query-docs")).toEqual([]);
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
    // Nothing sends the agent to Context7 for docs it cannot read.
    expect(code).toContain("No docs tool here");
    expect(code).not.toContain("Context7 also has docs");
    for (const { resolveLibraryId } of [TOOL_SUMMARIES, GUIDE_TOOL_SUMMARIES])
      expect(withoutQueryDocs(resolveLibraryId)).not.toMatch(/query-docs|web tool/);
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
});
