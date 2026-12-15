import { CONTEXT7_API_BASE_URL } from "./constants.js";
import {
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

export async function selectedOperations(
  experimental: readonly ExperimentalTool[],
  requested: unknown
): Promise<IntelligenceOperation[]> {
  if (!experimental.includes(CODE_TOOLS) || typeof requested !== "string") return [];
  const allow = process.env.CODE_INTELLIGENCE_OPERATIONS?.split(",").map((s) => s.trim());
  const wanted = requested.split(",").map((s) => s.trim());
  const selected = operations.filter((op) => allow?.includes(op) && wanted.includes(op));
  if (!selected.length) return [];
  if (!capabilities || capabilities.expires <= Date.now()) {
    capabilities = { expires: Date.now() + 30_000, result: readCapabilities() };
  }
  const available = await capabilities.result;
  return selected.filter((op) => available.includes(op));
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
  const combined = new Set<string>(combinedOperations(selected));
  return (
    "\n\nUse query-docs for public usage, find-symbol for declarations or references, and " +
    selected
      .map((op) =>
        combined.has(op)
          ? guidance[op].replace(INTELLIGENCE_TOOLS[op], "find-symbol " + op)
          : guidance[op]
      )
      .join(", ") +
    ". Reuse the commit and target IDs. State coverage gaps. Static links cannot establish runtime order."
  );
}

// Offline comparison only. Never register the same graph operation under two names.
export function combinedOperations(selected: readonly IntelligenceOperation[]) {
  return process.env.CONTEXT7_GRAPH_VARIANT === "combined"
    ? selected.filter((op) => op === "callers" || op === "callees" || op === "trace")
    : [];
}
