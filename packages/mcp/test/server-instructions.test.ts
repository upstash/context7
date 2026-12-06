import { describe, expect, test } from "vitest";
import { CODE_TOOLS_INSTRUCTIONS } from "../src/lib/code-tools.js";
import { DOCS_FEEDBACK_INSTRUCTIONS } from "../src/lib/experimental-tools.js";
import {
  CLAUDE_CODE_INSTRUCTIONS_LIMIT,
  CODEX_FIRST_LINE,
  CODEX_FIRST_LINE_LIMIT,
  SERVER_INSTRUCTIONS,
  TREATMENT_INSTRUCTIONS,
  serverInstructions,
} from "../src/lib/server-instructions.js";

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

  test("keeps the treatment base text within Claude Code's limit when every section is on", () => {
    const text = serverInstructions({
      base: TREATMENT_INSTRUCTIONS,
      codeTools: true,
      feedbackRequest: true,
    });
    expect(text.slice(0, CLAUDE_CODE_INSTRUCTIONS_LIMIT)).toContain(TREATMENT_INSTRUCTIONS);
  });
});

describe("TREATMENT_INSTRUCTIONS", () => {
  test("starts with a directive first line that Codex shows whole", () => {
    expect(TREATMENT_INSTRUCTIONS.split("\n")[0]).toBe(CODEX_FIRST_LINE);
    expect(CODEX_FIRST_LINE.length).toBeLessThanOrEqual(CODEX_FIRST_LINE_LIMIT);
  });

  test("keeps the production call rules after the first line", () => {
    const rules = SERVER_INSTRUCTIONS.slice(SERVER_INSTRUCTIONS.indexOf("You MUST call"));
    const treatmentRules = TREATMENT_INSTRUCTIONS.slice(CODEX_FIRST_LINE.length + 2);
    expect(treatmentRules).toBe(
      rules.replace(
        "If you are not sure that an API, option, or flag is current, call Context7. ",
        ""
      )
    );
  });

  test("fits Claude Code's limit with the feedback request, so no line is cut", () => {
    expect(
      serverInstructions({ base: TREATMENT_INSTRUCTIONS, feedbackRequest: true }).length
    ).toBeLessThanOrEqual(CLAUDE_CODE_INSTRUCTIONS_LIMIT);
  });

  test("keeps the code tools trigger sentence within Claude Code's limit when every section is on", () => {
    const trigger = CODE_TOOLS_INSTRUCTIONS.slice(0, CODE_TOOLS_INSTRUCTIONS.indexOf(". ") + 1);
    expect(
      serverInstructions({
        base: TREATMENT_INSTRUCTIONS,
        codeTools: true,
        feedbackRequest: true,
      }).slice(0, CLAUDE_CODE_INSTRUCTIONS_LIMIT)
    ).toContain(trigger);
  });
});
