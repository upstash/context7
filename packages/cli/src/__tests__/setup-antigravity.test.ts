import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Command } from "commander";
import { access, mkdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { readJsonConfig } from "../setup/mcp-writer.js";

// Global config paths resolve at import, so point the home folder at a temp dir first.
const fakeHome = vi.hoisted(() => {
  const { join } = require("path") as typeof import("path");
  const { tmpdir } = require("os") as typeof import("os");
  return join(tmpdir(), `ctx7-pi-home-${process.pid}`);
});
vi.mock("os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("os")>();
  return { ...actual, homedir: () => fakeHome };
});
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
  tempDir = join(tmpdir(), `ctx7-antigravity-setup-${Date.now()}`);
  homeDir = fakeHome;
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
  await rm(fakeHome, { recursive: true, force: true });
  process.exitCode = undefined;
  process.chdir(originalCwd);
  await rm(tempDir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("ctx7 setup --antigravity --project", () => {
  test("writes the workspace MCP config and replaces an old .agent skill copy", async () => {
    const projectDir = process.cwd();
    const legacySkill = join(projectDir, ".agent", "skills", "context7-mcp");
    await mkdir(legacySkill, { recursive: true });
    await writeFile(join(legacySkill, "SKILL.md"), "old skill");

    await run("setup", "--antigravity", "--mcp", "--api-key", "ctx7sk-test", "--project", "--yes");

    expect(await readJsonConfig(join(projectDir, ".agents", "mcp_config.json"))).toEqual({
      mcpServers: {
        context7: {
          serverUrl: "https://mcp.context7.com/mcp",
          headers: { Authorization: "Bearer ctx7sk-test" },
        },
      },
    });
    expect(await exists(join(homeDir, ".gemini", "config", "mcp_config.json"))).toBe(false);
    expect(await exists(join(projectDir, ".agents", "skills", "context7-mcp", "SKILL.md"))).toBe(
      true
    );
    expect(await exists(legacySkill)).toBe(false);
    expect(logOutput.join("\n")).toContain("Old copy removed");

    await run("remove", "--antigravity", "--project", "--yes");

    expect(await readJsonConfig(join(projectDir, ".agents", "mcp_config.json"))).toEqual({});
    expect(await exists(join(projectDir, ".agents", "skills", "context7-mcp"))).toBe(false);
  });
});
