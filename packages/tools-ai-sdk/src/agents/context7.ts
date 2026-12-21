import { ToolLoopAgent, type ToolLoopAgentSettings, type ToolSet, stepCountIs } from "ai";
import { resolveLibraryId, queryDocs } from "@tools";
import { AGENT_PROMPT, MAX_CALLS_PER_TOOL } from "@prompts";

/**
 * Configuration for Context7 agent.
 */
export interface Context7AgentConfig extends ToolLoopAgentSettings<never, ToolSet> {
  /**
   * Context7 API key. If not provided, uses the CONTEXT7_API_KEY environment variable.
   */
  apiKey?: string;
}

/**
 * Context7 documentation search agent
 *
 * The agent follows a multi-step workflow:
 * 1. Uses an explicit Context7 library ID or resolves a library name
 * 2. Fetches documentation for that ID
 * 3. Provides answers with code examples
 *
 * @example
 * ```typescript
 * import { Context7Agent } from '@upstash/context7-tools-ai-sdk';
 * import { anthropic } from '@ai-sdk/anthropic';
 *
 * const agent = new Context7Agent({
 *   model: anthropic('claude-sonnet-5-5'),
 *   apiKey: 'your-context7-api-key',
 * });
 *
 * const result = await agent.generate({
 *   prompt: 'How do I use React Server Components?',
 * });
 * ```
 */
export class Context7Agent extends ToolLoopAgent<never, ToolSet> {
  constructor(config: Context7AgentConfig) {
    const {
      model,
      // Allow sequential calls to both built-in tools and one final answer.
      stopWhen = stepCountIs(2 * MAX_CALLS_PER_TOOL + 1),
      instructions,
      apiKey,

      tools,
      ...agentSettings
    } = config;

    const context7Config = { apiKey };

    super({
      ...agentSettings,
      model,
      instructions: instructions || AGENT_PROMPT,
      tools: {
        ...tools,
        resolveLibraryId: resolveLibraryId(context7Config),
        queryDocs: queryDocs(context7Config),
      },
      stopWhen,
    });
  }
}
