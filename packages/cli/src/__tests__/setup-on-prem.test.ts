import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdir, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { Command } from "commander";
import { DEFAULT_CONTEXT7_BASE_URL, setBaseUrl } from "../utils/api.js";

const promptMocks = vi.hoisted(() => ({
  password: vi.fn(),
  select: vi.fn(),
}));

vi.mock("@inquirer/prompts", () => promptMocks);

import { registerSetupCommand } from "../commands/setup.js";

let originalCwd: string;
let tempDir: string;

beforeEach(async () => {
  process.exitCode = undefined;
  originalCwd = process.cwd();
  tempDir = join(tmpdir(), `ctx7-on-prem-setup-${Date.now()}`);
  await mkdir(tempDir, { recursive: true });
  process.chdir(tempDir);
  vi.unstubAllEnvs();
  promptMocks.password.mockReset();
  promptMocks.select.mockReset();
  vi.stubEnv("CTX7_TELEMETRY_DISABLED", "");
  vi.stubEnv("CONTEXT7_API_KEY", "");
  setBaseUrl("https://context7.internal.example");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://context7.internal.example/api/auth/mcp") {
        return {
          ok: true,
          json: async () => ({ enabled: false }),
        } as Response;
      }
      throw new Error(`Unexpected outbound request: ${url}`);
    })
  );
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  process.exitCode = undefined;
  process.chdir(originalCwd);
  setBaseUrl(DEFAULT_CONTEXT7_BASE_URL);
  await rm(tempDir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("on-premise setup network boundary", () => {
  test("only contacts the configured deployment and uses bundled assets", async () => {
    const program = new Command();
    program.exitOverride();
    registerSetupCommand(program);

    await program.parseAsync([
      "node",
      "ctx7",
      "setup",
      "--mcp",
      "--base-url",
      "https://context7.internal.example",
      "--codex",
      "--project",
      "--yes",
    ]);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      "https://context7.internal.example/api/auth/mcp",
      expect.objectContaining({
        headers: { Accept: "application/json" },
        redirect: "manual",
      })
    );

    const config = await readFile(join(tempDir, ".codex", "config.toml"), "utf-8");
    expect(config).toContain('url = "https://context7.internal.example/mcp"');
    expect(config).not.toContain("Authorization");

    const skill = await readFile(
      join(tempDir, ".agents", "skills", "context7-mcp", "SKILL.md"),
      "utf-8"
    );
    expect(skill).toContain("name: context7-mcp");
    expect(skill).toContain("resolve-library-id");
    expect(await readFile(join(tempDir, "AGENTS.md"), "utf-8")).toContain("query-docs");
  });

  test("reads the deployment from CONTEXT7_BASE_URL when --base-url is not passed", async () => {
    vi.stubEnv("CONTEXT7_BASE_URL", "https://context7.internal.example");
    const program = new Command();
    program.exitOverride();
    registerSetupCommand(program);

    await program.parseAsync(["node", "ctx7", "setup", "--codex", "--project", "--yes"]);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      "https://context7.internal.example/api/auth/mcp",
      expect.anything()
    );
    const config = await readFile(join(tempDir, ".codex", "config.toml"), "utf-8");
    expect(config).toContain('url = "https://context7.internal.example/mcp"');
  });

  test("re-running setup replaces the AGENTS.md section without touching user content", async () => {
    const agentsPath = join(tempDir, "AGENTS.md");
    await writeFile(
      agentsPath,
      "# Before\n\n<!-- context7 -->\nstale rule\n<!-- context7 -->\n\n# After\n",
      "utf-8"
    );

    const runSetup = async () => {
      const program = new Command();
      program.exitOverride();
      registerSetupCommand(program);
      await program.parseAsync([
        "node",
        "ctx7",
        "setup",
        "--mcp",
        "--base-url",
        "https://context7.internal.example",
        "--codex",
        "--project",
        "--yes",
      ]);
      return readFile(agentsPath, "utf-8");
    };

    const first = await runSetup();
    expect(first.startsWith("# Before\n\n<!-- context7 -->\n")).toBe(true);
    expect(first.endsWith("<!-- context7 -->\n\n# After\n")).toBe(true);
    expect(first).not.toContain("stale rule");
    expect(first).toContain("query-docs");
    expect(await runSetup()).toBe(first);
  });

  test("re-running setup replaces the AGENTS.md section in a file with CRLF line endings", async () => {
    const agentsPath = join(tempDir, "AGENTS.md");
    await writeFile(
      agentsPath,
      "# Before\r\n\r\n<!-- context7 -->\r\nstale rule\r\n<!-- context7 -->\r\n\r\n# After\r\n",
      "utf-8"
    );

    const program = new Command();
    program.exitOverride();
    registerSetupCommand(program);
    await program.parseAsync([
      "node",
      "ctx7",
      "setup",
      "--mcp",
      "--base-url",
      "https://context7.internal.example",
      "--codex",
      "--project",
      "--yes",
    ]);

    const updated = await readFile(agentsPath, "utf-8");
    expect(updated).not.toContain("stale rule");
    expect(updated).toContain("query-docs");
    expect(updated.startsWith("# Before\r\n\r\n<!-- context7 -->")).toBe(true);
    expect(updated.endsWith("<!-- context7 -->\r\n\r\n# After\r\n")).toBe(true);
    expect(updated.split("<!-- context7 -->")).toHaveLength(3);
  });

  test("installs a complete AGENTS.md section when only a lone marker is present", async () => {
    const agentsPath = join(tempDir, "AGENTS.md");
    await writeFile(agentsPath, "# Before\n\n<!-- context7 -->\n\n# After\n", "utf-8");

    const runSetup = async () => {
      const program = new Command();
      program.exitOverride();
      registerSetupCommand(program);
      await program.parseAsync([
        "node",
        "ctx7",
        "setup",
        "--mcp",
        "--base-url",
        "https://context7.internal.example",
        "--codex",
        "--project",
        "--yes",
      ]);
      return readFile(agentsPath, "utf-8");
    };

    const first = await runSetup();
    expect(first).toContain("query-docs");
    expect(first.startsWith("# Before\n\n<!-- context7 -->\n")).toBe(true);
    expect(first.endsWith("<!-- context7 -->\n\n# After\n")).toBe(true);
    expect(first.split("<!-- context7 -->")).toHaveLength(3);
    expect(await runSetup()).toBe(first);
  });

  test("selects MCP mode automatically for a custom deployment", async () => {
    const program = new Command();
    program.exitOverride();
    registerSetupCommand(program);

    await program.parseAsync([
      "node",
      "ctx7",
      "setup",
      "--base-url",
      "https://context7.internal.example",
      "--codex",
      "--project",
    ]);

    expect(promptMocks.select).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await readFile(join(tempDir, ".codex", "config.toml"), "utf-8")).toContain(
      'url = "https://context7.internal.example/mcp"'
    );
  });

  test("reports an invalid deployment URL without throwing", async () => {
    const program = new Command();
    program.exitOverride();
    registerSetupCommand(program);

    await expect(
      program.parseAsync([
        "node",
        "ctx7",
        "setup",
        "--base-url",
        "https://context7.internal.example/mcp",
        "--codex",
        "--project",
      ])
    ).resolves.toBe(program);

    expect(process.exitCode).toBe(1);
    expect(promptMocks.select).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Pass the Context7 deployment root")
    );
  });

  test("prompts securely for an on-premise key when MCP auth is enabled", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ enabled: true }),
    } as Response);
    promptMocks.password.mockResolvedValue("  ctx7op-preview_secret  ");

    const program = new Command();
    program.exitOverride();
    registerSetupCommand(program);

    await program.parseAsync([
      "node",
      "ctx7",
      "setup",
      "--mcp",
      "--base-url",
      "https://context7.internal.example",
      "--codex",
      "--project",
    ]);

    expect(promptMocks.password).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Personal API key (create one at https://context7.internal.example/account)",
        mask: true,
        validate: expect.any(Function),
      })
    );

    const config = await readFile(join(tempDir, ".codex", "config.toml"), "utf-8");
    expect(config).toContain('url = "https://context7.internal.example/mcp"');
    expect(config).toContain('Authorization = "Bearer ctx7op-preview_secret"');
  });

  test("configures newly registered HTTP clients against the on-premise URL", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ enabled: true }),
    } as Response);

    const program = new Command();
    program.exitOverride();
    registerSetupCommand(program);

    await program.parseAsync([
      "node",
      "ctx7",
      "setup",
      "--mcp",
      "--base-url",
      "https://context7.internal.example",
      "--vscode",
      "--project",
      "--yes",
      "--api-key",
      "ctx7op-preview_secret",
    ]);

    const config = JSON.parse(await readFile(join(tempDir, ".vscode", "mcp.json"), "utf-8")) as {
      servers: Record<string, unknown>;
    };
    expect(config.servers.context7).toEqual({
      type: "http",
      url: "https://context7.internal.example/mcp",
      headers: { Authorization: "Bearer ctx7op-preview_secret" },
    });
    expect(
      await readFile(join(tempDir, ".github", "instructions", "context7.instructions.md"), "utf-8")
    ).toContain('applyTo: "**"');
  });

  test("does not prompt during non-interactive --yes setup", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ enabled: true }),
    } as Response);

    const program = new Command();
    program.exitOverride();
    registerSetupCommand(program);

    await program.parseAsync([
      "node",
      "ctx7",
      "setup",
      "--mcp",
      "--base-url",
      "https://context7.internal.example",
      "--codex",
      "--project",
      "--yes",
    ]);

    expect(promptMocks.password).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    await expect(readFile(join(tempDir, ".codex", "config.toml"), "utf-8")).rejects.toThrow();
  });

  test("returns a failure status when authentication discovery is unreachable", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("connection refused"));

    const program = new Command();
    program.exitOverride();
    registerSetupCommand(program);

    await program.parseAsync([
      "node",
      "ctx7",
      "setup",
      "--mcp",
      "--base-url",
      "https://context7.internal.example",
      "--codex",
      "--project",
      "--yes",
    ]);

    expect(process.exitCode).toBe(1);
    await expect(readFile(join(tempDir, ".codex", "config.toml"), "utf-8")).rejects.toThrow();
  });
});

