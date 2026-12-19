import { readFile } from "fs/promises";
import { STDIO_PACKAGE } from "./agents.js";
import { writeChecked, type CheckedPath } from "../utils/checked-path.js";

interface TomlStringToken {
  value: string;
  start: number;
  end: number;
}

const TOML_BASIC_ESCAPES: Readonly<Record<string, string>> = {
  b: "\b",
  t: "\t",
  n: "\n",
  f: "\f",
  r: "\r",
  '"': '"',
  "\\": "\\",
};

function skipTomlArrayTrivia(source: string, start: number): number {
  let index = start;
  while (index < source.length) {
    if (/\s/.test(source[index])) {
      index++;
      continue;
    }
    if (source[index] !== "#") break;
    while (index < source.length && source[index] !== "\n") index++;
  }
  return index;
}

function parseTomlBasicString(source: string, start: number): TomlStringToken {
  let value = "";
  let index = start + 1;
  while (index < source.length) {
    const char = source[index++];
    if (char === '"') return { value, start, end: index };
    if (char === "\n" || char === "\r") {
      throw new Error("Multiline strings are not supported in MCP args");
    }
    if (char !== "\\") {
      value += char;
      continue;
    }

    const escape = source[index++];
    if (Object.hasOwn(TOML_BASIC_ESCAPES, escape)) {
      value += TOML_BASIC_ESCAPES[escape];
      continue;
    }
    if (escape !== "u" && escape !== "U") {
      throw new Error(`Unsupported TOML escape \\${escape}`);
    }

    const width = escape === "u" ? 4 : 8;
    const hex = source.slice(index, index + width);
    if (!new RegExp(`^[0-9A-Fa-f]{${width}}$`).test(hex)) {
      throw new Error(`Invalid TOML Unicode escape \\${escape}${hex}`);
    }
    const codePoint = Number.parseInt(hex, 16);
    if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      throw new Error(`Invalid TOML Unicode code point U+${hex}`);
    }
    value += String.fromCodePoint(codePoint);
    index += width;
  }
  throw new Error("Unterminated TOML basic string in MCP args");
}

function parseTomlLiteralString(source: string, start: number): TomlStringToken {
  const endQuote = source.indexOf("'", start + 1);
  if (endQuote === -1) throw new Error("Unterminated TOML literal string in MCP args");
  const value = source.slice(start + 1, endQuote);
  if (value.includes("\n") || value.includes("\r")) {
    throw new Error("Multiline strings are not supported in MCP args");
  }
  return { value, start, end: endQuote + 1 };
}

function parseTomlStringArray(
  source: string,
  start: number
): { tokens: TomlStringToken[]; end: number } {
  if (source[start] !== "[") throw new Error("Expected a TOML array for MCP args");

  const tokens: TomlStringToken[] = [];
  let index = start + 1;
  while (index < source.length) {
    index = skipTomlArrayTrivia(source, index);
    if (source[index] === "]") return { tokens, end: index + 1 };

    const quote = source[index];
    if (quote !== '"' && quote !== "'") {
      throw new Error("MCP args must be a TOML array containing only strings");
    }
    if (source.slice(index, index + 3) === quote.repeat(3)) {
      throw new Error("Multiline strings are not supported in MCP args");
    }

    const token =
      quote === '"' ? parseTomlBasicString(source, index) : parseTomlLiteralString(source, index);
    tokens.push(token);
    index = skipTomlArrayTrivia(source, token.end);

    if (source[index] === ",") {
      index++;
      continue;
    }
    if (source[index] !== "]") {
      throw new Error("Expected a comma or closing bracket in MCP args");
    }
  }
  throw new Error("Unterminated TOML array in MCP args");
}

const TOML_BARE_KEY = /[A-Za-z0-9_-]/;

/** One key of a table header at `index`, unquoted, or undefined when it is not valid TOML. */
function readTomlKey(line: string, index: number): { value: string; end: number } | undefined {
  const quote = line[index];
  if (quote === "'") {
    const end = line.indexOf("'", index + 1);
    return end === -1 ? undefined : { value: line.slice(index + 1, end), end: end + 1 };
  }
  if (quote === '"') {
    let value = "";
    let cursor = index + 1;
    while (cursor < line.length) {
      const char = line[cursor++];
      if (char === '"') return { value, end: cursor };
      if (char !== "\\") {
        value += char;
        continue;
      }
      const escape = line[cursor++];
      if (escape === "u" || escape === "U") {
        const width = escape === "u" ? 4 : 8;
        const hex = line.slice(cursor, cursor + width);
        if (!new RegExp(`^[0-9A-Fa-f]{${width}}$`).test(hex)) return undefined;
        const codePoint = Number.parseInt(hex, 16);
        if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return undefined;
        value += String.fromCodePoint(codePoint);
        cursor += width;
      } else if (Object.hasOwn(TOML_BASIC_ESCAPES, escape)) {
        value += TOML_BASIC_ESCAPES[escape];
      } else {
        return undefined;
      }
    }
    return undefined;
  }

  const start = index;
  while (index < line.length && TOML_BARE_KEY.test(line[index])) index++;
  return index === start ? undefined : { value: line.slice(start, index), end: index };
}

/**
 * The key path of a TOML table header line (`[key.path]` or `[[key.path]]`), unquoted, or
 * undefined for any other line. Quoted keys, spaces around the dots and a trailing comment are
 * accepted; an unparsable header is not a table, which keeps a caller from editing past it.
 */
