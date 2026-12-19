import { describe, test, expect } from "vitest";
import { readFile } from "fs/promises";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { getBundledRuleContent } from "../setup/templates.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const rulePath = join(repoRoot, "rules/context7-mcp.md");

// resolve-library-id no longer lists versions, so an agent cannot build a
// version-suffixed ID from its results. The version belongs in query-docs'
// version input, as the skill and the tool schema already say.
const STALE_GUIDANCE = /version-specific IDs/i;
const VERSION_INPUT = /pass it to `query-docs` as `version`/i;

describe("context7-mcp rule points a version at query-docs' version input", () => {
  test("the rule does not tell agents to use version-specific IDs", async () => {
    const rule = await readFile(rulePath, "utf-8");
    expect(rule).not.toMatch(STALE_GUIDANCE);
    expect(rule).toMatch(VERSION_INPUT);
  });

  test("the bundled fallback rule gives the same guidance", () => {
    const fallback = getBundledRuleContent("mcp", "claude");
    expect(fallback).not.toMatch(STALE_GUIDANCE);
    expect(fallback).toMatch(VERSION_INPUT);
  });
});
