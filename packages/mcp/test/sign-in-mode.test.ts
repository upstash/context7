import { test, expect } from "vitest";
import { chooseSignInMode } from "../src/lib/auth/sign-in-mode.js";
const both = { url: {}, form: {} };
test.each([
  ["antigravity-client", both, {}, "link"],
  ["OpenCode", undefined, {}, "link"],
  ["other", undefined, {}, undefined],
  ["other", both, {}, undefined],
  ["Claude Code", both, {}, "url"],
  ["Antigravity Client", both, {}, "link"],
  ["  OPENcode  ", undefined, {}, "link"],
  ["Codex CLI", both, { DISPLAY: ":0" }, "form"],
  ["codex-mcp-client", both, { DISPLAY: ":0" }, "form"],
  ["codex", { url: {} }, {}, undefined],
  ["claude-code", both, { T3CODE_THREAD_ID: "test" }, "headless-form"],
  ["codex", both, { BROWSER: "browser" }, "form"],
  ["claude-code", {}, { WAYLAND_DISPLAY: "wayland-0" }, "form"],
] as const)("%s uses the supported prompt", (ide, caps, env, expected) => {
  expect(chooseSignInMode(caps, ide, env, "linux")).toBe(expected);
});
test("macOS does not require a Linux display", () => {
  expect(chooseSignInMode({}, "codex", {}, "darwin")).toBe("form");
});
