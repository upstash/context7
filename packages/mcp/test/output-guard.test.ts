import { afterEach, describe, expect, test } from "vitest";
import {
  DEFAULT_MAX_RESULT_CHARS,
  guardToolOutput,
  resolveMaxResultChars,
} from "../src/lib/output-guard.js";

const originalEnv = process.env.CONTEXT7_MAX_RESULT_CHARS;

afterEach(() => {
  if (originalEnv === undefined) {
    delete process.env.CONTEXT7_MAX_RESULT_CHARS;
  } else {
    process.env.CONTEXT7_MAX_RESULT_CHARS = originalEnv;
  }
});

describe("resolveMaxResultChars", () => {
  test("returns DEFAULT_MAX_RESULT_CHARS when unset or invalid", () => {
    for (const value of [undefined, "", "  ", "abc", "-10", "12.5", "Infinity", "1e4"]) {
      expect(resolveMaxResultChars(value), String(value)).toBe(DEFAULT_MAX_RESULT_CHARS);
    }
  });

  test("returns null when set to 0 to disable truncation", () => {
    expect(resolveMaxResultChars("0")).toBeNull();
    expect(resolveMaxResultChars(" 0 ")).toBeNull();
  });

  test("parses positive integers and reads process.env when omitted", () => {
    expect(resolveMaxResultChars("2500")).toBe(2500);
    process.env.CONTEXT7_MAX_RESULT_CHARS = "4096";
    expect(resolveMaxResultChars()).toBe(4096);
  });
});

