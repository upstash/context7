import { expect, test, vi } from "vitest";
import {
  discoveryBucket,
  hostedSignIn,
  startQuotaDiscovery,
} from "../src/lib/auth/quota-discovery.js";
import { generateHeaders } from "../src/lib/encryption.js";
import { POLL_MS } from "../src/lib/snapshot-poller.js";

test("equivalent addresses fall into the same group", () => {
  expect(discoveryBucket("192.0.2.1")).toBe(64);
  expect(discoveryBucket("::ffff:192.0.2.1")).toBe(64);
  // The same vectors as context7app lib/lazyAuth/rollout.test.ts.
  expect(discoveryBucket("2001:0db8::1")).toBe(96);
  expect(discoveryBucket("2001:db8:0:1::1")).toBe(13);
  expect(discoveryBucket("2001:DB8:0:1:aaaa:bbbb:cccc:dddd")).toBe(13);
  expect(discoveryBucket("unknown")).toBe(100);
});

test("ChatGPT discovery and lookups agree for IPv6 at 50%, including both assignment headers", async () => {
  const ctx = { mcpAuthMode: "observe", clientIp: "2001:db8:0:1::1" } as const;
  const ua = "ChatGPT-User/1";
  const list = { method: "tools/list" };
  const call = { method: "tools/call", params: { name: "query-docs" } };
  vi.useFakeTimers();
  vi.stubEnv("MCP_CLIENT_IP_ASSERTION_KEY", "10".repeat(32));
  vi.stubGlobal("fetch", async () => Response.json({ hosted: 50 }));
  try {
    expect(hostedSignIn(call, ctx, ua)).toBeUndefined();
    await startQuotaDiscovery();
    expect(hostedSignIn({ ...call, params: { name: "grep-code" } }, ctx, ua)).toBeUndefined();
    for (const [clientIp, arm] of [
      [ctx.clientIp, "offered"],
      ["192.0.2.1", "control"],
    ] as const) {
      const client = { ...ctx, clientIp };
      expect(hostedSignIn(list, client, ua)).toEqual({ offerAccountLinking: arm === "offered" });
      const decision = hostedSignIn(call, client, ua);
      if (!decision || "offerAccountLinking" in decision) throw new Error("Missing assignment");
      expect(generateHeaders({ ...client, lazyAuth: decision.arm })["X-Context7-Lazy-Auth"]).toBe(
        arm
      );
    }
    for (const client of [
      { ...ctx, apiKey: "fixture" },
      { ...ctx, clientIp: "bad" },
      { ...ctx, mcpAuthMode: "required" as const },
    ]) {
      expect(hostedSignIn(list, client, ua)).toBeUndefined();
      expect(hostedSignIn(call, client, ua)).toBeUndefined();
    }
    expect(hostedSignIn([call], ctx, ua)).toBeUndefined();
    expect(hostedSignIn(call, ctx, "node")).toBeUndefined();
    expect(hostedSignIn(list, ctx, "node")).toBeUndefined();
    vi.setSystemTime(Date.now() + 2 * POLL_MS + 6_000);
    expect(hostedSignIn(call, ctx, ua)).toBeUndefined();
    expect(hostedSignIn(list, ctx, ua)).toBeUndefined();
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
