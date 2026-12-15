import { afterEach, expect, test, vi } from "vitest";
import { CODE_TOOLS } from "../src/lib/tool-names.js";
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});
test("intersects the API, operator and user selections without sharing choices", async () => {
  const { selectedOperations, intelligenceInstructions } =
    await import("../src/lib/code-intelligence.js");
  const probe = vi.fn(async () => Response.json({ operations: ["map", "callers", "impact"] }));
  vi.stubGlobal("fetch", probe);
  vi.stubEnv("CODE_INTELLIGENCE_OPERATIONS", "callers,trace,map");
  expect(await selectedOperations([], "map")).toEqual([]);
  expect(await selectedOperations([CODE_TOOLS], undefined)).toEqual([]);
  expect(await selectedOperations([CODE_TOOLS], "impact")).toEqual([]);
  expect(probe).not.toHaveBeenCalled();
  const [first, second] = await Promise.all([
    selectedOperations([CODE_TOOLS], "trace,callers,impact"),
    selectedOperations([CODE_TOOLS], "map"),
  ]);
  expect(first).toEqual(["callers"]);
  expect(second).toEqual(["map"]);
  expect(intelligenceInstructions(first)).not.toContain("trace-call-path");
  expect(probe).toHaveBeenCalledTimes(1);
});
test.each([{}, { operations: "callers" }, null])(
  "hides unavailable tools for %j",
  async (payload) => {
    const { selectedOperations, intelligenceInstructions } =
      await import("../src/lib/code-intelligence.js");
    vi.stubEnv("CODE_INTELLIGENCE_OPERATIONS", "callers");
    vi.stubGlobal("fetch", async () => Response.json(payload));
    expect(intelligenceInstructions(await selectedOperations([CODE_TOOLS], "callers"))).toBe("");
  }
);