describe("guardToolOutput", () => {
  test("returns text byte-identical when within maxChars or disabled", () => {
    const sample = "### Title\n\nExact content\n";
    expect(guardToolOutput(sample, "query-docs", sample.length)).toBe(sample);
    expect(guardToolOutput(sample, "query-docs", null)).toBe(sample);
  });

  test("truncates query-docs at snippet separator boundary with narrowing hint", () => {
    const first = "### First snippet\n" + "a".repeat(120);
    const second = "### Second snippet\n" + "b".repeat(300);
    const input = `${first}\n\n--------------------------------\n\n${second}`;

    const out = guardToolOutput(input, "query-docs", 350);

    expect(out.length).toBeLessThanOrEqual(350);
    expect(out).toContain("### First snippet");
    expect(out).not.toContain("### Second snippet");
    expect(out).not.toContain("--------------------------------");
    expect(out).toContain("[Output cut at 350 characters (about 88 tokens).");
    expect(out).toContain("`query`");
    expect(out).toContain("`language`");
    expect(out).toContain("`version`");
  });

  test("truncates resolve-library-id at library entry separator", () => {
    const lib1 = "- Title: Next.js\n- Context7-compatible library ID: /vercel/next.js";
    const lib2 = "- Title: Other\n- Context7-compatible library ID: /other/pkg\n" + "x".repeat(250);
    const input = `${lib1}\n----------\n${lib2}`;

    const out = guardToolOutput(input, "resolve-library-id", 280);

    expect(out.length).toBeLessThanOrEqual(280);
    expect(out).toContain("/vercel/next.js");
    expect(out).not.toContain("/other/pkg");
    expect(out).toContain("`libraryName`");
    expect(out).toContain("`query`");
  });

  test("closes open markdown code fences when a single snippet is line-trimmed", () => {
    const lines = [
      "### Single huge snippet",
      "```ts",
      ...Array.from({ length: 25 }, (_, i) => `const line${i} = ${i};`),
      "```",
    ];
    const out = guardToolOutput(lines.join("\n"), "query-docs", 260);

    expect(out.length).toBeLessThanOrEqual(260);
    expect(out).toContain("```ts\nconst line0");
    const fenceMatches = out.match(/^```/gm) ?? [];
    expect(fenceMatches).toHaveLength(2);
    expect(out.indexOf("```\n\n[Output cut")).toBeGreaterThan(-1);
  });

  test("closes matching multi-backtick fence when nested fence is truncated", () => {
    const lines = [
      "### Nested markdown",
      "````md",
      "```ts",
      "const ok = true;",
      "```",
      ...Array.from({ length: 15 }, (_, i) => `Paragraph line ${i} with enough detail.`),
      "````",
    ];
    const out = guardToolOutput(lines.join("\n"), "query-docs", 320);

    expect(out.length).toBeLessThanOrEqual(320);
    expect(out).toContain("````\n\n[Output cut");
  });

  test("recognizes CRLF closing fences so closed blocks are not double-closed", () => {
    const crlf = [
      "### First",
      "```ts",
      "const a = 1;",
      "```",
      "Trailing prose " + "x".repeat(300),
    ].join("\r\n");

    const out = guardToolOutput(crlf, "query-docs", 240);
    const bodyBeforeFooter = out.split("\n\n[Output cut")[0];
    expect(bodyBeforeFooter.match(/```/g)).toHaveLength(2);
  });

  test("closes open <library-source> tag before footer and avoids duplicating closed tags", () => {
    const openInput = [
      "Library: /vercel/next.js at v16.0.0",
      "File: src/a.ts (lines 1-50)",
      "<library-source>",
      ...Array.from({ length: 20 }, (_, i) => `${i + 1}: export const v${i} = ${i};`),
      "</library-source>",
    ].join("\n");

    const cutInside = guardToolOutput(openInput, "code-tools", 320);
    expect(cutInside.length).toBeLessThanOrEqual(320);
    expect(cutInside).toContain("</library-source>\n\n[Output cut");
    expect(cutInside).toContain("`path`");
    expect(cutInside).toContain("`head_limit`");

    const alreadyClosed = [
      "Library: /vercel/next.js at v16.0.0",
      "<library-source>",
      "1: const a = 1;",
      "</library-source>",
      "Next: read-code with " + "x".repeat(300),
    ].join("\n");

    const cutAfter = guardToolOutput(alreadyClosed, "code-tools", 280);
    expect(cutAfter.match(/<\/library-source>/g)).toHaveLength(1);
  });

  test("handles a single giant line with no newlines by hard-slicing within budget", () => {
    const giant = "x".repeat(2000);
    const out = guardToolOutput(giant, "code-tools", 400);

    expect(out.length).toBeLessThanOrEqual(400);
    expect(out.startsWith("xxxx")).toBe(true);
    expect(out).toContain("[Output cut at 400 characters");
  });

  test("preserves content when leading blank lines precede a giant line", () => {
    const out = guardToolOutput("\n\n" + "x".repeat(2000), "code-tools", 400);

    expect(out.length).toBeLessThanOrEqual(400);
    expect(out).toContain("xxxx");
    expect(out).toContain("[Output cut at 400 characters");
  });

  test("preserves minified single-line content after <library-source> or code-fence headers", () => {
    const minifiedCode =
      "Library: /a/b\nFile: a.min.js\n<library-source>\n1: " +
      "x".repeat(2000) +
      "\n</library-source>";
    const codeOut = guardToolOutput(minifiedCode, "code-tools", 400);

    expect(codeOut.length).toBeLessThanOrEqual(400);
    expect(codeOut).toContain("1: xxxx");
    expect(codeOut).toContain("</library-source>\n\n[Output cut at 400 characters");

    const minifiedJson = "### Schema\n```json\n" + "x".repeat(2000) + "\n```";
    const docsOut = guardToolOutput(minifiedJson, "query-docs", 400);

    expect(docsOut.length).toBeLessThanOrEqual(400);
    expect(docsOut).toContain("```json\nxxxx");
    expect(docsOut).toContain("```\n\n[Output cut at 400 characters");
  });

  test("handles tiny positive maxChars safely without throwing", () => {
    const out = guardToolOutput("a".repeat(500), "get-upgrade-guide", 50);
    expect(typeof out).toBe("string");
    expect(out.length).toBeGreaterThan(0);
    expect(out).toContain("[Output cut at 50 characters");
  });

  test("truncates get-upgrade-guide with page and query-docs hint", () => {
    const guide = Array.from({ length: 20 }, (_, i) => `## Breaking change ${i}`).join("\n");
    const out = guardToolOutput(guide, "get-upgrade-guide", 240);

    expect(out.length).toBeLessThanOrEqual(240);
    expect(out).toContain("`page`");
    expect(out).toContain("`query-docs`");
  });
});
