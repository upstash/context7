import { describe, test, expect, vi, afterEach } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { Context7Agent } from "./context7";

type Call = [string, Record<string, string>];

const resolve: Call = ["resolveLibraryId", { query: "routing", libraryName: "Next.js" }];
const docs: Call = ["queryDocs", { libraryId: "/vercel/next.js", query: "routing" }];
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

async function run(calls: Call[]) {
  vi.stubGlobal("fetch", async (url: unknown) =>
    String(url).includes("libs/search")
      ? Response.json({
          results: [{ id: "/vercel/next.js", title: "Next.js", description: "stub" }],
        })
      : new Response("stub documentation", { headers: { "content-type": "text/plain" } })
  );

  let i = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      const call = calls[i++];
      return {
        content: call
          ? [
              {
                type: "tool-call" as const,
                toolCallId: `c${i}`,
                toolName: call[0],
                input: JSON.stringify(call[1]),
              },
            ]
          : [{ type: "text" as const, text: "ANSWER" }],
        finishReason: { unified: call ? "tool-calls" : "stop", raw: undefined },
        usage,
        warnings: [],
      };
    },
  });

  const agent = new Context7Agent({ model, apiKey: "ctx7sk-placeholder" });
  return agent.generate({ prompt: "question" });
}

describe("Context7Agent default step limit", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("leaves a step to answer after the 6 tool calls AGENT_PROMPT allows", async () => {
    const result = await run([resolve, resolve, resolve, docs, docs, docs]);

    expect(result.finishReason).toBe("stop");
    expect(result.text).toBe("ANSWER");
  });
});
