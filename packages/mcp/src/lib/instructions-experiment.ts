import * as jose from "jose";
import { ALWAYS_LOAD_META, CONTEXT7_API_BASE_URL } from "./constants.js";
import {
  assertionKeyHmac,
  hasMcpAssertionKey,
  createInstructionsDefinitionAssertion,
  createInstructionsExposureBatchAssertion,
} from "./encryption.js";
import { credentialOwner } from "./credential-owner.js";
import { findJsonRpcMessage } from "./json-rpc.js";
import { CODE_TOOLS_INSTRUCTIONS } from "./code-tools.js";
import {
  CLAUDE_CODE_INSTRUCTIONS_LIMIT,
  CODEX_FIRST_LINE_LIMIT,
  SERVER_INSTRUCTIONS,
  serverInstructions,
  TOOL_SUMMARIES,
  type ToolSummaries,
} from "./server-instructions.js";
import { queryDocsDescription, resolveLibraryIdDescription } from "./tool-descriptions.js";
import { recordInstructionRequest } from "./telemetry-runtime.js";
import type { InstructionsArm, InstructionsVariant } from "./types.js";
import { envelopeClientInfo } from "./utils.js";

/**
 * Server-side A/B test of the server instructions on the hosted endpoint.
 *
 * Control gets the production session: the current instructions and `alwaysLoad`. Every server
 * without a running test (stdio, self-hosted, or a hosted pod without the test's variable) and
 * every caller the test cannot place gets it too. A test changes only the treatment arm. A
 * caller keeps one arm across requests, because the arm comes from a salted hash of a stable
 * caller identity. The hosted server is stateless, so this is what keeps initialize and later
 * requests in the same arm.
 */

/**
 * The test's settings. context7app keeps them in Redis (set on /admin/prompt-experiments) and
 * the hosted server reads them once at startup, so a change needs only a pod restart.
 * - With an experiment ID: `controlPercent` of callers get control, the rest treatment, and
 *   each caller's arm is sealed for the app to count (0 and 100 are allowed).
 * - Without one: everyone gets the same text, uncounted: control at 100, treatment at 0.
 * Callers without an arm (no experiment, or no identity) get control unless the share is 0.
 * - `treatment`: the treatment arm's text, so a new prompt needs no release. A part that is
 *   missing keeps the production text. Control always gets the text in this package.
 */
export interface InstructionsExperimentConfig {
  experimentId: string | null;
  controlPercent: number;
  treatment?: TreatmentText;
}

/** Text for the treatment arm from the config. Each part replaces the production one. */
export interface TreatmentText {
  instructions?: string;
  toolSummaries?: ToolSummaries;
}

const EXPERIMENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The config the app sent, or undefined when it is not valid. */
export function parseInstructionsExperimentConfig(
  value: unknown
): InstructionsExperimentConfig | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { experimentId, controlPercent, treatment } = value as Record<string, unknown>;
  if (!Number.isInteger(controlPercent)) return undefined;
  const percent = controlPercent as number;
  if (percent < 0 || percent > 100) return undefined;
  let config: InstructionsExperimentConfig;
  if (experimentId === null) {
    if (percent !== 0 && percent !== 100) return undefined;
    config = { experimentId: null, controlPercent: percent };
  } else if (typeof experimentId === "string" && EXPERIMENT_ID_PATTERN.test(experimentId)) {
    config = { experimentId, controlPercent: percent };
  } else {
    return undefined;
  }
  if (treatment === undefined || treatment === null) return config;
  const text = parseTreatmentText(treatment);
  if (typeof text === "string") {
    console.error(`Instructions A/B test: the treatment text in the config is not used: ${text}`);
    return undefined;
  }
  return text ? { ...config, treatment: text } : config;
}

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/**
 * The treatment text, undefined when it has no parts, or why it cannot be served. The checks
 * keep the limits the code text is tested against: Codex shows only the first line of the
 * instructions (250 characters), and Claude Code cuts instructions and each tool description
 * after 2048 characters.
 */
