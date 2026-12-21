import { stripVTControlCharacters } from "node:util";
import type { LibrarySearchResponse, LibrarySearchResult, ContextResponse } from "../types.js";
import { VERSION } from "../constants.js";

export const DEFAULT_CONTEXT7_BASE_URL = "https://context7.com";

let baseUrl = DEFAULT_CONTEXT7_BASE_URL;

// Library metadata and docs are crowdsourced, so a malicious entry could carry
// terminal escape sequences. stripVTControlCharacters removes whole ANSI
// sequences (CSI, OSC); the regex then removes any lone control byte left
// (C0 except \t\n, DEL, C1). Keys are stripped too: JSON.stringify keeps
// U+007F-009F, so a key could reach the terminal in --json output.
const CONTROL_CHARS = /[\x00-\x08\x0B-\x1F\x7F-\x9F]/g;

function stripString(value: string): string {
  return stripVTControlCharacters(value).replace(CONTROL_CHARS, "");
}

export function stripControlChars(value: unknown): unknown {
  if (typeof value === "string") return stripString(value);
  if (Array.isArray(value)) return value.map(stripControlChars);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [stripString(k), stripControlChars(v)])
    );
  }
  return value;
}

// Every response body this module reads goes through these two readers, so
// nothing it returns can skip the strip. Use them for every new endpoint.
async function readText(res: Response): Promise<string> {
  return stripString(await res.text());
}

async function readJson<T>(res: Response): Promise<T> {
  return stripControlChars(await res.json()) as T;
}

/** The fields an error or 202 body may carry; an unreadable body reads as {}. */
interface StatusBody {
  error?: string;
  message?: string;
  redirectUrl?: string;
  retryAfter?: number;
}

export const OAUTH_SETUP_COMMAND = "npx ctx7@latest setup --mcp --oauth";

/** 403 codes for a member whose teamspace refuses them an API key (OAuth only for them). */
export type ApiKeyPolicyRefusal = "api_keys_disabled" | "api_key_admins_only";

export function isApiKeyPolicyRefusal(code: unknown): code is ApiKeyPolicyRefusal {
  return code === "api_keys_disabled" || code === "api_key_admins_only";
}

/** ctx7 commands (and the skills that run them) need an API key, so only the MCP server can help. */
export const CLI_API_KEY_REFUSED_MESSAGE = `Your teamspace allows only OAuth for your account, and ctx7 CLI commands need an API key. Use the Context7 MCP server with OAuth instead: run ${OAUTH_SETUP_COMMAND}`;

async function readStatusBody(res: Response): Promise<StatusBody> {
  const body = await readJson<StatusBody>(res).catch((): StatusBody => ({}));
  return isApiKeyPolicyRefusal(body.error)
    ? { ...body, message: CLI_API_KEY_REFUSED_MESSAGE }
    : body;
}

/** How long setup waits for a stored key check before it uses the key as before. */
const API_KEY_CHECK_TIMEOUT_MS = 10_000;

/**
 * What the server says about a stored API key: "usable", "invalid" (a 401: the server no longer
 * knows it), or the policy refusal of a teamspace that limits API keys. A key saved before its
 * teamspace limited API keys is refused now, and writing it would leave the agent with a key
 * that fails on every call. /api/v2/auth/check is versioned and not quota-tracked; the API
 * answers 401 only when the key is certainly rejected (an outage is a 503). Any other answer,
 * or none within the timeout, is "usable", so setup keeps the key as before.
 */
export async function checkApiKey(
  apiKey: string
): Promise<"usable" | "invalid" | ApiKeyPolicyRefusal> {
  try {
    const response = await fetchWithTimeout(
      `${baseUrl}/api/v2/auth/check`,
      { headers: { ...getAuthHeaders(), Authorization: `Bearer ${apiKey}` } },
      API_KEY_CHECK_TIMEOUT_MS
    );
    if (response.status === 401) return "invalid";
    if (response.status !== 403) return "usable";
    const body = await readStatusBody(response);
    return isApiKeyPolicyRefusal(body.error) ? body.error : "usable";
  } catch {
    return "usable";
  }
}

export function getBaseUrl(): string {
  return baseUrl;
}

export function setBaseUrl(url: string): void {
  baseUrl = url;
}

export function isHostedDeployment(): boolean {
  return baseUrl === DEFAULT_CONTEXT7_BASE_URL;
}

/** The deployment URL from `--base-url`, else from `CONTEXT7_BASE_URL`. */
export function configuredBaseUrl(flag?: string, env = process.env): string | undefined {
  return flag?.trim() || env.CONTEXT7_BASE_URL?.trim() || undefined;
}

