import { CLIENT_INFO_META_KEY } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { apiKeyHash } from "../src/lib/credential-owner.js";
import { POLL_MS } from "../src/lib/snapshot-poller.js";
import {
  refreshToolRollout,
  rolloutBucket,
  rolloutTools,
  rolloutUnitId,
  startToolRollout,
  stopToolRollout,
  toolRolloutActive,
} from "../src/lib/tool-rollout.js";

const FEEDBACK = "submit-docs-feedback";
const IP = "192.0.2.1";
let answer: () => Response;
const rollout = (percents: unknown, excluded: unknown = []) =>
  Response.json({ version: JSON.stringify(percents), percents, excluded });
async function poll(percents: unknown, excluded?: unknown) {
  answer = () => rollout(percents, excluded);
  await refreshToolRollout();
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubEnv("MCP_CLIENT_IP_ASSERTION_KEY", "10".repeat(32));
  vi.stubGlobal("fetch", async () => answer());
  vi.spyOn(console, "error").mockImplementation(() => {});
  answer = () => rollout({});
  await startToolRollout();
});

afterEach(() => {
  stopToolRollout();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("names callers as the app does", () => {
  // The same vectors as context7app lib/mcp/toolRollout.test.ts.
  expect(rolloutUnitId("user:user_1")).toBe("bd8e66e62826cd08");
  expect(rolloutUnitId("key:abc")).toBe("ae3756783e272fb0");
});

test("nobody gets a tool at 0%, and every caller with an identity at 100%", async () => {
  expect(toolRolloutActive()).toBe(false);
  await poll({ [FEEDBACK]: 0 });
  expect(toolRolloutActive()).toBe(false);
  expect(rolloutTools({ apiKey: "ctx7sk-one" })).toEqual([]);

  await poll({ [FEEDBACK]: 100 });
  expect(toolRolloutActive()).toBe(true);
  expect(rolloutTools({ apiKey: "ctx7sk-one" })).toEqual([FEEDBACK]);
  expect(rolloutTools({ clientIp: IP })).toEqual([FEEDBACK]);
  // A JWT that names no Context7 user, and an address that is none.
  expect(rolloutTools({ apiKey: "e30.e30.c2ln", clientIp: IP })).toEqual([]);
  expect(rolloutTools({ clientIp: "unknown" })).toEqual([]);
});

test("a percentage takes the callers in the buckets below it, an IPv6 /64 as one", async () => {
  for (const [identity, addresses] of [
    [`ip:${IP}`, [IP]],
    ["ip:2001:db8:0:1::/64", ["2001:db8:0:1::1", "2001:db8:0:1:a:b:c:d"]],
  ] as const) {
    const bucket = rolloutBucket(FEEDBACK, identity);
    for (const clientIp of addresses) {
      await poll({ [FEEDBACK]: bucket });
      expect(rolloutTools({ clientIp })).toEqual([]);
      await poll({ [FEEDBACK]: bucket + 1 });
      expect(rolloutTools({ clientIp })).toEqual([FEEDBACK]);
    }
  }
});

test("each tool has its own buckets and percentage", async () => {
  const keys = Array.from({ length: 2000 }, (_, i) => ({ apiKey: `ctx7sk-${i}` }));
  await poll({ [FEEDBACK]: 50, "get-upgrade-guide": 20 });
  const lists = keys.map((key) => rolloutTools(key));
  const share = (...tools: string[]) =>
    lists.filter((list) => tools.every((tool) => (list as string[]).includes(tool))).length / 2000;
  expect(share(FEEDBACK)).toBeCloseTo(0.5, 1);
  expect(share("get-upgrade-guide")).toBeCloseTo(0.2, 1);
  expect(share(FEEDBACK, "get-upgrade-guide")).toBeCloseTo(0.1, 1);
});

test("diff-code brings the code tools, and unknown tools are skipped", async () => {
  await poll({ "diff-code": 100, "a-newer-tool": 100 });
  expect(rolloutTools({ clientIp: IP })).toEqual(["code-tools", "diff-code"]);
});

test("never gives Codex the feedback tool, only the others", async () => {
  await poll({ [FEEDBACK]: 100, "get-upgrade-guide": 100 });
  const tools = (ide: string) => rolloutTools({ apiKey: "ctx7sk-one", clientInfo: { ide } });
  expect(tools("codex-mcp-client")).toEqual(["get-upgrade-guide"]);
  expect(tools("claude-code")).toContain(FEEDBACK);

  // The name in the message wins over the User-Agent.
  const codex = { name: "codex-mcp-client", version: "1.0.0" };
  const caller = { apiKey: "ctx7sk-one", clientInfo: { ide: "claude-code" } };
  for (const message of [
    { method: "initialize", params: { clientInfo: codex } },
    { method: "tools/list", params: { _meta: { [CLIENT_INFO_META_KEY]: codex } } },
  ]) {
    expect(rolloutTools(caller, message)).toEqual(["get-upgrade-guide"]);
  }
});

test("leaves out the callers the app excludes", async () => {
  await poll({ [FEEDBACK]: 100 }, [rolloutUnitId(`key:${apiKeyHash("ctx7sk-out")}`)]);
  expect(rolloutTools({ apiKey: "ctx7sk-out" })).toEqual([]);
  expect(rolloutTools({ apiKey: "ctx7sk-in" })).toEqual([FEEDBACK]);
});

test("an app without the route counts as 0%, polled at the normal interval", async () => {
  const fetchMock = vi.fn(async () => new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", fetchMock);
  await startToolRollout();
  expect(toolRolloutActive()).toBe(false);
  await vi.advanceTimersByTimeAsync(POLL_MS - 1);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(console.error).not.toHaveBeenCalled();
});

test("a short outage keeps the percentages, a long one turns the rollout off", async () => {
  await poll({ [FEEDBACK]: 100 });
  answer = () => new Response(null, { status: 500 });
  await vi.advanceTimersByTimeAsync(4 * POLL_MS);
  expect(toolRolloutActive()).toBe(true);
  await vi.advanceTimersByTimeAsync(20 * POLL_MS);
  expect(toolRolloutActive()).toBe(false);
  expect(rolloutTools({ clientIp: IP })).toEqual([]);
});

test.each([
  [{ [FEEDBACK]: -1 }, []],
  [{ [FEEDBACK]: 101 }, []],
  [{ [FEEDBACK]: 2.5 }, []],
  [{ [FEEDBACK]: "10" }, []],
  [null, []],
  [{ [FEEDBACK]: 10 }, "none"],
])("ignores an invalid answer (%j, %j)", async (percents, excluded) => {
  await poll(percents, excluded);
  expect(toolRolloutActive()).toBe(false);
});
