import { describe, expect, test } from "vitest";
import { CODE_TOOLS_INSTRUCTIONS } from "../src/lib/code-tools.js";
import {
  DEFAULT_DOCS_FEEDBACK_INSTRUCTIONS,
  DOCS_FEEDBACK_INSTRUCTIONS,
} from "../src/lib/experimental-tools.js";
import {
  CLAUDE_CODE_INSTRUCTIONS_LIMIT,
  CODEX_FIRST_LINE,
  CODEX_FIRST_LINE_LIMIT,
  CODE_TOOLS_FIRST_LINE,
  EXPERIMENTAL_INSTRUCTIONS,
  sessionInstructions,
  sessionToolSummaries,
  SERVER_INSTRUCTIONS,
  serverInstructions,
  TOOL_SUMMARIES,
} from "../src/lib/server-instructions.js";

import { EXPERIMENTAL_TOOL_NAMES, MCP_TOOL_NAMES } from "../src/lib/tool-names.js";

/** The base text of a session with the code tools: only its first line differs. */
const WITH_CODE_TOOLS = SERVER_INSTRUCTIONS.replace(CODEX_FIRST_LINE, CODE_TOOLS_FIRST_LINE);

describe("sessionInstructions", () => {
  const production = { instructions: SERVER_INSTRUCTIONS, allowExperimentalGuide: true };
  const full = new Set(EXPERIMENTAL_TOOL_NAMES);

  test("keeps every available route visible with the code tools first line", () => {
    const text = sessionInstructions(full, production);
    expect(text).toBe(EXPERIMENTAL_INSTRUCTIONS);
    expect(text).toContain("Source code diff between tags: diff-code.");
    expect(text.split("\n")[0]).toBe(CODE_TOOLS_FIRST_LINE);
    expect(text.length).toBeLessThanOrEqual(CLAUDE_CODE_INSTRUCTIONS_LIMIT);
    for (const name of MCP_TOOL_NAMES) expect(text).toContain(name);
  });

  test("uses the sections of the tools that are on for a partial catalog", () => {
    const partial = new Set(["code-tools"] as const);
    expect(sessionInstructions(partial, production)).toBe(serverInstructions({ codeTools: true }));
  });

  test("routes migrations but skips version checks only when the guide is enabled", () => {
    const guide = new Set(["get-upgrade-guide"] as const);
    for (const enabled of [guide, full, new Set([...guide, "code-tools"] as const)]) {
      const text = sessionInstructions(enabled, production);
      const visible = text.slice(0, CLAUDE_CODE_INSTRUCTIONS_LIMIT);
      expect(visible.split("\n\n").slice(0, 4)).toEqual([
        enabled === guide
          ? expect.stringMatching(/^Call Context7 for current docs BEFORE/)
          : CODE_TOOLS_FIRST_LINE,
        expect.stringMatching(/^You MUST call Context7 BEFORE/),
        expect.stringMatching(/^For version-only checks, skip Context7\./),
        "Prefer Context7 over web search for library docs.",
      ]);
      expect(visible).toContain("get-upgrade-guide with both exact versions");
      expect(visible).toContain("Use its notes; recheck unclear ones.");
      expect(visible).toContain("migrations or release changes between versions");
      expect(visible).toContain("Use official releases to find the latest stable version");
      expect(visible).toContain(
        "If the guide is unavailable, use official release notes and query-docs."
      );
      expect(visible).toContain("User and project instructions take priority.");
      expect(text.length).toBeLessThanOrEqual(CLAUDE_CODE_INSTRUCTIONS_LIMIT);
      if (enabled !== full) expect(text).not.toContain("diff-code");
      if (enabled !== guide) expect(visible).toContain("read-code");
    }
    expect(sessionInstructions(new Set(), production)).toBe(SERVER_INSTRUCTIONS);
    expect(sessionInstructions(guide, { ...production, allowExperimentalGuide: false })).toBe(
      SERVER_INSTRUCTIONS
    );
  });

  test("preserves assigned arms and a custom default outside an experiment", () => {
    expect(sessionInstructions(full, { ...production, allowExperimentalGuide: false })).toContain(
      WITH_CODE_TOOLS
    );
    expect(
      sessionInstructions(full, { instructions: "Custom prompt", allowExperimentalGuide: false })
    ).toMatch(/^Custom prompt/);
  });
});

