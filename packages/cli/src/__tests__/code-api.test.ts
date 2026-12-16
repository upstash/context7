import { afterEach, describe, expect, test, vi } from "vitest";
import {
  CODE_REQUEST_TIMEOUT_MS,
  fetchWithTimeout,
  resolveLibrary,
  getLibraryCode,
  hasSourceCode,
  retryAfterSeconds,
} from "../utils/api.js";

describe("hasSourceCode", () => {
  test("marks Git repository libraries, not websites or llms.txt", () => {
    expect(hasSourceCode({ id: "/colinhacks/zod", branch: "main" })).toBe(true);
    expect(hasSourceCode({ id: "/websites/zod_dev", branch: "_contextdev_" })).toBe(false);
    expect(hasSourceCode({ id: "/llmstxt/zod_dev_llms_txt", branch: "_llmstxt_" })).toBe(false);
    expect(hasSourceCode({ id: "/acme/docs", branch: "_contextdev_" })).toBe(false);
  });
});

describe("retryAfterSeconds", () => {
  test("prefers the body, then a header in seconds or as an HTTP date", () => {
    expect(retryAfterSeconds(12, "99")).toBe(12);
    expect(retryAfterSeconds(undefined, "45")).toBe(45);
    const fromDate = retryAfterSeconds(undefined, new Date(Date.now() + 60_000).toUTCString());
    expect(fromDate).toBeGreaterThan(50);
    expect(fromDate).toBeLessThanOrEqual(60);
  });

  test("never gives NaN", () => {
    expect(retryAfterSeconds(undefined, "soon")).toBe(30);
    expect(retryAfterSeconds(undefined, null)).toBe(30);
  });
});

describe("request timeouts", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("passes a behavior question and its version and scope unchanged", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    await getLibraryCode("/a/b", "When does retry stop?", {
      operation: "behavior",
      path: "src/",
      version: "v1",
    });
    expect(Object.fromEntries(new URL(fetchMock.mock.calls[0]![0]).searchParams)).toMatchObject({
      operation: "behavior",
      pattern: "When does retry stop?",
      path: "src/",
      version: "v1",
    });
  });

  test("sends an implementation lookup with its source anchor and page", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    await getLibraryCode("/a/b", "Base.run", {
      operation: "implementations",
      path: "src/api.ts#L2",
      offset: 10,
    });
    const params = new URL(fetchMock.mock.calls[0]![0]).searchParams;
    expect(Object.fromEntries(params)).toMatchObject({
      operation: "implementations",
      pattern: "Base.run",
      path: "src/api.ts#L2",
      offset: "10",
    });
  });

  test("gives the code call a timeout longer than the server's 40 s wait", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("src/a.ts:1: x"));
    vi.stubGlobal("fetch", fetchMock);
    const timeout = vi.spyOn(AbortSignal, "timeout");

    await getLibraryCode("/a/b", "x");

    expect(timeout).toHaveBeenCalledWith(CODE_REQUEST_TIMEOUT_MS);
    expect(CODE_REQUEST_TIMEOUT_MS).toBeGreaterThan(40_000);
    expect(fetchMock.mock.calls[0]![1].signal).toBeInstanceOf(AbortSignal);
    timeout.mockRestore();
  });

  test("turns a timeout into a clear error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new DOMException("The operation timed out.", "TimeoutError"))
    );

    await expect(getLibraryCode("/a/b", "x")).rejects.toThrow(
      `Context7 did not answer within ${CODE_REQUEST_TIMEOUT_MS / 1000} seconds`
    );
  });

  test("turns a body that stalls after the headers into the same clear error", async () => {
    const stalled = new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(new DOMException("The operation timed out.", "TimeoutError"));
        },
      }),
      { status: 200 }
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(stalled));

    await expect(fetchWithTimeout("https://example.test", {}, 5_000)).rejects.toThrow(
      "Context7 did not answer within 5 seconds"
    );
  });

  test("keeps the status, headers and body of a full answer", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response('{"a":1}', { status: 202, headers: { "Retry-After": "30" } })
        )
    );

    const response = await fetchWithTimeout("https://example.test", {});

    expect(response.status).toBe(202);
    expect(response.headers.get("Retry-After")).toBe("30");
    expect(await response.json()).toEqual({ a: 1 });
  });

  test("passes other network errors through", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));

    await expect(fetchWithTimeout("https://example.test", {})).rejects.toThrow("fetch failed");
  });
});

describe("API key policy refusals", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test.each(["api_keys_disabled", "api_key_admins_only"])(
    "%s points CLI users to the MCP server with OAuth",
    async (code) => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            new Response(JSON.stringify({ error: code, message: "server text" }), { status: 403 })
          )
      );

      const result = await resolveLibrary("react", undefined, "ctx7sk-x");

      expect(result.error).toBe(code);
      expect(result.message).toContain("ctx7 CLI commands need an API key");
      expect(result.message).toContain("npx ctx7@latest setup --mcp --oauth");
    }
  );
});
