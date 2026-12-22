import { describe, expect, test } from "vitest";
import { CODE_TOOLS_INSTRUCTIONS } from "../src/lib/code-tools.js";
import { DOCS_FEEDBACK_INSTRUCTIONS } from "../src/lib/experimental-tools.js";
import {
  CLAUDE_CODE_INSTRUCTIONS_LIMIT,
  CODEX_FIRST_LINE,
  CODEX_FIRST_LINE_LIMIT,
  EXPERIMENTAL_INSTRUCTIONS,
  sessionInstructions,
  SERVER_INSTRUCTIONS,
  serverInstructions,
} from "../src/lib/server-instructions.js";

import { EXPERIMENTAL_TOOL_NAMES, MCP_TOOL_NAMES } from "../src/lib/tool-names.js";

describe("sessionInstructions", () => {
  const production = { instructions: SERVER_INSTRUCTIONS, allowExperimentalGuide: true };
  const full = new Set(EXPERIMENTAL_TOOL_NAMES);

  test("keeps every available route visible with the production first line", () => {
    const text = sessionInstructions(full, production);
    expect(text).toBe(EXPERIMENTAL_INSTRUCTIONS);
    expect(text).toContain("Source code diff between tags: diff-code.");
    expect(text.split("\n")[0]).toBe(CODEX_FIRST_LINE);
    expect(text.length).toBeLessThanOrEqual(CLAUDE_CODE_INSTRUCTIONS_LIMIT);
    for (const name of MCP_TOOL_NAMES) expect(text).toContain(name);
  });

  test("uses the sections of the tools that are on for a partial catalog", () => {
    const partial = new Set(["code-tools"] as const);
    expect(sessionInstructions(partial, production)).toBe(serverInstructions({ codeTools: true }));
  });

  test("routes migrations but skips version checks only when the guide is enabled", () => {
    const guide = new Set(["get-upgrade-guide"] as const);
    const [firstLine, callRule, docsPreference] = SERVER_INSTRUCTIONS.split("\n\n");
    expect(callRule).toMatch(/^You MUST call Context7 BEFORE/);
    for (const enabled of [guide, full, new Set([...guide, "code-tools"] as const)]) {
      const text = sessionInstructions(enabled, production);
      const visible = text.slice(0, CLAUDE_CODE_INSTRUCTIONS_LIMIT);
      expect(visible.split("\n\n").slice(0, 4)).toEqual([
        firstLine,
        callRule,
        expect.stringMatching(/^For version-only checks, skip Context7\./),
        docsPreference,
      ]);
      expect(visible).toContain("get-upgrade-guide with both exact versions");
      expect(visible).toContain("migrations or release changes between versions");
      expect(visible).toContain("Use official releases to find the latest stable version");
      expect(visible).toContain(
        "If the guide is unavailable, use official release notes and query-docs."
      );
      expect(visible).toContain("User and project instructions take priority.");
      if (enabled !== full) expect(text).not.toContain("diff-code");
      if (enabled !== guide) expect(visible).toContain("find-symbol");
    }
    expect(sessionInstructions(new Set(), production)).toBe(SERVER_INSTRUCTIONS);
    expect(sessionInstructions(guide, { ...production, allowExperimentalGuide: false })).toBe(
      SERVER_INSTRUCTIONS
    );
  });

  test("preserves assigned arms and a custom default outside an experiment", () => {
    expect(sessionInstructions(full, { ...production, allowExperimentalGuide: false })).toContain(
      SERVER_INSTRUCTIONS
    );
    expect(
      sessionInstructions(full, { instructions: "Custom prompt", allowExperimentalGuide: false })
    ).toMatch(/^Custom prompt/);
  });
});

describe("serverInstructions", () => {
  test("puts the base text first, then the sections of the tools that are on", () => {
    expect(serverInstructions()).toBe(SERVER_INSTRUCTIONS);
    expect(serverInstructions({ feedbackRequest: true })).toBe(
      `${SERVER_INSTRUCTIONS}\n\n${DOCS_FEEDBACK_INSTRUCTIONS}`
    );
    expect(serverInstructions({ codeTools: true, feedbackRequest: true })).toBe(
      `${SERVER_INSTRUCTIONS}\n\n${CODE_TOOLS_INSTRUCTIONS}\n\n${DOCS_FEEDBACK_INSTRUCTIONS}`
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
    ).toContain(SERVER_INSTRUCTIONS);
  });

  test("keeps the code tools trigger sentence within Claude Code's limit when every section is on", () => {
    // Claude Code cuts the rest of this section. The first sentence says when to read the source.
    const trigger = CODE_TOOLS_INSTRUCTIONS.slice(0, CODE_TOOLS_INSTRUCTIONS.indexOf(". ") + 1);
    expect(trigger).toMatch(/read the repository's source with .*'find-symbol'\.$/);
    expect(
      serverInstructions({ codeTools: true, feedbackRequest: true }).slice(
        0,
        CLAUDE_CODE_INSTRUCTIONS_LIMIT
      )
    ).toContain(trigger);
  });
});

describe("SERVER_INSTRUCTIONS", () => {
  test("starts with a directive first line that Codex shows whole", () => {
    expect(SERVER_INSTRUCTIONS.split("\n")[0]).toBe(CODEX_FIRST_LINE);
    expect(CODEX_FIRST_LINE.length).toBeLessThanOrEqual(CODEX_FIRST_LINE_LIMIT);
  });
});
