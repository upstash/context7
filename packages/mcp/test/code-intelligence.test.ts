import { afterEach, expect, test, vi } from "vitest";
import { CODE_NAVIGATION, CODE_TOOLS, experimentalToolsFromChoice } from "../src/lib/tool-names.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

test("shares deployment capabilities without sharing dashboard choices", async () => {
  const { resolveExperimentalTools, intelligenceInstructions } =
    await import("../src/lib/code-intelligence.js");
  const probe = vi.fn(async () => Response.json({ operations: ["map", "callers", "unknown"] }));
  vi.stubGlobal("fetch", probe);
  for (const tools of [[], ["query-code"], ["diff-code"], ["code-tools"]]) {
    const choice = experimentalToolsFromChoice({ all: false, tools });
    expect(await resolveExperimentalTools(choice)).toEqual({
      experimentalTools: choice,
      intelligence: [],
    });
  }
  expect(probe).not.toHaveBeenCalled();
  const all = experimentalToolsFromChoice({ all: true, tools: [] });
  const [first, second] = await Promise.all([
    resolveExperimentalTools([CODE_NAVIGATION]),
    resolveExperimentalTools(all),
  ]);
  expect(first.experimentalTools).toEqual([CODE_TOOLS, CODE_NAVIGATION]);
  expect(second.experimentalTools).toEqual(all);
  expect(first.intelligence).toEqual(["callers", "map"]);
  expect(second.intelligence).toEqual(first.intelligence);
  expect(intelligenceInstructions(first.intelligence)).not.toContain("trace-call-path");
  expect(probe).toHaveBeenCalledTimes(1);
});

test.each([{}, { operations: "callers" }, { operations: [] }, null])(
  "hides unavailable navigation and its dependencies for %j",
  async (payload) => {
    const { resolveExperimentalTools, intelligenceInstructions } =
      await import("../src/lib/code-intelligence.js");
    vi.stubGlobal("fetch", async () => Response.json(payload));
    const result = await resolveExperimentalTools([CODE_NAVIGATION]);
    expect(result.experimentalTools).toEqual([]);
    expect(intelligenceInstructions(result.intelligence)).toBe("");
    expect(
      (await resolveExperimentalTools([CODE_TOOLS, CODE_NAVIGATION])).experimentalTools
    ).toEqual([CODE_TOOLS]);
  }
);
