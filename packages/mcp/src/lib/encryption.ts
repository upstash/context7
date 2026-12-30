import { createCipheriv, createHmac, randomBytes } from "crypto";
import { isIP } from "node:net";
import { MAX_CLIENT_FIELD_LENGTH, SERVER_VERSION } from "./constants.js";
import { CODE_TOOLS } from "./tool-names.js";
import type { ClientContext, InstructionsArm } from "./types.js";

export const INSTRUCTIONS_ARM_HEADER = "X-Context7-Instructions-Assertion";

const ASSERTION_ALGORITHM = "aes-256-gcm";
const ASSERTION_VERSION = "v1";
let reportedInvalidAssertionKey = false;

function validateEncryptionKey(key: string): boolean {
  // Must be exactly 64 hex characters (32 bytes)
  return /^[0-9a-fA-F]{64}$/.test(key);
}

function assertionKey() {
  const key = process.env.MCP_CLIENT_IP_ASSERTION_KEY;
  return key && validateEncryptionKey(key) ? Buffer.from(key, "hex") : null;
}

/** Whether this process holds the key the app shares with the hosted MCP server. */
export function hasMcpAssertionKey(): boolean {
  return assertionKey() !== null;
}

/**
 * Seal `plaintext` as a short-lived assertion the app opens with `openMcpAssertion(tag, …)`.
 * Format: <tag>:<unix timestamp seconds>:<12-byte nonce hex>:<ciphertext + tag hex>. The tag
 * and timestamp are authenticated data, so one kind of assertion cannot pass as another.
 */
export function sealMcpAssertion(
  tag: string,
  plaintext: string,
  nowMs = Date.now(),
  nonce = randomBytes(12)
): string | null {
  const key = assertionKey();
  if (!key || nonce.length !== 12) return null;
  try {
    const timestamp = Math.floor(nowMs / 1000).toString();
    const aad = `${tag}:${timestamp}`;
    const cipher = createCipheriv(ASSERTION_ALGORITHM, key, nonce);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const ciphertextAndTag = Buffer.concat([ciphertext, cipher.getAuthTag()]);
    return `${aad}:${nonce.toString("hex")}:${ciphertextAndTag.toString("hex")}`;
  } catch {
    return null;
  }
}

/**
 * Create a short-lived, authenticated client-IP assertion.
 * Format: v1:<unix timestamp seconds>:<12-byte nonce hex>:<ciphertext + tag hex>
 */
export function createClientIpAssertion(
  clientIp: string,
  nowMs = Date.now(),
  nonce = randomBytes(12)
): string | null {
  if (!assertionKey()) {
    if (!reportedInvalidAssertionKey) {
      reportedInvalidAssertionKey = true;
      console.error(
        "MCP_CLIENT_IP_ASSERTION_KEY is missing or invalid; client IP assertions are disabled."
      );
    }
    return null;
  }
  if (isIP(clientIp) === 0) return null;
  return sealMcpAssertion(ASSERTION_VERSION, clientIp, nowMs, nonce);
}

/** HMAC-SHA256 of a message with the assertion key, or null without a valid key. */
export function assertionKeyHmac(message: string): Buffer | null {
  const key = assertionKey();
  return key ? createHmac("sha256", key).update(message).digest() : null;
}

/**
 * The caller's A/B arm as an assertion (tag `a1`), so the app records only arms the MCP
 * server assigned and never trusts a header a caller set.
 */
export function createInstructionsArmAssertion(
  arm: InstructionsArm,
  nowMs = Date.now()
): string | null {
  return sealMcpAssertion("a1", JSON.stringify(arm), nowMs);
}

/**
 * What each arm of the instructions A/B test gets, as an assertion (tag `p1`), so the admin
 * page can show the prompts the MCP server really serves.
 */
export function createInstructionsDefinitionAssertion(
  definition: object,
  nowMs = Date.now()
): string | null {
  return sealMcpAssertion("p1", JSON.stringify(definition), nowMs);
}

/**
 * A batch of instructions A/B exposures as an assertion (tag `e1`), so the app counts only
 * units the MCP server assigned.
 */
export function createInstructionsExposureBatchAssertion(
  batch: object,
  nowMs = Date.now()
): string | null {
  return sealMcpAssertion("e1", JSON.stringify(batch), nowMs);
}

/**
 * Generate headers for Context7 API requests.
 * Handles client IP encryption, authentication, and telemetry headers.
 */
export function generateHeaders(context: ClientContext): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Context7-Source": "mcp-server",
    "X-Context7-Server-Version": SERVER_VERSION,
  };

  if (context.lazyAuth) headers["X-Context7-Lazy-Auth"] = context.lazyAuth;
  if (context.clientIp) {
    const assertion = createClientIpAssertion(context.clientIp);
    if (assertion) headers["mcp-client-ip-assertion"] = assertion;
  }
  if (context.sessionId) {
    headers["mcp-session-id"] = context.sessionId;
  }
  if (context.conversationId) {
    headers["X-Context7-Conversation-Id"] = context.conversationId;
  }
  if (context.apiKey) {
    headers["Authorization"] = `Bearer ${context.apiKey}`;
  }
  if (context.clientInfo?.ide) {
    headers["X-Context7-Client-IDE"] = context.clientInfo.ide.slice(0, MAX_CLIENT_FIELD_LENGTH);
  }
  if (context.clientInfo?.version) {
    headers["X-Context7-Client-Version"] = context.clientInfo.version.slice(
      0,
      MAX_CLIENT_FIELD_LENGTH
    );
  }
  if (context.plugin) {
    headers["X-Context7-Plugin"] = context.plugin;
  }
  if (context.transport) {
    headers["X-Context7-Transport"] = context.transport;
  }
  if (context.experimentalTools?.size) {
    if (context.toolsByDefault) {
      // Sealed (tag `t1`), so the app counts only callers this server put in a rollout.
      const assertion = sealMcpAssertion("t1", [...context.experimentalTools].join(","));
      if (assertion) headers["X-Context7-Default-Tools"] = assertion;
    } else {
      headers["X-Context7-Experimental"] = "1";
    }
  }
  // Tells the app the agent has the code tools, so a query-docs answer can point at them.
  if (context.experimentalTools?.has(CODE_TOOLS)) {
    headers["X-Context7-Code-Tools"] = "1";
  }
  if (context.instructionsArm) {
    const assertion = createInstructionsArmAssertion(context.instructionsArm);
    if (assertion) headers[INSTRUCTIONS_ARM_HEADER] = assertion;
  }

  return headers;
}
