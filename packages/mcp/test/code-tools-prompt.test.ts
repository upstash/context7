import { beforeEach, describe, expect, test } from "vitest";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  CODE_TOOLS_PROMPT_HEADER,
  readCodeToolsPromptSignal,
  resetCodeToolsPrompt,
  shouldAskForCodeToolsPrompt,
} from "../src/lib/code-tools-prompt.js";
import type { ClientContext } from "../src/lib/types.js";

const server = (elicitation: boolean) =>
  ({
    server: { getClientCapabilities: () => (elicitation ? { elicitation: {} } : {}) },
  }) as unknown as McpServer;

const signedInStdio: ClientContext = { apiKey: "ctx7sk-test", transport: "stdio" };

const answer = (value: string) =>
  new Response(null, { headers: { [CODE_TOOLS_PROMPT_HEADER]: value } });

describe("code tools prompt", () => {
  beforeEach(() => resetCodeToolsPrompt());

  test("asks only for a signed-in stdio client with elicitation and the code tools off", () => {
    expect(shouldAskForCodeToolsPrompt(server(true), signedInStdio, false)).toBe(true);
    expect(shouldAskForCodeToolsPrompt(server(true), signedInStdio, true)).toBe(false);
    expect(shouldAskForCodeToolsPrompt(server(false), signedInStdio, false)).toBe(false);
    expect(shouldAskForCodeToolsPrompt(server(true), { transport: "stdio" }, false)).toBe(false);
    expect(
      shouldAskForCodeToolsPrompt(server(true), { ...signedInStdio, transport: "http" }, false)
    ).toBe(false);
  });

  test("shows the dialog on 1 and stops asking after any answer", () => {
    const ctx: ClientContext = { ...signedInStdio, askCodeToolsPrompt: true };
    readCodeToolsPromptSignal(answer("1"), ctx);
    expect(ctx.showCodeToolsPrompt).toBe(true);
    expect(shouldAskForCodeToolsPrompt(server(true), signedInStdio, false)).toBe(false);

    resetCodeToolsPrompt();
    const declined: ClientContext = { ...signedInStdio, askCodeToolsPrompt: true };
    readCodeToolsPromptSignal(answer("0"), declined);
    expect(declined.showCodeToolsPrompt).toBeUndefined();
    expect(shouldAskForCodeToolsPrompt(server(true), signedInStdio, false)).toBe(false);
  });

  test("keeps asking while the app sends no answer", () => {
    const ctx: ClientContext = { ...signedInStdio, askCodeToolsPrompt: true };
    readCodeToolsPromptSignal(new Response(null), ctx);
    expect(shouldAskForCodeToolsPrompt(server(true), signedInStdio, false)).toBe(true);
  });
});
