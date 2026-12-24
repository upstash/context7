import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";

/**
 * Reports a tool call that was refused before it reached the API. `problems` has argument names
 * only, each with its problem (e.g. "pattern:missing" or "path+at:usage" for valid arguments that
 * do not work together), never an argument's value.
 */
export type ReportRejectedCall = (tool: string, problems: string[]) => void;

/** The client chooses the name of an unknown argument, so anything but a plain name is hidden. */
const argumentLabel = (name: unknown) =>
  typeof name === "string" && /^[\w-]{1,40}$/.test(name) ? name : "other";

const MAX_PROBLEMS = 10;

function problemsOf(issues: readonly object[]): string[] {
  const problems = issues.flatMap((issue) => {
    // Zod's own issue fields: Standard Schema types only name `message` and `path`.
    const { code, keys, path, message } = issue as {
      code?: string;
      keys?: unknown[];
      path?: unknown[];
      message?: string;
    };
    if (code === "unrecognized_keys" && keys)
      return keys.map((key) => `${argumentLabel(key)}:unknown`);
    // Not looked up in the call: an argument sent under an alias has another name there.
    const missing = code === "invalid_type" && message?.endsWith("received undefined");
    return [`${argumentLabel(path?.[0])}:${missing ? "missing" : "invalid"}`];
  });
  return [...new Set(problems)].slice(0, MAX_PROBLEMS);
}

/**
 * The same schema, which also reports the calls it refuses. The SDK validates the arguments and
 * answers a refused call itself, so no tool handler sees it.
 */
export function reportRejected<Schema extends StandardSchemaWithJSON>(
  tool: string,
  schema: Schema,
  report: ReportRejectedCall | undefined
): StandardSchemaWithJSON<
  StandardSchemaWithJSON.InferInput<Schema>,
  StandardSchemaWithJSON.InferOutput<Schema>
> {
  const standard = schema["~standard"] as StandardSchemaWithJSON<
    StandardSchemaWithJSON.InferInput<Schema>,
    StandardSchemaWithJSON.InferOutput<Schema>
  >["~standard"];
  return {
    "~standard": {
      ...standard,
      validate: async (args) => {
        const result = await standard.validate(args);
        if (result.issues?.length) report?.(tool, problemsOf(result.issues));
        return result;
      },
    },
  };
}
