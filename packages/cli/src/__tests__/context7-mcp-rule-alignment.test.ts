import { describe, test, expect } from "vitest";
import { readFile } from "fs/promises";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { getBundledRuleContent } from "../setup/templates.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const skillPath = join(repoRoot, "skills/context7-mcp/SKILL.md");
const rulePath = join(repoRoot, "rules/context7-mcp.md");

describe("context7-mcp rule aligns with context7-mcp skill", () => {
  test("passes the version to query-docs instead of a version-specific ID", async () => {
    const skill = await readFile(skillPath, "utf-8");
    const rules = [await readFile(rulePath, "utf-8"), getBundledRuleContent("mcp", "claude")];

    expect(skill).toContain("pass it as `version` to `query-docs`");
    for (const rule of rules) {
      expect(rule).not.toMatch(/version-specific ID/i);
      expect(rule).toContain("pass it to `query-docs` as `version`, not as a suffix of the ID");
    }
  });
});
