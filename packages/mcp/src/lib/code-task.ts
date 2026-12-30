import {
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  CODE_TASK_HOLD_SECONDS,
  codeResult,
  fetchCodeTask,
  indexingMessage,
  type CodeTaskAnswer,
} from "./api.js";
import { recordCodeRequest, recordToolCallOutcome } from "./telemetry-runtime.js";
import { CODE_TOOL_NAMES, type CodeTool } from "./tool-names.js";
import type { ClientContext, ContextResponse } from "./types.js";
import type { Wording } from "./without-query-docs.js";

// MCP tasks for the code tools (the Tasks extension, SEP-2663). When a code tool call finds the
// source still being indexed and the client declared the extension, the call answers with a task.
// The client polls tasks/get, and the agent gets the real result when the index is done.
//
// The Context7 API keeps the task: the tool call asks /v2/code for one (`task=1`), and tasks/get
// polls /v2/code/tasks/{id} with the credential of the poll, which replays the request for the
// caller that made it. This server keeps no state, so any replica answers any poll. The task ID
// is `<tool>.<API task ID>`. The API checks the operation on every poll.

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const CLIENT_CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const PROTOCOL_VERSION_KEY = "io.modelcontextprotocol/protocolVersion";

/** How long a task waits for the index. After it, the task ends with the "being indexed" answer. */
export const CODE_TASK_WAIT_MS = 30 * 60 * 1000;
/** How long the API keeps a task (CODE_TASK_TTL_SECONDS in the app), sent as `ttlMs`. */
export const CODE_TASK_TTL_MS = 90 * 60 * 1000;
/**
 * The pause before a poll that the API holds until the index is ready: a longer one only delays
 * the result. Claude Code pauses for at least 30 seconds, whatever it is told.
 */
const HELD_POLL_SECONDS = 1;
/** The shortest pause after a poll that the API did not hold. */
const MIN_POLL_SECONDS = 30;
const MAX_POLL_SECONDS = 300;
/** The longest task ID a request may name (Claude Code accepts at most 128 characters). */
export const MAX_TASK_ID_LENGTH = 128;
const MAX_STATUS_MESSAGE_LENGTH = 300;

type CodeTaskStatus = "working" | "completed" | "cancelled";

/** A task as tasks/get returns it. With `resultType: "task"` it is also the tools/call answer. */
export type CodeTaskView = {
  taskId: string;
  status: CodeTaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  pollIntervalMs: number;
  result?: unknown;
};

/** Turns a /v2/code answer into the tool result (code-tools.ts). */
type ToolResult = (response: ContextResponse) => CallToolResult;

/** The task with its status message in the session's wording. */
export const reworded = (task: CodeTaskView, wording: Wording): CodeTaskView =>
  task.statusMessage ? { ...task, statusMessage: wording(task.statusMessage) } : task;

/**
 * True when the request may get a task: a 2026-07-28 request whose `_meta` declares the Tasks
 * extension. A 2025-era request never gets one, whatever its `_meta` holds.
 */
export function clientDeclaresTasks(envelope: unknown): boolean {
  if (!envelope || typeof envelope !== "object") return false;
  const meta = envelope as Record<string, unknown>;
  const version = meta[PROTOCOL_VERSION_KEY];
  if (typeof version !== "string" || version < "2026-07-28") return false;
  const capabilities = meta[CLIENT_CAPABILITIES_KEY];
  if (!capabilities || typeof capabilities !== "object") return false;
  const extensions = (capabilities as Record<string, unknown>).extensions;
  if (!extensions || typeof extensions !== "object") return false;
  const tasks = (extensions as Record<string, unknown>)[TASKS_EXTENSION];
  return !!tasks && typeof tasks === "object";
}

/** An indexing estimate may be revisited after five minutes. */
export function pollSeconds(retryAfter: number | undefined): number {
  return Math.min(Math.max(Math.ceil(retryAfter ?? 0), MIN_POLL_SECONDS), MAX_POLL_SECONDS);
}

/** The task ID for a tool and the API's task. */
export function codeTaskId(tool: CodeTool, apiTaskId: string): string {
  return `${tool}.${apiTaskId}`;
}

type CodeTaskId = { taskId: string; tool: CodeTool; apiTaskId: string };

const CODE_TASK_TOOLS: ReadonlySet<string> = new Set(CODE_TOOL_NAMES);

