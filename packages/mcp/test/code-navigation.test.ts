import { afterEach, expect, test, vi } from "vitest";
import { CODE_NAVIGATION, CODE_TOOLS, experimentalToolsFromChoice } from "../src/lib/tool-names.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

test("shares deployment capabilities without sharing dashboard choices", async () => {
  const { resolveExperimentalTools, navigationInstructions } =
    await import("../src/lib/code-navigation.js");
  const probe = vi.fn(async () => Response.json({ operations: ["map", "callers", "unknown"] }));
  vi.stubGlobal("fetch", probe);
  for (const tools of [[], ["query-code"], ["diff-code"], ["code-tools"]]) {
    const choice = experimentalToolsFromChoice({ all: false, tools });
    expect(await resolveExperimentalTools(choice)).toEqual({
      enabled: new Set(choice),
      navigation: [],
    });
  }
  expect(probe).not.toHaveBeenCalled();
  const all = experimentalToolsFromChoice({ all: true, tools: [] });
  const [first, second] = await Promise.all([
    resolveExperimentalTools([CODE_NAVIGATION]),
    resolveExperimentalTools(all),
  ]);
  expect(first.enabled).toEqual(new Set([CODE_TOOLS, CODE_NAVIGATION]));
  expect(second.enabled).toEqual(new Set(all));
  expect(first.navigation).toEqual(["callers", "map"]);
  expect(second.navigation).toEqual(first.navigation);
  expect(navigationInstructions(first.navigation)).not.toContain("trace-call-path");
  expect(probe).toHaveBeenCalledTimes(1);
});

test("enables only the source modes the deployment supports, without adding a standalone tool", async () => {
  const { resolveExperimentalTools } = await import("../src/lib/code-navigation.js");
  vi.stubGlobal("fetch", async () => Response.json({ operations: ["behavior", "unknown"] }));
  const nav = await resolveExperimentalTools([CODE_NAVIGATION]);
  expect(nav.sourceModes).toEqual(["behavior"]);
  expect(nav.navigation).toEqual([]);
  expect(nav.enabled.has(CODE_TOOLS)).toBe(true);
  expect((await resolveExperimentalTools([CODE_TOOLS])).sourceModes).toBeUndefined();
});

test.each(["callers", "callees"])(
  "keeps %s alone when paired paging is unavailable",
  async (op) => {
    const { resolveExperimentalTools } = await import("../src/lib/code-navigation.js");
    vi.stubGlobal("fetch", async () => Response.json({ operations: ["calls", op] }));
    const result = await resolveExperimentalTools([CODE_NAVIGATION]);
    expect(result.navigation).toEqual([op]);
  }
);

test.each([{}, { operations: ["calls"] }, { operations: "callers" }, { operations: [] }, null])(
  "hides unavailable navigation and its dependencies for %j",
  async (payload) => {
    const { resolveExperimentalTools, navigationInstructions } =
      await import("../src/lib/code-navigation.js");
    vi.stubGlobal("fetch", async () => Response.json(payload));
    const result = await resolveExperimentalTools([CODE_NAVIGATION]);
    expect(result.enabled).toEqual(new Set());
    expect(navigationInstructions(result.navigation)).toBe("");
    expect((await resolveExperimentalTools([CODE_TOOLS, CODE_NAVIGATION])).enabled).toEqual(
      new Set([CODE_TOOLS])
    );
  }
);

test("keeps navigation during background probe failures and honors an explicit rollback", async () => {
  vi.useFakeTimers();
  const { resolveExperimentalTools } = await import("../src/lib/code-navigation.js");
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const probe = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ operations: ["callers"] }))
    .mockReturnValueOnce(pending)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(Response.json({ operations: [] }));
  vi.stubGlobal("fetch", probe);
  const resolve = () => resolveExperimentalTools([CODE_NAVIGATION]);
  const first = await resolve();
  expect(first.navigation).toEqual(["callers"]);
  vi.advanceTimersByTime(30_001);
  expect(await Promise.all([resolve(), resolve()])).toEqual([first, first]);
  expect(probe).toHaveBeenCalledTimes(2);
  finish(new Response(null, { status: 503 }));
  await vi.advanceTimersByTimeAsync(1);
  expect(await resolve()).toEqual(first);
  for (const attempt of [3, 4]) {
    await vi.advanceTimersByTimeAsync(30_001);
    expect(await resolve()).toEqual(first);
    await vi.advanceTimersByTimeAsync(1);
    expect(probe).toHaveBeenCalledTimes(attempt);
  }
  expect(await resolve()).toEqual({ enabled: new Set(), navigation: [] });
});

test("retries a failed cold probe after five seconds and shares the retry", async () => {
  vi.useFakeTimers();
  const { resolveExperimentalTools } = await import("../src/lib/code-navigation.js");
  const probe = vi
    .fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ operations: ["map"] }));
  vi.stubGlobal("fetch", probe);
  const resolve = async () => (await resolveExperimentalTools([CODE_NAVIGATION])).navigation;
  expect(await resolve()).toEqual([]);
  vi.advanceTimersByTime(4999);
  expect(await resolve()).toEqual([]);
  expect(probe).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  expect(await resolve()).toEqual([]);
  vi.advanceTimersByTime(5000);
  expect(await Promise.all([resolve(), resolve()])).toEqual([["map"], ["map"]]);
  expect(probe).toHaveBeenCalledTimes(3);
});

test("keeps an explicitly empty list for the full cache period", async () => {
  vi.useFakeTimers();
  const { resolveExperimentalTools } = await import("../src/lib/code-navigation.js");
  const probe = vi.fn(async () => Response.json({ operations: [] }));
  vi.stubGlobal("fetch", probe);
  await resolveExperimentalTools([CODE_NAVIGATION]);
  vi.advanceTimersByTime(29999);
  await resolveExperimentalTools([CODE_NAVIGATION]);
  expect(probe).toHaveBeenCalledTimes(1);
});
