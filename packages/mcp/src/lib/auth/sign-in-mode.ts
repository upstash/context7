import { localSignIn } from "./quota-sign-in.js";
import type { ClientCapabilities } from "@modelcontextprotocol/server";

// Antigravity stalls on either advertised prompt. T3 cancels URL prompts,
// and Codex CLI only handles forms even when it advertises URL mode.
export function chooseSignInMode(
  caps: ClientCapabilities["elicitation"],
  ide: string | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
) {
  // Generic SDKs can implement elicitation without having a human present.
  const policy = localSignIn(ide);
  if (!policy) return;
  if (policy === "link" || (policy === "auto-or-link" && !caps)) return "link";
  if (!caps) return;
  if (!env.T3CODE_THREAD_ID && caps.url && policy !== "form") return "url";
  if (!caps.form && Object.keys(caps).length) return;
  // An approved form on a remote Linux host still needs a link in chat.
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY && !env.BROWSER)
    return "headless-form";
  return "form";
}
