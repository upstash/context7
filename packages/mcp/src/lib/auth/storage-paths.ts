import * as os from "node:os";
import * as path from "node:path";

// Per the XDG Base Directory Spec, a relative (or empty) value must be ignored
// and the default used instead.
export function xdgBase(envVar: string, ...defaultSegments: string[]): string {
  const value = process.env[envVar];
  const base =
    value && path.isAbsolute(value) ? value : path.join(os.homedir(), ...defaultSegments);
  return path.join(base, "context7");
}

export function getConfigDir(): string {
  return xdgBase("XDG_CONFIG_HOME", ".config");
}
