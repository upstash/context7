import { confirm } from "@inquirer/prompts";
import { execFile } from "child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "fs";
import { homedir } from "os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "path";
import pc from "picocolors";
import { runUpgradePlan } from "../commands/upgrade.js";
import { VERSION } from "../constants.js";
import { log } from "../utils/logger.js";
import {
  compareVersions,
  detectInstallMethod,
  getUpgradePlan,
  type UpgradePlan,
} from "../utils/update-check.js";

const isWindows = process.platform === "win32";

function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** The repository that contains `cwd`. The home directory never counts as one. */
function findRepository(cwd: string): string | undefined {
  const home = realPath(homedir());
  for (let dir = realPath(cwd); dir !== home; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
  return undefined;
}

function isInside(directory: string, path: string): boolean {
  const from = relative(directory, realPath(path));
  return from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from);
}

/**
 * The PATH directories that hold programs the user installed. This leaves out the
 * repository's own directories and every `node_modules/.bin`, which is also where
 * npx, `pnpm dlx` and bunx put the temporary ctx7 that runs this setup.
 */
export function installedProgramDirs(path = process.env.PATH ?? "", cwd = process.cwd()): string[] {
  const repository = findRepository(cwd);
  return path.split(delimiter).filter((dir) => {
    if (!isAbsolute(dir)) return false;
    if (resolve(dir).endsWith(join("node_modules", ".bin"))) return false;
    return !repository || !isInside(repository, dir);
  });
}

/**
 * Whether a program leads back into the repository, as after a local package link.
 * npm and Bun link with a symlink. pnpm, and npm on Windows, write a script that
 * names its target relative to itself.
 */
function runsRepositoryCode(file: string, repository: string): boolean {
  if (isInside(repository, file)) return true;
  const script = readFileSync(file, "latin1");
  const targets = script.matchAll(/"(?:\$basedir|%~?dp0%?)[\\/]*([^"]+)"/g);
  return [...targets].some(([, target]) => isInside(repository, resolve(dirname(file), target)));
}

function findInstalledCli(): string | undefined {
  const repository = findRepository(process.cwd());
  const names = isWindows ? ["ctx7.exe", "ctx7.cmd"] : ["ctx7"];
  for (const dir of installedProgramDirs()) {
    for (const name of names) {
      const file = join(dir, name);
      try {
        accessSync(file, constants.X_OK);
        if (!statSync(file).isFile()) continue;
        if (!repository || !runsRepositoryCode(file, repository)) return file;
      } catch {
        // Not in this directory.
      }
    }
  }
  return undefined;
}

/**
 * The environment for programs outside the repository. npx and pnpm export the
 * repository's .npmrc as lowercase `npm_*` variables, which would apply to them too.
 */
function installedProgramEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("npm_") && !/^path$/i.test(key))
  );
  return { ...env, PATH: installedProgramDirs().join(delimiter) };
}

function isCurrent(file: string): Promise<boolean> {
  return new Promise((done) => {
    execFile(
      isWindows ? `"${file}"` : file,
      ["--version"],
      { cwd: homedir(), env: installedProgramEnv(), shell: isWindows, timeout: 10_000 },
      (error, stdout) => {
        const version = stdout.trim();
        done(!error && /^\d+\.\d+\.\d+/.test(version) && compareVersions(version, VERSION) >= 0);
      }
    );
  });
}

/** An old ctx7 is updated by the package manager that owns it. */
function getInstallPlan(installed?: string): UpgradePlan {
  const source = installed ? dirname(installed) : detectInstallMethod();
  if (/pnpm/i.test(source)) return getUpgradePlan("pnpm-global");
  if (/bun/i.test(source)) return getUpgradePlan("bun-global");
  return getUpgradePlan("npm-global");
}

/**
 * Codex blocks network access for npx, `pnpm dlx` and bunx, so its lookups need a
 * ctx7 that is installed on the machine.
 */
export async function offerGlobalCli(options: { yes?: boolean }): Promise<void> {
  const installed = findInstalledCli();
  if (installed && (await isCurrent(installed))) return;

  const plan = getInstallPlan(installed);
  const command = pc.cyan(plan.displayCommand);
  log.plain(
    installed
      ? `Codex lookups need a current ctx7. The one at ${installed} is out of date.`
      : "Codex lookups need an installed ctx7, because the Codex sandbox has no network access."
  );

  // --yes accepts the setup defaults. It does not agree to a machine-wide install.
  if (options.yes || !process.stdin.isTTY || !process.stdout.isTTY) {
    log.plain(`Run: ${command}`);
    log.blank();
    return;
  }

  if (!(await confirm({ message: `Run ${plan.displayCommand} now?`, default: true }))) {
    log.plain(`To do it later, run: ${command}`);
    log.blank();
    return;
  }

  const exitCode = await runUpgradePlan(plan, {
    cwd: homedir(),
    env: installedProgramEnv(),
  }).catch(() => null);
  const result = findInstalledCli();

  log.blank();
  if (exitCode !== 0) {
    log.warn(
      `Could not install ctx7. Codex setup is complete, but lookups need it. Run: ${command}`
    );
  } else if (!result) {
    log.warn("ctx7 is installed, but its directory is not on your PATH. Add it for Codex lookups.");
  } else if (!(await isCurrent(result))) {
    log.warn(`An old ctx7 at ${result} still comes first on your PATH. Update or remove it.`);
  } else {
    log.success(`Installed ctx7 at ${result}`);
  }
  log.blank();
}
