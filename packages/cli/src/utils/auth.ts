import * as fs from "fs";
import * as os from "os";
import pc from "picocolors";
import { confirm } from "@inquirer/prompts";
import { CLI_CLIENT_ID } from "../constants.js";
import {
  getBaseUrl,
  isApiKeyPolicyRefusal,
  isHostedDeployment,
  type ApiKeyPolicyRefusal,
} from "./api.js";
import { acquireFileLock, type ReleaseLock } from "./file-lock.js";
import { isProxyInUse } from "./proxy.js";
import {
  CREDENTIALS_FILE_NAME,
  getConfigDir,
  getCredentialsFilePath,
  getLegacyFilePath,
  migrateLegacyFileSync,
  resolveReadPathSync,
} from "./storage-paths.js";

export interface TokenData {
  access_token: string;
  refresh_token?: string;
  token_type: string;
  expires_in?: number;
  expires_at?: number;
  scope?: string;
}

const CONTEXT7_API_KEY_PREFIX = "ctx7sk-";

/** Returns true when a credential uses Context7's API-key format. */
export function isContext7ApiKey(accessToken: string): boolean {
  return accessToken.startsWith(CONTEXT7_API_KEY_PREFIX);
}

function ensureConfigDir(): void {
  const configDir = getConfigDir();
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  }
}

// Credentials must never be group/world-readable, even if a migrated or
// pre-existing file carried looser permissions.
const CREDENTIALS_MODE = 0o600;

export function saveTokens(tokens: TokenData): void {
  const credentialsFile = getCredentialsFilePath();
  migrateLegacyFileSync(CREDENTIALS_FILE_NAME, credentialsFile, CREDENTIALS_MODE);
  ensureConfigDir();
  const data = {
    ...tokens,
    expires_at:
      tokens.expires_at ?? (tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined),
  };
  fs.writeFileSync(credentialsFile, JSON.stringify(data, null, 2), { mode: CREDENTIALS_MODE });
  // `mode` is ignored when the file already exists; enforce it explicitly.
  fs.chmodSync(credentialsFile, CREDENTIALS_MODE);
}

export function loadTokens(): TokenData | null {
  const credentialsFile = resolveReadPathSync(
    CREDENTIALS_FILE_NAME,
    getCredentialsFilePath(),
    CREDENTIALS_MODE
  );
  if (!fs.existsSync(credentialsFile)) {
    return null;
  }
  try {
    const data = JSON.parse(fs.readFileSync(credentialsFile, "utf-8"));
    return data as TokenData;
  } catch {
    return null;
  }
}

export function clearTokens(): boolean {
  const credentialsFile = getCredentialsFilePath();
  let removed = false;
  if (fs.existsSync(credentialsFile)) {
    fs.unlinkSync(credentialsFile);
    removed = true;
  }
  const legacyCredentialsFile = getLegacyFilePath(CREDENTIALS_FILE_NAME);
  if (fs.existsSync(legacyCredentialsFile)) {
    fs.unlinkSync(legacyCredentialsFile);
    removed = true;
  }
  return removed;
}

export function isTokenExpired(tokens: TokenData): boolean {
  if (!tokens.expires_at) {
    return false;
  }
  return Date.now() > tokens.expires_at - 60000;
}

/**
 * The authorization server definitively rejected the stored refresh token
 * (RFC 6749 §5.2 `invalid_grant` / `invalid_client`). Retrying cannot succeed;
 * only a new login can.
 */
class RefreshTokenRejectedError extends Error {}

const DEFINITIVE_REFRESH_ERRORS = new Set(["invalid_grant", "invalid_client"]);

async function refreshAccessToken(refreshToken: string): Promise<TokenData> {
  const response = await postForm(
    `${getBaseUrl()}/api/oauth/token`,
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: CLI_CLIENT_ID,
      refresh_token: refreshToken,
    })
  );
  if (response.ok) {
    return readOAuthJson<TokenData>(response, `${getBaseUrl()}/api/oauth/token`);
  }

  const body = await response.text().catch(() => "");
  // 429 and 5xx are transient even if a proxy dresses them up as an OAuth error.
  if (response.status < 500 && response.status !== 429) {
    try {
      const err = JSON.parse(body) as TokenErrorResponse;
      if (err.error && DEFINITIVE_REFRESH_ERRORS.has(err.error)) {
        throw new RefreshTokenRejectedError(err.error_description || err.error);
      }
    } catch (error) {
      if (error instanceof RefreshTokenRejectedError) throw error;
      // Not an OAuth error object; treat as transient below.
    }
  }
  throw new Error(`Failed to refresh token (HTTP ${response.status})`);
}

