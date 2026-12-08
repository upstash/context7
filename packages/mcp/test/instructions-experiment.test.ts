import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

const recordInstructionRequest = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/telemetry-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telemetry-runtime.js")>()),
  recordInstructionRequest,
}));

// Opaque OAuth tokens map to their user through the cached auth check.
vi.mock("../src/lib/oauth-token-validation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/oauth-token-validation.js")>()),
  validatedOpaqueOAuthTokenUserId: (token: string) =>
    token.startsWith("oat_checked") ? "user_abc" : undefined,
}));

import { ALWAYS_LOAD_META, TREATMENT_ALWAYS_LOAD_META } from "../src/lib/constants.js";
import {
  createInstructionsExperiment,
  instructionsExperimentIdentity,
  fetchInstructionsExperimentConfig,
  loadInstructionsExperiment,
  parseInstructionsExperimentConfig,
  reportExposureBatch,
  type ExposureBatch,
} from "../src/lib/instructions-experiment.js";
import {
  CODEX_FIRST_LINE_LIMIT,
  SERVER_INSTRUCTIONS,
  TOOL_SUMMARIES,
} from "../src/lib/server-instructions.js";
import type { InstructionsArm } from "../src/lib/types.js";

const reportBatch = vi.fn(async (_batch: ExposureBatch) => true);
const reportDefinition = vi.fn(async () => true);
let clock = 0;
const experiment = (controlPercent: number, experimentId: string | null = "instructions-v1") =>
  createInstructionsExperiment(
    { experimentId, controlPercent },
    { reportBatch, reportDefinition, now: () => clock }
  );
const batches = () => reportBatch.mock.calls.map(([batch]) => batch);

beforeAll(() => {
  // The arms are an HMAC with the assertion key.
  process.env.MCP_CLIENT_IP_ASSERTION_KEY = "ab".repeat(32);
});
afterAll(() => {
  delete process.env.MCP_CLIENT_IP_ASSERTION_KEY;
});
beforeEach(() => {
  recordInstructionRequest.mockClear();
  reportBatch.mockReset();
  reportBatch.mockResolvedValue(true);
  reportDefinition.mockReset();
  reportDefinition.mockResolvedValue(true);
  clock = 0;
});

describe("parseInstructionsExperimentConfig", () => {
  test("reads an experiment, or one text for everyone without an ID", () => {
    expect(
      parseInstructionsExperimentConfig({ experimentId: "instructions-v1", controlPercent: 80 })
    ).toEqual({
      experimentId: "instructions-v1",
      controlPercent: 80,
    });
    expect(parseInstructionsExperimentConfig({ experimentId: null, controlPercent: 0 })).toEqual({
      experimentId: null,
      controlPercent: 0,
    });
  });

  test("refuses anything else", () => {
    for (const value of [
      null,
      "80",
      { experimentId: "instructions-v1", controlPercent: 101 },
      { experimentId: "instructions-v1", controlPercent: 12.5 },
      { experimentId: "instructions-v1", controlPercent: "80" },
      { experimentId: "Bad ID", controlPercent: 80 },
      { experimentId: null, controlPercent: 50 },
      { controlPercent: 80 },
    ]) {
      expect(parseInstructionsExperimentConfig(value)).toBeUndefined();
    }
  });
});

