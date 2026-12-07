import { lstat, realpath } from "fs/promises";
import { dirname, isAbsolute, relative, sep } from "path";

type Scope = "global" | "project";

/**
 * How a path is about to be changed. A write follows a symbolic link at the
 * path itself, so the path must resolve inside the project. A delete removes
 * the entry (a link, not what it points to), so only its folder must.
 */
export type ProjectPathUse = "write" | "delete";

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
 * `--project` promises to change the current project only. The project's own
 * files decide where its fixed paths (`.claude/rules/context7.md`, `.cursor`,
 * `.agents/skills/...`) lead, and a checked-out repository can ship symbolic
 * links there. Refuses a path that resolves outside the project; a link that
 * stays inside it (for example `AGENTS.md` pointing to `CLAUDE.md`) is fine.
 */
export async function assertInsideProject(
  path: string,
  use: ProjectPathUse = "write"
): Promise<void> {
  const root = await realpath(process.cwd());
  const existing = await closestExisting(use === "delete" ? dirname(path) : path);

  let resolved: string;
  try {
    resolved = await realpath(existing);
  } catch {
    throw new Error(
      `Refusing to change ${path}: ${existing} is a symbolic link that cannot be resolved. ` +
        "Remove the link and run the command again."
    );
  }

  if (!isInside(root, resolved)) {
    throw new Error(
      `Refusing to change ${path}: it leads outside this project, to ${resolved}. ` +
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
