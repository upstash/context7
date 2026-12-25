import { describe, expect, test } from "vitest";
import { pickApiKey } from "../src/lib/mcp-http-auth.js";

describe("pickApiKey", () => {
  test.each([
    ["ctx7sk-abc", "ctx7sk-abc"],
    ["  ctx7sk-abc  ", "ctx7sk-abc"],
    ["ctx7sk-a$b", "ctx7sk-a$b"],
    // A wrong key is not a placeholder: the API still rejects it, so the user finds out.
    ["my-api-key", "my-api-key"],
  ])("uses %j", (input, apiKey) => {
    expect(pickApiKey([input])).toEqual({ apiKey, placeholderKey: false });
  });

  test.each([undefined, "", "   "])("treats %j as no key", (input) => {
    expect(pickApiKey([input])).toEqual({ apiKey: undefined, placeholderKey: false });
  });

  test.each([
    // Gemini CLI starts the extension with the literal "${CONTEXT7_API_KEY}"
    // when the user skips its API key prompt.
    "${CONTEXT7_API_KEY}",
    "${env:CONTEXT7_API_KEY}",
    "{env:CONTEXT7_API_KEY}",
    "$CONTEXT7_API_KEY",
    "YOUR_API_KEY",
    "<YOUR_API_KEY>",
    "your-api-key",
    "your_api_key_here",
    "your_key",
    "ctx7sk-...",
    "YOUR_CONTEXT7_API_KEY",
    "CONTEXT7_API_KEY",
  ])("ignores the placeholder %j", (input) => {
    expect(pickApiKey([input])).toEqual({ apiKey: undefined, placeholderKey: true });
  });

  test("a real key wins over a placeholder before it", () => {
    expect(pickApiKey(["${CONTEXT7_API_KEY}", "ctx7sk-abc"])).toEqual({
      apiKey: "ctx7sk-abc",
      placeholderKey: false,
    });
  });
});