describe("treatment text in the config", () => {
  const instructions = "Call Context7 first.\n\nThe rest of the rules.";
  const toolSummaries = { resolveLibraryId: "Resolve first.", queryDocs: "Query the docs." };
  const parse = (treatment: unknown) =>
    parseInstructionsExperimentConfig({
      experimentId: "instructions-v1",
      controlPercent: 50,
      treatment,
    });

  test("reads the instructions, the tool summaries, or both", () => {
    expect(parse({ instructions })).toEqual({
      experimentId: "instructions-v1",
      controlPercent: 50,
      treatment: { instructions },
    });
    expect(parse({ toolSummaries })?.treatment).toEqual({ toolSummaries });
    expect(parse({ instructions, toolSummaries })?.treatment).toEqual({
      instructions,
      toolSummaries,
    });
  });

  test("keeps the production text when the treatment has no parts", () => {
    for (const treatment of [null, {}, { instructions: null }]) {
      expect(parse(treatment)).toEqual({ experimentId: "instructions-v1", controlPercent: 50 });
    }
  });

  test("refuses the whole config when the text breaks a client limit", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const treatment of [
      "text",
      { instructions: "  " },
      { instructions: "x".repeat(CODEX_FIRST_LINE_LIMIT + 1) },
      { instructions: "\nCall Context7 first." },
      { instructions: `First line.\n\n${"x".repeat(2_000)}` },
      { toolSummaries: { resolveLibraryId: "Resolve first." } },
      { toolSummaries: { ...toolSummaries, resolveLibraryId: "x".repeat(300) } },
      { toolSummaries: { ...toolSummaries, queryDocs: "x".repeat(2_000) } },
    ]) {
      expect(parse(treatment)).toBeUndefined();
    }
    expect(errors).toHaveBeenCalledTimes(8);
    errors.mockRestore();
  });

  test("gives the treatment arm the config's text and control the production text", () => {
    const remote = createInstructionsExperiment(
      { experimentId: "instructions-v1", controlPercent: 50, treatment: { instructions } },
      { reportBatch, reportDefinition, now: () => clock }
    );
    const arm = (variant: "control" | "treatment") => ({
      experimentId: "instructions-v1",
      variant,
      unit: "u",
      controlPercent: 50,
      signedIn: true,
    });
    expect(remote.sessionConfig(arm("treatment"))).toMatchObject({
      instructions,
      toolSummaries: TOOL_SUMMARIES,
    });
    expect(remote.sessionConfig(arm("control"))).toMatchObject({
      instructions: SERVER_INSTRUCTIONS,
      toolSummaries: TOOL_SUMMARIES,
    });
    // Callers without an arm get control while control has a share.
    expect(remote.sessionConfig(undefined).instructions).toBe(SERVER_INSTRUCTIONS);
  });

  test("gives everyone the config's text at a control share of 0 without an experiment ID", () => {
    const everyone = createInstructionsExperiment({
      experimentId: null,
      controlPercent: 0,
      treatment: { toolSummaries },
    });
    expect(everyone.sessionConfig(undefined)).toMatchObject({
      instructions: SERVER_INSTRUCTIONS,
      toolSummaries,
    });
    // The config's text can change on a restart, so the lists are not cached for an hour.
    expect(everyone.sessionConfig(undefined).privateLists).toBe(true);
    expect(
      createInstructionsExperiment({ experimentId: null, controlPercent: 0 }).sessionConfig(
        undefined
      ).privateLists
    ).toBe(false);
  });
});

describe("fetchInstructionsExperimentConfig", () => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const withFetch = async (fetchMock: ReturnType<typeof vi.fn>) => {
    vi.stubGlobal("fetch", fetchMock);
    try {
      return await fetchInstructionsExperimentConfig({ retryDelayMs: 0 });
    } finally {
      vi.unstubAllGlobals();
    }
  };

  test("reads the config from /v2/mcp/instructions-experiment", async () => {
    const fetchMock = vi.fn(async () =>
      json({ experimentId: "instructions-v1", controlPercent: 80 })
    );
    expect(await withFetch(fetchMock)).toEqual({
      experimentId: "instructions-v1",
      controlPercent: 80,
    });
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toMatch(
      /\/v2\/mcp\/instructions-experiment$/
    );
    // The config's text becomes the server instructions, so a redirect elsewhere is refused.
    expect((fetchMock.mock.calls[0] as unknown[])[1]).toMatchObject({ redirect: "error" });
  });

  test("retries a failed request, but not a 404 (no experiment configured)", async () => {
    const flaky = vi
      .fn()
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(json({ experimentId: null, controlPercent: 0 }));
    expect(await withFetch(flaky)).toEqual({ experimentId: null, controlPercent: 0 });
    expect(flaky).toHaveBeenCalledTimes(2);

    const missing = vi.fn(async () => json({ error: "experiment_not_configured" }, 404));
    expect(await withFetch(missing)).toBeUndefined();
    expect(missing).toHaveBeenCalledTimes(1);
  });

  test("gives up after three failures, and refuses an invalid config", async () => {
    const down = vi.fn(async () => json({}, 503));
    expect(await withFetch(down)).toBeUndefined();
    expect(down).toHaveBeenCalledTimes(3);
    expect(
      await withFetch(vi.fn(async () => json({ experimentId: null, controlPercent: 50 })))
    ).toBeUndefined();
  });
});

