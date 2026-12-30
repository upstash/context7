import {
  McpServer,
  PROTOCOL_VERSION_META_KEY,
  ProtocolError,
  createMcpHandler,
} from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("../src/lib/auth-lifecycle-telemetry.js", () => ({ recordToolCallTelemetry: vi.fn() }));
vi.mock("../src/lib/telemetry-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telemetry-runtime.js")>()),
  recordToolCallOutcome: vi.fn(),
  recordCodeRequest: vi.fn(),
}));

import { recordToolCallTelemetry } from "../src/lib/auth-lifecycle-telemetry.js";
import { recordCodeRequest, recordToolCallOutcome } from "../src/lib/telemetry-runtime.js";
import {
  CODE_TASK_TTL_MS,
  CODE_TASK_WAIT_MS,
  MAX_TASK_ID_LENGTH,
  TASKS_EXTENSION,
  cancelCodeTask,
  clientDeclaresTasks,
  createCodeTask,
  endHeldTaskPolls,
  getCodeTask,
  parseCodeTaskId,
  pollSeconds,
} from "../src/lib/code-task.js";
import { codeToolResult, registerCodeTools } from "../src/lib/code-tools.js";
import { asWritten, withoutQueryDocs } from "../src/lib/without-query-docs.js";
import type { ClientContext } from "../src/lib/types.js";

const API_TASK = "AbCdEfGhIjKlMnOpQrStUv";
const TASK = `grep-code.${API_TASK}`;
const CALLER: ClientContext = { transport: "http", apiKey: "ctx7sk-one" };
const T0 = 1_800_000_000_000;
const MESSAGE = "The source of /honojs/hono at v4.7.0 is being indexed.";
const BOUND =
  "Call again in about 60 seconds, and keep calling until it answers, for up to 1 minute.";
const RESULT_TEXT = 'Library: /honojs/hono at v4.7.0\n2 matching lines in 1 files for "serve"';
const MODERN = { [PROTOCOL_VERSION_META_KEY]: "2026-07-28" };

const created = (extra: Record<string, string> = {}) => ({
  "X-Context7-Task-Created": String(T0),
  ...extra,
});
function indexing202(retryAfter = 60, taskId?: string, headers = created()): Response {
  return Response.json(
    {
      error: "indexing",
      message: `${MESSAGE} ${BOUND}`,
      retryAfter,
      ...(taskId ? { taskId } : {}),
    },
    { status: 202, headers }
  );
}
const result200 = (headers = created()) => new Response(RESULT_TEXT, { headers });

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