export function parseTreatmentText(value: unknown): TreatmentText | undefined | string {
  if (typeof value !== "object" || value === null) return "it is not an object";
  const { instructions, toolSummaries } = value as Record<string, unknown>;
  const text: TreatmentText = {};
  if (instructions !== undefined && instructions !== null) {
    if (!nonEmpty(instructions)) return "the instructions are empty";
    const firstLine = instructions.split("\n")[0]!;
    // Codex shows only this line, so a blank one would show nothing.
    if (!nonEmpty(firstLine)) return "the first line is empty";
    if (firstLine.length > CODEX_FIRST_LINE_LIMIT) {
      return `the first line has ${firstLine.length} characters; Codex shows ${CODEX_FIRST_LINE_LIMIT}`;
    }
    const withFeedback = serverInstructions({ base: instructions, feedbackRequest: true });
    if (withFeedback.length > CLAUDE_CODE_INSTRUCTIONS_LIMIT) {
      return `the instructions with the feedback request have ${withFeedback.length} characters; Claude Code keeps ${CLAUDE_CODE_INSTRUCTIONS_LIMIT}`;
    }
    // The whole code tools section fits after the production text. After a longer treatment text
    // Claude Code can cut its end, so only the first sentence, which says when to call, must fit.
    // Requiring all of it would stop the test for every session, also those without the tools.
    const trigger = CODE_TOOLS_INSTRUCTIONS.slice(0, CODE_TOOLS_INSTRUCTIONS.indexOf(". ") + 1);
    const everySection = serverInstructions({
      base: instructions,
      codeTools: true,
      feedbackRequest: true,
    });
    if (!everySection.slice(0, CLAUDE_CODE_INSTRUCTIONS_LIMIT).includes(trigger)) {
      return "the instructions push the code tools sentence past Claude Code's limit";
    }
    text.instructions = instructions;
  }
  if (toolSummaries !== undefined && toolSummaries !== null) {
    const { resolveLibraryId, queryDocs } = (
      typeof toolSummaries === "object" ? toolSummaries : {}
    ) as Record<string, unknown>;
    if (!nonEmpty(resolveLibraryId) || !nonEmpty(queryDocs)) {
      return "the tool summaries need both resolveLibraryId and queryDocs";
    }
    const resolve = resolveLibraryIdDescription(resolveLibraryId, true).length;
    const query = queryDocsDescription(queryDocs).length;
    if (Math.max(resolve, query) > CLAUDE_CODE_INSTRUCTIONS_LIMIT) {
      return `a tool description has ${Math.max(resolve, query)} characters; Claude Code keeps ${CLAUDE_CODE_INSTRUCTIONS_LIMIT}`;
    }
    text.toolSummaries = { resolveLibraryId, queryDocs };
  }
  return text.instructions || text.toolSummaries ? text : undefined;
}

/** Everyone gets the production instructions: what a pod serves when it cannot read the config. */
export const PRODUCTION_ONLY: InstructionsExperimentConfig = {
  experimentId: null,
  controlPercent: 100,
};

const CONFIG_ATTEMPTS = 3;
const CONFIG_TIMEOUT_MS = 5_000;

/**
 * Reads the config from context7app, with retries; undefined when it cannot. The treatment
 * text in it becomes the server instructions, so the read trusts only the API host over TLS,
 * like the docs this server serves, and refuses redirects.
 */
export async function fetchInstructionsExperimentConfig(
  options: { attempts?: number; retryDelayMs?: number } = {}
): Promise<InstructionsExperimentConfig | undefined> {
  const attempts = options.attempts ?? CONFIG_ATTEMPTS;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(`${CONTEXT7_API_BASE_URL}/v2/mcp/instructions-experiment`, {
        headers: { "X-Context7-Source": "mcp-server" },
        redirect: "error",
        signal: AbortSignal.timeout(CONFIG_TIMEOUT_MS),
      });
      // 404: no experiment is configured, which is an answer, not an error to retry.
      if (response.status === 404) return undefined;
      if (response.ok) return parseInstructionsExperimentConfig(await response.json());
    } catch {
      // Retry below.
    }
    if (attempt < attempts) {
      await new Promise((resolve) =>
        setTimeout(resolve, (options.retryDelayMs ?? 1_000) * attempt)
      );
    }
  }
  return undefined;
}

/**
 * The hosted server's test, from `CONTEXT7_INSTRUCTIONS_EXPERIMENT=remote`. Without that
 * variable (stdio, self-hosted servers) there is no test and everyone gets the production
 * session. With it, the server reads the config from the app once. When the app has none, sends
 * an invalid one, or cannot be reached, everyone also gets the production session, so a failure
 * never rolls out the treatment arm. The arms need `MCP_CLIENT_IP_ASSERTION_KEY`: without it this throws,
 * so the deploy fails instead.
 */
