import { describe, test, expect } from "vitest";
import { readFile } from "fs/promises";
import { fileURLToPath } from "url";
import { getBundledRuleContent, type RuleMode } from "../setup/templates.js";

// `ctx7 setup` installs rules/<file> from the repo, or the bundled copy when GitHub is unreachable.
// Agents pass a library version as its own input (`version` on query-docs, `--tag` on ctx7 docs),
// so neither copy may tell them to put it in the library ID.
const RULES_DIR = fileURLToPath(new URL("../../../../rules/", import.meta.url));
const RULE_FILES: Record<RuleMode, string> = { mcp: "context7-mcp.md", cli: "context7-cli.md" };
const STALE_VERSION_ADVICE = [/version-specific IDs?/i, /\/org\/project\/version/, /\/v\d+\.\d+/];
const VERSION_INPUT: Record<RuleMode, string> = { mcp: "as `version`", cli: "--tag" };

describe.each(["mcp", "cli"] as const)("%s rule: library versions", (mode) => {
  const sources = {
    repo: () => readFile(RULES_DIR + RULE_FILES[mode], "utf-8"),
    bundled: async () => getBundledRuleContent(mode, "claude"),
  };

  test.each(Object.keys(sources) as Array<keyof typeof sources>)(
    "%s copy passes the version as its own input, not in the library ID",
    async (source) => {
      const content = await sources[source]();
      for (const pattern of STALE_VERSION_ADVICE) expect(content).not.toMatch(pattern);
      expect(content).toContain(VERSION_INPUT[mode]);
    }
  );
});
