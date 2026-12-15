import { CONTEXT7_API_BASE_URL } from "./constants.js";
import {
  CODE_NAVIGATION,
  CODE_TOOLS,
  INTELLIGENCE_TOOLS,
  type ExperimentalTool,
  type IntelligenceOperation,
} from "./tool-names.js";

const operations = Object.keys(INTELLIGENCE_TOOLS) as IntelligenceOperation[];
let capabilities: { expires: number; result: Promise<string[]> } | undefined;

// Deployment capabilities are common to all callers. Never cache an identity or a choice here.
// A pre-pilot API, an outage or an invalid response advertises no pilot operations.
async function readCapabilities(): Promise<string[]> {
  try {
    const response = await fetch(
      `${CONTEXT7_API_BASE_URL}/v2/mcp/experimental-tools?capabilities=code`,
      {
        signal: AbortSignal.timeout(1500),
        redirect: "error",
      }
    );
    if (!response.ok) return [];
    const data = (await response.json()) as { operations?: unknown };
    return Array.isArray(data.operations)
      ? data.operations.filter((s) => typeof s === "string")
      : [];
  } catch {
    return [];
  }
}

/** Navigation results rely on find-symbol and read-code. Include source search only
 * when the API supports at least one selected navigation tool. */
export async function resolveExperimentalTools(experimentalTools: readonly ExperimentalTool[]) {
  if (!experimentalTools.includes(CODE_NAVIGATION)) return { experimentalTools, intelligence: [] };
  if (!capabilities || capabilities.expires <= Date.now()) {
    capabilities = { expires: Date.now() + 30_000, result: readCapabilities() };
  }
  const available = await capabilities.result;
  const intelligence = operations.filter((op) => available.includes(op));
  if (!intelligence.length) {
    return {
      experimentalTools: experimentalTools.filter((tool) => tool !== CODE_NAVIGATION),
      intelligence,
    };
  }
  return {
    experimentalTools: experimentalTools.includes(CODE_TOOLS)
      ? experimentalTools
      : [CODE_TOOLS, ...experimentalTools],
    intelligence,
  };
}

const guidance: Record<IntelligenceOperation, string> = {
  callers: "find-callers for direct incoming calls",
  callees: "find-callees for direct outgoing calls",
  trace: "trace-call-path for a chain between two known endpoints",
  discover: "search-code for behavior without a known name",
  impact: "analyze-impact for possible downstream effects on callers and tests",
  map: "get-repo-map for a package overview",
};

export function intelligenceInstructions(selected: readonly IntelligenceOperation[]): string {
  if (!selected.length) return "";
  return (
    "Use query-docs for public usage, find-symbol for declarations or references, and " +
    selected.map((op) => guidance[op]).join(", ") +
    ". Reuse the commit and target IDs. State coverage gaps. Static links cannot establish runtime order."
  );
}