export function parseTomlTableHeader(line: string): { path: string[]; array: boolean } | undefined {
  if (line.endsWith("\r")) line = line.slice(0, -1);
  let index = 0;
  const skip = () => {
    while (index < line.length && /[ \t\uFEFF]/.test(line[index])) index++;
  };

  skip();
  if (line[index] !== "[") return undefined;
  index++;
  const array = line[index] === "[";
  if (array) index++;

  const path: string[] = [];
  for (;;) {
    skip();
    const key = readTomlKey(line, index);
    if (!key) return undefined;
    path.push(key.value);
    index = key.end;
    skip();
    if (line[index] !== ".") break;
    index++;
  }

  if (line[index] !== "]") return undefined;
  index++;
  if (array) {
    if (line[index] !== "]") return undefined;
    index++;
  }
  skip();
  if (index < line.length && line[index] !== "#") return undefined;
  return { path, array };
}

interface TomlTable {
  /** Offset of the start of the header's line. */
  start: number;
  /** Offset of the header line's newline, or of the end of the document. */
  end: number;
  path: string[];
  array: boolean;
}

/** Every table header of a TOML document, in order. */
function tomlTables(raw: string): TomlTable[] {
  const tables: TomlTable[] = [];
  let start = 0;
  while (start < raw.length) {
    const newline = raw.indexOf("\n", start);
    const end = newline === -1 ? raw.length : newline;
    const line = raw.slice(start, end).replace(/\r$/, "");
    const header = parseTomlTableHeader(line);
    if (header) tables.push({ start, end, ...header });
    start = end + 1;
  }
  return tables;
}

/**
 * Where the `[mcp_servers.<serverName>]` table of a TOML document is: the start of its line, the
 * start of its body and the start of the first following table that is not one of its subtables.
 * Undefined when the document has no such table. Quoted and spaced key spellings match, like
 * `patchTomlStdioApiKey`; a header inside a comment or an array of tables does not.
 */
export function findTomlServerTable(
  raw: string,
  serverName: string
): { start: number; bodyStart: number; sectionEnd: number } | undefined {
  const tables = tomlTables(raw);
  const target = tables.find(
    (table) =>
      !table.array &&
      table.path.length === 2 &&
      table.path[0] === "mcp_servers" &&
      table.path[1] === serverName
  );
  if (!target) return undefined;

  const next = tables.find(
    (table) =>
      table.start > target.start &&
      !(
        table.path.length > target.path.length &&
        target.path.every((key, index) => table.path[index] === key)
      )
  );

  return {
    start: target.start,
    bodyStart: target.end < raw.length ? target.end + 1 : raw.length,
    sectionEnd: next?.start ?? raw.length,
  };
}

function findTomlServerArgs(
  raw: string,
  serverName: string
): { start: number; end: number; tokens: TomlStringToken[] } | null {
  const table = findTomlServerTable(raw, serverName);
  if (!table) return null;

  const body = raw.slice(table.bodyStart, table.sectionEnd);
  const argsRe = /^[\t ]*(?:args|"args"|'args')[\t ]*=[\t ]*/gm;
  const args = argsRe.exec(body);
  if (!args) {
    throw new Error("Existing MCP server has no safely editable args array");
  }

  const start = table.bodyStart + args.index + args[0].length;
  const parsed = parseTomlStringArray(raw, start);
  return { start, end: parsed.end, tokens: parsed.tokens };
}

function withoutApiKey(args: string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--api-key") {
      index++;
      continue;
    }
    if (args[index].startsWith("--api-key=")) continue;
    result.push(args[index]);
  }
  return result;
}

function isContext7Package(arg: string): boolean {
  return arg === STDIO_PACKAGE || arg.startsWith(`${STDIO_PACKAGE}@`);
}

/**
 * Updates only the `args` value of an existing Context7 stdio TOML entry.
 * Every other byte in the config is preserved. Unsupported `args` syntax
 * throws instead of allowing setup to replace a configuration it cannot read.
 * Returns false only when the requested server table is absent.
 */
export async function patchTomlStdioApiKey(
  filePath: CheckedPath<"write">,
  serverName: string,
  apiKey: string | undefined
): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf-8");
  } catch {
    return false;
  }

  if (raw.includes('"""') || raw.includes("'''")) {
    throw new Error("TOML files containing multiline strings are not safely editable");
  }

  const range = findTomlServerArgs(raw, serverName);
  if (!range) return false;

  const args = range.tokens.map((token) => token.value);
  if (!args.some(isContext7Package)) {
    throw new Error(`Existing MCP args do not invoke ${STDIO_PACKAGE}`);
  }

  const apiKeyIndexes = args.flatMap((arg, index) => (arg === "--api-key" ? [index] : []));
  let content: string;
  const hasInlineApiKey = args.some((arg) => arg.startsWith("--api-key="));
  if (
    apiKey &&
    !hasInlineApiKey &&
    apiKeyIndexes.length === 1 &&
    apiKeyIndexes[0] + 1 < range.tokens.length
  ) {
    const valueToken = range.tokens[apiKeyIndexes[0] + 1];
    content = raw.slice(0, valueToken.start) + JSON.stringify(apiKey) + raw.slice(valueToken.end);
  } else {
    const patched = withoutApiKey(args);
    if (apiKey) patched.push("--api-key", apiKey);
    content = raw.slice(0, range.start) + JSON.stringify(patched) + raw.slice(range.end);
  }

  if (content !== raw) {
    await writeChecked(filePath, content);
  }
  return true;
}
