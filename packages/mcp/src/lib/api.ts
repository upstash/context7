import {
  SearchResponse,
  SignInSignal,
  ContextRequest,
  ContextResponse,
  ClientContext,
  CodeRequest,
  DiffRequest,
} from "./types.js";
import type { DocsFeedback, UpgradeGuideRequest } from "./experimental-tools.js";
import {
  DIFF_CODE_TOOL,
  experimentalToolsFromChoice,
  GET_UPGRADE_GUIDE_TOOL,
  type CodeTool,
  type ExperimentalTool,
  type McpTool,
  type ToolCallOutcome,
} from "./tool-names.js";
import { createHash } from "node:crypto";
import { generateHeaders } from "./encryption.js";
import { Agent, ProxyAgent, setGlobalDispatcher } from "undici";
import { CONTEXT7_API_BASE_URL } from "./constants.js";
import { readFileSync } from "fs";
import tls from "tls";
import { classifyUpstreamError } from "./upstream-errors.js";
import { observeUpstreamRequest, recordCodeRequest } from "./telemetry-runtime.js";
import type { CodeRequestObservation, UpstreamOperation } from "./telemetry-contracts.js";
import {
  INVALID_OAUTH_TOKEN_ERROR_CODE,
  isOpaqueOAuthToken,
  rememberInvalidOAuthToken,
} from "./oauth-token-validation.js";
import { isClerkOAuthJwt } from "./jwt.js";

/**
 * Ceiling on a single Context7 API call. Without a signal a stalled backend
 * call rides undici's ~300s default before failing. 60s is generous for these
 * vector queries: p99.9 is ~3.2s, and no request exceeded 30s across a full
 * day of production traffic.
 */
const API_TIMEOUT_MS = 60_000;

const EXPIRED_SIGN_IN_MESSAGE =
  "Your Context7 sign-in expired. Retry the request so your MCP client can refresh the sign-in.";

const REQUEST_FAILED_REASONS: Record<ReturnType<typeof classifyUpstreamError>, string> = {
  timeout: "the Context7 API did not answer in time",
  cancelled: "the Context7 API did not answer in time",
  network_error: "the Context7 API could not be reached",
  response_error: "the Context7 API returned an invalid response",
};

/**
 * The agent's text for a Context7 API call that got no usable answer: what failed, why, and what
 * to do next. The raw exception (such as "TypeError: fetch failed") goes to the server log only:
 * it tells the agent nothing it can act on, and it is not text that the server wrote.
 */
export function requestFailedMessage(
  action: string,
  error: unknown,
  nextStep = "Please try again later."
): string {
  console.error(`${action}:`, error);
  const failure = classifyUpstreamError(
    error,
    undefined,
    error instanceof SyntaxError ? "response_error" : "network_error"
  );
  return `${action} failed: ${REQUEST_FAILED_REASONS[failure]}. ${nextStep}`;
}

/** What an experimental tool shows the agent, and the outcome its telemetry records. */
export type ToolAnswer = { text: string; outcome: ToolCallOutcome };

/** The response body as JSON, or undefined when it is not JSON. */
async function readJson<T>(response: Response): Promise<T | undefined> {
  try {
    return (await response.json()) as T;
  } catch {
    return undefined;
  }
}

/**
 * Parses error response from the Context7 API
 * Extracts the server's error message, falling back to status-based messages if parsing fails
 * @param response The fetch Response object
 * @param context Client context (transport and credential shape pick the message)
 * @returns Error message string
 */
async function parseErrorResponse(response: Response, context: ClientContext): Promise<string> {
  return errorMessage(response.status, context, await readJson<ApiError>(response));
}

type ApiError = { error?: string; message?: string };

function errorMessage(status: number, context: ClientContext, json?: ApiError): string {
  const { apiKey } = context;
  // On the hosted transport the auth gate answers the next request with an HTTP
  // 401 so the client refreshes its sign-in; the tool text should say so rather
  // than talk about API keys. stdio keeps the API's own message: there is no
  // HTTP status to act on and the credential there is a configured key.
  if (
    status === 401 &&
    context.transport === "http" &&
    (isOpaqueOAuthToken(apiKey) || isClerkOAuthJwt(apiKey)) &&
    (json?.error === INVALID_OAUTH_TOKEN_ERROR_CODE || json?.error === undefined)
  ) {
    rememberInvalidOAuthToken(apiKey);
    return EXPIRED_SIGN_IN_MESSAGE;
  }
  if (json?.message) {
    return json.message;
  }

  if (status === 429) {
    return apiKey
      ? "Rate limited or quota exceeded. Upgrade your plan at https://context7.com/plans for higher limits."
      : "Rate limited or quota exceeded. Create a free API key at https://context7.com/dashboard for higher limits.";
  }
  if (status === 404) {
    return "The library you are trying to access does not exist. Please try with a different library ID.";
  }
  if (status === 401) {
    return "Invalid API key. Please check your API key. API keys should start with 'ctx7sk' prefix.";
  }
  return `Request failed with status ${status}. Please try again later.`;
}