beforeEach(() => {
  vi.mocked(recordToolCallTelemetry).mockClear();
  vi.mocked(recordToolCallOutcome).mockClear();
  vi.mocked(recordCodeRequest).mockClear();
  fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const poll = async (seconds: number, taskId = TASK, context = CALLER) =>
  getCodeTask(parseCodeTaskId(taskId), context, codeToolResult, {
    now: () => T0 + seconds * 1000,
  });

test("code nudges belong to the response and do not carry over to a task poll", async () => {
  const { fetchCodeTask, fetchLibraryCode } = await import("../src/lib/api.js");
  const ctx: ClientContext = Object.freeze({ transport: "stdio" });
  const headers = created({ "X-Context7-Auth-Prompt": "1" });
  fetchMock
    .mockResolvedValueOnce(indexing202(60, API_TASK, headers))
    .mockResolvedValueOnce(result200())
    .mockResolvedValueOnce(Response.json({ error: "path_not_indexed" }, { status: 404, headers }));
  const call = await fetchLibraryCode({ libraryId: "/honojs/hono" }, ctx, "grep-code", {
    task: true,
  });
  expect(call).toMatchObject({ signIn: "nudge", indexing: { taskId: API_TASK } });
  expect((await fetchCodeTask(API_TASK, ctx, "grep-code")).signIn).toBeUndefined();
  const replay = await fetchCodeTask(API_TASK, ctx, "grep-code");
  expect(replay).toMatchObject({ signIn: "nudge", createdAt: T0 });
  expect(replay.ended).toBeUndefined();
});

test("a code tool never requests quota sign-in", async () => {
  const { fetchLibraryCode } = await import("../src/lib/api.js");
  fetchMock.mockResolvedValueOnce(
    Response.json(
      { error: "Quota Exceeded" },
      {
        status: 429,
        headers: { "X-Context7-Lazy-Auth": "1", "Context7-Quota-Tier": "anonymous" },
      }
    )
  );
  const answer = await fetchLibraryCode(
    { libraryId: "/honojs/hono" },
    { lazyAuth: true },
    "grep-code"
  );
  expect(answer.outcome).toBe("error");
  expect(answer.signIn).toBeUndefined();
});

test.each([
  ["grep-code", "legacy"],
  ["find-symbol", "legacy"],
] as const)(
  "forwards the expected operation for %s polls and cancellations",
  async (tool, operation) => {
    const { fetchCodeTask } = await import("../src/lib/api.js");
    for (const method of ["GET", "DELETE"] as const) {
      fetchMock.mockResolvedValueOnce(result200());
      await fetchCodeTask(API_TASK, CALLER, tool, method);
      expect(fetchMock.mock.calls.at(-1)?.[1]).toMatchObject({
        method,
        headers: { "X-Context7-Code-Operation": operation },
      });
    }
  }
);
test.each([
  ["empty", "not_found"],
  ["ambiguous", "invalid"],
  ["stale_target", "invalid"],
  ["unsupported", "unavailable"],
  ["inconclusive", "unavailable"],
])("records %s without reporting a successful lookup", async (status, outcome) => {
  const { fetchCodeTask } = await import("../src/lib/api.js");
  fetchMock.mockResolvedValueOnce(result200(created({ "X-Context7-Code-Outcome": status })));
  expect((await fetchCodeTask(API_TASK, CALLER, "find-symbol")).outcome).toBe(outcome);
});

test.each([
  [409, "stale_target", "invalid"],
  [409, "stale_page", "invalid"],
  [404, "operation_unavailable", "unavailable"],
] as const)(
  "classifies %s %s on both a direct call and a replay",
  async (status, error, outcome) => {
    const { fetchCodeTask, fetchLibraryCode } = await import("../src/lib/api.js");
    const message = "Use the API's recovery instructions.";
    const reply = () => Response.json({ error, message }, { status, headers: created() });
    fetchMock.mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply());
    const direct = await fetchLibraryCode(
      { libraryId: "/honojs/hono", operation: "references", pattern: "serve" },
      CALLER,
      "find-symbol"
    );
    const replay = await fetchCodeTask(API_TASK, CALLER, "find-symbol");
    expect(direct).toMatchObject({ data: message, outcome });
    expect(replay).toMatchObject({ data: message, outcome, createdAt: T0 });
    expect(replay.ended).toBeUndefined();
    expect(console.error).not.toHaveBeenCalled();
  }
);

test.each([
  [409, "stale_target", "invalid", "Resolve the target again"],
  [409, "stale_page", "invalid", "Restart at offset zero"],
  [404, "operation_unavailable", "unavailable", "Use query-docs"],
] as const)(
  "gives recovery guidance for %s %s without a message",
  async (status, error, outcome, hint) => {
    const { fetchCodeTask } = await import("../src/lib/api.js");
    fetchMock.mockResolvedValueOnce(Response.json({ error }, { status }));
    const answer = await fetchCodeTask(API_TASK, CALLER, "find-symbol");
    expect(answer).toMatchObject({ outcome, data: expect.stringContaining(hint) });
    expect(answer.ended).toBeUndefined();
    expect(console.error).not.toHaveBeenCalled();
  }
);

test("a task's final 404 with a code and no message keeps the code, not the missing-library text", async () => {
  const { fetchCodeTask } = await import("../src/lib/api.js");
  fetchMock.mockResolvedValueOnce(Response.json({ error: "symbol_not_found" }, { status: 404 }));
  const answer = await fetchCodeTask(API_TASK, CALLER, "find-symbol");
  expect(answer.data).toContain("symbol_not_found");
  expect(answer.data).not.toContain("does not exist");
});

test("cancellation keeps all 404 responses opaque because DELETE never replays the operation", async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({ error: "operation_unavailable", message: "Private details" }, { status: 404 })
  );
  await expect(cancelCodeTask(parseCodeTaskId(TASK), CALLER)).rejects.toThrow("Unknown task");
});

test("a replay reads only a missing task, or a 404 without an error code, as unknown", async () => {
  const { fetchCodeTask } = await import("../src/lib/api.js");
  for (const reply of [
    () => Response.json({ error: "task_not_found" }, { status: 404 }),
    () => new Response("Not found", { status: 404 }),
  ]) {
    fetchMock.mockResolvedValueOnce(reply());
    expect(await fetchCodeTask(API_TASK, CALLER, "find-symbol")).toEqual({
      data: "",
      outcome: "not_found",
      ended: "unknown",
    });
  }
});

