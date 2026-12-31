import { describe, test, expect } from "vitest";
import { readFile } from "fs/promises";
import { fileURLToPath } from "url";
import { getBundledRuleContent } from "../setup/templates.js";

// `ctx7 setup` installs rules/context7-mcp.md from the repo, or the bundled copy when GitHub is
// unreachable. query-docs takes the library version as its own `version` input, and
// resolve-library-id no longer lists versions, so neither copy may tell MCP agents to put the
// version in the library ID.
const MCP_RULE = fileURLToPath(new URL("../../../../rules/context7-mcp.md", import.meta.url));
const STALE_VERSION_ADVICE = [/version-specific IDs?/i, /\/org\/project\/version/, /\/v\d+\.\d+/];

describe("mcp rule: library versions", () => {
  const sources = {
    repo: () => readFile(MCP_RULE, "utf-8"),
    bundled: async () => getBundledRuleContent("mcp", "claude"),
  };

  test.each(Object.keys(sources) as Array<keyof typeof sources>)(
    "%s copy passes the version as `version`, not in the library ID",
    async (source) => {
      const content = await sources[source]();
      for (const pattern of STALE_VERSION_ADVICE) expect(content).not.toMatch(pattern);
      expect(content).toContain("as `version`");
    }
  );
});
