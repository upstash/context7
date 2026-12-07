import { lstat, readlink, realpath } from "fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "path";

import type { Scope } from "../setup/agents.js";

/**
 * How a path is about to be changed. A write follows a symbolic link at the
 * path itself, so the path must resolve inside the project. A delete removes
 * the entry (a link, not what it points to), so only its folder must.
 */
export type ProjectPathUse = "write" | "delete";

/** A chain of links longer than this is treated as a loop. */
const MAX_LINK_HOPS = 40;

function isInside(root: string, path: string): boolean {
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
 * Where a change to `path` would land: the real location of the closest part
 * of it that exists. A write through a dangling link creates the link's
 * target, so such a link is followed by hand to the folder that would hold
 * it. Returns undefined when the links cannot be resolved (a loop).
 */
async function resolveLanding(path: string): Promise<string | undefined> {
  let candidate = path;
  for (let hops = 0; hops < MAX_LINK_HOPS; hops++) {
    const existing = await closestExisting(candidate);
    try {
      return await realpath(existing);
    } catch {
      let target: string;
      try {
        target = await readlink(existing);
        candidate = resolve(await realpath(dirname(existing)), target);
      } catch {
        return undefined;
      }
    }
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
 */
export async function assertInsideProject(
  path: string,
  use: ProjectPathUse = "write"
): Promise<void> {
  const root = await realpath(process.cwd());
  const landing = await resolveLanding(use === "delete" ? dirname(path) : path);

  if (landing === undefined) {
    throw new Error(
      `Refusing to change ${path}: its symbolic links cannot be resolved. ` +
        "Remove the link and run the command again."
    );
  }

  if (!isInside(root, landing)) {
    throw new Error(
      `Refusing to change ${path}: it leads outside this project, to ${landing}. ` +
        "Remove the symbolic link and run the command again."
    );
  }
}

/** The check for a setup or remove step: global paths are the user's own and are left alone. */
export async function assertScopedPath(
  scope: Scope,
  path: string,
  use: ProjectPathUse = "write"
): Promise<void> {
  if (scope === "project") await assertInsideProject(path, use);
}