function getAuthHeaders(accessToken?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Context7-Source": "cli",
    "X-Context7-Client-IDE": "ctx7-cli",
    "X-Context7-Client-Version": VERSION,
    "X-Context7-Transport": "cli",
  };
  const apiKey = process.env.CONTEXT7_API_KEY;
  if (apiKey) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  } else if (accessToken) {
    headers["Authorization"] = `Bearer ${accessToken}`;
  }
  return headers;
}

/**
 * How long a call may take before the CLI gives up. `/api/v2/code` waits up to
 * 40 s on the server for a first index, so it gets more time than the others.
 */
export const REQUEST_TIMEOUT_MS = 60_000;
export const CODE_REQUEST_TIMEOUT_MS = 70_000;

/** Statuses whose Response cannot carry a body. */
const NO_BODY_STATUS = new Set([101, 103, 204, 205, 304]);

/** fetch with a timeout, so a stalled connection ends with a clear error instead of hanging. */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number = REQUEST_TIMEOUT_MS
): Promise<Response> {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    // Read the body under the same timeout, so a body that stalls after the
    // headers also ends with the message below. Answers are small.
    const body = NO_BODY_STATUS.has(response.status) ? null : await response.arrayBuffer();
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch (err) {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new Error(
        `Context7 did not answer within ${Math.round(timeoutMs / 1000)} seconds. Check your connection and run the command again.`
      );
    }
    throw err;
  }
}

export async function resolveLibrary(
  libraryName: string,
  query?: string,
  accessToken?: string
): Promise<LibrarySearchResponse> {
  const params = new URLSearchParams({ libraryName });
  if (query) {
    params.set("query", query);
  }

  const response = await fetchWithTimeout(`${baseUrl}/api/v2/libs/search?${params}`, {
    headers: getAuthHeaders(accessToken),
  });

  if (!response.ok) {
    const errorData = await readStatusBody(response);
    return {
      results: [],
      error: errorData.error || `HTTP error ${response.status}`,
      message: errorData.message,
    };
  }

  return readJson<LibrarySearchResponse>(response);
}

export interface GetContextOptions {
  type?: "json" | "txt";
  language?: string;
  /** The version the user's project uses, as written there ("15.4.3", "^15.4.3", "14"). */
  version?: string;
}

export const CODE_OPERATIONS = [
  "grep",
  "behavior",
  "definition",
  "references",
  "implementations",
  "outline",
  "read",
  "list",
] as const;
export type CodeOperation = (typeof CODE_OPERATIONS)[number];

/**
 * Ranges of the numeric `ctx7 code` flags. The server rejects a number out of
 * its range with a 400, so the command clamps numbers into these ranges first.
 */
export const CODE_LIMITS = {
  context: { min: 0, max: 10 },
  headLimit: { min: 1, max: 500 },
  behaviorHeadLimit: { min: 1, max: 5 },
  implementationsHeadLimit: { min: 1, max: 50 },
  offset: { min: 0, max: 10_000 },
} as const;

/**
 * Libraries built from a Git repository have source that `ctx7 code` can search.
 * This is a client-side guess from the ID and the branch: the server decides
 * with sourceRepo() in its /api/v2/code route and answers 422 "no_source".
 * Keep the rule the same as hasSourceCode in packages/mcp/src/lib/utils.ts.
 */
export function hasSourceCode(result: Pick<LibrarySearchResult, "id" | "branch">): boolean {
  return !/^\/(websites|llmstxt)\//.test(result.id) && !result.branch?.startsWith("_");
}

/** Seconds to wait from a 202 body or a Retry-After header (seconds or an HTTP date). */
export function retryAfterSeconds(bodyValue: unknown, header: string | null): number {
  if (typeof bodyValue === "number" && Number.isFinite(bodyValue) && bodyValue >= 0)
    return Math.ceil(bodyValue);
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(1, Math.ceil((date - Date.now()) / 1000));
  }
  return 30;
}

/** ripgrep-style search options plus LSP-style operations, as sent to /api/v2/code. */
export interface CodeQueryOptions {
  /** A git tag, or a commit from a result header. A version suffix on the library ID also works. */
  version?: string;
  operation?: CodeOperation;
  fixedStrings?: boolean;
  ignoreCase?: boolean;
  glob?: string[];
  path?: string;
  context?: number;
  outputMode?: "content" | "files_with_matches" | "count";
  headLimit?: number;
  offset?: number;
  json?: boolean;
}

