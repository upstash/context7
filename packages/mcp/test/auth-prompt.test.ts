import { McpServer } from "@modelcontextprotocol/server";
import { expect, test, vi } from "vitest";
import { maybeElicitAuthSignIn } from "../src/lib/auth/auth-prompt.js";

test("only an anonymous nudge opens the sign-in form", () => {
  const server = new McpServer({ name: "test", version: "1.0.0" });
  vi.spyOn(server.server, "getClientCapabilities").mockReturnValue({ elicitation: {} });
  const elicit = vi.spyOn(server.server, "elicitInput").mockResolvedValue({ action: "decline" });

  maybeElicitAuthSignIn(server, {}, undefined);
  maybeElicitAuthSignIn(server, {}, "quota");
  maybeElicitAuthSignIn(server, { apiKey: "ctx7sk-test" }, "nudge");
  expect(elicit).not.toHaveBeenCalled();

  maybeElicitAuthSignIn(server, {}, "nudge");
  expect(elicit).toHaveBeenCalledOnce();
});
