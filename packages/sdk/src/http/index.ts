import { Context7Error, Context7UrlError } from "@error";
import {
  abortError,
  awaitWithSignal,
  createAbortState,
  isContext7AbortError,
  resolveSignal,
  validateTimeout,
  wait,
  type AbortState,
} from "./abort";
import { createRetryPolicy, isTransientStatus, retryDelay } from "./retry";
import { extractResponseMetadata, parseSuccessResponse, throwResponseError } from "./response";
import type {
  CacheSetting,
  Context7Fetch,
  Context7Request,
  Context7Response,
  Context7ResponseMetadata,
  HttpClientConfig,
  Requester,
  RetryPolicy,
  AuthTokenProvider,
} from "./types";

export * from "./types";

const DEFAULT_TIMEOUT = 30_000;

type FetchResult = {
  response: Response;
  metadata: Context7ResponseMetadata;
  rawBody: string;
};

export class HttpClient implements Requester {
  public readonly baseUrl: string;
  public readonly headers: Record<string, string>;
  public readonly options: {
    signal?: AbortSignal | (() => AbortSignal);
    cache?: CacheSetting;
    timeout: number | false;
    keepAlive: boolean;
  };
  public readonly retry: RetryPolicy;

  private readonly fetch: Context7Fetch;
  private readonly authToken?: string | AuthTokenProvider;
  private readonly onResponse?: (metadata: Context7ResponseMetadata) => void;

  public constructor(config: HttpClientConfig) {
    this.options = {
      cache: config.cache,
      signal: config.signal,
      timeout: config.timeout ?? DEFAULT_TIMEOUT,
      keepAlive: config.keepAlive ?? true,
    };
    validateTimeout(this.options.timeout);

    this.baseUrl = config.baseUrl.replace(/\/$/, "");
    if (!isHttpUrl(this.baseUrl)) throw new Context7UrlError(this.baseUrl);

    this.headers = { "Content-Type": "application/json", ...config.headers };
    this.authToken = config.authToken;
    if (!config.fetch && !globalThis.fetch) {
      throw new TypeError("A fetch implementation is required");
    }
    this.fetch = config.fetch ?? globalThis.fetch.bind(globalThis);
    this.onResponse = config.onResponse;
    this.retry = createRetryPolicy(config.retry);
  }

  public async request<TResult>(request: Context7Request): Promise<Context7Response<TResult>> {
    const method = request.method ?? "POST";
    const abortState = createAbortState(
      [resolveSignal(this.options.signal), request.signal],
      request.timeout ?? this.options.timeout
    );
    try {
      if (abortState.signal?.aborted) {
        throw abortError(abortState.signal.reason, abortState.timedOut());
      }

      const init: RequestInit = {
        cache: normalizeCache(request.cache ?? this.options.cache),
        method,
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
        keepalive: this.options.keepAlive,
        signal: abortState.signal,
      };

      const { response, metadata, rawBody } = await this.fetchWithRetry(
        buildUrl(this.baseUrl, method, request),
        init,
        method,
        abortState
      );
      if (!response.ok) {
        throwResponseError(response, metadata, rawBody, this.isRetryableStatus(response.status));
      }
      return parseSuccessResponse<TResult>(response, metadata, rawBody);
    } catch (error) {
      if (abortState.signal?.aborted && !isContext7AbortError(error)) {
        throw abortError(error, abortState.timedOut());
      }
      throw error;
    } finally {
      abortState.cleanup();
    }
  }

  private async fetchWithRetry(
    url: string,
    init: RequestInit,
    method: "GET" | "POST",
    abortState: AbortState
  ): Promise<FetchResult> {
    for (let attempt = 0; attempt <= this.retry.retries; attempt++) {
      const canRetry = method === "GET" && attempt < this.retry.retries;
      if (abortState.signal?.aborted) {
        throw abortError(abortState.signal.reason, abortState.timedOut());
      }
      const headers =
        typeof this.authToken === "function"
          ? this.headersForToken(await awaitWithSignal(this.authToken(), abortState.signal))
          : this.headersForToken(this.authToken);
      if (abortState.signal?.aborted) {
        throw abortError(abortState.signal.reason, abortState.timedOut());
      }
      let response: Response;
      try {
        response = await this.fetch(url, { ...init, headers });
      } catch (cause) {
        if (abortState.signal?.aborted) {
          throw abortError(cause, abortState.timedOut());
        }
        if (canRetry) {
          await wait(this.retry.backoff(attempt), abortState.signal);
          continue;
        }
        throw networkError(cause);
      }

      const metadata = extractResponseMetadata(response, attempt);
      this.onResponse?.(metadata);
      if (canRetry && this.retry.statuses.has(response.status)) {
        await response.body?.cancel().catch(() => undefined);
      } else {
        // fetch resolves at headers. Reading the stream can still fail on the network.
        try {
          return { response, metadata, rawBody: await response.text() };
        } catch (cause) {
          if (abortState.signal?.aborted) {
            throw abortError(cause, abortState.timedOut());
          }
          if (!response.ok || !canRetry) {
            throw networkError(
              cause,
              metadata,
              response.ok || this.isRetryableStatus(response.status)
            );
          }
        }
      }
      await wait(
        retryDelay(this.retry.backoff(attempt), metadata.rateLimit?.retryAfter),
        abortState.signal
      );
    }

    throw new Error("Unreachable retry state");
  }

  private isRetryableStatus(status: number): boolean {
    return isTransientStatus(status) || this.retry.statuses.has(status);
  }

  private headersForToken(authToken: string | undefined): Record<string, string> {
    if (this.authToken !== undefined && !authToken) {
      throw new Context7Error("The auth token provider returned an empty token", {
        code: "authentication_error",
        retryable: false,
      });
    }

    return authToken ? { ...this.headers, Authorization: `Bearer ${authToken}` } : this.headers;
  }
}

function buildUrl(baseUrl: string, method: "GET" | "POST", request: Context7Request): string {
  const url = [baseUrl, ...(request.path ?? [])].join("/");
  if (method !== "GET" || !request.query) return url;

  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(request.query)) {
    if (value === undefined) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) query.append(key, String(item));
  }
  const queryString = query.toString();
  return queryString ? `${url}?${queryString}` : url;
}

function isHttpUrl(url: string): boolean {
  if (url !== url.trim() || /[\r\n]/.test(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeCache(cache?: CacheSetting): Exclude<CacheSetting, false> | undefined {
  return cache === false ? undefined : cache;
}

function networkError(cause: unknown, metadata?: Context7ResponseMetadata, retryable = true) {
  return new Context7Error(cause instanceof Error ? cause.message : String(cause), {
    code: "network_error",
    status: metadata?.status,
    requestId: metadata?.requestId,
    rateLimit: metadata?.rateLimit,
    retryable,
    cause,
  });
}