test("a task whose final answer is a 404 gives that answer, not an unknown task", async () => {
  const { fetchCodeTask } = await import("../src/lib/api.js");
  for (const error of ["path_not_indexed", "symbol_not_found", "version_not_found"]) {
    const message = `'does/not/exist.ts' is not in the indexed source (${error}).`;
    fetchMock.mockResolvedValueOnce(
      Response.json({ error, message }, { status: 404, headers: created() })
    );
    const answer = await fetchCodeTask(API_TASK, CALLER, "read-code" as never);
    expect(answer).toMatchObject({ data: message, createdAt: T0 });
    expect(answer.ended).toBeUndefined();
  }
  // Polled through tasks/get, the answer is the task's result, not a protocol error.
  fetchMock.mockResolvedValueOnce(
    Response.json(
      { error: "path_not_indexed", message: "'does/not/exist.ts' is not in the indexed source." },
      { status: 404, headers: created() }
    )
  );
  const view = await poll(60);
  expect(view.status).toBe("completed");
  expect(JSON.stringify(view.result)).toContain("is not in the indexed source");
});

describe("clientDeclaresTasks", () => {
  const envelope = (capabilities: unknown, meta: object = MODERN) => ({
    ...meta,
    "io.modelcontextprotocol/clientCapabilities": capabilities,
  });
  const tasks = { extensions: { [TASKS_EXTENSION]: {} } };

  test("is true only for a 2026-07-28 request that declares the extension", () => {
    expect(clientDeclaresTasks(envelope(tasks))).toBe(true);
    expect(
      clientDeclaresTasks(envelope({ extensions: { "io.modelcontextprotocol/ui": {} } }))
    ).toBe(false);
    expect(clientDeclaresTasks(envelope({ elicitation: {} }))).toBe(false);
    expect(clientDeclaresTasks(envelope(undefined))).toBe(false);
    expect(clientDeclaresTasks(undefined)).toBe(false);
  });

  test("is false for a 2025-era request, whatever its _meta holds", () => {
    expect(clientDeclaresTasks(envelope(tasks, {}))).toBe(false);
    expect(
      clientDeclaresTasks(envelope(tasks, { [PROTOCOL_VERSION_META_KEY]: "2025-11-25" }))
    ).toBe(false);
  });
});

describe("createCodeTask", () => {
  test("names the tool and the API's task, and asks for a poll at once, which the API holds", () => {
    const task = createCodeTask(
      "grep-code",
      { message: MESSAGE, retryAfter: 90, taskId: API_TASK },
      T0
    );
    expect(task).toMatchObject({
      taskId: TASK,
      status: "working",
      ttlMs: CODE_TASK_TTL_MS,
      pollIntervalMs: 1_000,
      createdAt: new Date(T0).toISOString(),
    });
    expect(task?.statusMessage).toContain(MESSAGE);
    // Only this call waits: the status does not tell the agent to stop using the other code tools.
    expect(task?.statusMessage).not.toMatch(/do not call the code tools/i);
    expect(task!.taskId.length).toBeLessThanOrEqual(MAX_TASK_ID_LENGTH);
  });

  test("makes no task when the API named none", () => {
    expect(createCodeTask("grep-code", { message: MESSAGE, retryAfter: 60 })).toBeNull();
  });
});

describe("poll interval", () => {
  test("is never below retryAfter, and at least 30 seconds", () => {
    for (const retryAfter of [undefined, 1, 29.2, 30, 45.5, 60, 120]) {
      expect(pollSeconds(retryAfter)).toBeGreaterThanOrEqual(retryAfter ?? 0);
      expect(pollSeconds(retryAfter)).toBeGreaterThanOrEqual(30);
    }
  });

  test("is one second after a poll the API held, but not after one it answered at once", async () => {
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const after = async (seconds: number, response: () => Response) => {
      fetchMock.mockImplementationOnce(async () => {
        clock += seconds * 1000;
        return response();
      });
      return (await poll(60)).pollIntervalMs;
    };
    expect(await after(30.1, () => indexing202(25))).toBe(1_000);
    expect(await after(0.1, () => indexing202(45))).toBe(45_000);
    expect(await after(30.1, () => new Response("bad gateway", { status: 502 }))).toBe(30_000);
  });
});

