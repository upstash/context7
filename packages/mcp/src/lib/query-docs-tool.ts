import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { fetchLibraryContext } from "./api.js";
import type { DeviceLogin } from "./auth/device-login.js";
import type { hostedToolAuth } from "./mcp-http-auth.js";
import { withQuotaSignIn } from "./auth/lookup.js";
import type { InstructionsSessionConfig } from "./instructions-experiment.js";
import type { ToolSummaries } from "./server-instructions.js";
import { aliasArgs, GLOBAL_ALIASES, QUERY_DOCS_ALIASES } from "./tool-args.js";
import { queryDocsDescription } from "./tool-descriptions.js";
import { QUERY_DOCS_TOOL } from "./tool-names.js";
import type { ClientContext } from "./types.js";

/** Registers query-docs, for a session that did not turn it off. */
export function registerQueryDocs(
  server: McpServer,
  getClientContext: (toolCtx: ServerContext) => ClientContext,
  toolSummaries: ToolSummaries,
  toolMeta?: InstructionsSessionConfig["toolMeta"] | typeof hostedToolAuth,
  /** The browser sign-in of a stdio server. */
  login?: DeviceLogin
): void {
  server.registerTool(
    QUERY_DOCS_TOOL,
    {
      title: "Query Documentation",
      ...(toolMeta && { _meta: toolMeta }),
      description: queryDocsDescription(toolSummaries.queryDocs),
      inputSchema: z.preprocess(
        aliasArgs({ ...GLOBAL_ALIASES, ...QUERY_DOCS_ALIASES }),
        z.object({
          libraryId: z
            .string()
            .describe(
              "Exact Context7-compatible library ID (e.g., '/mongodb/docs', '/vercel/next.js', '/supabase/supabase') retrieved from 'resolve-library-id' or directly from user query in the format '/org/project' or '/org/project/version'."
            ),
          query: z
            .string()
            .describe(
              "What to look up in the library's documentation, scoped to a single concept. Be specific and include relevant details, but keep each query to one topic — if the user's question spans multiple distinct concepts, make a separate call per concept instead of combining them, unless the question is about how the concepts interact. Good: 'How to set up authentication with JWT in Express.js' or 'React useEffect cleanup function examples'. Bad (too vague): 'auth' or 'hooks'. Bad (too broad): 'routing and auth and caching in Next.js'. The query is sent to the Context7 API for processing. Do not include any sensitive or confidential information such as API keys, passwords, credentials, personal data, or proprietary code in your query."
            ),
          // No length limit here: the API trims long values instead of rejecting the call.
          language: z
            .string()
            .optional()
            .describe(
              "Programming language the user is writing code in, such as 'Python', 'TypeScript', 'Go', or 'C#'. Ranks code examples in that language first. Leave it out when the language is unknown or does not apply."
            ),
          version: z
            .string()
            .optional()
            .describe(
              "Version of the library the user's project uses or the question names, as written there, such as '15.4.3', '^15.4.3' or '14'. Pass it here, not as a suffix of libraryId. Leave it out for the latest documentation."
            ),
        })
      ),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
        idempotentHint: true,
      },
    },
    withQuotaSignIn(server, getClientContext, fetchLibraryContext, login)
  );
}