const SESSION_EXPIRED_NOTICE =
  "Your Context7 session has expired. Run ctx7 login to sign in again. Continuing without an account.";

/**
 * True when we may prompt: both stdin and stdout are terminals and no
 * machine-readable output was requested.
 */
function isInteractiveSession(): boolean {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  return !process.argv.includes("--json");
}

/**
 * The stored session was rejected and its credentials cleared. In a terminal,
 * offer to sign in again; otherwise tell the user on stderr so stdout stays
 * parseable. Returns the new access token if the user signed in.
 */
async function recoverExpiredSession(): Promise<string | undefined> {
  if (!isInteractiveSession()) {
    console.error(SESSION_EXPIRED_NOTICE);
    return undefined;
  }

  let signIn: boolean;
  try {
    signIn = await confirm({
      message: "Your Context7 session has expired. Sign in again now?",
      default: true,
    });
  } catch (error) {
    // Ctrl-C aborts the command, as it does at every other ctx7 prompt and at
    // performLogin's "Press Enter" one step later. Only "No" continues.
    if (error instanceof Error && error.name === "ExitPromptError") {
      process.stdout.write("\n");
      process.exit(130);
    }
    signIn = false;
  }

  if (signIn) {
    // Imported lazily: commands/auth.ts depends on this module.
    const { performLogin } = await import("../commands/auth.js");
    const token = await performLogin();
    if (token) {
      console.log("");
      return token;
    }
  }

  console.log(pc.dim("Continuing without an account. Run ctx7 login to sign in later."));
  console.log("");
  return undefined;
}

interface GetValidAccessTokenOptions {
  /**
   * When the stored refresh token is rejected, offer to sign in again (or
   * print a notice when non-interactive). Commands that run their own login
   * flow (login, whoami, setup, generate) turn this off so the user is not
   * asked twice; the dead credentials are still cleared.
   */
  recoverExpiredSession?: boolean;
}

/**
 * Lock file taken around a token refresh so concurrent ctx7 processes do not
 * refresh with the same token. Lives next to the credentials file so it is
 * on the same filesystem and under the same permissions.
 */
export function getRefreshLockPath(): string {
  return `${getCredentialsFilePath()}.lock`;
}

/**
 * Best-effort: resolves to `null` when the lock cannot be taken (read-only
 * home directory, unsupported filesystem), and the caller refreshes unlocked
 * as the CLI always has.
 */
async function acquireRefreshLock(): Promise<ReleaseLock | null> {
  try {
    ensureConfigDir();
    return await acquireFileLock(getRefreshLockPath());
  } catch {
    return null;
  }
}

/** The server definitively rejected the refresh token; credentials cleared. */
const REFRESH_REJECTED = Symbol("refresh-rejected");

/**
 * Refreshes with `refreshToken` and stores the result. Resolves to the new
 * access token, `undefined` after a transient failure (credentials kept so
 * the next command retries), or REFRESH_REJECTED after a definitive rejection
 * (credentials cleared).
 */
async function refreshAndStore(
  refreshToken: string
): Promise<string | undefined | typeof REFRESH_REJECTED> {
  try {
    const newTokens = await refreshAccessToken(refreshToken);
    // RFC 6749 §6: the response MAY omit refresh_token, and the client then
    // keeps the one it already holds. Writing the response verbatim would
    // drop it and log the user out at the next expiry.
    saveTokens({ refresh_token: refreshToken, ...newTokens });
    return newTokens.access_token;
  } catch (error) {
    if (!(error instanceof RefreshTokenRejectedError)) return undefined;
    // Without the lock (see acquireRefreshLock), a concurrent ctx7 process may
    // have refreshed first, rotating the token we sent. Its credentials are
    // valid; clearing them would log the user out.
    const current = loadTokens();
    if (current && current.refresh_token !== refreshToken) {
      return isTokenExpired(current) ? undefined : current.access_token;
    }
    clearTokens();
    return REFRESH_REJECTED;
  }
}