/**
 * The answer of an endpoint that can ask the client to come back later: the text, a 202 while the
 * server prepares something (the source index, an upgrade guide), or an error.
 */
export type RetryableResult =
  | { kind: "result"; body: string }
  | { kind: "pending"; message: string; retryAfter: number }
  | { kind: "error"; error: string; message?: string };

/** GETs an endpoint that answers 202 while it prepares, and reads its answer as RetryableResult. */
async function fetchRetryableText(
  url: string,
  accessToken: string | undefined,
  pendingMessage: string,
  timeoutMs: number = REQUEST_TIMEOUT_MS
): Promise<RetryableResult> {
  const response = await fetchWithTimeout(url, { headers: getAuthHeaders(accessToken) }, timeoutMs);
  if (response.status === 202) {
    const body = await readStatusBody(response);
    return {
      kind: "pending",
      message: body.message ?? pendingMessage,
      retryAfter: retryAfterSeconds(body.retryAfter, response.headers.get("Retry-After")),
    };
  }
  if (!response.ok) {
    const body = await readStatusBody(response);
    return {
      kind: "error",
      error: body.error || `HTTP error ${response.status}`,
      message: body.message,
    };
  }
  return { kind: "result", body: await readText(response) };
}

/** Queries a library's source code through /api/v2/code. */
export async function getLibraryCode(
  libraryId: string,
  pattern: string | undefined,
  options: CodeQueryOptions = {},
  accessToken?: string
): Promise<RetryableResult> {
  const params = new URLSearchParams({ libraryId });
  if (options.version) params.set("version", options.version);
  if (pattern) params.set("pattern", pattern);
  if (options.operation) params.set("operation", options.operation);
  if (options.fixedStrings) params.set("fixed_strings", "true");
  if (options.ignoreCase) params.set("ignore_case", "true");
  for (const glob of options.glob ?? []) params.append("glob", glob);
  if (options.path) params.set("path", options.path);
  if (options.context !== undefined) params.set("context", String(options.context));
  if (options.outputMode) params.set("output_mode", options.outputMode);
  if (options.headLimit) params.set("head_limit", String(options.headLimit));
  if (options.offset) params.set("offset", String(options.offset));
  if (options.json) params.set("format", "json");
  return fetchRetryableText(
    `${baseUrl}/api/v2/code?${params}`,
    accessToken,
    "The library source is being indexed.",
    CODE_REQUEST_TIMEOUT_MS
  );
}

export const DIFF_VIEWS = ["api", "name-status", "stat", "patch"] as const;
export type DiffView = (typeof DIFF_VIEWS)[number];
export const DIFF_SCOPES = ["package", "repo"] as const;
export type DiffScope = (typeof DIFF_SCOPES)[number];
/** The ranges /api/v2/code/diff accepts. */
export const DIFF_LIMITS = {
  headLimit: { min: 1, max: 500 },
  offset: { min: 0, max: 100_000 },
} as const;

/** Options of `ctx7 diff`, as sent to /api/v2/code/diff. */
export interface DiffOptions {
  /** The newer version. Without it, the version the latest docs describe. */
  version?: string;
  view?: DiffView;
  symbol?: string;
  grep?: string;
  path?: string;
  glob?: string[];
  /** "package" (the default): the library's package folder; "repo": the whole repository. */
  scope?: DiffScope;
  onlyBreaking?: boolean;
  headLimit?: number;
  offset?: number;
  json?: boolean;
}

/** Compares a library's source between two versions through /api/v2/code/diff. */
export async function getLibraryDiff(
  libraryId: string,
  base: string,
  options: DiffOptions = {},
  accessToken?: string
): Promise<RetryableResult> {
  const params = new URLSearchParams({ libraryId, base });
  if (options.version) params.set("version", options.version);
  if (options.view) params.set("view", options.view);
  if (options.symbol) params.set("symbol", options.symbol);
  if (options.grep) params.set("grep", options.grep);
  if (options.path) params.set("path", options.path);
  for (const glob of options.glob ?? []) params.append("glob", glob);
  if (options.scope) params.set("scope", options.scope);
  if (options.onlyBreaking) params.set("only_breaking", "true");
  if (options.headLimit) params.set("head_limit", String(options.headLimit));
  if (options.offset) params.set("offset", String(options.offset));
  if (options.json) params.set("format", "json");
  return fetchRetryableText(
    `${baseUrl}/api/v2/code/diff?${params}`,
    accessToken,
    "The library source is being indexed.",
    CODE_REQUEST_TIMEOUT_MS
  );
}

