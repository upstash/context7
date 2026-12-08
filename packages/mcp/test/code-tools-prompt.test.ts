import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  isInputRequiredResult,
} from "@modelcontextprotocol/server";
import {
  CODE_TOOLS_ENABLE_URL,
  CODE_TOOLS_PROMPT_HEADER,
  codeToolsInputRequired,
  readCodeToolsPromptSignal,
  resetCodeToolsPrompt,
  shouldAskForCodeToolsDialog,
} from "../src/lib/code-tools-prompt.js";
import type { ClientContext } from "../src/lib/types.js";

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

  test("asks only for a signed-in 2026-07-28 client that declares URL elicitation", () => {
    expect(shouldAskForCodeToolsDialog(modernWithUrl, signedInHttp, false)).toBe(true);
    expect(shouldAskForCodeToolsDialog(modernWithUrl, signedInStdio, false)).toBe(true);
    expect(shouldAskForCodeToolsDialog(modern({ form: {} }), signedInHttp, false)).toBe(false);
    expect(shouldAskForCodeToolsDialog(modernWithUrl, signedInHttp, true)).toBe(false);
    expect(shouldAskForCodeToolsDialog(modernWithUrl, { transport: "http" }, false)).toBe(false);
  });

  test("never asks for a 2025-era client, which gets only the note", () => {
    expect(shouldAskForCodeToolsDialog(legacy, signedInStdio, false)).toBe(false);
    expect(shouldAskForCodeToolsDialog(legacy, signedInHttp, false)).toBe(false);
  });

  test("does not ask again on the call that carries the dialog's answer", () => {
    const retry = { ...modernWithUrl, inputResponses: { codeTools: { action: "accept" } } };
    expect(shouldAskForCodeToolsDialog(retry, signedInHttp, false)).toBe(false);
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
    expect(shouldAskForCodeToolsDialog(modernWithUrl, signedInStdio, false)).toBe(false);

    resetCodeToolsPrompt();
    const declined: ClientContext = { ...signedInStdio, askCodeToolsPrompt: true };
    readCodeToolsPromptSignal(answer("0"), declined);
    expect(declined.showCodeToolsPrompt).toBeUndefined();
    expect(shouldAskForCodeToolsDialog(modernWithUrl, signedInStdio, false)).toBe(false);
  });

  test("a hosted server stops asking for an answered credential only, and again after a day", () => {
    vi.useFakeTimers();
    try {
      const ctx: ClientContext = { ...signedInHttp, askCodeToolsPrompt: true };
      readCodeToolsPromptSignal(answer("0"), ctx);
      expect(shouldAskForCodeToolsDialog(modernWithUrl, signedInHttp, false)).toBe(false);
      const otherUser: ClientContext = { ...signedInHttp, apiKey: "ctx7sk-other" };
      expect(shouldAskForCodeToolsDialog(modernWithUrl, otherUser, false)).toBe(true);
      vi.advanceTimersByTime(24 * 60 * 60 * 1000 + 1);
      expect(shouldAskForCodeToolsDialog(modernWithUrl, signedInHttp, false)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("keeps asking while the app sends no answer", () => {
    const ctx: ClientContext = { ...signedInStdio, askCodeToolsPrompt: true };
    readCodeToolsPromptSignal(new Response(null), ctx);
    expect(shouldAskForCodeToolsDialog(modernWithUrl, signedInStdio, false)).toBe(true);
  });
});
