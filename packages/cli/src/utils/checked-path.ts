import { mkdir, rm, writeFile } from "fs/promises";
import { dirname } from "path";

import type { ProjectPathUse } from "./project-path.js";

declare const checkedFor: unique symbol;

/**
 * A path that may be changed in one way. Only `AgentTarget.checked(use)`
 * (setup/agents.ts) makes one, after the project check for that use. Setup and
 * remove code writes and deletes through the functions below and through
 * writers that take this type, so a path that skipped its check, or was
 * checked for the other use, does not compile. A lint rule keeps the raw `fs`
 * write functions out of that code.
 */
export type CheckedPath<Use extends ProjectPathUse> = string & { readonly [checkedFor]: Use };

/** Writes a text file, creating its folder first. */
export async function writeChecked(path: CheckedPath<"write">, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf-8");
}

/** Deletes a file or a link, or with `recursive` a folder. */
export async function removeChecked(
  path: CheckedPath<"delete">,
  options: { recursive?: boolean } = {}
): Promise<void> {
  await rm(path, options);
}
