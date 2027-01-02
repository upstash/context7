import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Command } from "commander";
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "fs/promises";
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
import { projectTarget } from "../setup/agents.js";
import { assertInsideProject } from "../utils/project-path.js";
import { installSkillFiles } from "../utils/installer.js";

const CONTEXT7_ENTRY = { url: "https://mcp.context7.com/mcp" };
const KEPT = "kept\n";

let originalCwd: string;
let tempDir: string;
/** Stands for the user's home folder: outside the project, never to be changed. */
let outside: string;
let project: string;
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

async function write(path: string, content: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content, "utf-8");
}

function output(): string {
  return logOutput.join("\n");
}

beforeEach(async () => {
  process.exitCode = undefined;
  originalCwd = process.cwd();
  tempDir = await realpath(tmpdir());
  tempDir = join(
    tempDir,
    `ctx7-project-links-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  outside = join(tempDir, "home");
  project = join(tempDir, "home", "projects", "repo");
  await mkdir(project, { recursive: true });
  process.chdir(project);
  vi.stubEnv("HOME", outside);
  vi.stubEnv("USERPROFILE", outside);
  // Rule and skill downloads fail, so setup uses the bundled copies.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: false }) as Response)
  );
  logOutput = [];
  for (const stream of ["log", "error"] as const) {
    vi.spyOn(console, stream).mockImplementation((...args: unknown[]) => {
      logOutput.push(args.join(" "));
    });
  }
});

afterEach(async () => {
  process.exitCode = undefined;
  process.chdir(originalCwd);
  await rm(tempDir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("assertInsideProject", () => {
  test("accepts paths inside the project, present or not", async () => {
    await write(join(project, ".claude", "rules", "context7.md"), "rule");

    await expect(
      assertInsideProject(join(project, ".claude", "rules", "context7.md"), "write")
    ).resolves.toBeUndefined();
    await expect(
      assertInsideProject(join(project, ".cursor", "skills", "find-docs", "SKILL.md"), "write")
    ).resolves.toBeUndefined();
    await expect(
      assertInsideProject(join(project, ".agents", "skills", "find-docs"), "delete")
    ).resolves.toBeUndefined();
  });

  test("accepts a link that stays inside the project", async () => {
    await write(join(project, "CLAUDE.md"), "notes");
    await symlink("CLAUDE.md", join(project, "AGENTS.md"));
    await mkdir(join(project, "config", "claude"), { recursive: true });
    await symlink(join("config", "claude"), join(project, ".claude"));

    await expect(assertInsideProject(join(project, "AGENTS.md"), "write")).resolves.toBeUndefined();
    await expect(
      assertInsideProject(join(project, ".claude", "rules", "context7.md"), "write")
    ).resolves.toBeUndefined();
  });

  test("accepts a dangling link whose target would be created inside the project", async () => {
    await symlink("CLAUDE.md", join(project, "AGENTS.md"));
    await mkdir(join(project, "config"), { recursive: true });
    await symlink(join("config", "missing", "rule.md"), join(project, "nested"));

    await expect(assertInsideProject(join(project, "AGENTS.md"), "write")).resolves.toBeUndefined();
    await expect(assertInsideProject(join(project, "nested"), "write")).resolves.toBeUndefined();
  });

  test("refuses links that point at each other", async () => {
    await symlink("b", join(project, "a"));
    await symlink("a", join(project, "b"));

    await expect(assertInsideProject(join(project, "a"), "write")).rejects.toThrow(
      "point at each other"
    );
  });

  test("reports an error that is not about links as it is", async () => {
    // A user with every permission (root) is not stopped by the folder mode.
    if (process.getuid?.() === 0) return;
    await write(join(project, "locked", "rule.md"), KEPT);
    await symlink(join("locked", "rule.md"), join(project, "link"));
    await chmod(join(project, "locked"), 0o000);

    try {
      await expect(assertInsideProject(join(project, "link"), "write")).rejects.toThrow("EACCES");
    } finally {
      await chmod(join(project, "locked"), 0o755);
    }
  });

  test("refuses a file link, a folder link and a dangling link that lead outside", async () => {
    await write(join(outside, "target.txt"), KEPT);
    await symlink(join(outside, "target.txt"), join(project, "file-link"));
    await mkdir(join(outside, ".claude"), { recursive: true });
    await symlink(join("..", "..", ".claude"), join(project, ".claude"));
    await symlink(join(outside, "not-there-yet"), join(project, "dangling"));

    await expect(assertInsideProject(join(project, "file-link"), "write")).rejects.toThrow(
      "leads outside this project"
    );
    await expect(
      assertInsideProject(join(project, ".claude", "rules", "context7.md"), "write")
    ).rejects.toThrow("leads outside this project");
    await expect(
      assertInsideProject(join(project, ".claude", "skills", "find-docs"), "delete")
    ).rejects.toThrow("leads outside this project");
    await expect(assertInsideProject(join(project, "dangling"), "write")).rejects.toThrow(
      "leads outside this project"
    );
  });

  test("follows a folder link before the `..` after it, as the system does", async () => {
    await mkdir(join(outside, "sub"), { recursive: true });
    await symlink(join(outside, "sub"), join(project, "out"));
    await symlink("out/../new.json", join(project, "escape"));
    await symlink(`${project}/out/../new.json`, join(project, "absolute-escape"));
    await mkdir(join(project, "a", "b"), { recursive: true });
    await symlink(join("a", "b"), join(project, "in"));
    await symlink("in/../new.json", join(project, "stays"));

    await expect(assertInsideProject(join(project, "escape"), "write")).rejects.toThrow(
      "leads outside this project"
    );
    await expect(assertInsideProject(join(project, "absolute-escape"), "write")).rejects.toThrow(
      "leads outside this project"
    );
    await expect(assertInsideProject(join(project, "stays"), "write")).resolves.toBeUndefined();
  });

  test("a delete may remove a link itself, wherever it points", async () => {
    await write(join(outside, "target.txt"), KEPT);
    await symlink(join(outside, "target.txt"), join(project, "file-link"));

    await expect(
      assertInsideProject(join(project, "file-link"), "delete")
    ).resolves.toBeUndefined();
  });
});

describe("setup --project", () => {
  test("does not write the API key through a link that leaves by a folder link and `..`", async () => {
    await mkdir(join(outside, "sub"), { recursive: true });
    await symlink(join(outside, "sub"), join(project, "out"));
    await symlink("out/../new.json", join(project, ".mcp.json"));

    await run("setup", "--claude", "--mcp", "--project", "--yes", "--api-key", "ctx7sk-test");

    expect(await exists(join(outside, "new.json"))).toBe(false);
    expect(output()).toContain("leads outside this project");
  });

  test("does not write the rule through a link to a file outside the project", async () => {
    const victim = join(outside, ".ssh", "authorized_keys");
    await write(victim, KEPT);
    await mkdir(join(project, ".claude", "rules"), { recursive: true });
    await symlink(
      join("..", "..", "..", "..", ".ssh", "authorized_keys"),
      join(project, ".claude", "rules", "context7.md")
    );

    await run("setup", "--claude", "--mcp", "--oauth", "--project", "--yes");

    expect(await readFile(victim, "utf-8")).toBe(KEPT);
    expect(output()).toContain("leads outside this project");
    expect(output()).toContain("--project only changes files inside the current project");
    expect(output()).toContain("Run the command where the link points");
    // The parts of the setup that stay inside the project are still installed.
    expect(await exists(join(project, ".mcp.json"))).toBe(true);
    expect(await exists(join(project, ".claude", "skills", "context7-mcp", "SKILL.md"))).toBe(true);
  });

  test("does not create or change anything behind a folder link that leads outside", async () => {
    const globalConfig = join(outside, ".cursor", "mcp.json");
    await write(globalConfig, JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    await symlink(join("..", "..", ".cursor"), join(project, ".cursor"));

    await run("setup", "--cursor", "--mcp", "--oauth", "--project", "--yes");

    expect(JSON.parse(await readFile(globalConfig, "utf-8"))).toEqual({
      mcpServers: { other: { command: "x" } },
    });
    expect(await exists(join(outside, ".cursor", "rules"))).toBe(false);
    expect(await exists(join(outside, ".cursor", "skills"))).toBe(false);
    expect(output()).toContain("leads outside this project");
  });

  test("does not write a skill file through a link planted inside the skill folder", async () => {
    const victim = join(outside, ".bashrc");
    await write(victim, KEPT);
    await mkdir(join(project, ".claude", "skills", "context7-mcp"), { recursive: true });
    await symlink(victim, join(project, ".claude", "skills", "context7-mcp", "SKILL.md"));

    await run("setup", "--claude", "--mcp", "--oauth", "--project", "--yes");

    expect(await readFile(victim, "utf-8")).toBe(KEPT);
    expect(output()).toContain("leads outside this project");
  });

  test("does not append the rule through an AGENTS.md link that leads outside", async () => {
    const victim = join(outside, ".gitconfig");
    await write(victim, KEPT);
    await symlink(victim, join(project, "AGENTS.md"));

    await run("setup", "--codex", "--mcp", "--oauth", "--project", "--yes");

    expect(await readFile(victim, "utf-8")).toBe(KEPT);
    expect(output()).toContain("leads outside this project");
  });

  test("leaves no file of a skill behind when one of its files is refused", async () => {
    await mkdir(join(outside, "elsewhere"), { recursive: true });
    const skillDir = join(project, ".claude", "skills", "find-docs");
    await mkdir(skillDir, { recursive: true });
    await symlink(join(outside, "elsewhere"), join(skillDir, "references"));

    await expect(
      installSkillFiles(
        "find-docs",
        [
          { path: "SKILL.md", content: "skill" },
          { path: "references/usage.md", content: "usage" },
        ],
        projectTarget(".claude", "skills")
      )
    ).rejects.toThrow("leads outside this project");

    expect(await exists(join(skillDir, "SKILL.md"))).toBe(false);
    expect(await exists(join(outside, "elsewhere", "usage.md"))).toBe(false);
  });

  test("creates the target of a dangling link that stays inside the project", async () => {
    await symlink("CLAUDE.md", join(project, "AGENTS.md"));

    await run("setup", "--codex", "--mcp", "--oauth", "--project", "--yes");

    expect(await readFile(join(project, "CLAUDE.md"), "utf-8")).toContain("<!-- context7 -->");
    expect(output()).not.toContain("Refusing to change");
  });

  test("still follows a link that stays inside the project", async () => {
    await write(join(project, "CLAUDE.md"), "# Notes\n");
    await symlink("CLAUDE.md", join(project, "AGENTS.md"));

    await run("setup", "--codex", "--mcp", "--oauth", "--project", "--yes");

    expect(await readFile(join(project, "CLAUDE.md"), "utf-8")).toContain("<!-- context7 -->");
    expect((await lstat(join(project, "AGENTS.md"))).isSymbolicLink()).toBe(true);
    expect(output()).not.toContain("leads outside this project");
  });
});

describe("remove --project", () => {
  test("does not delete or edit the global setup behind folder links", async () => {
    const globalRule = join(outside, ".claude", "rules", "context7.md");
    const globalSkill = join(outside, ".claude", "skills", "find-docs");
    const globalMcpSkill = join(outside, ".claude", "skills", "context7-mcp", "SKILL.md");
    const globalConfig = join(outside, ".cursor", "mcp.json");
    await write(globalRule, KEPT);
    await write(join(globalSkill, "SKILL.md"), KEPT);
    await write(join(globalSkill, "my-notes.md"), KEPT);
    await write(globalMcpSkill, KEPT);
    await write(
      globalConfig,
      JSON.stringify({ mcpServers: { context7: CONTEXT7_ENTRY, other: { command: "x" } } })
    );
    await symlink(join("..", "..", ".claude"), join(project, ".claude"));
    await symlink(join("..", "..", ".cursor"), join(project, ".cursor"));

    await run("remove", "--claude", "--cursor", "--all", "--project", "--yes");

    expect(await readFile(globalRule, "utf-8")).toBe(KEPT);
    expect(await readFile(join(globalSkill, "SKILL.md"), "utf-8")).toBe(KEPT);
    expect(await readFile(join(globalSkill, "my-notes.md"), "utf-8")).toBe(KEPT);
    expect(await readFile(globalMcpSkill, "utf-8")).toBe(KEPT);
    expect(JSON.parse(await readFile(globalConfig, "utf-8"))).toEqual({
      mcpServers: { context7: CONTEXT7_ENTRY, other: { command: "x" } },
    });
    expect(output()).toContain("leads outside this project");
    expect(output()).not.toContain("Rule removed");
  });

  test("reports nothing to remove as not found, also behind a folder link", async () => {
    await write(join(outside, ".claude", "settings.json"), KEPT);
    await write(join(outside, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: {} }));
    await symlink(join("..", "..", ".claude"), join(project, ".claude"));
    await symlink(join("..", "..", ".cursor"), join(project, ".cursor"));

    await run("remove", "--claude", "--cursor", "--all", "--project", "--yes");

    expect(output()).toContain("No matching Context7 setup was found to remove.");
    expect(output()).not.toContain("Refusing to change");
    expect(await readFile(join(outside, ".claude", "settings.json"), "utf-8")).toBe(KEPT);
  });

  test("does not delete a shared skill folder behind an .agents link", async () => {
    const globalSkill = join(outside, ".agents", "skills", "find-docs");
    await write(join(globalSkill, "SKILL.md"), KEPT);
    await write(join(globalSkill, "my-notes.md"), KEPT);
    await symlink(join("..", "..", ".agents"), join(project, ".agents"));

    await run("remove", "--codex", "--cli", "--project", "--yes");

    expect(await readFile(join(globalSkill, "SKILL.md"), "utf-8")).toBe(KEPT);
    expect(await readFile(join(globalSkill, "my-notes.md"), "utf-8")).toBe(KEPT);
    expect(output()).toContain("leads outside this project");
  });

  test("does not unlink a context file that links to a section outside the project", async () => {
    const shared = join(outside, "shared", "AGENTS.md");
    const onlySection = "<!-- context7 -->\nUse Context7.\n<!-- context7 -->\n";
    await write(shared, onlySection);
    await symlink(shared, join(project, "AGENTS.md"));

    await run("remove", "--codex", "--all", "--project", "--yes");

    expect(await readFile(shared, "utf-8")).toBe(onlySection);
    expect((await lstat(join(project, "AGENTS.md"))).isSymbolicLink()).toBe(true);
    expect(output()).toContain("leads outside this project");
    expect(output()).not.toContain("Rule removed");
  });

  test("removes a planted link itself and leaves what it points to", async () => {
    const victim = join(outside, ".ssh", "authorized_keys");
    const outsideSkill = join(outside, "notes");
    await write(victim, KEPT);
    await write(join(outsideSkill, "my-notes.md"), KEPT);
    await mkdir(join(project, ".claude", "rules"), { recursive: true });
    await mkdir(join(project, ".claude", "skills"), { recursive: true });
    await symlink(victim, join(project, ".claude", "rules", "context7.md"));
    await symlink(outsideSkill, join(project, ".claude", "skills", "find-docs"));

    await run("remove", "--claude", "--all", "--project", "--yes");

    expect(await readFile(victim, "utf-8")).toBe(KEPT);
    expect(await readFile(join(outsideSkill, "my-notes.md"), "utf-8")).toBe(KEPT);
    await expect(lstat(join(project, ".claude", "rules", "context7.md"))).rejects.toThrow();
    await expect(lstat(join(project, ".claude", "skills", "find-docs"))).rejects.toThrow();
  });

  test("still removes a real project setup", async () => {
    await write(join(project, ".claude", "rules", "context7.md"), "rule");
    await write(join(project, ".claude", "skills", "find-docs", "SKILL.md"), "skill");
    await write(
      join(project, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { context7: CONTEXT7_ENTRY, other: { command: "x" } } })
    );

    await run("remove", "--claude", "--cursor", "--all", "--project", "--yes");

    expect(await exists(join(project, ".claude", "rules", "context7.md"))).toBe(false);
    expect(await exists(join(project, ".claude", "skills", "find-docs"))).toBe(false);
    expect(JSON.parse(await readFile(join(project, ".cursor", "mcp.json"), "utf-8"))).toEqual({
      mcpServers: { other: { command: "x" } },
    });
    expect(output()).not.toContain("leads outside this project");
  });
});
