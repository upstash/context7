import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  isInputRequiredResult,
  type McpServer,
} from "@modelcontextprotocol/server";
import {
  CODE_TOOLS_ENABLE_URL,
  CODE_TOOLS_PROMPT_HEADER,
  codeToolsInputRequired,
  codeToolsPromptMode,
  readCodeToolsPromptSignal,
  resetCodeToolsPrompt,
} from "../src/lib/code-tools-prompt.js";
import type { ClientContext } from "../src/lib/types.js";

const server = (elicitation: boolean) =>
  ({
    server: { getClientCapabilities: () => (elicitation ? { elicitation: {} } : {}) },
  }) as unknown as McpServer;

const signedInStdio: ClientContext = { apiKey: "ctx7sk-test", transport: "stdio" };
const signedInHttp: ClientContext = { apiKey: "ctx7sk-test", transport: "http" };

const legacy = {};
const modern = (elicitation: Record<string, unknown>) => ({
  envelope: {
    [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
    [CLIENT_CAPABILITIES_META_KEY]: { elicitation },
  },
});
const modernWithUrl = modern({ form: {}, url: {} });

const answer = (value: string) =>
  new Response(null, { headers: { [CODE_TOOLS_PROMPT_HEADER]: value } });

describe("code tools prompt", () => {
  beforeEach(() => resetCodeToolsPrompt());

  test("pushes a dialog only to a signed-in 2025-era stdio client with elicitation", () => {
    expect(codeToolsPromptMode(server(true), legacy, signedInStdio, false)).toBe("push");
    expect(codeToolsPromptMode(server(true), legacy, signedInStdio, true)).toBeUndefined();
    expect(codeToolsPromptMode(server(false), legacy, signedInStdio, false)).toBeUndefined();
    expect(
      codeToolsPromptMode(server(true), legacy, { transport: "stdio" }, false)
    ).toBeUndefined();
    expect(codeToolsPromptMode(server(true), legacy, signedInHttp, false)).toBeUndefined();
  });

  test("returns the dialog inline to a 2026-07-28 client that declares URL elicitation", () => {
    expect(codeToolsPromptMode(server(false), modernWithUrl, signedInHttp, false)).toBe("inline");
    expect(codeToolsPromptMode(server(false), modernWithUrl, signedInStdio, false)).toBe("inline");
    expect(
      codeToolsPromptMode(server(false), modern({ form: {} }), signedInHttp, false)
    ).toBeUndefined();
    expect(codeToolsPromptMode(server(false), modernWithUrl, signedInHttp, true)).toBeUndefined();
    expect(
      codeToolsPromptMode(server(false), modernWithUrl, { transport: "http" }, false)
    ).toBeUndefined();
  });

  test("does not ask again on the call that carries the dialog's answer", () => {
    const retry = { ...modernWithUrl, inputResponses: { codeTools: { action: "accept" } } };
    expect(codeToolsPromptMode(server(false), retry, signedInHttp, false)).toBeUndefined();
  });

  test("the inline dialog is a URL elicitation with the enable link", () => {
    const result = codeToolsInputRequired();
    expect(isInputRequiredResult(result)).toBe(true);
    expect(JSON.stringify(result)).toContain(CODE_TOOLS_ENABLE_URL);
    expect(JSON.stringify(result)).toContain('"mode":"url"');
  });

  test("on stdio, shows the dialog on 1 and stops asking after any answer", () => {
    const ctx: ClientContext = { ...signedInStdio, askCodeToolsPrompt: true };
    readCodeToolsPromptSignal(answer("1"), ctx);
    expect(ctx.showCodeToolsPrompt).toBe(true);
    expect(codeToolsPromptMode(server(true), legacy, signedInStdio, false)).toBeUndefined();

    resetCodeToolsPrompt();
    const declined: ClientContext = { ...signedInStdio, askCodeToolsPrompt: true };
    readCodeToolsPromptSignal(answer("0"), declined);
    expect(declined.showCodeToolsPrompt).toBeUndefined();
    expect(codeToolsPromptMode(server(true), legacy, signedInStdio, false)).toBeUndefined();
  });

  test("a hosted server stops asking for an answered credential only, and again after a day", () => {
    vi.useFakeTimers();
    try {
      const ctx: ClientContext = { ...signedInHttp, askCodeToolsPrompt: true };
      readCodeToolsPromptSignal(answer("0"), ctx);
      expect(
        codeToolsPromptMode(server(false), modernWithUrl, signedInHttp, false)
      ).toBeUndefined();
      const otherUser: ClientContext = { ...signedInHttp, apiKey: "ctx7sk-other" };
      expect(codeToolsPromptMode(server(false), modernWithUrl, otherUser, false)).toBe("inline");
      vi.advanceTimersByTime(24 * 60 * 60 * 1000 + 1);
      expect(codeToolsPromptMode(server(false), modernWithUrl, signedInHttp, false)).toBe("inline");
    } finally {
      vi.useRealTimers();
    }
  });

  test("keeps asking while the app sends no answer", () => {
    const ctx: ClientContext = { ...signedInStdio, askCodeToolsPrompt: true };
    readCodeToolsPromptSignal(new Response(null), ctx);
    expect(codeToolsPromptMode(server(true), legacy, signedInStdio, false)).toBe("push");
  });
});
