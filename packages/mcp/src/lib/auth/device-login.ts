import {
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  inputResponse,
  type ClientCapabilities,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { chooseSignInMode } from "./sign-in-mode.js";
import { getConfigDir } from "./storage-paths.js";
import {
  deviceCodeParams,
  pollDevice,
  DEFAULT_DEVICE_POLL_INTERVAL_SECONDS,
  OAUTH_REQUEST_TIMEOUT_MS,
} from "./device-flow.js";
import { LIMIT } from "./quota.js";
import { CONTEXT7_API_BASE_URL, CONTEXT7_BASE_URL, HOSTED_API_URL } from "../constants.js";
import type { ClientContext, ContextResponse } from "../types.js";

const CLIENT_ID = "context7-mcp";
const authorization = z.object({
  user_code: z.string().regex(/^[A-Z]{4}-[A-Z]{4}$/),
  device_code: z.string().min(1),
  expires_in: z.number().positive().max(600),
  interval: z.number().positive().default(DEFAULT_DEVICE_POLL_INTERVAL_SECONDS),
});
const token = z.object({ access_token: z.string().startsWith("ctx7sk-") });
const APPROVE = "Approve";
const FALLBACK = `${LIMIT} Run \`npx ctx7@latest setup --mcp --oauth\`, then sign in through your MCP client. If your client is not listed, configure a free API key from https://context7.com/dashboard.`;

// Keep the CLI's account independent. Never send a saved cloud key to an API override.
function loadKey() {
  try {
    const key = readFileSync(join(getConfigDir(), "mcp-key"), "utf8").trim();
    if (key.startsWith("ctx7sk-")) return key;
  } catch {
    // No readable key yet.
  }
}

function persist(key: string) {
  const dir = getConfigDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `mcp-key.${randomUUID()}`);
  writeFileSync(tmp, key, { flag: "wx", mode: 0o600 });
  try {
    renameSync(tmp, join(dir, "mcp-key"));
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
}

function post(url: string, body: URLSearchParams) {
  return fetch(url, {
    method: "POST",
    body,
    redirect: "error",
    signal: AbortSignal.timeout(OAUTH_REQUEST_TIMEOUT_MS),
  });
}

function failure(text = FALLBACK) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

type LoginRequest = Pick<ServerContext["mcpReq"], "envelope" | "inputResponses">;

type Login = {
  phase: "prompt" | "polling";
  mode: NonNullable<ReturnType<typeof chooseSignInMode>>;
  url: string;
  deviceCode: string;
  expires: number;
  interval: number;
};

// One instance per local process. The secret device code never travels over MCP.
export class DeviceLogin {
  key = loadKey();
  private attempt: "idle" | "starting" | "finished" | Login = "idle";

  // Invalidate only the rejected key in memory. A different process may
  // have saved a new key in the meantime, so never delete the file here.
  rejectKey(rejected: string) {
    if (this.key !== rejected) return;
    const saved = loadKey();
    this.key = saved === rejected ? undefined : saved;
  }

  // Any local client can use the saved key, but only interactive clients can start or resume login.
  async lookup(
    initial: ClientContext,
    req: LoginRequest,
    legacy: McpServer["server"],
    run: (ctx: ClientContext) => Promise<ContextResponse>
  ) {
    const presentation = this.promptMode(initial, req, legacy);
    if (presentation.mode) {
      const reply = await this.resume(req);
      if (reply) return { ctx: initial, reply, outcome: this.replyOutcome() };
    }

    // At most one try per identity: a revoked key, anonymous, then a newly approved key.
    const tried = new Set<string | undefined>();
    for (;;) {
      const apiKey = this.key;
      tried.add(apiKey);
      const ctx: ClientContext = {
        ...initial,
        apiKey,
        lazyAuth: !apiKey && presentation.mode ? "1" : undefined,
      };
      const result = await run(ctx);
      if (tried.size === 3) return { ctx, result };
      if (result.signIn === "invalid-key" && apiKey) this.rejectKey(apiKey);
      else if (result.signIn === "quota" && presentation.mode) {
        if (!this.key) {
          const reply = await this.prompt(ctx, req, legacy, presentation);
          if (reply) return { ctx, reply, outcome: this.replyOutcome() };
        }
      } else return { ctx, result };
      if (tried.has(this.key)) return { ctx, result };
    }
  }

  // An active browser prompt or link asks the caller to continue signing in.
  // Expired, declined and failed attempts still report a tool error.
  private replyOutcome() {
    const attempt = this.attempt;
    return attempt === "starting" || (typeof attempt === "object" && Date.now() < attempt.expires)
      ? ("sign_in_prompt" as const)
      : ("error" as const);
  }

  private promptMode(ctx: ClientContext, req: LoginRequest, legacy?: McpServer["server"]) {
    // Legacy clients advertise capabilities at initialize.
    const envelope = req.envelope as Record<string, ClientCapabilities> | undefined;
    const caps = (
      envelope ? envelope[CLIENT_CAPABILITIES_META_KEY] : legacy?.getClientCapabilities()
    )?.elicitation;
    const mode = chooseSignInMode(caps, ctx.clientInfo?.ide, process.env, process.platform);
    return { caps, mode } as const;
  }

  async prompt(
    ctx: ClientContext,
    req: LoginRequest,
    legacy?: McpServer["server"],
    presentation = this.promptMode(ctx, req, legacy)
  ) {
    const attempt = this.attempt;
    if (attempt === "finished") return failure();
    if (typeof attempt === "object") {
      if (Date.now() >= attempt.expires) return failure();
      if (attempt.phase === "polling") return this.browserInstructions(attempt);
    }
    // The client may fail to show the prompt without ever sending a response.
    if (attempt !== "idle") {
      return failure(
        `${LIMIT} If you see a Context7 sign-in prompt, finish it and retry the lookup. If no prompt appeared, configure a free API key from https://context7.com/dashboard in your MCP client.`
      );
    }
    const { caps, mode } = presentation;
    if (!mode) return failure();
    const urlMode = mode === "url";
    this.attempt = "starting";
    try {
      const params = deviceCodeParams(CLIENT_ID);
      params.set("source", "mcp");
      const response = await post(`${HOSTED_API_URL}/oauth/device/code`, params);
      if (!response.ok) throw new Error("Device login unavailable");
      const { user_code, device_code, expires_in, interval } = authorization.parse(
        await response.json()
      );
      const url = `${CONTEXT7_BASE_URL}/oauth/device?user_code=${user_code}&source=mcp`;
      this.attempt = {
        phase: "prompt",
        mode,
        url,
        deviceCode: device_code,
        expires: Date.now() + expires_in * 1000,
        interval: Math.max(DEFAULT_DEVICE_POLL_INTERVAL_SECONDS, interval) * 1000,
      };
      if (mode === "link") return this.startPolling(this.attempt, true);
      const message = `${LIMIT} Confirm ${user_code} to save a key for local Context7 MCP.`;
      const signin = urlMode
        ? inputRequired.elicitUrl({ message, url })
        : inputRequired.elicit({
            message: `${message} Choose Approve to continue. If the browser doesn't open, visit ${url}`,
            requestedSchema: {
              type: "object",
              properties: {
                choice: {
                  type: "string",
                  title: "Sign in to Context7 for free?",
                  enum: [APPROVE, "Not now"],
                },
              },
              required: ["choice"],
            },
          });
      // Send legacy prompts directly so we can recover when a client rejects
      // elicitation. Modern clients fulfill input requests on their own.
      // Bare elicitation: {} only works through the SDK compatibility path.
      if (
        !req.envelope &&
        legacy &&
        (urlMode || caps?.form) &&
        signin.method === "elicitation/create"
      ) {
        const params =
          signin.params.mode === "url"
            ? { ...signin.params, elicitationId: randomUUID() }
            : signin.params;
        // The SDK gives up after 60 seconds by default. Wait as long as the code is valid,
        // since the user may be away while an agent runs.
        const timeout = this.attempt.expires - Date.now();
        const answer = await legacy.elicitInput(params, { timeout });
        const notify =
          params.mode === "url" && answer.action === "accept"
            ? legacy.createElicitationCompletionNotifier(params.elicitationId)
            : undefined;
        return await this.resume({ inputResponses: { signin: answer } }, notify);
      }
      return inputRequired({ inputRequests: { signin } });
    } catch {
      this.attempt = "finished";
      return failure();
    }
  }

  async resume(req: LoginRequest, notify?: () => Promise<void>) {
    const answer = inputResponse(req.inputResponses, "signin");
    if (answer.kind === "missing") return;
    const login = this.attempt;
    if (typeof login !== "object" || Date.now() >= login.expires) return failure();
    if (login.phase === "polling") return this.browserInstructions(login);
    if (
      answer.kind !== "elicit" ||
      answer.action !== "accept" ||
      (login.mode !== "url" && answer.content?.choice !== APPROVE)
    ) {
      this.attempt = "finished";
      return failure("Context7 monthly limit reached. Sign-in skipped.");
    }

    if (login.mode === "form") {
      void import("open")
        .then(({ default: open }) => open(login.url))
        .catch(() => {
          console.error("Could not open the browser. Use the Context7 link in the prompt.");
        });
    }
    return this.startPolling(login, login.mode === "headless-form", notify);
  }

  private async startPolling(login: Login, showLink: boolean, notify?: () => Promise<void>) {
    // Keep polling after a slow browser login, without exhausting the client's
    // tool timeout. A later lookup can use the key as soon as approval arrives.
    login.phase = "polling";
    // Keep the legacy client in sync even if approval outlasts the tool call.
    const polling = this.poll(login).finally(() => {
      void notify?.().catch(() => {
        /* The client may have disconnected. */
      });
      this.attempt = "finished";
    });
    if (showLink) return this.browserInstructions(login);
    const result = await Promise.race([polling, delay(30_000, "pending", { ref: false })]);
    if (result === "approved") return;
    if (result === "pending") return this.browserInstructions(login);
    return failure(result === "denied" ? "Context7 sign-in was declined." : FALLBACK);
  }

  private browserInstructions(login: Login) {
    return failure(
      login.mode !== "url"
        ? `${LIMIT} [Sign in to Context7](${login.url}). Check the device and code before approving in your browser. This saves a key on the device running Context7 MCP. Then reply “retry” in this chat.`
        : `${LIMIT} Finish signing in to Context7 in the browser, then retry the lookup.`
    );
  }

  private async poll(login: Login) {
    // URL clients return after the user has left the approval page.
    let wait = login.mode === "url" ? 0 : login.interval;
    while (Date.now() + wait < login.expires) {
      if (wait) await delay(wait, undefined, { ref: false });
      wait = login.interval;
      try {
        const result = await pollDevice(
          HOSTED_API_URL,
          CLIENT_ID,
          login.deviceCode,
          post,
          async (response) => token.parse(await response.json())
        );
        if (result.status === "approved" && result.tokens) {
          const { access_token } = result.tokens;
          this.key = access_token;
          try {
            persist(access_token);
          } catch {
            console.error("Could not save Context7 sign-in. Connected for this session only.");
          }
          return "approved";
        }
        if (result.status === "denied") return result.reason ? "failed" : "denied";
        if (result.status === "pending") continue;
        if (result.status !== "slow_down" && result.status !== "transient") return "failed";
        login.interval += 5000;
        wait = login.interval;
      } catch {
        return "failed";
      }
    }
    return "failed";
  }
}

export function localDeviceLogin() {
  if (CONTEXT7_API_BASE_URL === HOSTED_API_URL) return new DeviceLogin();
}
