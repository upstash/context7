import { describe, expect, it } from "vitest";
import { stripVTControlCharacters } from "node:util";
import { formatLibraryResult } from "../commands/docs.js";
import type { LibrarySearchResult } from "../types.js";

describe("formatLibraryResult", () => {
  it("keeps a title and description with line breaks on one line each", () => {
    const library = {
      id: "/facebook/react",
      title: "React\nDOM",
      description: "A UI\r\n\nlibrary",
    } as LibrarySearchResult;

    const lines = stripVTControlCharacters(formatLibraryResult(library, 0)).split("\n");

    expect(lines.slice(0, 3)).toEqual([
      "1. Title: React DOM",
      "   Context7-compatible library ID: /facebook/react",
      "   Description: A UI library",
    ]);
  });
});
