import { describe, expect, it } from "vitest";
import { formatSearchResult, formatSearchResults } from "../lib/format";
import type { SearchResult } from "../lib/types";

const FILTER_NOTE =
  "**Note:** Your results only include libraries matching your teamspace's library filters.";

describe("formatSearchResults", () => {
  it("keeps the teamspace filter note when no library matched", () => {
    const text = formatSearchResults({ results: [], searchFilterApplied: true });

    expect(text.startsWith(FILTER_NOTE)).toBe(true);
    expect(text.endsWith("\n\nNo documentation libraries found matching your query.")).toBe(true);
  });

  it("shows only the empty message without a filter", () => {
    expect(formatSearchResults({ results: [] })).toBe(
      "No documentation libraries found matching your query."
    );
  });

  it.each([true, false])("formats results with filters applied: %s", (searchFilterApplied) => {
    const text = formatSearchResults({
      searchFilterApplied,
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

    expect(text.startsWith(FILTER_NOTE)).toBe(searchFilterApplied);
    expect(text).toContain("- Title: React");
    expect(text).toContain("- Context7-compatible library ID: /facebook/react");
    expect(text).toContain("- Source Reputation: High");
  });
});

describe("formatSearchResult", () => {
  it("keeps a title and description with line breaks on one line each", () => {
    const result = {
      id: "/facebook/react",
      title: "React\nDOM",
      description: "A UI\r\n\nlibrary",
    } as SearchResult;

    expect(formatSearchResult(result).split("\n").slice(0, 3)).toEqual([
      "- Title: React DOM",
      "- Context7-compatible library ID: /facebook/react",
      "- Description: A UI library",
    ]);
  });
});
