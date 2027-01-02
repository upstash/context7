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
import { findRepository, installedProgramDirs, offerGlobalCli } from "../setup/global-cli.js";

let root: string;
let repo: string;
let globalBin: string;
let output: string[];
const stdinTTY = process.stdin.isTTY;
const stdoutTTY = process.stdout.isTTY;

/** Installs ctx7 as npm does. Running it leaves a mark, because setup must only read it. */
async function addCli(dir: string, version: string, lib = join(dir, "..", "lib")): Promise<void> {
  await mkdir(join(lib, "dist"), { recursive: true });
  await mkdir(dir, { recursive: true });
  await writeFile(join(lib, "package.json"), JSON.stringify({ name: "ctx7", version }));
  await writeFile(join(lib, "dist", "index.js"), `#!/bin/sh\ntouch ${root}/ran\n`);
  await chmod(join(lib, "dist", "index.js"), 0o755);
  await symlink(join(lib, "dist", "index.js"), join(dir, "ctx7"));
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
    expect(
      installedProgramDirs(findRepository(join(repo, "packages/a")), path.join(delimiter))
    ).toEqual([globalBin]);
  });

  test("leaves out a directory that is a symlink into the repository", async () => {
    await mkdir(join(repo, "bin"));
    await symlink(join(repo, "bin"), join(root, "linked"));
    expect(installedProgramDirs(repo, join(root, "linked"))).toEqual([]);
  });

  test("keeps directories in a home directory that is itself a repository", async () => {
    await mkdir(join(root, ".git"));
    expect(installedProgramDirs(findRepository(root), globalBin)).toEqual([globalBin]);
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
    ["symlink", undefined],
    ["pnpm script", 'exec node "$basedir/linked/dist/index.js" "$@"'],
    ["pnpm 11 script", `exec node  "$basedir_abs"/'linked/dist/index.js' "$@"`],
  ])("does not accept a global ctx7 that is a %s into the repository", async (_name, script) => {
    await addCli(script ? join(root, "unused") : globalBin, VERSION, repo);
    if (script) {
      await symlink(repo, join(globalBin, "linked"));
      await writeFile(join(globalBin, "ctx7"), `#!/bin/sh\n${script}\n`);
      await chmod(join(globalBin, "ctx7"), 0o755);
    }

    await offerGlobalCli({ yes: true });

    expect(output.join("\n")).toContain("Codex lookups need an installed ctx7");
  });

  test.each([
    ["home/bunny/bin", "lib/node_modules/ctx7", "npm install -g"],
    ["home/my-pnpm-tools/bin", "lib/node_modules/ctx7", "npm install -g"],
    ["custom/bin", "custom/install/global/node_modules/ctx7", "bun add -g"],
    ["home/.bun/bin", "home/.bun/install/global/node_modules/ctx7", "bun add -g"],
    ["custom/bin", "custom/global/5/.pnpm/ctx7@0.5.7/node_modules/ctx7", "pnpm add -g"],
    ["custom/bin", "custom/store/v11/links/@/ctx7/0.5.7/a1/node_modules/ctx7", "pnpm add -g"],
  ])("updates an old ctx7 in %s from %s with %s", async (bin, lib, command) => {
    await addCli(join(root, bin), "0.5.7", join(root, lib));
    vi.stubEnv("PATH", join(root, bin));
    await offerGlobalCli({ yes: true });
    expect(output.join("\n")).toContain(`${command} ctx7@latest`);
  });

  test("runs neither ctx7 nor node to read the version", async () => {
    await addCli(globalBin, "0.5.7");
    await writeFile(join(repo, "node"), `#!/bin/sh\ntouch ${root}/ran\n`);
    await chmod(join(repo, "node"), 0o755);
    await symlink(join(repo, "node"), join(globalBin, "node"));

    await offerGlobalCli({ yes: true });

    expect(output.join("\n")).toContain("is out of date");
    expect(existsSync(join(root, "ran"))).toBe(false);
  });

  test.each(["node", "npm"])(
    "does not install with a %s that links into the repository",
    async (name) => {
      const linkedBin = join(root, "linked", "bin");
      await mkdir(linkedBin, { recursive: true });
      await writeFile(join(repo, name), "#!/bin/sh\n");
      await chmod(join(repo, name), 0o755);
      await symlink(join(repo, name), join(linkedBin, name));
      vi.stubEnv("PATH", [linkedBin, globalBin].join(delimiter));
      confirm.mockResolvedValue(true);
      runUpgradePlan.mockResolvedValue(0);

      await offerGlobalCli({});

      expect(runUpgradePlan.mock.calls[0][1].env.PATH).toBe(globalBin);
    }
  );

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

  test.each([
    [
      "/Users/bunny/.nvm/versions/node/v22.20.0/lib/node_modules/npm/bin/npm-cli.js",
      "npm install -g",
    ],
    ["/Users/bunny/Library/pnpm/pnpm.cjs", "pnpm add -g"],
    ["/Users/pnpm/.bun/bin/bun", "bun add -g"],
  ])("a fresh install started by %s uses %s", async (launcher, command) => {
    vi.stubEnv("npm_execpath", launcher);
    await offerGlobalCli({ yes: true });
    expect(output.join("\n")).toContain(`${command} ctx7@latest`);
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
