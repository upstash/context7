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

function readTomlKey(line: string, index: number): { value: string; end: number } | undefined {
  try {
    if (line[index] === "'") return parseTomlLiteralString(line, index);
    if (line[index] === '"') return parseTomlBasicString(line, index);
  } catch {
    return undefined;
  }

  const start = index;
  while (index < line.length && TOML_BARE_KEY.test(line[index])) index++;
  return index === start ? undefined : { value: line.slice(start, index), end: index };
}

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
  start: number;
  bodyStart: number;
  end: number;
  path: string[];
  array: boolean;
}

function tomlTables(raw: string): TomlTable[] {
  const tables: TomlTable[] = [];
  const closers: string[] = [];
  let quote = "";
  let start = 0;
  while (start < raw.length) {
    const newline = raw.indexOf("\n", start);
    const end = newline === -1 ? raw.length : newline;
    const line = raw.slice(start, end);
    const next = Math.min(end + 1, raw.length);
    const trimmed = line.trimStart();
    const topLevel = !quote && closers.length === 0;
    if (topLevel && (!trimmed || trimmed.startsWith("#"))) {
      start = next;
      continue;
    }
    if (topLevel && trimmed.startsWith("[")) {
      const header = parseTomlTableHeader(line);
      if (!header) throw new Error("Cannot safely edit an invalid TOML table header");
      tables.push({ start, bodyStart: next, end: next, ...header });
    } else {
      // Bracketed lines inside multiline strings and arrays are values, not table headers.
      for (let i = 0; i < line.length; i++) {
        const char = line[i];
        if (quote) {
          if (char === "\\" && quote[0] === '"') {
            i++;
          } else if (line.startsWith(quote, i)) {
            i += quote.length - 1;
            if (quote.length === 3) {
              while (line[i + 1] === char) i++;
            }
            quote = "";
          }
        } else if (char === "#") {
          break;
        } else if (char === '"' || char === "'") {
          quote = line.startsWith(char.repeat(3), i) ? char.repeat(3) : char;
          i += quote.length - 1;
        } else if (char === "[" || char === "{") {
          closers.push(char === "[" ? "]" : "}");
        } else if (char === "]" || char === "}") {
          if (closers.pop() !== char) throw new Error("Unmatched TOML delimiter");
        }
      }
      if (quote.length === 1) throw new Error("Unterminated TOML string");
      if (tables.length) tables[tables.length - 1].end = next;
    }
    start = next;
  }
  if (quote || closers.length) throw new Error("Unterminated TOML value");
  return tables;
}

export function findTomlServerTable(raw: string, serverName: string) {
  const tables = tomlTables(raw);
  const index = tables.findIndex(
    ({ array, path }) =>
      !array && path.length === 2 && path[0] === "mcp_servers" && path[1] === serverName
  );
  if (index === -1) return undefined;

  const target = tables[index];
  let next = index + 1;
  while (next < tables.length) {
    const { path } = tables[next];
    if (path.length <= 2 || path[0] !== "mcp_servers" || path[1] !== serverName) break;
    next++;
  }
  return {
    start: target.start,
    bodyStart: target.bodyStart,
    bodyEnd: tables[index + 1]?.start ?? raw.length,
    sectionEnd: tables[next - 1].end,
  };
}

function findTomlServerArgs(
  raw: string,
  serverName: string
): { start: number; end: number; tokens: TomlStringToken[] } | null {
  const table = findTomlServerTable(raw, serverName);
  if (!table) return null;

  const body = raw.slice(table.bodyStart, table.bodyEnd);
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
