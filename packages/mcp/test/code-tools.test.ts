import { describe, expect, test } from "vitest";
import { indexingAnswer, isEmptyCodeResult, retryMinutes } from "../src/lib/api.js";
import { clampNumbers, codeArgs, HEAD_LIMIT, repoTarget } from "../src/lib/code-tool-args.js";
import {
  diffRequest,
  grepCall,
  grepRequest,
  readRequest,
  rewriteCodeHints,
} from "../src/lib/code-tools.js";
import { TYPE_GLOBS } from "../src/lib/grep-args.js";

const HEADER =
  "Library: /colinhacks/zod at v3.24.2 (commit 0123456789ab, the commit the docs were built from) | License: MIT";

// Summary lines as the server's lib/code/format.ts writes them.
describe("isEmptyCodeResult", () => {
  test("finds an empty summary line after the header", () => {
    for (const summary of [
      '0 matching lines in 0 files for "parse"',
      'at least 0 matching lines in 0 files for "parse"',
      '0 references in 0 files to "parse"',
      "0 entries in src",
      "Symbols in src/a.ts (0 of 0):",
      "Exported API (0 of 0 symbols):",
      '0 definitions for "parse":',
    ]) {
      expect(isEmptyCodeResult(`${HEADER}\n${summary}`), summary).toBe(true);
    }
  });

  test("counts results and ignores the library source", () => {
    expect(isEmptyCodeResult(`${HEADER}\n3 matching lines in 1 file for "parse"`)).toBe(false);
    expect(isEmptyCodeResult(`${HEADER}\nExported API (1-50 of 120 symbols):`)).toBe(false);
    expect(
      isEmptyCodeResult(
        `${HEADER}\nFile: src/a.ts (lines 1-3)\n<library-source>\n0 entries in x\n</library-source>`
      )
    ).toBe(false);
  });
});

describe("retryMinutes", () => {
  test("reads the body's number, and the message's bound only from an older server", () => {
    const message =
      "Call again in about 30 seconds, and keep calling until it answers, for up to 3 minutes.";
    expect(retryMinutes({ message, retryMinutes: 10 })).toBe(10);
    expect(retryMinutes({ message })).toBe(3);
    expect(retryMinutes({ message: "The library source is being indexed." })).toBeUndefined();
  });
});

describe("indexingAnswer", () => {
  test("drops the server's advice to keep calling and sends the agent to query-docs", () => {
    const text = indexingAnswer(
      'Git tag "v4.7.0" is not a docs version of /honojs/hono, so its source is being indexed from the tag. A first index usually takes 1 to 3 minutes, and longer for a very large repository. Call again in about 30 seconds, and keep calling until it answers, for up to 3 minutes. Meanwhile, or after that, answer from query-docs.',
      "grep-code"
    );
    expect(text).toBe(
      'Git tag "v4.7.0" is not a docs version of /honojs/hono, so its source is being indexed from the tag. A first index usually takes 1 to 3 minutes, and longer for a very large repository. This is not an error. Do not wait: answer from query-docs now. If the source is still needed at the end of the task, call grep-code again. A large repository can take several such calls, for up to 3 minutes. After that, answer from query-docs only.'
    );
    expect(text).not.toMatch(/keep calling|call again/i);
  });

  test("works without a server message", () => {
    expect(indexingAnswer(undefined, "read-code")).toMatch(
      /^The library source is being indexed\. This is not an error\..*call read-code again\. A large repository can take several such calls\.$/
    );
  });

  test("keeps how long indexing has run, and says when to call again", () => {
    const text = indexingAnswer(
      "The source of /kubernetes/kubernetes at v1.24.0 is being indexed. Indexing started 7 minutes ago and is still running. A first index usually takes less than a minute, and longer for a very large repository or when many repositories wait to be indexed. Call again in about 90 seconds, and keep calling until it answers, for up to 10 minutes. Meanwhile, or after that, answer from query-docs.",
      "grep-code",
      90
    );
    expect(text).toContain("Indexing started 7 minutes ago and is still running.");
    expect(text).toContain(
      "call grep-code again after about 90 seconds; a call sooner than that gives this same answer."
    );
    expect(text).toContain("several such calls, for up to 10 minutes.");
    expect(text).not.toMatch(/keep calling|call again in/i);
  });
});

