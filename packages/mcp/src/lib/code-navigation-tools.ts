import type { CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  ANNOTATIONS,
  THIRD_PARTY,
  LIBRARY_ALIASES,
  VERSION_KEYS,
  withoutEmptyStrings,
  HEAD_LIMIT_ALIASES,
  libraryFields,
  repoTarget,
  clampNumbers,
  bounded,
} from "./code-tool-args.js";
import { aliasArgs, type AliasMap } from "./tool-args.js";
import { NAVIGATION_TOOLS, type CodeTool, type NavigationOperation } from "./tool-names.js";
import type { CodeRequest } from "./types.js";

function safePath(value: string): boolean {
  const file = value.replace(/#L[1-9]\d{0,8}$/, "");
  return (
    !/[\\:#\p{Cc}]/u.test(file) &&
    !file.split("/").some((part) => !part || part === "." || part === "..")
  );
}
const declarationPath = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(safePath, "Use a repository-relative path.")
  .describe("Declaration file relative to the repository, optionally with #L40.");
const repositoryFields = {
  repo: libraryFields.repo.trim().min(1).max(1000).describe(libraryFields.repo.description!),
  version: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(libraryFields.version.description!),
};
const paging = { head_limit: [1, 50], offset: [0, 10_000] } as const;
const impactLimits = { ...paging, max_depth: [1, 3] } as const;
const traceLimits = { max_depth: [1, 5], max_paths: [1, 3] } as const;
const page = {
  head_limit: bounded(...paging.head_limit).describe("Distinct results per page, default 10."),
  offset: bounded(...paging.offset).describe(
    "Skip results. Reuse the returned target ID for later pages."
  ),
};
const target = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .describe("Qualified symbol name or c7: target ID. Omit the file hint with an ID.");
const directFields = { ...repositoryFields, target, path: declarationPath.optional(), ...page };
function validTarget(arg: { target: string; path?: string; offset?: number }) {
  return arg.target.startsWith("c7:") ? !arg.path : !arg.offset;
}
const directSchema = z
  .strictObject(directFields)
  .refine(validTarget, "Use a target ID without path for later pages.");
const impactSchema = z
  .strictObject({
    ...directFields,
    max_depth: bounded(...impactLimits.max_depth).describe("Maximum reverse hops, default 2."),
    view: z
      .literal("sites")
      .optional()
      .describe("List distinct invocation sites instead of one witness per caller."),
    include_tests: z
      .boolean()
      .optional()
      .describe(
        "Include test candidates identified by path (default true). False can still return tests. In sites view, false also skips calls reached through recognized test paths."
      ),
  })
  .refine(validTarget, "Use a target ID without path for later pages.");
const traceSchema = z
  .strictObject({
    ...repositoryFields,
    from: target,
    to: target,
    from_path: declarationPath.optional(),
    to_path: declarationPath.optional(),
    max_depth: bounded(...traceLimits.max_depth).describe("Maximum directed hops, default 3."),
    max_paths: bounded(...traceLimits.max_paths).describe(
      "Maximum tied shortest paths, default 1."
    ),
  })
  .refine(
    (arg) =>
      validTarget({ target: arg.from, path: arg.from_path }) &&
      validTarget({ target: arg.to, path: arg.to_path }) &&
      (arg.from !== arg.to || arg.from_path !== arg.to_path),
    "Use distinct endpoints and omit file hints with IDs."
  );
const discoveryFields = {
  ...repositoryFields,
  path: z
    .preprocess(
      (value) => (typeof value === "string" ? value.trim().replace(/\/$/, "") : value),
      declarationPath.refine((s) => !s.includes("#"))
    )
    .optional()
    .describe("Restrict to this repository file or directory."),
  head_limit: page.head_limit,
  offset: bounded(...paging.offset).describe("Skip results within the returned generation."),
  generation: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,128}$/)
    .optional()
    .describe("Reuse the generation and commit when paging."),
};
const validPage = (arg: { offset?: number; generation?: string }) =>
  !arg.offset || !!arg.generation;
const discoverSchema = z
  .strictObject({
    ...discoveryFields,
    include_targets: z
      .boolean()
      .optional()
      .describe("Link visible declarations and callers in lexical results."),
    query: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .describe("Describe one behavior. Omit secrets and private code."),
  })
  .refine(validPage, "Supply generation for a later page.");
const mapSchema = z
  .strictObject(discoveryFields)
  .refine(validPage, "Supply generation for a later page.");

type Run = (tool: CodeTool, request: CodeRequest, ctx: ServerContext) => Promise<CallToolResult>;
type Register = (server: McpServer, run: Run, operation: NavigationOperation) => void;

