import { describe, expect, it } from "vitest";
import { formatSearchResults } from "../lib/format";

const FILTER_NOTE =
  "**Note:** Your results only include libraries matching your teamspace's library filters.";

describe("formatSearchResults", () => {
  it("keeps the teamspace filter note when no library matched", () => {
    const text = formatSearchResults({ results: [], searchFilterApplied: true });

    expect(text).toContain(FILTER_NOTE);
    expect(text).toContain("No documentation libraries found matching your query.");
    expect(text.indexOf(FILTER_NOTE)).toBeLessThan(text.indexOf("No documentation"));
  });

  it("shows only the empty message without a filter", () => {
    expect(formatSearchResults({ results: [] })).toBe(
      "No documentation libraries found matching your query."
    );
  });

  it("formats each result with its id and reputation", () => {
    const text = formatSearchResults({
      results: [
        {
          id: "/facebook/react",
          title: "React",
          description: "A UI library",
          branch: "main",
          lastUpdateDate: "2026-01-01",
          state: "finalized",
          totalTokens: 10,
          totalSnippets: 42,
          trustScore: 10,
        },
      ],
    });

    expect(text).toContain("- Title: React");
    expect(text).toContain("- Context7-compatible library ID: /facebook/react");
    expect(text).toContain("- Source Reputation: High");
  });
});
