import type { Documentation, Library } from "@commands/types";
import type { ApiCodeSnippet, ApiInfoSnippet } from "@commands/get-context/types";

export function formatCodeSnippet(snippet: ApiCodeSnippet): Documentation {
  const codeBlocks = snippet.codeList
    .map(({ language, code }) => {
      let fenceLength = 3;
      // A closing fence may be indented by up to three spaces and end in whitespace.
      for (const match of code.matchAll(/^ {0,3}(`{3,})[ \t]*$/gm)) {
        fenceLength = Math.max(fenceLength, match[1].length + 1);
      }
      const fence = "`".repeat(fenceLength);
      return `${fence}${language}\n${code}\n${fence}`;
    })
    .join("\n\n");

  const content = snippet.codeDescription
    ? `${snippet.codeDescription}\n\n${codeBlocks}`
    : codeBlocks;

  return {
    title: snippet.codeTitle,
    content,
    source: snippet.codeId,
  };
}

export function formatInfoSnippet(snippet: ApiInfoSnippet): Documentation {
  return {
    title: snippet.breadcrumb || "Documentation",
    content: snippet.content,
    source: snippet.pageId,
  };
}

export function formatLibrary(r: {
  id: string;
  title: string;
  description: string;
  versions?: string[];
  totalSnippets?: number;
  trustScore?: number;
  benchmarkScore?: number;
}): Library {
  return {
    id: r.id,
    name: r.title,
    description: r.description,
    totalSnippets: r.totalSnippets ?? 0,
    trustScore: r.trustScore ?? 0,
    benchmarkScore: r.benchmarkScore ?? 0,
    versions: r.versions,
  };
}

/**
 * Maps the numeric trust score to a source reputation label, as the MCP server does.
 */
function getSourceReputationLabel(trustScore?: number): "High" | "Medium" | "Low" | "Unknown" {
  if (trustScore === undefined || trustScore < 0) return "Unknown";
  if (trustScore >= 7) return "High";
  if (trustScore >= 4) return "Medium";
  return "Low";
}

/**
 * Puts library text on one line, as the MCP server does: line breaks and control characters
 * become spaces, so a title or description cannot split into extra result lines.
 */
function singleLine(value: string | null | undefined): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
}

/**
 * Formats a single library as a human-readable text block.
 */
export function formatLibraryAsText(library: Library): string {
  const lines = [
    `- Title: ${singleLine(library.name)}`,
    `- Context7-compatible library ID: ${library.id}`,
    `- Description: ${singleLine(library.description)}`,
  ];

  if (library.totalSnippets > 0) {
    lines.push(`- Code Snippets: ${library.totalSnippets}`);
  }

  lines.push(`- Source Reputation: ${getSourceReputationLabel(library.trustScore)}`);

  if (library.benchmarkScore > 0) {
    lines.push(`- Benchmark Score: ${library.benchmarkScore}`);
  }

  if (library.versions && library.versions.length > 0) {
    lines.push(`- Versions: ${library.versions.join(", ")}`);
  }

  return lines.join("\n");
}

/**
 * Formats an array of libraries as human-readable text.
 */
export function formatLibrariesAsText(libraries: Library[]): string {
  if (libraries.length === 0) {
    return "No libraries found matching your query. Try a different search term or check the library name.";
  }

  return libraries.map(formatLibraryAsText).join("\n----------\n");
}