const targetAliases = { target: ["symbol", "name", "pattern"] };

function navigationTool<S extends z.ZodObject>(options: {
  title: string;
  description: string;
  schema: S;
  aliases?: AliasMap;
  limits: Parameters<typeof clampNumbers>[0];
  toRequest: (input: z.output<S>) => CodeRequest;
}): Register {
  const aliases = aliasArgs({
    ...LIBRARY_ALIASES,
    head_limit: HEAD_LIMIT_ALIASES,
    ...options.aliases,
  });
  const clamp = clampNumbers(options.limits);
  const inputSchema = z.preprocess(
    (args) => clamp(aliases(withoutEmptyStrings(args, VERSION_KEYS))),
    options.schema
  );
  return (server, run, operation) => {
    const name = NAVIGATION_TOOLS[operation];
    server.registerTool(
      name,
      {
        title: options.title,
        description: options.description + " " + THIRD_PARTY,
        inputSchema,
        annotations: ANNOTATIONS,
      },
      (input: z.output<S>, ctx) => run(name, { ...options.toRequest(input), operation }, ctx)
    );
  };
}

function targetRequest({
  repo,
  version,
  target,
  ...params
}: z.output<typeof impactSchema>): CodeRequest {
  return { ...repoTarget(repo, version), pattern: target, ...params };
}

const tools: Record<NavigationOperation, Register> = {
  calls: navigationTool({
    title: "Find Direct Calls",
    description:
      "Show direct callers and callees of one symbol together. Use find-callers or find-callees to continue a direction with the returned target ID. Partial static results cannot rule out calls.",
    schema: z
      .strictObject({
        ...repositoryFields,
        target,
        path: declarationPath.optional(),
        head_limit: bounded(...paging.head_limit).describe("Results per direction, default 10."),
      })
      .refine(validTarget, "Omit path when using a target ID."),
    limits: { head_limit: paging.head_limit },
    aliases: targetAliases,
    toRequest: targetRequest,
  }),
  callers: navigationTool({
    title: "Find Direct Callers",
    description:
      "Who directly calls a known function or method? Returns callers and invocation lines. Use find-symbol references for imports or value uses. Indexed public TypeScript and JavaScript only. Partial results cannot rule out calls.",
    schema: directSchema,
    limits: paging,
    aliases: targetAliases,
    toRequest: targetRequest,
  }),
  callees: navigationTool({
    title: "Find Direct Callees",
    description:
      "What does this function directly invoke? Returns outgoing calls in source order with invocation lines. Nested callback bodies have their own calls. Indexed public TypeScript and JavaScript only. Partial results cannot rule out calls.",
    schema: directSchema,
    limits: paging,
    aliases: targetAliases,
    toRequest: targetRequest,
  }),
  impact: navigationTool({
    title: "Analyze Change Impact",
    description:
      "Plan a change to a known symbol. Follow incoming calls across levels to callers and test candidates with distance and evidence. Indexed public TypeScript and JavaScript only. Static links cannot establish breakage or test coverage.",
    schema: impactSchema,
    limits: impactLimits,
    aliases: targetAliases,
    toRequest: targetRequest,
  }),
  trace: navigationTool({
    title: "Trace a Static Call Path",
    description:
      "Can one known symbol reach another through a bounded chain of static calls? Each hop cites its source. Indexed public TypeScript and JavaScript only. This cannot prove runtime execution.",
    schema: traceSchema,
    limits: traceLimits,
    toRequest: ({ repo, version, from, from_path, ...params }) => ({
      ...repoTarget(repo, version),
      pattern: from,
      path: from_path,
      ...params,
    }),
  }),
  discover: navigationTool({
    title: "Find Code by Behavior",
    description:
      "Locate an implementation by describing behavior without a known identifier. Inspect ranked source candidates before making claims. Prefer grep-code for exact text and query-docs for usage.",
    schema: discoverSchema,
    aliases: { query: ["pattern"] },
    limits: paging,
    toRequest: ({ repo, version, query, ...params }) => ({
      ...repoTarget(repo, version),
      pattern: query,
      ...params,
    }),
  }),
  map: navigationTool({
    title: "Map Repository Modules",
    description:
      "Orient yourself in an unfamiliar repository or folder. See representative exports and available package entry points with source locations. Use find-symbol outline for one known file.",
    schema: mapSchema,
    limits: paging,
    toRequest: ({ repo, version, ...params }) => ({ ...repoTarget(repo, version), ...params }),
  }),
};

export function registerNavigationTools(
  server: McpServer,
  run: Run,
  selected: readonly NavigationOperation[]
) {
  for (const operation of selected) tools[operation](server, run, operation);
}
