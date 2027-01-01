import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createClientIpAssertion, generateHeaders } from "../src/lib/encryption.js";

const KEY = "0123456789abcdef".repeat(4);
const NOW_MS = 1_788_000_000_000;
const NONCE = Buffer.from("00112233445566778899aabb", "hex");

describe("client IP assertions", () => {
  beforeEach(() => {
    process.env.MCP_CLIENT_IP_ASSERTION_KEY = KEY;
  });

  afterEach(() => {
    delete process.env.MCP_CLIENT_IP_ASSERTION_KEY;
  });

  test("creates a versioned AES-GCM assertion", () => {
    const value = createClientIpAssertion("203.0.113.99", NOW_MS, NONCE);

    expect(value).toBe(
      "v1:1788000000:00112233445566778899aabb:8f761fbf38cf8e7ea8dd992aab5e3db53b0f318adfe3d3207e8675d4"
    );
  });

  test("fails closed instead of sending plaintext when the key is absent or invalid", () => {
    delete process.env.MCP_CLIENT_IP_ASSERTION_KEY;
    expect(
      generateHeaders({ clientIp: "203.0.113.99" })["mcp-client-ip-assertion"]
    ).toBeUndefined();
    expect(generateHeaders({ clientIp: "203.0.113.99" })["mcp-client-ip"]).toBeUndefined();

    process.env.MCP_CLIENT_IP_ASSERTION_KEY = "not-a-key";
    expect(createClientIpAssertion("203.0.113.99", NOW_MS, NONCE)).toBeNull();
  });

  test.each(["999.999.999.999", "1:2:3", "attacker-selected-bucket"])(
    "refuses to sign an invalid IP address (%s)",
    (value) => {
      expect(createClientIpAssertion(value, NOW_MS, NONCE)).toBeNull();
    }
  );
});

describe("generateHeaders", () => {
  test("marks experimental use, and the code tools only when they are on", async () => {
    const off = generateHeaders({});
    expect(off["X-Context7-Experimental"]).toBeUndefined();
    expect(off["X-Context7-Code-Tools"]).toBeUndefined();

    const guide = generateHeaders({
      experimentalTools: new Set(["get-upgrade-guide"] as const),
    });
    expect(guide["X-Context7-Experimental"]).toBe("1");
    expect(guide["X-Context7-Code-Tools"]).toBeUndefined();

    const code = generateHeaders({
      experimentalTools: new Set(["code-tools"] as const),
    });
    expect(code["X-Context7-Code-Tools"]).toBe("1");
  });

  test("marks a caller with tools from the rollout apart from experimental use", () => {
    const context = {
      experimentalTools: new Set(["code-tools", "submit-docs-feedback"] as const),
      toolsByDefault: true,
    };
    process.env.MCP_CLIENT_IP_ASSERTION_KEY = KEY;
    const headers = generateHeaders(context);
    delete process.env.MCP_CLIENT_IP_ASSERTION_KEY;
    expect(headers["X-Context7-Default-Tools"]).toMatch(/^t1:\d+:[0-9a-f]{24}:[0-9a-f]+$/);
    expect(headers["X-Context7-Experimental"]).toBeUndefined();
    // Never in plain text: the app would not count it.
    expect(generateHeaders(context)["X-Context7-Default-Tools"]).toBeUndefined();
  });

  test("sends the client's conversation ID only when there is one", () => {
    expect(generateHeaders({})["X-Context7-Conversation-Id"]).toBeUndefined();
    expect(generateHeaders({ conversationId: "conv_1" })["X-Context7-Conversation-Id"]).toBe(
      "conv_1"
    );
  });

  test("keeps the client's name and version sendable whatever characters they hold", () => {
    const sent = (ide: string, version = "1.0.0") => {
      // Headers throws on the same values as fetch.
      const headers = new Headers(generateHeaders({ clientInfo: { ide, version } }));
      return [headers.get("X-Context7-Client-IDE"), headers.get("X-Context7-Client-Version")];
    };
    expect(sent("Visual Studio Code", "1.107.0")).toEqual(["Visual Studio Code", "1.107.0"]);
    expect(sent("通义灵码")).toEqual(["????", "1.0.0"]);
    expect(sent("Acme™ Code 🚀", "2.0–beta")).toEqual(["Acme? Code ?", "2.0?beta"]);
    expect(sent("Acme\nCode")[0]).toBe("Acme?Code");
    expect(sent("Café")[0]).toBe("Café");
    expect(sent("я".repeat(100))[0]).toBe("?".repeat(64));
  });
});
