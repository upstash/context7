import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { loginOpenCode } from "../commands/opencode-login.js";

const run = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawnSync: run }));
vi.mock("../utils/api.js", () => ({ isHostedDeployment: () => true }));

const url = "https://mcp.context7.com/mcp";
function status(state: string, name = "context7", endpoint = url) {
  const icon = state === "authenticated" ? "✓" : state === "expired" ? "⚠" : "✗";
  return { status: 0, stdout: `●  ${icon} \x1b[32m${name}\x1b[0m ${state}\n│      ${endpoint}\n` };
}

beforeEach(() => {
  vi.stubEnv("OPENCODE_CONFIG_CONTENT", undefined);
  vi.spyOn(console, "log").mockImplementation(() => {});
  run.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("OpenCode login", () => {
  test("opts only the named login process into OAuth and confirms the result", () => {
    run
      .mockReturnValueOnce(status("not authenticated", "docs", url + "/"))
      .mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce(status("authenticated", "docs", url + "/"));
    loginOpenCode("docs");
    expect(run.mock.calls.map(([, args]) => args)).toEqual([
      ["mcp", "auth", "list"],
      ["mcp", "auth", "docs"],
      ["mcp", "auth", "list"],
    ]);
    expect(JSON.parse(run.mock.calls[1][2].env.OPENCODE_CONFIG_CONTENT)).toEqual({
      mcp: { docs: { type: "remote", url: url + "/", headers: { "X-Context7-Auth": "oauth" } } },
    });
    expect(process.env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining("same chat"));
  });
  test("does not trust an anonymous success message", () => {
    run
      .mockReturnValueOnce(status("expired"))
      .mockReturnValueOnce({ status: 0, stdout: "Authentication successful!" })
      .mockReturnValueOnce(status("not authenticated"));
    expect(() => loginOpenCode("context7")).toThrow("did not confirm");
  });
  test("does not prompt an already authenticated user", () => {
    run.mockReturnValueOnce(status("authenticated"));
    loginOpenCode("context7");
    expect(run).toHaveBeenCalledTimes(1);
  });
  test("does not redirect a custom deployment", () => {
    run.mockReturnValueOnce(status("not authenticated", "context7", "https://example.org/mcp"));
    expect(() => loginOpenCode("context7")).toThrow("Could not find");
    expect(run).toHaveBeenCalledTimes(1);
  });
  test("does not override inline config or accept flags as names", () => {
    expect(() => loginOpenCode("--help")).toThrow("server name");
    vi.stubEnv("OPENCODE_CONFIG_CONTENT", "{}");
    expect(() => loginOpenCode("context7")).toThrow("Cannot override");
    expect(run).not.toHaveBeenCalled();
  });
  test.each(["context7 connected\n" + url, status("expired").stdout.repeat(2)])(
    "fails closed on unfamiliar or ambiguous output",
    (stdout) => {
      run.mockReturnValueOnce({ status: 0, stdout });
      expect(() => loginOpenCode("context7")).toThrow("Could not find");
      expect(run).toHaveBeenCalledOnce();
    }
  );
  test("requires confirmation for the exact URL", () => {
    run
      .mockReturnValueOnce(status("expired"))
      .mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce(status("authenticated", "context7", url + "/"));
    expect(() => loginOpenCode("context7")).toThrow("did not confirm");
  });
  test.each(["?experimental=1", "/?research_preview=1", "?experimental=true&research_preview=1"])(
    "keeps the configured URL including %s",
    (suffix) => {
      const endpoint = url + suffix;
      run
        .mockReturnValueOnce(status("not authenticated", "context7", endpoint))
        .mockReturnValueOnce({ status: 0 })
        .mockReturnValueOnce(status("authenticated", "context7", endpoint));
      loginOpenCode("context7");
      expect(JSON.parse(run.mock.calls[1][2].env.OPENCODE_CONFIG_CONTENT).mcp.context7.url).toBe(
        endpoint
      );
    }
  );
  test("never matches the last word of a different server name", () => {
    run.mockReturnValueOnce(status("authenticated", "team context7"));
    expect(() => loginOpenCode("context7")).toThrow("Could not find");
    expect(run).toHaveBeenCalledOnce();
  });
  test.each(["?other=1", "?experimental=1&other=1", "/oauth", "#other"])(
    "never overrides an unsupported endpoint %s",
    (suffix) => {
      run.mockReturnValueOnce(status("not authenticated", "context7", url + suffix));
      expect(() => loginOpenCode("context7")).toThrow("Could not find");
      expect(run).toHaveBeenCalledOnce();
    }
  );
  test("reads the distinct OpenCode 1.19 names and status icons", () => {
    const list = `┌  MCP OAuth Status\n│\n●  ✗ context7 not authenticated\n│      ${url}?experimental=1\n│\n●  ✗ team context7 not authenticated\n│      ${url}\n│\n└  2 OAuth-capable server(s)`;
    run
      .mockReturnValueOnce({ status: 0, stdout: list })
      .mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce({
        status: 0,
        stdout: list.replace("✗ context7 not authenticated", "✓ context7 authenticated"),
      });
    loginOpenCode("context7");
    expect(JSON.parse(run.mock.calls[1][2].env.OPENCODE_CONFIG_CONTENT).mcp.context7.url).toBe(
      url + "?experimental=1"
    );
  });
  test("disambiguates an authenticated name ending in not", () => {
    const other = status("authenticated", "context7 not");
    run.mockReturnValueOnce({ status: 0, stdout: other.stdout + status("authenticated").stdout });
    loginOpenCode("context7");
    expect(run).toHaveBeenCalledOnce();
  });
});
