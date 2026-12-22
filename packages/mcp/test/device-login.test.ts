import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  McpServer,
  CLIENT_CAPABILITIES_META_KEY,
  InMemoryTransport,
} from "@modelcontextprotocol/server";
import { DeviceLogin } from "../src/lib/auth/device-login.js";

// Vitest fakes global timers, but not the node:timers/promises bindings.
vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number, value: unknown) =>
    new Promise((resolve) => setTimeout(resolve, ms, value)),
}));

const open = vi.hoisted(() => vi.fn());
vi.mock("open", () => ({ default: open }));

const request = {
  envelope: { [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {}, url: {} } } },
};
const accept = {
  ...request,
  inputResponses: { signin: { action: "accept", content: { choice: "Approve" } } },
};
const claude = { clientInfo: { ide: "claude-code" } };
const codex = { clientInfo: { ide: "codex-mcp-client" } };
const api = vi.fn<typeof fetch>();
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "context7-device-"));
  vi.stubEnv("XDG_CONFIG_HOME", dir);
  vi.stubEnv("T3CODE_THREAD_ID", undefined);
  vi.stubEnv("DISPLAY", ":1");
  vi.stubGlobal("fetch", api);
  vi.useFakeTimers();
  api.mockResolvedValueOnce(
    Response.json({ user_code: "BCDF-GHJK", device_code: "private", expires_in: 600, interval: 5 })
  );
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  await rm(dir, { recursive: true, force: true });
});

test("only opens the prefilled link after consent and keeps polling after the tool returns", async () => {
  const login = new DeviceLogin();
  await login.prompt(codex, request);
  expect((api.mock.calls[0][1]?.body as URLSearchParams).get("source")).toBe("mcp");
  expect(open).not.toHaveBeenCalled();
  api.mockResolvedValueOnce(Response.json({ error: "slow_down" }, { status: 400 }));
  for (let n = 0; n < 2; n++) {
    api.mockResolvedValueOnce(Response.json({ error: "authorization_pending" }, { status: 400 }));
  }
  api.mockResolvedValueOnce(Response.json({ access_token: "ctx7sk-approved" }));
  const result = login.resume(accept);
  await vi.waitFor(() => expect(open).toHaveBeenCalled());
  expect(open).toHaveBeenCalledExactlyOnceWith(
    "https://context7.com/oauth/device?user_code=BCDF-GHJK&source=mcp"
  );
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await result).toMatchObject({ isError: true });
  expect(login.key).toBeUndefined();
  await vi.advanceTimersByTimeAsync(5000);
  expect(login.key).toBe("ctx7sk-approved");
  expect(new DeviceLogin().key).toBe(login.key);
});

test.each([
  ["url", claude],
  ["form", codex],
])("a legacy %s prompt can be approved minutes later", async (_mode, ctx) => {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  client.onmessage = (message) => {
    if (!("method" in message) || message.method !== "elicitation/create" || !("id" in message))
      return;
    const { id } = message;
    setTimeout(() => {
      const result = { action: "accept", content: { choice: "Approve" } };
      void client.send({ jsonrpc: "2.0", id, result });
    }, 9 * 60_000);
  };
  const server = new McpServer({ name: "test", version: "1" });
  await server.connect(transport);
  await client.start();
  await client.send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: { elicitation: { form: {}, url: {} } },
      clientInfo: { name: "test", version: "1" },
    },
  });
  await vi.waitFor(() => expect(server.server.getClientCapabilities()).toBeDefined());

  api.mockResolvedValueOnce(Response.json({ access_token: "ctx7sk-approved" }));
  const login = new DeviceLogin();
  const answer = login.lookup(ctx, {}, server.server, async ({ apiKey }) =>
    apiKey
      ? { data: "docs", outcome: "success" }
      : { data: "blocked", outcome: "error", signIn: "quota" }
  );
  await vi.advanceTimersByTimeAsync(9 * 60_000 + 5000);
  expect(await answer).toMatchObject({ result: { data: "docs" } });
  expect(login.key).toBe("ctx7sk-approved");
  await server.close();
});

test("concurrent lookups wait for the existing sign-in prompt", async () => {
  const login = new DeviceLogin();
  const first = login.prompt(claude, request);
  const starting = await login.prompt(claude, request);
  await first;
  for (const reply of [starting, await login.prompt(claude, request)]) {
    expect(reply).toMatchObject({
      content: [{ text: expect.stringContaining("finish it and retry") }],
    });
  }
  expect(api).toHaveBeenCalledOnce();
});

test("a slow URL approval stays pending across retries", async () => {
  const login = new DeviceLogin();
  await login.prompt(claude, request);
  for (let n = 0; n < 7; n++) {
    api.mockResolvedValueOnce(Response.json({ error: "authorization_pending" }, { status: 400 }));
  }
  api.mockResolvedValueOnce(Response.json({ access_token: "ctx7sk-approved" }));
  const result = login.resume({ ...request, inputResponses: { signin: { action: "accept" } } });
  await vi.advanceTimersByTimeAsync(30_000);
  const pending = await result;
  expect(pending?.content[0].text).toMatch(
    /^Sign in free for 1,000 API calls\/month\..*Finish signing in/
  );
  expect(await login.prompt(claude, request)).toEqual(pending);
  await vi.advanceTimersByTimeAsync(5000);
  expect(login.key).toBe("ctx7sk-approved");
});

