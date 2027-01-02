import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { clientKind } from "./auth/client.js";
import { capAddress } from "./auth/quota-discovery.js";
import { credentialOwner } from "./credential-owner.js";
import { findJsonRpcMessage } from "./json-rpc.js";
import { createSnapshotPoller, POLL_MS } from "./snapshot-poller.js";
import {
  EXPERIMENTAL_TOOL_NAMES,
  experimentalToolsFrom,
  SUBMIT_DOCS_FEEDBACK_TOOL,
  type ExperimentalTool,
} from "./tool-names.js";
import type { ClientContext } from "./types.js";
import { messageClientName } from "./utils.js";

const CLIENT_METHODS = ["initialize", "server/discover", "tools/list", "tools/call"];

/**
 * The share of the hosted server's callers that get an experimental tool without turning it on.
 * An admin sets a percentage per tool in context7app, and each process polls them with the callers
 * to leave out (`app/api/internal/mcp/tool-rollout/route.ts`). 0 turns a tool's rollout off at the
 * next poll.
 */
interface Rollout {
  version: string;
  /** The tools above 0%. */
  percents: ReadonlyMap<ExperimentalTool, number>;
  /**
   * Every user and API key that must get no tool: Enterprise and on-premise callers, and opt-outs.
   * This server cannot tell a caller's plan, so the app must list them all, and it answers an
   * error rather than a list without them. An API key made in the last minute or so is not in it
   * yet, and a session keeps the tools it listed.
   */
  excluded: ReadonlySet<string>;
}

/** Percentages this old may have been turned off since, so they no longer apply. */
const MAX_SNAPSHOT_AGE_MS = 20 * POLL_MS;

const poller = createSnapshotPoller<Rollout>({
  label: "tool rollout",
  path: "/internal/mcp/tool-rollout",
  subject: "tool-rollout",
  missing: { version: "0", percents: new Map(), excluded: new Set() },
  parse(body) {
    const { version, percents, excluded } = (body ?? {}) as Record<string, unknown>;
    if (
      typeof version !== "string" ||
      !percents ||
      typeof percents !== "object" ||
      !Array.isArray(excluded)
    ) {
      throw new Error("Invalid tool rollout");
    }
    const active = new Map<ExperimentalTool, number>();
    // A tool this server does not know is skipped: the app can be ahead of it.
    for (const tool of EXPERIMENTAL_TOOL_NAMES) {
      const percent = (percents as Record<string, unknown>)[tool] ?? 0;
      if (
        typeof percent !== "number" ||
        !Number.isInteger(percent) ||
        percent < 0 ||
        percent > 100
      ) {
        throw new Error(`Invalid rollout percentage of ${tool}`);
      }
      if (percent > 0) active.set(tool, percent);
    }
    return { version, percents: active, excluded: new Set(excluded) };
  },
});

export const startToolRollout = poller.start;
export const stopToolRollout = poller.stop;
export const refreshToolRollout = poller.refresh;

const digestOf = (text: string) => createHash("sha256").update(`tool-rollout-v1:${text}`).digest();

/** A caller's bucket (0 to 99) for a tool. Each tool has its own, so rollouts are independent. */
export const rolloutBucket = (tool: ExperimentalTool, identity: string) =>
  digestOf(`${tool}:${identity}`).readUInt32BE() % 100;

/**
 * A caller's name in the app's exclusion list. The app makes the same names (context7app
 * `lib/mcp/toolRollout.ts`), so change both together.
 */
export const rolloutUnitId = (identity: string) => digestOf(identity).toString("hex", 0, 8);

/**
 * A stable identity: the user or the API key, else the address of an anonymous caller. A
 * credential that names no Context7 user (Entra, Vercel Marketplace) has none. An anonymous caller
 * whose address changes, or who signs in, can lose a tool that its session listed; a call to it
 * then answers that the tool is not found.
 */
function identityOf({ apiKey, clientIp }: { apiKey?: string; clientIp?: string }) {
  if (apiKey) {
    const owner = credentialOwner(apiKey);
    if (!owner) return undefined;
    return "userId" in owner ? `user:${owner.userId}` : `key:${owner.apiKeyHash}`;
  }
  return clientIp && isIP(clientIp) ? `ip:${capAddress(clientIp)}` : undefined;
}

/** The rollout that applies now: none before the first read and after a long outage of the app. */
function currentRollout(): Rollout | undefined {
  const { current } = poller;
  if (!current?.percents.size || Date.now() - poller.lastReadAt >= MAX_SNAPSHOT_AGE_MS) {
    return undefined;
  }
  return current;
}

/** Whether callers get different tool lists because of a rollout, so no list may be shared. */
export const toolRolloutActive = () => currentRollout() !== undefined;

/**
 * Codex asks its user to approve each feedback call, and `codex exec` can fail on it, so only
 * people who turned the tool on get it there.
 */
const unsuitable = (tool: ExperimentalTool, client?: string) =>
  tool === SUBMIT_DOCS_FEEDBACK_TOOL && clientKind(client) === "codex";

/**
 * The experimental tools the caller gets by default, with the tools they need. The client is the
 * one that the JSON-RPC `body` names, else the one of the User-Agent.
 */
export function rolloutTools(
  caller: Pick<ClientContext, "apiKey" | "clientIp" | "clientInfo">,
  body?: unknown
): ExperimentalTool[] {
  const rollout = currentRollout();
  const identity = rollout && identityOf(caller);
  if (!identity || rollout.excluded.has(rolloutUnitId(identity))) return [];
  const client =
    messageClientName(findJsonRpcMessage(body, CLIENT_METHODS)?.params) ?? caller.clientInfo?.ide;
  return experimentalToolsFrom(
    [...rollout.percents]
      .filter(
        ([tool, percent]) => rolloutBucket(tool, identity) < percent && !unsuitable(tool, client)
      )
      .map(([tool]) => tool)
  );
}
