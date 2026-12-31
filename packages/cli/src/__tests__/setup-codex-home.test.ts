import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Command } from "commander";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

vi.mock("../utils/tracking.js", () => ({ trackEvent: vi.fn() }));
vi.mock("ora", () => ({
  default: () => ({
    start: vi.fn().mockReturnThis(),
    succeed: vi.fn().mockReturnThis(),
    warn: vi.fn().mockReturnThis(),
    text: "",
  }),
}));

import { registerSetupCommand } from "../commands/setup.js";
import { registerRemoveCommand } from "../commands/remove.js";
import { detectAgents } from "../setup/agents.js";

let originalCwd: string;
let tempDir: string;
let homeDir: string;
let codexHome: string;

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
  originalCwd = process.cwd();
  tempDir = await mkdtemp(join(tmpdir(), "ctx7-codex-home-"));
  homeDir = join(tempDir, "home");
  codexHome = join(tempDir, "codex-home");
  await mkdir(homeDir);
  await mkdir(codexHome);
  await mkdir(join(tempDir, "project"));
  process.chdir(join(tempDir, "project"));
  vi.stubEnv("HOME", homeDir);
  vi.stubEnv("USERPROFILE", homeDir);
  vi.stubEnv("CODEX_HOME", codexHome);
  // Rule and skill downloads fail, so setup uses the bundled copies.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: false }) as Response)
  );
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  process.chdir(originalCwd);
  await rm(tempDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Codex with CODEX_HOME", () => {
  test("global setup and remove use the config and AGENTS.md in CODEX_HOME", async () => {
    const config = join(codexHome, "config.toml");
    const agentsMd = join(codexHome, "AGENTS.md");
    // Codex reads user skills from ~/.agents/skills, wherever CODEX_HOME points.
    const skill = join(homeDir, ".agents", "skills", "context7-mcp", "SKILL.md");
    await writeFile(config, 'model = "gpt-5"\n');
    await writeFile(agentsMd, "# My rules\n");

    await run("setup", "--codex", "--mcp", "--oauth", "--yes");

    expect(await readFile(config, "utf-8")).toContain("[mcp_servers.context7]");
    expect(await readFile(agentsMd, "utf-8")).toContain("<!-- context7 -->");
    expect(await exists(skill)).toBe(true);
    expect(await exists(join(homeDir, ".codex"))).toBe(false);

    await run("remove", "--codex", "--yes");

    expect(await readFile(config, "utf-8")).toBe('model = "gpt-5"\n');
    expect(await readFile(agentsMd, "utf-8")).toBe("# My rules\n");
    expect(await exists(skill)).toBe(false);
  });

  test("global detection looks at CODEX_HOME", async () => {
    expect(await detectAgents("global")).toContain("codex");

    vi.stubEnv("CODEX_HOME", join(tempDir, "missing"));
    expect(await detectAgents("global")).not.toContain("codex");
  });

  test("an empty CODEX_HOME falls back to ~/.codex", async () => {
    vi.stubEnv("CODEX_HOME", "");

    await run("setup", "--codex", "--mcp", "--oauth", "--yes");

    expect(await readFile(join(homeDir, ".codex", "config.toml"), "utf-8")).toContain(
      "[mcp_servers.context7]"
    );
    expect(await exists(join(homeDir, ".codex", "AGENTS.md"))).toBe(true);
  });

  test("--project ignores CODEX_HOME", async () => {
    await run("setup", "--codex", "--mcp", "--oauth", "--project", "--yes");

    expect(await readFile(join(process.cwd(), ".codex", "config.toml"), "utf-8")).toContain(
      "[mcp_servers.context7]"
    );
    expect(await exists(join(codexHome, "config.toml"))).toBe(false);
  });
});
