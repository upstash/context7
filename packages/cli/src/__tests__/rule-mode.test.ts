import { describe, expect, test } from "vitest";
import { readFile } from "fs/promises";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { ALL_AGENT_NAMES } from "../setup/agents.js";
import { CLI_RULE_PATTERN, getBundledRuleContent } from "../setup/templates.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../..");

// `ctx7 remove` tells an MCP rule from a CLI rule by this pattern, so it must match only the CLI
// rule. Setup downloads the rules from the repo and falls back to the bundled copies.
describe("rule mode pattern", () => {
  test("matches the repo CLI rule and not the repo MCP rule", async () => {
    const mcp = await readFile(join(repoRoot, "rules/context7-mcp.md"), "utf-8");
    const cli = await readFile(join(repoRoot, "rules/context7-cli.md"), "utf-8");
    expect(CLI_RULE_PATTERN.test(mcp)).toBe(false);
    expect(CLI_RULE_PATTERN.test(cli)).toBe(true);
  });

  test.each(ALL_AGENT_NAMES)(
    "matches the bundled CLI rule and not the MCP rule for %s",
    (agent) => {
      expect(CLI_RULE_PATTERN.test(getBundledRuleContent("mcp", agent))).toBe(false);
      expect(CLI_RULE_PATTERN.test(getBundledRuleContent("cli", agent))).toBe(true);
    }
  );
});