/** Accept tasks only for the code tools. */
export function parseCodeTaskId(taskId: string): CodeTaskId {
  const dot = taskId.indexOf(".");
  const tool = taskId.slice(0, dot);
  const apiTaskId = taskId.slice(dot + 1);
  if (dot < 1 || !CODE_TASK_TOOLS.has(tool) || !/^[A-Za-z0-9_-]+$/.test(apiTaskId))
    throw unknownTask();
  return { taskId, tool: tool as CodeTool, apiTaskId };
}

function view(
  taskId: string,
  status: CodeTaskStatus,
  createdAt: number,
  nowMs: number,
  fields: { message?: string; retryAfter?: number; held?: boolean; result?: unknown } = {}
): CodeTaskView {
  return {
    taskId,
    status,
    createdAt: new Date(createdAt).toISOString(),
    lastUpdatedAt: new Date(nowMs).toISOString(),
    ttlMs: CODE_TASK_TTL_MS,
    pollIntervalMs: (fields.held ? HELD_POLL_SECONDS : pollSeconds(fields.retryAfter)) * 1000,
    ...(status === "working"
      ? {
          statusMessage: `${(fields.message ?? "The library source is being indexed.").slice(0, MAX_STATUS_MESSAGE_LENGTH)} Context7 gives the result of this call when the index is done. Continue with query-docs meanwhile.`,
        }
      : {}),
    ...(status === "completed" ? { result: fields.result } : {}),
  };
}

/**
 * The task for a tool call whose 202 named an API task (`indexing.taskId`), or null when it named
 * none (an API without tasks): the tool then answers as it does without tasks.
 */
export function createCodeTask(
  tool: CodeTool,
  indexing: NonNullable<ContextResponse["indexing"]>,
  nowMs = Date.now()
): CodeTaskView | null {
  if (!indexing.taskId) return null;
  const taskId = codeTaskId(tool, indexing.taskId);
  if (taskId.length > MAX_TASK_ID_LENGTH) return null;
  return view(taskId, "working", nowMs, nowMs, { ...indexing, held: true });
}

const unknownTask = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown task");

const heldPolls = new Set<AbortController>();

/**
 * Answers every held poll "working" at once, for a process that shuts down: it closes its
 * connections long before a hold ends. The client polls again, and the API keeps the task.
 */
export function endHeldTaskPolls(): void {
  for (const poll of heldPolls) poll.abort();
}

/**
 * The state of a code tool task for tasks/get, from the API's answer for it now. A timeout or a
 * gateway error keeps it working. After the 30-minute wait, an index still being built ends it
 * with the "being indexed" answer the call gives without a task. The tasks/get that first sees a
 * final answer marks its outcome on its own MCP operation (the tools/call was recorded with the
 * "being indexed" outcome).
 */
