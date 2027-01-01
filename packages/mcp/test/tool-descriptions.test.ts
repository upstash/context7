import { describe, expect, test } from "vitest";
import { queryDocsDescription, resolveLibraryIdDescription } from "../src/lib/tool-descriptions.js";

describe("tool descriptions", () => {
  test("state the lookup order as fact without mandatory phrasing", () => {
    const resolve = resolveLibraryIdDescription("Finds the Context7 ID of a library.", false);
    const query = queryDocsDescription("Retrieves up-to-date documentation and code examples.");

    expect(resolve).toContain("Call this before 'Query Documentation'");
    expect(resolve).toMatch(/unless the user explicitly provides a library ID/);
    expect(resolve).not.toMatch(/\bMUST\b/);
    expect(query).toContain("Call 'Resolve Context7 Library ID' first");
    expect(query).not.toMatch(/\bmust call\b/i);
  });
});
