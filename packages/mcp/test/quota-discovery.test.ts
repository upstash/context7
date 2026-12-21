import { expect, test, vi } from "vitest";
import {
  discoveryBucket,
  offerAccountLinking,
  startQuotaDiscovery,
} from "../src/lib/auth/quota-discovery.js";

// Contract vectors shared with the percentage decision on blocked calls.
test("equivalent addresses fall into the same group", () => {
  expect(discoveryBucket("192.0.2.1")).toBe(64);
  expect(discoveryBucket("::ffff:192.0.2.1")).toBe(64);
  expect(discoveryBucket("2001:0db8::1")).toBe(37);
  expect(discoveryBucket("unknown")).toBe(100);
});

test("discovery needs a fresh share, an eligible address and a recognized client", async () => {
  const body = { method: "tools/list" };
  vi.useFakeTimers();
  vi.stubEnv("MCP_CLIENT_IP_ASSERTION_KEY", "10".repeat(32));
  vi.stubGlobal("fetch", async () => Response.json({ hosted: 64 }));
  try {
    await startQuotaDiscovery();
    expect(offerAccountLinking(body, "ChatGPT-User/1", "192.0.2.1")).toBe(false);
    expect(offerAccountLinking(body, "node", "2001:db8::1")).toBe(false);
    expect(offerAccountLinking(body, "ChatGPT-User/1", "2001:db8::1")).toBe(true);
    vi.setSystemTime(Date.now() + 36000);
    expect(offerAccountLinking(body, "ChatGPT-User/1", "2001:db8::1")).toBe(false);
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
