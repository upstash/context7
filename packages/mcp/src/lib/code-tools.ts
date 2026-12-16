import type { CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { behaviorGuidance } from "./code-navigation.js";
import { registerNavigationTools } from "./code-navigation-tools.js";
import { fetchLibraryCode, fetchLibraryDiff } from "./api.js";
import { clientDeclaresTasks, createCodeTask, registerCodeTaskHandlers } from "./code-task.js";
import { maybeElicitAuthSignIn } from "./auth/auth-prompt.js";
import { recordToolCallTelemetry } from "./auth-lifecycle-telemetry.js";
import { aliasArgs, type AliasMap } from "./tool-args.js";
import {
  ANNOTATIONS,
  THIRD_PARTY,
  LIBRARY_ALIASES,
  VERSION_KEYS,
  versionAliases,
  withoutEmptyStrings,
  HEAD_LIMIT_ALIASES,
  libraryFields,
  repoTarget,
  clampNumbers,
  bounded,
} from "./code-tool-args.js";
import {
  DIFF_CODE_TOOL,
  FIND_SYMBOL_TOOL,
  GET_UPGRADE_GUIDE_TOOL,
  GLOB_CODE_TOOL,
  GREP_CODE_TOOL,
  READ_CODE_TOOL,
  NAVIGATION_TOOLS,
  type CodeTool,
  type SourceMode,
  type NavigationOperation,
} from "./tool-names.js";
import {
  CODE_OUTPUT_MODES,
  DIFF_SCOPES,
  DIFF_VIEWS,
  type ClientContext,
  type CodeRequest,
  type ContextResponse,
  type DiffRequest,
} from "./types.js";

// The source code tools. They follow the parameters of the Grep, Glob and Read tools that coding
// agents already have, so agents use them like their own tools, on a repository's source at one
// version. find-symbol adds a lookup by symbol name. All four call GET /v2/code. diff-code, a tool
// of its own, compares two versions with GET /v2/code/diff.

/**
 * Added to the server instructions with the code tools on. Clients such as Claude Code load MCP
 * tools on demand and show the agent only their names and these instructions, so without it the
 * agent searches the user's project for a library's code first.
 */
export const CODE_TOOLS_INSTRUCTIONS = `When the docs do not answer an exact question about a library (a signature or type, a default value, an option name, where an error message comes from, or how something works inside), read the repository's source with '${GREP_CODE_TOOL}', '${GLOB_CODE_TOOL}', '${READ_CODE_TOOL}' and '${FIND_SYMBOL_TOOL}'. They work like your own Grep, Glob and Read tools, but on the repository's source at one version, so use them when the repository's source is not in the user's project. Pass the GitHub repository in 'repo' ('owner/repo'): any public GitHub repository works, or a library ID from 'resolve-library-id' (one marked "Source code"). Pass the version's git tag in 'version'. If a tool says the source is being indexed, do not wait for it: answer from 'query-docs'.`;

/** The most lines one read returns (the API's limit). */
export const MAX_READ_LINES = 200;

/** ripgrep --type names, as globs: the API has no type filter. */
export const TYPE_GLOBS: Record<string, string[]> = {
  js: ["*.js", "*.jsx", "*.mjs", "*.cjs"],
  ts: ["*.ts", "*.tsx", "*.mts", "*.cts"],
  py: ["*.py", "*.pyi"],
  go: ["*.go"],
  rust: ["*.rs"],
  java: ["*.java"],
  kotlin: ["*.kt", "*.kts"],
  c: ["*.c", "*.h"],
  cpp: ["*.c", "*.cc", "*.cpp", "*.cxx", "*.h", "*.hh", "*.hpp"],
  csharp: ["*.cs"],
  ruby: ["*.rb"],
  php: ["*.php"],
  swift: ["*.swift"],
  md: ["*.md", "*.mdx"],
  json: ["*.json"],
  yaml: ["*.yml", "*.yaml"],
};
const TYPE_ALIASES: Record<string, string> = {
  rs: "rust",
  cs: "csharp",
  rb: "ruby",
  kt: "kotlin",
  "c++": "cpp",
  python: "py",
  typescript: "ts",
  javascript: "js",
  golang: "go",
};

export const QUERY_NOT_A_PATTERN = `${GREP_CODE_TOOL} has no "query" argument. Pass "pattern": a regex matched within one line of the source, not a question or a list of keywords. Search one identifier or one exact phrase, e.g. "isValidScope", and join alternatives with |, e.g. "createClient|createServer". For an exact phrase with spaces, also set -F. For a how-to question, use query-docs.`;

/**
 * Agents send a docs-style "query" by habit. One token, a phrase with -F or a behavior question works as a
 * pattern. Several words would be grepped as one regex and match nothing, so the tool answers
 * with a correction instead.
 */
function queryAsPattern(
  args: unknown,
  ctx: z.core.$RefinementCtx,
  behaviorEnabled: boolean
): unknown {
  if (!args || typeof args !== "object") return args;
  const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
  if (out.behavior === true && !behaviorEnabled) {
    ctx.addIssue({
      code: "custom",
      message: "Behavior search is unavailable. Use a regex in pattern.",
      input: true,
      path: ["behavior"],
    });
    return z.NEVER;
  }
  if (!("query" in out)) return out;
  const query = out.query;
  delete out.query;
  if ("pattern" in out) return out;
  if (
    typeof query === "string" &&
    (!/\s/.test(query.trim()) || out["-F"] === true || out.behavior === true)
  ) {
    out.pattern = query.trim();
    return out;
  }
  ctx.addIssue({ code: "custom", message: QUERY_NOT_A_PATTERN, input: query, path: ["query"] });
  return out;
}

/** The read-code call for a file with an optional `#La-Lb` range. */
function readCall(target: string): string {
  const m = /^(.*?)#L(\d+)(?:-L?(\d+))?$/.exec(target);
  if (!m) return `${READ_CODE_TOOL} with file_path ${JSON.stringify(target)}`;
  const start = Number(m[2]);
  const end = m[3] ? Number(m[3]) : start;
  return `${READ_CODE_TOOL} with file_path ${JSON.stringify(m[1])}, offset ${start}, limit ${end - start + 1}`;
}

/** `name` as a word of its own, not inside a path, file name or quoted string. */
const word = (name: string) => new RegExp(`(?<![\\w./"-])${name}(?![\\w./"-])`, "g");

/** Rewrites one stretch of the API's own text, which names operations and fields, into these tools. */
function rewriteHintText(text: string): string {
  return (
    text
      .replace(/^(Next: .*)$/gm, (line) =>
        // A path may hold spaces; it ends at the next " | " hint or the end of the line.
        line.replace(/\bread: (.+?)(?= \| |$)/g, (_m, target: string) => readCall(target))
      )
      .replace(
        /Read the file with operation "read" and path "([^"]+)" \(ctx7 code: --op read --path [^)]+\)/g,
        (_m, target: string) => `Read the file: ${readCall(target)}`
      )
      .replace(/query-code operation "read" (?:with|and) path "([^"]+)"/g, (_m, target: string) =>
        readCall(target)
      )
      .replace(/Use query-code for now\./g, `Use ${GREP_CODE_TOOL} or ${READ_CODE_TOOL} for now.`)
      .replace(/Use operation "list" to see the files\./g, `Find the files with ${GLOB_CODE_TOOL}.`)
      .replace(
        /Use operation "read" with path to read files\./g,
        `Read files with ${READ_CODE_TOOL}.`
      )
      .replace(
        /pass its path in path \(for example/g,
        `pass its file_path to ${READ_CODE_TOOL} (for example`
      )
      .replace(/operation "read"/g, READ_CODE_TOOL)
      .replace(/operation "grep"/g, GREP_CODE_TOOL)
      .replace(/operation "list"/g, GLOB_CODE_TOOL)
      .replace(
        /operation "(definition|references|implementations|outline)"/g,
        `${FIND_SYMBOL_TOOL} with operation "$1"`
      )
      // The API's field and tool names, as these tools name them. Only a free-standing word: not
      // part of a path or file name, or a quoted pattern or path.
      .replace(word("fixed_strings"), "-F")
      .replace(word("ignore_case"), "-i")
      .replace(word("query-code"), GREP_CODE_TOOL)
  );
}