export async function getCodeTask(
  id: CodeTaskId,
  ctx: ClientContext,
  toResult: ToolResult,
  options: { signal?: AbortSignal; now?: () => number } = {}
): Promise<CodeTaskView> {
  const { taskId } = id;
  const startedAt = performance.now();
  const shutdown = new AbortController();
  heldPolls.add(shutdown);
  let answer: CodeTaskAnswer;
  try {
    const signal = options.signal
      ? AbortSignal.any([options.signal, shutdown.signal])
      : shutdown.signal;
    answer = await fetchCodeTask(id.apiTaskId, ctx, id.tool, "GET", signal);
  } catch (error) {
    if (options.signal?.aborted || !shutdown.signal.aborted) throw error;
    const nowMs = (options.now ?? Date.now)();
    return view(taskId, "working", nowMs, nowMs, { held: true });
  } finally {
    heldPolls.delete(shutdown);
  }
  // An API that does not know `wait` answers a pending index at once: then its estimate applies.
  const held = performance.now() - startedAt >= (CODE_TASK_HOLD_SECONDS - 1) * 1000;
  // Read after the poll: the API can hold it for longer than the task has left.
  const nowMs = (options.now ?? Date.now)();
  const createdAt = answer.createdAt ?? nowMs;

  // The API stores only an answer that ends the task (a failed index's 503 included), so a stored
  // answer is final even when it is a 5xx that a live request would wait through.
  // A daily limit can outlast this task. In that case return the API refusal.
  // A 429 Retry-After is a minimum, unlike a 202 indexing estimate. Capping it at
  // MAX_POLL_SECONDS would tell the client to poll before the throttle expires.
  const throttleMs = answer.retryAfter ? Math.max(answer.retryAfter, MIN_POLL_SECONDS) * 1000 : 0;
  const canRetry = !throttleMs || nowMs + throttleMs < createdAt + CODE_TASK_WAIT_MS;
  const pending = !!answer.indexing || (!!answer.transient && !answer.stored && canRetry);
  const waiting = nowMs - createdAt < CODE_TASK_WAIT_MS;
  const working = pending && waiting;
  const terminalPoll = !working && !answer.ended && !answer.stored;
  recordCodeRequest(startedAt, {
    tool: id.tool,
    operation: "legacy",
    phase: answer.stored ? "stored" : "poll",
    result: answer.ended ?? (pending && !waiting ? "expired" : codeResult(answer)),
    waitSeconds:
      terminalPoll && answer.createdAt !== undefined && nowMs >= createdAt
        ? (nowMs - createdAt) / 1000
        : undefined,
  });
  if (answer.ended === "unknown") throw unknownTask();
  if (answer.ended === "cancelled") return view(taskId, "cancelled", createdAt, nowMs);
  if (working && throttleMs) {
    const advice = " Continue with query-docs meanwhile.";
    const message = answer.data.slice(0, MAX_STATUS_MESSAGE_LENGTH - advice.length);
    return {
      ...view(taskId, "working", createdAt, nowMs),
      statusMessage: message.includes("query-docs") ? message : message + advice,
      pollIntervalMs: throttleMs,
    };
  }
  if (working)
    return view(taskId, "working", createdAt, nowMs, {
      ...answer.indexing,
      held: held && !!answer.indexing,
    });
  const response: ContextResponse = pending
    ? {
        // The task has already waited CODE_TASK_WAIT_MS, so it asks for no more calls.
        data: `${indexingMessage(answer.indexing?.message)} This is not an error, but the index did not finish while this task waited. Do not call ${id.tool} again for this version: answer from query-docs.`,
        outcome: "not_found",
      }
    : answer;
  if (!answer.stored) recordToolCallOutcome(response.outcome);
  return view(taskId, "completed", createdAt, nowMs, { result: toResult(response) });
}

/**
 * tasks/cancel: the API stops answering the task (later polls answer `cancelled`). The index is
 * not stopped, because the next call for the version uses it. The client's abort is not passed on:
 * the request is short, and dropping it would leave the task running.
 */
export async function cancelCodeTask(id: CodeTaskId, ctx: ClientContext): Promise<void> {
  const answer = await fetchCodeTask(id.apiTaskId, ctx, id.tool, "DELETE");
  if (answer.ended === "unknown") throw unknownTask();
}

const taskParams = z.object({ taskId: z.string().min(1).max(MAX_TASK_ID_LENGTH) }).loose();

/**
 * Registers tasks/get, tasks/cancel and tasks/update. They answer only a request that declares
 * the Tasks extension (-32021).
 */
export function registerCodeTaskHandlers(
  server: McpServer,
  getClientContext: (toolCtx: ServerContext) => ClientContext,
  toResult: ToolResult,
  wording: Wording
): void {
  const task = (toolCtx: ServerContext, taskId: string) => {
    if (!clientDeclaresTasks(toolCtx.mcpReq.envelope))
      throw new MissingRequiredClientCapabilityError({
        requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
      });
    return parseCodeTaskId(taskId);
  };
  server.server.setRequestHandler(
    "tasks/get",
    { params: taskParams },
    async ({ taskId }, toolCtx) => {
      const signal = toolCtx.mcpReq.signal;
      const id = task(toolCtx, taskId);
      return reworded(
        await getCodeTask(id, getClientContext(toolCtx), toResult, { signal }),
        wording
      );
    }
  );
  server.server.setRequestHandler(
    "tasks/cancel",
    { params: taskParams },
    async ({ taskId }, toolCtx) => {
      await cancelCodeTask(task(toolCtx, taskId), getClientContext(toolCtx));
      return {};
    }
  );
  // No task asks the client for input, so there is nothing to update.
  server.server.setRequestHandler(
    "tasks/update",
    { params: taskParams },
    async ({ taskId }, toolCtx) => {
      task(toolCtx, taskId);
      return {};
    }
  );
}
