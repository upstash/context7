// The /v2/code API writes its hints ("Next:" lines, corrections) in its own terms: operations
// and request fields. Agents that run `ctx7 code` copied them as they were, for example
// `read: src/a.ts#L10-L40` as a grep pattern. This rewrites the hints into `ctx7 code` commands
// and flags, as the MCP server does for its tools.

const SOURCE_BLOCK = /(<library-source>[\s\S]*?<\/library-source>)/;

/** A shell argument in single quotes. */
const quoted = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** `name` as a word of its own, not inside a path, file name or quoted string. */
const word = (name: string) => new RegExp(`(?<![\\w./"-])${name}(?![\\w./"-])`, "g");

function rewriteHintText(text: string, command: string): string {
  const read = (target: string) => `${command} --op read --path ${quoted(target)}`;
  return (
    text
      .replace(/^(Next: .*)$/gm, (line) =>
        line
          // A path may hold spaces; it ends at the next " | " hint or the end of the line.
          .replace(/\bread: (.+?)(?= \| |$)/g, (_m, target: string) => `read: ${read(target)}`)
          .replace(/call again with offset (\d+)/g, "run again with --offset $1")
          .replace(/call again with output_mode "count"/g, "run again with -c")
      )
      .replace(/Use operation "list" to see the files\./g, "List the files with --op list.")
      .replace(
        /Use operation "read" with path to read files\./g,
        "Read files with --op read --path <file>."
      )
      .replace(/pass its path in path \(for example/g, "pass its path in --path (for example")
      .replace(/operation "(grep|read|list|definition|references|outline|search)"/g, "--op $1")
      .replace(/set path to/g, "set --path to")
      // The API's field names, as flags. Only a free-standing word: not part of a path or file
      // name, or a quoted pattern or path.
      .replace(/(?<![\w./"-])fixed_strings: true\b/g, "-F")
      .replace(/(?<![\w./"-])ignore_case: true\b/g, "-i")
      .replace(word("fixed_strings"), "-F")
      .replace(word("ignore_case"), "-i")
  );
}

/**
 * Rewrites the hints of a /v2/code text answer into `ctx7 code` commands and flags. Library
 * source between <library-source> tags is left as it is.
 */
export function rewriteCodeHints(text: string, libraryId: string, tag?: string): string {
  const command = `ctx7 code ${libraryId}${tag ? ` --tag ${quoted(tag)}` : ""}`;
  return text
    .split(SOURCE_BLOCK)
    .map((part) => (part.startsWith("<library-source>") ? part : rewriteHintText(part, command)))
    .join("");
}