describe("on-premise OAuth sign-in", () => {
  function authStatus(body: Record<string, unknown>) {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => body } as Response);
  }

  async function runSetup(...extra: string[]) {
    const program = new Command();
    program.exitOverride();
    registerSetupCommand(program);
    await program.parseAsync([
      "node",
      "ctx7",
      "setup",
      "--mcp",
      "--base-url",
      "https://context7.internal.example",
      "--codex",
      "--project",
      ...extra,
    ]);
  }

  const codexConfig = () => readFile(join(tempDir, ".codex", "config.toml"), "utf-8");

  test("writes a keyless config without prompting when the server uses OAuth only", async () => {
    authStatus({ enabled: true, mode: "oauth", oauth: { available: true } });
    await runSetup();
    expect(promptMocks.password).not.toHaveBeenCalled();
    const config = await codexConfig();
    expect(config).toContain('url = "https://context7.internal.example/mcp"');
    expect(config).not.toContain("Authorization");
    expect(process.exitCode).toBeUndefined();
  });

  test("refuses --api-key when the server accepts OAuth only", async () => {
    authStatus({ enabled: true, mode: "oauth", oauth: { available: true } });
    await runSetup("--api-key", "ctx7op-abc_def", "--yes");
    expect(process.exitCode).toBe(1);
  });

  test("prefers OAuth when the server accepts both and no key is given", async () => {
    authStatus({ enabled: true, mode: "both", oauth: { available: true } });
    await runSetup("--yes");
    expect(promptMocks.password).not.toHaveBeenCalled();
    expect(await codexConfig()).not.toContain("Authorization");
  });

  test("accepts only a personal key at the prompt", async () => {
    authStatus({ enabled: true, mode: "personal_keys" });
    promptMocks.password.mockResolvedValue("ctx7op-typed_key");
    await runSetup();
    const { validate } = promptMocks.password.mock.calls[0][0] as {
      validate: (value: string) => true | string;
    };
    expect(validate("ctx7op-abc_def")).toBe(true);
    expect(validate("  ")).toBe("API key is required");
    expect(validate("ctx7sk-hosted")).toContain("personal key");
  });

  test("refuses an explicit key that is not a personal key", async () => {
    authStatus({ enabled: true, mode: "both", oauth: { available: true } });
    await runSetup("--api-key", "ctx7sk-hosted", "--yes");
    expect(process.exitCode).toBe(1);
    const error = vi.mocked(console.error).mock.calls.flat().join(" ");
    expect(error).toContain("not a personal key");
    expect(error).not.toContain("ctx7sk-hosted");
  });

  test("keeps an explicit key when the server accepts both", async () => {
    authStatus({ enabled: true, mode: "both", oauth: { available: true } });
    await runSetup("--api-key", "ctx7op-abc_def", "--yes");
    expect(await codexConfig()).toContain('Authorization = "Bearer ctx7op-abc_def"');
  });

  test("keeps a personal key from the environment when the server accepts both", async () => {
    vi.stubEnv("CONTEXT7_API_KEY", "ctx7op-env_secret");
    authStatus({ enabled: true, mode: "both", oauth: { available: true } });
    await runSetup();
    expect(await codexConfig()).toContain("ctx7op-env_secret");
    expect(console.error).not.toHaveBeenCalled();
  });

  test("ignores another key from the environment when OAuth is offered", async () => {
    vi.stubEnv("CONTEXT7_API_KEY", "ctx7sk-hosted");
    authStatus({ enabled: true, mode: "both", oauth: { available: true } });
    await runSetup();
    expect(await codexConfig()).not.toContain("ctx7sk-hosted");
    const warning = vi.mocked(console.error).mock.calls.flat().join(" ");
    expect(warning).toContain("Ignoring CONTEXT7_API_KEY");
    expect(warning).not.toContain("ctx7sk-hosted");
  });

  test("asks for a key instead of writing another key from the environment", async () => {
    vi.stubEnv("CONTEXT7_API_KEY", "ctx7sk-hosted");
    promptMocks.password.mockResolvedValue("ctx7op-typed_key");
    authStatus({ enabled: true, mode: "personal_keys" });
    await runSetup();
    const config = await codexConfig();
    expect(config).toContain("ctx7op-typed_key");
    expect(config).not.toContain("ctx7sk-hosted");
    const warning = vi.mocked(console.error).mock.calls.flat().join(" ");
    expect(warning).toContain("Ignoring CONTEXT7_API_KEY");
    expect(warning).not.toContain("ctx7sk-hosted");
  });

  test("fails under --yes when the only key in the environment is not a personal key", async () => {
    vi.stubEnv("CONTEXT7_API_KEY", "ctx7sk-hosted");
    authStatus({ enabled: true, mode: "personal_keys" });
    await runSetup("--yes");
    expect(process.exitCode).toBe(1);
    expect(promptMocks.password).not.toHaveBeenCalled();
  });

  test("warns that an OAuth-only server ignores a key from the environment", async () => {
    vi.stubEnv("CONTEXT7_API_KEY", "ctx7op-env_secret");
    authStatus({ enabled: true, mode: "oauth", oauth: { available: true } });
    await runSetup();
    expect(await codexConfig()).not.toContain("ctx7op-env_secret");
    const warning = vi.mocked(console.error).mock.calls.flat().join(" ");
    expect(warning).toContain("accepts only OAuth sign-in");
    expect(warning).not.toContain("ctx7op-env_secret");
  });

  test("refuses --oauth when the server accepts personal keys only", async () => {
    authStatus({ enabled: true, mode: "personal_keys" });
    await runSetup("--oauth", "--yes");
    expect(process.exitCode).toBe(1);
  });

  test("uses OAuth for --oauth against a server that accepts both", async () => {
    authStatus({ enabled: true, mode: "both", oauth: { available: true } });
    await runSetup("--oauth", "--yes");
    expect(await codexConfig()).not.toContain("Authorization");
    expect(process.exitCode).toBeUndefined();
  });

  test("lets an explicit key win over --oauth", async () => {
    authStatus({ enabled: true, mode: "both", oauth: { available: true } });
    await runSetup("--oauth", "--api-key", "ctx7op-abc_def", "--yes");
    expect(await codexConfig()).toContain('Authorization = "Bearer ctx7op-abc_def"');
  });

  test("writes no credential when MCP auth is off, whatever the mode", async () => {
    for (const mode of ["oauth", "both"]) {
      authStatus({ enabled: false, mode, oauth: { available: true } });
      await runSetup("--yes");
      expect(await codexConfig()).not.toContain("Authorization");
      expect(process.exitCode).toBeUndefined();
    }
  });

  test("falls back to a key when the server selected both but has no public URL", async () => {
    authStatus({ enabled: true, mode: "both", oauth: { available: false } });
    await runSetup("--api-key", "ctx7op-abc_def", "--yes");
    expect(await codexConfig()).toContain('Authorization = "Bearer ctx7op-abc_def"');
  });

  test("explains that an OAuth-only server without a public URL cannot be set up yet", async () => {
    authStatus({ enabled: true, mode: "oauth", oauth: { available: false } });
    await runSetup("--yes");
    expect(process.exitCode).toBe(1);
  });

  test("treats a server that reports no mode as personal keys only", async () => {
    authStatus({ enabled: true });
    await runSetup("--yes");
    expect(process.exitCode).toBe(1);
    expect(promptMocks.password).not.toHaveBeenCalled();
  });
});
