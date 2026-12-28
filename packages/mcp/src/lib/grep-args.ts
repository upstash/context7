import { booleanArg } from "./code-tool-args.js";
import { CODE_OUTPUT_MODES } from "./types.js";

// How grep-code reads the arguments of other grep tools: ripgrep's file types, and the names and
// values that its own arguments stand for.

/**
 * The file lists of ripgrep 15.1's --type names, as globs: the API has no type filter. One brace
 * glob per type, because the code store narrows a search by at most four globs.
 */
export const TYPE_GLOBS: Record<string, string[]> = {
  js: ["*.{js,jsx,mjs,cjs,vue}"],
  ts: ["*.{ts,tsx,mts,cts}"],
  py: ["*.{py,pyi}"],
  go: ["*.go"],
  rust: ["*.rs"],
  java: ["*.{java,jsp,jspx,properties}"],
  kotlin: ["*.{kt,kts}"],
  c: ["*.{[chH],[chH].in,cats}"],
  cpp: ["*.{[ChH],[ChH].in,[ch]pp,[ch]pp.in,[ch]xx,[ch]xx.in,cc,cc.in,hh,hh.in,inl}"],
  csharp: ["*.cs"],
  ruby: ["{*.rb,*.rbw,*.rake,*.gemspec,.irbrc,Gemfile,Rakefile,config.ru}"],
  php: ["*.{php,php[34578],pht,phtml}"],
  swift: ["*.swift"],
  md: ["*.{md,mdx,markdown,mdown,mdwn,mkd,mkdn}"],
  json: ["{*.json,*.sarif,composer.lock}"],
  yaml: ["*.{yml,yaml}"],
  toml: ["{*.toml,Cargo.lock}"],
  html: ["*.{html,htm,ejs}"],
  css: ["*.{css,scss}"],
  vue: ["*.vue"],
  sh: [
    "*.{sh,bash,zsh,ksh,csh,tcsh,bashrc,cshrc,kshrc,env}",
    "{bash_login,bash_logout,bash_profile,bashrc,profile,zlogin,zlogout,zprofile,zshenv,zshrc}",
    ".{bash_login,bash_logout,bash_profile,bashrc,profile,zlogin,zlogout,zprofile,zshenv,zshrc,cshrc,env,kshrc,login,logout,tcshrc}",
  ],
};
export const TYPE_ALIASES: Record<string, string> = {
  rs: "rust",
  cs: "csharp",
  rb: "ruby",
  kt: "kotlin",
  "c++": "cpp",
  python: "py",
  typescript: "ts",
  javascript: "js",
  golang: "go",
  markdown: "md",
  shell: "sh",
  bash: "sh",
};

const negated = (value: unknown) => {
  const flag = typeof value === "string" ? booleanArg(value) : value;
  return typeof flag === "boolean" ? !flag : value;
};
const outputMode = (mode: (typeof CODE_OUTPUT_MODES)[number]) => (value: unknown) => {
  const flag = typeof value === "string" ? booleanArg(value) : value;
  if (typeof flag !== "boolean") return new Error("Pass true or false, or set output_mode.");
  return flag ? mode : undefined;
};
/** The globs in one text: other grep tools split it on commas and line breaks outside braces. Spaces
 *  separate only globs whose file name has a wildcard: `My App*` is no list, and neither is a folder
 *  name with a space before a wildcard. */
const splitGlobs = (text: string) =>
  (text.match(/(?:\{(?:[^{}]|\{[^{}]*\})*\}|\[[^\]]*\]|[^,\n])+/g) ?? []).flatMap((glob) => {
    const parts = glob.match(/(?:\{(?:[^{}]|\{[^{}]*\})*\}|\[[^\]]*\]|\S)+/g) ?? [];
    return parts.every((part) => /[*?{][^/]*$/.test(part)) ? parts : [glob.trim()];
  });
/** `{*.ts, *.js}` means `{*.ts,*.js}`: with the space, the second name would match no file. */
const trimBraces = (glob: string) =>
  glob.replace(/\{(?:[^{}]|\{[^{}]*\})*\}/g, (group) =>
    group
      .replace(/\s*,\s*/g, ",")
      .replace(/\{\s+/g, "{")
      .replace(/\s+\}/g, "}")
  );
/** A glob argument as the API's list, one glob per line. An array says itself where each glob ends. */
const globList = (value: unknown) => {
  if (typeof value === "string") return splitGlobs(trimBraces(value)).filter(Boolean).join("\n");
  if (!Array.isArray(value) || !value.every((glob) => typeof glob === "string")) return value;
  const globs = value.filter((glob) => glob.trim()).map(trimBraces);
  return globs.length ? globs.join("\n") : undefined;
};
export const GLOB_ALIASES = ["include", "include_pattern", "includePattern", "file_pattern"];
/** Arguments of other grep tools whose value differs from the argument they stand for. */
export const GREP_FLAGS = {
  ...Object.fromEntries(["glob", ...GLOB_ALIASES].map((key) => [key, globList])),
  // The index holds the repository's files only, so there is no ignored file to include.
  includeIgnoredFiles: () => undefined,
  no_ignore: () => undefined,
  files_with_matches: outputMode("files_with_matches"),
  case_sensitive: negated,
  caseSensitive: negated,
  isRegexp: negated,
  names_only: outputMode("files_with_matches"),
  "-l": outputMode("files_with_matches"),
  "-c": outputMode("count"),
};

/** Several paths as the text of one path argument, one per line, as globList does for globs. */
export const pathList = (value: unknown) => {
  if (!Array.isArray(value) || !value.every((path) => typeof path === "string")) return value;
  const paths = value.map((path) => path.trim()).filter(Boolean);
  return paths.length ? paths.join("\n") : undefined;
};

/** Each path becomes one glob. The code store takes at most this many; the API applies the others itself. */
const MAX_PATHS = 4;
/** The longest glob the API accepts. */
const MAX_GLOB_CHARS = 200;

/**
 * The globs that search several files or folders. The API takes one path, and it ORs its include
 * globs, so each path becomes one glob that holds the include globs. An error text when they cannot
 * be combined.
 */
export function globsInPaths(paths: string[], globs: string[]): string[] | string {
  const roots = [
    ...new Set(paths.map((path) => path.replace(/^(?:\.?\/+)+/, "").replace(/\/+$/, ""))),
  ];
  // One of the paths is the whole repository.
  if (roots.some((root) => root === "" || root === ".")) return globs;
  if (roots.length > MAX_PATHS) return `Pass at most ${MAX_PATHS} paths in one call.`;
  const excludes = globs.filter((glob) => glob.startsWith("!"));
  const includes = globs.filter((glob) => glob && !glob.startsWith("!"));
  if (includes.some((glob) => glob.includes("/")))
    return "With several paths, pass a glob of file names such as *.ts, or put the folders into the glob and leave out path.";
  const names = includes.length > 1 ? `{${includes.join(",")}}` : includes[0];
  const scoped = roots.map((root) => {
    const literal = root.replace(/[[\]*?{},]/g, (char) => `[${char}]`);
    // Like ripgrep, a file named as a path is searched whatever its name. Nothing says which it is.
    // The slash in the glob anchors both alternatives at the root, so `src` is not a deeper `src` too.
    return `{${literal},${literal}/**${names ? `/${names}` : ""}}`;
  });
  if (scoped.some((glob) => glob.length > MAX_GLOB_CHARS))
    return "These paths and globs are too long to combine. Search one path in each call.";
  return [...scoped, ...excludes];
}
