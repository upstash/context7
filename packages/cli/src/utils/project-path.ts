import { lstat, readlink, realpath } from "fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "path";

/**
 * How a path is about to be changed. A write follows a symbolic link at the
 * path itself, so the path must resolve inside the project. A delete removes
 * the entry (a link, not what it points to), so only its folder must.
 */
export type ProjectPathUse = "write" | "delete";

/** A chain of dangling links longer than this is treated as a loop. */
const MAX_LINK_HOPS = 40;

/** Compares the paths as given. Resolve symbolic links in both first. */
export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The closest path at or above `path` that exists. A dangling link exists. */
async function closestExisting(path: string): Promise<string> {
  let current = path;
  for (;;) {
    try {
      await lstat(current);
      return current;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
    }
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

/**
 * Where a dangling link points. The system follows a link before it applies the
 * `..` after it, but `resolve` drops `link/..` as text. So a target with `..`
 * has its folder resolved by the system. A missing folder throws: the system
 * cannot write through such a link either.
 */
async function linkTarget(link: string): Promise<string> {
  const folder = await realpath(dirname(link));
  const target = await readlink(link);
  if (!target.split(/[\\/]/).includes("..")) return resolve(folder, target);

  // Not `join`, which drops `link/..` as text too.
  const full = isAbsolute(target) ? target : `${folder}${sep}${target}`;
  return resolve(await realpath(dirname(full)), basename(full));
}

/**
 * Where a change to `path` would land: the real location of the closest part
 * of it that exists. A write through a dangling link creates the link's
 * target, so such a link is followed by hand to the folder that would hold
 * it. Returns undefined for links that loop. Any other error is thrown.
 */
async function resolveLanding(path: string): Promise<string | undefined> {
  let candidate = path;
  for (let hops = 0; hops < MAX_LINK_HOPS; hops++) {
    const existing = await closestExisting(candidate);
    try {
      return await realpath(existing);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ELOOP") return undefined;
      if (code !== "ENOENT") throw err;
    }
    // `existing` is a dangling link: continue from where it points.
    candidate = await linkTarget(existing);
  }
  return undefined;
}

/**
 * `--project` promises to change the current project only. The project's own
 * files decide where its fixed paths (`.claude/rules/context7.md`, `.cursor`,
 * `.agents/skills/...`) lead, and a checked-out repository can ship symbolic
 * links there. Refuses a path that resolves outside the project; a link that
 * stays inside it (for example `AGENTS.md` pointing to `CLAUDE.md`, present
 * or not) is fine.
 *
 * Call it through an agent target (`AgentTarget.checked` in setup/agents.ts),
 * which knows whether a path belongs to the project.
 */
export async function assertInsideProject(path: string, use: ProjectPathUse): Promise<void> {
  const root = await realpath(process.cwd());
  const landing = await resolveLanding(use === "delete" ? dirname(path) : path);

  if (landing === undefined) {
    throw new Error(
      `Refusing to change ${path}: its symbolic links point at each other. ` +
        "Remove the link and run the command again."
    );
  }

  if (!isInside(root, landing)) {
    throw new Error(
      `Refusing to change ${path}: it leads outside this project, to ${landing}. ` +
        "--project only changes files inside the current project. " +
        "Run the command where the link points, or remove the link and run it again."
    );
  }
}