// Hint texts as the server's lib/code writes them, in terms of its operations and fields.
describe("rewriteCodeHints", () => {
  test("leaves paths, file names and quoted patterns alone", () => {
    expect(rewriteCodeHints("Next: read: packages/mcp/src/lib/query-code-tool.ts#L1-L40")).toBe(
      'Next: read-code with file_path "packages/mcp/src/lib/query-code-tool.ts", offset 1, limit 40'
    );
    expect(rewriteCodeHints("Next: read: src/ignore_case.py#L5-L45")).toContain(
      'file_path "src/ignore_case.py"'
    );
    expect(rewriteCodeHints('3 matching lines in 2 files for "fixed_strings"')).toBe(
      '3 matching lines in 2 files for "fixed_strings"'
    );
    expect(rewriteCodeHints("only_matching and invert_match cannot be used together.")).toBe(
      "-o and -v cannot be used together."
    );
    expect(rewriteCodeHints("No match. Try ignore_case: true, or query-code again.")).toBe(
      "No match. Try -i: true, or grep-code again."
    );
  });

  test("keeps a path with spaces whole", () => {
    expect(rewriteCodeHints("Next: read: docs/My File.md#L1-L40 | more: offset 20")).toBe(
      'Next: read-code with file_path "docs/My File.md", offset 1, limit 40 | more: offset 20'
    );
  });

  test("distinguishes a starting line from a one-line range", () => {
    expect(rewriteCodeHints("Next: read: a.ts#L10 | more: offset 20")).toBe(
      'Next: read-code with file_path "a.ts", offset 10 | more: offset 20'
    );
    expect(rewriteCodeHints("Next: read: a.ts#L10-L10")).toBe(
      'Next: read-code with file_path "a.ts", offset 10, limit 1'
    );
    const input = { repo: "koajs/koa", file_path: "a.ts", offset: 10 };
    expect(readRequest(input)).toMatchObject({ request: { path: "a.ts#L10" } });
    expect(readRequest({ ...input, limit: 1 })).toMatchObject({
      request: { path: "a.ts#L10-L10" },
    });
  });

  test("reads the shorter of a range and a different limit, and says so", () => {
    const read = (file_path: string, limit: number, offset?: number) =>
      readRequest({ repo: "koajs/koa", file_path, limit, offset });
    expect(read("a.ts#L10-L20", 5)).toMatchObject({
      request: { path: "a.ts#L10-L14" },
      notice: "The range #L10-L20 and limit 5 differ. Using the shorter one: lines 10-14.",
    });
    expect(read("a.ts:10-20", 200, 10)).toMatchObject({
      request: { path: "a.ts#L10-L20" },
      notice: "The range :10-20 and limit 200 differ. Using the shorter one: lines 10-20.",
    });
    expect(read("a.ts#L10-L20", 11)).toMatchObject({
      request: { path: "a.ts#L10-L20" },
      notice: "",
    });
    expect(read("a.ts#L10-L20", 5, 12)).toBe(
      "Conflicting file_path and offset. Pass one starting line."
    );
  });

  test("turns a Next: read hint into a read-code call", () => {
    expect(rewriteCodeHints("Next: read: src/client.ts#L40-L80 | more: offset 20")).toBe(
      'Next: read-code with file_path "src/client.ts", offset 40, limit 41 | more: offset 20'
    );
    expect(rewriteCodeHints("Next: read: src/client.ts")).toBe(
      'Next: read-code with file_path "src/client.ts"'
    );
  });

  test("keeps the full selector when a read needs another page", () => {
    expect(rewriteCodeHints("Next: read: a.ts#L10-L209")).toBe(
      'Next: read-code with file_path "a.ts", offset 10, limit 200'
    );
    expect(rewriteCodeHints("Next: read: a.ts#L10-L210 | more: offset 20")).toBe(
      'Next: read-code with file_path "a.ts#L10-L210" | more: offset 20'
    );
  });

  test("turns the diff API's hints into code tool calls", () => {
    expect(
      rewriteCodeHints(
        'One hunk of src/a.ts is larger than max_patch_bytes and was cut. Read the rest with query-code operation "read" and path "src/a.ts#L10-L400".'
      )
    ).toBe(
      'One hunk of src/a.ts is larger than max_patch_bytes and was cut. Read the rest with read-code with file_path "src/a.ts#L10-L400".'
    );
    expect(rewriteCodeHints("Source code diff failed. Use query-code for now.")).toBe(
      "Source code diff failed. Use grep-code or read-code for now."
    );
  });

  test("names the tool for each operation and the tool's own flags", () => {
    expect(
      rewriteCodeHints(
        'No file src/x.ts in the indexed source. Use operation "list" to see the files.'
      )
    ).toBe("No file src/x.ts in the indexed source. Find the files with glob-code.");
    expect(
      rewriteCodeHints(
        'Read the file with operation "read" and path "src/a.ts" (ctx7 code: --op read --path src/a.ts)'
      )
    ).toBe('Read the file: read-code with file_path "src/a.ts"');
    expect(
      rewriteCodeHints(
        'Read the file with operation "read" and path "app/(auth)/page.tsx" (ctx7 code: --op read --path app/(auth)/page.tsx)'
      )
    ).toBe('Read the file: read-code with file_path "app/(auth)/page.tsx"');
    expect(rewriteCodeHints('Use operation "grep" or "definition" now.')).toBe(
      'Use grep-code or "definition" now.'
    );
    expect(rewriteCodeHints('or use operation "definition".')).toBe(
      'or use find-symbol with operation "definition".'
    );
    expect(rewriteCodeHints("Pass fixed_strings: true for text, or try ignore_case: true.")).toBe(
      "Pass -F: true for text, or try -i: true."
    );
  });

  test("drops the API's CLI syntax, whatever the step", () => {
    expect(
      rewriteCodeHints(
        `No file matches. Use operation "list" with glob "**/a(b).ts" (ctx7 code: --op list -g '**/a(b).ts'), or search the name.`
      )
    ).toBe(`No file matches. Use glob-code with glob "**/a(b).ts", or search the name.`);
    expect(rewriteCodeHints('Try operation "grep" (ctx7 code: --op grep -e "x)y").')).toBe(
      "Try grep-code."
    );
  });

  test("leaves library source as it is", () => {
    const source =
      '<library-source>\nconst fixed_strings = opts.operation "read";\nNext: read: x\n</library-source>';
    expect(rewriteCodeHints(`Next: read: src/a.ts#L1-L2\n${source}\nset fixed_strings`)).toBe(
      `Next: read-code with file_path "src/a.ts", offset 1, limit 2\n${source}\nset -F`
    );
  });
});

