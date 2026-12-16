import type {
  ResolvedExperimentalTools,
  NavigationOperation,
  ToolCallOutcome,
} from "./tool-names.js";
import type { TeamMember } from "./team-skills-snapshot.js";

export interface SearchResult {
  id: string;
  title: string;
  description: string;
  branch: string;
  lastUpdateDate: string;
  state: DocumentState;
  totalTokens: number;
  totalSnippets: number;
  stars?: number;
  trustScore?: number;
  benchmarkScore?: number;
  source?: string;
}

export interface SearchResponse {
  error?: string;
  results: SearchResult[];
  searchFilterApplied?: boolean;
}

// Version state is still needed for validating search results
export type DocumentState = "initial" | "finalized" | "error" | "delete";

export type ContextRequest = {
  query: string;
  libraryId: string;
  language?: string;
  version?: string;
};

export type ContextResponse = {
  data: string;
  outcome: ToolCallOutcome;
  /** Set on a code tool answer while the source is being indexed (the API's 202). */
  indexing?: {
    /** Seconds the API asks the caller to wait before the next request. */
    retryAfter?: number;
    /** The API's message, without its advice to call again. */
    message: string;
    /** The task the API made for the request, when it was asked for one. */
    taskId?: string;
  };
  /** Set when the request failed in a way that says nothing about the answer (timeout, 5xx). */
  transient?: true;
};

export const CODE_OPERATIONS = [
  "grep",
  "behavior",
  "definition",
  "references",
  "implementations",
  "outline",
  "read",
  "list",
] as const;
export type CodeOperation = (typeof CODE_OPERATIONS)[number];
export const CODE_OUTPUT_MODES = ["content", "files_with_matches", "count"] as const;

/** A GET /v2/code request, as the code tools (code-tools.ts) send it. Search fields follow ripgrep. */
export type CodeRequest = {
  libraryId: string;
  /** A git tag, or a commit from a result header. A version suffix on libraryId also works. */
  version?: string;
  operation?: CodeOperation | NavigationOperation;
  scope?: string;
  target?: string;
  to?: string;
  to_path?: string;
  max_depth?: number;
  max_paths?: number;
  include_targets?: boolean;
  view?: "sites";
  include_tests?: boolean;
  generation?: string;
  pattern?: string;
  fixed_strings?: boolean;
  ignore_case?: boolean;
  glob?: string | string[];
  path?: string;
  context?: number;
  before_context?: number;
  after_context?: number;
  word_regexp?: boolean;
  multiline?: boolean;
  multiline_dotall?: boolean;
  output_mode?: (typeof CODE_OUTPUT_MODES)[number];
  head_limit?: number;
  offset?: number;
};

export const DIFF_VIEWS = ["api", "name-status", "stat", "patch"] as const;
export const DIFF_SCOPES = ["package", "repo"] as const;

/** A GET /v2/code/diff request, as diff-code (code-tools.ts) sends it. */
export type DiffRequest = {
  libraryId: string;
  /** The older version: a git tag, or a commit from a result header. */
  base: string;
  /** The newer version. Default: the version the latest docs describe. */
  version?: string;
  view?: (typeof DIFF_VIEWS)[number];
  symbol?: string;
  grep?: string;
  path?: string;
  glob?: string;
  scope?: (typeof DIFF_SCOPES)[number];
  only_breaking?: boolean;
  head_limit?: number;
  offset?: number;
};

/** Arms of the server instructions A/B test. */
export type InstructionsVariant = "control" | "treatment";

export interface InstructionsArm {
  /** The test this arm belongs to, so reruns and salt changes never share counters. */
  experimentId: string;
  variant: InstructionsVariant;
  /** Salted hash of the caller identity: the unit the server randomizes and the app counts. */
  unit: string;
  /** Configured share of callers in control, for the app's split check. */
  controlPercent: number;
  /**
   * True for a stable identity (API key or user ID). False for an IP network or an opaque
   * token, whose arm can change between requests.
   */
  signedIn: boolean;
}

export interface ClientContext {
  clientIp?: string;
  apiKey?: string;
  clientInfo?: {
    ide?: string;
    version?: string;
  };
  plugin?: string;
  mcpEndpoint?: "/mcp" | "/mcp/oauth";
  mcpAuthMode?: "observe" | "required";
  /** Only a single hosted lookup can request sign-in, never a batch or stdio. */
  hostedSignIn?: { useHttpChallenge?: boolean; useToolChallenge?: boolean; message?: string };
  transport?: "stdio" | "http";
  sessionId?: string;
  /** The client's own conversation ID from the tool call's `_meta`; sent for analytics only. */
  conversationId?: string;
  /**
   * The experimental tools this server lists; a non-empty list is sent as
   * `X-Context7-Experimental: 1` so the app counts experimental use. With the code tools on,
   * `X-Context7-Code-Tools: 1` too.
   */
  experimentalTools?: ResolvedExperimentalTools;
  /** The caller's arm in the server instructions A/B test; sent on API calls (see encryption.ts). */
  instructionsArm?: InstructionsArm;
  /** The caller in its teamspace (`teamMemberOf`), whose skills are served next to context7-mcp. */
  teamMember?: TeamMember;
  /** Mutable: set by the upstream API layer when the backend signals the
   *  client should be prompted to sign in. Read by the auth-prompt wrapper. */
  shouldPrompt?: boolean;
  /** Shared by a request and its tool contexts, never across requests. */
  quota?: { anonymousBlocked: boolean };
}
