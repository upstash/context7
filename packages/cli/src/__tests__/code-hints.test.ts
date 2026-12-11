import { describe, expect, test } from "vitest";
import { rewriteCodeHints } from "../utils/code-hints.js";

describe("rewriteCodeHints", () => {
  test("turns a read hint into a command", () => {
    expect(
      rewriteCodeHints(
        "Next: more results: call again with offset 20 | read: src/a b.ts#L10-L40",
        "/acme/widgets",
        "v1.2.0"
      )
    ).toBe(
      "Next: more results: run again with --offset 20 | read: ctx7 code /acme/widgets --tag 'v1.2.0' --op read --path 'src/a b.ts#L10-L40'"
    );
  });

  test("names flags, not API fields", () => {
    expect(
      rewriteCodeHints(
        'Next: no matches: check the spelling, drop a glob, or try ignore_case: true | exact totals: call again with output_mode "count"',
        "/acme/widgets"
      )
    ).toBe(
      "Next: no matches: check the spelling, drop a glob, or try -i | exact totals: run again with -c"
    );
    expect(
      rewriteCodeHints(
        `'src/x.ts' is not in the indexed source. Use operation "list" to see the files.`,
        "/acme/widgets"
      )
    ).toBe("'src/x.ts' is not in the indexed source. List the files with --op list.");
  });

  test("leaves library source as it is", () => {
    const source = "<library-source>\nsrc/a.ts:1:read: x ignore_case: true\n</library-source>";
    expect(rewriteCodeHints(source, "/acme/widgets")).toBe(source);
  });
});
