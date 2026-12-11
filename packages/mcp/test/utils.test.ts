import { describe, expect, test } from "vitest";
import { CLIENT_INFO_META_KEY } from "@modelcontextprotocol/server";
import {
  clientConversationId,
  envelopeClientInfo,
  extractClientInfoFromUserAgent,
  formatSearchResults,
  hasSourceCode,
} from "../src/lib/utils.js";
import type { SearchResult } from "../src/lib/types.js";

const searchResult: SearchResult = {
  id: "/vercel/next.js",
  title: "Next.js",
  description: "The React Framework",
  branch: "main",
  lastUpdateDate: "2026-01-01",
  state: "finalized",
  totalTokens: 100,
  totalSnippets: 10,
};

const filterNotice =
  "**Note:** Your results only include libraries matching your teamspace's library filters. To adjust quality thresholds or blocked libraries, update your filters at https://context7.com/dashboard?tab=policies";

describe("formatSearchResults", () => {
  test("keeps the filter notice when no libraries match", () => {
    expect(formatSearchResults({ results: [], searchFilterApplied: true })).toBe(
      `${filterNotice}\n\nNo documentation libraries found matching your query.`
    );
  });

  test.each([false, undefined])("omits the filter notice when the flag is %s", (flag) => {
    expect(formatSearchResults({ results: [], searchFilterApplied: flag })).toBe(
      "No documentation libraries found matching your query."
    );
  });

  test("keeps populated search results after the filter notice", () => {
    const unfiltered = formatSearchResults({ results: [searchResult] });
    expect(formatSearchResults({ results: [searchResult], searchFilterApplied: true })).toBe(
      `${filterNotice}\n\n${unfiltered}`
    );
    expect(unfiltered).toContain("- Context7-compatible library ID: /vercel/next.js");
  });
});

// The request _meta envelope is untyped as of SDK 2.0.0, so
// envelopeClientInfo's probing of it is not compile-checked. These tests pin
// the expected shape so an SDK bump that changes it fails loudly.
describe("envelopeClientInfo", () => {
  test("extracts ide/version from a client-info envelope entry", () => {
    const envelope = {
      [CLIENT_INFO_META_KEY]: { name: "cursor", version: "2.2.44" },
    };
    expect(envelopeClientInfo(envelope)).toEqual({ ide: "cursor", version: "2.2.44" });
  });

  test("returns undefined when the envelope is missing or lacks client info", () => {
    expect(envelopeClientInfo(undefined)).toBeUndefined();
    expect(envelopeClientInfo({})).toBeUndefined();
  });
});

// Shapes captured from real clients' tools/call requests.
describe("clientConversationId", () => {
  test("reads the conversation ID a client puts in _meta", () => {
    const codex = {
      callId: "exec-4235f8d3-1ac3-40a0-941e-88aa6cbaa36e",
      threadId: "01a25f77-d5f9-7860-9e40-f843a595376a",
      sessionId: "01a25f77-d5f9-7860-9e40-f843a595376a",
      progressToken: 1,
    };
    expect(clientConversationId(codex)).toBe("01a25f77-d5f9-7860-9e40-f843a595376a");
    expect(clientConversationId({ "com.anthropic/session": "conv_1" })).toBe("conv_1");
    expect(clientConversationId({ "gen_ai.conversation.id": "c-2" })).toBe("c-2");
  });

  test("returns undefined when the client sends none or an unsafe value", () => {
    const claudeCode = {
      "claudecode/toolUseId": "toolu_01AVM3oKmjt56oYZ4euETY9K",
      progressToken: 3,
    };
    expect(clientConversationId(claudeCode)).toBeUndefined();
    expect(clientConversationId(undefined)).toBeUndefined();
    expect(clientConversationId({ sessionId: 42 })).toBeUndefined();
    expect(clientConversationId({ sessionId: "a b" })).toBeUndefined();
    expect(clientConversationId({ sessionId: "x".repeat(129) })).toBeUndefined();
  });
});

describe("hasSourceCode", () => {
  test("marks Git repository libraries, not websites or llms.txt", () => {
    expect(hasSourceCode({ id: "/colinhacks/zod", branch: "main" })).toBe(true);
    expect(hasSourceCode({ id: "/websites/zod_dev", branch: "_contextdev_" })).toBe(false);
    expect(hasSourceCode({ id: "/llmstxt/zod_dev_llms_txt", branch: "_llmstxt_" })).toBe(false);
  });
});

describe("extractClientInfoFromUserAgent", () => {
  test("reads a product name with spaces, as VS Code sends its long name", () => {
    expect(extractClientInfoFromUserAgent("Visual Studio Code/1.107.0")).toEqual({
      ide: "Visual Studio Code",
      version: "1.107.0",
    });
    expect(extractClientInfoFromUserAgent("Visual Studio Code - Insiders/1.108.0-insider")).toEqual(
      { ide: "Visual Studio Code - Insiders", version: "1.108.0-insider" }
    );
  });

  test("reads single-word names as before", () => {
    expect(extractClientInfoFromUserAgent("Cursor/2.2.44 (darwin arm64)")).toEqual({
      ide: "Cursor",
      version: "2.2.44",
    });
    expect(extractClientInfoFromUserAgent("claude-code/2.0.71")).toEqual({
      ide: "claude-code",
      version: "2.0.71",
    });
  });

  test("returns undefined without a name and version", () => {
    expect(extractClientInfoFromUserAgent(undefined)).toBeUndefined();
    expect(extractClientInfoFromUserAgent("node")).toBeUndefined();
    expect(extractClientInfoFromUserAgent("/1.0")).toBeUndefined();
    expect(extractClientInfoFromUserAgent("Evil\r\nX-Injected: 1/1.0")).toBeUndefined();
    // A comment before the first slash is not a name.
    expect(
      extractClientInfoFromUserAgent("Claude-User (claude-code/2.0.14; +https://example.com)")
    ).toBeUndefined();
    expect(extractClientInfoFromUserAgent("Go (darwin/arm64) x/1")).toBeUndefined();
  });
});