const PROXY_URL: string | null =
  process.env.HTTPS_PROXY ??
  process.env.https_proxy ??
  process.env.HTTP_PROXY ??
  process.env.http_proxy ??
  null;

const CUSTOM_CA_CERTS: string | undefined = process.env.NODE_EXTRA_CA_CERTS;

export function getDefaultCACertificates(): string[] {
  if (typeof tls.getCACertificates === "function") {
    return tls.getCACertificates("default");
  }

  return [...tls.rootCertificates];
}

export function loadCustomCACerts(customCACertsPath = CUSTOM_CA_CERTS): string[] | undefined {
  if (!customCACertsPath) return undefined;
  try {
    const customCa = readFileSync(customCACertsPath, "utf-8");
    return [...getDefaultCACertificates(), customCa];
  } catch (error) {
    console.error(
      `[Context7] Failed to load custom CA certificates from ${customCACertsPath}:`,
      error
    );
    return undefined;
  }
}

if (PROXY_URL && !PROXY_URL.startsWith("$") && /^(http|https):\/\//i.test(PROXY_URL)) {
  try {
    const ca = loadCustomCACerts();
    setGlobalDispatcher(
      new ProxyAgent({
        uri: PROXY_URL,
        ...(ca ? { requestTls: { ca }, proxyTls: { ca } } : {}),
      })
    );
  } catch (error) {
    console.error(
      `[Context7] Failed to configure proxy agent for provided proxy URL: ${PROXY_URL}:`,
      error
    );
  }
} else if (CUSTOM_CA_CERTS) {
  const ca = loadCustomCACerts();
  if (ca) {
    try {
      setGlobalDispatcher(new Agent({ connect: { ca } }));
    } catch (error) {
      console.error(`[Context7] Failed to configure custom CA certificates:`, error);
    }
  }
}

function readNudge(response: Response): "nudge" | undefined {
  if (response.headers.get("X-Context7-Auth-Prompt") === "1") return "nudge";
}

function readPromptSignal(
  response: Response,
  context: ClientContext,
  json?: ApiError
): SignInSignal | undefined {
  if (response.status === 401 && json?.error === "invalid_api_key") return "invalid-key";
  if (
    response.status === 429 &&
    (context.lazyAuth === "offered" || context.lazyAuth === "1") &&
    response.headers.get("X-Context7-Lazy-Auth") === "1" &&
    response.headers.get("Context7-Quota-Tier") === "anonymous" &&
    json?.error === "Quota Exceeded"
  )
    return "quota";
  return readNudge(response);
}

async function lookupError(response: Response, context: ClientContext) {
  const body = await readJson<ApiError>(response);
  const message = errorMessage(response.status, context, body);
  console.error(message);
  return { message, signIn: readPromptSignal(response, context, body) };
}

/**
 * Searches for libraries matching the given query
 * @param query The user's question or task (used for LLM relevance ranking)
 * @param libraryName The library name to search for in the database
 * @param context Client context including IP, API key, and client info
 * @returns Search results or error
 */
export async function searchLibraries(
  query: string,
  libraryName: string,
  context: ClientContext = {}
): Promise<SearchResponse> {
  try {
    const url = new URL(`${CONTEXT7_API_BASE_URL}/v2/libs/search`);
    url.searchParams.set("query", query);
    url.searchParams.set("libraryName", libraryName);

    const headers = generateHeaders(context);
    const abortSignal = AbortSignal.timeout(API_TIMEOUT_MS);

    return await observeUpstreamRequest(
      "search_libraries",
      () => fetch(url, { headers, signal: abortSignal }),
      async (response) => {
        if (!response.ok) {
          const { message, signIn } = await lookupError(response, context);
          return { results: [], error: message, signIn };
        }
        const searchData = (await response.json()) as SearchResponse | null;
        // Without the list there is no answer. An empty one would read as "no such library".
        if (!Array.isArray(searchData?.results))
          throw new SyntaxError("The search response has no results list");
        return { ...searchData, signIn: readPromptSignal(response, context) };
      },
      { abortSignal }
    );
  } catch (error) {
    const errorMessage = requestFailedMessage("Searching libraries", error);
    return { results: [], error: errorMessage };
  }
}

/**
 * Sends feedback on a library's documentation to the Context7 API
 * @param feedback The feedback the agent or user gave
 * @param context Client context including IP, API key, and client info
 * @returns The text to show and whether the API stored the feedback
 */
export async function submitDocsFeedback(
  feedback: DocsFeedback,
  context: ClientContext = {}
): Promise<ToolAnswer> {
  try {
    const url = new URL(`${CONTEXT7_API_BASE_URL}/v2/feedback`);
    const headers = { ...generateHeaders(context), "Content-Type": "application/json" };
    const abortSignal = AbortSignal.timeout(API_TIMEOUT_MS);

    return await observeUpstreamRequest(
      "submit_feedback",
      () =>
        fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(feedback),
          signal: abortSignal,
        }),
      async (response) => {
        if (!response.ok) {
          const errorMessage = await parseErrorResponse(response, context);
          console.error(errorMessage);
          return { text: errorMessage, outcome: "error" };
        }
        return {
          text: "Feedback recorded. No need to mention it to the user.",
          outcome: "success",
        };
      },
      { abortSignal }
    );
  } catch (error) {
    const errorMessage = requestFailedMessage("Sending feedback", error);
    return { text: errorMessage, outcome: "error" };
  }
}

