import { Command } from "@commands/command";
import type { GetContextOptions, Documentation } from "@commands/types";
import type { ApiContextJsonResponse } from "./types";
import type { Requester } from "@http";
import { formatCodeSnippet, formatInfoSnippet } from "@utils/format";

const DEFAULT_TYPE = "json";

export class GetContextCommand extends Command<Documentation[] | string> {
  constructor(query: string, libraryId: string, options?: GetContextOptions) {
    const { type = DEFAULT_TYPE, ...requestOptions } = options ?? {};

    super(
      {
        method: "GET",
        query: { query, libraryId, type },
        ...requestOptions,
      },
      "v2/context"
    );
  }

  public override async exec(client: Requester): Promise<Documentation[] | string> {
    const result = await this.requestResult<string | ApiContextJsonResponse>(client);

    if (typeof result === "string") {
      return result;
    }

    const codeDocs = result.codeSnippets.map(formatCodeSnippet);
    const infoDocs = result.infoSnippets.map(formatInfoSnippet);

    return [...codeDocs, ...infoDocs];
  }
}