const SOURCE_BLOCK = /(<library-source>[\s\S]*?<\/library-source>)/;

/**
 * Rewrites the hints of a /v2/code answer ("Next:" lines, corrections) into calls of these
 * tools. Library source between <library-source> tags is left as it is.
 */
export function rewriteCodeHints(text: string): string {
  return text
    .split(SOURCE_BLOCK)
    .map((part) => (part.startsWith("<library-source>") ? part : rewriteHintText(part)))
    .join("");
}

const READ_ALIASES = {
  ...LIBRARY_ALIASES,
  file_path: ["path", "filePath", "file", "filename"],
};

const GREP_ALIASES = {
  ...LIBRARY_ALIASES,
  path: ["file_path", "filePath"],
  // Not "question" or "query": a plain-language question is not a pattern (see queryAsPattern).
  pattern: ["regex", "symbol"],
  "-i": ["ignore_case", "ignoreCase", "case_insensitive"],
  "-F": ["fixed_strings", "fixedStrings", "literal", "F"],
  "-C": ["context", "context_lines"],
  "-A": ["after_context"],
  "-B": ["before_context"],
  "-w": ["word_regexp", "whole_word"],
  output_mode: ["outputMode"],
  head_limit: HEAD_LIMIT_ALIASES,
};

// Match the service's two supported range spellings, including a lone start.
const LINE_RANGE = /^([^#]*?)(?:#L(\d+)(?:-L?(\d+))?|:(\d+)(?:-(\d+))?)$/;

// The API reads whole lines. Keep line numbers from copied editor and GitHub links.
function sourcePath(raw: string) {
  const path = raw.trim();
  const columns = path.match(/^([^#]+)#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/);
  if (columns && !LINE_RANGE.test(path)) {
    const [, file, start, end] = columns;
    return {
      path: file + "#L" + start + (end ? "-L" + end : ""),
      notice: "Reading whole lines without column positions.",
    };
  }
  const editor = path.match(/^([^#]+):(\d+):\d+$/);
  if (editor)
    return {
      path: editor[1] + "#L" + editor[2],
      notice: "Reading whole lines without column positions.",
    };
  const hash = path.indexOf("#");
  if (hash >= 0 && !/^#L\d/.test(path.slice(hash)))
    return { path: path.slice(0, hash), notice: "Ignored a non-line fragment in the file path." };
  return { path, notice: "" };
}

// Validate before aliasArgs picks the first spelling and the schema strips unknown keys.
function sourceArgs(raw: unknown, ctx: z.core.$RefinementCtx, pathKey: "path" | "file_path") {
  const aliases: AliasMap = pathKey === "path" ? GREP_ALIASES : READ_ALIASES;
  const fields = pathKey === "path" ? ["version", pathKey, "-F", "-w", "-i"] : ["version", pathKey];
  if (!raw || typeof raw !== "object") return raw;
  const args = withoutEmptyStrings(raw, [...VERSION_KEYS, pathKey, ...aliases[pathKey]]) as Record<
    string,
    unknown
  >;
  for (const field of fields) {
    const keys = [field, ...aliases[field]].filter((key) => Object.hasOwn(args, key));
    const first = keys[0];
    for (const key of keys) {
      const value = args[key];
      if (typeof value === "string" && !value.trim()) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "Remove the empty " + key + " or supply a value.",
        });
      } else if (value !== args[first]) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `Conflicting ${first} and ${key}. Pass only ${field}.`,
        });
      }
    }
  }
  const mapped = aliasArgs(aliases)(args) as Record<string, unknown>;
  const path = mapped[pathKey];
  if (typeof path === "string") {
    const normalized = sourcePath(path).path;
    const range = LINE_RANGE.exec(normalized);
    if (normalized.includes("#") && !range)
      ctx.addIssue({
        code: "custom",
        path: [pathKey],
        message: "Use a file and a line range such as src/a.ts#L10-L20.",
      });
    if (
      (range || path.includes("#")) &&
      !(range?.[1] ?? normalized).split("/").some((part) => part.trim() && part.trim() !== ".")
    )
      ctx.addIssue({
        code: "custom",
        path: [pathKey],
        message: "Supply a file before the line range.",
      });
  }
  return mapped;
}

const grepSchema = z.object({
  ...libraryFields,
  pattern: z.string().max(1000).describe("The regular expression to search for in file contents"),
  path: z
    .string()
    .max(500)
    .optional()
    .describe(
      "A folder or file of the library to search in, relative to its repository root (not a path in the user's project). Default: the whole repository."
    ),
  glob: z
    .string()
    .max(200)
    .optional()
    .describe(
      'Glob to filter files (e.g. "*.js", "*.{ts,tsx}", "!**/test/**") - maps to rg --glob'
    ),
  type: z
    .string()
    .max(20)
    .optional()
    .describe("File type to search (rg --type), e.g. js, ts, py, go, rust, java, c, cpp"),
  output_mode: z
    .enum(CODE_OUTPUT_MODES)
    .optional()
    .describe(
      'Output mode: "content" shows matching lines (default), "files_with_matches" shows file paths, "count" shows match counts.'
    ),
  "-A": bounded(0, 10).describe("Lines to show after each match (rg -A). Content mode only."),
  "-B": bounded(0, 10).describe("Lines to show before each match (rg -B). Content mode only."),
  "-C": bounded(0, 10).describe(
    "Lines to show before and after each match (rg -C). Content mode only."
  ),
  "-i": z.boolean().optional().describe("Case-insensitive search (rg -i)"),
  "-n": z.boolean().optional().describe("Show line numbers (always on)"),
  "-F": z
    .boolean()
    .optional()
    .describe("Treat the pattern as plain text (rg -F), e.g. for error messages"),
  "-w": z.boolean().optional().describe("Match whole words only (rg -w)"),
  multiline: z
    .boolean()
    .optional()
    .describe("Let patterns span lines and . match newlines (rg -U --multiline-dotall)"),
  head_limit: bounded(1, 500).describe(
    "Return only the first N results. Default: 20. At most 100 lines in content mode."
  ),
  offset: bounded(0, 10_000).describe("Skip the first N results, for the next page."),
});

const behaviorSchema = grepSchema.extend({
  pattern: grepSchema.shape.pattern.describe("A regex, or a source question when behavior is true"),
  behavior: z
    .boolean()
    .optional()
    .describe(
      "Rank excerpts by the words in a question. Narrow with path, glob or type. Omit grep flags."
    ),
  head_limit: grepSchema.shape.head_limit.describe(
    "Return the first N results. Defaults to 20 lines (maximum 100) or 3 behavior excerpts (maximum 5)."
  ),
});

const globSchema = z.object({
  ...libraryFields,
  pattern: z
    .string()
    .max(200)
    .optional()
    .describe('The glob pattern to match file paths against, e.g. "**/*client*.ts"'),
  path: z
    .string()
    .max(500)
    .optional()
    .describe(
      "The folder to search in, relative to the repository root. Default: the whole repository."
    ),
  head_limit: bounded(1, 500).describe("Return only the first N paths. Default: 100."),
  offset: bounded(0, 10_000).describe("Skip the first N paths, for the next page."),
});

const readSchema = z.object({
  ...libraryFields,
  file_path: z
    .string()
    .max(500)
    .describe(
      'The file to read, relative to the repository root, e.g. "src/client.ts" (not a path in the user\'s project)'
    ),
  offset: bounded(1, 10_000_000).describe("The line number to start reading from (1-based)"),
  limit: bounded(1, 10_000).describe(`The number of lines to read (at most ${MAX_READ_LINES})`),
});

const SYMBOL_OPERATIONS = ["definition", "references", "outline"] as const;

const symbolSchema = z.object({
  ...libraryFields,
  operation: z
    .enum(SYMBOL_OPERATIONS)
    .default("definition")
    .describe("The navigation to perform. Default: definition."),
  symbol: z
    .string()
    .max(500)
    .optional()
    .describe(
      "The symbol, for definition and references, e.g. 'createClient', 'Client.send' or 'tokio::time::timeout'"
    ),
  path: z
    .string()
    .max(500)
    .optional()
    .describe(
      "For outline, a file or folder. For definition, a folder or file. For references, a declaration or use file (optionally with '#L40'). Use scope to filter references."
    ),
  at: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe(
      "Use site or declaration, e.g. src/a.ts#L40. For definition or references. Replaces path."
    ),
  scope: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe("Only return references in this file or folder. Can be combined with at."),
  target: z
    .string()
    .regex(/^[a-f0-9]{16}\.[a-f0-9]{16}$/)
    .optional()
    .describe(
      "References only. Reuse the reference target with the bare symbol and same version. Omit at and path."
    ),
  glob: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Filter references by file glob, e.g. "!**/*.test.ts".'),
  output_mode: z
    .enum(CODE_OUTPUT_MODES)
    .optional()
    .describe(
      "References only. Compiler results support content, files_with_matches and count. Name matches always return lines."
    ),
  head_limit: bounded(1, 500).describe(
    "Return only the first N results. Resolved reference content pages are capped at 100."
  ),
  offset: bounded(0, 10_000).describe("Skip the first N results, for the next page."),
});

const implementationsSchema = symbolSchema.extend({
  operation: z
    .enum([...SYMBOL_OPERATIONS, "implementations"])
    .default("definition")
    .describe("The navigation to perform. Default: definition."),
  symbol: symbolSchema.shape.symbol.describe(
    "The symbol for definition, references or implementations, e.g. 'Client.send'"
  ),
  path: symbolSchema.shape.path.describe(
    "For outline, a file or folder. For definition or implementations, a folder or file. For references, a declaration or use file (optionally with '#L40'). Use scope to filter references."
  ),
});

/** diff-code's number ranges, as the diff API takes them. */
const DIFF_LIMITS = { head_limit: [1, 500], offset: [0, 100_000] } as const;

const DIFF_VERSIONS = versionAliases("to", "toVersion", "newVersion");

const diffSchema = z.object({
  repo: libraryFields.repo,
  base: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe(
      "The older version: a git tag of the repository, e.g. 'v3.22.0', or a commit from a result header. A tag is indexed on first use."
    ),
  version: z
    .string()
    .max(200)
    .optional()
    .describe(
      "The newer version, as a git tag, e.g. 'v3.23.0'. Default: the version the latest docs describe, or the default branch head for a repository without Context7 docs."
    ),
  view: z
    .enum(DIFF_VIEWS)
    .optional()
    .describe(
      'What to show: "api" changed symbols (default), "name-status" or "stat" changed files (git diff --name-status / --stat), "patch" the unified diff.'
    ),
  symbol: z
    .string()
    .max(300)
    .optional()
    .describe(
      'Only this symbol and its members, e.g. \'ZodString.email\'. With view "api" or "patch".'
    ),
  grep: z
    .string()
    .max(300)
    .optional()
    .describe(
      "A regex (RE2) that keeps only changes whose added or removed lines match, e.g. '@deprecated'."
    ),
  path: z
    .string()
    .max(500)
    .optional()
    .describe("A folder or file of the library, relative to its repository root."),
  glob: z
    .string()
    .max(200)
    .optional()
    .describe('Glob to filter files (e.g. "*.d.ts", "!**/test/**")'),
  scope: z
    .enum(DIFF_SCOPES)
    .optional()
    .describe(
      '"package" (default): only the library\'s package folder, without tests, examples and docs. "repo": the whole repository.'
    ),
  only_breaking: z
    .boolean()
    .optional()
    .describe('With view "api": only the possibly breaking changes.'),
  head_limit: bounded(...DIFF_LIMITS.head_limit).describe(
    "Return only the first N symbols, files or hunks. Default: 50."
  ),
  offset: bounded(...DIFF_LIMITS.offset).describe("Skip the first N results, for the next page."),
});

/** Maps diff-code's arguments to a /v2/code/diff request. */
export function diffRequest(input: z.infer<typeof diffSchema>): DiffRequest {
  const { libraryId, version } = repoTarget(input.repo, input.version);
  return {
    libraryId,
    base: input.base,
    version,
    view: input.view,
    symbol: input.symbol,
    grep: input.grep,
    path: input.path,
    glob: input.glob,
    scope: input.scope,
    only_breaking: input.only_breaking,
    head_limit: input.head_limit,
    offset: input.offset,
  };
}

/** Maps grep-code's arguments to a /v2/code request, or a usage error for the agent. */
export function grepRequest(input: z.infer<typeof behaviorSchema>): CodeRequest | string {
  const typeName = input.type
    ? (TYPE_ALIASES[input.type.toLowerCase()] ?? input.type.toLowerCase())
    : undefined;
  const typeGlobs = typeName ? TYPE_GLOBS[typeName] : undefined;
  if (input.type && !typeGlobs)
    return `Unknown type "${input.type}". Use one of: ${Object.keys(TYPE_GLOBS).join(", ")}, or a glob.`;
  // The API ORs include globs, so a type would widen an include glob, not narrow it.
  if (typeGlobs && input.glob?.split("\n").some((g) => g && !g.startsWith("!")))
    return `Pass glob or type, not both: put the file type into the glob, e.g. "src/**/*.ts".`;
  const glob = [...(input.glob ? [input.glob] : []), ...(typeGlobs ?? [])];
  const scope = {
    ...repoTarget(input.repo, input.version),
    pattern: input.pattern,
    path: input.path,
    ...(glob.length ? { glob } : {}),
    offset: input.offset,
  };
  if (input.behavior) {
    if (
      input["-F"] ||
      input["-w"] ||
      input["-i"] ||
      input.multiline ||
      input["-A"] ||
      input["-B"] ||
      input["-C"] ||
      (input.output_mode && input.output_mode !== "content")
    )
      return "Behavior search returns ranked source excerpts. Remove grep flags and use content mode.";
    return {
      ...scope,
      operation: "behavior",
      head_limit: input.head_limit === undefined ? undefined : Math.min(5, input.head_limit),
    };
  }
  return {
    ...scope,
    operation: "grep",
    output_mode: input.output_mode,
    after_context: input["-A"],
    before_context: input["-B"],
    context: input["-C"],
    ignore_case: input["-i"],
    fixed_strings: input["-F"],
    word_regexp: input["-w"],
    ...(input.multiline ? { multiline: true, multiline_dotall: true } : {}),
    head_limit: input.head_limit,
  };
}

export function globRequest(input: z.infer<typeof globSchema>): CodeRequest {
  return {
    ...repoTarget(input.repo, input.version),
    operation: "list",
    path: input.path,
    ...(input.pattern ? { glob: [input.pattern] } : {}),
    head_limit: input.head_limit,
    offset: input.offset,
  };
}

function readRequest(
  input: z.infer<typeof readSchema>
): { request: CodeRequest; notice: string } | string {
  const normalized = sourcePath(input.file_path);
  let path = normalized.path;
  const range = LINE_RANGE.exec(path);
  const start = range ? Number(range[2] ?? range[4]) : (input.offset ?? 1);
  const end = range?.[3] ?? range?.[5];
  if (range) {
    if (
      !Number.isSafeInteger(start) ||
      start < 1 ||
      (end && (!Number.isSafeInteger(Number(end)) || Number(end) < start))
    )
      return "Use a positive ascending line range in file_path.";
    // Clients commonly send the default offset 1 along with a pasted range.
    if (input.offset !== undefined && input.offset !== 1 && input.offset !== start)
      return "Conflicting file_path and offset. Pass one starting line.";
    if (end && input.limit !== undefined && input.limit !== Number(end) - start + 1)
      return "Conflicting file_path and limit. Pass a range or a line count.";
  }
  if (!end && (input.limit !== undefined || (!range && input.offset !== undefined))) {
    const count = Math.min(input.limit ?? MAX_READ_LINES, MAX_READ_LINES);
    path = `${range?.[1] ?? path}#L${start}-L${start + count - 1}`;
  }
  const notices = normalized.notice ? [normalized.notice] : [];
  if (range && input.offset === 1 && start !== 1)
    notices.push(`Using the pasted start line ${start} instead of offset 1.`);
  if ((end ? Number(end) - start + 1 : (input.limit ?? 0)) > MAX_READ_LINES)
    notices.push(`Read limit: ${MAX_READ_LINES} lines per request.`);
  return {
    request: { ...repoTarget(input.repo, input.version), operation: "read", path },
    notice: notices.join(" "),
  };
}

// With scope, the API treats path as a binding hint only for a file or line range.
const SYMBOL_FILE_HINT = /(?:[^/]\.[A-Za-z0-9]+(?:#.*)?|#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?)$/;

export function symbolRequest(input: z.infer<typeof implementationsSchema>): CodeRequest | string {
  if (input.at && input.operation !== "definition" && input.operation !== "references")
    return 'Use at only with "definition" or "references". For this operation, use path.';
  if (input.path && input.at) return "Pass at or path. Use scope to filter references.";
  if (
    input.operation !== "references" &&
    (input.scope || input.glob || input.output_mode || input.target)
  )
    return 'scope, glob, output_mode and target apply only to operation "references".';
  if (input.target && (input.at || input.path))
    return "Use target alone to select a binding, and scope to filter references.";
  if (input.scope && input.path && !SYMBOL_FILE_HINT.test(input.path.trim()))
    return "Use scope for the search folder and at for a file and line.";
  if (input.at && !/^[^#]+#L[1-9]\d*(?:-L?[1-9]\d*)?$/.test(input.at))
    return "Specify at as a file and line, e.g. src/a.ts#L40.";
  if (input.operation !== "outline" && !input.symbol?.trim())
    return `${FIND_SYMBOL_TOOL} with operation "${input.operation}" needs a symbol.`;
  return {
    ...repoTarget(input.repo, input.version),
    operation: input.operation,
    pattern: input.symbol?.trim() || undefined,
    path: input.at ?? input.path,
    scope: input.scope,
    target: input.target,
    glob: input.glob,
    output_mode: input.output_mode,
    head_limit:
      input.operation === "implementations" && input.head_limit !== undefined
        ? Math.min(50, input.head_limit)
        : input.head_limit,
    offset: input.offset,
  };
}

/** The tool result for an answer of /v2/code, for the tool call and for a completed task. */
export function codeToolResult(response: ContextResponse): CallToolResult {
  return {
    content: [{ type: "text" as const, text: rewriteCodeHints(response.data) }],
    // "Still indexing" is a normal answer: the agent answers from query-docs meanwhile.
    ...(response.outcome === "error" ? { isError: true } : {}),
  };
}

/** Waits for a code tool's API answer, then prompts for sign-in and records the call. */
async function recordedAnswer(
  server: McpServer,
  ctx: ClientContext,
  answer: Promise<ContextResponse>
): Promise<ContextResponse> {
  const response = await answer;
  maybeElicitAuthSignIn(server, ctx);
  recordToolCallTelemetry(ctx, response.outcome);
  return response;
}

/**
 * Registers source search and the selected navigation tools. Experimental: called from
 * registerExperimentalTools when the code tools are on.
 */
export function registerCodeTools(
  server: McpServer,
  getClientContext: (toolCtx: ServerContext) => ClientContext,
  navigation: readonly NavigationOperation[] = [],
  sourceModes: readonly SourceMode[] = []
): void {
  const behavior = sourceModes.includes("behavior");
  const implementations = sourceModes.includes("implementations");
  const run = async (
    tool: CodeTool,
    request: CodeRequest | string,
    toolCtx: ServerContext,
    notice = ""
  ) => {
    const ctx = getClientContext(toolCtx);
    if (typeof request === "string") {
      recordToolCallTelemetry(ctx, "invalid");
      return { content: [{ type: "text" as const, text: request }], isError: true };
    }
    // A client that declared the Tasks extension waits for the index itself, and the agent gets
    // the real result: the API then names a task in its 202. Any other client gets the
    // "still indexing" text.
    const tasks = clientDeclaresTasks(toolCtx.mcpReq.envelope);
    const response = await recordedAnswer(
      server,
      ctx,
      fetchLibraryCode(request, ctx, tool, { task: tasks })
    );
    if (tasks && response.indexing) {
      const mode = sourceModes.find((op) => op === request.operation);
      const task = createCodeTask(mode ?? tool, response.indexing);
      // Polls can reach any replica. Only the initial call has the original client arguments.
      if (task && notice) task.statusMessage = `${notice} ${task.statusMessage}`;
      // The SDK sends a tools/call result with a `resultType` as it is; its types do not model one.
      if (task) return { resultType: "task", ...task } as unknown as CallToolResult;
    }
    const result = codeToolResult(response);
    if (notice && !result.isError) result.content.push({ type: "text", text: notice });
    return result;
  };

  // The Tasks extension's methods, only where tasks can be stored (see index.ts).
  registerCodeTaskHandlers(server, getClientContext, codeToolResult, [
    ...navigation.map((op) => NAVIGATION_TOOLS[op]),
    ...sourceModes,
  ]);

  server.registerTool(
    GREP_CODE_TOOL,
    {
      title: "Grep Repository Source Code",
      description: `Searches the contents of a repository's source files at one version (by default the one its Context7 docs describe, or the default branch head), like ripgrep on a checkout of that version. Use it when the docs do not answer an exact question: a signature or type, a default value, an option name, where an error message comes from, or how something works inside. Use query-docs for how-to and setup questions.

- Full regex syntax (RE2: no lookaround or backreferences), e.g. "log.*Error" or "function\\\\s+\\\\w+". Escape literal braces and parentheses, or set -F
${
  behavior
    ? `- For regex search, use one identifier or phrase or join alternatives with |
- ${navigation.includes("discover") ? `Use ${behaviorGuidance}.` : "Set behavior to true for short source excerpts."} For excerpts, put a question in pattern, e.g. "When is a retry skipped?" Verify with read-code.`
    : "- Search one identifier or one exact phrase, not several keywords; join alternatives with |"
}
- Filter files with glob (e.g. "*.js", "src/**/*.tsx") or type (e.g. "py", "go", "rust")
- output_mode: "content" shows matching lines (default), "files_with_matches" shows file paths, "count" shows match counts
- A pattern that is a symbol name also lists where it is defined
- Follow the "Next:" line of a result for the ${READ_CODE_TOOL} call to make next. Most questions need 1 to 4 calls; after 6, answer with what you found
- ${THIRD_PARTY}`,
      inputSchema: z.preprocess(
        (args, ctx) =>
          clampNumbers({
            "-A": [0, 10],
            "-B": [0, 10],
            "-C": [0, 10],
            head_limit: [1, 500],
            offset: [0, 10_000],
          })(queryAsPattern(sourceArgs(args, ctx, "path"), ctx, behavior)),
        behavior ? behaviorSchema : grepSchema
      ),
      annotations: ANNOTATIONS,
    },
    (input: z.infer<typeof behaviorSchema>, toolCtx) => {
      const capped = (["-A", "-B", "-C"] as const).filter((key) => input[key] === 10);
      const notice =
        capped.length && (!input.output_mode || input.output_mode === "content")
          ? `Maximum context for ${capped.join(", ")} is 10 lines. Use read-code for a larger range.`
          : "";
      const scope = input.path && sourcePath(input.path);
      return run(
        GREP_CODE_TOOL,
        grepRequest(scope ? { ...input, path: scope.path } : input),
        toolCtx,
        [scope && scope.notice, notice].filter(Boolean).join(" ")
      );
    }
  );

  server.registerTool(
    GLOB_CODE_TOOL,
    {
      title: "Glob Repository Source Files",
      description: `Finds files in a repository's source by name at one version (by default the one its Context7 docs describe, or the default branch head), like rg --files -g on a checkout of that version.

- Glob patterns like "**/*.js" or "src/**/*.ts"
- With path and no pattern, it lists the files and folders of that folder
- Files that are in the repository but not indexed are marked with the reason
- Use it when you need files by name, or to count or list them; use ${GREP_CODE_TOOL} to search inside files`,
      inputSchema: z.preprocess(
        (args) =>
          clampNumbers({ head_limit: [1, 500], offset: [0, 10_000] })(
            aliasArgs({
              ...LIBRARY_ALIASES,
              pattern: ["glob"],
              head_limit: HEAD_LIMIT_ALIASES,
            })(withoutEmptyStrings(args, VERSION_KEYS))
          ),
        globSchema
      ),
      annotations: ANNOTATIONS,
    },
    (input: z.infer<typeof globSchema>, toolCtx) => run(GLOB_CODE_TOOL, globRequest(input), toolCtx)
  );

  server.registerTool(
    READ_CODE_TOOL,
    {
      title: "Read Repository Source File",
      description: `Reads a file from a repository's source at one version (by default the one its Context7 docs describe, or the default branch head).

- file_path is relative to the repository root, e.g. "src/client.ts", as ${GREP_CODE_TOOL} and ${GLOB_CODE_TOOL} print it
- Lines are numbered. By default it reads from the start of the file, up to ${MAX_READ_LINES} lines
- To read a range, pass offset (the first line, 1-based) and limit (the number of lines, at most ${MAX_READ_LINES})
- ${THIRD_PARTY}`,
      inputSchema: z.preprocess(
        (args, ctx) =>
          clampNumbers({ offset: [1, 10_000_000], limit: [1, 10_000] })(
            sourceArgs(args, ctx, "file_path")
          ),
        readSchema
      ),
      annotations: ANNOTATIONS,
    },
    (input: z.infer<typeof readSchema>, toolCtx) => {
      const read = readRequest(input);
      return typeof read === "string"
        ? run(READ_CODE_TOOL, read, toolCtx)
        : run(READ_CODE_TOOL, read.request, toolCtx, read.notice);
    }
  );

  registerNavigationTools(server, run, navigation);

  server.registerTool(
    FIND_SYMBOL_TOOL,
    {
      title: "Find Repository Symbol",
      description: `Code navigation by symbol name in a repository's source at one version (by default the one its Context7 docs describe, or the default branch head), like an editor's go-to-definition on a checkout of that version.

operation:
- definition: where a symbol is defined, e.g. "createClient", "Client.send" or "tokio::time::timeout". Optional path: a library file that uses the symbol, to pick the right definition
- references: where a symbol is used. Use at or a reference target to select a binding and scope to filter results. Imports, types and name matches alone do not prove calls.
${
  implementations
    ? `- implementations: types or methods that implement or override a symbol in this repository, as reported by SCIP. Use a qualified name like "ZodType._parse" or set path to a declaration or use with "#L40". Coverage depends on the indexer. At most 50 results per page.
`
    : ""
}- outline: the symbols of the file in path, or the library's exported API without path

${THIRD_PARTY}`,
      inputSchema: z.preprocess(
        (args, ctx) => {
          if (args && typeof args === "object" && "line" in args) {
            ctx.addIssue({
              code: "custom",
              path: ["line"],
              input: args.line,
              message: "Include the line in the file path, e.g. src/a.ts#L40.",
            });
            return z.NEVER;
          }
          return clampNumbers({ head_limit: [1, 500], offset: [0, 10_000] })(
            aliasArgs({
              ...LIBRARY_ALIASES,
              operation: ["op"],
              symbol: ["pattern", "name", "query"],
              path: ["file_path", "filePath", "file"],
              head_limit: HEAD_LIMIT_ALIASES,
            })(withoutEmptyStrings(args, VERSION_KEYS))
          );
        },
        implementations ? implementationsSchema : symbolSchema
      ),
      annotations: ANNOTATIONS,
    },
    (input: z.infer<typeof implementationsSchema>, toolCtx) =>
      run(FIND_SYMBOL_TOOL, symbolRequest(input), toolCtx)
  );
}

/**
 * Registers diff-code. Experimental: called from registerExperimentalTools when it is on, always
 * with the code tools (see experimentalToolsFrom). The diff endpoint makes no tasks, so a version
 * being indexed gets the text answer in every client.
 */
export function registerDiffCodeTool(
  server: McpServer,
  getClientContext: (toolCtx: ServerContext) => ClientContext
): void {
  server.registerTool(
    DIFF_CODE_TOOL,
    {
      title: "Diff Repository Versions",
      description: `Compares a repository's source between two versions (git tags), like git diff on the two checkouts: which exported functions, classes and types were added, removed or changed, and the code change. Use it for the exact changes in the source: whether a function, type or option was renamed, removed or changed its signature between two versions, or what changed in one file. For the migration steps of an upgrade (breaking changes, codemods, deprecations from the release notes), use ${GET_UPGRADE_GUIDE_TOOL} when it is listed. Pass the older tag in base and the newer one in version.

- view: "api" lists changed symbols, possibly breaking ones first (default); "name-status" or "stat" lists changed files; "patch" shows the unified diff
- only_breaking with view "api" gives the short list of possibly breaking changes. "Possibly breaking" comes from signatures only
- Narrow with symbol (e.g. "ZodString.email"), path or glob; grep keeps only changes whose changed lines match, e.g. "@deprecated"
- A result marked PARTIAL is not complete: follow its "Next:" line, page with offset, or narrow it
- ${THIRD_PARTY}`,
      inputSchema: z.preprocess(
        (args) =>
          clampNumbers(DIFF_LIMITS)(
            aliasArgs({
              ...LIBRARY_ALIASES,
              base: ["from", "fromVersion", "baseVersion", "oldVersion"],
              version: DIFF_VERSIONS,
              only_breaking: ["onlyBreaking", "breaking"],
              head_limit: HEAD_LIMIT_ALIASES,
            })(withoutEmptyStrings(args, ["version", ...DIFF_VERSIONS]))
          ),
        diffSchema
      ),
      annotations: ANNOTATIONS,
    },
    async (input: z.infer<typeof diffSchema>, toolCtx) => {
      const ctx = getClientContext(toolCtx);
      return codeToolResult(
        await recordedAnswer(server, ctx, fetchLibraryDiff(diffRequest(input), ctx))
      );
    }
  );
}
