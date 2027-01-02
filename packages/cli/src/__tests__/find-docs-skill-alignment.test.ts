import { describe, test, expect } from "vitest";
import { readFile } from "fs/promises";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { getBundledFindDocsSkillFiles, getBundledRuleContent } from "../setup/templates.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const skillPath = join(repoRoot, "skills/find-docs/SKILL.md");
const cliSkillPath = join(repoRoot, "skills/context7-cli/SKILL.md");
const rulePath = join(repoRoot, "rules/context7-cli.md");

describe("find-docs skill aligns with context7-cli rule", () => {
  test("the skills, the rule and the bundled copies give the same way to run ctx7", async () => {
    const skill = await readFile(skillPath, "utf-8");
    const rule = await readFile(rulePath, "utf-8");
    const start = rule.indexOf("The commands below use `ctx7`");
    const guidance = rule.slice(start, rule.indexOf("## Steps"));

    expect(start).toBeGreaterThanOrEqual(0);
    for (const text of [
      skill,
      await readFile(cliSkillPath, "utf-8"),
      getBundledRuleContent("cli", "claude"),
      getBundledFindDocsSkillFiles()[0].content,
    ]) {
      expect(text).toContain(guidance);
    }
  });

  test("command examples do not name a package manager", async () => {
    const skill = await readFile(skillPath, "utf-8");
    const cliSkill = await readFile(cliSkillPath, "utf-8");
    const rule = await readFile(rulePath, "utf-8");
    for (const text of [skill, cliSkill, rule, getBundledRuleContent("cli", "claude")]) {
      expect(text).toContain("ctx7 library");
      expect(text).not.toMatch(/ctx7@latest (library|docs|search|login|setup)/);
    }
  });

  test("documents official library naming guidance", async () => {
    const skill = await readFile(skillPath, "utf-8");
    const rule = await readFile(rulePath, "utf-8");

    expect(skill).toContain('"Next.js" not "nextjs"');
    expect(rule).toContain('"Next.js" not "nextjs"');
    expect(skill).toContain('library "Next.js"');
  });

  test("does not recommend global install as the primary workflow", async () => {
    const skill = await readFile(skillPath, "utf-8");
    const guidanceIndex = skill.indexOf("The commands below use `ctx7`");
    const globalInstallIndex = skill.indexOf("npm install -g ctx7@latest");
    expect(guidanceIndex).toBeGreaterThanOrEqual(0);
    expect(globalInstallIndex).toBeGreaterThan(guidanceIndex);
  });
});
