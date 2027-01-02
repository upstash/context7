import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createSnapshotPoller } from "../src/lib/snapshot-poller.js";

const ASSERTION_KEY = "0123456789abcdef".repeat(4);

const json = (value: unknown) =>
  new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

function createPoller(missing?: { version: string }) {
  return createSnapshotPoller<{ version: string }>({
    label: "test",
    path: "/internal/mcp/test-snapshot",
    subject: "test-snapshot",
    missing,
    parse: (body) => body as { version: string },
  });
}

beforeEach(() => {
  vi.stubEnv("MCP_CLIENT_IP_ASSERTION_KEY", ASSERTION_KEY);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("snapshot poller", () => {
  test("a stopped poller schedules no more polls", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ version: "1" }))
    );
    const poller = createPoller();
    await poller.start();
    expect(poller.current).toEqual({ version: "1" });

    poller.stop();
    await vi.advanceTimersByTimeAsync(20_000);

    expect(vi.getTimerCount()).toBe(0);
  });

  test.each([200, 404])("a late %i after stop cannot restore a snapshot", async (status) => {
    let answer!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)))
    );
    const poller = createPoller({ version: "fallback" });
    const started = poller.start();

    poller.stop();
    answer(status === 404 ? new Response(null, { status }) : json({ version: "2" }));
    await started;

    expect(poller.current).toBeUndefined();
    expect(poller.lastReadAt).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("a restart while reading the body keeps only the new snapshot and timer", async () => {
    const poller = createPoller();
    const first = json({ version: "old" });
    vi.spyOn(first, "json").mockImplementation(async () => {
      await poller.start();
      return { version: "old" };
    });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce(json({ version: "new" }))
    );

    await poller.start();

    expect(poller.current).toEqual({ version: "new" });
    expect(vi.getTimerCount()).toBe(1);
    poller.stop();
  });
});
