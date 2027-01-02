import { CONTEXT7_API_BASE_URL } from "./constants.js";
import { hasMcpAssertionKey, sealMcpAssertion } from "./encryption.js";

/**
 * Keeps an in-memory copy of one of the app's internal snapshots, the way feature flag SDKs
 * evaluate flags locally (LaunchDarkly, Unleash): requests read only the copy, never the Context7
 * API, so traffic cannot turn into lookups (the CTX7-3866 incident). Each process polls the route
 * every POLL_MS with the version it holds; without a change the app answers 204 after one Redis
 * read. The version goes in SNAPSHOT_VERSION_HEADER because Vercel's CDN removes `If-None-Match`
 * before the app's function sees it; `If-None-Match` stays for apps from before the header.
 *
 * The routes (context7app `app/api/internal/mcp/*`) are for the hosted server only: they are
 * authenticated with an assertion sealed with the key the app shares with it
 * (`MCP_CLIENT_IP_ASSERTION_KEY`), so a process without that key does not poll.
 */

/** Keep in step with the app's `SNAPSHOT_VERSION_HEADER` (`lib/mcp/snapshotResponse.ts`). */
const SNAPSHOT_VERSION_HEADER = "X-Context7-Snapshot-Version";
/** Keep in step with the app's `hasMcpServerAssertion`: the tag of every internal MCP route. */
const ASSERTION_TAG = "s1";
export const POLL_MS = 15_000;
/** Poll interval while no snapshot was ever read, so a process that started during a blip recovers fast. */
const FIRST_READ_RETRY_MS = 2_000;
const SNAPSHOT_REQUEST_TIMEOUT_MS = 5_000;
/** At most this many failures in a row are logged; the next success says it recovered. */
const LOGGED_FAILURES = 3;

/** The header that authenticates a request to the internal route whose assertion plaintext is `subject`. */
function mcpAssertionHeader(subject: string): Record<string, string> {
  const assertion = sealMcpAssertion(ASSERTION_TAG, subject);
  if (!assertion) throw new Error("the MCP assertion could not be sealed");
  return { "X-Context7-Mcp-Assertion": assertion };
}

/**
 * A request to the internal route at `path` (or a full URL), authenticated with the assertion of
 * `subject` and given up after SNAPSHOT_REQUEST_TIMEOUT_MS. The caller judges the status.
 */
export function internalMcpFetch(
  path: string | URL,
  subject: string,
  init: Omit<RequestInit, "headers"> & { headers?: Record<string, string> } = {}
): Promise<Response> {
  const url = typeof path === "string" ? `${CONTEXT7_API_BASE_URL}${path}` : path;
  return fetch(url, {
    ...init,
    headers: { ...mcpAssertionHeader(subject), ...init.headers },
    signal: AbortSignal.timeout(SNAPSHOT_REQUEST_TIMEOUT_MS),
  });
}

/** The error message of `error`, for a log line. */
export const reasonOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * Logs at most LOGGED_FAILURES failures in a row of a background exchange with the app, and the
 * success that ends a run of failures with `recovered(failures)`.
 */
export function createFailureLog(recovered: (failures: number) => string) {
  let inRow = 0;
  return {
    failed(line: string): void {
      if (++inRow <= LOGGED_FAILURES) console.error(line);
    },
    succeeded(): void {
      if (inRow > 0) console.error(recovered(inRow));
      inRow = 0;
    },
    reset(): void {
      inRow = 0;
    },
  };
}

export interface SnapshotPoller<T> {
  /** Whether this process polls (it holds the assertion key). */
  readonly enabled: boolean;
  /** The last snapshot read, kept through failed polls. */
  readonly current: T | undefined;
  /** When the app last answered a poll (200, or 204/304 for no change); 0 before the first answer. */
  readonly lastReadAt: number;
  /** One poll: a 204 or 304 keeps the copy, a 200 replaces it. Never throws. */
  refresh(): Promise<void>;
  /**
   * Starts polling when `canAuthenticate`. The first read is awaited, up to
   * SNAPSHOT_REQUEST_TIMEOUT_MS, so a new process answers from its first request.
   */
  start(canAuthenticate?: boolean): Promise<void>;
  /** Stops polling and forgets the copy. */
  stop(): void;
}

export function createSnapshotPoller<T extends { version: string }>(options: {
  /** For log lines: "experimental tools", "team skills". */
  label: string;
  path: string;
  /** The assertion plaintext the route expects. */
  subject: string;
  parse: (body: unknown) => T;
  /** The snapshot of an app without the route yet (404), so the poll keeps its normal interval. */
  missing?: T;
}): SnapshotPoller<T> {
  let enabled = false;
  let current: T | undefined;
  let lastReadAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  const failures = createFailureLog(
    (count) => `[Context7] ${options.label} snapshot read again after ${count} failures`
  );

  async function refresh(): Promise<void> {
    if (!enabled) return;
    const readGeneration = generation;
    try {
      const response = await internalMcpFetch(options.path, options.subject, {
        headers: current && {
          [SNAPSHOT_VERSION_HEADER]: current.version,
          "If-None-Match": `"${current.version}"`,
        },
      });
      if (readGeneration !== generation) {
        void response.body?.cancel().catch(() => undefined);
        return;
      }
      if (response.status === 404 && options.missing) {
        current = options.missing;
      } else if (response.status !== 204 && response.status !== 304) {
        if (!response.ok) throw new Error(`the Context7 API answered HTTP ${response.status}`);
        const body = await response.json();
        if (readGeneration !== generation) return;
        current = options.parse(body);
      }
      lastReadAt = Date.now();
      failures.succeeded();
    } catch (error) {
      if (readGeneration !== generation) return;
      // Keep serving the last snapshot through an outage of the app.
      failures.failed(
        `[Context7] Could not read the ${options.label} snapshot (${reasonOf(error)}); keeping the ${
          current ? `version ${current.version}` : "empty list"
        }`
      );
    }
  }

  function stop(): void {
    generation += 1;
    if (timer) clearTimeout(timer);
    timer = undefined;
    enabled = false;
    current = undefined;
    lastReadAt = 0;
    failures.reset();
  }

  async function start(canAuthenticate = hasMcpAssertionKey()): Promise<void> {
    stop();
    const pollGeneration = generation;
    enabled = canAuthenticate;
    if (!enabled) return;
    await refresh();
    const schedule = () => {
      if (pollGeneration !== generation) return;
      // Jitter keeps the processes of one deployment from polling in step.
      timer = setTimeout(
        async () => {
          await refresh();
          schedule();
        },
        (current ? POLL_MS : FIRST_READ_RETRY_MS) + Math.floor(Math.random() * 2_000)
      );
      timer.unref?.();
    };
    schedule();
  }

  return {
    get enabled() {
      return enabled;
    },
    get current() {
      return current;
    },
    get lastReadAt() {
      return lastReadAt;
    },
    refresh,
    start,
    stop,
  };
}