/**
 * Seconds a code tool request lets the API wait for an index before it answers "being indexed".
 * About 80% of first indexes finish within 25 s, so most first calls get their answer; the rest
 * do not hold the agent the API's full 40 s, and it goes on with query-docs instead.
 */
export const CODE_INDEX_WAIT_SECONDS = 25;
/**
 * Seconds the API may hold a task poll until the index is ready. The replay after the hold can
 * take the code store's 25 s limit, so 30 s keeps the poll under 60 s: API_TIMEOUT_MS, and the
 * MCP SDK's default request timeout. An API that does not know the field answers at once.
 */
export const CODE_TASK_HOLD_SECONDS = 30;

/** The server's bound on calling again, in its 202 message: "for up to N minutes". */
const RETRY_BOUND = /\bfor up to (\d+) minutes?\b/i;

/** A sentence of the server's 202 message that tells the agent to wait and call again. */
const WAIT_ADVICE = /\b(call again|keep calling|meanwhile)\b/i;

/**
 * Minutes the server allows for calling again: its 202 body's `retryMinutes`, or for an older
 * server the "for up to N minutes" of its message.
 */
export function retryMinutes(body: {
  message?: string;
  retryMinutes?: unknown;
}): number | undefined {
  if (typeof body.retryMinutes === "number" && body.retryMinutes > 0) return body.retryMinutes;
  const minutes = body.message?.match(RETRY_BOUND)?.[1];
  return minutes ? Number(minutes) : undefined;
}

/** The server's 202 message without its advice to call again. */
export function indexingMessage(message: string | undefined): string {
  return (message ?? "The library source is being indexed.")
    .split(/(?<=\.)\s+/)
    .filter((sentence) => !WAIT_ADVICE.test(sentence))
    .join(" ");
}

/**
 * The answer while a library's source is still being indexed after the call's wait
 * (CODE_INDEX_WAIT_SECONDS). The code tools make the agent wait no longer: an index can take
 * minutes, or stall, and the user's session must go on. So the server's own "keep calling" advice
 * is dropped, and the agent answers from query-docs now. The server's
 * message says how long indexing has run, and `retryAfter` (its Retry-After) when to call again:
 * a large repository takes more than one more call, so the answer keeps the server's bound
 * (`minutes`, see retryMinutes). A call before the wait gives the same answer and may count
 * against the caller's quota, so the answer says so.
 */
export function indexingAnswer(
  message: string | undefined,
  tool: string,
  retryAfter?: number,
  minutes = retryMinutes({ message })
): string {
  const base = indexingMessage(message);
  const after = retryAfter && retryAfter > 0 ? ` after about ${Math.ceil(retryAfter)} seconds` : "";
  const bound = minutes
    ? `, for up to ${minutes} ${minutes === 1 ? "minute" : "minutes"}. After that, answer from query-docs only.`
    : ".";
  return `${base} This is not an error. Do not wait: answer from query-docs now. If the source is still needed at the end of the task, call ${tool} again${after}${after ? "; a call sooner than that gives this same answer" : ""}. A large repository can take several such calls${bound}`;
}

/**
 * The summary line of an empty /v2/code result, such as "0 matching lines in 0 files",
 * "0 entries in src" or "Symbols in a.ts (0 of 0):". The server's lib/code/format.ts
 * writes it on the line after the "Library: ..." header.
 */