/**
 * Returns a valid access token, refreshing if expired. Returns undefined if no
 * tokens are stored or refresh fails. Pre-0.5 installs may have OAuth tokens
 * with a `refresh_token`; new installs hold long-lived API keys that never
 * expire and skip the refresh path entirely.
 *
 * Agents often run several ctx7 commands at once. If two of them refresh with
 * the same token, the authorization server sees the old refresh token used
 * twice and revokes the whole grant, including the new token, so the user is
 * logged out. Refreshes are therefore serialised across processes with a file
 * lock: the first to take it refreshes and writes the credentials; the others
 * wait, then read what it wrote and do not refresh again.
 *
 * A transient refresh failure (network, 429, 5xx) keeps the credentials so the
 * next command retries. A definitive rejection clears them, so the user is
 * told at most once per expired session.
 */
export async function getValidAccessToken(
  options: GetValidAccessTokenOptions = {}
): Promise<string | undefined> {
  // `ctx7 login` signs in to hosted Context7 only, so its tokens never go to a custom deployment.
  if (!isHostedDeployment()) return undefined;
  const tokens = loadTokens();
  if (!tokens) return undefined;

  if (!isTokenExpired(tokens)) {
    return tokens.access_token;
  }

  if (!tokens.refresh_token) {
    return undefined;
  }

  let result: string | undefined | typeof REFRESH_REJECTED;
  const release = await acquireRefreshLock();
  try {
    // Another process may have refreshed (or been rejected and cleared the
    // credentials) in the meantime, whether or not we got the lock. Re-read
    // before deciding, so we never send a refresh token that is already used.
    const latest = loadTokens();
    if (!latest) return undefined;
    if (!isTokenExpired(latest)) return latest.access_token;
    if (!latest.refresh_token) return undefined;
    result = await refreshAndStore(latest.refresh_token);
  } finally {
    // Released before any sign-in prompt so waiting commands never block on
    // the user's answer.
    release?.();
  }

  if (result !== REFRESH_REJECTED) return result;
  // CONTEXT7_API_KEY takes precedence over stored tokens in every request
  // (getAuthHeaders), so the user is still signed in; don't claim otherwise.
  if (options.recoverExpiredSession === false || process.env.CONTEXT7_API_KEY) {
    return undefined;
  }
  return recoverExpiredSession();
}

interface TokenErrorResponse {
  error?: string;
  error_description?: string;
  /** On a device login `access_denied`: why, when the member did not cancel. */
  reason?: string;
}

export interface DeviceAuthorizationResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  /** Optional per RFC 8628 §3.2; clients MUST default to 5s when absent. */
  interval?: number;
}

const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

async function describeErrorResponse(response: Response, fallback: string): Promise<string> {
  const body = await response.text().catch(() => "");

  try {
    const err = JSON.parse(body) as TokenErrorResponse;
    const message = err.error_description || err.error;
    if (message) return message;
  } catch {
    // An interceptor's HTML, not an OAuth error object.
  }

  const excerpt = body.replace(/\s+/g, " ").trim().slice(0, 200);
  const detail = `HTTP ${response.status} from ${response.url}`;
  return excerpt ? `${fallback} (${detail}): ${excerpt}` : `${fallback} (${detail})`;
}

const TLS_HINT =
  "The TLS certificate could not be verified, which usually means a proxy is inspecting HTTPS traffic. Point NODE_EXTRA_CA_CERTS at your organization's root CA.";
const DNS_HINT = "DNS lookup failed. Check your network or VPN connection.";
const BLOCKED_HINT =
  "The connection was refused or reset, which usually means a firewall or proxy is blocking it.";
const TIMEOUT_HINT = "The connection timed out. A proxy or firewall may be dropping the request.";
const PROXY_HINT =
  "A proxy is set in HTTPS_PROXY or HTTP_PROXY. Check its URL and credentials, or add this host to NO_PROXY if it should connect directly.";
const DEFAULT_HINT =
  "If you are behind a corporate proxy, set HTTPS_PROXY to its URL, and NO_PROXY for hosts that bypass it.";

