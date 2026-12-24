import { describe, test, expect, afterEach } from "vitest";
import { readFile } from "fs/promises";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import {
  customizeSkillFilesForAgent,
  getBundledFindDocsSkillFiles,
  getBundledRuleContent,
} from "../setup/templates.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const skillPath = join(repoRoot, "skills/find-docs/SKILL.md");
const rulePath = join(repoRoot, "rules/context7-cli.md");

const ENV_KEYS = ["npm_execpath", "npm_command", "npm_config_user_agent"] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function setInstallEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
  for (const key of ENV_KEYS) {
    if (values[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = values[key];
    }
  }
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

describe("find-docs skill aligns with context7-cli rule", () => {
  test("prefers installed ctx7 and falls back to the project package manager", async () => {
    const skill = await readFile(skillPath, "utf-8");
    expect(skill).toContain("existing `ctx7` executable on PATH");
    expect(skill).toContain("pnpm dlx ctx7@latest");
    expect(skill).toContain("bunx ctx7@latest");
    expect(skill).toContain("npx ctx7@latest");
    expect(skill).toContain("temporary directory");
    expect(skill).toContain("ctx7 library");
    expect(skill).toContain("ctx7 docs");
    expect(skill).not.toMatch(/npx ctx7@latest (?:library|docs|login)/);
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
    const ctx7Index = skill.indexOf("Use an existing `ctx7` executable");
    const globalInstallIndex = skill.indexOf("npm install -g ctx7@latest");
    expect(ctx7Index).toBeGreaterThanOrEqual(0);
    expect(globalInstallIndex).toBeGreaterThan(ctx7Index);
  });
});

describe("setup templates adapt ctx7 invocation to the install method", () => {
  function bundleWithAgent(agent: "claude" | "codex") {
    return customizeSkillFilesForAgent(agent, "find-docs", getBundledFindDocsSkillFiles())[0]
      .content;
  }

  test("keeps bare ctx7 when ctx7 is installed globally", () => {
    setInstallEnv({});
    const skill = bundleWithAgent("claude");
    const rule = getBundledRuleContent("cli", "claude");

    expect(skill).toContain("`ctx7 library");
    expect(skill).toContain("`ctx7 docs");
    expect(skill).not.toContain("npx ctx7@latest library");
    expect(rule).toContain("`ctx7 library");
    expect(rule).not.toContain("npx ctx7@latest library");
  });

  test("renders pnpm dlx for a pnpm dlx setup", () => {
    setInstallEnv({
      npm_execpath: "/usr/local/lib/node_modules/pnpm/bin/pnpm.cjs",
      npm_command: "dlx",
    });
    const skill = bundleWithAgent("claude");
    const rule = getBundledRuleContent("cli", "claude");

    expect(skill).toContain("pnpm dlx ctx7@latest library");
    expect(skill).toContain("pnpm dlx ctx7@latest docs");
    expect(rule).toContain("pnpm dlx ctx7@latest library");
    expect(skill).not.toContain("npx ctx7@latest library");
  });

  test("renders bunx for a bunx setup", () => {
    setInstallEnv({
      npm_execpath: "/home/user/.bun/bin/bun",
      npm_command: "x",
    });
    const skill = bundleWithAgent("claude");

    expect(skill).toContain("bunx ctx7@latest library");
    expect(skill).toContain("bunx ctx7@latest docs");
    expect(skill).not.toContain("npx ctx7@latest library");
  });

  test("renders npx for an npx setup", () => {
    setInstallEnv({
      npm_execpath: "/usr/local/lib/node_modules/npm/bin/npm-cli.js",
      npm_command: "exec",
    });
    const skill = bundleWithAgent("claude");

    expect(skill).toContain("npx ctx7@latest library");
    expect(skill).toContain("npx ctx7@latest docs");
  });

  test("keeps codex sandbox guidance when adapting the skill", () => {
    setInstallEnv({
      npm_execpath: "/home/user/.bun/bin/bun",
      npm_command: "x",
    });
    const skill = bundleWithAgent("codex");

    expect(skill).toContain("bunx ctx7@latest library");
    expect(skill).toContain("Run Context7 CLI requests outside Codex's default sandbox.");
  });

  test("adapts the repository skill when setup downloads it", async () => {
    setInstallEnv({
      npm_execpath: "/usr/local/lib/node_modules/pnpm/bin/pnpm.cjs",
      npm_command: "dlx",
    });
    const skill = await readFile(skillPath, "utf-8");
    const adapted = customizeSkillFilesForAgent("claude", "find-docs", [
      { path: "SKILL.md", content: skill },
    ])[0].content;

    expect(adapted).toContain("pnpm dlx ctx7@latest library");
    expect(adapted).not.toContain("npx ctx7@latest library");
  });
});
