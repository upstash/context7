import { CONTEXT7_API_BASE_URL } from "./constants.js";
import {
  CODE_NAVIGATION,
  CODE_TOOLS,
  NAVIGATION_TOOLS,
  SOURCE_MODES,
  type SourceMode,
  type ExperimentalTool,
  type ResolvedExperimentalTools,
  type NavigationOperation,
} from "./tool-names.js";

const operations = Object.keys(NAVIGATION_TOOLS) as NavigationOperation[];
type Capability = NavigationOperation | SourceMode;
let capabilities: { expires: number; operations: Capability[] | undefined } | undefined;
let refreshing: Promise<Capability[]> | undefined;

// Deployment capabilities are common to all callers. Never cache an identity or a choice here.
// A valid empty list disables navigation. A failed refresh leaves the last list intact.
async function readCapabilities(): Promise<Capability[] | undefined> {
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
    // A paired lookup delegates pagination to the single-direction tools.
    const canPageCalls = available.includes("callers") && available.includes("callees");
    return [...operations, ...SOURCE_MODES].filter(
      (op) => available.includes(op) && (op !== "calls" || canPageCalls)
    );
  } catch {
    return;
  }
}

// Only cold starts wait for the probe. A single background refresh serves all HTTP
// sessions, and the API still enforces its operation switch on every call and poll.
function availableOperations() {
  if (capabilities && capabilities.expires > Date.now()) return capabilities.operations ?? [];
  refreshing ??= readCapabilities().then((result) => {
    const available = result ?? capabilities?.operations;
    // Retry sooner only when we have never received a valid list, including an empty one.
    const ttl = available === undefined ? 5_000 : 30_000;
    capabilities = { expires: Date.now() + ttl, operations: available };
    refreshing = undefined;
    return available ?? [];
  });
  return capabilities?.operations ?? refreshing;
}

/** Navigation results rely on find-symbol and read-code. Include source search only
 * when the API supports at least one selected navigation tool. */
export async function resolveExperimentalTools(
  choice: readonly ExperimentalTool[]
): Promise<ResolvedExperimentalTools> {
  const enabled = new Set(choice);
  const available = enabled.has(CODE_NAVIGATION) ? await availableOperations() : [];
  const navigation = operations.filter((op) => available.includes(op));
  const sourceModes = SOURCE_MODES.filter((op) => available.includes(op));
  if (available.length) enabled.add(CODE_TOOLS);
  else enabled.delete(CODE_NAVIGATION);
  return { enabled, navigation, ...(sourceModes.length ? { sourceModes } : {}) };
}

const guidance: Record<NavigationOperation, string> = {
  calls: "find-calls for both incoming and outgoing calls in one request",
  callers: "find-callers for direct incoming calls",
  callees: "find-callees for direct outgoing calls",
  trace: "trace-call-path for a chain between two known endpoints",
  discover: "search-code for behavior without a known name",
  impact: "analyze-impact for possible downstream effects on callers and tests",
  map: "get-repo-map for a package overview",
};

export const behaviorGuidance =
  "search-code for ranked implementation candidates or grep-code with behavior: true for short source excerpts";

export function navigationInstructions(
  selected: readonly NavigationOperation[],
  sourceModes: readonly SourceMode[] = []
): string {
  if (!selected.length) return "";
  return (
    "Use query-docs for public usage, find-symbol for declarations or references, and " +
    selected
      .map((op) =>
        op === "discover" && sourceModes.includes("behavior") ? behaviorGuidance : guidance[op]
      )
      .join(", ") +
    ". Reuse the commit and target IDs. State coverage gaps. Static links cannot establish runtime order."
  );
}