describe("repoTarget", () => {
  const id = (repo: string, version?: string) => repoTarget(repo, version);
  test("reads any GitHub or Context7 URL as /owner/repo, and a bare owner/repo with its slash", () => {
    expect(id("https://github.com/pydantic/pydantic-core.git").libraryId).toBe(
      "/pydantic/pydantic-core"
    );
    expect(id("pydantic/pydantic-core.git").libraryId).toBe("/pydantic/pydantic-core");
    expect(id("pydantic/pydantic-core.git@v2").libraryId).toBe("/pydantic/pydantic-core@v2");
    expect(id("pydantic/pydantic-core/").libraryId).toBe("/pydantic/pydantic-core/");
    expect(id("https://github.com/a/b/pull/12/files").libraryId).toBe("/a/b");
    expect(id("github.com/a/b/commit/abc123").libraryId).toBe("/a/b");
    expect(id("https://context7.com/vercel/next.js").libraryId).toBe("/vercel/next.js");
    expect(id("https://context7.com/vercel/next.js/v15.1.0?tab=code").libraryId).toBe(
      "/vercel/next.js/v15.1.0"
    );
    expect(id(" colinhacks/zod ").libraryId).toBe("/colinhacks/zod");
    expect(id("/vercel/next.js/v15.1.0").libraryId).toBe("/vercel/next.js/v15.1.0");
    expect(id("websites/react_dev").libraryId).toBe("/websites/react_dev");
  });

  test("keeps a URL's tree or blob ref as the version, unless one was passed", () => {
    expect(id("github.com/vercel/next.js/tree/canary/packages")).toEqual({
      libraryId: "/vercel/next.js",
      version: "canary",
    });
    expect(id("https://github.com/a/b/blob/release%401.0/x.ts#L3")).toEqual({
      libraryId: "/a/b",
      version: "release@1.0",
    });
    expect(id("https://github.com/a/b/tree/main", "v2.0.0").version).toBe("v2.0.0");
    expect(id("https://github.com/a/b").version).toBeUndefined();
  });
});

