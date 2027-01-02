import { readFile } from "fs/promises";
import { isDeepStrictEqual } from "util";
import { parse, TomlError, type TomlTable } from "smol-toml";
import { stdioArgs, stdioPackage, warnOnStdioReset } from "./agents.js";
import { writeChecked, type CheckedPath } from "../utils/checked-path.js";

function parseConfig(raw: string): TomlTable {
  try {
    return parse(raw.replace(/^\uFEFF/, ""), { integersAsBigInt: "asNeeded" });
  } catch (error) {
    // Parser messages include nearby config lines, which can contain credentials.
    if (error instanceof TomlError) {
      throw new Error(`Invalid TOML at line ${error.line}, column ${error.column}`);
    }
    throw new Error("Could not parse TOML configuration");
  }
}

const unsafeRewrite = "Cannot safely replace the Context7 TOML server";

function getServers(config: TomlTable): TomlTable {
  const servers = (config.mcp_servers ??= Object.create(null)) as TomlTable;
  if (!servers || typeof servers !== "object" || Array.isArray(servers))
    throw new Error(unsafeRewrite);
  return servers;
}

export function hasTomlServer(raw: string, serverName: string): boolean {
  const entry = getServers(parseConfig(raw))[serverName];
  return !!entry && typeof entry === "object" && !Array.isArray(entry);
}

function isServerHeader(section: string, serverName: string): boolean {
  const header = section.split("\n", 1)[0].trim();
  if (!header.startsWith("[")) return false;
  try {
    return hasTomlServer(header, serverName);
  } catch {
    // An array value can also start a line with a bracket.
    return false;
  }
}

function replaceServer(raw: string, serverName: string, block: string): string {
  let inserted = false;
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const content =
    bom +
    raw
      .slice(bom.length)
      .split(/(?=^[\t ]*\[)/m)
      .map((section) => {
        if (!isServerHeader(section, serverName)) return section;
        // Comments before the next header often describe that next table.
        const lines = section.split("\n");
        let end = lines.length;
        while (end > 0 && /^\s*(?:#.*)?\r?$/.test(lines[end - 1])) end--;
        const trailing = lines.slice(end).join("\n");
        if (inserted) return trailing;
        inserted = true;
        return block ? block + trailing : trailing.replace(/^(?:[ \t]*\r?\n)+/, "");
      })
      .join("");

  if (!inserted) throw new Error(unsafeRewrite);
  return content;
}

function renderServer(
  raw: string,
  serverName: string,
  exists: boolean,
  block: string,
  expected: TomlTable
): string {
  const newline = raw.includes("\r\n") ? "\r\n" : "\n";
  const replacement = block.replace(/\n/g, newline);
  const separator = !raw ? "" : raw.endsWith("\n") ? newline : newline + newline;
  const content = exists
    ? replaceServer(raw, serverName, replacement)
    : raw + separator + replacement;

  // Only the original file's parse errors have meaningful locations for the user.
  let actual: TomlTable;
  try {
    actual = parseConfig(content);
  } catch {
    throw new Error(unsafeRewrite);
  }
  // Removing the last server can also remove its implicit parent table.
  if (!block && actual.mcp_servers === undefined && !Object.keys(getServers(expected)).length)
    delete expected.mcp_servers;
  if (!isDeepStrictEqual(actual, expected)) throw new Error(unsafeRewrite);
  return content;
}

export function editTomlServer(raw: string, serverName: string, block?: string) {
  const expected = parseConfig(raw);
  const servers = getServers(expected);
  const existing = servers[serverName];
  if (existing === undefined && block === undefined) return { content: raw, alreadyExists: false };
  if (
    existing !== undefined &&
    (!existing || typeof existing !== "object" || Array.isArray(existing))
  )
    throw new Error(unsafeRewrite);

  if (block === undefined) {
    delete servers[serverName];
  } else {
    servers[serverName] = getServers(parseConfig(block))[serverName];
  }
  const alreadyExists = existing !== undefined;
  return {
    content: renderServer(raw, serverName, alreadyExists, block ?? "", expected),
    alreadyExists,
  };
}

/** Write a verified stdio server and return whether it replaced an existing one. */
export async function writeTomlStdioServer(
  filePath: CheckedPath<"write">,
  serverName: string,
  apiKey: string | undefined
): Promise<boolean> {
  let raw = "";
  try {
    raw = await readFile(filePath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const expected = parseConfig(raw);
  const servers = getServers(expected);
  const existing = servers[serverName] as TomlTable | undefined;
  const spec = stdioPackage(existing?.args);
  if (
    existing !== undefined &&
    (!spec ||
      !Array.isArray(existing.args) ||
      !existing.args.every((arg) => typeof arg === "string"))
  ) {
    throw new Error("Existing MCP server has no safely editable Context7 args array");
  }

  const args = stdioArgs(apiKey ? { mode: "api-key", apiKey } : { mode: "none" }, spec);
  servers[serverName] = Object.assign(Object.create(null), { command: "npx", args });
  const block = `[mcp_servers.${serverName}]\ncommand = "npx"\nargs = ${JSON.stringify(args)}\n`;
  const content = renderServer(raw, serverName, existing !== undefined, block, expected);
  if (content !== raw) {
    if (existing) warnOnStdioReset(existing, { command: "npx", args });
    await writeChecked(filePath, content);
  }
  return existing !== undefined;
}
