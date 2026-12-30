import { createHash } from "node:crypto";
import { isIP, SocketAddress } from "node:net";
import { createSnapshotPoller, POLL_MS } from "../snapshot-poller.js";
import { findJsonRpcMessage } from "../json-rpc.js";
import { QUERY_DOCS_TOOL, RESOLVE_LIBRARY_ID_TOOL } from "../tool-names.js";
import type { ClientContext } from "../types.js";
import { identifyClient } from "./client.js";
import { quotaSignIn } from "./quota-sign-in.js";

const MAX_SNAPSHOT_AGE = 2 * POLL_MS + 5_000;

// ChatGPT discovers optional OAuth before its first lookup. Discovery alone cannot
// start a challenge. The blocked lookup still needs a fresh affirmative response.
const discovery = createSnapshotPoller({
  label: "optional sign-in",
  path: "/internal/mcp/lazy-auth",
  subject: "lazy-auth",
  parse(body) {
    const share = (body as { hosted?: unknown })?.hosted;
    if (typeof share !== "number" || !Number.isInteger(share) || share < 0 || share > 100)
      throw new Error("Invalid hosted sign-in percentage");
    return { version: String(share), share };
  },
});
export const startQuotaDiscovery = discovery.start;

/** An IPv6 address by its /64, since a host can rotate addresses within it; else as it is. */
export function capAddress(ip: string) {
  if (isIP(ip) !== 6) return ip;
  const address = new SocketAddress({ address: ip, family: "ipv6" }).address.replace(
    /^::ffff:(?=\d+\.)/,
    ""
  );
  if (address.includes(".")) return address;
  const [left, right] = address.split("::").map((half) => (half ? half.split(":") : []));
  const zeros = right ? Array<string>(8 - left.length - right.length).fill("0") : [];
  const prefix = [...left, ...zeros, ...(right ?? [])].slice(0, 4);
  return prefix.every((group) => group === "0") ? address : `${prefix.join(":")}::/64`;
}

// The app groups local callers and its conversion report the same way (lib/lazyAuth/rollout.ts in
// context7app). Both must hash the same string.
export function discoveryBucket(ip: string) {
  if (!isIP(ip)) return 100;
  const address = capAddress(ip);
  return createHash("sha256").update(`lazy-auth-v1:${address}`).digest().readUInt32BE() % 100;
}

// A single request gets one decision. Never replay a batch, even one containing one lookup.
export function hostedSignIn(body: unknown, ctx: ClientContext, userAgent: string | null) {
  const share = discovery.current?.share;
  if (
    !share ||
    !ctx.clientIp ||
    ctx.apiKey ||
    ctx.mcpAuthMode !== "observe" ||
    Date.now() - discovery.lastReadAt >= MAX_SNAPSHOT_AGE ||
    Array.isArray(body)
  )
    return;
  const request = findJsonRpcMessage(body, ["tools/list", "server/discover", "tools/call"]);
  if (!request) return;
  // Other tools may stream progress. Pass them straight through without inspecting their SSE.
  if (
    request.method === "tools/call" &&
    request.params?.name !== QUERY_DOCS_TOOL &&
    request.params?.name !== RESOLVE_LIBRARY_ID_TOOL
  )
    return;
  const client = identifyClient(request.params?._meta, ctx.clientInfo, userAgent);
  if (!client) return;
  const bucket = discoveryBucket(ctx.clientIp);
  if (bucket === 100) return;
  const arm: "offered" | "control" = bucket < share ? "offered" : "control";
  if (request.method !== "tools/call")
    return client.kind === "chatgpt" ? { offerAccountLinking: arm === "offered" } : undefined;
  const policy = quotaSignIn(client);
  if (policy) return { arm, policy };
}