export interface UpgradeGuideOptions {
  /** The version to upgrade to. Without it, the latest major. */
  toVersion?: string;
  /** The page of a long guide, from 1. */
  page?: number;
  json?: boolean;
}

/** Fetches the upgrade guide between two versions of a library through /api/v2/version-upgrade-guide. */
export async function getUpgradeGuide(
  libraryId: string,
  fromVersion: string,
  options: UpgradeGuideOptions = {},
  accessToken?: string
): Promise<RetryableResult> {
  const params = new URLSearchParams({ libraryId, fromVersion });
  if (options.toVersion) params.set("toVersion", options.toVersion);
  // Always sent, so the app pages the guide for this client (as the MCP tool does).
  params.set("page", String(options.page ?? 1));
  if (options.json) params.set("type", "json");
  return fetchRetryableText(
    `${baseUrl}/api/v2/version-upgrade-guide?${params}`,
    accessToken,
    "The upgrade guide is being prepared."
  );
}

export async function getLibraryContext(
  libraryId: string,
  query: string,
  options?: GetContextOptions,
  accessToken?: string
): Promise<ContextResponse | string> {
  const params = new URLSearchParams({ libraryId, query });
  if (options?.type) {
    params.set("type", options.type);
  }
  if (options?.language) {
    params.set("language", options.language);
  }
  if (options?.version) {
    params.set("version", options.version);
  }
  const headers = getAuthHeaders(accessToken);
  const response = await fetchWithTimeout(`${baseUrl}/api/v2/context?${params}`, {
    headers,
  });

  if (!response.ok) {
    const errorData = await readStatusBody(response);

    if (response.status === 301 && errorData.redirectUrl) {
      return {
        codeSnippets: [],
        infoSnippets: [],
        error: errorData.error || "library_redirected",
        message: errorData.message,
        redirectUrl: errorData.redirectUrl,
      };
    }

    return {
      codeSnippets: [],
      infoSnippets: [],
      error: errorData.error || `HTTP error ${response.status}`,
      message: errorData.message,
    };
  }

  if (options?.type === "txt") {
    return readText(response);
  }

  return readJson<ContextResponse>(response);
}

export interface SearchDocumentationOptions {
  type: "json" | "txt";
  libraries?: string[];
  version?: string;
  language?: string;
}

export async function searchDocumentation(
  query: string,
  options: SearchDocumentationOptions,
  accessToken?: string
): Promise<unknown> {
  const params = new URLSearchParams({ query, type: options.type });
  for (const library of options.libraries ?? []) {
    params.append("library", library);
  }
  if (options.version) {
    params.set("version", options.version);
  }
  if (options.language) {
    params.set("language", options.language);
  }

  const response = await fetchWithTimeout(`${baseUrl}/api/v3/search?${params}`, {
    headers: getAuthHeaders(accessToken),
  });

  if (!response.ok) {
    const errorData = await readStatusBody(response);
    throw new Error(errorData.message || errorData.error || `HTTP error ${response.status}`);
  }

  return options.type === "txt" ? readText(response) : readJson<unknown>(response);
}

export interface SubmitLibraryResult {
  libraryName?: string;
  version?: string;
  message?: string;
  error?: string;
  status?: number;
}

/** Sends a documentation source to the Context7 index. Requires an API key or login. */
export async function submitLibrary(
  target: { endpointPath: string; body: Record<string, unknown> },
  accessToken?: string
): Promise<SubmitLibraryResult> {
  const headers = {
    ...getAuthHeaders(accessToken),
    "Content-Type": "application/json",
  };

  if (!headers.Authorization) {
    return {
      error: "unauthorized",
      message: "Authentication required. Set CONTEXT7_API_KEY or run `ctx7 login`.",
      status: 401,
    };
  }

  const response = await fetch(`${baseUrl}${target.endpointPath}`, {
    method: "POST",
    headers,
    body: JSON.stringify(target.body),
  });

  const payload = (await response.json().catch(() => ({}))) as {
    libraryName?: string;
    version?: string;
    message?: string;
    error?: string;
  };

  if (!response.ok) {
    return {
      libraryName: payload.libraryName,
      version: payload.version,
      error: payload.error || `HTTP error ${response.status}`,
      message: payload.message || payload.error || `HTTP error ${response.status}`,
      status: response.status,
    };
  }

  return {
    libraryName: payload.libraryName,
    version: payload.version,
    message: payload.message || "Documentation source submitted",
    status: response.status,
  };
}
