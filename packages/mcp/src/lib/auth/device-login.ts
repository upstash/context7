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
import { homedir, hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { CONTEXT7_API_BASE_URL } from "../constants.js";
import type { ClientContext } from "../types.js";

const API = "https://context7.com/api";
const authorization = z.object({
  user_code: z.string().regex(/^[A-Z]{4}-[A-Z]{4}$/),
  device_code: z.string().min(1),
  expires_in: z.number().positive().max(600),
  interval: z.number().positive().default(5),
});
const token = z.object({
  access_token: z.string().optional(),
  error: z.string().optional(),
  reason: z.string().optional(),
});
const APPROVE = "Approve";
const LIMIT =
  "Sign in free for 1,000 API calls/month. You've reached Context7's anonymous limit. No paid subscription required.";
const FALLBACK = `${LIMIT} Run \`npx ctx7@latest setup --mcp --oauth\`, then sign in through your MCP client. If your client is not listed, configure a free API key from https://context7.com/dashboard.`;

function configDir() {
  const xdg = process.env.XDG_CONFIG_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config"), "context7");
}

// Keep the CLI's account independent. Never send a saved cloud key to an API override.
function loadKey() {
  try {
    const key = readFileSync(join(configDir(), "mcp-key"), "utf8").trim();
    if (key.startsWith("ctx7sk-")) return key;
  } catch {
    // No readable key yet.
  }
}

function persist(key: string) {
  const dir = configDir();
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

function post(endpoint: "code" | "token", fields: Record<string, string>) {
  return fetch(`${API}/oauth/device/${endpoint}`, {
    method: "POST",
    body: new URLSearchParams({ client_id: "context7-mcp", ...fields }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
}

function failure(text = FALLBACK) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

type LoginRequest = Pick<ServerContext["mcpReq"], "envelope" | "inputResponses">;

type Login = {
  phase: "prompt" | "polling";
  mode: "form" | "url" | "link";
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

  async prompt(ctx: ClientContext, req: LoginRequest, legacy?: McpServer["server"]) {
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
    // Legacy clients advertise capabilities at initialize.
    const envelope = req.envelope as Record<string, ClientCapabilities> | undefined;
    const caps = (
      envelope ? envelope[CLIENT_CAPABILITIES_META_KEY] : legacy?.getClientCapabilities()
    )?.elicitation;
    // Antigravity advertises both prompts but stalls on either. OpenCode
    // without elicitation can still show a link in its existing chat.
    const client = ctx.clientInfo?.ide?.toLowerCase();
    const linkMode = client === "antigravity-client" || (client === "opencode" && !caps);
    // Codex advertises URL mode too, but its terminal only handles forms.
    const formMode = caps && (caps.form || Object.keys(caps).length === 0);
    // T3 cancels URL prompts. Its Codex provider may omit the thread ID,
    // so every form must use a value T3 can map to its Approve button.
    const t3 = Boolean(process.env.T3CODE_THREAD_ID);
    const urlMode = !t3 && caps?.url && !ctx.clientInfo?.ide?.toLowerCase().includes("codex");
    if (!linkMode && !urlMode && !formMode) return failure();

    this.attempt = "starting";
    try {
      const response = await post("code", { hostname: hostname() });
      if (!response.ok) throw new Error("Device login unavailable");
      const { user_code, device_code, expires_in, interval } = authorization.parse(
        await response.json()
      );
      const url = `https://context7.com/oauth/device?user_code=${user_code}&source=mcp`;
      this.attempt = {
        phase: "prompt",
        mode: linkMode ? "link" : urlMode ? "url" : "form",
        url,
        deviceCode: device_code,
        expires: Date.now() + expires_in * 1000,
        interval: Math.max(5, interval) * 1000,
      };
      if (linkMode) return this.startPolling(this.attempt, true);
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
        const answer = await legacy.elicitInput(params);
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
      (login.mode === "form" && answer.content?.choice !== APPROVE)
    ) {
      this.attempt = "finished";
      return failure("Context7 monthly limit reached. Sign-in skipped.");
    }

    // T3 Full access can auto-approve the form without showing its link.
    // A remote Linux host has no browser to open on the user's machine.
    const form = login.mode === "form";
    const headless =
      form &&
      process.platform === "linux" &&
      !process.env.DISPLAY &&
      !process.env.WAYLAND_DISPLAY &&
      !process.env.BROWSER;
    if (form && !headless) {
      void import("open")
        .then(({ default: open }) => open(login.url))
        .catch(() => {
          console.error("Could not open the browser. Use the Context7 link in the prompt.");
        });
    }
    return this.startPolling(login, headless, notify);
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
        const response = await post("token", {
          device_code: login.deviceCode,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        });
        const { access_token, error, reason } = token.parse(await response.json());
        if (response.ok && access_token?.startsWith("ctx7sk-")) {
          this.key = access_token;
          try {
            persist(access_token);
          } catch {
            console.error("Could not save Context7 sign-in. Connected for this session only.");
          }
          return "approved";
        }
        if (error === "access_denied" && !reason) return "denied";
        if (error === "slow_down" || response.status === 429) {
          login.interval += 5000;
          wait = login.interval;
        } else if (error !== "authorization_pending" && response.status < 500) {
          return "failed";
        }
      } catch {
        login.interval += 5000;
        wait = login.interval;
      }
    }
    return "failed";
  }
}

export function localDeviceLogin() {
  if (CONTEXT7_API_BASE_URL === API) return new DeviceLogin();
}
