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

/** Replace the server and all its subtables, keeping unrelated TOML intact. */
export async function patchTomlStdioApiKey(
  filePath: CheckedPath<"write">,
  serverName: string,
  apiKey: string | undefined
): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }

  const expected = parseConfig(raw);
  const servers = expected.mcp_servers as TomlTable | undefined;
  const existing = servers?.[serverName] as TomlTable | undefined;
  if (!servers || existing === undefined) {
    // The append fallback locates tables by literal header. Never let it
    // overwrite a matching example inside a string or comment.
    if (raw.includes(`[mcp_servers.${serverName}]`)) {
      throw new Error("Cannot safely replace the Context7 TOML server");
    }
    return false;
  }
  const spec = stdioPackage(existing.args);
  if (
    !spec ||
    !Array.isArray(existing.args) ||
    !existing.args.every((arg) => typeof arg === "string")
  ) {
    throw new Error("Existing MCP server has no safely editable Context7 args array");
  }

  const args = stdioArgs(apiKey ? { mode: "api-key", apiKey } : { mode: "none" }, spec);
  servers[serverName] = Object.assign(Object.create(null), { command: "npx", args });
  const newline = raw.includes("\r\n") ? "\r\n" : "\n";
  const block = `[mcp_servers.${serverName}]${newline}command = "npx"${newline}args = ${JSON.stringify(args)}${newline}`;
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

  // A dotted key or unusual header could otherwise leave an env override behind.
  if (!inserted || !isDeepStrictEqual(parseConfig(content), expected)) {
    throw new Error("Cannot safely replace the Context7 TOML server");
  }
  if (content !== raw) {
    warnOnStdioReset(existing, { command: "npx", args });
    await writeChecked(filePath, content);
  }
  return true;
}
