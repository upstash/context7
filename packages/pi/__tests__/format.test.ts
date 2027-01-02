import { describe, expect, it } from "vitest";
import { formatSearchResult } from "../lib/format";
import type { SearchResult } from "../lib/types";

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
