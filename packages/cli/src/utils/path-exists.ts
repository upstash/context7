import { access, lstat } from "fs/promises";

/**
 * True when the path can be reached, following symbolic links. Every error
 * reads as "not there". Use it to detect what an agent or a project has.
 */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when something is at the path itself: a symbolic link counts, whatever
 * it points to. Only "nothing there" is false; other errors are thrown. Use it
 * before a delete, which removes the entry and not what it points to.
 */
export async function entryExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}
