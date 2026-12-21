import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Command } from "commander";
import { access, mkdir, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { readJsonConfig } from "../setup/mcp-writer.js";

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
import {
  ALL_AGENT_NAMES,
  LISTED_AGENT_NAMES,
  detectAgents,
  getAgent,
  type AuthOptions,
} from "../setup/agents.js";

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
  tempDir = join(tmpdir(), `ctx7-rovo-setup-${Date.now()}`);
  homeDir = join(tempDir, "home");
  await mkdir(join(tempDir, "project"), { recursive: true });
  process.chdir(join(tempDir, "project"));
  // Keep global writes (for example ~/.agents/skills) inside the temp directory.
  vi.stubEnv("HOME", homeDir);
  vi.stubEnv("USERPROFILE", homeDir);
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

describe("rovo agent config", () => {
  const agent = getAgent("rovo");
  const apiKeyAuth: AuthOptions = { mode: "api-key", apiKey: "sk-test-123" };

  test("HTTP entries carry transport http and an optional bearer header", () => {
    expect(agent.mcp.buildEntry(apiKeyAuth, "http", "https://mcp.context7.com/mcp")).toEqual({
      url: "https://mcp.context7.com/mcp",
      transport: "http",
      headers: { Authorization: "Bearer sk-test-123" },
    });
  });

  test("stdio entries use npx with transport stdio", () => {
    expect(agent.mcp.buildEntry(apiKeyAuth, "stdio", "")).toEqual({
      command: "npx",
      args: ["-y", "@upstash/context7-mcp", "--api-key", "sk-test-123"],
      transport: "stdio",
    });
  });

  test("is hidden from the setup picker and auto-detection but keeps its flag", async () => {
    expect(agent.hidden).toBe(true);
    expect(ALL_AGENT_NAMES).toContain("rovo");
    expect(LISTED_AGENT_NAMES).not.toContain("rovo");

    await mkdir(join(homeDir, ".rovo"), { recursive: true });
    expect(await detectAgents("global")).not.toContain("rovo");
  });
});

describe("ctx7 setup --rovo", () => {
  test("writes ~/.rovo/mcp.json, the user memory rule, and the skill", async () => {
    const rovoDir = join(homeDir, ".rovo");
    const mcpPath = join(rovoDir, "mcp.json");
    await mkdir(rovoDir, { recursive: true });
    const other = { url: "https://example.com/mcp", transport: "http" };
    await writeFile(mcpPath, JSON.stringify({ mcpServers: { other } }));

    await run("setup", "--rovo", "--mcp", "--api-key", "ctx7sk-test", "--yes");

    expect(await readJsonConfig(mcpPath)).toEqual({
      mcpServers: {
        other,
        context7: {
          url: "https://mcp.context7.com/mcp",
          transport: "http",
          headers: { Authorization: "Bearer ctx7sk-test" },
        },
      },
    });
    expect(await readFile(join(rovoDir, "AGENTS.md"), "utf-8")).toContain("<!-- context7 -->");
    expect(await exists(join(rovoDir, "skills", "context7-mcp", "SKILL.md"))).toBe(true);
    expect(logOutput.join("\n")).toContain(mcpPath);
  });

  test("--project is refused and writes nothing", async () => {
    const projectDir = process.cwd();

    await run("setup", "--rovo", "--mcp", "--api-key", "ctx7sk-test", "--project", "--yes");

    expect(process.exitCode).toBe(1);
    expect(await exists(join(homeDir, ".rovo"))).toBe(false);
    expect(await exists(join(projectDir, "AGENTS.md"))).toBe(false);
    expect(await exists(join(projectDir, ".agents"))).toBe(false);
  });

  test("ctx7 remove --rovo --project is refused and keeps the global setup", async () => {
    const mcpPath = join(homeDir, ".rovo", "mcp.json");
    await run("setup", "--rovo", "--mcp", "--api-key", "ctx7sk-test", "--yes");

    await run("remove", "--rovo", "--project", "--yes");

    expect(process.exitCode).toBe(1);
    expect(await readJsonConfig(mcpPath)).toHaveProperty("mcpServers.context7");
  });

  test("ctx7 remove --project keeps the global Rovo setup when other agents share project files", async () => {
    const mcpPath = join(homeDir, ".rovo", "mcp.json");
    await run("setup", "--rovo", "--mcp", "--api-key", "ctx7sk-test", "--yes");
    await run("setup", "--codex", "--mcp", "--api-key", "ctx7sk-test", "--project", "--yes");
    logOutput = [];

    await run("remove", "--project", "--yes");

    expect(await readJsonConfig(mcpPath)).toHaveProperty("mcpServers.context7");
    expect(logOutput.join("\n")).not.toContain("Rovo CLI");
  });

  test("ctx7 remove --rovo undoes a global setup and keeps other servers", async () => {
    const rovoDir = join(homeDir, ".rovo");
    await mkdir(rovoDir, { recursive: true });
    await writeFile(join(rovoDir, "AGENTS.md"), "# My memory\n");
    const other = { command: "npx", args: ["-y", "other-mcp"], transport: "stdio" };
    await writeFile(join(rovoDir, "mcp.json"), JSON.stringify({ mcpServers: { other } }));
    await run("setup", "--rovo", "--mcp", "--api-key", "ctx7sk-test", "--yes");

    await run("remove", "--rovo", "--yes");

    expect(await readJsonConfig(join(rovoDir, "mcp.json"))).toEqual({ mcpServers: { other } });
    expect(await readFile(join(rovoDir, "AGENTS.md"), "utf-8")).toBe("# My memory\n");
    expect(await exists(join(rovoDir, "skills", "context7-mcp"))).toBe(false);
    expect(logOutput.join("\n")).toContain(join(rovoDir, "mcp.json"));
  });
});
