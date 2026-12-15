import { CONTEXT7_API_BASE_URL } from "./constants.js";
import {
  CODE_NAVIGATION,
  CODE_TOOLS,
  INTELLIGENCE_TOOLS,
  type ExperimentalTool,
  type IntelligenceOperation,
} from "./tool-names.js";

const operations = Object.keys(INTELLIGENCE_TOOLS) as IntelligenceOperation[];
let capabilities: { expires: number; operations: IntelligenceOperation[] } | undefined;
let refreshing: Promise<IntelligenceOperation[]> | undefined;

// Deployment capabilities are common to all callers. Never cache an identity or a choice here.
// A valid empty list disables navigation. A failed refresh leaves the last list intact.
async function readCapabilities(): Promise<IntelligenceOperation[] | undefined> {
  try {
    const response = await fetch(
      `${CONTEXT7_API_BASE_URL}/v2/mcp/experimental-tools?capabilities=code`,
      {
        signal: AbortSignal.timeout(1500),
        redirect: "error",
      }
    );
    if (!response.ok) return;
    const { operations: available } = (await response.json()) as { operations?: unknown };
    if (!Array.isArray(available) || !available.every((op) => typeof op === "string")) return;
    return operations.filter((op) => available.includes(op));
  } catch {
    return;
  }
}

// Only cold starts wait for the probe. A single background refresh serves all HTTP
// sessions, and the API still enforces its operation switch on every call and poll.
function availableOperations() {
  if (capabilities && capabilities.expires > Date.now()) return capabilities.operations;
  refreshing ??= readCapabilities().then((result) => {
    const available = result ?? capabilities?.operations ?? [];
    capabilities = { expires: Date.now() + 30_000, operations: available };
    refreshing = undefined;
    return available;
  });
  return capabilities?.operations ?? refreshing;
}

/** Navigation results rely on find-symbol and read-code. Include source search only
 * when the API supports at least one selected navigation tool. */
export async function resolveExperimentalTools(experimentalTools: readonly ExperimentalTool[]) {
  if (!experimentalTools.includes(CODE_NAVIGATION)) return { experimentalTools, intelligence: [] };
  const intelligence = await availableOperations();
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
