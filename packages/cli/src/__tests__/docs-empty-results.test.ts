import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Command } from "commander";

const mockResolveLibrary = vi.fn();
const mockGetLibraryContext = vi.fn();
vi.mock("../utils/auth.js", () => ({ getValidAccessToken: async () => undefined }));
vi.mock("../utils/tracking.js", () => ({ trackEvent: vi.fn() }));
vi.mock("../utils/api.js", async (importActual) => ({
  ...(await importActual<typeof import("../utils/api.js")>()),
  resolveLibrary: (...args: unknown[]) => mockResolveLibrary(...args),
  getLibraryContext: (...args: unknown[]) => mockGetLibraryContext(...args),
}));

import { registerDocsCommands } from "../commands/docs.js";

let stdout: string[];
let stderr: string[];

beforeEach(() => {
  stdout = [];
  stderr = [];
  vi.spyOn(console, "log").mockImplementation((text) => void stdout.push(text));
  vi.spyOn(console, "error").mockImplementation((text) => void stderr.push(text));
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function run(...args: string[]): Promise<void> {
  const program = new Command();
  registerDocsCommands(program);
  await program.parseAsync(["node", "test", ...args]);
}

describe("empty results", () => {
  test("ctx7 library --json prints an empty array", async () => {
    mockResolveLibrary.mockResolvedValue({ results: [], searchFilterApplied: true });
    await run("library", "zzz", "--json");
    expect(JSON.parse(stdout.join("\n"))).toEqual([]);
  });

  test("ctx7 docs --json prints the empty response", async () => {
    const empty = { codeSnippets: [], infoSnippets: [] };
    mockGetLibraryContext.mockResolvedValue(empty);
    await run("docs", "/a/b", "how", "--json");
    expect(JSON.parse(stdout.join("\n"))).toEqual(empty);
  });

  test.each([true, false])("ctx7 library with filters applied: %s", async (applied) => {
    mockResolveLibrary.mockResolvedValue({ results: [], searchFilterApplied: applied });
    await run("library", "zzz");
    const output = [...stdout, ...stderr].join("\n");
    expect(output).toContain('No libraries found matching "zzz"');
    expect(output.includes("teamspace's library filters")).toBe(applied);
  });
});
