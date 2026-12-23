import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "fs/promises";
import { existsSync } from "fs";
import { tmpdir } from "os";
import { delimiter, join } from "path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const confirm = vi.hoisted(() => vi.fn());
const runUpgradePlan = vi.hoisted(() => vi.fn());
vi.mock("@inquirer/prompts", () => ({ confirm }));
vi.mock("../commands/upgrade.js", () => ({ runUpgradePlan }));

import { VERSION } from "../constants.js";
import { installedProgramDirs, offerGlobalCli } from "../setup/global-cli.js";

let root: string;
let repo: string;
let globalBin: string;
let output: string[];
const stdinTTY = process.stdin.isTTY;
const stdoutTTY = process.stdout.isTTY;

async function addCli(dir: string, version: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "ctx7"), `#!/bin/sh\necho ${version}\n`);
  await chmod(join(dir, "ctx7"), 0o755);
}

function setTerminal(value: boolean): void {
  process.stdin.isTTY = value;
  process.stdout.isTTY = value;
}

beforeEach(async () => {
  vi.clearAllMocks();
  root = await realpath(await mkdtemp(join(tmpdir(), "ctx7-global-")));
  repo = join(root, "repo");
  globalBin = join(root, "global", "bin");
  await mkdir(join(repo, ".git"), { recursive: true });
  await mkdir(globalBin, { recursive: true });
  vi.spyOn(process, "cwd").mockReturnValue(repo);
  vi.stubEnv("HOME", root);
  vi.stubEnv("PATH", [join(repo, "node_modules", ".bin"), globalBin].join(delimiter));
  vi.stubEnv("npm_execpath", "/opt/lib/node_modules/npm/bin/npm-cli.js");
  vi.stubEnv("npm_command", "exec");
  vi.stubEnv("npm_config_registry", "https://repository.example");
  output = [];
  for (const stream of ["log", "error"] as const) {
    vi.spyOn(console, stream).mockImplementation((text) => void output.push(String(text)));
  }
  setTerminal(true);
});

afterEach(async () => {
  process.stdin.isTTY = stdinTTY;
  process.stdout.isTTY = stdoutTTY;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("installedProgramDirs", () => {
  test("leaves out repository, relative and node_modules/.bin directories", () => {
    const path = ["bin", "", join(repo, "bin"), join(root, "_npx/1/node_modules/.bin"), globalBin];
    expect(installedProgramDirs(path.join(delimiter), join(repo, "packages/a"))).toEqual([
      globalBin,
    ]);
  });

  test("leaves out a directory that is a symlink into the repository", async () => {
    await mkdir(join(repo, "bin"));
    await symlink(join(repo, "bin"), join(root, "linked"));
    expect(installedProgramDirs(join(root, "linked"), repo)).toEqual([]);
  });

  test("keeps directories in a home directory that is itself a repository", async () => {
    await mkdir(join(root, ".git"));
    expect(installedProgramDirs(globalBin, root)).toEqual([globalBin]);
  });
});

describe.skipIf(process.platform === "win32")("offerGlobalCli", () => {
  test("says nothing when a current ctx7 is installed", async () => {
    await addCli(globalBin, VERSION);
    await offerGlobalCli({});
    expect(confirm).not.toHaveBeenCalled();
    expect(output).toEqual([]);
  });

  test("does not accept a ctx7 from the repository, and installs outside its settings", async () => {
    await addCli(join(repo, "node_modules", ".bin"), VERSION);
    confirm.mockResolvedValue(true);
    runUpgradePlan.mockImplementation(async () => {
      await addCli(globalBin, VERSION);
      return 0;
    });

    await offerGlobalCli({});

    const [plan, options] = runUpgradePlan.mock.calls[0];
    expect(plan.displayCommand).toBe("npm install -g ctx7@latest");
    expect(options.cwd).toBe(root);
    expect(options.env.PATH).toBe(globalBin);
    expect(options.env).not.toHaveProperty("npm_config_registry");
    expect(output.join("\n")).toContain(`Installed ctx7 at ${join(globalBin, "ctx7")}`);
  });

  test.each([
    ["symlink", (target: string, file: string) => symlink(target, file)],
    [
      "pnpm script",
      async (_target: string, file: string) => {
        await symlink(repo, join(globalBin, "linked"));
        await writeFile(
          file,
          '#!/bin/sh\nbasedir=$(dirname "$0")\nexec "$basedir/linked/dist/ctx7"\n'
        );
        await chmod(file, 0o755);
      },
    ],
  ])("does not run a global ctx7 that is a %s into the repository", async (_name, link) => {
    const marker = join(root, "ran");
    const target = join(repo, "dist", "ctx7");
    await addCli(join(repo, "dist"), `${VERSION}; touch ${marker}`);
    await link(target, join(globalBin, "ctx7"));

    await offerGlobalCli({ yes: true });

    expect(existsSync(marker)).toBe(false);
    expect(output.join("\n")).toContain("Codex lookups need an installed ctx7");
  });

  test("accepts a symlink to a ctx7 outside the repository", async () => {
    await addCli(join(root, "lib"), VERSION);
    await symlink(join(root, "lib", "ctx7"), join(globalBin, "ctx7"));
    await offerGlobalCli({});
    expect(output).toEqual([]);
  });

  test("updates an old ctx7 with the package manager that owns it", async () => {
    const pnpmHome = join(root, "Library", "pnpm");
    await addCli(pnpmHome, "0.5.7");
    vi.stubEnv("PATH", pnpmHome);
    confirm.mockResolvedValue(true);
    runUpgradePlan.mockResolvedValue(0);

    await offerGlobalCli({});

    expect(runUpgradePlan.mock.calls[0][0].displayCommand).toBe("pnpm add -g ctx7@latest");
    expect(output.join("\n")).toContain("still comes first on your PATH");
  });

  test.each([
    ["--yes", true, true],
    ["no terminal", false, false],
  ])("only prints the command with %s", async (_name, yes, terminal) => {
    setTerminal(terminal);
    await offerGlobalCli({ yes });
    expect(confirm).not.toHaveBeenCalled();
    expect(runUpgradePlan).not.toHaveBeenCalled();
    expect(output.join("\n")).toContain("npm install -g ctx7@latest");
  });

  test("does not install when the user declines", async () => {
    confirm.mockResolvedValue(false);
    await offerGlobalCli({});
    expect(runUpgradePlan).not.toHaveBeenCalled();
  });

  test.each([
    ["exits with an error", () => Promise.resolve(1)],
    ["cannot start", () => Promise.reject(new Error("ENOENT"))],
  ])("does not fail setup when the install %s", async (_name, install) => {
    confirm.mockResolvedValue(true);
    runUpgradePlan.mockImplementation(install);
    await offerGlobalCli({});
    expect(output.join("\n")).toContain("Could not install ctx7");
  });
});