const CONNECTION_HINTS: Record<string, string> = {
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: TLS_HINT,
  SELF_SIGNED_CERT_IN_CHAIN: TLS_HINT,
  DEPTH_ZERO_SELF_SIGNED_CERT: TLS_HINT,
  CERT_HAS_EXPIRED: TLS_HINT,
  ENOTFOUND: DNS_HINT,
  EAI_AGAIN: DNS_HINT,
  ECONNREFUSED: BLOCKED_HINT,
  ECONNRESET: BLOCKED_HINT,
  EHOSTUNREACH: BLOCKED_HINT,
  ENETUNREACH: BLOCKED_HINT,
  UND_ERR_CONNECT_TIMEOUT: TIMEOUT_HINT,
  ETIMEDOUT: TIMEOUT_HINT,
};

function getErrorCause(error: unknown): { code?: string; message?: string } {
  if (typeof error !== "object" || error === null || !("cause" in error)) return {};
  const cause = (error as { cause: unknown }).cause;
  if (typeof cause !== "object" || cause === null) return {};

  const { code, message } = cause as { code?: unknown; message?: unknown };
  return {
    code: typeof code === "string" ? code : undefined,
    message: typeof message === "string" ? message : undefined,
  };
}

function describeConnectionError(error: unknown, url: string): string {
  const { code, message } = getErrorCause(error);
  const detail = message || (error instanceof Error ? error.message : String(error));
  const hint = (code && CONNECTION_HINTS[code]) || (isProxyInUse() ? PROXY_HINT : DEFAULT_HINT);

  return `Could not reach ${url}: ${detail}${code ? ` (${code})` : ""}\n${hint}`;
}

/** OAuth calls (token refresh, device flow) give up after this long. */
export const OAUTH_REQUEST_TIMEOUT_MS = 30_000;

async function postForm(url: string, params: URLSearchParams): Promise<Response> {
  try {
    return await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
      signal: AbortSignal.timeout(OAUTH_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (isTimeout(error)) throw oauthTimeoutError(url);
    throw new Error(describeConnectionError(error, url));
  }
}

const isTimeout = (error: unknown): boolean =>
  error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");

const oauthTimeoutError = (url: string): Error =>
  new Error(
    `${url} did not answer within ${OAUTH_REQUEST_TIMEOUT_MS / 1000} seconds. Check your connection and run the command again.`
  );

/**
 * Reads an OAuth answer's JSON body. The request's timeout also covers the body, so a body
 * that stalls after the headers ends with the same message as a stalled connection.
 */
async function readOAuthJson<T>(response: Response, url: string): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch (error) {
    if (isTimeout(error)) throw oauthTimeoutError(url);
    throw error;
  }
}

async function oauthRequest<T>(url: string, params: URLSearchParams, fallback: string): Promise<T> {
  const response = await postForm(url, params);
  if (!response.ok) {
    throw new Error(await describeErrorResponse(response, fallback));
  }
  return readOAuthJson<T>(response, url);
}

/** RFC 8628 §3.2 default poll interval when the server omits `interval`. */
export const DEFAULT_DEVICE_POLL_INTERVAL_SECONDS = 5;

export async function startDeviceAuthorization(
  baseUrl: string,
  clientId: string
): Promise<DeviceAuthorizationResponse> {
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

  return oauthRequest<DeviceAuthorizationResponse>(
    `${baseUrl}/api/oauth/device/code`,
    params,
    "Failed to start device authorization"
  );
}

export interface PollDeviceTokenResult {
  status: "approved" | "pending" | "slow_down" | "denied" | "expired" | "transient";
  tokens?: TokenData;
  errorMessage?: string;
  /** A denial because the teamspace refuses this member an API key; OAuth still works. */
  refusal?: ApiKeyPolicyRefusal;
}

export async function pollDeviceToken(
  baseUrl: string,
  clientId: string,
  deviceCode: string
): Promise<PollDeviceTokenResult> {
  let response: Response;
  try {
    response = await postForm(
      `${baseUrl}/api/oauth/device/token`,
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
    const tokens = await readOAuthJson<TokenData>(response, `${baseUrl}/api/oauth/device/token`);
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
        ...(isApiKeyPolicyRefusal(err.reason) ? { refusal: err.reason } : {}),
      };
    case "expired_token":
      return { status: "expired" };
    default:
      throw new Error(err.error_description || err.error || "Device token poll failed");
  }
}