export async function loadInstructionsExperiment(
  env: Record<string, string | undefined> = process.env,
  options: {
    fetchConfig?: () => Promise<InstructionsExperimentConfig | undefined>;
    canSealAssertions?: () => boolean;
  } = {}
): Promise<InstructionsExperiment> {
  const mode = env.CONTEXT7_INSTRUCTIONS_EXPERIMENT?.trim();
  if (!mode) return createInstructionsExperiment(undefined);
  if (mode !== "remote") {
    throw new Error(
      `Instructions A/B test: CONTEXT7_INSTRUCTIONS_EXPERIMENT must be "remote", got "${mode}"`
    );
  }
  if (!(options.canSealAssertions ?? hasMcpAssertionKey)()) {
    throw new Error(
      "Instructions A/B test: MCP_CLIENT_IP_ASSERTION_KEY must be set so context7app can verify the arms"
    );
  }
  const config = await (options.fetchConfig ?? fetchInstructionsExperimentConfig)();
  if (!config) {
    console.error(
      "Instructions A/B test: no valid config from context7app; serving the production instructions"
    );
  }
  if (config?.treatment) {
    const parts = Object.keys(config.treatment).join(" and ");
    console.error(`Instructions A/B test: the treatment arm gets the ${parts} from the config`);
  }
  // Without a config this pod cannot tell which callers other pods put in treatment, so its
  // lists stay private: a shared cache must not hand them the control lists for an hour.
  return config
    ? createInstructionsExperiment(config)
    : createInstructionsExperiment(PRODUCTION_ONLY, { privateLists: true });
}

/**
 * The stable identity that decides a caller's arm, or undefined without one. Only a person's
 * own credential gives an arm, so a person keeps one arm across requests, sessions, and token
 * refreshes, and never shares it with strangers:
 * - API keys use the SHA-256 hex that context7app stores, so the app can recompute each arm.
 * - OAuth users use their user ID: a Clerk JWT's `sub`, or an opaque `oat_` token's user from
 *   its cached auth check. A refreshed token keeps the arm, and so does a switch between the two.
 * - Other verified JWTs (Entra, Vercel Marketplace) use their `sub`.
 * Callers without one (anonymous, or an opaque token not checked yet) get no arm and the
 * default text, because an IP network or a token hash changes, or is shared, between people.
 */
export function instructionsExperimentIdentity(identity: { apiKey?: string }): string | undefined {
  const { apiKey } = identity;
  if (!apiKey) return undefined;
  const owner = credentialOwner(apiKey);
  if (owner) return "userId" in owner ? `user:${owner.userId}` : `key:${owner.apiKeyHash}`;
  try {
    const { sub } = jose.decodeJwt(apiKey);
    return typeof sub === "string" && sub ? `user:${sub}` : undefined;
  } catch {
    return undefined;
  }
}

export interface InstructionsSessionConfig {
  /** Only unassigned control sessions may replace the base with the experimental guide. */
  allowExperimentalGuide: boolean;
  instructions: string;
  toolMeta: typeof ALWAYS_LOAD_META | undefined;
  /** First sentences of the resolve-library-id and query-docs descriptions. */
  toolSummaries: ToolSummaries;
  /** Lists that differ by arm (tools/list, server/discover) must not share a cache. */
  privateLists: boolean;
}

export interface InstructionsExperiment {
  /** The caller's arm, or undefined when the test is off or the caller has no identity. */
  assign(identity: { apiKey?: string }): InstructionsArm | undefined;
  /** What a session gets. Callers without an arm get control unless the share is 0. */
  sessionConfig(arm: InstructionsArm | undefined): InstructionsSessionConfig;
  /**
   * For a request that asks for the instructions (initialize or server/discover): counts it
   * and queues the exposure for context7app, which counts exposed units per arm and client.
   */
  observeRequest(
    request: { arm: InstructionsArm | undefined; fallbackClient?: string },
    body: unknown
  ): void;
  /** Sends the queued exposures now and waits for every batch in flight. Never throws. */
  flushExposures(): Promise<void>;
}

/**
 * One batch of exposures for context7app `POST /api/v2/mcp/instructions-exposures`: the units
 * that got the instructions on the pod's UTC `date`, each (unit, client) once.
 */
export interface ExposureBatch {
  experimentId: string;
  controlPercent: number;
  date: string;
  exposures: { variant: InstructionsVariant; unit: string; client?: string }[];
}

/** Sends one batch; resolves true once the app has counted it. Never rejects. */
export type ExposureBatchReporter = (batch: ExposureBatch) => Promise<boolean>;

/** Under the 5 s the shutdown gives its flush (process-shutdown.ts), so the last batch is sent. */
const REPORT_TIMEOUT_MS = 4_000;

