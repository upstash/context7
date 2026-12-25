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

function replaceServer(raw: string, serverName: string, block: string): string {
  const escapedName = serverName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const target = new RegExp(
    `^[\\t ]*\\[[\\t ]*(?:mcp_servers|"mcp_servers"|'mcp_servers')[\\t ]*\\.[\\t ]*(?:${escapedName}|"${escapedName}"|'${escapedName}')[\\t ]*[.\\]]`
  );
  let inserted = false;
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const content =
    bom +
    raw
      .slice(bom.length)
      .split(/(?=^[\t ]*\[)/m)
      .map((section) => {
        if (!target.test(section)) return section;
        // Comments before the next header often describe that next table.
        const lines = section.split("\n");
        let end = lines.length;
        while (end > 0 && /^\s*(?:#.*)?\r?$/.test(lines[end - 1])) end--;
        const trailing = lines.slice(end).join("\n");
        if (inserted) return trailing;
        inserted = true;
        return block + trailing;
      })
      .join("");

  if (!inserted) throw new Error(unsafeRewrite);
  return content;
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
  const servers = (expected.mcp_servers ??= Object.create(null)) as TomlTable;
  if (!servers || typeof servers !== "object" || Array.isArray(servers))
    throw new Error(unsafeRewrite);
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
  const newline = raw.includes("\r\n") ? "\r\n" : "\n";
  const block = `[mcp_servers.${serverName}]${newline}command = "npx"${newline}args = ${JSON.stringify(args)}${newline}`;
  // A header in a comment or example is not a server. Append after the original text.
  const separator = !raw ? "" : raw.endsWith("\n") ? newline : newline + newline;
  const content =
    existing === undefined ? raw + separator + block : replaceServer(raw, serverName, block);

  // Only the original file's parse errors have meaningful locations for the user.
  let actual: TomlTable;
  try {
    actual = parseConfig(content);
  } catch {
    throw new Error(unsafeRewrite);
  }
  if (!isDeepStrictEqual(actual, expected)) throw new Error(unsafeRewrite);
  if (content !== raw) {
    if (existing) warnOnStdioReset(existing, { command: "npx", args });
    await writeChecked(filePath, content);
  }
  return existing !== undefined;
}

export interface TomlTableSpan {
  /** Start of the header line, after any BOM. */
  headerStart: number;
  /** Start of the line after the header. */
  bodyStart: number;
  /** Start of the next table header of any kind, or the end of the file. */
  bodyEnd: number;
  /** Like bodyEnd, but steps over `[mcp_servers.<name>.*]` sub-tables. */
  blockEnd: number;
}

/** Finds the `[mcp_servers.<name>]` header on a real header line (not a comment). */
export function findTomlTable(raw: string, serverName: string): TomlTableSpan | null {
  const escapedName = serverName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const prefix = `\\[[\\t ]*(?:mcp_servers|"mcp_servers"|'mcp_servers')[\\t ]*\\.[\\t ]*(?:${escapedName}|"${escapedName}"|'${escapedName}')[\\t ]*`;
  const headerRe = new RegExp(`^(\\uFEFF?)[\\t ]*${prefix}\\][\\t ]*(?:#.*)?\\r?$`, "m");
  const subTableRe = new RegExp(`^[\\uFEFF\\t ]*${prefix}\\.`);
  const header = headerRe.exec(raw);
  if (!header) return null;

  const headerStart = header.index + header[1].length;
  const newline = raw.indexOf("\n", header.index + header[0].length);
  const bodyStart = newline === -1 ? raw.length : newline + 1;

  // Only a dotted key between the brackets is a header, so `["a", "b"]` inside a multi-line array is not.
  const key = `(?:[A-Za-z0-9_-]+|"[^"\\r\\n]*"|'[^'\\r\\n]*')`;
  const nextHeaderRe = new RegExp(
    `^[\\t ]*\\[\\[?[\\t ]*${key}(?:[\\t ]*\\.[\\t ]*${key})*[\\t ]*\\]\\]?[\\t ]*(?:#.*)?\\r?$`,
    "gm"
  );
  nextHeaderRe.lastIndex = bodyStart;
  let bodyEnd = -1;
  let next: RegExpExecArray | null;
  while ((next = nextHeaderRe.exec(raw)) !== null) {
    if (bodyEnd === -1) bodyEnd = next.index;
    if (!subTableRe.test(next[0])) return { headerStart, bodyStart, bodyEnd, blockEnd: next.index };
  }
  return {
    headerStart,
    bodyStart,
    bodyEnd: bodyEnd === -1 ? raw.length : bodyEnd,
    blockEnd: raw.length,
  };
}

/** Replaces the table and its sub-tables with `block` (empty to remove), keeping the rest of the file. */
export function spliceTomlTable(raw: string, table: TomlTableSpan, block: string): string {
  const head = raw.slice(0, table.headerStart).replace(/\n+$/, "");
  const tail = raw.slice(table.blockEnd).replace(/^\n+/, "");
  const bom = head === "\uFEFF" ? head : "";
  const out = bom + [bom ? "" : head, block.replace(/\n+$/, ""), tail].filter(Boolean).join("\n\n");
  if (!block && out === bom) return "";
  return out.endsWith("\n") ? out : `${out}\n`;
}
