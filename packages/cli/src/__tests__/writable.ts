import type { CheckedPath } from "../utils/checked-path.js";

/**
 * Tests call the config writers on temp files they made themselves. The
 * commands get this type only from `AgentTarget.checked("write")`.
 */
export function writable(path: string): CheckedPath<"write"> {
  return path as CheckedPath<"write">;
}
