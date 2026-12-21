import { createHash } from "node:crypto";
import { isIP, SocketAddress } from "node:net";
import { createSnapshotPoller } from "../snapshot-poller.js";
import { findJsonRpcMessage } from "../json-rpc.js";
import { envelopeClientInfo } from "../utils.js";
import { isChatGPT } from "./quota-sign-in.js";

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

export function discoveryBucket(ip: string) {
  const family = isIP(ip);
  if (!family) return 100;
  const address =
    family === 6
      ? new SocketAddress({ address: ip, family: "ipv6" }).address.replace(/^::ffff:(?=\d+\.)/, "")
      : ip;
  return createHash("sha256").update(`lazy-auth-v1:${address}`).digest().readUInt32BE() % 100;
}

export function offerAccountLinking(body: unknown, userAgent?: string, ip?: string) {
  const meta = findJsonRpcMessage(body, ["tools/list", "server/discover"])?.params?._meta;
  if (!isChatGPT(meta, envelopeClientInfo(meta)?.ide, userAgent)) return false;
  return (
    !!ip &&
    Date.now() - discovery.lastReadAt < 35_000 &&
    discoveryBucket(ip) < (discovery.current?.share ?? 0)
  );
}