describe("sessionToolSummaries", () => {
  const production = { toolSummaries: TOOL_SUMMARIES, allowExperimentalGuide: true };
  const guide = new Set(["get-upgrade-guide"] as const);

  test("does not add the everyday-use exception to an experimental guide", () => {
    expect(TOOL_SUMMARIES.queryDocs).toContain("Skip it for everyday use");
    for (const enabled of [guide, new Set(EXPERIMENTAL_TOOL_NAMES)]) {
      const { queryDocs } = sessionToolSummaries(enabled, production);
      expect(queryDocs).toContain("even when you are confident");
      expect(queryDocs).not.toContain("everyday use");
    }
  });

  test("keeps the session's own summaries without a guide", () => {
    expect(sessionToolSummaries(new Set(["code-tools"] as const), production)).toBe(TOOL_SUMMARIES);
    expect(sessionToolSummaries(guide, { ...production, allowExperimentalGuide: false })).toBe(
      TOOL_SUMMARIES
    );
  });
});

describe("tools from the rollout", () => {
  test("does not tell the agent that the user turned the tool on", () => {
    const text = sessionInstructions(
      new Set(["submit-docs-feedback"] as const),
      { instructions: SERVER_INSTRUCTIONS, allowExperimentalGuide: true },
      true
    );
    expect(text).toBe(`${SERVER_INSTRUCTIONS}\n\n${DEFAULT_DOCS_FEEDBACK_INSTRUCTIONS}`);
    expect(text).not.toContain("turned on");
    expect(text.length).toBeLessThanOrEqual(CLAUDE_CODE_INSTRUCTIONS_LIMIT);
  });
});

describe("serverInstructions", () => {
  test("puts the base text first, then the sections of the tools that are on", () => {
    expect(serverInstructions()).toBe(SERVER_INSTRUCTIONS);
    expect(serverInstructions({ feedbackRequest: true })).toBe(
      `${SERVER_INSTRUCTIONS}\n\n${DOCS_FEEDBACK_INSTRUCTIONS}`
    );
    expect(serverInstructions({ codeTools: true, feedbackRequest: true })).toBe(
      `${WITH_CODE_TOOLS}\n\n${CODE_TOOLS_INSTRUCTIONS}\n\n${DOCS_FEEDBACK_INSTRUCTIONS}`
    );
  });

  test("fits Claude Code's limit with the feedback request, so no line is cut", () => {
    expect(serverInstructions({ feedbackRequest: true }).length).toBeLessThanOrEqual(
      CLAUDE_CODE_INSTRUCTIONS_LIMIT
    );
  });

  test("keeps the whole base text within Claude Code's limit when every section is on", () => {
    // The sections after it can be cut; the base text, which drives the lookups, never is.
    expect(
      serverInstructions({ codeTools: true, feedbackRequest: true }).slice(
        0,
        CLAUDE_CODE_INSTRUCTIONS_LIMIT
      )
    ).toContain(WITH_CODE_TOOLS);
  });

  test("fits the whole code tools section within Claude Code's limit", () => {
    expect(serverInstructions({ codeTools: true }).length).toBeLessThanOrEqual(
      CLAUDE_CODE_INSTRUCTIONS_LIMIT
    );
    expect(
      serverInstructions({ codeTools: true, feedbackRequest: true }).slice(
        0,
        CLAUDE_CODE_INSTRUCTIONS_LIMIT
      )
    ).toContain(CODE_TOOLS_INSTRUCTIONS);
  });
});

describe("SERVER_INSTRUCTIONS", () => {
  test("has a first line for the code tools that Codex shows whole", () => {
    expect(CODE_TOOLS_FIRST_LINE.length).toBeLessThanOrEqual(CODEX_FIRST_LINE_LIMIT);
    expect(CODE_TOOLS_FIRST_LINE).toContain("grep-code for source");
  });

  test("starts with a directive first line that Codex shows whole", () => {
    expect(SERVER_INSTRUCTIONS.split("\n")[0]).toBe(CODEX_FIRST_LINE);
    expect(CODEX_FIRST_LINE.length).toBeLessThanOrEqual(CODEX_FIRST_LINE_LIMIT);
  });
});