describe("getCodeTask", () => {
  test("polls the API's task with the poll's credential", async () => {
    fetchMock.mockResolvedValue(indexing202());
    await poll(60, TASK, { apiKey: "ctx7sk-refreshed" });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toMatch(new RegExp(`/v2/code/tasks/${API_TASK}\\?wait=30$`));
    expect(init?.method).toBe("GET");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer ctx7sk-refreshed");
  });

  test("reads the clock after a held poll, for the wait it records and the 30 minute limit", async () => {
    let now = T0 + (CODE_TASK_WAIT_MS - 10_000);
    fetchMock.mockImplementation(async () => {
      now += 30_000;
      return indexing202();
    });
    const view = await getCodeTask(parseCodeTaskId(TASK), CALLER, codeToolResult, {
      now: () => now,
    });
    expect(view).toMatchObject({
      status: "completed",
      lastUpdatedAt: new Date(T0 + CODE_TASK_WAIT_MS + 20_000).toISOString(),
    });
  });

  test("ends the API request when the client aborts the poll, and reports no API failure", async () => {
    const client = new AbortController();
    let upstream: AbortSignal | null | undefined;
    fetchMock.mockImplementation((_url, init) => {
      upstream = init?.signal;
      return new Promise((_resolve, reject) =>
        upstream!.addEventListener("abort", () => reject(upstream!.reason))
      );
    });
    const pending = getCodeTask(parseCodeTaskId(TASK), CALLER, codeToolResult, {
      signal: client.signal,
    });
    await vi.waitFor(() => expect(upstream).toBeDefined());
    client.abort();
    await expect(pending).rejects.toThrow();
    expect(upstream?.aborted).toBe(true);
    expect(recordCodeRequest).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  test("answers working with the API's message, interval and creation time", async () => {
    fetchMock.mockResolvedValue(indexing202(120));
    const view = await poll(60);
    expect(view).toMatchObject({
      taskId: TASK,
      status: "working",
      pollIntervalMs: 120_000,
      createdAt: new Date(T0).toISOString(),
    });
    expect(view.statusMessage).toContain(MESSAGE);
  });

  test("completes with the result the tool returns, and marks its outcome once", async () => {
    fetchMock.mockResolvedValueOnce(result200());
    const view = await poll(60);
    expect(view.status).toBe("completed");
    expect(view.result).toEqual({ content: [{ type: "text", text: RESULT_TEXT }] });
    fetchMock.mockResolvedValueOnce(result200(created({ "X-Context7-Task-Stored": "1" })));
    expect((await poll(1200)).result).toEqual(view.result);
    expect(vi.mocked(recordCodeRequest).mock.calls.map(([, observation]) => observation)).toEqual([
      { tool: "grep-code", operation: "legacy", phase: "poll", result: "success", waitSeconds: 60 },
      { tool: "grep-code", operation: "legacy", phase: "stored", result: "success" },
    ]);
    expect(vi.mocked(recordToolCallOutcome).mock.calls).toEqual([["success"]]);
    expect(recordToolCallTelemetry).not.toHaveBeenCalled();
  });

  test("completes with the tool's error result when the API refuses the request", async () => {
    fetchMock.mockResolvedValue(
      Response.json(
        { error: "index_failed", message: "The tag does not exist." },
        { status: 422, headers: created() }
      )
    );
    const view = await poll(60);
    expect(view.status).toBe("completed");
    expect(view.result).toMatchObject({ isError: true });
  });

  test("ends with the API's text, not an error, when the API ends the wait (index_pending)", async () => {
    const message =
      "The source has waited more than 10 minutes to be indexed. Stop calling for it now and answer from query-docs.";
    fetchMock.mockResolvedValue(
      Response.json({ error: "index_pending", message }, { status: 503, headers: created() })
    );
    const view = await poll(60);
    expect(view.status).toBe("completed");
    expect(view.result).toEqual({ content: [{ type: "text", text: message }] });
    expect(recordCodeRequest).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({ phase: "poll", result: "index_pending" })
    );
  });

  test("respects the throttle delay and stops if it outlasts the task", async () => {
    for (const delay of [59, 600, 3600]) {
      fetchMock.mockResolvedValueOnce(
        Response.json(
          { error: "rate_limited", message: "Too many requests." },
          { status: 429, headers: { "Retry-After": String(delay) } }
        )
      );
      expect(await poll(60)).toMatchObject(
        delay < 3600
          ? {
              status: "working",
              pollIntervalMs: delay * 1000,
              statusMessage: expect.stringMatching(
                /^Too many requests\. .*about \d+ (seconds|minutes).* Continue with query-docs meanwhile\.$/
              ),
            }
          : { status: "completed" }
      );
    }
  });

  test("bounds the throttle message and gives query-docs advice once", async () => {
    for (const message of ["Too many requests. Use query-docs while you wait.", "x".repeat(500)]) {
      fetchMock.mockResolvedValueOnce(
        Response.json(
          { error: "rate_limited", message },
          { status: 429, headers: created({ "Retry-After": "60" }) }
        )
      );
      const view = await poll(60);
      expect(view.statusMessage!.length).toBeLessThanOrEqual(300);
      expect(view.statusMessage!.match(/query-docs/g)).toHaveLength(1);
    }
  });

  test("waits on after the API's per-caller rate limit", async () => {
    fetchMock.mockResolvedValue(
      Response.json(
        { error: "rate_limited", message: "Too many requests." },
        { status: 429, headers: created({ "Retry-After": "20" }) }
      )
    );
    expect(await poll(60)).toMatchObject({ status: "working", pollIntervalMs: 30_000 });
  });

  test("waits on after a timeout, a gateway error or a busy code store", async () => {
    fetchMock.mockRejectedValueOnce(new Error("timeout"));
    expect((await poll(60)).status).toBe("working");
    fetchMock.mockResolvedValueOnce(new Response("Bad gateway", { status: 502 }));
    expect((await poll(120)).status).toBe("working");
    fetchMock.mockResolvedValueOnce(
      Response.json(
        { error: "code_search_unavailable", message: "Source code search is busy." },
        { status: 503, headers: created() }
      )
    );
    expect((await poll(180)).status).toBe("working");
  });

  test("keeps a live 503 index_failed poll working until the API stores a result", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json(
        { error: "index_failed", message: "The source could not be indexed." },
        { status: 503, headers: created() }
      )
    );
    expect((await poll(60)).status).toBe("working");
    expect(recordCodeRequest).toHaveBeenCalledWith(expect.any(Number), {
      tool: "grep-code",
      operation: "legacy",
      phase: "poll",
      result: "index_failed",
    });
  });

  test("completes with a stored final answer, such as a failed index, instead of waiting", async () => {
    fetchMock.mockResolvedValue(
      Response.json(
        { error: "index_failed", message: "The source could not be indexed." },
        { status: 503, headers: created({ "X-Context7-Task-Stored": "1" }) }
      )
    );
    const view = await poll(60);
    expect(view.status).toBe("completed");
    expect(JSON.stringify(view.result)).toContain("could not be indexed");
  });

  test("ends after the 30 minute wait and asks for no more calls", async () => {
    fetchMock.mockResolvedValue(indexing202());
    const view = await poll(CODE_TASK_WAIT_MS / 1000);
    expect(recordCodeRequest).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({
        phase: "poll",
        result: "expired",
        waitSeconds: CODE_TASK_WAIT_MS / 1000,
      })
    );
    expect(view.status).toBe("completed");
    expect(JSON.stringify(view.result)).toContain(MESSAGE);
    expect(JSON.stringify(view.result)).toContain("answer from query-docs");
    // The task has waited its 30 minutes, so the answer asks for no more calls.
    expect(JSON.stringify(view.result)).toContain("Do not call grep-code again for this version");
    expect(JSON.stringify(view.result)).not.toMatch(/several such calls/);
    expect(view.result).not.toHaveProperty("isError");
  });

  test("ends after the 30 minute wait when the API keeps timing out", async () => {
    // A timeout carries no creation time, so the poll's own clock stands in for it.
    fetchMock.mockResolvedValue(new Response("Bad gateway", { status: 502, headers: created() }));
    const view = await poll(CODE_TASK_WAIT_MS / 1000);
    expect(view.status).toBe("completed");
    expect(JSON.stringify(view.result)).toContain("Do not call grep-code again for this version");
  });

  test("answers cancelled for a cancelled task", async () => {
    fetchMock.mockResolvedValue(
      Response.json({ error: "task_cancelled" }, { status: 410, headers: created() })
    );
    expect((await poll(60)).status).toBe("cancelled");
  });

  test("rejects an unknown task, another caller's task and a malformed ID alike", async () => {
    fetchMock.mockResolvedValue(Response.json({ error: "task_not_found" }, { status: 404 }));
    await expect(poll(60)).rejects.toThrow(ProtocolError);
    await expect(poll(60)).rejects.toThrow("Unknown task");
    for (const bad of [API_TASK, `query-docs.${API_TASK}`, "grep-code.", "grep-code.a/b"])
      await expect(poll(60, bad)).rejects.toThrow("Unknown task");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("cancelCodeTask", () => {
  test("deletes the API's task, and rejects an unknown one", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await cancelCodeTask(parseCodeTaskId(TASK), CALLER);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toMatch(new RegExp(`/v2/code/tasks/${API_TASK}$`));
    expect(init?.method).toBe("DELETE");
    fetchMock.mockResolvedValueOnce(Response.json({ error: "task_not_found" }, { status: 404 }));
    await expect(cancelCodeTask(parseCodeTaskId(TASK), CALLER)).rejects.toThrow("Unknown task");
  });
});

describe("over MCP", () => {
  let wording = asWritten;
  afterEach(() => {
    wording = asWritten;
  });
  const handler = createMcpHandler(
    () => {
      const server = new McpServer(
        { name: "test", version: "1.0.0" },
        { capabilities: { tools: {}, extensions: { [TASKS_EXTENSION]: {} } } }
      );
      registerCodeTools(server, () => CALLER, undefined, undefined, wording);
      return server;
    },
    { keepAliveMs: 0, onerror: () => undefined }
  );

  async function rpc(
    method: string,
    params: Record<string, unknown>,
    options: { name?: string; tasks?: boolean; signal?: AbortSignal } = {}
  ) {
    const response = await handler.fetch(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        signal: options.signal,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
          ...(options.name ? { "mcp-name": options.name } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              ...MODERN,
              "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
              "io.modelcontextprotocol/clientCapabilities": options.tasks
                ? { extensions: { [TASKS_EXTENSION]: {} } }
                : {},
            },
          },
        }),
      })
    );
    return (await response.json()) as {
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    };
  }

  const grep = (tasks: boolean) =>
    rpc(
      "tools/call",
      { name: "grep-code", arguments: { libraryId: "/honojs/hono", pattern: "serve" } },
      { name: "grep-code", tasks }
    );
  const calledUrl = () => new URL(String(fetchMock.mock.calls[0]![0]));

  /** An API that holds a poll until its request is aborted. */
  function holdPoll() {
    const upstream: { signal?: AbortSignal | null } = {};
    fetchMock.mockImplementation((_url, init) => {
      upstream.signal = init?.signal;
      return new Promise((_resolve, reject) =>
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason))
      );
    });
    return upstream;
  }

  test("names query-docs in a task only when the session lists it", async () => {
    const indexing = () =>
      Response.json(
        { error: "indexing", message: "Being indexed. Use query-docs for now.", taskId: API_TASK },
        { status: 202 }
      );
    fetchMock.mockImplementation(async () => indexing());
    expect((await grep(true)).result?.statusMessage).toContain("Continue with query-docs");
    wording = withoutQueryDocs;
    const created = (await grep(true)).result;
    const polled = (await rpc("tasks/get", { taskId: TASK }, { name: TASK, tasks: true })).result;
    for (const task of [created, polled]) {
      expect(task?.taskId).toBeDefined();
      expect(task?.statusMessage).toContain("the official docs");
      expect(task?.statusMessage).not.toContain("query-docs");
    }
  });

  test("ends a held poll at the API when the client drops its request", async () => {
    const upstream = holdPoll();
    const client = new AbortController();
    const options = { name: TASK, tasks: true, signal: client.signal };
    rpc("tasks/get", { taskId: TASK }, options).catch(() => undefined);
    await vi.waitFor(() => expect(upstream.signal).toBeDefined());
    client.abort();
    await vi.waitFor(() => expect(upstream.signal!.aborted).toBe(true));
  });

  test("answers held polls working when the server shuts down", async () => {
    const upstream = holdPoll();
    const pending = rpc("tasks/get", { taskId: TASK }, { name: TASK, tasks: true });
    await vi.waitFor(() => expect(upstream.signal).toBeDefined());
    endHeldTaskPolls();
    expect((await pending).result).toMatchObject({ status: "working", pollIntervalMs: 1_000 });
  });

  test("advertises safe integer offsets for glob-code only", async () => {
    const { result } = await rpc("tools/list", {});
    const tools = result?.tools as { name: string; inputSchema: unknown }[];
    for (const name of ["glob-code", "grep-code", "find-symbol"]) {
      expect(tools.find((tool) => tool.name === name)?.inputSchema).toMatchObject({
        properties: {
          offset: {
            type: "integer",
            minimum: 0,
            maximum: name === "glob-code" ? Number.MAX_SAFE_INTEGER : 10_000,
          },
        },
      });
    }
  });

  test.each([
    [0, null],
    [10_001, "10001"],
    [" 0010500 ", "10500"],
    [Number.MAX_SAFE_INTEGER, "9007199254740991"],
  ] as const)(
    "forwards glob-code offset %s without repeating a previous page",
    async (offset, expected) => {
      fetchMock.mockResolvedValueOnce(result200());
      const name = "glob-code";
      await rpc(
        "tools/call",
        { name, arguments: { repo: "a/b", offset, head_limit: 0 } },
        { name }
      );
      const query = calledUrl().searchParams;
      expect(query.get("operation")).toBe("list");
      expect(query.get("large_list_offsets")).toBe("true");
      expect(query.get("offset")).toBe(expected);
      expect(query.get("head_limit")).toBe("500");
    }
  );

  test.each([
    -1,
    1.5,
    "1.5",
    "1e3",
    "9007199254740990.1",
    "bad",
    Number.MAX_SAFE_INTEGER + 1,
    "9007199254740993",
  ])("rejects invalid glob-code offset %s before fetching", async (offset) => {
    const name = "glob-code";
    const { result } = await rpc(
      "tools/call",
      { name, arguments: { repo: "a/b", offset } },
      { name }
    );
    expect(result?.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each(["grep-code", "find-symbol"])("keeps the offset cap for %s", async (name) => {
    fetchMock.mockResolvedValueOnce(result200());
    await rpc(
      "tools/call",
      { name, arguments: { repo: "a/b", pattern: "serve", offset: 10_001 } },
      { name }
    );
    expect(calledUrl().searchParams.has("large_list_offsets")).toBe(false);
    expect(calledUrl().searchParams.get("offset")).toBe("10000");
  });

  test("rejects behavior search, which only the removed code navigation group had", async () => {
    const { result } = await rpc(
      "tools/call",
      { name: "grep-code", arguments: { repo: "a/b", behavior: true, pattern: "retry" } },
      { name: "grep-code", tasks: true }
    );
    expect(result?.isError).toBe(true);
    expect(JSON.stringify(result?.content)).toContain("Behavior search is unavailable");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("a client that did not declare tasks asks for none and gets the text", async () => {
    fetchMock.mockResolvedValue(indexing202());
    const { result } = await grep(false);
    expect(calledUrl().searchParams.get("task")).toBeNull();
    // Without a task the call is the only answer, so the API holds it up to 25 s for the index.
    expect(calledUrl().searchParams.get("wait")).toBe("25");
    expect(result?.resultType).toBe("complete");
    expect(result?.taskId).toBeUndefined();
    expect(JSON.stringify(result?.content)).toContain("answer from query-docs now");
    // The answer says when a repeat can succeed: the call just waited, and an identical call
    // before retryAfter gives the same 202.
    expect(JSON.stringify(result?.content)).toContain(
      "call grep-code again after about 60 seconds; a call sooner than that gives this same answer"
    );
    expect(vi.mocked(recordToolCallTelemetry).mock.calls).toEqual([[CALLER, "not_found"]]);
  });

  test("a client that declared tasks asks for one and gets the API's task", async () => {
    fetchMock.mockResolvedValue(indexing202(45, API_TASK));
    const { result } = await grep(true);
    expect(calledUrl().searchParams.get("task")).toBe("1");
    // Most first indexes finish within this wait, which is much shorter than a poll cycle.
    expect(calledUrl().searchParams.get("wait")).toBe("25");
    expect(result).toMatchObject({
      resultType: "task",
      taskId: TASK,
      status: "working",
      pollIntervalMs: 1_000,
      ttlMs: CODE_TASK_TTL_MS,
    });
    expect(vi.mocked(recordToolCallTelemetry).mock.calls).toEqual([[CALLER, "not_found"]]);
  });

  test.each([
    [{ "-C": 300 }, "-C", "100"],
    [{ context_lines: "30" }, "", "30"],
    [{ after_context: "101", before_context: 100, context: 120 }, "-A, -C", "100"],
  ] as const)(
    "only reports reduced context in a deferred grep for %j",
    async (args, capped, sent) => {
      fetchMock.mockResolvedValueOnce(indexing202(45, API_TASK));
      const name = "grep-code";
      const { result } = await rpc(
        "tools/call",
        { name, arguments: { repo: "example/retry-kit", pattern: "send", ...args } },
        { name, tasks: true }
      );
      expect(result?.taskId).toBe(TASK);
      expect(calledUrl().searchParams.get("context")).toBe(sent);
      expect(calledUrl().searchParams.get("wait")).toBe("25");
      if (capped)
        expect(result?.statusMessage).toContain(`Maximum context for ${capped} is 100 lines`);
      else expect(result?.statusMessage).not.toContain("Maximum context");
      expect(result?.statusMessage).toContain(MESSAGE);
    }
  );

  test("an API that names no task gives the text, also to a client that declared tasks", async () => {
    fetchMock.mockResolvedValue(indexing202());
    const { result } = await grep(true);
    expect(calledUrl().searchParams.get("wait")).toBe("25");
    expect(result?.resultType).toBe("complete");
    expect(JSON.stringify(result?.content)).toContain("answer from query-docs now");
  });

  test("a per-caller rate limit says how long to wait before the same call can succeed", async () => {
    for (const [retryAfter, wait] of [
      ["20", "20 seconds"],
      ["120", "2 minutes"],
      ["43200", "12 hours"],
    ] as const) {
      fetchMock.mockResolvedValueOnce(
        Response.json(
          { error: "rate_limited", message: "Too many source code requests in a minute." },
          { status: 429, headers: { "Retry-After": retryAfter } }
        )
      );
      const { result } = await grep(false);
      expect(JSON.stringify(result?.content)).toContain(
        `Too many source code requests in a minute. Do not call a code tool again for about ${wait}: until then every call gives this same answer.`
      );
    }
  });

  test("a rate limit without Retry-After keeps the API's message, and a quota 429 is not changed", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json(
        { error: "rate_limited", message: "Too many source code requests in a minute." },
        { status: 429 }
      )
    );
    expect(JSON.stringify((await grep(false)).result?.content)).toContain(
      '"Too many source code requests in a minute."'
    );
    fetchMock.mockResolvedValueOnce(
      Response.json(
        { error: "index_budget", message: "Try again in an hour." },
        { status: 429, headers: { "Retry-After": "3600" } }
      )
    );
    expect(JSON.stringify((await grep(false)).result?.content)).toContain(
      '"Try again in an hour."'
    );
  });

  test("any other answer stays synchronous for a client that declared tasks", async () => {
    fetchMock.mockResolvedValue(new Response(RESULT_TEXT));
    const { result } = await grep(true);
    expect(result?.resultType).toBe("complete");
    expect(result?.content).toEqual([{ type: "text", text: RESULT_TEXT }]);
  });

  test("the API's end of the wait (index_pending) is a normal answer, not an error", async () => {
    fetchMock.mockImplementation(async () =>
      Response.json(
        { error: "index_pending", message: "Stop calling for it now and answer from query-docs." },
        { status: 503 }
      )
    );
    for (const tasks of [false, true]) {
      const { result } = await grep(tasks);
      expect(result?.resultType).toBe("complete");
      expect(result?.isError).toBeUndefined();
    }
  });

  test("serves tasks/get, tasks/update and tasks/cancel", async () => {
    const call = (method: string, id = TASK, tasks = true) =>
      rpc(method, { taskId: id }, { name: id, tasks });

    fetchMock.mockResolvedValueOnce(indexing202());
    expect((await call("tasks/get")).result).toMatchObject({ taskId: TASK, status: "working" });
    expect((await call("tasks/update")).error).toBeUndefined();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect((await call("tasks/cancel")).error).toBeUndefined();
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: "task_cancelled" }, { status: 410, headers: created() })
    );
    expect((await call("tasks/get")).result).toMatchObject({ taskId: TASK, status: "cancelled" });

    fetchMock.mockImplementation(async () =>
      Response.json({ error: "task_not_found" }, { status: 404 })
    );
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      expect((await call(method, "abc")).error).toMatchObject({ code: -32602 });
      expect((await call(method, `find-callees.${API_TASK}`)).error).toMatchObject({
        code: -32602,
      });
      expect((await call(method, TASK, false)).error).toMatchObject({ code: -32021 });
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
