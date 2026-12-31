import type { QuotaSignIn } from "./auth/quota-sign-in.js";
import type { ExperimentalToolSet, ToolCallOutcome } from "./tool-names.js";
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

export type SignInSignal = "nudge" | "quota" | "invalid-key";

export interface SearchResponse {
  signIn?: SignInSignal;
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
  signIn?: SignInSignal;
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
  "definition",
  "references",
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
  operation?: CodeOperation;
  scope?: string;
  target?: string;
  pattern?: string;
  fixed_strings?: boolean;
  ignore_case?: boolean;
  glob?: string | string[];
  /** Several paths only for grep: the API searches each and names the missing ones. */
  path?: string | string[];
  context?: number;
  before_context?: number;
  after_context?: number;
  word_regexp?: boolean;
  only_matching?: boolean;
  invert_match?: boolean;
  multiline?: boolean;
  multiline_dotall?: boolean;
  include_owner?: boolean;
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
  /** The newer version. Default: the newest release or the default branch head. */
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
  offerAccountLinking?: boolean;
  hostedQuota?: {
    policy: QuotaSignIn;
    challenge: () => void;
  };
  /** Set only by eligible anonymous documentation lookups. */
  lazyAuth?: "offered" | "control" | "1";
  transport?: "stdio" | "http";
  sessionId?: string;
  /** The client's own conversation ID from the tool call's `_meta`; sent for analytics only. */
  conversationId?: string;
  /**
   * The experimental tools this server lists; a non-empty list is sent as
   * `X-Context7-Experimental: 1` so the app counts experimental use. With the code tools on,
   * `X-Context7-Code-Tools: 1` too.
   */
  experimentalTools?: ExperimentalToolSet;
  /** True when the session lists the code tools without query-docs (`sessionTools`). */
  queryDocsOff?: boolean;
  /**
   * True when `experimentalTools` comes from the rollout (tool-rollout.ts), not from a choice.
   * Sent sealed as `X-Context7-Default-Tools` with the tool names, in place of `X-Context7-Experimental`,
   * so the app can tell the two groups apart.
   */
  toolsByDefault?: boolean;
  /** The caller's arm in the server instructions A/B test; sent on API calls (see encryption.ts). */
  instructionsArm?: InstructionsArm;
  /** The caller in its teamspace (`teamMemberOf`), whose skills are served next to context7-mcp. */
  teamMember?: TeamMember;
}
