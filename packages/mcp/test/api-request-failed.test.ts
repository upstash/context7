import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fetchLibraryContext, requestFailedMessage, searchLibraries } from "../src/lib/api.js";

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fetchMock.mockReset();
});

describe("a Context7 API call that gets no answer", () => {
  test("names a timeout without the exception text", () => {
    const error = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    expect(requestFailedMessage("Fetching library context", error)).toBe(
      "Fetching library context failed: the Context7 API did not answer in time. Please try again later."
    );
  });

  test("names a timeout that fetch wraps in a TypeError", () => {
    const cause = Object.assign(new Error("connect timed out"), {
      code: "UND_ERR_CONNECT_TIMEOUT",
    });
    expect(
      requestFailedMessage("Searching libraries", new TypeError("fetch failed", { cause }))
    ).toBe(
      "Searching libraries failed: the Context7 API did not answer in time. Please try again later."
    );
  });

  test("names an invalid response when the search body is not JSON", async () => {
    fetchMock.mockResolvedValue(new Response("<html>", { status: 200 }));

    const search = await searchLibraries("routing", "next.js");
    expect(search.error).toBe(
      "Searching libraries failed: the Context7 API returned an invalid response. Please try again later."
    );
  });

  test.each(["null", "{}", '{"results":null}', '{"message":"maintenance"}'])(
    "names an invalid response when the search body has no results list: %s",
    async (body) => {
      fetchMock.mockResolvedValue(new Response(body, { status: 200 }));

      const search = await searchLibraries("routing", "next.js");
      expect(search.error).toBe(
        "Searching libraries failed: the Context7 API returned an invalid response. Please try again later."
      );
    }
  );

  test("keeps an empty results list as an answer", async () => {
    fetchMock.mockResolvedValue(Response.json({ results: [] }));

    const search = await searchLibraries("routing", "next.js");
    expect(search).toMatchObject({ results: [] });
    expect(search.error).toBeUndefined();
  });

  test("names a network failure without the exception text, and logs the exception", () => {
    const error = new TypeError("fetch failed");
    expect(requestFailedMessage("Searching libraries", error)).toBe(
      "Searching libraries failed: the Context7 API could not be reached. Please try again later."
    );
    expect(console.error).toHaveBeenCalledWith("Searching libraries:", error);
  });

  test("query-docs and resolve-library-id show the fixed message", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed: getaddrinfo ENOTFOUND context7.com"));

    const context = await fetchLibraryContext({ query: "routing", libraryId: "/vercel/next.js" });
    expect(context).toEqual({
      data: "Fetching library context failed: the Context7 API could not be reached. Please try again later.",
      outcome: "error",
    });

    const search = await searchLibraries("routing", "next.js");
    expect(search.error).toBe(
      "Searching libraries failed: the Context7 API could not be reached. Please try again later."
    );
    expect(JSON.stringify([context, search])).not.toMatch(/TypeError|ENOTFOUND/);
  });
});
