import { afterEach, describe, expect, test, vi } from "vitest";
import { Context7Error } from "@error";
import { createAbortState, wait } from "./abort";
import { HttpClient, type Context7Fetch } from "./index";

describe("createAbortState", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("cancels timeout timer and detaches sibling listeners when caller signal aborts", () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const sibling = new AbortController();
    const removeSpy = vi.spyOn(sibling.signal, "removeEventListener");
    const reason = new Error("user cancelled");
    const state = createAbortState([caller.signal, sibling.signal], 50);

    caller.abort(reason);
    vi.advanceTimersByTime(100);

    expect(state.signal?.aborted).toBe(true);
    expect(state.signal?.reason).toBe(reason);
    expect(state.timedOut()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(removeSpy).toHaveBeenCalledOnce();
    state.cleanup();
  });

  test("does not arm a timeout timer or leak sibling listeners when a signal is already aborted", () => {
    vi.useFakeTimers();
    const live = new AbortController();
    const aborted = new AbortController();
    const reason = new Error("already cancelled");
    aborted.abort(reason);

    const addSpy = vi.spyOn(live.signal, "addEventListener");
    const state = createAbortState([live.signal, aborted.signal], 50);
    vi.advanceTimersByTime(100);

    expect(state.signal?.aborted).toBe(true);
    expect(state.signal?.reason).toBe(reason);
    expect(state.timedOut()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(addSpy).not.toHaveBeenCalled();
    state.cleanup();
  });

  test("unregisters caller listeners when timeout fires first", () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const removeSpy = vi.spyOn(caller.signal, "removeEventListener");
    const state = createAbortState([caller.signal], 50);

    vi.advanceTimersByTime(50);

    expect(state.signal?.aborted).toBe(true);
    expect(state.timedOut()).toBe(true);
    expect(removeSpy).toHaveBeenCalledOnce();
    state.cleanup();
  });

  test("HttpClient preserves request_aborted instead of request_timeout when fetch settles after timeout", async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const customFetch = vi.fn<Context7Fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              setTimeout(() => reject(init.signal?.reason ?? new Error("aborted")), 40);
            },
            { once: true }
          );
        })
    );

    const client = new HttpClient({
      baseUrl: "https://example.com/api",
      fetch: customFetch,
      retry: false,
      timeout: 20,
    });

    const promise = client
      .request({ path: ["search"], signal: caller.signal })
      .catch((error) => error);

    caller.abort(new Error("user cancelled"));
    await vi.advanceTimersByTimeAsync(100);

    const error = await promise;
    expect(error).toBeInstanceOf(Context7Error);
    expect(error).toMatchObject({
      message: "Request was aborted",
      code: "request_aborted",
      retryable: false,
    });
  });
});

describe("wait", () => {
  test("rejects immediately when signal is already aborted even if milliseconds <= 0", async () => {
    const caller = new AbortController();
    const reason = new Error("stop retrying");
    caller.abort(reason);

    await expect(wait(0, caller.signal)).rejects.toBe(reason);
    await expect(wait(-10, caller.signal)).rejects.toBe(reason);
  });
});