describe("loadInstructionsExperiment", () => {
  const remote = { CONTEXT7_INSTRUCTIONS_EXPERIMENT: "remote" };
  const arm = (e: Awaited<ReturnType<typeof loadInstructionsExperiment>>) =>
    e.assign({ apiKey: "ctx7sk-load" });

  test("runs no test without the variable, and does not read the config", async () => {
    const fetchConfig = vi.fn();
    const e = await loadInstructionsExperiment({}, { fetchConfig });
    expect(fetchConfig).not.toHaveBeenCalled();
    expect(arm(e)).toBeUndefined();
    expect(e.sessionConfig(undefined).instructions).toBe(SERVER_INSTRUCTIONS);
  });

  test("uses the config the app sent", async () => {
    const e = await loadInstructionsExperiment(remote, {
      fetchConfig: async () => ({ experimentId: "instructions-v1", controlPercent: 80 }),
      canSealAssertions: () => true,
    });
    expect(arm(e)).toMatchObject({ experimentId: "instructions-v1", controlPercent: 80 });
  });

  test("serves the production text to everyone when it gets no config", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const e = await loadInstructionsExperiment(remote, {
      fetchConfig: async () => undefined,
      canSealAssertions: () => true,
    });
    expect(arm(e)).toBeUndefined();
    expect(e.sessionConfig(undefined)).toMatchObject({
      instructions: SERVER_INSTRUCTIONS,
      toolMeta: ALWAYS_LOAD_META,
      // Other pods may run the test, so a shared cache must not keep this pod's lists.
      privateLists: true,
    });
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  test("fails the start on a wrong mode or without the assertion key", async () => {
    await expect(
      loadInstructionsExperiment({ CONTEXT7_INSTRUCTIONS_EXPERIMENT: "on" })
    ).rejects.toThrow(/must be "remote"/);
    await expect(
      loadInstructionsExperiment(remote, { canSealAssertions: () => false })
    ).rejects.toThrow(/MCP_CLIENT_IP_ASSERTION_KEY/);
  });
});

describe("instructionsExperimentIdentity", () => {
  const unsignedJwt = (payload: Record<string, unknown>, typ = "JWT") =>
    [{ alg: "none", typ }, payload]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .join(".") + ".sig";

  test("uses the SHA-256 hex that context7app stores for API keys", () => {
    const apiKey = "ctx7sk-1234";
    const appHash = createHash("sha256").update(apiKey).digest("hex");
    expect(instructionsExperimentIdentity({ apiKey })).toBe(`key:${appHash}`);
  });

  test("uses the JWT subject, so a refreshed token keeps its arm", () => {
    expect(
      instructionsExperimentIdentity({ apiKey: unsignedJwt({ sub: "user_abc", exp: 1 }) })
    ).toBe("user:user_abc");
    expect(
      instructionsExperimentIdentity({ apiKey: unsignedJwt({ sub: "user_abc", exp: 2 }) })
    ).toBe("user:user_abc");
  });

  test("uses an opaque OAuth token's user, so each refresh keeps the arm of that user", () => {
    expect(instructionsExperimentIdentity({ apiKey: "oat_checked_1" })).toBe("user:user_abc");
    expect(instructionsExperimentIdentity({ apiKey: "oat_checked_2" })).toBe("user:user_abc");
  });

  test("gives no identity to anonymous callers, unchecked tokens, or JWTs without a subject", () => {
    expect(instructionsExperimentIdentity({})).toBeUndefined();
    expect(instructionsExperimentIdentity({ apiKey: "oat_unchecked" })).toBeUndefined();
    expect(instructionsExperimentIdentity({ apiKey: unsignedJwt({ exp: 1 }) })).toBeUndefined();
  });
});

describe("assign", () => {
  test("assigns nothing while the test is off or without an identity", () => {
    expect(createInstructionsExperiment(undefined).assign({ apiKey: "ctx7sk-a" })).toBeUndefined();
    expect(experiment(100, null).assign({ apiKey: "ctx7sk-a" })).toBeUndefined();
    expect(experiment(50).assign({})).toBeUndefined();
  });

  test("keeps a caller in one arm and unit, with the test's ID and share", () => {
    const half = experiment(50);
    const first = half.assign({ apiKey: "ctx7sk-stable" })!;
    expect(first).toMatchObject({
      experimentId: "instructions-v1",
      controlPercent: 50,
      signedIn: true,
    });
    expect(first.unit).toMatch(/^[0-9a-f]{32}$/);
    for (let i = 0; i < 20; i++) expect(half.assign({ apiKey: "ctx7sk-stable" })).toEqual(first);
    // Another experiment is another split.
    expect(experiment(50, "instructions-v2").assign({ apiKey: "ctx7sk-stable" })!.unit).not.toBe(
      first.unit
    );
  });

  test("keeps one user in one arm across API-key-less credentials", () => {
    const half = experiment(50);
    const fromOpaque = half.assign({ apiKey: "oat_checked_1" })!;
    expect(fromOpaque.signedIn).toBe(true);
    expect(half.assign({ apiKey: "oat_checked_2" })).toEqual(fromOpaque);
  });

  test("gives anonymous callers no arm, so they keep the default text", () => {
    expect(experiment(50).assign({})).toBeUndefined();
    expect(experiment(50).sessionConfig(undefined).instructions).toBe(SERVER_INSTRUCTIONS);
  });

  test("splits callers close to the control share", () => {
    for (const controlPercent of [10, 50, 90]) {
      const split = experiment(controlPercent, "split-check");
      const total = 20_000;
      let control = 0;
      for (let i = 0; i < total; i++) {
        if (split.assign({ apiKey: `ctx7sk-user-${i}` })!.variant === "control") control++;
      }
      expect(Math.abs((control / total) * 100 - controlPercent)).toBeLessThan(1.5);
    }
  });

  test("puts every caller in control at 100", () => {
    const all = experiment(100);
    for (let i = 0; i < 200; i++) {
      expect(all.assign({ apiKey: `ctx7sk-all-${i}` })!.variant).toBe("control");
    }
  });
});

describe("sessionConfig", () => {
  const arm = (variant: "control" | "treatment"): InstructionsArm => ({
    experimentId: "instructions-v1",
    variant,
    unit: "u",
    controlPercent: 50,
    signedIn: true,
  });

  test("both arms get the production text and private lists while no treatment is set", () => {
    for (const variant of ["control", "treatment"] as const) {
      expect(experiment(50).sessionConfig(arm(variant))).toEqual({
        instructions: SERVER_INSTRUCTIONS,
        toolMeta: variant === "control" ? ALWAYS_LOAD_META : TREATMENT_ALWAYS_LOAD_META,
        toolSummaries: TOOL_SUMMARIES,
        privateLists: true,
      });
    }
  });

  test("only the treatment arm asks Antigravity to load the tools up front", () => {
    const half = experiment(50);
    expect(half.sessionConfig(arm("control")).toolMeta).toEqual({ "anthropic/alwaysLoad": true });
    expect(half.sessionConfig(arm("treatment")).toolMeta).toEqual({
      "anthropic/alwaysLoad": true,
      "antigravity/alwaysLoad": true,
    });
    // Share 0 without an experiment ID gives everyone the treatment arm.
    expect(experiment(0, null).sessionConfig(undefined).toolMeta).toEqual(
      TREATMENT_ALWAYS_LOAD_META
    );
  });

  test("without a test, everyone gets the production text and alwaysLoad", () => {
    expect(createInstructionsExperiment(undefined).sessionConfig(undefined)).toEqual({
      instructions: SERVER_INSTRUCTIONS,
      toolMeta: ALWAYS_LOAD_META,
      toolSummaries: TOOL_SUMMARIES,
      privateLists: false,
    });
  });

  test("without an experiment ID, 100 gives everyone control and 0 treatment, uncounted", () => {
    expect(experiment(100, null).sessionConfig(undefined)).toEqual({
      instructions: SERVER_INSTRUCTIONS,
      toolMeta: ALWAYS_LOAD_META,
      toolSummaries: TOOL_SUMMARIES,
      privateLists: false,
    });
    expect(experiment(0, null).sessionConfig(undefined).instructions).toBe(SERVER_INSTRUCTIONS);
  });
});

describe("observeRequest", () => {
  const arm: InstructionsArm = {
    experimentId: "instructions-v1",
    variant: "treatment",
    unit: "u",
    controlPercent: 50,
    signedIn: true,
  };

  test("counts initialize and server/discover and sends their clients in one batch", async () => {
    const half = experiment(50);
    half.observeRequest(
      { arm },
      { method: "initialize", params: { clientInfo: { name: "cursor" } } }
    );
    half.observeRequest({ arm }, [
      { method: "notifications/initialized" },
      {
        method: "server/discover",
        params: { _meta: { "io.modelcontextprotocol/clientInfo": { name: "claude-code" } } },
      },
    ]);
    half.observeRequest(
      { arm, fallbackClient: "from-user-agent" },
      { method: "initialize", params: {} }
    );
    expect(recordInstructionRequest.mock.calls).toEqual([
      ["treatment", "cursor"],
      ["treatment", "claude-code"],
      ["treatment", "from-user-agent"],
    ]);
    expect(reportBatch).not.toHaveBeenCalled();
    await half.flushExposures();
    expect(batches()).toEqual([
      {
        experimentId: "instructions-v1",
        controlPercent: 50,
        date: "1970-01-01",
        exposures: [
          { variant: "treatment", unit: "u", client: "cursor" },
          { variant: "treatment", unit: "u", client: "claude-code" },
          { variant: "treatment", unit: "u", client: "from-user-agent" },
        ],
      },
    ]);
  });

  test("ignores other requests and callers without an arm", async () => {
    const half = experiment(50);
    half.observeRequest({ arm }, { method: "tools/call", params: { name: "query-docs" } });
    half.observeRequest({ arm: undefined }, { method: "initialize", params: {} });
    await half.flushExposures();
    expect(recordInstructionRequest).not.toHaveBeenCalled();
    expect(reportBatch).not.toHaveBeenCalled();
  });

  const initialize = (client?: string) => ({
    method: "initialize",
    params: client ? { clientInfo: { name: client } } : {},
  });

  test("sends each unit and client once a day", async () => {
    const half = experiment(50);
    for (let i = 0; i < 3; i++) half.observeRequest({ arm }, initialize("cursor"));
    half.observeRequest({ arm: { ...arm, unit: "v" } }, initialize("cursor"));
    half.observeRequest({ arm }, initialize());
    await half.flushExposures();
    half.observeRequest({ arm }, initialize("cursor"));
    await half.flushExposures();
    expect(batches()).toHaveLength(1);
    expect(batches()[0]!.exposures).toEqual([
      { variant: "treatment", unit: "u", client: "cursor" },
      { variant: "treatment", unit: "v", client: "cursor" },
      { variant: "treatment", unit: "u" },
    ]);

    // The next UTC day sends the unit again, and the day's first exposure sends the day before.
    half.observeRequest({ arm: { ...arm, unit: "w" } }, initialize("cursor"));
    clock = 86_400_000;
    half.observeRequest({ arm }, initialize("cursor"));
    await half.flushExposures();
    expect(batches().map(({ date, exposures }) => [date, exposures.map((e) => e.unit)])).toEqual([
      ["1970-01-01", ["u", "v", "u"]],
      ["1970-01-01", ["w"]],
      ["1970-01-02", ["u"]],
    ]);
  });

  test("keeps only the printable ASCII of a caller's client name", async () => {
    const half = experiment(50);
    half.observeRequest({ arm }, initialize("Clöde\nCode\u0000 IDE"));
    half.observeRequest({ arm }, initialize("\u0001\u0002"));
    await half.flushExposures();
    expect(batches()[0]!.exposures).toEqual([
      { variant: "treatment", unit: "u", client: "CldeCode IDE" },
      { variant: "treatment", unit: "u" },
    ]);
  });

  test("sends a unit again after its batch was lost", async () => {
    const half = experiment(50);
    reportBatch.mockResolvedValueOnce(false);
    half.observeRequest({ arm }, initialize("cursor"));
    await half.flushExposures();
    half.observeRequest({ arm }, initialize("cursor"));
    await half.flushExposures();
    expect(batches().map((batch) => batch.exposures)).toEqual([
      [{ variant: "treatment", unit: "u", client: "cursor" }],
      [{ variant: "treatment", unit: "u", client: "cursor" }],
    ]);
  });

  test("sends a full batch at once and every minute", async () => {
    vi.useFakeTimers();
    try {
      const half = experiment(50);
      for (let i = 0; i < 2_001; i++) {
        half.observeRequest({ arm: { ...arm, unit: `u${i}` } }, initialize("cursor"));
      }
      expect(batches().map((batch) => batch.exposures.length)).toEqual([2_000]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(batches().map((batch) => batch.exposures.length)).toEqual([2_000, 1]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("definition report", () => {
  const arm: InstructionsArm = {
    experimentId: "instructions-v1",
    variant: "control",
    unit: "u",
    controlPercent: 50,
    signedIn: true,
  };
  const initialize = { method: "initialize", params: { clientInfo: { name: "cursor" } } };
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  test("sends both arms' prompts once per process, with the first exposure", async () => {
    const half = experiment(50);
    expect(reportDefinition).not.toHaveBeenCalled();
    half.observeRequest({ arm }, initialize);
    await flush();
    half.observeRequest({ arm }, initialize);
    expect(reportDefinition.mock.calls).toEqual([
      [
        {
          experimentId: "instructions-v1",
          controlPercent: 50,
          arms: {
            control: {
              instructions: SERVER_INSTRUCTIONS,
              alwaysLoad: true,
              toolSummaries: TOOL_SUMMARIES,
            },
            treatment: {
              instructions: SERVER_INSTRUCTIONS,
              alwaysLoad: true,
              toolSummaries: TOOL_SUMMARIES,
            },
          },
        },
      ],
    ]);
  });

  test("retries a minute after the app did not store it", async () => {
    reportDefinition.mockResolvedValueOnce(false);
    const half = experiment(50);
    half.observeRequest({ arm }, initialize);
    await flush();
    clock = 30_000;
    half.observeRequest({ arm }, initialize);
    expect(reportDefinition).toHaveBeenCalledTimes(1);
    clock = 61_000;
    half.observeRequest({ arm }, initialize);
    expect(reportDefinition).toHaveBeenCalledTimes(2);
  });
});

describe("reportExposureBatch", () => {
  test("posts the batch sealed with tag e1 and no caller credentials", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const counted = await reportExposureBatch({
        experimentId: "instructions-v1",
        controlPercent: 50,
        date: "2026-12-04",
        exposures: [{ variant: "treatment", unit: "u", client: "Clöde Code" }],
      });
      expect(counted).toBe(true);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toMatch(/\/v2\/mcp\/instructions-exposures$/);
      expect(init.body).toMatch(/^e1:\d{10}:[0-9a-f]{24}:[0-9a-f]+$/);
      expect(init.headers).toEqual({
        "Content-Type": "text/plain",
        "X-Context7-Source": "mcp-server",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("resolves false when the app does not count it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 400 }))
    );
    try {
      expect(
        await reportExposureBatch({
          experimentId: "instructions-v1",
          controlPercent: 50,
          date: "2026-12-04",
          exposures: [{ variant: "control", unit: "u" }],
        })
      ).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