test.each([codex, { clientInfo: { ide: "claude-code" } }])(
  "T3 Code can approve a form even if the provider offers URL mode (%o)",
  async (ctx) => {
    vi.stubEnv("T3CODE_THREAD_ID", "test");
    const login = new DeviceLogin();
    expect(await login.prompt(ctx, request)).toMatchObject({
      inputRequests: {
        signin: {
          params: {
            requestedSchema: { properties: { choice: { enum: ["Approve", "Not now"] } } },
          },
        },
      },
    });
    expect(open).not.toHaveBeenCalled();
    api.mockResolvedValueOnce(Response.json({ access_token: "ctx7sk-approved" }));
    const result = login.resume(accept);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toBeUndefined();
    expect(open).toHaveBeenCalledOnce();
    expect(login.key).toBe("ctx7sk-approved");
  }
);

test.runIf(process.platform === "linux")(
  "remote T3 returns the public link until browser approval",
  async () => {
    // Project MCP servers under T3 Codex do not receive T3CODE_THREAD_ID.
    for (const name of ["DISPLAY", "WAYLAND_DISPLAY", "BROWSER"]) vi.stubEnv(name, undefined);
    const login = new DeviceLogin();
    await login.prompt(codex, request);
    api.mockResolvedValueOnce(Response.json({ access_token: "ctx7sk-approved" }));
    const result = await login.resume(accept);
    expect(result?.content[0].text).toContain(
      "https://context7.com/oauth/device?user_code=BCDF-GHJK&source=mcp"
    );
    expect(result?.content[0].text).not.toContain("private");
    expect(await login.prompt(codex, request)).toEqual(result);
    await vi.advanceTimersByTimeAsync(5000);
    expect(login.key).toBe("ctx7sk-approved");
    expect(open).not.toHaveBeenCalled();
    expect(await login.prompt(codex, request)).not.toEqual(result);
  }
);

test("Not now never opens the browser or polls, even on a replay", async () => {
  const login = new DeviceLogin();
  await login.prompt(codex, request);
  await login.resume({
    ...request,
    inputResponses: { signin: { action: "accept", content: { choice: "Not now" } } },
  });
  expect(await login.resume(accept)).toMatchObject({ isError: true });
  expect(open).not.toHaveBeenCalled();
  expect(api).toHaveBeenCalledTimes(1);
});

test("an expired prompt cannot start a login", async () => {
  const login = new DeviceLogin();
  await login.prompt(codex, request);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(await login.resume(accept)).toMatchObject({ isError: true });
  expect(open).not.toHaveBeenCalled();
  expect(api).toHaveBeenCalledTimes(1);
});

test("browser denial does not sign in even when the client sends accept", async () => {
  const login = new DeviceLogin();
  await login.prompt(claude, request);
  api.mockResolvedValueOnce(Response.json({ error: "access_denied" }, { status: 400 }));
  expect(
    await login.resume({ ...request, inputResponses: { signin: { action: "accept" } } })
  ).toMatchObject({ isError: true });
  expect(new DeviceLogin().key).toBeUndefined();
});

test("unsupported clients get setup instructions without creating a device code", async () => {
  const login = new DeviceLogin();
  expect(await login.prompt({}, { ...request, envelope: undefined })).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining("--oauth") }],
  });
  expect(api).not.toHaveBeenCalled();
});

test.each(["opencode", "antigravity-client"])(
  "%s offers one device link and never opens a browser automatically",
  async (ide) => {
    const login = new DeviceLogin();
    const ctx = { clientInfo: { ide } };
    const req = ide === "opencode" ? { envelope: undefined } : request;
    const reply = await login.prompt(ctx, req);
    expect(reply).toMatchObject({
      content: [{ text: expect.stringContaining("[Sign in to Context7]") }],
    });
    expect(await login.prompt(ctx, req)).toEqual(reply);
    expect(api).toHaveBeenCalledOnce();
    api.mockResolvedValueOnce(Response.json({ error: "access_denied" }, { status: 400 }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api).toHaveBeenCalledTimes(2);
    expect(login.key).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  }
);

test("an empty elicitation declaration supports form prompts", async () => {
  const login = new DeviceLogin();
  const reply = await login.prompt(claude, {
    envelope: { [CLIENT_CAPABILITIES_META_KEY]: { elicitation: {} } },
  });
  expect(reply).toMatchObject({
    inputRequests: { signin: { params: { requestedSchema: { type: "object" } } } },
  });
});

test("a revoked-key retry attributes the prompt to the anonymous lookup", async () => {
  const login = new DeviceLogin();
  login.key = "ctx7sk-revoked";
  const server = new McpServer({ name: "test", version: "1" });
  const answer = await login.lookup(
    { ...codex, apiKey: login.key },
    request,
    server.server,
    async (ctx) => ({
      signIn: ctx.apiKey ? "invalid-key" : "quota",
      outcome: "error",
      data: "blocked",
    })
  );
  expect(answer).toMatchObject({
    ctx: { apiKey: undefined, lazyAuth: "1" },
    outcome: "sign_in_prompt",
  });
  expect(answer.reply).toBeDefined();
  const declined = await login.lookup(
    codex,
    { ...request, inputResponses: { signin: { action: "decline" } } },
    server.server,
    async () => {
      throw new Error("unexpected lookup");
    }
  );
  expect(declined).toMatchObject({ outcome: "error" });
});
