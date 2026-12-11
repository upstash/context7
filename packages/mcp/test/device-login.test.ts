import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLIENT_CAPABILITIES_META_KEY } from "@modelcontextprotocol/server";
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
  inputResponses: { signin: { action: "accept", content: { choice: "Sign in (opens browser)" } } },
};
const codex = { clientInfo: { ide: "codex-mcp-client" } };
const api = vi.fn<typeof fetch>();
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "context7-device-"));
  vi.stubEnv("XDG_CONFIG_HOME", dir);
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
  expect(open).not.toHaveBeenCalled();
  api.mockResolvedValueOnce(Response.json({ error: "slow_down" }, { status: 400 }));
  for (let n = 0; n < 2; n++) {
    api.mockResolvedValueOnce(Response.json({ error: "authorization_pending" }, { status: 400 }));
  }
  api.mockResolvedValueOnce(Response.json({ access_token: "ctx7sk-approved" }));
  const result = login.resume(accept);
  await vi.waitFor(() => expect(open).toHaveBeenCalled());
  expect(open).toHaveBeenCalledExactlyOnceWith(
    "https://context7.com/oauth/device?user_code=BCDF-GHJK"
  );
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await result).toMatchObject({ isError: true });
  expect(login.key).toBeUndefined();
  await vi.advanceTimersByTimeAsync(5000);
  expect(login.key).toBe("ctx7sk-approved");
  expect(new DeviceLogin().key).toBe(login.key);
});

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
  await login.prompt({}, request);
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

test("an empty elicitation declaration supports form prompts", async () => {
  const login = new DeviceLogin();
  const reply = await login.prompt(
    {},
    {
      envelope: { [CLIENT_CAPABILITIES_META_KEY]: { elicitation: {} } },
    }
  );
  expect(reply).toMatchObject({
    inputRequests: { signin: { params: { requestedSchema: { type: "object" } } } },
  });
});
