const TIMEOUT_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
]);
const NETWORK_ERROR_CODES = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
]);

/**
 * Says why a request to a Context7 dependency got no usable answer. Undici wraps its errors in a
 * `TypeError: fetch failed`, so the whole cause chain is read. Kept apart from telemetry.ts,
 * which loads OpenTelemetry.
 */
export function classifyUpstreamError(
  error: unknown,
  abortSignal?: AbortSignal,
  fallback: "network_error" | "response_error" = "network_error"
): "cancelled" | "network_error" | "response_error" | "timeout" {
  let timeout = false;
  let cancelled = false;
  let networkError = false;
  const rootCount = abortSignal?.aborted ? 2 : 1;

  for (let rootIndex = 0; rootIndex < rootCount; rootIndex += 1) {
    let value = rootIndex === 0 ? error : abortSignal?.reason;
    for (let depth = 0; value && typeof value === "object" && depth < 8; depth += 1) {
      const current = value as { cause?: unknown; code?: unknown; name?: unknown };
      const name = current.name;
      const code = current.code;
      if (name === "TimeoutError" || (typeof code === "string" && TIMEOUT_ERROR_CODES.has(code))) {
        timeout = true;
      } else if (name === "AbortError" || code === "ABORT_ERR") {
        cancelled = true;
      } else if (
        typeof code === "string" &&
        (code.startsWith("UND_ERR_") || NETWORK_ERROR_CODES.has(code))
      ) {
        networkError = true;
      }
      value = current.cause;
    }
  }

  if (timeout) return "timeout";
  if (cancelled || abortSignal?.aborted) return "cancelled";
  if (networkError) return "network_error";
  return fallback;
}
