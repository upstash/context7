import * as os from "node:os";

export const OAUTH_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_DEVICE_POLL_INTERVAL_SECONDS = 5;
const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export function deviceCodeParams(clientId: string) {
  // Hostname is shown on the server's verification page so the user can confirm
  // that the device they're authorizing matches the one running the CLI
  // (RFC 8628 §5.4 phishing resistance). Best-effort.
  const params = new URLSearchParams({ client_id: clientId });
  try {
    const hostname = os.hostname();
    if (hostname) params.set("hostname", hostname);
  } catch {
    // ignore
  }

  return params;
}

interface TokenErrorResponse {
  error?: string;
  error_description?: string;
  reason?: string;
}
export interface DevicePoll<T> {
  status: "approved" | "pending" | "slow_down" | "denied" | "expired" | "transient";
  tokens?: T;
  errorMessage?: string;
  reason?: string;
}

export async function pollDevice<T>(
  api: string,
  clientId: string,
  deviceCode: string,
  postForm: (url: string, params: URLSearchParams) => Promise<Response>,
  readToken: (response: Response, url: string) => Promise<T>
): Promise<DevicePoll<T>> {
  let response: Response;
  try {
    response = await postForm(
      `${api}/oauth/device/token`,
      new URLSearchParams({
        grant_type: DEVICE_CODE_GRANT,
        device_code: deviceCode,
        client_id: clientId,
      })
    );
  } catch (error) {
    // Network blip — keep polling.
    return {
      status: "transient",
      errorMessage: error instanceof Error ? error.message : "network error",
    };
  }

  if (response.ok) {
    const tokens = await readToken(response, `${api}/oauth/device/token`);
    return { status: "approved", tokens };
  }

  // Treat any 5xx as transient so a flaky backend doesn't end the user's session.
  if (response.status >= 500) {
    const err = (await response.json().catch(() => ({}))) as TokenErrorResponse;
    return {
      status: "transient",
      errorMessage: err.error_description || err.error || `HTTP ${response.status}`,
    };
  }

  const err = (await response.json().catch(() => ({}))) as TokenErrorResponse;
  if (response.status === 429) return { status: "slow_down" };
  switch (err.error) {
    case "authorization_pending":
      return { status: "pending" };
    case "slow_down":
      return { status: "slow_down" };
    case "access_denied":
      // The server may say why (for example, the teamspace refuses this member an API key).
      return {
        status: "denied",
        errorMessage: err.error_description,
        reason: err.reason,
      };
    case "expired_token":
      return { status: "expired" };
    default:
      throw new Error(err.error_description || err.error || "Device token poll failed");
  }
}