const EMPTY_CODE_SUMMARY = /^(?:(?:at least )?0 |(?:Symbols in .+|Exported API) \(0 of )/;

/** True when the result's summary line counts no results. Library source lines are not checked. */
export function isEmptyCodeResult(text: string): boolean {
  const [first = "", second = ""] = text.split("\n", 2);
  return EMPTY_CODE_SUMMARY.test(first.startsWith("Library: ") ? second : first);
}

// Successful responses use the outcome header. Only the listed HTTP error
// statuses can carry the same recovery guidance in their JSON body.
const NAVIGATION_ANSWERS: Record<
  string,
  { outcome: ToolCallOutcome; status?: number; fallback?: string }
> = {
  empty: { outcome: "not_found" },
  ambiguous: { outcome: "invalid" },
  unsupported: { outcome: "unavailable" },
  inconclusive: { outcome: "unavailable" },
  stale_target: {
    outcome: "invalid",
    status: 409,
    fallback: "Resolve the target again for this snapshot.",
  },
  stale_page: {
    outcome: "invalid",
    status: 409,
    fallback: "Restart at offset zero without the previous generation.",
  },
  operation_unavailable: {
    outcome: "unavailable",
    status: 404,
    fallback: "This code operation is unavailable. Use query-docs instead.",
  },
};

function navigationAnswer(code?: string | null) {
  return code && Object.hasOwn(NAVIGATION_ANSWERS, code) ? NAVIGATION_ANSWERS[code] : undefined;
}

// Preserve the MCP outcome while distinguishing index waits from genuine empty searches.
type CodeAnswer = ContextResponse & { indexStatus?: "index_pending" | "index_failed" };

export function codeResult(answer: CodeAnswer): CodeRequestObservation["result"] {
  if (answer.indexStatus) return answer.indexStatus;
  if (answer.indexing) return "indexing";
  return answer.outcome === "not_found" ? "empty" : answer.outcome;
}

/**
 * When a caller can try again after a per-caller rate limit (429 `rate_limited`), from the API's
 * Retry-After header. The message only says "wait and try again", so agents repeated the same
 * call at once, and it gave the same answer.
 */
function rateLimitedWait(response: Response, code?: string): string {
  if (response.status !== 429 || code !== "rate_limited") return "";
  const seconds = Math.ceil(Number(response.headers.get("Retry-After")));
  if (!(seconds > 0)) return "";
  const wait =
    seconds < 90
      ? `${seconds} seconds`
      : seconds < 5400
        ? `${Math.ceil(seconds / 60)} minutes`
        : `${Math.ceil(seconds / 3600)} hours`;
  return ` Do not call a code tool again for about ${wait}: until then every call gives this same answer.`;
}

/**
 * The answer for a failed /v2/code call. The next step comes from the HTTP status and the error
 * code in the JSON body, not from the message text.
 */
async function codeErrorAnswer(
  response: Response,
  context: ClientContext,
  indexFailedHint?: string
): Promise<CodeAnswer> {
  const body = await readJson<ApiError>(response);
  const code = typeof body?.error === "string" ? body.error : undefined;
  const navigation = navigationAnswer(code);
  if (navigation?.status === response.status && navigation.fallback) {
    const data =
      typeof body?.message === "string" && body.message.trim() ? body.message : navigation.fallback;
    return { data, outcome: navigation.outcome };
  }
  // A 404 with another code than a missing library and no message (a task's final answer, such
  // as a symbol that is not indexed) must not read as "the library does not exist".
  const message =
    response.status === 404 && code && code !== "library_not_found" && !body?.message
      ? `Not found (${code}). Check the path or symbol you passed, or answer from query-docs.`
      : errorMessage(response.status, context, body) + rateLimitedWait(response, code);
  // `index_pending` ends the wait for an index that is not coming soon (the API counts it as
  // pending, not as a failure). Any other 5xx, such as a busy code store or a gateway error, can
  // pass, so a task waits on through it.
  if (code === "index_pending") return { data: message, outcome: "not_found", indexStatus: code };
  // A per-caller rate limit (429 `rate_limited`) also passes: a task polls again later.
  const passes = response.status >= 500 || (response.status === 429 && code === "rate_limited");
  const transient = passes ? { transient: true as const } : {};
  // A gateway error has no body from the code API: write the whole message here.
  if (!body?.message && response.status >= 500)
    return {
      data: `Source code search is not available now (HTTP ${response.status}). Do not retry now: answer from query-docs.`,
      outcome: "error",
      ...transient,
    };
  // For a git tag, index_failed means that the tag may not exist; the message lists the docs
  // versions, and the caller's hint says how to call again with one.
  if (code === "index_failed")
    return {
      data: indexFailedHint ? `${message} ${indexFailedHint}` : message,
      outcome: "error",
      indexStatus: code,
      ...(!indexFailedHint && transient),
    };
  if (code === "code_search_unavailable")
    return { data: `${message} Answer from query-docs.`, outcome: "error", ...transient };
  return { data: message, outcome: "error", ...transient };
}

/**
 * Queries a library's source code at the version its docs were built from.
 * A 202 means the source is still being indexed: that is a normal answer, and the agent goes on
 * without it (see indexingAnswer). With `task`, the API also names a task for the request in its
 * 202 (`indexing.taskId`), which fetchCodeTask polls.
 */
export async function fetchLibraryCode(
  request: CodeRequest,
  context: ClientContext,
  tool: CodeTool,
  options: { task?: boolean } = {}
): Promise<ContextResponse> {
  const params = new URLSearchParams({ libraryId: request.libraryId });
  if (request.version) params.set("version", request.version);
  if (request.operation) params.set("operation", request.operation);
  if (request.operation === "list") params.set("large_list_offsets", "true");
  for (const field of ["scope", "target", "include_owner"] as const) {
    if (request[field] !== undefined) params.set(field, String(request[field]));
  }
  if (request.pattern !== undefined) params.set("pattern", request.pattern);
  if (request.fixed_strings) params.set("fixed_strings", "true");
  if (request.ignore_case) params.set("ignore_case", "true");
  for (const glob of [request.glob ?? []].flat()) params.append("glob", glob);
  for (const path of [request.path ?? []].flat()) if (path) params.append("path", path);
  if (request.context !== undefined) params.set("context", String(request.context));
  if (request.before_context !== undefined)
    params.set("before_context", String(request.before_context));
  if (request.after_context !== undefined)
    params.set("after_context", String(request.after_context));
  if (request.word_regexp) params.set("word_regexp", "true");
  if (request.only_matching) params.set("only_matching", "true");
  if (request.invert_match) params.set("invert_match", "true");
  if (request.multiline) params.set("multiline", "true");
  if (request.multiline_dotall) params.set("multiline_dotall", "true");
  if (request.output_mode) params.set("output_mode", request.output_mode);
  if (request.head_limit !== undefined) params.set("head_limit", String(request.head_limit));
  if (request.offset) params.set("offset", String(request.offset));
  params.set("wait", String(CODE_INDEX_WAIT_SECONDS));
  if (options.task) params.set("task", "1");

  // A task's replay does not repeat its request: its message names the docs versions anyway.
  const hasVersion = !!request.version || request.libraryId.split("/").filter(Boolean).length > 2;
  return fetchCodeApi("/v2/code", params, context, "fetch_code", tool, {
    mode: request.operation ?? "legacy",
    indexFailedHint: hasVersion
      ? `Call ${tool} again with one of the docs versions in this message, or without version.`
      : undefined,
  });
}

/**
 * Compares a library's source between two versions (GET /v2/code/diff). Its answers read like
 * those of /v2/code: a 202 while a version is being indexed, and the same error codes. The diff
 * endpoint makes no tasks and reads no `wait`.
 */
export function fetchLibraryDiff(
  request: DiffRequest,
  context: ClientContext
): Promise<ContextResponse> {
  const params = new URLSearchParams({
    libraryId: request.libraryId,
    base: request.base,
  });
  if (request.version) params.set("version", request.version);
  if (request.view) params.set("view", request.view);
  if (request.symbol) params.set("symbol", request.symbol);
  if (request.grep) params.set("grep", request.grep);
  if (request.path) params.set("path", request.path);
  if (request.glob) params.append("glob", request.glob);
  if (request.scope) params.set("scope", request.scope);
  if (request.only_breaking) params.set("only_breaking", "true");
  if (request.head_limit !== undefined) params.set("head_limit", String(request.head_limit));
  if (request.offset) params.set("offset", String(request.offset));
  return fetchCodeApi("/v2/code/diff", params, context, "fetch_code_diff", DIFF_CODE_TOOL, {
    mode: request.view ?? "api",
    indexFailedHint: `Call ${DIFF_CODE_TOOL} again with base and version set to tags of the repository, such as the docs versions in this message.`,
  });
}

/** One GET of the code API (/v2/code or /v2/code/diff), read by codeAnswer. */
async function fetchCodeApi(
  path: string,
  params: URLSearchParams,
  context: ClientContext,
  operation: UpstreamOperation,
  tool: CodeRequestObservation["tool"],
  options: { mode: CodeRequestObservation["operation"]; indexFailedHint?: string }
): Promise<ContextResponse> {
  const startedAt = performance.now();
  let answer: CodeAnswer;
  try {
    const url = new URL(`${CONTEXT7_API_BASE_URL}${path}?${params}`);
    const headers = generateHeaders(context);
    const abortSignal = AbortSignal.timeout(API_TIMEOUT_MS);
    answer = await observeUpstreamRequest(
      operation,
      () => fetch(url, { headers, signal: abortSignal }),
      (response) => codeAnswer(response, context, tool, options.indexFailedHint),
      { abortSignal }
    );
  } catch (error) {
    answer = codeRequestFailed(error);
  }
  recordCodeRequest(startedAt, {
    tool,
    operation: options.mode,
    phase: "call",
    result: codeResult(answer),
  });
  return answer;
}

/** A request to the code API that got no answer: a timeout or a network error. */
function codeRequestFailed(error: unknown): ContextResponse {
  const errorMessage = requestFailedMessage(
    "Querying library source code",
    error,
    "Do not retry now: answer from query-docs."
  );
  return { data: errorMessage, outcome: "error", transient: true };
}

/** The answer for a /v2/code response, or for a task's replay of one. */
async function codeAnswer(
  response: Response,
  context: ClientContext,
  tool: McpTool,
  indexFailedHint?: string
): Promise<CodeAnswer> {
  const signIn = readNudge(response);
  if (response.status === 202) {
    const body = (await response.json().catch(() => ({}))) as {
      message?: string;
      retryAfter?: number;
      retryMinutes?: unknown;
      taskId?: unknown;
    };
    const retryAfter = typeof body.retryAfter === "number" ? body.retryAfter : undefined;
    return {
      data: indexingAnswer(body.message, tool, retryAfter, retryMinutes(body)),
      signIn,
      // Keep the existing MCP outcome. The code request metric separates index waits.
      outcome: "not_found",
      indexing: {
        retryAfter,
        message: indexingMessage(body.message),
        ...(typeof body.taskId === "string" && body.taskId ? { taskId: body.taskId } : {}),
      },
    };
  }
  if (!response.ok) {
    const answer = await codeErrorAnswer(response, context, indexFailedHint);
    if (answer.outcome === "error") console.error(answer.data);
    return { ...answer, signIn };
  }
  const text = await response.text();
  if (!text) return { data: "No source results for this query.", outcome: "not_found", signIn };
  const navigation = navigationAnswer(response.headers.get("X-Context7-Code-Outcome"));
  const outcome = navigation?.outcome ?? (isEmptyCodeResult(text) ? "not_found" : "success");
  return { data: text, outcome, signIn };
}

/** What the API answered for a task (GET or DELETE /v2/code/tasks/{id}). */
export type CodeTaskAnswer = CodeAnswer & {
  retryAfter?: number;
  /** When the task was created, Unix milliseconds (`X-Context7-Task-Created`). */
  createdAt?: number;
  /** The answer was read from the task, not from a new run of its request. */
  stored?: boolean;
  /** The task is unknown (or another caller's), or it was cancelled. */
  ended?: "unknown" | "cancelled";
};

/**
 * Polls (GET) or cancels (DELETE) a code tool task. A poll answers what the task's /v2/code
 * request answers now, for the credential of this request, and the API holds it while the index
 * is pending (CODE_TASK_HOLD_SECONDS). Throws when `signal`, the client's abort, ends it.
 */
export async function fetchCodeTask(
  taskId: string,
  context: ClientContext,
  tool: CodeTool,
  method: "GET" | "DELETE" = "GET",
  signal?: AbortSignal
): Promise<CodeTaskAnswer> {
  try {
    const url = new URL(`${CONTEXT7_API_BASE_URL}/v2/code/tasks/${encodeURIComponent(taskId)}`);
    if (method === "GET") url.searchParams.set("wait", String(CODE_TASK_HOLD_SECONDS));
    const headers = generateHeaders(context);
    // The code tools send no gated operation; the API checks this on every poll.
    headers["X-Context7-Code-Operation"] = "legacy";
    const timeout = AbortSignal.timeout(API_TIMEOUT_MS);
    const abortSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    return await observeUpstreamRequest(
      "fetch_code",
      () => fetch(url, { method, headers, signal: abortSignal }),
      async (response): Promise<CodeTaskAnswer> => {
        const created = Number(response.headers.get("X-Context7-Task-Created"));
        const createdAt = Number.isFinite(created) && created > 0 ? created : undefined;
        const stored = response.headers.get("X-Context7-Task-Stored") === "1";
        if (response.status === 404) {
          // DELETE checks ownership and cancels without replaying the operation.
          // Only a live GET can return the operation's own 404 (the task's final answer, such as
          // a path that is not indexed). The API names a missing task `task_not_found`; a 404
          // without an error code does not come from the API at all, so it reads as unknown too.
          if (method === "GET") {
            const code = (await readJson<ApiError>(response.clone()))?.error;
            if (typeof code === "string" && code !== "task_not_found") {
              const answer = await codeErrorAnswer(response, context);
              return { ...answer, signIn: readNudge(response), createdAt, stored };
            }
          }
          return { data: "", outcome: "not_found", ended: "unknown" };
        }
        if (response.status === 410)
          return { data: "", outcome: "not_found", ended: "cancelled", createdAt };
        if (method === "DELETE") return { data: "", outcome: "success" };
        const delay = Number(response.headers.get("Retry-After"));
        const answer = await codeAnswer(response, context, tool);
        return {
          ...answer,
          createdAt,
          stored,
          ...(response.status === 429 && answer.transient && Number.isFinite(delay) && delay > 0
            ? { retryAfter: Math.ceil(delay) }
            : {}),
        };
      },
      { abortSignal }
    );
  } catch (error) {
    // Nobody reads this answer, and it is not a failure of the API.
    if (signal?.aborted) throw error;
    return codeRequestFailed(error);
  }
}

/**
 * The endpoint's error codes that answer the agent's request, not failures, with their telemetry
 * outcome: a library without a guide or an unknown version (not found), a page past the last
 * (invalid), or a guide that cannot be prepared for now (unavailable). The agent sees the API's
 * message, which says what to do next, without `isError`.
 */
const UPGRADE_GUIDE_ANSWERS = {
  library_not_prepared: "not_found",
  version_not_found: "not_found",
  page_out_of_range: "invalid",
  guide_unavailable: "unavailable",
} as const satisfies Record<string, ToolCallOutcome>;

function isUpgradeGuideAnswer(error: string): error is keyof typeof UPGRADE_GUIDE_ANSWERS {
  return Object.hasOwn(UPGRADE_GUIDE_ANSWERS, error);
}

/**
 * The tool's answer to an error response of the upgrade guide endpoint that answers the request
 * (UPGRADE_GUIDE_ANSWERS), or undefined for any other error. The text is the API's message,
 * which says what to do next and, for a guide unavailable for now, when to ask again.
 */
export function upgradeGuideAnswer(
  json: { error?: string; message?: string } | undefined
): ToolAnswer | undefined {
  const error = json?.error;
  if (!error || !isUpgradeGuideAnswer(error)) return undefined;
  return { text: json.message ?? error, outcome: UPGRADE_GUIDE_ANSWERS[error] };
}

/**
 * Fetches the upgrade guide for a library between two versions
 * @param request The library ID, the versions to upgrade from and to, and what to search for or the page of the guide
 * @param context Client context including IP, API key, and client info
 * @returns The guide, a note to call again while it is prepared, or an error
 */
export async function fetchUpgradeGuide(
  request: UpgradeGuideRequest,
  context: ClientContext = {}
): Promise<ToolAnswer> {
  try {
    const url = new URL(`${CONTEXT7_API_BASE_URL}/v2/version-upgrade-guide`);
    url.searchParams.set("libraryId", request.libraryId);
    url.searchParams.set("fromVersion", request.fromVersion);
    if (request.toVersion) url.searchParams.set("toVersion", request.toVersion);
    // Always sent, so the app can tell a client that pages from one that predates paging
    // (CTX7-3607). The app reads `page` from the deploy that ships paging: deploy it first.
    url.searchParams.set("page", String(request.page ?? 1));
    // An app without guide search ignores `query` and answers with the page.
    if (request.query) url.searchParams.set("query", request.query);

    const headers = generateHeaders(context);
    const abortSignal = AbortSignal.timeout(API_TIMEOUT_MS);

    return await observeUpstreamRequest(
      "fetch_upgrade_guide",
      () => fetch(url, { headers, signal: abortSignal }),
      async (response): Promise<ToolAnswer> => {
        // Checked for any status, before the status-specific fallbacks below; cloned so
        // parseErrorResponse can still read the body of any other error.
        if (!response.ok) {
          const json = await readJson<{ error?: string; message?: string }>(response.clone());
          const answer = upgradeGuideAnswer(json);
          if (answer) return answer;
        }
        switch (response.status) {
          // The source code is being indexed or the guide is being prepared; the agent calls again later.
          case 202: {
            const json = await readJson<{ retryAfter?: number; message?: string }>(response);
            const retryAfter =
              typeof json?.retryAfter === "number" && json.retryAfter > 0 ? json.retryAfter : 60;
            const note = `The upgrade guide is being prepared. Call '${GET_UPGRADE_GUIDE_TOOL}' again with the same arguments after ${retryAfter} seconds.`;
            return {
              text: json?.message ? `${note}\n\n${json.message}` : note,
              outcome: "success",
            };
          }
          case 404: {
            // Any other 404 (for example a deployment without the endpoint) is an upstream error.
            const text =
              "The upgrade guide service is not available (HTTP 404). Please try again later.";
            console.error(text);
            return { text, outcome: "error" };
          }
        }
        if (!response.ok) {
          const errorMessage = await parseErrorResponse(response, context);
          console.error(errorMessage);
          return { text: errorMessage, outcome: "error" };
        }
        const text = await response.text();
        if (!text) {
          return {
            text: "No upgrade guide was returned for these versions.",
            outcome: "not_found",
          };
        }
        return { text, outcome: "success" };
      },
      { abortSignal }
    );
  } catch (error) {
    const errorMessage = requestFailedMessage("Fetching the upgrade guide", error);
    return { text: errorMessage, outcome: "error" };
  }
}

/**
 * Fetches intelligent, reranked context for a natural language query
 * @param request The context request parameters (query, libraryId, language, version)
 * @param context Client context including IP, API key, and client info
 * @returns Context response with data
 */
export async function fetchLibraryContext(
  request: ContextRequest,
  context: ClientContext = {}
): Promise<ContextResponse> {
  try {
    const url = new URL(`${CONTEXT7_API_BASE_URL}/v2/context`);
    url.searchParams.set("query", request.query);
    url.searchParams.set("libraryId", request.libraryId);
    if (request.language) url.searchParams.set("language", request.language);
    if (request.version) url.searchParams.set("version", request.version);

    const headers = generateHeaders(context);
    const abortSignal = AbortSignal.timeout(API_TIMEOUT_MS);

    return await observeUpstreamRequest(
      "fetch_context",
      () => fetch(url, { headers, signal: abortSignal }),
      async (response) => {
        if (!response.ok) {
          const { message, signIn } = await lookupError(response, context);
          return { data: message, outcome: "error", signIn };
        }

        const signIn = readPromptSignal(response, context);
        const text = await response.text();
        if (!text) {
          return {
            signIn,
            data: "Documentation not found or not finalized for this library. This might have happened because you used an invalid Context7-compatible library ID. To get a valid Context7-compatible library ID, use the 'resolve-library-id' with the package name you wish to retrieve documentation for.",
            outcome: "not_found",
          };
        }
        return { data: text, outcome: "success", signIn };
      },
      { abortSignal }
    );
  } catch (error) {
    const errorMessage = requestFailedMessage("Fetching library context", error);
    return { data: errorMessage, outcome: "error" };
  }
}

/** Ceiling on the settings call: it runs before a request is served, so it must stay short. */
const EXPERIMENTAL_TOOLS_TIMEOUT_MS = 2_000;
/**
 * How long a credential's choice is reused. A dashboard change shows within this time; it matches
 * the private cache hint of tools/list. 4.7.1 used 60 s and asked on every request, which
 * overloaded the app's key validation in production (CTX7-3866).
 */
const EXPERIMENTAL_TOOLS_TTL_MS = 5 * 60_000;
/** After a failed lookup the last known choice (or none) is kept this long before asking again. */
const EXPERIMENTAL_TOOLS_FAILURE_TTL_MS = 2 * 60_000;
const EXPERIMENTAL_TOOLS_CACHE_LIMIT = 10_000;
/**
 * Lookups one process runs at a time. Past it a request is served from the cache (or with none)
 * instead of adding to the load on a slow app.
 */
const EXPERIMENTAL_TOOLS_MAX_IN_FLIGHT = 32;

type ExperimentalToolsEntry = { tools: ExperimentalTool[]; expiresAt: number };
type ExperimentalToolsResult = { tools: ExperimentalTool[]; failure?: string };

const experimentalToolsCache = new Map<string, ExperimentalToolsEntry>();
/** One lookup per credential at a time: parallel requests share it. */
const experimentalToolsInFlight = new Map<string, Promise<ExperimentalToolsResult>>();

function rememberExperimentalTools(cacheKey: string, tools: ExperimentalTool[], ttlMs: number) {
  experimentalToolsCache.delete(cacheKey);
  if (experimentalToolsCache.size >= EXPERIMENTAL_TOOLS_CACHE_LIMIT) {
    // Maps keep insertion order: drop the oldest entry.
    const oldest = experimentalToolsCache.keys().next().value;
    if (oldest !== undefined) experimentalToolsCache.delete(oldest);
  }
  experimentalToolsCache.set(cacheKey, { tools, expiresAt: Date.now() + ttlMs });
}

async function lookUpExperimentalTools(
  context: ClientContext,
  cacheKey: string
): Promise<ExperimentalToolsResult> {
  // On failure keep the last known choice, even an expired one, so an outage of the app does
  // not take tools away from a session; only a credential never read lists none.
  const fail = (failure: string): ExperimentalToolsResult => {
    const tools = experimentalToolsCache.get(cacheKey)?.tools ?? [];
    rememberExperimentalTools(cacheKey, tools, EXPERIMENTAL_TOOLS_FAILURE_TTL_MS);
    return { tools, failure };
  };
  try {
    const url = new URL(`${CONTEXT7_API_BASE_URL}/v2/mcp/experimental-tools`);
    // No experimental header here: this call decides whether there are any.
    const headers = generateHeaders({ ...context, experimentalTools: undefined });
    const abortSignal = AbortSignal.timeout(EXPERIMENTAL_TOOLS_TIMEOUT_MS);
    return await observeUpstreamRequest(
      "fetch_experimental_tools",
      () => fetch(url, { headers, signal: abortSignal }),
      async (response) => {
        if (!response.ok) {
          const json = await readJson<{ error?: string }>(response);
          // As parseErrorResponse: an expired sign-in gets the HTTP 401 challenge next request.
          if (
            response.status === 401 &&
            context.transport === "http" &&
            (isOpaqueOAuthToken(context.apiKey) || isClerkOAuthJwt(context.apiKey)) &&
            (json?.error === INVALID_OAUTH_TOKEN_ERROR_CODE || json?.error === undefined)
          ) {
            rememberInvalidOAuthToken(context.apiKey);
          }
          return fail(`the Context7 API answered HTTP ${response.status}`);
        }
        const tools = experimentalToolsFromChoice(await readJson<unknown>(response));
        rememberExperimentalTools(cacheKey, tools, EXPERIMENTAL_TOOLS_TTL_MS);
        return { tools };
      },
      { abortSignal }
    );
  } catch (error) {
    return fail(`the Context7 API could not be reached (${error})`);
  }
}

/**
 * The experimental tools the credential's user turned on in the dashboard
 * (`GET /v2/mcp/experimental-tools`), for the stdio server and an HTTP server without the
 * snapshot (`experimental-tools-snapshot.ts`). Without a credential none: the server then lists
 * only the stable tools. When the lookup fails, the last known choice (or none), and `onFailure`
 * gets the cause once per lookup. Cached per credential (a hash, never the token).
 */
export async function fetchExperimentalTools(
  context: ClientContext,
  onFailure: (cause: string) => void = (cause) =>
    console.error(`Error reading experimental tools: ${cause}`)
): Promise<ExperimentalTool[]> {
  const { apiKey } = context;
  if (!apiKey) return [];

  const cacheKey = createHash("sha256").update(apiKey).digest("hex");
  const cached = experimentalToolsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.tools;

  let lookup = experimentalToolsInFlight.get(cacheKey);
  if (lookup) return (await lookup).tools;
  if (experimentalToolsInFlight.size >= EXPERIMENTAL_TOOLS_MAX_IN_FLIGHT) {
    return cached?.tools ?? [];
  }
  lookup = lookUpExperimentalTools(context, cacheKey).finally(() =>
    experimentalToolsInFlight.delete(cacheKey)
  );
  experimentalToolsInFlight.set(cacheKey, lookup);
  const { tools, failure } = await lookup;
  if (failure) onFailure(failure);
  return tools;
}
