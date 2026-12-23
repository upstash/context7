import { confirm } from "@inquirer/prompts";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "fs";
import { homedir } from "os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "path";
import pc from "picocolors";
import { runUpgradePlan } from "../commands/upgrade.js";
import { NAME, VERSION } from "../constants.js";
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
export function findRepository(cwd: string): string | undefined {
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
export function installedProgramDirs(repository?: string, path = process.env.PATH ?? ""): string[] {
  return path.split(delimiter).filter((dir) => {
    if (!isAbsolute(dir)) return false;
    if (resolve(dir).endsWith(join("node_modules", ".bin"))) return false;
    return !repository || !isInside(repository, dir);
  });
}

/**
 * The real files a program starts. npm and Bun install a symlink. pnpm, and npm on
 * Windows, install a script that names its target relative to itself:
 * `"$basedir/x"`, `"$basedir_abs"/'x'` since pnpm 11, or `"%~dp0\x"` in a .cmd file.
 */
function programFiles(file: string): string[] {
  // These scripts are a few KB. Do not scan a binary such as node.
  const script = statSync(file).size < 64 * 1024 ? readFileSync(file, "latin1") : "";
  const targets = [
    ...script.matchAll(/"(?:\$basedir|%~?dp0%?)[\\/]*([^"]+)"/g),
    ...script.matchAll(/"\$basedir\w*"\/'([^']+)'/g),
  ];
  return [file, ...targets.map(([, target]) => resolve(dirname(file), target))].map(realPath);
}

/** Finds a program in a directory. It is not `outside` when it links into the repository. */
function findProgram(
  name: string,
  dir: string,
  repository?: string
): { file: string; outside: boolean } | undefined {
  const names = isWindows ? [`${name}.exe`, `${name}.cmd`] : [name];
  for (const file of names.map((entry) => join(dir, entry))) {
    try {
      accessSync(file, constants.X_OK);
      if (!statSync(file).isFile()) continue;
      const outside = !repository || !programFiles(file).some((path) => isInside(repository, path));
      return { file, outside };
    } catch {
      // Not in this directory.
    }
  }
  return undefined;
}

function findInstalledCli(repository?: string): string | undefined {
  return installedProgramDirs(repository)
    .map((dir) => findProgram("ctx7", dir, repository))
    .find((program) => program?.outside)?.file;
}

/**
 * The environment for the install. It leaves out directories whose package manager or
 * node leads into the repository. npx and pnpm export the repository's .npmrc as
 * lowercase `npm_*` variables, which would apply to the install too.
 */
function installEnv(command: string, repository?: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("npm_") && !/^path$/i.test(key))
  );
  const dirs = installedProgramDirs(repository).filter((dir) =>
    [command, "node"].every((name) => findProgram(name, dir, repository)?.outside !== false)
  );
  return { ...env, PATH: dirs.join(delimiter) };
}

/**
 * Reads the version from the installed package. Running `ctx7 --version` would also
 * run whichever `node` comes first on PATH. An unknown layout is not called outdated.
 */
function isOutdated(file: string): boolean {
  for (const path of programFiles(file)) {
    for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
      try {
        const { name, version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
        if (name === NAME) return compareVersions(version, VERSION) < 0;
      } catch {
        // No readable package.json here.
      }
    }
  }
  return false;
}

/**
 * An old ctx7 is updated by the package manager that owns it. Only that manager's own
 * directories count, because a user or folder name can also contain "bun" or "pnpm".
 */
function getInstallPlan(installed?: string): UpgradePlan {
  if (!installed) {
    const launcher = detectInstallMethod();
    if (launcher.startsWith("pnpm")) return getUpgradePlan("pnpm-global");
    if (launcher.startsWith("bun")) return getUpgradePlan("bun-global");
    return getUpgradePlan("npm-global");
  }
  const files = [installed, ...programFiles(installed)].join("\n");
  if (/[\\/](\.?pnpm|store[\\/]v\d+[\\/]links)[\\/]/.test(files))
    return getUpgradePlan("pnpm-global");
  if (/[\\/](\.bun|install[\\/]global)[\\/]/.test(files)) return getUpgradePlan("bun-global");
  return getUpgradePlan("npm-global");
}

/**
 * Codex blocks network access for npx, `pnpm dlx` and bunx, so its lookups need a
 * ctx7 that is installed on the machine.
 */
export async function offerGlobalCli(options: { yes?: boolean }): Promise<void> {
  const repository = findRepository(process.cwd());
  const installed = findInstalledCli(repository);
  if (installed && !isOutdated(installed)) return;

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
    env: installEnv(plan.command, repository),
  }).catch(() => null);
  const result = findInstalledCli(repository);

  log.blank();
  if (exitCode !== 0) {
    log.warn(
      `Could not install ctx7. Codex setup is complete, but lookups need it. Run: ${command}`
    );
  } else if (!result) {
    log.warn("ctx7 is installed, but its directory is not on your PATH. Add it for Codex lookups.");
  } else if (isOutdated(result)) {
    log.warn(`An old ctx7 at ${result} still comes first on your PATH. Update or remove it.`);
  } else {
    log.success(`Installed ctx7 at ${result}`);
  }
  log.blank();
}
