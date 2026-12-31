import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Command } from "commander";
import { access, mkdir, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

vi.mock("../utils/tracking.js", () => ({ trackEvent: vi.fn() }));
vi.mock("ora", () => ({
  default: () => ({
    start: vi.fn().mockReturnThis(),
    stop: vi.fn().mockReturnThis(),
    succeed: vi.fn().mockReturnThis(),
    warn: vi.fn().mockReturnThis(),
    fail: vi.fn().mockReturnThis(),
    text: "",
  }),
}));

import { registerSetupCommand } from "../commands/setup.js";
import { registerRemoveCommand } from "../commands/remove.js";
import { getAgent, resolveGrokHome, type AuthOptions } from "../setup/agents.js";

let originalCwd: string;
let tempDir: string;
let homeDir: string;
let logOutput: string[];

async function run(...args: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerSetupCommand(program);
  registerRemoveCommand(program);
  await program.parseAsync(["node", "ctx7", ...args]);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

beforeEach(async () => {
  process.exitCode = undefined;
  originalCwd = process.cwd();
  tempDir = join(tmpdir(), `ctx7-grok-setup-${Date.now()}`);
  homeDir = join(tempDir, "home");
  await mkdir(join(tempDir, "project"), { recursive: true });
  process.chdir(join(tempDir, "project"));
  // Keep global writes (for example ~/.agents/skills) inside the temp directory.
  vi.stubEnv("HOME", homeDir);
  vi.stubEnv("USERPROFILE", homeDir);
  vi.stubEnv("GROK_HOME", "");
  // Rule and skill downloads fail, so setup uses the bundled copies.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: false }) as Response)
  );
  logOutput = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logOutput.push(args.join(" "));
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  process.exitCode = undefined;
  process.chdir(originalCwd);
  await rm(tempDir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("grok agent config", () => {
  const agent = getAgent("grok");

  test("HTTP entries use url and a headers table", () => {
    const auth: AuthOptions = { mode: "api-key", apiKey: "sk-test-123" };
    expect(agent.mcp.buildEntry(auth, "http", "https://mcp.context7.com/mcp")).toEqual({
      url: "https://mcp.context7.com/mcp",
      headers: { Authorization: "Bearer sk-test-123" },
    });
    expect(
      agent.mcp.buildEntry({ mode: "oauth" }, "http", "https://mcp.context7.com/mcp/oauth")
    ).toEqual({
      url: "https://mcp.context7.com/mcp/oauth",
    });
  });

  test("resolves the config folder from GROK_HOME, or ~/.grok", () => {
    expect(resolveGrokHome({})).toBe(join(homeDir, ".grok"));
    expect(resolveGrokHome({ GROK_HOME: "" })).toBe(join(homeDir, ".grok"));
    expect(resolveGrokHome({ GROK_HOME: "/opt/grok" })).toBe("/opt/grok");
  });
});

describe("ctx7 setup --grok", () => {
  test("writes global config, rule, and skill under GROK_HOME, and keeps other servers", async () => {
    const grokHome = join(tempDir, "grok-home");
    vi.stubEnv("GROK_HOME", grokHome);
    const configPath = join(grokHome, "config.toml");
    await mkdir(grokHome, { recursive: true });
    await writeFile(configPath, '[mcp_servers.other]\ncommand = "other-mcp"\n');

    await run("setup", "--grok", "--mcp", "--api-key", "ctx7sk-test", "--yes");

    const config = await readFile(configPath, "utf-8");
    expect(config).toContain('[mcp_servers.other]\ncommand = "other-mcp"');
    expect(config).toContain('[mcp_servers.context7]\nurl = "https://mcp.context7.com/mcp"');
    expect(config).toContain(
      '[mcp_servers.context7.headers]\nAuthorization = "Bearer ctx7sk-test"'
    );
    expect(config).not.toContain("http_headers");
    expect(await readFile(join(grokHome, "rules", "context7.md"), "utf-8")).toContain("Context7");
    expect(await exists(join(grokHome, "skills", "context7-mcp", "SKILL.md"))).toBe(true);

    await run("remove", "--grok", "--yes");

    const after = await readFile(configPath, "utf-8");
    expect(after).toContain("[mcp_servers.other]");
    expect(after).not.toContain("context7");
    expect(await exists(join(grokHome, "rules", "context7.md"))).toBe(false);
    expect(await exists(join(grokHome, "skills", "context7-mcp"))).toBe(false);
  });

  test("writes project config under .grok", async () => {
    const projectDir = process.cwd();

    await run("setup", "--grok", "--mcp", "--oauth", "--project", "--yes");

    const config = await readFile(join(projectDir, ".grok", "config.toml"), "utf-8");
    expect(config).toContain('[mcp_servers.context7]\nurl = "https://mcp.context7.com/mcp/oauth"');
    expect(await exists(join(projectDir, ".grok", "rules", "context7.md"))).toBe(true);
    expect(await exists(join(projectDir, ".grok", "skills", "context7-mcp", "SKILL.md"))).toBe(
      true
    );
  });
});