/** Posts the batch, sealed with tag `e1`, without any caller's credentials. */
export const reportExposureBatch: ExposureBatchReporter = async (batch) => {
  const assertion = createInstructionsExposureBatchAssertion(batch);
  if (!assertion) return false;
  try {
    const response = await fetch(`${CONTEXT7_API_BASE_URL}/v2/mcp/instructions-exposures`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", "X-Context7-Source": "mcp-server" },
      body: assertion,
      signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
};

/**
 * How often a pod sends its exposures. The report counts units (HyperLogLogs and weekly sets),
 * not requests, so a pod sends each (UTC day, unit, client) once and batches them: about one
 * request a minute instead of one per initialize.
 */
const EXPOSURE_FLUSH_MS = 60_000;
/**
 * Exposures in one batch: the route's limit (`MAX_EXPOSURE_BATCH_SIZE`), which keeps the largest
 * sealed batch, with client names of up to 100 characters, under Vercel's 4.5 MB body limit.
 */
const MAX_BATCH_EXPOSURES = 2_000;
/**
 * The (unit, client) pairs a pod remembers for the day, about 100 bytes each. Past it the pod
 * forgets them and sends repeats, which the app's sets absorb.
 */
const MAX_SEEN_EXPOSURES = 100_000;

/** What each arm gets, for the admin page in context7app. */
export interface InstructionsExperimentDefinition {
  experimentId: string;
  controlPercent: number;
  arms: Record<
    InstructionsVariant,
    { instructions: string; alwaysLoad: boolean; toolSummaries: ToolSummaries }
  >;
}

/** Sends the definition to context7app; resolves true once the app has stored it. */
export type DefinitionReporter = (definition: InstructionsExperimentDefinition) => Promise<boolean>;

/** Posts the sealed definition to /v2/mcp/instructions-experiment. */
export const reportDefinition: DefinitionReporter = async (definition) => {
  const assertion = createInstructionsDefinitionAssertion(definition);
  if (!assertion) return false;
  try {
    const response = await fetch(`${CONTEXT7_API_BASE_URL}/v2/mcp/instructions-experiment`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", "X-Context7-Source": "mcp-server" },
      body: assertion,
      signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
};

/** Wait between attempts when the app did not store the definition. */
const DEFINITION_RETRY_MS = 60_000;

const INSTRUCTION_METHODS = ["initialize", "server/discover"];

/** What production serves. */
const PRODUCTION_SESSION = {
  instructions: SERVER_INSTRUCTIONS,
  toolMeta: ALWAYS_LOAD_META,
  toolSummaries: TOOL_SUMMARIES,
};

/** The treatment session: the production one with the parts the config's text replaces. */
const treatmentSession = (text: TreatmentText | undefined): typeof PRODUCTION_SESSION => ({
  ...PRODUCTION_SESSION,
  ...(text?.instructions && { instructions: text.instructions }),
  ...(text?.toolSummaries && { toolSummaries: text.toolSummaries }),
});

/**
 * The test for one process. Undefined config: no test, everyone gets the production session.
 */
export function createInstructionsExperiment(
  config: InstructionsExperimentConfig | undefined,
  options: {
    reportBatch?: ExposureBatchReporter;
    reportDefinition?: DefinitionReporter;
    now?: () => number;
    hmac?: (message: string) => Buffer | null;
    /** Keep tools/list and server/discover private even without arms. */
    privateLists?: boolean;
  } = {}
): InstructionsExperiment {
  const experimentId = config?.experimentId ?? null;
  const controlPercent = config?.controlPercent ?? 100;
  // Callers without an arm get control, so a small treatment share never reaches callers the
  // test cannot place. Without an experiment ID nobody gets an arm, and a share of 0 is how the
  // app gives everyone the treatment arm.
  const defaultVariant: InstructionsVariant = controlPercent === 0 ? "treatment" : "control";
  const sessions: Record<InstructionsVariant, typeof PRODUCTION_SESSION> = {
    control: PRODUCTION_SESSION,
    treatment: treatmentSession(config?.treatment),
  };
  const armSession = (variant: InstructionsVariant) => sessions[variant];
  const hmac = options.hmac ?? assertionKeyHmac;
  const reportBatch = options.reportBatch ?? reportExposureBatch;
  const sendDefinition = options.reportDefinition ?? reportDefinition;
  const now = options.now ?? Date.now;
  // The definition goes once per process, with the first exposure; a failure retries later.
  let definition: "unsent" | "sending" | "sent" = "unsent";
  let lastAttempt = -Infinity;
  const ensureDefinition = () => {
    if (!experimentId || definition !== "unsent" || now() - lastAttempt < DEFINITION_RETRY_MS)
      return;
    definition = "sending";
    lastAttempt = now();
    const arm = (variant: InstructionsVariant) => {
      const session = armSession(variant);
      return {
        instructions: session.instructions,
        alwaysLoad: session.toolMeta !== undefined,
        toolSummaries: session.toolSummaries,
      };
    };
    void sendDefinition({
      experimentId,
      controlPercent,
      arms: { control: arm("control"), treatment: arm("treatment") },
    })
      .catch(() => false)
      .then((stored) => {
        definition = stored ? "sent" : "unsent";
      });
  };
  // Exposures: each (unit, client) once per UTC day, sent in batches.
  let day = "";
  const seen = new Set<string>();
  let pending = new Map<string, ExposureBatch["exposures"][number]>();
  let pendingDay = "";
  let sending = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | undefined;
  function flushExposures(): Promise<void> {
    if (experimentId && pending.size > 0) {
      const sent = pending;
      const sentDay = pendingDay;
      pending = new Map();
      const batch: ExposureBatch = {
        experimentId,
        controlPercent,
        date: sentDay,
        exposures: [...sent.values()],
      };
      const send = reportBatch(batch)
        .catch(() => false)
        .then((counted) => {
          // A lost batch is not retried: its units are sent again at their next initialize.
          if (!counted && sentDay === day) for (const key of sent.keys()) seen.delete(key);
        });
      // Sent next to a batch still in flight, so a shutdown flush is never queued behind it.
      sending = Promise.all([sending, send]).then(() => undefined);
    }
    return sending;
  }
  const queueExposure = (arm: InstructionsArm, clientName: string | undefined) => {
    const today = new Date(now()).toISOString().slice(0, 10);
    if (today !== day) {
      void flushExposures();
      seen.clear();
      day = today;
    }
    // The name comes from the caller: the app keeps only known client slugs, all printable ASCII.
    const client =
      clientName
        ?.replace(/[^\x20-\x7e]/g, "")
        .trim()
        .slice(0, 100) || undefined;
    const key = `${arm.variant}:${arm.unit}:${client ?? ""}`;
    if (seen.has(key)) return;
    if (seen.size >= MAX_SEEN_EXPOSURES) seen.clear();
    seen.add(key);
    pendingDay = day;
    pending.set(key, { variant: arm.variant, unit: arm.unit, ...(client ? { client } : {}) });
    if (pending.size >= MAX_BATCH_EXPOSURES) void flushExposures();
    if (!timer) {
      timer = setInterval(() => void flushExposures(), EXPOSURE_FLUSH_MS);
      timer.unref?.();
    }
  };
  return {
    assign(identity) {
      const key = experimentId ? instructionsExperimentIdentity(identity) : undefined;
      // Keyed with the secret assertion key, so a caller cannot work out or pick its arm, and
      // with the experiment ID, so each experiment is a new split.
      const digest = key ? hmac(`${experimentId}:${key}`) : null;
      if (!experimentId || !key || !digest) return undefined;
      return {
        experimentId,
        variant: digest.readUInt32BE(0) % 100 < controlPercent ? "control" : "treatment",
        // Other bytes of the same digest: stable per caller, not reversible.
        unit: digest.toString("hex", 4, 20),
        controlPercent,
        // Every arm now comes from an API key or a user ID; the app still reads the field.
        signedIn: true,
      };
    },
    sessionConfig(arm) {
      // Lists differ by arm while callers get arms, and change on a pod restart, not only on a
      // deploy, while they carry the config's text.
      return {
        ...armSession(arm?.variant ?? defaultVariant),
        allowExperimentalGuide: !arm && defaultVariant === "control",
        privateLists:
          experimentId !== null || config?.treatment !== undefined || options.privateLists === true,
      };
    },
    observeRequest({ arm, fallbackClient }, body) {
      if (!arm) return;
      const message = findJsonRpcMessage(body, INSTRUCTION_METHODS);
      if (!message) return;
      // Legacy initialize sends clientInfo; modern requests send it in the _meta envelope.
      const name = (message.params?.clientInfo as { name?: unknown } | undefined)?.name;
      const clientName =
        (typeof name === "string" ? name : envelopeClientInfo(message.params?._meta)?.ide) ??
        fallbackClient;
      recordInstructionRequest(arm.variant, clientName);
      ensureDefinition();
      queueExposure(arm, clientName);
    },
    flushExposures,
  };
}
