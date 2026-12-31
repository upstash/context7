import { afterEach, describe, test, expect, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { generateText, stepCountIs, tool } from "ai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { z } from "zod";
import {
  resolveLibraryId,
  queryDocs,
  Context7Agent,
  SYSTEM_PROMPT,
  AGENT_PROMPT,
  RESOLVE_LIBRARY_ID_DESCRIPTION,
} from "./index";

const openrouter = createOpenRouter({
  apiKey: process.env.OPENROUTER_API_KEY,
});

const model = openrouter("anthropic/claude-haiku-4.5");

describe("@upstash/context7-tools-ai-sdk", () => {
  describe("Tool structure", () => {
    test("resolveLibraryId() should return a tool object with correct structure", () => {
      const tool = resolveLibraryId();

      expect(tool).toBeDefined();
      expect(tool).toHaveProperty("execute");
      expect(tool).toHaveProperty("inputSchema");
      expect(tool).toHaveProperty("description");
      expect(tool.description).toContain("library");
    });

    test("queryDocs() should return a tool object with correct structure", () => {
      const tool = queryDocs();

      expect(tool).toBeDefined();
      expect(tool).toHaveProperty("execute");
      expect(tool).toHaveProperty("inputSchema");
      expect(tool).toHaveProperty("description");
      expect(tool.description).toContain("documentation");
    });
  });

  describe("Tool cancellation", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    test.each(["resolveLibraryId", "queryDocs"])(
      "%s stops retrying when cancelled",
      async (name) => {
        const controller = new AbortController();
        const fetch = vi
          .fn()
          .mockImplementationOnce(async () => {
            controller.abort();
            return new Response(null, { status: 503 });
          })
          .mockResolvedValue(new Response(null, { status: 404 }));
        vi.stubGlobal("fetch", fetch);

        const config = { apiKey: "ctx7sk-test" };
        const options = { toolCallId: "1", messages: [], abortSignal: controller.signal };
        if (name === "resolveLibraryId") {
          await resolveLibraryId(config).execute!(
            { query: "routing", libraryName: "Next.js" },
            options
          );
        } else {
          await queryDocs(config).execute!(
            { query: "routing", libraryId: "/vercel/next.js" },
            options
          );
        }

        expect(fetch).toHaveBeenCalledOnce();
        expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
      }
    );
  });

  describe("Tool usage with generateText", () => {
    test("resolveLibraryId tool should be called when searching for a library", async () => {
      const result = await generateText({
        model,
        tools: {
          resolveLibraryId: resolveLibraryId(),
        },
        toolChoice: { type: "tool", toolName: "resolveLibraryId" },
        stopWhen: stepCountIs(2),
        prompt: "Search for 'react' library",
      });

      expect(result.toolCalls.length).toBeGreaterThan(0);
      expect(result.toolCalls[0].toolName).toBe("resolveLibraryId");
      expect(result.toolResults.length).toBeGreaterThan(0);
      const toolResult = result.toolResults[0] as unknown as { output: string };
      expect(typeof toolResult.output).toBe("string");
      expect(toolResult.output).toContain("Context7-compatible library ID");
    }, 30000);

    test("queryDocs tool should fetch documentation", async () => {
      const result = await generateText({
        model,
        tools: {
          queryDocs: queryDocs(),
        },
        toolChoice: { type: "tool", toolName: "queryDocs" },
        stopWhen: stepCountIs(2),
        prompt: "Fetch documentation for library ID '/facebook/react' about hooks",
      });

      expect(result.toolCalls.length).toBeGreaterThan(0);
      expect(result.toolCalls[0].toolName).toBe("queryDocs");
      expect(result.toolResults.length).toBeGreaterThan(0);
      const toolResult = result.toolResults[0] as unknown as { output: string };
      expect(typeof toolResult.output).toBe("string");
      expect(toolResult.output.length).toBeGreaterThan(0);
    }, 30000);

    test("both tools can work together in a multi-step flow", async () => {
      const result = await generateText({
        model,
        tools: {
          resolveLibraryId: resolveLibraryId(),
          queryDocs: queryDocs(),
        },
        stopWhen: stepCountIs(5),
        prompt:
          "First use resolveLibraryId to find the Next.js library, then use queryDocs to get documentation about routing",
      });

      const allToolCalls = result.steps.flatMap((step) => step.toolCalls);
      const toolNames = allToolCalls.map((call) => call.toolName);
      expect(toolNames).toContain("resolveLibraryId");
      expect(toolNames).toContain("queryDocs");
    }, 60000);
  });

  describe("Context7Agent class", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    test.each([
      { calls: 6, finishReason: "stop", text: "Routing guide" },
      { calls: 7, finishReason: "tool-calls", text: "" },
    ])("limits $calls tool calls to seven steps", async ({ calls, finishReason, text }) => {
      vi.stubGlobal("fetch", async () => new Response("Next.js routing documentation"));
      let step = 0;
      const model = new MockLanguageModelV3({
        doGenerate: async () => {
          const answer = ++step > calls;
          const resolve = step <= 3;
          return {
            content: answer
              ? [{ type: "text", text: "Routing guide" }]
              : [
                  {
                    type: "tool-call",
                    toolCallId: String(step),
                    toolName: resolve ? "resolveLibraryId" : "queryDocs",
                    input: JSON.stringify({
                      query: "routing",
                      ...(resolve ? { libraryName: "Next.js" } : { libraryId: "/vercel/next.js" }),
                    }),
                  },
                ],
            finishReason: { unified: answer ? "stop" : "tool-calls", raw: undefined },
            usage: {
              inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
            warnings: [],
          };
        },
      });
      const agent = new Context7Agent({ model, apiKey: "ctx7sk-test" });

      const result = await agent.generate({ prompt: "How does routing work?" });

      expect(result.steps).toHaveLength(7);
      expect(result.text).toBe(text);
      expect(result.finishReason).toBe(finishReason);
    });

    test("should accept additional tools alongside Context7 tools", () => {
      const customTool = tool({
        description: "A custom test tool",
        inputSchema: z.object({
          input: z.string().describe("Test input"),
        }),
        execute: async ({ input }) => ({ result: `processed: ${input}` }),
      });

      const agent = new Context7Agent({
        model,
        tools: {
          customTool,
        },
      });

      expect(Object.keys(agent.tools).sort()).toEqual([
        "customTool",
        "queryDocs",
        "resolveLibraryId",
      ]);
    });

    test("should include Context7 tools in generate result", async () => {
      const agent = new Context7Agent({
        model,
        stopWhen: stepCountIs(5),
      });

      const result = await agent.generate({
        prompt:
          "Use resolveLibraryId to search for Next.js, then use queryDocs to get routing documentation",
      });

      expect(result).toBeDefined();

      const allToolCalls = result.steps.flatMap((step) => step.toolCalls);
      const toolNames = allToolCalls.map((call) => call.toolName);

      expect(toolNames).toContain("resolveLibraryId");
      expect(toolNames).toContain("queryDocs");
    }, 60000);
  });

  describe("Prompt exports", () => {
    test("should export SYSTEM_PROMPT", () => {
      expect(SYSTEM_PROMPT).toBeDefined();
      expect(typeof SYSTEM_PROMPT).toBe("string");
      expect(SYSTEM_PROMPT.length).toBeGreaterThan(0);
    });

    test("AGENT_PROMPT names both inputs in the resolver step", () => {
      const resolver = AGENT_PROMPT.split("\n\n").find((step) => step.includes("resolveLibraryId"));
      expect(resolver).toBeDefined();
      expect(resolver).toMatch(/\blibraryName\b/);
      expect(resolver).toMatch(/\bquery\b/);
    });

    test("AGENT_PROMPT skips resolution for both explicit ID formats", () => {
      const directLookup = AGENT_PROMPT.split("\n\n").find((step) => step.includes("/org/project"));
      expect(directLookup).toBeDefined();
      expect(directLookup).toMatch(/\/org\/project\b(?!\/)/);
      expect(directLookup).toContain("/org/project/version");
      expect(directLookup).toMatch(/\bskip\b/i);
    });

    test("should export RESOLVE_LIBRARY_ID_DESCRIPTION", () => {
      expect(RESOLVE_LIBRARY_ID_DESCRIPTION).toBeDefined();
      expect(typeof RESOLVE_LIBRARY_ID_DESCRIPTION).toBe("string");
      expect(RESOLVE_LIBRARY_ID_DESCRIPTION).toContain("library");
    });
  });
});