describe("grepCall with several paths", () => {
  const globs = (paths: string[], rest: object = {}) => {
    const call = grepCall({ repo: "/a/b", pattern: "x", path: paths.join("\n"), ...rest });
    return typeof call === "string" ? call : call.request.glob;
  };

  test("searches each file or folder, with the globs inside each", () => {
    expect(globs(["./src/", "README.md"])).toEqual(["{src,src/**}", "{README.md,README.md/**}"]);
    expect(globs(["src", "lib"], { glob: "*.ts\n!*.test.ts" })).toEqual([
      "{src,src/**/*.ts}",
      "{lib,lib/**/*.ts}",
      "!*.test.ts",
    ]);
    expect(globs(["app/[id]", "lib"], { type: "py" })).toEqual([
      "{app/[[]id[]],app/[[]id[]]/**/*.{py,pyi}}",
      "{lib,lib/**/*.{py,pyi}}",
    ]);
    expect(globs(["src", "."], { glob: "*.ts" })).toEqual(["*.ts"]);
    // A blank line is not the whole repository.
    expect(globs(["lib", "", "docs"])).toEqual(["{lib,lib/**}", "{docs,docs/**}"]);
  });

  test("refuses what it cannot combine", () => {
    expect(globs(["a", "b", "c", "d", "e"])).toMatch(/at most 4 paths/);
    expect(globs(["a", "b"], { glob: "src/**/*.ts" })).toMatch(/glob of file names/);
    expect(globs(["a".repeat(120), "b"])).toMatch(/too long/);
    expect(globs(["a", "b.ts#L1-L5"])).toMatch(/searches whole files/);
  });
});

describe("grepRequest", () => {
  const base = { repo: "/a/b", pattern: "x" };

  test("refuses a type with an include glob, which would widen the search", () => {
    expect(grepRequest({ ...base, type: "ts", glob: "src/**" })).toMatch(/not both/);
  });

  test("adds a type's globs to an exclude glob", () => {
    const request = grepRequest({ ...base, type: "py", glob: "!**/test/**" });
    expect(typeof request === "object" && request.glob).toEqual(["!**/test/**", "*.{py,pyi}"]);
  });

  test("keeps every type within the API's glob limits", () => {
    for (const [type, globs] of Object.entries(TYPE_GLOBS)) {
      expect(globs.length, type).toBeLessThanOrEqual(3);
      for (const glob of globs) expect(glob.length, type).toBeLessThanOrEqual(200);
    }
  });

  test("sends a repository URL to the API as its library ID", () => {
    const request = grepRequest({ ...base, repo: "https://github.com/pydantic/pydantic-core" });
    expect(typeof request === "object" && request.libraryId).toBe("/pydantic/pydantic-core");
  });
});

describe("diffRequest", () => {
  test("reads the repository and a tree URL's ref like the other code tools", () => {
    expect(
      diffRequest({ repo: "https://github.com/honojs/hono/tree/v4.0.0", base: "v3.12.0" })
    ).toMatchObject({ libraryId: "/honojs/hono", base: "v3.12.0", version: "v4.0.0" });
    expect(diffRequest({ repo: "expressjs/express", base: "4.18.2", version: "5.0.0" })).toEqual(
      expect.objectContaining({ libraryId: "/expressjs/express", base: "4.18.2", version: "5.0.0" })
    );
  });
});

describe("codeArgs repository revisions", () => {
  const parse = (repo: string, version?: string) => {
    const issues: string[] = [];
    const ctx = { addIssue: (i: { message: string }) => issues.push(i.message) };
    const args = codeArgs({ repo, ...(version ? { version } : {}) }, ctx as never, { repo: [] });
    return { version: args?.version, issues };
  };

  test("reads a revision only from Context7 IDs, Context7 URLs and owner/repo@tag", () => {
    const other = parse("gitlab.com/acme/widgets");
    expect(other.version).toBeUndefined();
    expect(other.issues.join(" ")).toContain("Pass owner/repo");
    expect(parse("/vercel/next.js/v15.1.0")).toEqual({ version: "v15.1.0", issues: [] });
    expect(parse("https://context7.com/vercel/next.js/v15.1.0").version).toBe("v15.1.0");
    expect(parse("colinhacks/zod@v3")).toEqual({ version: "v3", issues: [] });
  });
});

describe("head_limit 0", () => {
  test("means the largest page, as in Claude Code's Grep, and other values still clamp", () => {
    const clamp = clampNumbers({ head_limit: HEAD_LIMIT, offset: [0, 10_000] });
    for (const [given, want] of [
      [0, 500],
      ["0", 500],
      [-5, 1],
      [0.5, 1],
      [-0.5, 1],
      ["0.5", 1],
      [7, 7],
      [900, 500],
    ] as const)
      expect(clamp({ head_limit: given }), String(given)).toEqual({ head_limit: want });
    // offset has no such rule: 0 stays 0.
    expect(clamp({ offset: 0 })).toEqual({ offset: 0 });
  });
});
