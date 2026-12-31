import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execSync } from "node:child_process";
import { spawn, type ChildProcess } from "node:child_process";
import { createDecipheriv, createHash, createHmac } from "node:crypto";
import http from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { createInstructionsExperiment } from "../src/lib/instructions-experiment.js";
import type { InstructionsVariant } from "../src/lib/types.js";
import {
  CLAUDE_CODE_INSTRUCTIONS_LIMIT,
  EXPERIMENTAL_INSTRUCTIONS,
  SERVER_INSTRUCTIONS,
  serverInstructions,
  GUIDE_TOOL_SUMMARIES,
  TOOL_SUMMARIES,
} from "../src/lib/server-instructions.js";
import { MCP_TOOL_NAMES, QUERY_DOCS_TOOL, RESOLVE_LIBRARY_ID_TOOL } from "../src/lib/tool-names.js";

// End-to-end tests: the real built binary (dist/index.js) is exercised over
// both transports (spawned HTTP server, spawned stdio child) by both protocol
// eras (modern 2026-07-28 pinned, legacy 2025 handshake). The Context7 API is
// stubbed with a local HTTP server via CONTEXT7_API_URL, which also records
// requests so arg aliasing and client-info propagation can be asserted at the
// wire.

const PKG_ROOT = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const DIST = path.join(PKG_ROOT, "dist", "index.js");
/** Every tool listed with all experimental tools on. The code navigation tools are gone. */
const EXPERIMENTAL_CATALOG = [
  "resolve-library-id",
  "query-docs",
  "submit-docs-feedback",
  "get-upgrade-guide",
  "grep-code",
  "glob-code",
  "read-code",
  "find-symbol",
  "diff-code",
];
const MODULE_LOAD_RECORDER = path.join(PKG_ROOT, "test", "fixtures", "module-load-recorder.mjs");
const BASE_PORT = 43117;
const STUB_DOCS = "stub docs text";
const EMPTY_CONTEXT_QUERY = "force-empty-context";
const NO_RESULTS_QUERY = "force-no-results";
const FILTERED_NO_RESULTS_QUERY = "force-filtered-no-results";
const UPSTREAM_ERROR_QUERY = "force-upstream-error";
const SLOW_CONTEXT_QUERY = "force-slow-context";
const INVALID_JSON_QUERY = "force-invalid-json";
const STUB_CODE = "stub code text";
const CODE_TASK_ID = "AbCdEfGhIjKlMnOpQrStUv";
let codeTaskCreatedAt: number;
const CODE_INDEXING_QUERY = "force-code-indexing";
const CODE_NO_SOURCE_QUERY = "force-code-no-source";
const CODE_GATEWAY_QUERY = "force-code-gateway";
const CODE_BAD_TAG_QUERY = "force-code-bad-tag";
const STUB_UPGRADE_GUIDE = "# Upgrading Next.js from 14 to 16";
const PREPARING_FROM_VERSION = "13";
const UNKNOWN_FROM_VERSION = "99";
const UNAVAILABLE_FROM_VERSION = "12";
/** A deployment without the endpoint answers a plain 404. */
const MISSING_ENDPOINT_FROM_VERSION = "98";
const CLIENT_IP_ASSERTION_KEY = "0123456789abcdef".repeat(4);
/** team_a's skill in the stub's team skills snapshot; the ctx7sk-team-N keys are team_a's. */
const TEAM_SKILL_MD =
  "---\nname: team-guide\ndescription: How the team ships.\n---\n# Team guide\n";
const TEAM_NOTES_MD = "# Release notes\n";
const sha256Digest = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const TEAM_FILES = new Map(
  [TEAM_SKILL_MD, TEAM_NOTES_MD].map((text) => [sha256Digest(text), text] as const)
);
const TEAM_SKILL = {
  uri: "skill://team-guide/SKILL.md",
  frontmatter: { name: "team-guide", description: "How the team ships." },
  resources: [
    ["skill://team-guide/SKILL.md", TEAM_SKILL_MD],
    ["skill://team-guide/references/notes.md", TEAM_NOTES_MD],
  ].map(([uri, text]) => ({ uri, digest: sha256Digest(text), size: Buffer.byteLength(text) })),
};
const INVALID_OAUTH_TOKEN_BODY = {
  error: "invalid_oauth_token",
  message: "Invalid or expired OAuth token. Please re-authenticate to obtain a new token.",
};
const INVALID_API_KEY_BODY = {
  error: "invalid_api_key",
  message:
    "Invalid API key. Please check your API key. API keys should start with 'ctx7sk' prefix.",
};

function decryptClientIpAssertion(value: string): string {
  const [version, timestamp, nonceHex, ciphertextAndTagHex] = value.split(":");
  const ciphertextAndTag = Buffer.from(ciphertextAndTagHex, "hex");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(CLIENT_IP_ASSERTION_KEY, "hex"),
    Buffer.from(nonceHex, "hex")
  );
  decipher.setAAD(Buffer.from(`${version}:${timestamp}`, "utf8"));
  decipher.setAuthTag(ciphertextAndTag.subarray(-16));
  return Buffer.concat([
    decipher.update(ciphertextAndTag.subarray(0, -16)),
    decipher.final(),
  ]).toString("utf8");
}

interface RecordedRequest {
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
}

const requests: RecordedRequest[] = [];
const feedbackBodies: unknown[] = [];
/** Bodies of the team skills usage reports the stub accepted. */
const teamSkillsUsageReports: {
  entries: { teamspace: string; skill?: string; kind: string; count: number; callers: string[] }[];
  dropped: number;
}[] = [];
let stubServer: http.Server;
let hostedShare = 50;
/** The docs feedback percentage of the tool rollout that the stub answers. */
let feedbackPercent = 0;
let childEnv: Record<string, string>;
let httpChild: ChildProcess;
let httpUrl: string;
let metricsUrl: string;

function operationCount(exported: string, method: string): number {
  return exported
    .split("\n")
    .filter(
      (line) =>
        line.startsWith("mcp_server_operation_duration_count{") &&
        line.includes(`mcp_method_name="${method}"`)
    )
    .reduce((total, line) => total + Number(line.slice(line.lastIndexOf(" ") + 1)), 0);
}

function getFreePort(): Promise<number> {
  const server = http.createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      server.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

const definitionBodies: string[] = [];
/** Sealed bodies of the exposure batches the stub accepted. */
const exposureBatchBodies: string[] = [];
// The treatment text comes from the config, as on the hosted server.
const stubExperimentConfig = {
  experimentId: "it-test",
  controlPercent: 50,
  treatment: {
    instructions: "Remote treatment first line.\n\nRemote treatment rules.",
    toolSummaries: {
      resolveLibraryId: "Remote resolve summary.",
      queryDocs: "Remote query-docs summary.",
    },
  },
};

function startStubApi(): Promise<string> {
  stubServer = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://stub.local");
    const apiPath = url.pathname.replace(/^\/api/, "");
    requests.push({ path: apiPath, query: url.searchParams, headers: req.headers });
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
    if (apiPath === "/v2/mcp/instructions-experiment" && req.method === "GET") {
      // The A/B test's config, which the app keeps in Redis.
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(stubExperimentConfig));
      return;
    }
    if (
      apiPath === "/v2/mcp/instructions-experiment" ||
      apiPath === "/v2/mcp/instructions-exposures"
    ) {
      const bodies = apiPath.endsWith("experiment") ? definitionBodies : exposureBatchBodies;
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("end", () => {
        bodies.push(body);
        res.statusCode = 204;
        res.end();
      });
      return;
    }
    if (apiPath === "/v2/feedback") {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("end", () => {
        feedbackBodies.push(JSON.parse(body));
        res.statusCode = 201;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ id: "stub-feedback" }));
      });
      return;
    }
    if (apiPath === "/v2/version-upgrade-guide") {
      const fromVersion = url.searchParams.get("fromVersion");
      if (fromVersion === PREPARING_FROM_VERSION) {
        res.statusCode = 202;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            status: "preparing",
            retryAfter: 90,
            message: "Indexing the source of next.js 13.0.0.",
          })
        );
      } else if (fromVersion === UNAVAILABLE_FROM_VERSION) {
        res.statusCode = 503;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: "guide_unavailable",
            message: "The upgrade guide for Next.js 12.0.0 -> 16.0.0 could not be prepared.",
          })
        );
      } else if (fromVersion === MISSING_ENDPOINT_FROM_VERSION) {
        res.statusCode = 404;
        res.setHeader("Content-Type", "text/html");
        res.end("<html>Not Found</html>");
      } else if (url.searchParams.get("page") === "9") {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: "page_out_of_range",
            message: "This guide has 3 pages; page 9 does not exist. Ask for a page from 1 to 3.",
          })
        );
      } else if (fromVersion === UNKNOWN_FROM_VERSION) {
        res.statusCode = 404;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({ error: "version_not_found", message: "No release 99 of next.js." })
        );
      } else {
        res.setHeader("Content-Type", "text/plain");
        res.end(STUB_UPGRADE_GUIDE);
      }
      return;
    }
    if (apiPath === "/internal/mcp/lazy-auth") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ hosted: hostedShare }));
      return;
    }
    if (apiPath === "/internal/mcp/tool-rollout") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          version: String(feedbackPercent),
          percents: { "submit-docs-feedback": feedbackPercent, "a-newer-tool": 100 },
          excluded: [],
        })
      );
      return;
    }
    if (apiPath === "/internal/mcp/experimental-tools-snapshot") {
      // Stands in for the app's snapshot (the hosted HTTP server holds the assertion key): the
      // ctx7sk-exp-code-N keys' user turned on the code tools by their old name query-code (and an
      // unknown tool), the ctx7sk-exp-all-N keys' user turned on all; ctx7sk-exp-fail-N and every
      // other credential are not in it.
      if (!req.headers["x-context7-mcp-assertion"]) {
        res.statusCode = 401;
        res.end();
        return;
      }
      const sha = (key: string) => createHash("sha256").update(key).digest("hex");
      const apiKeys: Record<string, string> = {};
      for (let n = 1; n <= 9; n++) {
        apiKeys[sha(`ctx7sk-exp-code-${n}`)] = "user_code";
        apiKeys[sha(`ctx7sk-exp-all-${n}`)] = "user_all";
        apiKeys[sha(`ctx7sk-exp-nav-${n}`)] = "user_nav";
        apiKeys[sha(`ctx7sk-exp-off-${n}`)] = "user_off";
        apiKeys[sha(`ctx7sk-exp-nocode-${n}`)] = "user_nocode";
      }
      res.setHeader("Content-Type", "application/json");
      res.setHeader("ETag", '"1"');
      res.end(
        JSON.stringify({
          version: "1",
          users: {
            user_code: { all: false, tools: ["query-code", "not-a-tool"] },
            user_all: { all: true, tools: [] },
            user_nav: { all: false, tools: ["code-navigation"] },
            user_off: { all: true, tools: [], off: ["query-docs"] },
            user_nocode: { all: true, tools: [], off: ["query-docs", "code-tools"] },
          },
          apiKeys,
        })
      );
      return;
    }
    if (
      apiPath === "/internal/mcp/team-skills-snapshot" ||
      apiPath === "/internal/mcp/team-skills-file" ||
      apiPath === "/internal/mcp/team-skills-usage"
    ) {
      // Stands in for the app's team skills routes: teamspace team_a installed team-guide, and
      // the ctx7sk-team-N keys are its members'. Each route takes only its own assertion.
      const assertion = req.headers["x-context7-mcp-assertion"];
      let subject: string | undefined;
      try {
        subject = typeof assertion === "string" ? decryptClientIpAssertion(assertion) : undefined;
      } catch {
        subject = undefined;
      }
      if (subject !== apiPath.slice("/internal/mcp/".length)) {
        res.statusCode = 401;
        res.end();
        return;
      }
      if (apiPath === "/internal/mcp/team-skills-usage") {
        let body = "";
        req.on("data", (chunk: Buffer) => (body += chunk.toString()));
        req.on("end", () => {
          teamSkillsUsageReports.push(JSON.parse(body));
          res.statusCode = 204;
          res.end();
        });
        return;
      }
      if (apiPath === "/internal/mcp/team-skills-file") {
        const text =
          url.searchParams.get("teamspace") === "team_a"
            ? TEAM_FILES.get(url.searchParams.get("digest") ?? "")
            : undefined;
        res.statusCode = text === undefined ? 404 : 200;
        res.end(text);
        return;
      }
      const apiKeys: Record<string, string> = {};
      for (let n = 1; n <= 9; n++) {
        apiKeys[createHash("sha256").update(`ctx7sk-team-${n}`).digest("hex")] = "team_a";
      }
      res.setHeader("Content-Type", "application/json");
      res.setHeader("ETag", '"1"');
      res.end(
        JSON.stringify({ version: "1", teams: { team_a: [TEAM_SKILL] }, apiKeys, users: {} })
      );
      return;
    }
    if (apiPath === "/v2/mcp/experimental-tools") {
      // Stands in for the dashboard choice: ctx7sk-exp-code turned on the code tools by their old
      // name query-code, ctx7sk-exp-nav by the removed group code-navigation,
      // ctx7sk-exp-all turned on all experimental tools (the app lists none of them here, as
      // for a tool it does not know yet), ctx7sk-exp-off did too but turned query-docs off,
      // ctx7sk-exp-fail cannot be read, every other
      // credential turned on nothing.
      if (bearer.startsWith("ctx7sk-exp-fail")) {
        res.statusCode = 500;
        res.end();
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          all: bearer.startsWith("ctx7sk-exp-all") || bearer.startsWith("ctx7sk-exp-off"),
          ...(bearer.startsWith("ctx7sk-exp-off") && { off: ["query-docs"] }),
          tools: bearer.startsWith("ctx7sk-exp-code")
            ? ["query-code", "not-a-tool"]
            : bearer.startsWith("ctx7sk-exp-nav")
              ? ["code-navigation"]
              : [],
        })
      );
      return;
    }
    if (apiPath === "/v2/auth/check") {
      // Mirrors context7app: the middleware answers invalid_oauth_token for a
      // rejected oat_ bearer, the handler answers 204 for an accepted one.
      if (bearer.startsWith("oat_outage")) {
        res.statusCode = 503;
        res.end();
      } else if (bearer.startsWith("oat_") && !bearer.startsWith("oat_valid")) {
        res.statusCode = 401;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(INVALID_OAUTH_TOKEN_BODY));
      } else {
        res.statusCode = 204;
        res.end();
      }
      return;
    }
    if (apiPath === "/v2/context" && bearer.startsWith("oat_") && !bearer.startsWith("oat_valid")) {
      res.statusCode = 401;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(INVALID_OAUTH_TOKEN_BODY));
      return;
    }
    if (apiPath === "/v2/context" && bearer.startsWith("ctx7sk-invalid")) {
      res.statusCode = 401;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(INVALID_API_KEY_BODY));
      return;
    }
    const query = url.searchParams.get("query");
    if (
      (query === "monthly-block" && !bearer) ||
      query === "control" ||
      query === "short-limit" ||
      query === "paid-limit"
    ) {
      res.writeHead(429, {
        "Content-Type": "application/json",
        ...(query !== "control" &&
          req.headers["x-context7-lazy-auth"] === "offered" && { "X-Context7-Lazy-Auth": "1" }),
        "Context7-Quota-Tier": query === "paid-limit" ? "free" : "anonymous",
      });
      res.end(
        JSON.stringify({
          error: query === "short-limit" ? "rate_limited" : "Quota Exceeded",
          message: query,
        })
      );
      return;
    }
    if (apiPath === "/v2/libs/search") {
      res.setHeader("Content-Type", "application/json");
      if (url.searchParams.get("query") === INVALID_JSON_QUERY) {
        res.end("not-json");
        return;
      }
      if (url.searchParams.get("query") === NO_RESULTS_QUERY) {
        res.end(JSON.stringify({ results: [] }));
        return;
      }
      if (url.searchParams.get("query") === FILTERED_NO_RESULTS_QUERY) {
        res.end(JSON.stringify({ results: [], searchFilterApplied: true }));
        return;
      }
      res.end(
        JSON.stringify({
          results: [
            {
              id: "/vercel/next.js",
              title: "Next.js",
              description: "The React Framework",
              branch: "main",
              lastUpdateDate: "2026-01-01",
              state: "finalized",
              totalTokens: 100,
              totalSnippets: 10,
            },
          ],
        })
      );
    } else if (apiPath === "/v2/context") {
      if (url.searchParams.get("query") === UPSTREAM_ERROR_QUERY) {
        res.statusCode = 503;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ message: "stub upstream failure" }));
        return;
      }
      res.setHeader("Content-Type", "text/plain");
      if (url.searchParams.get("query") === SLOW_CONTEXT_QUERY) {
        setTimeout(() => res.end(STUB_DOCS), 500);
        return;
      }
      res.end(url.searchParams.get("query") === EMPTY_CONTEXT_QUERY ? "" : STUB_DOCS);
    } else if (apiPath === `/v2/code/tasks/${CODE_TASK_ID}`) {
      res.setHeader("X-Context7-Task-Created", String(codeTaskCreatedAt));
      if (requests.filter((request) => request.path === apiPath).length > 1) {
        res.setHeader("X-Context7-Task-Stored", "1");
      }
      res.end(STUB_CODE);
    } else if (apiPath === "/v2/code") {
      const query = url.searchParams.get("pattern");
      if (query === CODE_INDEXING_QUERY) {
        res.statusCode = 202;
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Retry-After", "30");
        res.end(
          JSON.stringify({
            error: "indexing",
            message: "The source of /vercel/next.js at v15.5.0 is being indexed.",
            retryAfter: 30,
          })
        );
        return;
      }
      if (query === CODE_NO_SOURCE_QUERY) {
        res.statusCode = 422;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: "no_source",
            message: "Source code search is not available for /websites/x.",
          })
        );
        return;
      }
      if (query === CODE_GATEWAY_QUERY) {
        res.statusCode = 502;
        res.setHeader("Content-Type", "text/html");
        res.end("<html>Bad Gateway</html>");
        return;
      }
      if (query === CODE_BAD_TAG_QUERY) {
        res.statusCode = 503;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: "index_failed",
            message:
              'Git tag "v0" of /vercel/next.js could not be indexed; the tag may not exist. Docs versions: v15.5.0.',
          })
        );
        return;
      }
      res.setHeader("Content-Type", "text/plain");
      res.end(query === "force-empty-code" ? "0 matching lines" : STUB_CODE);
    } else if (apiPath === "/v2/code/diff") {
      const base = url.searchParams.get("base");
      if (base === "v-indexing") {
        res.statusCode = 202;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: "indexing",
            message:
              'Git tag "v-indexing" of /colinhacks/zod is being indexed. Call again in about 30 seconds, and keep calling until it answers, for up to 3 minutes.',
            retryAfter: 30,
          })
        );
        return;
      }
      if (base === "v0") {
        res.statusCode = 503;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: "index_failed",
            message:
              'Git tag "v0" of /colinhacks/zod could not be indexed; the tag may not exist. Docs versions: v3.24.2.',
          })
        );
        return;
      }
      res.setHeader("Content-Type", "text/plain");
      res.end(
        `${STUB_CODE}\n\nNext: query-code operation "read" with path "src/types.ts" shows the new file`
      );
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  return new Promise((resolve, reject) => {
    const handleListenError = (error: Error) => {
      stubServer.close();
      reject(error);
    };
    stubServer.once("error", handleListenError);
    stubServer.listen(0, "127.0.0.1", () => {
      stubServer.off("error", handleListenError);
      const address = stubServer.address() as { port: number };
      resolve(`http://127.0.0.1:${address.port}/api`);
    });
  });
}

interface HttpChildOptions {
  environment?: Record<string, string>;
  nodeArgs?: string[];
  port?: number;
}

function startHttpChild(
  options: HttpChildOptions = {}
): Promise<{ child: ChildProcess; stderr: () => string; url: string }> {
  return new Promise((resolve, reject) => {
    const port = options.port ?? BASE_PORT;
    const child = spawn(
      process.execPath,
      [...(options.nodeArgs ?? []), DIST, "--transport", "http", "--port", String(port)],
      { env: options.environment ?? childEnv, stdio: ["ignore", "ignore", "pipe"] }
    );
    let stderr = "";
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      // The binary retries on EADDRINUSE, so parse the actual port it settled on.
      const match = stderr.match(/running on HTTP at (http:\/\/localhost:\d+\/mcp)/);
      if (match) resolve({ child, stderr: () => stderr, url: match[1] });
    });
    child.once("exit", (code) => {
      reject(new Error(`HTTP server exited before listening (code ${code}): ${stderr}`));
    });
  });
}

beforeAll(async () => {
  execSync("pnpm build", { cwd: PKG_ROOT, stdio: "pipe" });
  const stubUrl = await startStubApi();
  const metricsPort = await getFreePort();
  metricsUrl = `http://127.0.0.1:${metricsPort}/metrics`;
  // getDefaultEnvironment() inherits only safe vars, so a real
  // CONTEXT7_API_KEY in the parent shell cannot leak into the children.
  childEnv = {
    ...getDefaultEnvironment(),
    CONTEXT7_API_URL: stubUrl,
    OTEL_EXPORTER_PROMETHEUS_HOST: "127.0.0.1",
    OTEL_EXPORTER_PROMETHEUS_PORT: String(metricsPort),
    MCP_CLIENT_IP_ASSERTION_KEY: CLIENT_IP_ASSERTION_KEY,
    MCP_AUTH_ENFORCEMENT: "required",
  };
  ({ child: httpChild, url: httpUrl } = await startHttpChild());
}, 120_000);

afterAll(() => {
  httpChild?.kill();
  stubServer?.close();
});

test("reports the bound port when port zero requests an ephemeral port", async () => {
  const { child, url } = await startHttpChild({ port: 0 });
  try {
    expect(new URL(url).port).not.toBe("0");

    const response = await fetch(new URL("/ping", url));
    expect(response.ok).toBe(true);
    await expect(response.json()).resolves.toMatchObject({ status: "ok" });
  } finally {
    child.kill();
  }
});

// A modern query-docs call over a caller-chosen agent, so tests control socket reuse.
function callQueryDocsOver(url: string, agent: http.Agent, query: string) {
  return new Promise<{ status: number; connection: string | undefined }>((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: "POST",
        agent,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer ctx7sk-local-test",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": "query-docs",
        },
      },
      (res) => {
        res.resume();
        res.on("end", () =>
          resolve({ status: res.statusCode!, connection: res.headers.connection })
        );
      }
    );
    req.on("error", reject);
    req.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "query-docs",
          arguments: { libraryId: "/vercel/next.js", query },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      })
    );
  });
}

describe("HTTP shutdown", () => {
  test("serves requests that arrive on a kept-alive socket during shutdown", async () => {
    const { child, url } = await startHttpChild({ port: 0 });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    // One socket, so the second request reuses the connection of the first.
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const inFlight = callQueryDocsOver(url, agent, SLOW_CONTEXT_QUERY);
      await new Promise((resolve) => setTimeout(resolve, 100));
      child.kill("SIGTERM");
      // Queued behind the in-flight call, so it reaches the server after SIGTERM.
      const afterSignal = callQueryDocsOver(url, agent, "app router");

      expect((await inFlight).status).toBe(200);
      expect(await afterSignal).toEqual({ status: 200, connection: "close" });
      expect(await exited).toBe(0);
    } finally {
      agent.destroy();
      child.kill();
    }
  });

  test("exits cleanly when a request in flight at SIGTERM leaves its socket open", async () => {
    const { child, url } = await startHttpChild({ port: 0 });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    const agent = new http.Agent({ keepAlive: true });
    try {
      const inFlight = callQueryDocsOver(url, agent, SLOW_CONTEXT_QUERY);
      await new Promise((resolve) => setTimeout(resolve, 100));
      child.kill("SIGTERM");

      // The response began before SIGTERM, so it keeps the socket alive and the
      // client sends nothing more; shutdown must still finish inside its limit.
      expect(await inFlight).toEqual({ status: 200, connection: "keep-alive" });
      expect(await exited).toBe(0);
    } finally {
      agent.destroy();
      child.kill();
    }
  });
});

async function connect(transportKind: "http" | "stdio", era: "modern" | "legacy") {
  const client = new Client(
    { name: "test-harness", version: "1.0.0" },
    era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : undefined
  );
  const transport =
    transportKind === "http"
      ? new StreamableHTTPClientTransport(new URL(httpUrl), {
          // Parseable UA so the legacy-HTTP fallback path (no protocol client
          // info) is observable; modern clients must beat it via the envelope.
          requestInit: {
            headers: {
              Authorization: "Bearer ctx7sk-local-test",
              "user-agent": "ua-fallback/9.9.9",
              "x-forwarded-for": "attacker-selected-bucket, 203.0.113.77",
            },
          },
        })
      : new StdioClientTransport({ command: process.execPath, args: [DIST], env: childEnv });
  await client.connect(transport);
  return client;
}

describe("OAuth discovery", () => {
  test("advertises Clerk for user OAuth and Context7 for enterprise auth", async () => {
    const metadataUrl = new URL("/.well-known/oauth-protected-resource", httpUrl);
    const response = await fetch(metadataUrl);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      resource: "https://mcp.context7.com",
      authorization_servers: ["https://clerk.context7.com", "https://context7.com"],
    });
  });

  test.each([
    ["/mcp", "/.well-known/oauth-protected-resource/mcp"],
    ["/mcp/oauth", "/.well-known/oauth-protected-resource/mcp/oauth"],
  ])("advertises endpoint-specific metadata for %s", async (endpoint, metadataPath) => {
    const response = await fetch(new URL(metadataPath, httpUrl));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      resource: `https://mcp.context7.com${endpoint}`,
      authorization_servers: ["https://clerk.context7.com", "https://context7.com"],
    });
  });

  test("serves the SEP-2127 server card at /mcp/server-card", async () => {
    const response = await fetch(new URL("/mcp/server-card", httpUrl));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/application\/mcp-server-card\+json/);
    const card = await response.json();
    expect(card).toMatchObject({
      $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
      name: "io.github.upstash/context7",
      remotes: [{ type: "streamable-http", url: "https://mcp.context7.com/mcp" }],
    });
    expect(card.description.length).toBeLessThanOrEqual(100);
    expect(card.remotes[0].headers).toEqual([
      expect.objectContaining({ name: "Authorization", isRequired: false, isSecret: true }),
    ]);
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(response.headers.get("access-control-expose-headers")).toBe("ETag");

    const etag = response.headers.get("etag");
    expect(etag).toBeTruthy();
    // node:http, because fetch adds Cache-Control: no-cache to conditional requests.
    const status = await new Promise<number | undefined>((resolve, reject) => {
      http
        .get(
          new URL("/mcp/server-card", httpUrl),
          { headers: { "If-None-Match": etag! } },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          }
        )
        .on("error", reject);
    });
    expect(status).toBe(304);
  });
});

describe("rejected request logs", () => {
  // A 2026-07-28 envelope without the MCP-Protocol-Version header, which the SDK refuses.
  const envelopeBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  });

  test("name the client from the User-Agent", async () => {
    const server = await startHttpChild({
      environment: { ...childEnv, MCP_AUTH_ENFORCEMENT: "observe" },
      port: await getFreePort(),
    });
    const post = (headers: Record<string, string>) =>
      fetch(server.url, {
        method: "POST",
        headers: { Accept: "application/json, text/event-stream", ...headers },
        body: envelopeBody,
      });
    try {
      const json = { "Content-Type": "application/json" };
      expect((await post({ ...json, "User-Agent": "Probe-Client/1.2.3 (test)" })).status).toBe(400);
      expect((await post({ ...json, "User-Agent": "" })).status).toBe(400);
      expect((await post({ ...json, "User-Agent": "a=userAgent=x/1" })).status).toBe(400);
      expect((await post({ "Content-Type": "text/plain", "User-Agent": "other/9" })).status).toBe(
        415
      );

      const lines = server
        .stderr()
        .split("\n")
        .filter((line) => line.startsWith("MCP handler error:"));
      expect(lines).toHaveLength(4);
      expect(lines[0]).toMatch(/\(version-header-missing\).* userAgent=probe-client\/1\.2\.3$/);
      expect(lines[1]).toMatch(/ userAgent=unknown\/unknown$/);
      expect(lines[2]).toMatch(/ userAgent=a\/1$/);
      expect(lines[3]).toMatch(/^MCP handler error: Unsupported Media Type.* userAgent=other\/9$/);
    } finally {
      server.child.kill();
    }
  });
});

// A malformed body fails inside express.json(), which calls next(err). That
// jumps past every 3-arg middleware — CORS, both /mcp routes (so neither the
// auth check nor handleMcpRequest's catch runs) and the catch-all 404 — and
// used to land in Express's default handler and its HTML stack trace.
describe.each(["/mcp", "/mcp/oauth"])("malformed JSON body on %s", (endpoint) => {
  test("answers with a sanitized JSON-RPC parse error", async () => {
    const response = await fetch(new URL(endpoint, httpUrl), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        // Credentials ride along on real traffic, so assert they are not echoed.
        Authorization: "Bearer ctx7sk-parse-error-canary",
      },
      body: '{"jsonrpc":"2.0","method":"tools/list","params":{"leak-canary":',
    });

    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    // The throw happens upstream of the CORS middleware, so browser clients see
    // a CORS failure instead of the 400 unless the headers are restored.
    expect(response.headers.get("access-control-allow-origin")).toBe("*");

    const raw = await response.text();
    for (const leak of [
      "node_modules",
      "body-parser",
      "raw-body",
      "SyntaxError",
      "<html",
      "<pre",
      "at JSON.parse",
      PKG_ROOT,
      "leak-canary",
      "ctx7sk-parse-error-canary",
    ]) {
      expect(raw).not.toContain(leak);
    }

    expect(JSON.parse(raw)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32700, message: "Parse error" },
      id: null,
    });
  });
});

// body-parser refuses some bodies before JSON.parse is reached. Those are still
// client mistakes, so they keep the status it assigned instead of being
// reported as a server fault that invites the client to retry forever.
test("keeps an oversized body a sanitized 413 rather than a 500", async () => {
  const response = await fetch(new URL("/mcp", httpUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // Comfortably past express.json()'s 100kb default limit.
    body: JSON.stringify({ jsonrpc: "2.0", padding: "A".repeat(200_000) }),
  });

  expect(response.status).toBe(413);
  expect(response.headers.get("content-type")).toMatch(/^application\/json/);

  const raw = await response.text();
  for (const leak of ["node_modules", "PayloadTooLargeError", "<html", "<pre", PKG_ROOT]) {
    expect(raw).not.toContain(leak);
  }
  expect(JSON.parse(raw)).toEqual({
    jsonrpc: "2.0",
    error: { code: -32600, message: "Invalid Request" },
    id: null,
  });
});

// The parser is mounted on the MCP router only. A malformed body sent anywhere
// else never reaches it, so the route answers on its own terms: /ping is
// GET-only and an unknown path is unknown, and both land on the catch-all 404
// exactly as they would with a well-formed body.
describe.each(["/ping", "/does-not-exist"])("malformed JSON body on %s", (path) => {
  test("follows that route's own contract rather than JSON-RPC", async () => {
    const response = await fetch(new URL(path, httpUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: "not_found",
      message: "Endpoint not found. Use /mcp for MCP protocol communication.",
    });
  });
});

// Guard against over-classifying: only body-parser's entity.parse.failed is a
// parse error. These bodies parse fine and must keep their existing SDK-issued
// codes rather than collapsing into -32700.
describe.each([
  ["a non-JSON-RPC object", '{"hello":"world"}', 400, -32600],
  ["an empty body", "", 400, -32600],
])("valid JSON: %s", (_label, body, status, code) => {
  test("is not reported as a parse error", async () => {
    const response = await fetch(new URL("/mcp", httpUrl), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: "Bearer ctx7sk-local-test",
      },
      body,
    });

    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
  });
});

describe("HTTP API key headers", () => {
  test("accepts the advertised X-Context7-API-Key header", async () => {
    const apiKey = "ctx7sk-advertised-header-test";
    const client = new Client({ name: "api-key-header-test", version: "1.0.0" });

    await client.connect(
      new StreamableHTTPClientTransport(new URL(httpUrl), {
        requestInit: { headers: { "X-Context7-API-Key": apiKey } },
      })
    );

    try {
      requests.length = 0;
      await client.callTool({
        name: "query-docs",
        arguments: { libraryId: "/vercel/next.js", query: "app router" },
      });

      const apiCall = requests.find((request) => request.path === "/v2/context");
      expect(apiCall?.headers.authorization).toBe(`Bearer ${apiKey}`);
    } finally {
      await client.close();
    }
  });
});

/** Calls a tool and returns the /v2/code request it sent, if any. */
async function sent(client: Client, name: string, args: Record<string, unknown>) {
  const before = requests.length;
  const result = await client.callTool({ name, arguments: args });
  const request = requests.slice(before).find((candidate) => candidate.path === "/v2/code");
  return { result, query: request?.query };
}

describe("experimental tools", () => {
  // The experimental tool list differs per caller, so a shared cache must not serve it to others.
  async function toolsListCacheScope(
    transport: StreamableHTTPClientTransport | StdioClientTransport
  ) {
    const client = new Client(
      { name: "experimental-test", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } }
    );
    await client.connect(transport);
    try {
      return ((await client.listTools()) as { cacheScope?: string }).cacheScope;
    } finally {
      await client.close();
    }
  }

  const httpTransport = (url: string, apiKey = "ctx7sk-local-test") =>
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
    });
  const stdioTransport = (env: Record<string, string>) =>
    new StdioClientTransport({ command: process.execPath, args: [DIST], env });

  async function withTransport<T>(
    transport: StreamableHTTPClientTransport | StdioClientTransport,
    run: (client: Client) => Promise<T>
  ): Promise<T> {
    const client = new Client({ name: "experimental-test", version: "1.0.0" });
    await client.connect(transport);
    try {
      return await run(client);
    } finally {
      await client.close();
    }
  }
  const withClient = <T>(url: string, run: (client: Client) => Promise<T>, apiKey?: string) =>
    withTransport(httpTransport(url, apiKey), run);
  const toolNames = (url: string) =>
    withClient(url, async (client) => (await client.listTools()).tools.map((tool) => tool.name));

  test("marks tools/list private over HTTP for a signed-in caller", async () => {
    // The test server requires a credential, so an anonymous HTTP list is covered over stdio.
    expect(await toolsListCacheScope(httpTransport(httpUrl))).toBe("private");
  });

  test("marks tools/list private over stdio only with CONTEXT7_EXPERIMENTAL=1", async () => {
    expect(await toolsListCacheScope(stdioTransport(childEnv))).toBe("public");
    expect(
      await toolsListCacheScope(stdioTransport({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" }))
    ).toBe("private");
  });

  test("serves the production text over HTTP and stdio without a test, with the experimental sections only when those tools are on", async () => {
    const instructions = (transport: StreamableHTTPClientTransport | StdioClientTransport) =>
      withTransport(transport, async (client) => client.getInstructions() ?? "");
    const httpText = await instructions(httpTransport(httpUrl));
    expect(httpText).toBe(serverInstructions({ base: SERVER_INSTRUCTIONS }));
    expect(await instructions(stdioTransport(childEnv))).toBe(httpText);

    const experimental = await instructions(httpTransport(`${httpUrl}?experimental=1`));
    expect(experimental).toBe(EXPERIMENTAL_INSTRUCTIONS);
    expect(experimental.length).toBeLessThanOrEqual(CLAUDE_CODE_INSTRUCTIONS_LIMIT);
    expect(await instructions(stdioTransport({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" }))).toBe(
      experimental
    );
    expect(await instructions(httpTransport(httpUrl, "ctx7sk-exp-code-9"))).toBe(
      serverInstructions({ codeTools: true })
    );
  });

  test("requests eager loading in Claude Code and leaves Antigravity loading at its default", async () => {
    for (const transport of [httpTransport(httpUrl), stdioTransport(childEnv)]) {
      const { tools } = await withTransport(transport, (client) => client.listTools());
      for (const name of [RESOLVE_LIBRARY_ID_TOOL, QUERY_DOCS_TOOL]) {
        const meta = tools.find((tool) => tool.name === name)?._meta;
        expect(meta?.["anthropic/alwaysLoad"]).toBe(true);
        expect(meta).not.toHaveProperty("antigravity/alwaysLoad");
      }
    }
  });

  describe("instructions A/B test", () => {
    let abChild: ChildProcess;
    let abUrl: string;
    let abMetricsUrl: string;
    // The server reads the config from the stub API at startup.
    const experimentEnv = { CONTEXT7_INSTRUCTIONS_EXPERIMENT: "remote" };
    // The same experiment and key as the server, so the test knows each key's arm.
    const experiment = createInstructionsExperiment(stubExperimentConfig, {
      reportBatch: async () => true,
      hmac: (message) =>
        createHmac("sha256", Buffer.from(CLIENT_IP_ASSERTION_KEY, "hex")).update(message).digest(),
    });
    const keyFor = (arm: InstructionsVariant) => {
      for (let i = 0; ; i++) {
        const apiKey = `ctx7sk-ab-${i}`;
        if (experiment.assign({ apiKey })?.variant === arm) return apiKey;
      }
    };
    const instructionsFor = (arm: InstructionsVariant) =>
      experiment.sessionConfig(experiment.assign({ apiKey: keyFor(arm) })).instructions;
    const keyTransport = (apiKey: string) =>
      new StreamableHTTPClientTransport(new URL(abUrl), {
        requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
      });

    beforeAll(async () => {
      exposureBatchBodies.length = 0;
      const metricsPort = await getFreePort();
      abMetricsUrl = `http://127.0.0.1:${metricsPort}/metrics`;
      ({ child: abChild, url: abUrl } = await startHttpChild({
        port: 0,
        environment: {
          ...childEnv,
          OTEL_EXPORTER_PROMETHEUS_PORT: String(metricsPort),
          ...experimentEnv,
        },
      }));
    }, 60_000);

    afterAll(() => {
      abChild?.kill();
    });

    test.each(["control", "treatment"] as const)(
      "gives the %s arm its text, tool meta, and API header",
      async (arm) => {
        const apiKey = keyFor(arm);
        const client = new Client({ name: "ab-test-client", version: "1.0.0" });
        await client.connect(keyTransport(apiKey));
        try {
          expect(client.getInstructions()).toBe(instructionsFor(arm));
          expect(client.getInstructions()?.startsWith("Remote treatment")).toBe(
            arm === "treatment"
          );
          const { tools } = await client.listTools();
          const { toolSummaries } = experiment.sessionConfig(experiment.assign({ apiKey }));
          for (const [name, summary] of [
            ["resolve-library-id", toolSummaries.resolveLibraryId],
            ["query-docs", toolSummaries.queryDocs],
          ] as const) {
            const tool = tools.find((t) => t.name === name);
            expect(tool?._meta?.["anthropic/alwaysLoad"]).toBe(true);
            expect(tool?.description?.startsWith(`${summary}\n\n`)).toBe(true);
          }
          requests.length = 0;
          await client.callTool({
            name: "resolve-library-id",
            arguments: { query: "app router", libraryName: "Next.js" },
          });
          const apiCall = requests.find((request) => request.path === "/v2/libs/search");
          expect(apiCall?.headers.authorization).toBe(`Bearer ${apiKey}`);
          // The arm reaches the app sealed, so a caller cannot set it.
          const sealed = apiCall?.headers["x-context7-instructions-assertion"] as string;
          expect(sealed).toMatch(/^a1:/);
          expect(JSON.parse(decryptClientIpAssertion(sealed))).toEqual(
            experiment.assign({ apiKey })
          );
        } finally {
          await client.close();
        }
      }
    );

    test("keeps callers with experimental tools out of the test", async () => {
      const everyTool = new StreamableHTTPClientTransport(new URL(`${abUrl}?experimental=1`), {
        requestInit: { headers: { Authorization: `Bearer ${keyFor("treatment")}` } },
      });
      for (const [transport, instructions, summaries] of [
        [everyTool, EXPERIMENTAL_INSTRUCTIONS, GUIDE_TOOL_SUMMARIES],
        [
          keyTransport("ctx7sk-exp-code-9"),
          serverInstructions({ codeTools: true }),
          TOOL_SUMMARIES,
        ],
      ] as const) {
        await withTransport(transport, async (client) => {
          expect(client.getInstructions()).toBe(instructions);
          const { tools } = await client.listTools();
          expect(tools.find((tool) => tool.name === "query-docs")?.description).toContain(
            summaries.queryDocs
          );
          requests.length = 0;
          await client.callTool({
            name: "resolve-library-id",
            arguments: { query: "app router", libraryName: "Next.js" },
          });
          const apiCall = requests.find((request) => request.path === "/v2/libs/search");
          expect(apiCall).toBeDefined();
          expect(apiCall?.headers["x-context7-instructions-assertion"]).toBeUndefined();
        });
      }
    });

    test("gives the production texts to a caller without query-docs at a 100% share", async () => {
      const { controlPercent } = stubExperimentConfig;
      // The server reads the config at startup, so only this one gets the full share.
      stubExperimentConfig.controlPercent = 0;
      const { child, url } = await startHttpChild({
        port: 0,
        environment: {
          ...childEnv,
          OTEL_EXPORTER_PROMETHEUS_PORT: String(await getFreePort()),
          ...experimentEnv,
        },
      }).finally(() => {
        stubExperimentConfig.controlPercent = controlPercent;
      });
      const texts = (key: string) =>
        withTransport(httpTransport(url, key), async (client) =>
          JSON.stringify([client.getInstructions(), await client.listTools()])
        );
      try {
        const treatment = /Remote (treatment|resolve summary)/;
        expect(await texts("ctx7sk-exp-all-1")).toMatch(treatment);
        expect(await texts("ctx7sk-exp-off-1")).not.toMatch(treatment);
      } finally {
        child.kill();
      }
    });

    test("gives submit-docs-feedback and the source tools the up-front loading hint", async () => {
      // Behind tool search, agents often skip loading the feedback tool after query-docs, and
      // call the source tools before the schema is there.
      const { tools } = await withTransport(
        new StreamableHTTPClientTransport(new URL(`${abUrl}?experimental=1`), {
          requestInit: { headers: { Authorization: "Bearer ctx7sk-ab-loading" } },
        }),
        (client) => client.listTools()
      );
      const alwaysLoad = (name: string) =>
        tools.find((t) => t.name === name)?._meta?.["anthropic/alwaysLoad"];
      for (const name of ["submit-docs-feedback", "grep-code", "glob-code", "read-code"]) {
        expect(alwaysLoad(name), name).toBe(true);
      }
      for (const name of ["find-symbol", "get-upgrade-guide", "diff-code"]) {
        expect(alwaysLoad(name), name).toBeUndefined();
      }
    });

    test("marks tools/list private while the test runs", async () => {
      expect(await toolsListCacheScope(keyTransport(keyFor("treatment")))).toBe("private");
      expect(await toolsListCacheScope(keyTransport(keyFor("control")))).toBe("private");
    });

    // server/discover carries the instructions, so a shared cache must not reuse it either.
    async function discoverCacheScope(url: string, apiKey: string) {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${apiKey}`,
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "server/discover",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "server/discover",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
              "io.modelcontextprotocol/clientInfo": { name: "ab-test-client", version: "1.0.0" },
            },
          },
        }),
      });
      const text = await response.text();
      const json = text.trimStart().startsWith("{")
        ? text
        : text
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5))
            .join("");
      const result = (
        JSON.parse(json) as { result?: { cacheScope?: string; instructions?: string } }
      ).result;
      return { scope: result?.cacheScope, instructions: result?.instructions };
    }

    test("marks server/discover private while the test runs", async () => {
      for (const arm of ["control", "treatment"] as const) {
        const discovered = await discoverCacheScope(abUrl, keyFor(arm));
        expect(discovered.scope).toBe("private");
        expect(discovered.instructions).toBe(instructionsFor(arm));
      }
    });

    test.each(["control", "treatment"] as const)(
      "keeps every %s tool description within Claude Code's limit, with code tools on and off",
      async (arm) => {
        for (const query of ["", "?experimental=1"]) {
          const transport = new StreamableHTTPClientTransport(new URL(`${abUrl}${query}`), {
            requestInit: { headers: { Authorization: `Bearer ${keyFor(arm)}` } },
          });
          const tools = await withTransport(
            transport,
            async (client) => (await client.listTools()).tools
          );
          for (const tool of tools) {
            expect(tool.description?.length ?? 0, `${tool.name}${query}`).toBeLessThanOrEqual(
              CLAUDE_CODE_INSTRUCTIONS_LIMIT
            );
          }
        }
      }
    );

    test("counts instruction requests per arm and client, and tool calls per arm", async () => {
      const lines = (await (await fetch(abMetricsUrl)).text()).split("\n");
      const count = (metric: string, labels: string[]) =>
        lines
          .filter((line) => line.startsWith(`${metric}{`) && labels.every((l) => line.includes(l)))
          .reduce((sum, line) => sum + Number(line.split(" ").at(-1)), 0);
      for (const arm of ["control", "treatment"]) {
        const variant = `context7_mcp_instructions_variant="${arm}"`;
        expect(
          count("context7_mcp_instructions_experiment_instruction_requests_total", [
            variant,
            'context7_mcp_client_name="ab-test-client"',
          ])
        ).toBeGreaterThanOrEqual(1);
        expect(
          count("mcp_server_operation_duration_count", [
            variant,
            'gen_ai_tool_name="resolve-library-id"',
          ])
        ).toBeGreaterThanOrEqual(1);
      }
      // Modern clients send their name in the _meta envelope, not in clientInfo.
      expect(
        count("context7_mcp_instructions_experiment_instruction_requests_total", [
          'context7_mcp_client_name="unknown"',
        ])
      ).toBe(0);
    });

    test("leaves the default server out of the test", async () => {
      requests.length = 0;
      await withClient(httpUrl, (client) =>
        client.callTool({
          name: "resolve-library-id",
          arguments: { query: "app router", libraryName: "Next.js" },
        })
      );
      const apiCall = requests.find((request) => request.path === "/v2/libs/search");
      expect(apiCall).toBeDefined();
      expect(apiCall?.headers["x-context7-instructions-assertion"]).toBeUndefined();
    });
    // Last: it stops the server, whose shutdown sends the queued exposures.
    test("sends each unit's exposure once, in a batch, without the caller's credentials", async () => {
      // A request the SDK refused (406 without text/event-stream in Accept) is no exposure.
      const refused = await fetch(abUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/plain",
          authorization: `Bearer ${keyFor("treatment")}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "refused-client", version: "1.0.0" },
          },
        }),
      });
      expect(refused.status).toBeGreaterThanOrEqual(400);
      for (const arm of ["control", "treatment", "treatment"] as const) {
        const client = new Client({ name: "ab-test-client", version: "1.0.0" });
        await client.connect(keyTransport(keyFor(arm)));
        await client.close();
      }
      requests.length = 0;
      const exited = new Promise((resolve) => abChild.once("exit", resolve));
      abChild.kill("SIGTERM");
      await exited;

      // Shutdown sent the queued batch; earlier ones came from the minute timer, if any.
      const exposuresRequest = requests.find((r) => r.path === "/v2/mcp/instructions-exposures");
      expect(exposuresRequest).toBeDefined();
      expect(exposuresRequest?.headers.authorization).toBeUndefined();
      expect(exposureBatchBodies.every((body) => body.startsWith("e1:"))).toBe(true);
      const sent = exposureBatchBodies.map((body) => JSON.parse(decryptClientIpAssertion(body)));
      const batch = { ...sent.at(-1), exposures: sent.flatMap((b) => b.exposures) };
      expect(batch).toEqual({
        experimentId: "it-test",
        controlPercent: 50,
        date: new Date().toISOString().slice(0, 10),
        exposures: expect.any(Array),
      });
      expect(
        batch.exposures.map((e: { variant: string; client: string }) => [e.variant, e.client])
      ).toEqual(
        expect.arrayContaining([
          ["control", "ab-test-client"],
          ["treatment", "ab-test-client"],
        ])
      );
      for (const arm of ["control", "treatment"] as const) {
        expect(
          batch.exposures.filter(
            (e: { unit: string; client: string }) =>
              e.unit === experiment.assign({ apiKey: keyFor(arm) })!.unit &&
              e.client === "ab-test-client"
          )
        ).toHaveLength(1);
      }
      expect(JSON.stringify(batch)).not.toContain("refused-client");

      // The first exposure also sends what each arm gets, once per process.
      expect(definitionBodies).toHaveLength(1);
      const definition = JSON.parse(decryptClientIpAssertion(definitionBodies[0]!));
      expect(definitionBodies[0]!.startsWith("p1:")).toBe(true);
      expect(definition.arms.control).toEqual({
        instructions: SERVER_INSTRUCTIONS,
        alwaysLoad: true,
        toolSummaries: TOOL_SUMMARIES,
      });
      expect(definition.arms.treatment).toEqual({
        ...stubExperimentConfig.treatment,
        alwaysLoad: true,
      });
    });
  });

  test("counts known tools actually advertised on each successful HTTP page", async () => {
    async function counts(route: "anonymous" | "oauth") {
      const lines = (await (await fetch(metricsUrl)).text()).split("\n");
      const count = (prefix: string, label = "") =>
        lines
          .filter(
            (line) =>
              line.startsWith(prefix + "{") &&
              line.includes('network_transport="tcp"') &&
              line.includes(`context7_mcp_route="${route}"`) &&
              line.includes(label)
          )
          .reduce((sum, line) => sum + Number(line.split(" ").at(-1)), 0);
      return {
        pages: count("context7_mcp_catalog_pages_total"),
        tools: Object.fromEntries(
          MCP_TOOL_NAMES.map((name) => [
            name,
            count("context7_mcp_catalog_tools_total", `gen_ai_tool_name="${name}"`),
          ])
        ),
      };
    }
    for (const [route, key] of [
      ["anonymous", "ctx7sk-local-test"],
      ["anonymous", "ctx7sk-exp-code-1"],
      ["anonymous", "ctx7sk-exp-nav-1"],
      ["anonymous", "ctx7sk-exp-all-1"],
      ["oauth", "ctx7sk-exp-all-1"],
    ] as const) {
      const before = await counts(route);
      const names = await withClient(
        route === "oauth" ? `${httpUrl}/oauth` : httpUrl,
        async (client) => (await client.listTools()).tools.map((tool) => tool.name),
        key
      );
      const after = await counts(route);
      expect(after.pages).toBe(before.pages + 1);
      for (const name of MCP_TOOL_NAMES) {
        expect(after.tools[name]).toBe(before.tools[name] + Number(names.includes(name)));
      }
    }
  });

  test("treats a stored code-navigation choice as the code tools", async () => {
    // The removed code-navigation group included the code tools. An older app or a stored
    // dashboard choice can still send it.
    await withClient(
      httpUrl,
      async (client) => {
        const names = (await client.listTools()).tools.map((t) => t.name);
        expect(names.sort()).toEqual(
          [
            "query-docs",
            "resolve-library-id",
            "find-symbol",
            "glob-code",
            "grep-code",
            "read-code",
          ].sort()
        );
        expect(client.getInstructions()).toBe(serverInstructions({ codeTools: true }));
        const result = await client.callTool({
          name: "find-symbol",
          arguments: { repo: "example/retry-kit", symbol: "send" },
        });
        expect(result.content).toEqual([{ type: "text", text: STUB_CODE }]);
      },
      "ctx7sk-exp-nav-1"
    );
  });

  test("lists exactly the experimental tools with ?experimental=1 or its old name", async () => {
    for (const url of [`${httpUrl}?experimental=1`, `${httpUrl}?research_preview=1`]) {
      expect(await toolNames(url)).toEqual(EXPERIMENTAL_CATALOG);
    }
  });

  test("lists the experimental tools the signed-in user turned on", async () => {
    requests.length = 0;
    const names = await withClient(
      httpUrl,
      async (client) => {
        const { tools } = await client.listTools();
        const grep = tools.find((tool) => tool.name === "grep-code")!;
        const symbol = tools.find((tool) => tool.name === "find-symbol")!;
        expect(grep.inputSchema.properties).not.toHaveProperty("behavior");
        expect(JSON.stringify(symbol.inputSchema)).not.toContain("implementations");
        expect(grep.description).not.toContain("behavior: true");
        expect(grep.description).not.toContain("search-code");
        expect(symbol.description).not.toContain("implementations:");
        return tools.map((tool) => tool.name);
      },
      "ctx7sk-exp-code-1"
    );
    expect(names).toEqual(
      expect.arrayContaining(["grep-code", "glob-code", "read-code", "find-symbol"])
    );
    expect(names).not.toContain("query-code");
    expect(names).not.toContain("find-callers");
    expect(names).not.toContain("get-upgrade-guide");
    expect(names).not.toContain("submit-docs-feedback");

    // Answered from the in-memory snapshot: no lookup per credential.
    expect(requests.some((request) => request.path === "/v2/mcp/experimental-tools")).toBe(false);
  });

  test("lists every experimental tool it has when the user turned on all of them", async () => {
    const names = await withClient(
      httpUrl,
      async (client) => (await client.listTools()).tools.map((tool) => tool.name),
      "ctx7sk-exp-all-1"
    );
    expect(names).toEqual(
      expect.arrayContaining([
        "grep-code",
        "glob-code",
        "read-code",
        "find-symbol",
        "get-upgrade-guide",
        "submit-docs-feedback",
      ])
    );
  });

  test("never asks the app for a credential's choice per request", async () => {
    requests.length = 0;
    for (let i = 0; i < 2; i++) {
      await withClient(httpUrl, (client) => client.listTools(), "ctx7sk-exp-code-2");
    }
    expect(requests.some((request) => request.path === "/v2/mcp/experimental-tools")).toBe(false);
  });

  test("lists no experimental tool for a credential the snapshot does not hold", async () => {
    requests.length = 0;
    const names = await withClient(
      httpUrl,
      async (client) => (await client.listTools()).tools.map((tool) => tool.name),
      "ctx7sk-exp-fail-1"
    );
    expect(names).toEqual(expect.arrayContaining(["resolve-library-id", "query-docs"]));
    expect(names.some((name) => ["grep-code", "get-upgrade-guide"].includes(name))).toBe(false);
  });

  test("calls grep-code over HTTP when the signed-in user turned the code tools on", async () => {
    requests.length = 0;
    const result = await withClient(
      httpUrl,
      (client) =>
        client.callTool({
          name: "grep-code",
          arguments: { libraryId: "/vercel/next.js", pattern: "useRouter" },
        }),
      "ctx7sk-exp-code-4"
    );
    expect(result.isError).toBeFalsy();
    expect(result.content).toMatchObject([{ type: "text", text: STUB_CODE }]);
    const codeCall = requests.find((request) => request.path === "/v2/code");
    expect(codeCall?.headers.authorization).toBe("Bearer ctx7sk-exp-code-4");
  });

  test("validates source selectors before lookup over HTTP and stdio", async () => {
    async function check(client: Client) {
      const repo = "koajs/koa";
      const commit = "77cbf2e47ea7";
      const path = "lib/context.js";
      for (const [tool, args] of [
        ["grep-code", { pattern: "format", offset: 20 }],
        ["glob-code", { glob: "*.js" }],
        ["read-code", { offset: 201 }],
        ["find-symbol", { symbol: "onerror" }],
      ] as const) {
        const input = { repo, commit, file: path, ...args };
        const { query } = await sent(client, tool, {
          ...input,
          libraryId: `/${repo.toUpperCase()}/${commit}`,
          repoUrl: `https://github.com/${repo}/blob/${commit}/${path}#L40`,
          version: "",
          path: `./${path}`,
          file_path: "",
        });
        expect(query?.get("libraryId"), tool).toBe(`/${repo}`);
        expect(query?.get("version"), tool).toBe(commit);
        expect(query?.get("path"), tool).toBe(tool === "read-code" ? `${path}#L201` : path);

        for (const conflict of [
          { libraryId: "/other/repo" },
          { repo: `/${repo}/v1.0.0` },
          { repo: `https://context7.com/${repo}/v1.0.0` },
          { repoUrl: `https://context7.com/${repo}@v1.0.0?tab=code` },
          { file: "#L40" },
          { file: "./:40-50" },
          { version: "v2" },
          { tag: "v2" },
          { repoUrl: `https://github.com/${repo}/tree/v2` },
          { filename: "other.js" },
          { paths: ["other.js"] },
          ...(tool === "find-symbol" ? [{ name: "other" }, { pattern: "other" }] : []),
        ]) {
          const invalid = await sent(client, tool, { ...input, ...conflict });
          expect(invalid.result.isError, `${tool} ${JSON.stringify(conflict)}`).toBe(true);
          expect(invalid.query).toBeUndefined();
        }
      }
    }
    await withClient(httpUrl, check, "ctx7sk-exp-code-4");
    await withTransport(stdioTransport({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" }), check);
  });

  test("exports code modes and separates empty searches from index waits and errors", async () => {
    await withClient(
      httpUrl,
      async (client) => {
        const repo = "example/retry-kit";
        for (const pattern of ["force-empty-code", CODE_INDEXING_QUERY, CODE_GATEWAY_QUERY]) {
          await client.callTool({ name: "grep-code", arguments: { repo, pattern } });
        }
        await client.callTool({
          name: "find-symbol",
          arguments: { repo, symbol: "send", operation: "references" },
        });
        await client.callTool({
          name: "diff-code",
          arguments: { repo, base: "v1", view: "stat" },
        });
      },
      "ctx7sk-exp-all-1"
    );
    const metrics = (await (await fetch(metricsUrl)).text()).split("\n");
    expect(
      metrics.some(
        (line) =>
          line.startsWith("context7_mcp_code_request_duration_bucket{") &&
          line.includes('context7_code_operation="grep"') &&
          line.includes('le="0.125"')
      )
    ).toBe(true);
    const counts = metrics.filter((line) =>
      line.startsWith("context7_mcp_code_request_duration_count{")
    );
    for (const [tool, operation, result] of [
      ["grep-code", "grep", "empty"],
      ["grep-code", "grep", "indexing"],
      ["grep-code", "grep", "error"],
      ["find-symbol", "references", "success"],
      ["diff-code", "stat", "success"],
    ]) {
      expect(
        counts.filter(
          (line) =>
            line.includes(`gen_ai_tool_name="${tool}"`) &&
            line.includes(`context7_code_operation="${operation}"`) &&
            line.includes('context7_code_phase="call"') &&
            line.includes(`context7_code_result="${result}"`)
        )
      ).toEqual([expect.stringMatching(/ 1$/)]);
    }
    expect(counts.join("\n")).not.toMatch(/force-empty-code|example\/retry-kit|ctx7sk-/);
  });

  test("lists no query-docs, and never names it, for a caller that turned it off", async () => {
    const withoutDocs = EXPERIMENTAL_CATALOG.filter((name) => name !== "query-docs").sort();
    for (const transport of [
      httpTransport(httpUrl, "ctx7sk-exp-off-1"),
      httpTransport(`${httpUrl}?experimental=1`, "ctx7sk-exp-off-1"),
      stdioTransport({ ...childEnv, CONTEXT7_API_KEY: "ctx7sk-exp-off-1" }),
      stdioTransport({
        ...childEnv,
        CONTEXT7_API_KEY: "ctx7sk-exp-off-1",
        CONTEXT7_EXPERIMENTAL: "1",
      }),
    ]) {
      await withTransport(transport, async (client) => {
        const { tools } = await client.listTools();
        expect(tools.map((tool) => tool.name).sort()).toEqual(withoutDocs);
        const answers = [
          await client.callTool({
            name: "grep-code",
            arguments: { repo: "vercel/next.js", pattern: CODE_GATEWAY_QUERY },
          }),
          await client.callTool({
            name: "grep-code",
            arguments: { repo: "vercel/next.js", query: "how do I set up auth" },
          }),
        ];
        const text = JSON.stringify([client.getInstructions(), tools, answers]);
        expect(text).not.toMatch(/query-docs|Query Documentation/);
        expect(client.getInstructions()!.length).toBeLessThanOrEqual(
          CLAUDE_CODE_INSTRUCTIONS_LIMIT
        );
        await expect(client.callTool({ name: "query-docs", arguments: {} })).rejects.toThrow(
          "Tool query-docs not found"
        );
      });
    }
    // Without the code tools there would be nothing to read a library with.
    const { tools } = await withTransport(
      httpTransport(`${httpUrl}?experimental=1`, "ctx7sk-exp-nocode-1"),
      (client) => client.listTools()
    );
    const names = tools.map((tool) => tool.name);
    expect(names).toContain("query-docs");
    expect(names).not.toContain("grep-code");
  });

  test("keeps the lists that turning query-docs off changes private while it is on", async () => {
    const client = new Client(
      { name: "experimental-test", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } }
    );
    await client.connect(httpTransport(httpUrl, "ctx7sk-exp-all-1"));
    try {
      expect(await client.listResources()).toMatchObject({ cacheScope: "private", ttlMs: 60_000 });
    } finally {
      await client.close();
    }
  });

  test("exports the wait for a completed code task only once across a stored replay", async () => {
    const taskId = `grep-code.${CODE_TASK_ID}`;
    codeTaskCreatedAt = Date.now() - 60_000;
    for (const phase of ["poll", "stored"]) {
      const response = await fetch(httpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer ctx7sk-exp-all-1",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tasks/get",
          "mcp-name": taskId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tasks/get",
          params: {
            taskId,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {
                extensions: { "io.modelcontextprotocol/tasks": {} },
              },
            },
          },
        }),
      });
      expect(await response.json()).toMatchObject({ result: { status: "completed" } });
      const lines = (await (await fetch(metricsUrl)).text())
        .split("\n")
        .filter(
          (line) =>
            line.includes('gen_ai_tool_name="grep-code"') &&
            line.includes('context7_code_operation="legacy"') &&
            line.includes('context7_code_result="success"')
        );
      expect(
        lines.some(
          (line) =>
            line.startsWith("context7_mcp_code_request_duration_count{") &&
            line.includes(`context7_code_phase="${phase}"`) &&
            line.endsWith(" 1")
        )
      ).toBe(true);
      expect(lines.filter((line) => line.startsWith("context7_mcp_code_task_wait_count{"))).toEqual(
        [expect.stringMatching(/ 1$/)]
      );
      const sum = lines.find((line) => line.startsWith("context7_mcp_code_task_wait_sum{"));
      const seconds = Number(sum?.split(" ").at(-1));
      expect(seconds).toBeGreaterThanOrEqual(60);
      expect(seconds).toBeLessThanOrEqual((Date.now() - codeTaskCreatedAt) / 1000);
    }
  });

  test("marks server/discover private for a signed-in caller", async () => {
    const client = new Client(
      { name: "experimental-test", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } }
    );
    await client.connect(httpTransport(httpUrl, "ctx7sk-exp-all-2"));
    try {
      const discover = client.getDiscoverResult() as { cacheScope?: string; instructions?: string };
      expect(discover.cacheScope).toBe("private");
      expect(discover.instructions).toContain("submit-docs-feedback");
      expect(discover.instructions).toContain(EXPERIMENTAL_INSTRUCTIONS);
    } finally {
      await client.close();
    }
  });

  test("leaves the code tools out of the instructions when they are off", async () => {
    const client = new Client(
      { name: "experimental-test", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } }
    );
    await client.connect(httpTransport(httpUrl, "ctx7sk-no-tools-1"));
    try {
      const discover = client.getDiscoverResult() as { instructions?: string };
      expect(discover.instructions).toBe(serverInstructions({ base: SERVER_INSTRUCTIONS }));
      expect(discover.instructions).not.toContain("grep-code");
    } finally {
      await client.close();
    }
  });

  test.each(["code", "nav"])(
    "lists the dashboard %s choice over stdio with an API key",
    async (group) => {
      const client = new Client({ name: "experimental-test", version: "1.0.0" });
      await client.connect(
        stdioTransport({ ...childEnv, CONTEXT7_API_KEY: `ctx7sk-exp-${group}-stdio` })
      );
      try {
        const names = (await client.listTools()).tools.map((tool) => tool.name);
        expect(names).toContain("grep-code");
        expect(names).not.toContain("find-callers");
        expect(names).not.toContain("get-upgrade-guide");
      } finally {
        await client.close();
      }
    }
  );

  test.each([
    ["CONTEXT7_EXPERIMENTAL=1", { CONTEXT7_EXPERIMENTAL: "1" }, []],
    ["--experimental", {}, ["--experimental"]],
    ["the old CONTEXT7_RESEARCH_PREVIEW=1", { CONTEXT7_RESEARCH_PREVIEW: "1" }, []],
  ])("lists exactly the experimental tools over stdio with %s", async (_, env, args) => {
    const client = new Client({ name: "experimental-test", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [DIST, ...args],
        env: { ...childEnv, ...env },
      })
    );
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(
        EXPERIMENTAL_CATALOG
      );
    } finally {
      await client.close();
    }
  });

  test("marks API calls of a signed-in user with experimental tools on", async () => {
    requests.length = 0;
    await withClient(
      httpUrl,
      (client) =>
        client.callTool({
          name: "query-docs",
          arguments: { libraryId: "/vercel/next.js", query: "routing" },
        }),
      "ctx7sk-exp-code-3"
    );
    const apiCall = requests.find((request) => request.path === "/v2/context");
    expect(apiCall?.headers["x-context7-experimental"]).toBe("1");
  });

  test("lists submit-docs-feedback only when on and sends it to the API", async () => {
    expect(await toolNames(httpUrl)).not.toContain("submit-docs-feedback");
    const { tools } = await withClient(`${httpUrl}?experimental=1`, (client) => client.listTools());
    const description = tools.find((tool) => tool.name === "submit-docs-feedback")?.description;
    expect(description).toContain("Describe the result in your own words");
    expect(description).toContain("Do not quote the user");

    feedbackBodies.length = 0;
    requests.length = 0;
    const feedback = {
      tool: "grep-code",
      libraryId: "/vercel/next.js",
      query: "app router caching",
      score: 2,
      issue: "outdated",
      comment: "Shows the Next.js 14 cache defaults.",
    };
    const result = await withClient(`${httpUrl}?experimental=1`, (client) =>
      client.callTool({ name: "submit-docs-feedback", arguments: feedback })
    );

    expect(result.isError).toBeFalsy();
    expect(feedbackBodies).toEqual([feedback]);
    const apiCall = requests.find((request) => request.path === "/v2/feedback");
    expect(apiCall?.headers.authorization).toBe("Bearer ctx7sk-local-test");
    expect(apiCall?.headers["x-context7-source"]).toBe("mcp-server");
    expect(apiCall?.headers["x-context7-experimental"]).toBe("1");
  });

  test("gives a tool by default to callers in its rollout", async () => {
    feedbackPercent = 100;
    const rollout = await startHttpChild({ port: 0 }).finally(() => (feedbackPercent = 0));
    try {
      requests.length = 0;
      const key = "ctx7sk-no-tools-rollout";
      const feedback = { libraryId: "/vercel/next.js", score: 5, comment: "Clear example." };
      const names = await withClient(
        rollout.url,
        async (client) => {
          expect(client.getInstructions()).toContain("Context7 uses it to fix its docs.");
          expect(client.getInstructions()).not.toContain("turned on");
          await client.callTool({ name: "submit-docs-feedback", arguments: feedback });
          return (await client.listTools()).tools.map((tool) => tool.name);
        },
        key
      );
      expect(names).toContain("submit-docs-feedback");
      expect(names).not.toContain("grep-code");
      const sent = requests.find((request) => request.path === "/v2/feedback");
      expect(decryptClientIpAssertion(String(sent?.headers["x-context7-default-tools"]))).toBe(
        "submit-docs-feedback"
      );
      expect(sent?.headers["x-context7-experimental"]).toBeUndefined();

      // The URL refuses the rollout, for callers without an account too.
      expect(await toolNames(`${rollout.url}?experimental=0`)).not.toContain(
        "submit-docs-feedback"
      );

      // A choice of the user's own wins, and its calls stay experimental.
      requests.length = 0;
      await withClient(
        rollout.url,
        (client) =>
          client.callTool({
            name: "query-docs",
            arguments: { libraryId: "/vercel/next.js", query: "routing" },
          }),
        "ctx7sk-exp-all-5"
      );
      const call = requests.find((request) => request.path === "/v2/context");
      expect(call?.headers["x-context7-experimental"]).toBe("1");
      expect(call?.headers["x-context7-default-tools"]).toBeUndefined();
    } finally {
      rollout.child.kill();
    }
  });

  test("marks an anonymous caller's list private while a rollout is active, also outside it", async () => {
    const start = () =>
      startHttpChild({ environment: { ...childEnv, MCP_AUTH_ENFORCEMENT: "observe" }, port: 0 });
    const list = async (url: string) => ({
      scope: await toolsListCacheScope(new StreamableHTTPClientTransport(new URL(url))),
      names: await withTransport(new StreamableHTTPClientTransport(new URL(url)), async (client) =>
        (await client.listTools()).tools.map((tool) => tool.name)
      ),
    });
    const without = await start();
    feedbackPercent = 100;
    const active = await start().finally(() => (feedbackPercent = 0));
    try {
      expect((await list(without.url)).scope).toBe("public");
      const outside = await list(`${active.url}?experimental=0`);
      expect(outside.names).not.toContain("submit-docs-feedback");
      expect(outside.scope).toBe("private");
    } finally {
      without.child.kill();
      active.child.kill();
    }
  });

  test.each([undefined, "unknown-tool", "submit-docs-feedback"])(
    "keeps the feedback without attribution for tool %s",
    async (tool) => {
      feedbackBodies.length = 0;
      const feedback = { libraryId: "/vercel/next.js", score: 5, comment: "Clear example." };
      const result = await withClient(`${httpUrl}?experimental=1`, (client) =>
        client.callTool({ name: "submit-docs-feedback", arguments: { ...feedback, tool } })
      );
      expect(result.isError).toBeFalsy();
      expect(feedbackBodies).toEqual([feedback]);
    }
  );

  describe("get-upgrade-guide", () => {
    const callGuide = (args: Record<string, string | number>) =>
      withClient(`${httpUrl}?experimental=1`, (client) =>
        client.callTool({
          name: "get-upgrade-guide",
          arguments: { libraryId: "/vercel/next.js", ...args },
        })
      );
    const resultText = (result: Awaited<ReturnType<typeof callGuide>>) =>
      (result.content as { type: string; text: string }[])[0].text;

    beforeEach(() => {
      requests.length = 0;
    });

    test("is listed only when on", async () => {
      expect(await toolNames(httpUrl)).not.toContain("get-upgrade-guide");
      expect(await toolNames(`${httpUrl}?experimental=1`)).toContain("get-upgrade-guide");
    });

    test("sends the versions to the API and returns the guide text", async () => {
      const result = await callGuide({ fromVersion: "14.2.35", toVersion: "16" });

      expect(result.isError).toBeFalsy();
      expect(resultText(result)).toBe(STUB_UPGRADE_GUIDE);
      const apiCall = requests.find((request) => request.path === "/v2/version-upgrade-guide");
      expect(Object.fromEntries(apiCall!.query)).toEqual({
        libraryId: "/vercel/next.js",
        fromVersion: "14.2.35",
        toVersion: "16",
        page: "1",
      });
      expect(apiCall?.headers.authorization).toBe("Bearer ctx7sk-local-test");
      expect(apiCall?.headers["x-context7-source"]).toBe("mcp-server");
      expect(apiCall?.headers["x-context7-experimental"]).toBe("1");
    });

    test("sends a query without outer spaces, and none when it is not given or blank", async () => {
      await callGuide({ fromVersion: "14", query: " cookies(), middleware.ts " });
      await callGuide({ fromVersion: "14", query: " " });
      await callGuide({ fromVersion: "14" });

      const queries = requests
        .filter((request) => request.path === "/v2/version-upgrade-guide")
        .map((request) => request.query.get("query"));
      expect(queries).toEqual(["cookies(), middleware.ts", null, null]);
    });

    test("omits toVersion when not given", async () => {
      await callGuide({ fromVersion: "14" });

      const apiCall = requests.find((request) => request.path === "/v2/version-upgrade-guide");
      expect(apiCall?.query.has("toVersion")).toBe(false);
    });

    test("sends the page when given", async () => {
      const result = await callGuide({ fromVersion: "14", page: 2 });

      expect(result.isError).toBeFalsy();
      const apiCall = requests.find((request) => request.path === "/v2/version-upgrade-guide");
      expect(apiCall?.query.get("page")).toBe("2");
    });

    test("sends page 1 when no page is given", async () => {
      await callGuide({ fromVersion: "14" });

      const apiCall = requests.find((request) => request.path === "/v2/version-upgrade-guide");
      expect(apiCall?.query.get("page")).toBe("1");
    });

    test("accepts a page sent as a numeric string", async () => {
      const result = await callGuide({ fromVersion: "14", page: "2" });

      expect(result.isError).toBeFalsy();
      const apiCall = requests.find((request) => request.path === "/v2/version-upgrade-guide");
      expect(apiCall?.query.get("page")).toBe("2");
    });

    test("rejects a page that is not a whole number without calling the API", async () => {
      const result = await callGuide({ fromVersion: "14", page: "two" });

      expect(result.isError).toBe(true);
      expect(requests.some((request) => request.path === "/v2/version-upgrade-guide")).toBe(false);
    });

    test("returns the API's message for a page past the last as an answer, not an error", async () => {
      const result = await callGuide({ fromVersion: "14", page: 9 });

      expect(result.isError).toBeFalsy();
      expect(resultText(result)).toBe(
        "This guide has 3 pages; page 9 does not exist. Ask for a page from 1 to 3."
      );
    });

    test("rejects a page below 1 without calling the API", async () => {
      const result = await callGuide({ fromVersion: "14", page: 0 });

      expect(result.isError).toBe(true);
      expect(requests.some((request) => request.path === "/v2/version-upgrade-guide")).toBe(false);
    });

    test("counts a pending guide once in the upstream HTTP 202 metric", async () => {
      async function pendingGuides() {
        const exported = await (await fetch(metricsUrl)).text();
        return exported
          .split("\n")
          .filter(
            (line) =>
              line.startsWith("context7_mcp_upstream_requests_total{") &&
              line.includes('context7_upstream_operation="fetch_upgrade_guide"') &&
              line.includes('http_response_status_code="202"')
          )
          .reduce((total, line) => total + Number(line.split(" ").at(-1)), 0);
      }
      const before = await pendingGuides();
      await callGuide({ fromVersion: PREPARING_FROM_VERSION });
      expect(await pendingGuides()).toBe(before + 1);
    });

    test("tells the agent to call again while the guide is prepared", async () => {
      const result = await callGuide({ fromVersion: PREPARING_FROM_VERSION });

      expect(result.isError).toBeFalsy();
      expect(resultText(result)).toContain("being prepared");
      expect(resultText(result)).toContain("after 90 seconds");
      expect(resultText(result)).toContain("Indexing the source of next.js 13.0.0.");
    });

    test("returns the API's 503 guide_unavailable message as an answer, not an error", async () => {
      const result = await callGuide({ fromVersion: UNAVAILABLE_FROM_VERSION });

      expect(result.isError).toBeFalsy();
      expect(resultText(result)).toBe(
        "The upgrade guide for Next.js 12.0.0 -> 16.0.0 could not be prepared."
      );
    });

    test("returns the API's 404 message as an answer, not an error", async () => {
      const result = await callGuide({ fromVersion: UNKNOWN_FROM_VERSION });

      expect(result.isError).toBeFalsy();
      expect(resultText(result)).toBe("No release 99 of next.js.");
    });

    test("reports a 404 that is not the endpoint's answer as an upstream error", async () => {
      const result = await callGuide({ fromVersion: MISSING_ENDPOINT_FROM_VERSION });

      expect(resultText(result)).toContain("not available");
      expect(resultText(result)).not.toContain("library");
    });
  });
});

describe("team skills", () => {
  const CONTEXT7_MCP_URI = "skill://context7-mcp/SKILL.md";

  async function withSkills<T>(
    transport: StreamableHTTPClientTransport | StdioClientTransport,
    run: (skills: SkillsClient, client: Client) => Promise<T>
  ): Promise<T> {
    const client = new Client(
      { name: "team-skills-test", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } }
    );
    await client.connect(transport);
    try {
      return await run(new SkillsClient(client), client);
    } finally {
      await client.close();
    }
  }
  const httpTransport = (url: string, apiKey?: string) =>
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} },
    });
  const fileReads = () =>
    requests.filter((request) => request.path === "/internal/mcp/team-skills-file");

  test("lists and reads the skills of the caller's teamspace, verified by digest", async () => {
    requests.length = 0;
    await withSkills(httpTransport(httpUrl, "ctx7sk-team-1"), async (skills, client) => {
      const listing = await skills.list();
      expect(listing.invalid).toEqual([]);
      expect(listing.skills.map((skill) => skill.uri)).toEqual([CONTEXT7_MCP_URI, TEAM_SKILL.uri]);
      expect(listing.cacheScope).toBe("private");

      const guide = listing.skills[1];
      expect(guide).toEqual(TEAM_SKILL);
      expect(await skills.read(guide)).toMatchObject({ verified: true, text: TEAM_SKILL_MD });
      expect(await skills.read(guide, "references/notes.md")).toMatchObject({
        verified: true,
        text: TEAM_NOTES_MD,
      });

      // resources/list is cached publicly, so it names only the skill everyone gets.
      const { resources } = await client.listResources();
      expect(resources.map((resource) => resource.uri)).toEqual([CONTEXT7_MCP_URI]);
    });
    expect(fileReads().map((request) => request.query.get("digest"))).toEqual(
      TEAM_SKILL.resources.map((file) => file.digest)
    );
    expect(fileReads().every((request) => request.query.get("teamspace") === "team_a")).toBe(true);

    // The process keeps verified files by digest: another member's read does not fetch again.
    requests.length = 0;
    await withSkills(httpTransport(httpUrl, "ctx7sk-team-2"), async (skills) => {
      const { skills: entries } = await skills.list();
      expect(await skills.read(entries[1], "references/notes.md")).toMatchObject({
        verified: true,
      });
    });
    expect(fileReads()).toHaveLength(0);
  });

  test("reports members' team skill calls to the app when it shuts down", async () => {
    const { child, url } = await startHttpChild({ port: 0 });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    teamSkillsUsageReports.length = 0;
    try {
      for (const apiKey of ["ctx7sk-team-4", "ctx7sk-team-5"]) {
        await withSkills(httpTransport(url, apiKey), async (skills) => {
          const { skills: entries } = await skills.list();
          await skills.read(entries[1]);
          await skills.read(entries[1], "references/notes.md");
        });
      }
      // Outside the teamspace: not counted.
      await withSkills(httpTransport(url, "ctx7sk-local-test"), (skills) => skills.list());
      child.kill("SIGTERM");
      expect(await exited).toBe(0);
    } finally {
      child.kill();
    }
    const calls = teamSkillsUsageReports
      .flatMap((report) => report.entries)
      .map(({ teamspace, skill, kind, count, callers }) => ({
        teamspace,
        skill,
        kind,
        count,
        callers: callers.length,
      }));
    expect(calls).toEqual(
      expect.arrayContaining([
        { teamspace: "team_a", skill: undefined, kind: "list", count: 2, callers: 2 },
        // Reading SKILL.md is the skill's load; other files are reads.
        { teamspace: "team_a", skill: "team-guide", kind: "load", count: 2, callers: 2 },
        { teamspace: "team_a", skill: "team-guide", kind: "read", count: 2, callers: 2 },
      ])
    );
    expect(calls).toHaveLength(3);
  });

  test("serves only context7-mcp outside a teamspace, publicly cached only for anonymous callers", async () => {
    const observeServer = await startHttpChild({
      environment: { ...childEnv, MCP_AUTH_ENFORCEMENT: "observe" },
      port: 0,
    });
    try {
      for (const apiKey of [undefined, "ctx7sk-local-test"]) {
        await withSkills(httpTransport(observeServer.url, apiKey), async (skills) => {
          const listing = await skills.list();
          expect(listing.skills.map((skill) => skill.uri)).toEqual([CONTEXT7_MCP_URI]);
          // A key outside any teamspace can gain skills at the next poll (a first install), so
          // its listing is private and short-lived; an anonymous one never changes.
          expect(listing.cacheScope).toBe(apiKey ? "private" : "public");
          await expect(skills.get(TEAM_SKILL.uri)).rejects.toThrow();
        });
      }
    } finally {
      observeServer.child.kill();
    }
  });

  test("serves only context7-mcp over stdio, even with a member's API key", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST],
      env: { ...childEnv, CONTEXT7_API_KEY: "ctx7sk-team-3" },
    });
    await withSkills(transport, async (skills) => {
      expect((await skills.list()).skills.map((skill) => skill.uri)).toEqual([CONTEXT7_MCP_URI]);
    });
  });
});

describe("HTTP batch cancellation", () => {
  beforeEach(() => {
    requests.length = 0;
  });

  test("consumes a request cancelled by the same batch and closes promptly", async () => {
    const response = await fetch(httpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer ctx7sk-local-test",
      },
      body: JSON.stringify([
        {
          jsonrpc: "2.0",
          id: 102,
          method: "tools/call",
          params: {
            name: "resolve-library-id",
            arguments: { query: "framework documentation", libraryName: "Next.js" },
          },
        },
        {
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 102, reason: "regression-test" },
        },
      ]),
      signal: AbortSignal.timeout(1_000),
    });

    expect(response.status).toBe(202);
    expect(await response.text()).toBe("");
    expect(requests).toHaveLength(0);
  });

  test("returns responses for the uncancelled requests in a mixed batch", async () => {
    const response = await fetch(httpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer ctx7sk-local-test",
      },
      body: JSON.stringify([
        {
          jsonrpc: "2.0",
          id: 104,
          method: "tools/call",
          params: {
            name: "resolve-library-id",
            arguments: { query: "cancelled", libraryName: "Cancelled.js" },
          },
        },
        {
          jsonrpc: "2.0",
          id: 105,
          method: "tools/call",
          params: {
            name: "resolve-library-id",
            arguments: { query: "framework documentation", libraryName: "Next.js" },
          },
        },
        {
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 104, reason: "regression-test" },
        },
      ]),
      signal: AbortSignal.timeout(1_000),
    });

    expect(response.status).toBe(200);
    const responseText = await response.text();
    expect(responseText).not.toContain('"id":104');
    expect(responseText).toContain('"id":105');
    expect(requests.filter((request) => request.path === "/v2/libs/search")).toHaveLength(1);
    expect(requests[0].query.get("libraryName")).toBe("Next.js");
  });

  test("allows a cancellation for an ID outside the batch", async () => {
    const response = await fetch(httpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer ctx7sk-local-test",
      },
      body: JSON.stringify([
        {
          jsonrpc: "2.0",
          id: 103,
          method: "tools/call",
          params: {
            name: "resolve-library-id",
            arguments: { query: "framework documentation", libraryName: "Next.js" },
          },
        },
        {
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 999, reason: "different-request" },
        },
      ]),
      signal: AbortSignal.timeout(1_000),
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"id":103');
    expect(requests.filter((request) => request.path === "/v2/libs/search")).toHaveLength(1);
  });

  test("leaves a batch with a 2026-07-28 element to the SDK, which rejects it", async () => {
    const modernParams = { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } };
    const response = await fetch(httpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer ctx7sk-local-test",
      },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 107, method: "tools/list", params: modernParams },
        {
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 107, reason: "regression-test" },
        },
        {
          jsonrpc: "2.0",
          id: 108,
          method: "tools/call",
          params: {
            name: "resolve-library-id",
            arguments: { query: "framework documentation", libraryName: "Next.js" },
          },
        },
      ]),
      signal: AbortSignal.timeout(1_000),
    });

    expect(response.status).toBe(400);
    expect(requests).toHaveLength(0);
  });

  test("keeps 405 for a self-cancelling batch sent with DELETE", async () => {
    const response = await fetch(httpUrl, {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer ctx7sk-local-test",
      },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 106, method: "tools/list" },
        {
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 106, reason: "regression-test" },
        },
      ]),
      signal: AbortSignal.timeout(1_000),
    });

    expect(response.status).toBe(405);
  });
});

describe.each([
  ["http", "modern"],
  ["http", "legacy"],
  ["stdio", "modern"],
  ["stdio", "legacy"],
] as const)("%s transport, %s client", (transportKind, era) => {
  let client: Client;

  beforeAll(async () => {
    client = await connect(transportKind, era);
  }, 15_000);

  afterAll(async () => {
    await client.close();
  });

  beforeEach(() => {
    requests.length = 0;
  });

  test("negotiates the expected protocol era", () => {
    expect(client.getProtocolEra()).toBe(era);
  });

  test("lists both tools with derived input schemas", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["query-docs", "resolve-library-id"]);

    // The z.preprocess wrapper must not break JSON Schema derivation.
    const resolve = tools.find((t) => t.name === "resolve-library-id")!;
    expect(Object.keys(resolve.inputSchema.properties ?? {}).sort()).toEqual([
      "libraryName",
      "query",
    ]);
    const queryDocs = tools.find((t) => t.name === "query-docs")!;
    expect(Object.keys(queryDocs.inputSchema.properties ?? {}).sort()).toEqual([
      "language",
      "libraryId",
      "query",
      "version",
    ]);
  });

  // The declared `capabilities: { prompts: {} }` replaced a hand-written
  // empty-list handler; clients that call it unconditionally must still get an
  // empty collection rather than "method not found".
  test("answers prompts/list with an empty collection", async () => {
    expect((await client.listPrompts()).prompts).toEqual([]);
  });

  test("serves the context7-mcp skill as the repo's SKILL.md", async () => {
    const skills = new SkillsClient(client);
    expect(skills.supported).toBe(true);
    const listing = await skills.list();
    expect(listing.invalid).toEqual([]);
    expect(listing.skills.map((s) => s.uri)).toEqual(["skill://context7-mcp/SKILL.md"]);
    const file = await skills.read(listing.skills[0]);
    expect(file.text).toBe(
      await readFile(path.join(PKG_ROOT, "../../skills/context7-mcp/SKILL.md"), "utf8")
    );
  });

  test("calls query-docs end to end", async () => {
    const result = await client.callTool({
      name: "query-docs",
      arguments: { libraryId: "/vercel/next.js", query: "app router" },
    });
    expect(result.isError).toBeFalsy();
    expect(result.content).toMatchObject([{ type: "text", text: STUB_DOCS }]);

    const apiCalls = requests.filter((r) => r.path === "/v2/context");
    expect(apiCalls).toHaveLength(1);
    expect(apiCalls[0].query.get("libraryId")).toBe("/vercel/next.js");
    expect(apiCalls[0].query.get("query")).toBe("app router");
    expect(apiCalls[0].headers["x-context7-transport"]).toBe(transportKind);
    expect(apiCalls[0].headers["x-context7-experimental"]).toBeUndefined();
    if (transportKind === "http") {
      expect(apiCalls[0].headers["mcp-client-ip-assertion"]).toMatch(/^v1:/);
      expect(
        decryptClientIpAssertion(apiCalls[0].headers["mcp-client-ip-assertion"] as string)
      ).toBe("203.0.113.77");
      expect(apiCalls[0].headers["mcp-client-ip"]).toBeUndefined();
    } else {
      expect(apiCalls[0].headers["mcp-client-ip-assertion"]).toBeUndefined();
    }
  });

  test("flags a failed query-docs lookup as an error result", async () => {
    const result = await client.callTool({
      name: "query-docs",
      arguments: { libraryId: "/vercel/next.js", query: UPSTREAM_ERROR_QUERY },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as { type: string; text: string }[])[0].text;
    expect(text).toContain("stub upstream failure");
  });

  test("flags a failed resolve-library-id search as an error, not an empty match", async () => {
    const failed = await client.callTool({
      name: "resolve-library-id",
      arguments: { libraryName: "Next.js", query: INVALID_JSON_QUERY },
    });
    expect(failed.isError).toBe(true);

    const empty = await client.callTool({
      name: "resolve-library-id",
      arguments: { libraryName: "does-not-exist", query: NO_RESULTS_QUERY },
    });
    expect(empty.isError).toBeFalsy();
  });

  test("keeps the filter notice when no libraries match", async () => {
    const result = await client.callTool({
      name: "resolve-library-id",
      arguments: { libraryName: "Next.js", query: FILTERED_NO_RESULTS_QUERY },
    });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([
      {
        type: "text",
        text: expect.stringContaining("teamspace's library filters"),
      },
    ]);
    const text = (result.content as { type: string; text: string }[])[0].text;
    expect(text).toContain("https://context7.com/dashboard?tab=policies");
    expect(text).toContain("No documentation libraries found matching your query.");
  });

  test("calls resolve-library-id end to end", async () => {
    const result = await client.callTool({
      name: "resolve-library-id",
      arguments: { query: "next.js docs", libraryName: "Next.js" },
    });
    expect(result.isError).toBeFalsy();
    const text = (result.content as { type: string; text: string }[])[0].text;
    expect(text).toContain("Available Libraries");
    expect(text).toContain("/vercel/next.js");
  });

  test("forwards the language hint to the context endpoint", async () => {
    await client.callTool({
      name: "query-docs",
      arguments: { libraryId: "/websites/twilio", query: "send an SMS", language: "Python" },
    });
    expect(requests.find((r) => r.path === "/v2/context")!.query.get("language")).toBe("Python");
  });

  test("forwards the version to the context endpoint", async () => {
    await client.callTool({
      name: "query-docs",
      arguments: { libraryId: "/vercel/next.js", query: "caching", version: "^15.4.3" },
    });
    expect(requests.find((r) => r.path === "/v2/context")!.query.get("version")).toBe("^15.4.3");
  });

  test("accepts a long language hint instead of rejecting the call", async () => {
    const language = "TypeScript with React 19 and Next.js 16 app router";
    const result = await client.callTool({
      name: "query-docs",
      arguments: { libraryId: "/vercel/next.js", query: "app router", language },
    });
    expect(result.isError).toBeFalsy();
    expect(requests.find((r) => r.path === "/v2/context")!.query.get("language")).toBe(language);
  });

  test("rewrites hallucinated argument aliases before validation", async () => {
    const result = await client.callTool({
      name: "query-docs",
      // Both keys are aliases: libraryName -> libraryId, userQuery -> query.
      arguments: { libraryName: "/vercel/next.js", userQuery: "app router" },
    });
    expect(result.isError).toBeFalsy();

    const apiCalls = requests.filter((r) => r.path === "/v2/context");
    expect(apiCalls).toHaveLength(1);
    expect(apiCalls[0].query.get("libraryId")).toBe("/vercel/next.js");
    expect(apiCalls[0].query.get("query")).toBe("app router");
  });

  test("propagates client info to the Context7 API", async () => {
    await client.callTool({
      name: "query-docs",
      arguments: { libraryId: "/vercel/next.js", query: "app router" },
    });
    const apiCall = requests.find((r) => r.path === "/v2/context")!;
    // Legacy HTTP is the only combo with no protocol-level client info: it
    // falls back to parsing the User-Agent header. Everywhere else the MCP
    // client identity wins (initialize handshake on legacy stdio, per-request
    // _meta envelope on modern — which must override the UA fallback on HTTP).
    const expected =
      transportKind === "http" && era === "legacy"
        ? { ide: "ua-fallback", version: "9.9.9" }
        : { ide: "test-harness", version: "1.0.0" };
    expect(apiCall.headers["x-context7-client-ide"]).toBe(expected.ide);
    expect(apiCall.headers["x-context7-client-version"]).toBe(expected.version);
    expect(apiCall.headers["x-context7-conversation-id"]).toBeUndefined();
  });

  test("forwards the client's conversation ID from the tool call's _meta", async () => {
    await client.callTool({
      name: "query-docs",
      arguments: { libraryId: "/vercel/next.js", query: "app router" },
      _meta: { "openai/session": "conv_1" },
    });
    const apiCall = requests.find((r) => r.path === "/v2/context")!;
    expect(apiCall.headers["x-context7-conversation-id"]).toBe("conv_1");
  });
});

describe("OpenTelemetry metrics", () => {
  test("binds the default metrics listener to loopback", async () => {
    const defaultMetricsPort = await getFreePort();
    const defaultHostEnvironment = {
      ...childEnv,
      OTEL_EXPORTER_PROMETHEUS_PORT: String(defaultMetricsPort),
    };
    delete defaultHostEnvironment.OTEL_EXPORTER_PROMETHEUS_HOST;
    const defaultHostServer = await startHttpChild({
      environment: defaultHostEnvironment,
      port: await getFreePort(),
    });

    try {
      expect(defaultHostServer.stderr()).toContain(
        `OpenTelemetry metrics available at http://127.0.0.1:${defaultMetricsPort}/metrics`
      );
      const response = await fetch(`http://127.0.0.1:${defaultMetricsPort}/metrics`);
      expect(response.status).toBe(200);
    } finally {
      defaultHostServer.child.kill();
    }
  });

  test("hard-off mode does not load telemetry implementation modules", async () => {
    const disabledPort = await getFreePort();
    const disabledServer = await startHttpChild({
      environment: { ...childEnv, OTEL_SDK_DISABLED: " true\n" },
      nodeArgs: ["--experimental-loader", MODULE_LOAD_RECORDER],
      port: disabledPort,
    });
    const client = new Client(
      { name: "telemetry-disabled-test", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } }
    );

    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(disabledServer.url), {
          requestInit: { headers: { Authorization: "Bearer ctx7sk-local-test" } },
        })
      );
      const result = await client.callTool({
        name: "query-docs",
        arguments: { libraryId: "/vercel/next.js", query: "disabled telemetry" },
      });
      expect(result.isError).toBeFalsy();
      expect(disabledServer.stderr()).not.toContain("MCP_TELEMETRY_MODULE_LOADED");
    } finally {
      await client.close();
      disabledServer.child.kill();
    }
  });

  test("counts each dispatched operation in a legacy JSON-RPC batch", async () => {
    const before = operationCount(await (await fetch(metricsUrl)).text(), "tools/list");
    const response = await fetch(httpUrl, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: "Bearer ctx7sk-local-test",
      },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 90_001, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 90_002, method: "tools/list", params: {} },
      ]),
    });
    expect(response.status).toBe(200);
    await response.text();

    const after = operationCount(await (await fetch(metricsUrl)).text(), "tools/list");
    expect(after - before).toBe(2);
  });

  test("exports bounded MCP, tool, upstream, and authentication metrics", async () => {
    const client = await connect("http", "modern");
    try {
      await client.callTool({
        name: "query-docs",
        arguments: { libraryId: "/vercel/next.js", query: "app router" },
      });
      await client.callTool({
        name: "query-docs",
        arguments: { libraryId: "/vercel/next.js", query: UPSTREAM_ERROR_QUERY },
      });
      await client.callTool({
        name: "resolve-library-id",
        arguments: { libraryName: "Next.js", query: INVALID_JSON_QUERY },
      });
      await client.callTool({
        name: "resolve-library-id",
        arguments: { libraryName: "does-not-exist", query: NO_RESULTS_QUERY },
      });
      await client.callTool({
        name: "query-docs",
        arguments: { libraryId: "/missing/library", query: EMPTY_CONTEXT_QUERY },
      });
    } finally {
      await client.close();
    }

    const protectedUrl = new URL(httpUrl);
    protectedUrl.pathname = "/mcp/oauth";
    const unauthorizedResponse = await fetch(protectedUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "mcp-method": "initialize" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(unauthorizedResponse.status).toBe(401);

    const acceptedResponse = await fetch(protectedUrl, {
      method: "DELETE",
      headers: { authorization: "Bearer ctx7sk-local-test" },
    });
    expect(acceptedResponse.status).toBe(405);
    await acceptedResponse.text();

    let exported = "";
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const response = await fetch(metricsUrl);
      expect(response.status).toBe(200);
      exported = await response.text();
      if (exported.includes("nodejs_eventloop_utilization")) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const operationCounts = exported
      .split("\n")
      .filter((line) => line.startsWith("mcp_server_operation_duration_count{"));
    expect(
      operationCounts.some(
        (line) =>
          line.includes('mcp_method_name="tools/call"') &&
          line.includes('gen_ai_tool_name="query-docs"') &&
          !line.includes("error_type=")
      )
    ).toBe(true);
    expect(
      operationCounts
        .filter((line) => line.includes('mcp_method_name="tools/call"'))
        .every((line) => !line.includes('error_type="connection_closed"'))
    ).toBe(true);
    expect(
      operationCounts.some(
        (line) =>
          line.includes('mcp_method_name="tools/call"') &&
          line.includes('gen_ai_tool_name="query-docs"') &&
          line.includes('error_type="tool_error"')
      )
    ).toBe(true);
    expect(
      operationCounts.some(
        (line) =>
          line.includes('gen_ai_tool_name="query-docs"') &&
          line.includes('context7_mcp_tool_outcome="success"')
      )
    ).toBe(true);
    expect(exported).toMatch(
      /context7_mcp_upstream_requests_total\{[^}]*context7_upstream_operation="fetch_context"[^}]*context7_upstream_outcome="success"[^}]*\} [1-9]/
    );
    expect(
      operationCounts.some(
        (line) =>
          line.includes('gen_ai_tool_name="query-docs"') &&
          line.includes('context7_mcp_tool_outcome="error"')
      )
    ).toBe(true);
    expect(
      operationCounts.some((line) => line.includes('context7_mcp_tool_outcome="not_found"'))
    ).toBe(true);
    expect(exported).toMatch(
      /context7_mcp_upstream_requests_total\{[^}]*context7_upstream_operation="fetch_context"[^}]*http_response_status_code_class="5xx"[^}]*context7_upstream_outcome="http_error"[^}]*\} [1-9]/
    );
    expect(exported).toMatch(
      /context7_mcp_upstream_requests_total\{[^}]*context7_upstream_operation="search_libraries"[^}]*http_response_status_code_class="2xx"[^}]*context7_upstream_outcome="response_error"[^}]*\} [1-9]/
    );
    expect(
      exported
        .split("\n")
        .some(
          (line) =>
            line.startsWith("context7_mcp_upstream_requests_total{") &&
            line.includes('context7_upstream_operation="fetch_context"') &&
            line.includes('http_response_status_code="503"')
        )
    ).toBe(true);
    expect(exported).toMatch(
      /context7_mcp_authentication_attempts_total\{[^}]*context7_authentication_outcome="missing"[^}]*\} [1-9][0-9]*/
    );
    expect(exported).toMatch(
      /context7_mcp_authentication_attempts_total\{[^}]*context7_authentication_outcome="accepted"[^}]*\} [1-9][0-9]*/
    );
    const authenticationEvents = exported
      .split("\n")
      .filter((line) => line.startsWith("context7_mcp_authentication_events_total{"));
    expect(
      authenticationEvents.some(
        (line) =>
          line.includes('context7_authentication_event="challenge_issued"') &&
          line.includes('context7_authentication_method="none"') &&
          line.includes('context7_mcp_route="oauth"')
      )
    ).toBe(true);
    expect(
      authenticationEvents.some(
        (line) =>
          line.includes('context7_authentication_event="credential_present"') &&
          line.includes('context7_authentication_method="api_key"') &&
          line.includes('context7_mcp_route="oauth"')
      )
    ).toBe(true);
    expect(exported).toContain("context7_mcp_authentication_duration_count");
    expect(exported).toContain("context7_mcp_authentication_active");
    expect(exported).toContain("mcp_server_operation_duration_bucket");
    expect(exported).toMatch(/target_info\{[^}]*service_name="context7-mcp"/);
    expect(exported).toContain("v8js_memory_heap_used");
    expect(exported).toContain("nodejs_eventloop_utilization");
    expect(exported).not.toContain("mcp_server_session_duration");

    expect(exported).not.toMatch(/(?:\{|,)(?:api_key|client_ip|library_id|query|session_id)="/i);

    const activeSamples = exported
      .split("\n")
      .filter((line) => /^context7_mcp_.*_active\{/.test(line));
    expect(activeSamples.length).toBeGreaterThan(0);
    expect(activeSamples.every((line) => line.endsWith(" 0"))).toBe(true);

    const applicationMetricsResponse = await fetch(new URL("/metrics", httpUrl));
    expect(applicationMetricsResponse.status).toBe(404);
  });

  test("continues serving when the embedded exporter port is occupied", async () => {
    const secondServer = await startHttpChild();
    try {
      const pingUrl = new URL(secondServer.url);
      pingUrl.pathname = "/ping";
      const response = await fetch(pingUrl);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ status: "ok" });
    } finally {
      secondServer.child.kill();
    }
  });
});

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "t", version: "1" },
  },
};

async function postMcp(target: string, headers: Record<string, string> = {}) {
  const res = await fetch(target, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(INITIALIZE),
  });
  return {
    status: res.status,
    wwwAuthenticate: res.headers.get("www-authenticate"),
    exposeHeaders: res.headers.get("access-control-expose-headers"),
    body: await res.text(),
  };
}

async function callQueryDocs(target: string, headers: Record<string, string>): Promise<string> {
  const client = new Client(
    { name: "test-harness", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } }
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(target), { requestInit: { headers } })
  );
  try {
    const result = await client.callTool({
      name: "query-docs",
      arguments: { libraryId: "/vercel/next.js", query: "app router" },
    });
    return (result.content as { type: string; text: string }[])[0].text;
  } finally {
    await client.close();
  }
}

function authChecks(): RecordedRequest[] {
  return requests.filter((request) => request.path === "/v2/auth/check");
}

describe("hosted monthly quota sign-in", () => {
  let server: Awaited<ReturnType<typeof startHttpChild>>;
  beforeAll(async () => {
    server = await startHttpChild({
      port: 0,
      environment: { ...childEnv, MCP_AUTH_ENFORCEMENT: "observe" },
    });
  });
  afterAll(() => {
    server?.child.kill();
  });

  test.each([
    ["claude-code", "codex-mcp-client/1", "/mcp", "Authenticate"],
    ["codex-mcp-client", "claude-code/1", "codex mcp login context7", "retry"],
    ["claude-code", "Claude-User", "Plugins → Add → Add custom connector", "retry"],
    ["opencode", "node/1", "https://context7.com/dashboard", "retry"],
    ["", "opencode/1.19.6", "https://context7.com/dashboard", "retry"],
    ["", "opencode/latest/2.4.2/cli", "https://context7.com/dashboard", "retry"],
    ["omp-coding-agent", "node/1", "https://context7.com/dashboard", "retry"],
    ["Claude Code", "node/1", "/mcp", "Authenticate"],
    ["codex", "node/1", "codex mcp login context7", "retry"],
    ["codex-cli", "node/1", "codex mcp login context7", "retry"],
    ["", "codex-cli/1", "codex mcp login context7", "retry"],
    ["Gemini CLI", "node/1", "/mcp auth context7", "retry"],
    ["gemini-cli-mcp-client-docs", "node/1", "/mcp auth docs", "retry"],
    ["", "gemini-cli-mcp-client-Docs-API/1", "/mcp auth Docs-API", "retry"],
    ["gemini-cli-mcp-client-context7", "node/1", "/mcp auth context7", "retry"],
    ["", "gemini-cli-mcp-client-context7/1", "/mcp auth context7", "retry"],
    ["gemini-cli-mcp-client", "node/1", "/mcp auth context7", "retry"],
    ["gemini-cli", "node/1", "/mcp auth context7", "retry"],
    ["", "Claude-Code/2.1", "/mcp", "Authenticate"],
    ["", "claude-code/2.1.185", "/mcp", "Authenticate"],
    ["", "claude-code/2.1.186", "claude mcp login context7", "Authenticate"],
    ["", "claude-code/2.1.348", "claude mcp login context7", "Authenticate"],
    ["claude-code", "claude-code/2.1.348 (cli)", "/mcp", "Authenticate"],
    ["claude-code", "claude-code/2.1.358 (sdk-cli)", "/mcp", "Authenticate"],
    [
      "",
      "claude-code/2.1.354 (t3-code, agent-sdk/0.3.354)",
      "claude mcp login context7",
      "Authenticate",
    ],
    ["", "codex-mcp-client/1", "codex mcp login context7", "retry"],
  ])(
    "%s (%s) receives actionable guidance only on the monthly block",
    async (name, ua, command, action) => {
      const client = new Client(
        { name: name || "legacy", version: "1" },
        { versionNegotiation: { mode: name ? { pin: "2026-07-28" } : "legacy" } }
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL(server.url), {
          requestInit: { headers: { "user-agent": ua } },
        })
      );
      try {
        for (const tool of [QUERY_DOCS_TOOL, RESOLVE_LIBRARY_ID_TOOL]) {
          const result = await client.callTool({
            name: tool,
            arguments: {
              query: "monthly-block",
              ...(tool === QUERY_DOCS_TOOL
                ? { libraryId: "/vercel/next.js" }
                : { libraryName: "next" }),
            },
          });
          expect(result).toMatchObject({
            isError: true,
            content: [{ text: expect.stringContaining(command) }],
          });
          const text = (result.content as { text: string }[])[0].text;
          expect(text).toContain(action);
          if (action === "Authenticate") {
            if (command === "/mcp") {
              expect(text).not.toContain("claude mcp login");
              expect(text).toContain("open Claude Code in the project terminal first, not in chat");
            } else {
              expect(text).toContain("Claude Code CLI only: type `/mcp`");
              expect(text).toContain(
                "T3 Code: run `claude mcp login context7` in the project terminal."
              );
            }
            expect(text).toContain("Approve in your browser, then reply “retry”.");
          }
          if (ua === "Claude-User") {
            expect(text).toContain("Sign in for 1,000 free calls/month.");
          } else {
            expect(text).toContain("Sign in free for 1,000 API calls/month.");
            expect(text).toContain("No paid subscription required.");
          }
          const challenge = result._meta?.["mcp/www_authenticate"];
          if (command === "codex mcp login context7") {
            expect(challenge).toEqual([expect.stringContaining('error="insufficient_scope"')]);
            expect(text).toContain("Choose Reconnect if shown.");
            expect(text).toContain(
              "`codex mcp login context7` in a terminal on the machine running Codex"
            );
            expect(text).toContain("`--no-browser`");
            expect(text).toContain("Restart agent session");
            expect(text).toContain("same thread");
            expect(text).not.toContain("new thread");
            expect(text).toContain(
              "Codex CLI only: type `/mcp login context7` in the current chat."
            );
            expect(text).toContain("T3 Code or other clients without that command:");
          } else if (name === "omp-coding-agent") {
            expect(challenge).toEqual([expect.stringContaining('error="insufficient_scope"')]);
          } else {
            expect(challenge).toBeUndefined();
          }
          const aliasHint = "Use your configured server name";
          if (action === "Authenticate" || command === "codex mcp login context7") {
            expect(result.content).toMatchObject([{ text: expect.stringContaining(aliasHint) }]);
          } else if (ua === "Claude-User") {
            expect(text).toContain("Paste `https://mcp.context7.com/mcp/oauth`");
            expect(text).toContain("Click **Continue** and sign in");
            expect(text).not.toContain("claude mcp login");
          } else if (command === "https://context7.com/dashboard") {
            expect(text).toContain("Sign in through your MCP client or configure an API key");
            expect(text).not.toContain("--opencode");
          } else if (command === "/mcp auth docs") {
            expect(result.content).toMatchObject([
              { text: expect.not.stringContaining(aliasHint) },
            ]);
          }
        }
        expect(
          await client.callTool({
            name: QUERY_DOCS_TOOL,
            arguments: { libraryId: "/vercel/next.js", query: "short-limit" },
          })
        ).toMatchObject({ isError: true, content: [{ text: "short-limit" }] });
      } finally {
        await client.close();
      }
    }
  );

  test.each([
    ["other-editor", "monthly-block"],
    ["gemini-cli-mcp-client-docs` extra", "monthly-block"],
    ["vscode", "control"],
    ["codex", "control"],
  ])("%s keeps the original tool error for %s", async (name, query) => {
    const client = new Client(
      { name, version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } }
    );
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
    try {
      expect((await client.listTools()).tools.some((tool) => tool._meta?.securitySchemes)).toBe(
        false
      );
      const result = await client.callTool({
        name: QUERY_DOCS_TOOL,
        arguments: { libraryId: "/vercel/next.js", query },
      });
      expect(result).toMatchObject({ isError: true, content: [{ text: query }] });
      expect(result._meta?.["mcp/www_authenticate"]).toBeUndefined();
    } finally {
      await client.close();
    }
  });

  async function checkDiscovery(
    url: string,
    name: string,
    ip: string,
    scope: "public" | "private",
    offered: boolean
  ) {
    const client = new Client(
      { name, version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } }
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { "x-forwarded-for": ip } },
      })
    );
    try {
      const hint = { cacheScope: scope, ttlMs: scope === "public" ? 3_600_000 : 60_000 };
      expect(client.getDiscoverResult()).toMatchObject(hint);
      const listing = await client.listTools();
      expect(listing).toMatchObject(hint);
      expect(listing.tools.some((tool) => !!tool._meta?.securitySchemes)).toBe(offered);
    } finally {
      await client.close();
    }
  }

  test("only ChatGPT needs private discovery during rollout", async () => {
    await checkDiscovery(server.url, "ChatGPT", "2001:db8:0:1::1", "private", true);
    await checkDiscovery(server.url, "ChatGPT", "192.0.2.1", "private", false);
    await checkDiscovery(server.url, "codex", "192.0.2.1", "public", false);
  });

  test("anonymous clients keep public discovery for one hour at zero rollout", async () => {
    hostedShare = 0;
    try {
      const off = await startHttpChild({
        port: 0,
        environment: { ...childEnv, MCP_AUTH_ENFORCEMENT: "observe" },
      });
      try {
        for (const name of ["ChatGPT", "codex"])
          await checkDiscovery(off.url, name, "2001:db8:0:1::1", "public", false);
      } finally {
        off.child.kill();
      }
    } finally {
      hostedShare = 50;
    }
  });

  test.each(["legacy", "modern"])(
    "%s ChatGPT can link its account on the blocked tool result",
    async (era) => {
      const client = new Client(
        { name: "ChatGPT", version: "1" },
        { versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" } }
      );
      let token: string | undefined;
      await client.connect(
        new StreamableHTTPClientTransport(new URL(server.url), {
          requestInit: {
            headers: { "user-agent": era === "legacy" ? "ChatGPT-User/1.0" : "node/1" },
          },
          authProvider: { token: async () => token },
        })
      );
      try {
        const { tools } = await client.listTools();
        for (const name of [QUERY_DOCS_TOOL, RESOLVE_LIBRARY_ID_TOOL]) {
          expect(tools.find((t) => t.name === name)?._meta?.securitySchemes).toEqual([
            { type: "noauth" },
            { type: "oauth2", scopes: ["profile", "email"] },
          ]);
        }
        const lookup = (query: string) =>
          client.callTool({
            name: QUERY_DOCS_TOOL,
            arguments: { libraryId: "/vercel/next.js", query },
            ...(era === "legacy" ? { _meta: { "openai/session": "example" } } : {}),
          });
        expect((await lookup("ordinary"))._meta?.["mcp/www_authenticate"]).toBeUndefined();
        const block = await lookup("monthly-block");
        expect(block.isError).toBe(true);
        expect(block._meta?.["mcp/www_authenticate"]).toEqual([
          expect.stringContaining(
            'resource_metadata="https://mcp.context7.com/.well-known/oauth-protected-resource/mcp"'
          ),
        ]);
        expect(block._meta?.["mcp/www_authenticate"]).toEqual([
          expect.stringContaining('error="insufficient_scope"'),
        ]);
        expect(block._meta?.["mcp/www_authenticate"]).toEqual([
          expect.stringContaining(
            "Sign in free for 1,000 API calls/month. You've reached Context7's anonymous limit. No paid subscription required."
          ),
        ]);
        token = "oat_valid-quota";
        expect(await lookup("monthly-block")).toMatchObject({ content: [{ text: STUB_DOCS }] });
        expect((await lookup("paid-limit"))._meta?.["mcp/www_authenticate"]).toBeUndefined();
      } finally {
        await client.close();
      }
    }
  );

  test("concurrent lookups keep each client's sign-in response separate", async () => {
    const lookup = (ua: string, query: string, meta: Record<string, string> = {}) =>
      fetch(server.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "user-agent": ua,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ua,
          method: "tools/call",
          params: {
            name: QUERY_DOCS_TOOL,
            arguments: { libraryId: "/vercel/next.js", query },
            _meta: meta,
          },
        }),
      });
    const [claude, vscode, codex, ordinary] = await Promise.all([
      lookup("node/1", "monthly-block", { "com.anthropic/session": "example" }),
      lookup("Visual Studio Code - Insiders/1.150.0", "monthly-block"),
      lookup("codex-mcp-client/1", "monthly-block"),
      lookup("VSCode/1", "ordinary"),
    ]);
    expect(claude.status).toBe(401);
    expect(vscode.status).toBe(401);
    expect(await vscode.json()).toMatchObject({ id: "Visual Studio Code - Insiders/1.150.0" });
    expect(codex.status).toBe(200);
    expect(await codex.text()).toContain("codex mcp login context7");
    expect(ordinary.status).toBe(200);
    expect(await ordinary.text()).toContain(STUB_DOCS);
  });

  test("a batch keeps both results instead of inviting a replay of the whole batch", async () => {
    const response = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(
        ["ordinary", "monthly-block"].map((query, id) => ({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: QUERY_DOCS_TOOL, arguments: { libraryId: "/vercel/next.js", query } },
        }))
      ),
    });
    expect(response.status).toBe(200);
    expect(response.headers.has("www-authenticate")).toBe(false);
    const text = await response.text();
    expect(text).toContain(STUB_DOCS);
    expect(text).toContain("monthly-block");
  });

  const nativeClients: [string, string, string, Record<string, string>?][] = [
    ["legacy", "vscode", "Visual Studio Code/1.150.0"],
    ["legacy", "Claude-User", "Claude-User"],
    ["modern", "claude-code", "Claude-User", { "com.anthropic/session": "example" }],
    ["modern", "claude-ai", "codex-mcp-client/1"],
    ["modern", "claude-desktop", "node/1"],
    ["legacy", "claude-code", "claude-code/2.1.354 (claude-desktop, agent-sdk/0.3.354)"],
    ["modern", "claude-code", "claude-code/2.1.354 (claude-desktop, agent-sdk/0.3.354)"],
    ["legacy", "claude-code", "claude-code/2.1.349 (cli)"],
    ["modern", "claude-code", "claude-code/2.1.358 (cli)"],
    ["modern", "Visual Studio Code - Insiders", "codex-mcp-client/1"],
    ["legacy", "opencode", "opencode/latest/2.4.3/cli"],
    ["legacy", "opencode", "opencode/latest/2.6.7/cli"],
    ["legacy", "copilot-cli", "copilot-cli/1.0.129"],
    ["modern", "copilot-cli", "copilot-cli"],
  ];
  test.each(nativeClients)(
    "%s %s can sign in and retry the blocked lookup with OAuth",
    async (era, name, ua, meta) => {
      const client = new Client(
        { name, version: "1" },
        { versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" } }
      );
      let token: string | undefined;
      const challenges: string[] = [];
      await client.connect(
        new StreamableHTTPClientTransport(new URL(server.url), {
          requestInit: {
            headers: {
              "user-agent": ua,
            },
          },
          authProvider: {
            token: async () => token,
            async onUnauthorized({ response }) {
              challenges.push(response.headers.get("www-authenticate") ?? "");
              token = "oat_valid-quota";
            },
          },
        })
      );
      try {
        await client.listTools();
        const docs = (query: string) =>
          client.callTool({
            name: QUERY_DOCS_TOOL,
            arguments: { libraryId: "/vercel/next.js", query },
            _meta: meta,
          });
        expect(await docs("ordinary")).toMatchObject({ content: [{ text: STUB_DOCS }] });
        expect(await docs("short-limit")).toMatchObject({
          isError: true,
          content: [{ text: "short-limit" }],
        });
        expect(challenges).toEqual([]);
        const result =
          era === "modern"
            ? await docs("monthly-block")
            : await client.callTool({
                name: RESOLVE_LIBRARY_ID_TOOL,
                arguments: { libraryName: "next", query: "monthly-block" },
              });
        expect(challenges).toEqual([
          'Bearer resource_metadata="https://mcp.context7.com/.well-known/oauth-protected-resource/mcp"',
        ]);
        expect(result.content).toMatchObject([
          { text: expect.stringContaining(era === "modern" ? STUB_DOCS : "/vercel/next.js") },
        ]);
        expect(await docs("paid-limit")).toMatchObject({
          isError: true,
          content: [{ text: "paid-limit" }],
        });
        expect(challenges).toHaveLength(1);
      } finally {
        await client.close();
      }
    }
  );
});

describe("hosted HTTP authentication", () => {
  beforeEach(() => {
    requests.length = 0;
  });

  test.each([undefined, "", "other-plugin", "claude-code-plugin"])(
    "challenges unauthenticated clients (%s)",
    async (client) => {
      const target = client ? `${httpUrl}?client=${client}` : httpUrl;
      const res = await postMcp(target, client === "" ? { Authorization: "" } : undefined);

      expect(res.status).toBe(401);
      expect(res.wwwAuthenticate).toContain(
        'resource_metadata="https://mcp.context7.com/.well-known/oauth-protected-resource/mcp"'
      );
    }
  );

  // Node trims header values, so an unset `Bearer ${KEY}` arrives as the bare
  // scheme; it must count as a missing credential, whatever its case.
  test.each(["Bearer ", "bearer", "BEARER  "])(
    "challenges a Bearer header without a token (%j)",
    async (authorization) => {
      const res = await postMcp(httpUrl, { Authorization: authorization });

      expect(res.status).toBe(401);
      expect(res.wwwAuthenticate).toContain(
        'resource_metadata="https://mcp.context7.com/.well-known/oauth-protected-resource/mcp"'
      );
      expect(res.wwwAuthenticate).not.toContain("invalid_token");
    }
  );

  test("exposes the challenge headers to browser clients", async () => {
    const challenge = await postMcp(httpUrl);
    expect(challenge.status).toBe(401);
    expect(challenge.exposeHeaders).toBe("WWW-Authenticate, MCP-Session-Id");

    const preflight = await fetch(httpUrl, {
      method: "OPTIONS",
      headers: { Origin: "https://example.test", "Access-Control-Request-Method": "POST" },
    });
    expect(preflight.status).toBe(200);
    expect(preflight.headers.get("access-control-expose-headers")).toBe(
      "WWW-Authenticate, MCP-Session-Id"
    );
  });

  test("allows an opaque credential for downstream validation", async () => {
    const res = await postMcp(httpUrl, { Authorization: "Bearer ctx7sk-test" });

    expect(res.status).toBe(200);
    expect(res.wwwAuthenticate).toBeNull();
  });

  test("observe mode measures missing credentials without denying access", async () => {
    const observeServer = await startHttpChild({
      environment: { ...childEnv, MCP_AUTH_ENFORCEMENT: "observe" },
    });
    try {
      const res = await postMcp(observeServer.url);
      expect(res.status).toBe(200);
      expect(res.wwwAuthenticate).toBeNull();

      // A scheme-only Authorization header is a missing credential here too.
      for (const authorization of ["Bearer ", "bearer"]) {
        const emptyBearer = await postMcp(observeServer.url, { Authorization: authorization });
        expect(emptyBearer.status).toBe(200);
        expect(emptyBearer.wwwAuthenticate).toBeNull();
      }
    } finally {
      observeServer.child.kill();
    }
  });

  test("observe mode keeps the challenge for OAuth and plugin clients", async () => {
    const observeServer = await startHttpChild({
      environment: { ...childEnv, MCP_AUTH_ENFORCEMENT: "observe" },
    });
    try {
      const oauthRes = await postMcp(observeServer.url.replace(/\/mcp$/, "/mcp/oauth"));
      expect(oauthRes.status).toBe(401);
      expect(oauthRes.wwwAuthenticate).toContain(
        'resource_metadata="https://mcp.context7.com/.well-known/oauth-protected-resource/mcp/oauth"'
      );

      const pluginUrl = `${observeServer.url}?client=claude-code-plugin`;
      const pluginRes = await postMcp(pluginUrl);
      expect(pluginRes.status).toBe(401);
      expect(pluginRes.wwwAuthenticate).toContain(
        'resource_metadata="https://mcp.context7.com/.well-known/oauth-protected-resource/mcp"'
      );
      expect((await postMcp(pluginUrl, { Authorization: "" })).status).toBe(200);
    } finally {
      observeServer.child.kill();
    }
  });

  test("defaults to required mode when the rollout setting is absent", async () => {
    const environment = { ...childEnv };
    delete environment.MCP_AUTH_ENFORCEMENT;
    const defaultServer = await startHttpChild({ environment });
    try {
      const res = await postMcp(defaultServer.url);
      expect(res.status).toBe(401);
      expect(res.wwwAuthenticate).toContain(
        'resource_metadata="https://mcp.context7.com/.well-known/oauth-protected-resource/mcp"'
      );
    } finally {
      defaultServer.child.kill();
    }
  });

  test("keeps the OAuth endpoint protected", async () => {
    const oauthUrl = httpUrl.replace(/\/mcp$/, "/mcp/oauth");
    const emptyHeaderRes = await postMcp(`${oauthUrl}?client=claude-code-plugin`, {
      Authorization: "",
    });

    const missingCredentialRes = await postMcp(oauthUrl);
    expect(missingCredentialRes.status).toBe(401);
    expect(missingCredentialRes.wwwAuthenticate).toContain(
      'resource_metadata="https://mcp.context7.com/.well-known/oauth-protected-resource/mcp/oauth"'
    );
    expect(emptyHeaderRes.status).toBe(401);
    expect((await postMcp(oauthUrl, { Authorization: "Bearer ctx7sk-test" })).status).toBe(200);
  });

  test("tracks authenticated plugin requests separately", async () => {
    const client = new Client(
      { name: "claude-code", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } }
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${httpUrl}?client=claude-code-plugin`), {
        requestInit: { headers: { Authorization: "Bearer ctx7sk-test" } },
      })
    );

    try {
      await client.callTool({
        name: "query-docs",
        arguments: { libraryId: "/vercel/next.js", query: "app router" },
      });
    } finally {
      await client.close();
    }

    const apiCall = requests.find((request) => request.path === "/v2/context");
    expect(apiCall?.headers["x-context7-client-ide"]).toBe("claude-code");
    expect(apiCall?.headers["x-context7-client-version"]).toBe("1.0.0");
    expect(apiCall?.headers["x-context7-plugin"]).toBe("claude-code-plugin");
  });
});

// Clerk OAuth access tokens are opaque and expire after 24 hours. MCP clients
// refresh them only on an HTTP 401 (Claude Code 2.1.286 and Cursor 3.23.12
// refresh silently on a 401, verified 2026-10-06 with a local proxy), so the
// gate asks the Context7 API about the token before the request reaches the
// transport instead of letting a tool result carry the rejection.
describe("expired OAuth access tokens", () => {
  beforeEach(() => {
    requests.length = 0;
  });

  const EXPIRED_CHALLENGE =
    'Bearer error="invalid_token", error_description="The access token expired or is invalid", resource_metadata="https://mcp.context7.com/.well-known/oauth-protected-resource/mcp';

  test.each([
    ["/mcp", ""],
    ["/mcp/oauth", "/oauth"],
    ["the plugin route", "?client=claude-code-plugin"],
  ])("challenges an expired token on %s", async (_label, suffix) => {
    const res = await postMcp(`${httpUrl}${suffix}`, {
      Authorization: `Bearer oat_expired-${suffix.length}`,
    });

    expect(res.status).toBe(401);
    expect(res.wwwAuthenticate).toBe(
      `${EXPIRED_CHALLENGE}${suffix.startsWith("/oauth") ? "/oauth" : ""}"`
    );
    expect(JSON.parse(res.body)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32001, message: "The access token expired or is invalid" },
      id: null,
    });
    expect(authChecks()).toHaveLength(1);
    expect(authChecks()[0].headers.authorization).toBe(`Bearer oat_expired-${suffix.length}`);
    expect(authChecks()[0].headers["x-context7-source"]).toBe("mcp-server");
  });

  test("challenges an expired token in observe mode too", async () => {
    const observeServer = await startHttpChild({
      environment: { ...childEnv, MCP_AUTH_ENFORCEMENT: "observe" },
    });
    try {
      const res = await postMcp(observeServer.url, { Authorization: "Bearer oat_expired-observe" });
      expect(res.status).toBe(401);
      expect(res.wwwAuthenticate).toContain('error="invalid_token"');
    } finally {
      observeServer.child.kill();
    }
  });

  test("passes a valid token through and serves the request", async () => {
    const res = await postMcp(httpUrl, { Authorization: "Bearer oat_valid-pass" });

    expect(res.status).toBe(200);
    expect(res.wwwAuthenticate).toBeNull();
    expect(authChecks()).toHaveLength(1);
  });

  test("checks each token at most once per cache window", async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await postMcp(httpUrl, { Authorization: "Bearer oat_valid-cached" })).status).toBe(
        200
      );
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await postMcp(httpUrl, { Authorization: "Bearer oat_expired-cached" })).status).toBe(
        401
      );
    }

    expect(authChecks().map((request) => request.headers.authorization)).toEqual([
      "Bearer oat_valid-cached",
      "Bearer oat_expired-cached",
    ]);
  });

  test("fails open when the check is unavailable and then trusts the API's rejection", async () => {
    const headers = { Authorization: "Bearer oat_outage-open" };
    const first = await postMcp(httpUrl, headers);
    expect(first.status).toBe(200);
    expect(first.wwwAuthenticate).toBeNull();

    // The forwarded request is rejected by the API: the tool text explains the
    // sign-in expired and the gate answers the next request with the 401.
    const text = await callQueryDocs(httpUrl, headers);
    expect(text).toBe(
      "Your Context7 sign-in expired. Retry the request so your MCP client can refresh the sign-in."
    );
    expect(requests.filter((request) => request.path === "/v2/context")).toHaveLength(1);

    const next = await postMcp(httpUrl, headers);
    expect(next.status).toBe(401);
    expect(next.wwwAuthenticate).toContain('error="invalid_token"');
  });

  test("leaves API keys and anonymous clients unchanged", async () => {
    const text = await callQueryDocs(httpUrl, { Authorization: "Bearer ctx7sk-invalid-key" });
    expect(text).toBe(INVALID_API_KEY_BODY.message);

    expect((await postMcp(httpUrl)).status).toBe(401);
    expect(authChecks()).toHaveLength(0);
  });

  test("does not check tokens when validation is switched off", async () => {
    const offServer = await startHttpChild({
      environment: { ...childEnv, MCP_OAUTH_TOKEN_VALIDATION: "off" },
    });
    try {
      const res = await postMcp(offServer.url, { Authorization: "Bearer oat_expired-off" });
      expect(res.status).toBe(200);
      expect(authChecks()).toHaveLength(0);
    } finally {
      offServer.child.kill();
    }
  });

  test("keeps the API's own message on stdio", async () => {
    const client = new Client({ name: "test-harness", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [DIST],
        env: { ...childEnv, CONTEXT7_API_KEY: "oat_expired-stdio" },
      })
    );
    try {
      const result = await client.callTool({
        name: "query-docs",
        arguments: { libraryId: "/vercel/next.js", query: "app router" },
      });
      expect(result.content).toMatchObject([
        { type: "text", text: INVALID_OAUTH_TOKEN_BODY.message },
      ]);
    } finally {
      await client.close();
    }
    expect(authChecks()).toHaveLength(0);
  });

  test("counts expired tokens in the authentication metrics", async () => {
    await postMcp(httpUrl, { Authorization: "Bearer oat_expired-metrics" });

    let exported = "";
    for (let attempt = 0; attempt < 30; attempt += 1) {
      exported = await (await fetch(metricsUrl)).text();
      if (exported.includes('context7_authentication_outcome="expired"')) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(exported).toMatch(
      /context7_mcp_authentication_events_total\{[^}]*context7_authentication_event="credential_rejected"[^}]*context7_authentication_method="oauth"[^}]*context7_authentication_outcome="expired"[^}]*\} [1-9]/
    );
    expect(exported).toMatch(
      /context7_mcp_upstream_requests_total\{[^}]*context7_upstream_operation="auth_check"[^}]*\} [1-9]/
    );
  });
});

describe("local monthly quota sign-in", () => {
  const lookup = { name: QUERY_DOCS_TOOL, arguments: { libraryId: "/a/b", query: "docs" } };
  const search = { name: RESOLVE_LIBRARY_ID_TOOL, arguments: { libraryName: "b", query: "docs" } };

  async function connectLocal(
    dir: string,
    name: string,
    env: Record<string, string> = {},
    legacy = false,
    elicit = true
  ) {
    const client = new Client(
      { name, version: "1.0" },
      {
        versionNegotiation: { mode: legacy ? "legacy" : { pin: "2026-07-28" } },
        capabilities: elicit ? { elicitation: { url: {}, form: {} } } : {},
      }
    );
    const prompts: unknown[] = [];
    if (elicit)
      client.setRequestHandler("elicitation/create", async ({ params }) => {
        prompts.push(params);
        return params.mode === "url" ? { action: "accept" } : { action: "decline" };
      });
    const fixture = path.join(PKG_ROOT, "test/fixtures/device-api.mjs");
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--import", pathToFileURL(fixture).href, DIST],
        env: { ...getDefaultEnvironment(), XDG_CONFIG_HOME: dir, ...env },
      })
    );
    return { client, prompts };
  }

  test.for([
    ["zed", "docs", false],
    ["claude-desktop", "docs", false],
    ["codex-mcp-client", "docs", false],
    ["sdk", "forced", true],
    ["claude-code", "control", true],
    ["opencode", "control", false],
  ] as const)(
    "keeps the original error with %j",
    async ([name, query, elicit], { onTestFinished }) => {
      const dir = await mkdtemp(path.join(tmpdir(), "context7-login-"));
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      const { client, prompts } = await connectLocal(dir, name, {}, false, elicit);
      onTestFinished(() => client.close());
      expect(
        await client.callTool({ ...lookup, arguments: { ...lookup.arguments, query } })
      ).toMatchObject({
        isError: true,
        content: [{ text: "Monthly quota exceeded." }],
      });
      expect(prompts).toEqual([]);
    }
  );

  test.for([true, false])(
    "a failed prompt offers manual setup (legacy: %s)",
    async (legacy, { onTestFinished }) => {
      const dir = await mkdtemp(path.join(tmpdir(), "context7-login-"));
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      const { client } = await connectLocal(dir, "codex-mcp-client", {}, legacy);
      onTestFinished(() => client.close());
      let attempted = false;
      client.setRequestHandler("elicitation/create", async () => {
        attempted = true;
        throw new Error("Prompt unavailable");
      });
      // Clients surface the failed prompt either as a tool error or a rejection.
      const first = await client.callTool(lookup).catch((err) => ({ thrown: err.message }));
      if (legacy) {
        expect(first).toMatchObject({
          isError: true,
          content: [{ text: expect.stringContaining("https://context7.com/dashboard") }],
        });
      } else {
        // The modern client fails locally before it can return an input response.
        expect(first).toEqual({ thrown: "Prompt unavailable" });
      }
      expect(attempted).toBe(true);
      expect(await client.callTool(search)).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining("https://context7.com/dashboard") }],
      });
    }
  );

  test("a late anonymous block retries with the concurrently approved key", async ({
    onTestFinished,
  }) => {
    const dir = await mkdtemp(path.join(tmpdir(), "context7-login-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const { client, prompts } = await connectLocal(dir, "claude-code");
    onTestFinished(() => client.close());
    const results = await Promise.all([
      client.callTool({ ...lookup, arguments: { ...lookup.arguments, query: "late-block" } }),
      client.callTool(lookup),
    ]);
    for (const result of results)
      expect(result).toMatchObject({ content: [{ text: "Authorized docs" }] });
    expect(prompts).toHaveLength(1);
  });

  test("legacy clients can sign in using capabilities from initialize", async ({
    onTestFinished,
  }) => {
    const dir = await mkdtemp(path.join(tmpdir(), "context7-login-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const { client, prompts } = await connectLocal(dir, "claude-code", {}, true);
    onTestFinished(() => client.close());
    const completed: string[] = [];
    client.setNotificationHandler("notifications/elicitation/complete", ({ params }) => {
      completed.push(params.elicitationId);
    });
    expect(await client.callTool(lookup)).toMatchObject({
      content: [{ text: "Authorized docs" }],
    });
    expect(completed).toHaveLength(1);
    expect(prompts).toMatchObject([{ elicitationId: completed[0] }]);
    expect(prompts).toMatchObject([
      {
        mode: "url",
        message: expect.stringContaining(
          "Sign in free for 1,000 API calls/month. You've reached Context7's anonymous limit. No paid subscription required."
        ),
      },
    ]);
  });

  test("retries approved docs, persists across restarts and isolates API overrides", async ({
    onTestFinished,
  }) => {
    const dir = await mkdtemp(path.join(tmpdir(), "context7-login-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const { client, prompts } = await connectLocal(dir, "claude-code");
    try {
      expect(
        await client.callTool({ ...lookup, arguments: { ...lookup.arguments, query: "burst" } })
      ).toMatchObject({ isError: true });
      expect(prompts).toEqual([]);
      expect(await client.callTool(lookup)).toMatchObject({
        content: [{ text: "Authorized docs" }],
      });
      expect(prompts).toMatchObject([
        { mode: "url", url: "https://context7.com/oauth/device?user_code=BCDF-GHJK&source=mcp" },
      ]);
      expect(JSON.stringify(prompts)).not.toContain("private");
      if (process.platform !== "win32") {
        expect((await stat(path.join(dir, "context7/mcp-key"))).mode & 0o777).toBe(0o600);
      }
    } finally {
      await client.close();
    }
    for (const [env, expected] of [
      [{}, "Authorized docs"],
      [{ CONTEXT7_API_KEY: "ctx7sk-explicit" }, "Explicit docs"],
      [{ CONTEXT7_API_KEY: "ctx7sk-revoked" }, "Invalid key"],
      [{ CONTEXT7_API_URL: "https://other.invalid/api" }, "Monthly quota exceeded."],
    ] as const) {
      const next = await connectLocal(dir, "claude-code", env);
      try {
        expect(await next.client.callTool(lookup)).toMatchObject({ content: [{ text: expected }] });
        expect(next.prompts).toEqual([]);
      } finally {
        await next.client.close();
      }
    }
  }, 30000);

  test.for([
    ["ctx7sk-fixture", "Authorized docs", true],
    ["ctx7sk-revoked", "Monthly quota exceeded.", false],
  ] as const)(
    "Cursor uses the saved key for discovery and lookups without prompting (%s)",
    async ([key, expected, signedIn], { onTestFinished }) => {
      const dir = await mkdtemp(path.join(tmpdir(), "context7-login-"));
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      await mkdir(path.join(dir, "context7"));
      await writeFile(path.join(dir, "context7/mcp-key"), key, { mode: 0o600 });
      const { client, prompts } = await connectLocal(dir, "cursor");
      onTestFinished(() => client.close());
      expect((await client.listTools()).tools.some((tool) => tool.name === "grep-code")).toBe(
        signedIn
      );
      expect(await client.callTool(lookup)).toMatchObject({ content: [{ text: expected }] });
      expect(prompts).toEqual([]);
    }
  );

  test("recovers from a revoked device key and can sign in again", async ({ onTestFinished }) => {
    const dir = await mkdtemp(path.join(tmpdir(), "context7-login-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await mkdir(path.join(dir, "context7"));
    await writeFile(path.join(dir, "context7/mcp-key"), "ctx7sk-revoked", { mode: 0o600 });
    const { client, prompts } = await connectLocal(dir, "claude-code");
    try {
      expect(await client.callTool(lookup)).toMatchObject({
        content: [{ text: "Authorized docs" }],
      });
      expect(prompts).toHaveLength(1);
    } finally {
      await client.close();
    }
  }, 15000);

  test.for(["antigravity-client", "Antigravity Client", "opencode"])(
    "%s can sign in without a prompt or a new connection",
    async (name, { onTestFinished }) => {
      const dir = await mkdtemp(path.join(tmpdir(), "context7-login-"));
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      const { client, prompts } = await connectLocal(dir, name, {}, false, name !== "opencode");
      onTestFinished(() => client.close());
      const blocked = await client.callTool(search);
      expect(blocked).toMatchObject({
        isError: true,
        content: [
          {
            text: expect.stringContaining(
              "[Sign in to Context7](https://context7.com/oauth/device?user_code=BCDF-GHJK&source=mcp)"
            ),
          },
        ],
      });
      expect(JSON.stringify(blocked)).not.toContain("private");
      expect((await client.callTool(lookup)).content).toEqual(blocked.content);
      await expect
        .poll(async () => (await client.callTool(lookup)).content, { interval: 500, timeout: 9000 })
        .toMatchObject([{ text: "Authorized docs" }]);
      expect(prompts).toEqual([]);
    },
    15000
  );

  test("Codex gets a form and declining suppresses further prompts across tools", async ({
    onTestFinished,
  }) => {
    const dir = await mkdtemp(path.join(tmpdir(), "context7-login-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const { client, prompts } = await connectLocal(dir, "codex-mcp-client");
    try {
      expect(await client.callTool(search)).toMatchObject({ isError: true });
      expect(await client.callTool(lookup)).toMatchObject({ isError: true });
      expect(prompts).toMatchObject([
        {
          requestedSchema: { type: "object" },
          message: expect.stringContaining(
            "Sign in free for 1,000 API calls/month. You've reached Context7's anonymous limit. No paid subscription required."
          ),
        },
      ]);
    } finally {
      await client.close();
    }
  }, 15000);
});

describe("code tools", () => {
  async function stdioClient(environment: Record<string, string>) {
    const client = new Client({ name: "code-tools-test", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [DIST], env: environment })
    );
    return client;
  }

  const CODE_TOOLS = ["find-symbol", "glob-code", "grep-code", "read-code"];

  test("repairs common find-symbol arguments over stdio", async () => {
    const client = await stdioClient({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" });
    try {
      const legacy = await sent(client, "find-symbol", {
        libraryId: "/example/retry-kit",
        tag: "v1",
        name: "send",
        head_limit: "10",
      });
      expect(Object.fromEntries(legacy.query!)).toMatchObject({
        libraryId: "/example/retry-kit",
        version: "v1",
        pattern: "send",
        head_limit: "10",
        operation: "definition",
      });
    } finally {
      await client.close();
    }
  });

  test("logs the argument names of a refused call on the hosted server, never the values", async ({
    onTestFinished,
  }) => {
    const { child, url, stderr } = await startHttpChild({
      port: 0,
      environment: { ...childEnv, OTEL_EXPORTER_PROMETHEUS_PORT: String(await getFreePort()) },
    });
    onTestFinished(() => void child.kill());
    const client = new Client({ name: "code-tools-test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${url}?experimental=1`), {
        requestInit: {
          headers: { Authorization: "Bearer ctx7sk-local-test", "user-agent": "claude-code/2.1.0" },
        },
      })
    );
    const repo = "example/retry-kit";
    const refused = async (name: string, args: Record<string, unknown>) =>
      expect(await client.callTool({ name, arguments: args })).toMatchObject({ isError: true });
    try {
      await refused("grep-code", { repo, "my secret key": "private-value", colour: "never" });
      await refused("grep-code", { repo, pattern: "send", output_mode: "private-value" });
      await refused("grep-code", { repo, outputMode: "private-value" });
      await refused("read-code", { repo, file_path: "private-value.ts#L10-L20", offset: 12 });
      await refused("find-symbol", { repo, symbol: "private-value", at: "private-value.ts" });
      const before = stderr().length;
      await client.callTool({ name: "grep-code", arguments: { repo, pattern: "send" } });
      expect(stderr().slice(before)).not.toContain("Rejected");
    } finally {
      await client.close();
    }
    await vi.waitFor(() => expect(stderr().match(/^Rejected .*$/gm)).toHaveLength(5));
    expect(stderr().match(/^Rejected .*$/gm)).toEqual([
      "Rejected grep-code call: pattern:missing,other:unknown,colour:unknown userAgent=claude-code/2.1.0",
      "Rejected grep-code call: output_mode:invalid userAgent=claude-code/2.1.0",
      "Rejected grep-code call: pattern:missing,output_mode:invalid userAgent=claude-code/2.1.0",
      "Rejected read-code call: repo+file_path+offset:usage userAgent=claude-code/2.1.0",
      "Rejected find-symbol call: repo+symbol+at:usage userAgent=claude-code/2.1.0",
    ]);
    expect(stderr()).not.toContain("private-value");
  }, 30_000);

  test("are not listed without the flag", async () => {
    const client = await stdioClient(childEnv);
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      for (const name of [...CODE_TOOLS, "query-code"]) expect(names).not.toContain(name);
    } finally {
      await client.close();
    }
  });

  test("are listed with the flag, with the parameters of Grep, Glob and Read", async () => {
    const client = await stdioClient({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" });
    try {
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining(CODE_TOOLS));
      expect(names).not.toContain("query-code");
      const fields = (name: string) =>
        Object.keys(tools.find((tool) => tool.name === name)?.inputSchema.properties ?? {}).sort();
      const grep = tools.find((tool) => tool.name === "grep-code")!;
      expect(grep.inputSchema.properties?.["-C"]).toMatchObject({
        type: "integer",
        minimum: 0,
        maximum: 100,
      });
      expect(fields("grep-code")).toEqual([
        "-A",
        "-B",
        "-C",
        "-F",
        "-i",
        "-n",
        "-o",
        "-v",
        "-w",
        "glob",
        "head_limit",
        "include_owner",
        "multiline",
        "offset",
        "output_mode",
        "path",
        "pattern",
        "repo",
        "type",
        "version",
      ]);
      expect(fields("glob-code")).toEqual([
        "head_limit",
        "offset",
        "path",
        "pattern",
        "repo",
        "version",
      ]);
      expect(tools.find((tool) => tool.name === "read-code")?.inputSchema.required?.sort()).toEqual(
        ["file_path", "repo"]
      );
      expect(fields("read-code")).toEqual(["file_path", "limit", "offset", "repo", "version"]);
      expect(
        tools.find((tool) => tool.name === "read-code")?.inputSchema.properties?.limit
      ).toMatchObject({ type: "integer", minimum: 1, maximum: 200 });
      expect(fields("find-symbol")).toEqual([
        "at",
        "glob",
        "head_limit",
        "offset",
        "operation",
        "output_mode",
        "path",
        "repo",
        "scope",
        "symbol",
        "target",
        "version",
      ]);
      for (const name of CODE_TOOLS) {
        expect(tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint).toBe(true);
      }
    } finally {
      await client.close();
    }
  });

  test("requests enclosing declarations only for opted-in content searches", async () => {
    const client = await stdioClient({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" });
    const args = { repo: "vercel/next.js", pattern: "useRouter" };
    try {
      for (const options of [{}, { include_owner: false }]) {
        const { query } = await sent(client, "grep-code", { ...args, ...options });
        expect(query?.has("include_owner")).toBe(false);
      }
      const withOwner = { ...args, include_owner: true };
      const { query } = await sent(client, "grep-code", withOwner);
      expect(query?.get("include_owner")).toBe("true");

      for (const options of [
        { output_mode: "files_with_matches" },
        { output_mode: "count" },
        { behavior: true },
      ]) {
        const call = await sent(client, "grep-code", { ...withOwner, ...options });
        expect(call.result.isError).toBe(true);
        expect(call.query).toBeUndefined();
      }
    } finally {
      await client.close();
    }
  });

  test("send their arguments to /v2/code", async () => {
    const client = await stdioClient({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" });
    try {
      const grep = await sent(client, "grep-code", {
        libraryId: "/vercel/next.js",
        pattern: "use(Router|Params)",
        path: "packages/next",
        glob: "!**/test/**",
        type: "typescript",
        output_mode: "count",
        "-i": true,
        "-B": 1,
        "-A": 2,
        "-w": true,
        multiline: true,
      });
      expect(grep.result.isError).toBeFalsy();
      expect(grep.result.content).toMatchObject([{ type: "text", text: STUB_CODE }]);
      expect(grep.query?.get("operation")).toBe("grep");
      // The API answers "being indexed" before its own 40 s wait, so the agent is not held long.
      expect(grep.query?.get("wait")).toBe("25");
      expect(grep.query?.get("pattern")).toBe("use(Router|Params)");
      expect(grep.query?.get("path")).toBe("packages/next");
      expect(grep.query?.getAll("glob")).toEqual(["!**/test/**", "*.{ts,tsx,mts,cts}"]);
      expect(grep.query?.get("output_mode")).toBe("count");
      expect(grep.query?.get("ignore_case")).toBe("true");
      expect(grep.query?.get("before_context")).toBe("1");
      expect(grep.query?.get("after_context")).toBe("2");
      expect(grep.query?.get("word_regexp")).toBe("true");
      expect(grep.query?.get("multiline")).toBe("true");
      expect(grep.query?.get("multiline_dotall")).toBe("true");
      for (const flag of ["only_matching", "invert_match"])
        expect(grep.query?.get(flag)).toBeNull();

      const target = { repo: "koajs/koa", pattern: "x" };
      const only = await sent(client, "grep-code", { ...target, "-o": true });
      expect(only.query?.get("only_matching")).toBe("true");
      const inverted = await sent(client, "grep-code", { ...target, invert_match: "true" });
      expect(inverted.query?.get("invert_match")).toBe("true");
      for (const key of ["path", "paths"]) {
        const paths = await sent(client, "grep-code", { ...target, [key]: ["lib", "docs/"] });
        expect(paths.query?.getAll("path")).toEqual(["lib", "docs/"]);
        expect(paths.query?.getAll("glob")).toEqual([]);
      }

      const glob = await sent(client, "glob-code", {
        libraryId: "/vercel/next.js",
        pattern: "**/*router*.ts",
        path: "packages",
      });
      expect(glob.query?.get("operation")).toBe("list");
      expect(glob.query?.getAll("glob")).toEqual(["**/*router*.ts"]);
      expect(glob.query?.get("path")).toBe("packages");
      expect(glob.query?.get("pattern")).toBeNull();

      const read = await sent(client, "read-code", {
        libraryId: "/vercel/next.js",
        file_path: "packages/next/src/client/router.ts",
        offset: 40,
        limit: 500,
      });
      expect(read.query?.get("operation")).toBe("read");
      expect(read.query?.get("path")).toBe("packages/next/src/client/router.ts#L40-L539");

      const symbol = await sent(client, "find-symbol", {
        libraryId: "/vercel/next.js",
        operation: "definition",
        symbol: "useRouter",
        path: "packages/next",
      });
      expect(symbol.query?.get("operation")).toBe("definition");
      expect(symbol.query?.get("pattern")).toBe("useRouter");
      expect(symbol.query?.get("path")).toBe("packages/next");

      const outline = await sent(client, "find-symbol", {
        libraryId: "/vercel/next.js",
        operation: "outline",
        path: "packages/next/src/client/router.ts",
      });
      expect(outline.query?.get("operation")).toBe("outline");
      expect(outline.query?.get("pattern")).toBeNull();
    } finally {
      await client.close();
    }
  });

  test("selects reference targets independently of result filters and rejects conflicting options", async () => {
    const client = await stdioClient({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" });
    try {
      const scoped = await sent(client, "find-symbol", {
        repo: "vercel/next.js",
        op: "references",
        symbol: "useRouter",
        at: "src/router.ts#L40",
        scope: "app",
        glob: "*.ts",
        output_mode: "count",
      });
      expect(Object.fromEntries(scoped.query!)).toMatchObject({
        operation: "references",
        path: "src/router.ts#L40",
        scope: "app",
        glob: "*.ts",
        output_mode: "count",
      });
      const target = "a".repeat(16) + "." + "b".repeat(16);
      const pinned = await sent(client, "find-symbol", {
        repo: "vercel/next.js",
        operation: "references",
        symbol: "useRouter",
        target,
        scope: "app",
      });
      expect(pinned.query?.get("target")).toBe(target);
      expect(pinned.query?.get("scope")).toBe("app");

      for (const args of [
        { operation: "outline", at: "src/a.ts#L3" },
        { operation: "references", target, path: "src/a.ts" },
        { operation: "references", path: "src/a.ts", at: "src/b.ts#L3" },
        { operation: "references", target, at: "src/a.ts#L3" },
        { operation: "references", target: "bad" },
        { operation: "references", path: "src", scope: "app" },
        { operation: "references", path: ".github", scope: "src" },
        { scope: "src" },
        { target },
        { glob: "*.ts" },
        { output_mode: "count" },
        { at: "src/file.ts" },
        { operation: "references", line: 40 },
      ]) {
        const invalid = await sent(client, "find-symbol", {
          repo: "vercel/next.js",
          symbol: "useRouter",
          ...args,
        });
        expect(invalid.result.isError).toBe(true);
        expect(invalid.query).toBeUndefined();
      }
    } finally {
      await client.close();
    }
  });

  test("ignores empty optional strings without masking the requested file or commit", async () => {
    const client = await stdioClient({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" });
    const repo = "koajs/koa";
    const commit = "77cbf2e47ea7";
    try {
      const defaults = await sent(client, "grep-code", {
        repo,
        pattern: "format",
        version: "",
        path: "",
      });
      expect(defaults.query?.has("version")).toBe(false);
      expect(defaults.query?.has("path")).toBe(false);
      const revision = { repo, version: "", tag: "", commit };
      for (const [tool, args] of [
        ["grep-code", { pattern: "format", path: "", file_path: "lib/context.js" }],
        ["read-code", { file_path: "", path: "lib/context.js" }],
        ["glob-code", { pattern: "*.js" }],
        ["find-symbol", { symbol: "onerror" }],
      ] as const) {
        const { query } = await sent(client, tool, { ...revision, ...args });
        expect(query?.get("version"), tool).toBe(commit);
        if (tool === "grep-code" || tool === "read-code")
          expect(query?.get("path")).toBe("lib/context.js");
      }
      const missing = await sent(client, "read-code", { repo, file_path: "" });
      expect(missing.result.isError).toBe(true);
      expect(missing.query).toBeUndefined();
    } finally {
      await client.close();
    }
  });

  test("passes complete ranges to the API so it can report the next page", async () => {
    const client = await stdioClient({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" });
    const repo = "colinhacks/zod";
    const file = "src/types.ts";
    try {
      for (const [file_path, args, expected] of [
        [file, { offset: 0 }, "#L1"],
        [file, { offset: "0", limit: 2 }, "#L1-L2"],
        [file, { offset: "", limit: "" }, ""],
        [file, { offset: "", limit: 2 }, "#L1-L2"],
        [file, { offset: "3245", limit: "" }, "#L3245"],
        [file, { limit: 199 }, "#L1-L199"],
        [file, { limit: 10_000 }, "#L1-L10000"],
        [file, { offset: 3245, limit: 200 }, "#L3245-L3444"],
        [file, { offset: "3245", limit: "201" }, "#L3245-L3445"],
        [`${file}:3245`, { limit: 600 }, "#L3245-L3844"],
        [`${file}#L3245`, { offset: 3245, limit: 2 }, "#L3245-L3246"],
        [`${file}:3245-3246`, { limit: "2" }, "#L3245-L3246"],
        [`${file}#L3245C2-L3246C3`, { limit: 2 }, "#L3245-L3246"],
      ] as const) {
        const { query } = await sent(client, "read-code", { repo, file_path, ...args });
        expect(query?.get("path")).toBe(file + expected);
      }
      for (const extra of [
        { offset: -1 },
        { offset: 1.5 },
        { offset: "1e2" },
        { offset: 10_000_001 },
        { limit: 0 },
        { limit: -1 },
        { limit: "2.5" },
        { limit: "0x10" },
        { limit: 10_001 },
        { file_path: "src/a.ts#L10-" },
        { file_path: "src/a.ts#L0" },
        { file_path: "src/a.ts:10-" },
        { file_path: "src/a.ts#L10C9-L10C1" },
        { file_path: "src/a.ts#L9007199254740991", limit: 2 },
      ]) {
        const invalid = await sent(client, "read-code", { repo, file_path: file, ...extra });
        expect(invalid.result.isError, JSON.stringify(extra)).toBe(true);
        if ("offset" in extra && extra.offset === -1)
          expect(JSON.stringify(invalid.result.content)).toContain("1-based");
        expect(invalid.query).toBeUndefined();
      }
    } finally {
      await client.close();
    }
  });

  test("keeps the line selection and reports column positions", async () => {
    const client = await stdioClient({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" });
    const repo = "koajs/koa";
    try {
      const url = `https://github.com/${repo}/blob/main/lib/context.js`;
      // Check what the client forwards. The server resolves filenames and fragments.
      for (const file_path of ["src/a#b.ts", "src/a#b.ts#L10-L20", "README.md#installation"]) {
        const { query } = await sent(client, "read-code", { repo, file_path });
        expect(query?.get("path")).toBe(file_path);
      }
      for (const anchor of ["#L10-L20", "#section"]) {
        const { query } = await sent(client, "read-code", { repo, file_path: url + anchor });
        expect(query?.get("path")).toBe(url + anchor);
      }
      for (const [file_path, expected, notice] of [
        ["lib/context.js#L10C3-L20C5", "lib/context.js#L10-L20", "C3-L20C5"],
        ["lib/context.js:10:5", "lib/context.js#L10", ":10:5"],
      ]) {
        const { query, result } = await sent(client, "read-code", { repo, file_path });
        expect(query?.get("path")).toBe(expected);
        expect(JSON.stringify(result.content)).toContain(notice);
      }
      for (const anchor of ["#L10", ":10:5"]) {
        const exact = await sent(client, "grep-code", {
          repo,
          path: "lib/context.js" + anchor,
          pattern: "koa",
          "-C": 10,
        });
        expect(exact.query?.get("path")).toBe("lib/context.js");
        const text = JSON.stringify(exact.result.content);
        expect(text).toContain(anchor);
        expect(text).toContain("whole file or folder");
        expect(text).toContain("read-code");
        expect(text).toContain("limit 1");
        expect(text).not.toContain("Maximum context");
      }
      for (const range of ["#L10-L20", ":10-20", "#L10C2-L10C5"]) {
        const { query, result } = await sent(client, "grep-code", {
          repo,
          file_path: "lib/context.js" + range,
          pattern: "koa",
        });
        expect(query).toBeUndefined();
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain("read-code");
      }
    } finally {
      await client.close();
    }
  });

  test("distinguishes copied repository revisions from branch names before lookup", async () => {
    const client = await stdioClient({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" });
    const read = { repo: "vercel/next.js", file_path: "README.md" };
    try {
      for (const extra of [
        { repo: "https://github.com/vercel/next.js/tree/release/v1" },
        { repoUrl: "github.com/vercel/next.js/tree/release/v1?tab=readme" },
        { repo: "https://github.com/vercel/next.js/blob/77cbf2/README.md" },
        { repo: "https://github.com/vercel/next.js/tree/1234567/src" },
        { repo: "https://github.com/vercel/next.js/blob/release/v1/README.md" },
        { repo: "gitlab.com/acme/widgets" },
        { repo: "packages/mcp/src/lib" },
        { repo: "https://gitlab.com/acme/widgets" },
        { version: "https://github.com/other/repo/blob/main/README.md" },
        { version: "https://github.com/vercel/next.js/tree/release/v1" },
        { version: "https://github.com/vercel/next.js/blob/release/v1/README.md" },
        { version: "other/repo@v1" },
      ]) {
        const invalid = await sent(client, "read-code", { ...read, ...extra });
        expect(invalid.result.isError).toBe(true);
        expect(invalid.query).toBeUndefined();
      }
      for (const version of [
        "Vercel/Next.js/v15.5.0",
        "vercel/next.js@v15.5.0",
        "/vercel/next.js/v15.5.0/",
        "https://github.com/vercel/next.js/tree/v15.5.0",
      ]) {
        const { query } = await sent(client, "read-code", { ...read, version });
        expect(query?.get("version")).toBe("v15.5.0");
      }
      for (const [repo, version] of [
        ["github.com/vercel/next.js/tree/release%2Fv1?tab=readme#top", "release/v1"],
        ["https://github.com/vercel/next.js/blob/77cbf2e/doc/api.md#L1", "77cbf2e"],
        ["github.com/vercel/next.js/tree/77cbf2e47ea/doc", "77cbf2e47ea"],
        ["https://github.com/vercel/next.js/blob/77cbf2e47ea7/doc/api.md#L1", "77cbf2e47ea7"],
      ]) {
        const { query } = await sent(client, "read-code", { ...read, repo });
        expect(query?.get("version")).toBe(version);
      }
      const encoded = await sent(client, "read-code", {
        ...read,
        version: "https://github.com/vercel/next.js/tree/release%2Fv1",
      });
      expect(encoded.query?.get("version")).toBe("release/v1");
      for (const version of ["release/v1", "feature/fix/123", "@scope/package@1.0.0"]) {
        const { query } = await sent(client, "read-code", {
          ...read,
          repo: "vercel/next.js/",
          version,
        });
        expect(query?.get("version")).toBe(version);
      }
    } finally {
      await client.close();
    }
  });

  test("reads the arguments of other agents' grep tools", async () => {
    const client = await stdioClient({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" });
    const grep = { repo: "koajs/koa", pattern: "x" };
    try {
      for (const [args, want] of [
        [
          { "-i": "true", "-w": "True", multiline: "true" },
          { ignore_case: "true", word_regexp: "true", multiline: "true" },
        ],
        [
          { include: "*.js", dir_path: "lib" },
          { glob: "*.js", path: "lib" },
        ],
        [
          { include_pattern: "*.js", before: 1, after: "2" },
          { glob: "*.js", before_context: "1", after_context: "2" },
        ],
        [
          { includePattern: "*.js", isRegexp: false },
          { glob: "*.js", fixed_strings: "true" },
        ],
        [{ case_sensitive: false }, { ignore_case: "true" }],
        [{ caseSensitive: "false" }, { ignore_case: "true" }],
        [{ names_only: true }, { output_mode: "files_with_matches" }],
        [{ "-l": true }, { output_mode: "files_with_matches" }],
        [{ "-c": true, "-l": false }, { output_mode: "count" }],
        [{ files_with_matches: true, no_ignore: true }, { output_mode: "files_with_matches" }],
        [
          { includeIgnoredFiles: false, caseInsensitive: true, "-C": null },
          { ignore_case: "true" },
        ],
        // A list of globs: with its comma in one glob, an exclusion would exclude nothing.
        [{ glob: "!*.ts, !*.md" }, { glob: "!*.ts\n!*.md" }],
        [{ include: "*.ts *.md" }, { glob: "*.ts\n*.md" }],
        [{ file_pattern: ["*.{ts,{js,jsx}}", "[a,b].md"] }, { glob: "*.{ts,{js,jsx}}\n[a,b].md" }],
        // An array has its own boundaries: a space or a comma belongs to the glob.
        [{ glob: ["src/* copy*.ts"] }, { glob: "src/* copy*.ts" }],
        [{ glob: ["docs/a,b.md", "*.ts"] }, { glob: "docs/a,b.md\n*.ts" }],
        [{ include: "src/**/*.ts lib/**" }, { glob: "src/**/*.ts\nlib/**" }],
        [{ glob: "docs/My File.md" }, { glob: "docs/My File.md" }],
        [{ glob: "**/My App/*.ts" }, { glob: "**/My App/*.ts" }],
        [{ glob: "{*.ts, *.js}" }, { glob: "{*.ts,*.js}" }],
        [{ glob: "{ *.ts, *.js } *.md" }, { glob: "{*.ts,*.js}\n*.md" }],
        [{ glob: ["{*.ts, *.js}"] }, { glob: "{*.ts,*.js}" }],
        [{ glob: "{My App,src}/*.ts lib/*.js" }, { glob: "{My App,src}/*.ts\nlib/*.js" }],
        [{ include: [], glob: "*.ts" }, { glob: "*.ts" }],
      ] as const) {
        const { result, query } = await sent(client, "grep-code", { ...grep, ...args });
        expect(result.isError, JSON.stringify(args)).toBeFalsy();
        expect(Object.fromEntries(query!), JSON.stringify(args)).toMatchObject(want);
      }
      const asQuery = { repo: "koajs/koa", query: "import .* from", isRegexp: true };
      const { query: request } = await sent(client, "grep-code", asQuery);
      expect(request?.get("pattern")).toBe("import .* from");
      for (const args of [
        { caseSensitive: true, "-i": true },
        { "-l": true, output_mode: "content" },
        // A mode is no flag value, so neither may select the other's output.
        { "-l": "count" },
        { "-c": "files_with_matches" },
        { names_only: "content" },
        { include: "*.js", glob: "*.ts" },
        { "-i": "yes" },
        { glob: ["*.ts", 1] },
      ]) {
        const { result, query } = await sent(client, "grep-code", { ...grep, ...args });
        expect(result.isError, JSON.stringify(args)).toBe(true);
        expect(query, JSON.stringify(args)).toBeUndefined();
      }
    } finally {
      await client.close();
    }
  });

  test("preserves code scope and stops conflicting requests before lookup", async () => {
    const client = await stdioClient({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" });
    const target = { repo: "koajs/koa", commit: "77cbf2e47ea7", file_path: "lib/context.js" };
    const grep = { ...target, pattern: "util.format", F: true, whole_word: true };
    try {
      const aliases = await sent(client, "grep-code", {
        ...grep,
        "-C": 2,
        context: "2",
        head_limit: 10,
        limit: "10",
      });
      expect(Object.fromEntries(aliases.query!)).toMatchObject({ context: "2", head_limit: "10" });
      for (const repo of [
        "/KoaJS/Koa@Release/v1",
        "koajs/koa@Release/v1",
        "https://context7.com/koajs/koa/Release/v1?tab=code",
      ]) {
        const { query } = await sent(client, "read-code", { repo, file_path: target.file_path });
        expect(Object.fromEntries(query!)).toMatchObject({
          libraryId: "/koajs/koa",
          version: "Release/v1",
        });
      }
      const scoped = await sent(client, "read-code", {
        repo: "/biomejs/biome@@biomejs/biome@2.6.10",
        version: "https://context7.com/BiomeJS/Biome/@biomejs/biome@2.6.10",
        file_path: "README.md",
      });
      expect(scoped.query?.get("version")).toBe("@biomejs/biome@2.6.10");
      const hit = await sent(client, "grep-code", { ...grep, context: 300, pcre2: false });
      expect(Object.fromEntries(hit.query!)).toMatchObject({
        version: target.commit,
        path: target.file_path,
        fixed_strings: "true",
        word_regexp: "true",
        context: "100",
      });
      expect(JSON.stringify(hit.result.content)).toContain("Maximum context for -C is 100 lines");
      const read = await sent(client, "read-code", {
        ...target,
        file_path: "lib/context.js:119",
        limit: 600,
      });
      expect(read.query?.get("version")).toBe(target.commit);
      expect(read.query?.get("path")).toBe("lib/context.js#L119-L718");
      expect(JSON.stringify(read.result.content)).toContain("200 lines");
      const pasted = await sent(client, "read-code", {
        ...target,
        file_path: "lib/context.js#L10-L309",
        limit: 300,
      });
      expect(pasted.query?.get("path")).toBe("lib/context.js#L10-L309");
      expect(JSON.stringify(pasted.result.content)).toContain("200 lines");
      const shorter = await sent(client, "read-code", {
        ...target,
        file_path: "lib/context.js#L10-L20",
        limit: 5,
      });
      expect(shorter.query?.get("path")).toBe("lib/context.js#L10-L14");
      expect(JSON.stringify(shorter.result.content)).toContain("lines 10-14");

      for (const extra of [
        { tag: "v2" },
        { "-C": 2, context: "3" },
        { head_limit: 10, limit: "11" },
        { path: "other.js" },
        { file_path: " " },
        { file_path: "#L10" },
        { file_path: "src/abc.ts#L12-L" },
        { pcre2: true },
        { exclude: "*.ts" },
        { file_path: "./#L119" },
        { file_path: "/:119" },
        { "-F": false },
        { type: "ts", glob: "!test/**\n*.js" },
      ]) {
        const invalid = await sent(client, "grep-code", { ...grep, ...extra });
        expect(invalid.result.isError).toBe(true);
        expect(invalid.query).toBeUndefined();
      }
      for (const extra of [
        { offset: 20 },
        { path: "other.js" },
        { version: "v1" },
        { file_path: "lib/context.js:12-9" },
        { file_path: "lib/context.js#L10-L" },
      ]) {
        const invalid = await sent(client, "read-code", {
          ...target,
          file_path: "lib/context.js#L10-L20",
          ...extra,
        });
        expect(invalid.result.isError).toBe(true);
        expect(invalid.query).toBeUndefined();
      }
    } finally {
      await client.close();
    }
  });

  test("accept the names agents send by habit and clamp numbers", async () => {
    const client = await stdioClient({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" });
    try {
      const alias = await sent(client, "grep-code", {
        libraryId: "/vercel/next.js",
        query: "Request failed",
        fixed_strings: true,
        version: "/vercel/next.js/v15.5.0",
        limit: 900,
        context: 250,
        offset: "20",
      });
      expect(alias.query?.get("libraryId")).toBe("/vercel/next.js");
      expect(alias.query?.get("version")).toBe("v15.5.0");
      expect(alias.query?.get("pattern")).toBe("Request failed");
      expect(alias.query?.get("fixed_strings")).toBe("true");
      expect(alias.query?.get("head_limit")).toBe("500");
      expect(alias.query?.get("context")).toBe("100");
      expect(alias.query?.get("offset")).toBe("20");

      // A one-word query is a pattern; several words are not grepped but corrected.
      const word = await sent(client, "grep-code", {
        libraryId: "/vercel/next.js",
        query: "  useRouter  ",
      });
      expect(word.query?.get("pattern")).toBe("useRouter");
      const words = await sent(client, "grep-code", {
        libraryId: "/vercel/next.js",
        query: "how does the router cache work",
      });
      expect(words.result.isError).toBe(true);
      expect((words.result.content as { text: string }[])[0].text).toContain('Pass "pattern"');
      expect(words.query).toBeUndefined();

      const read = await sent(client, "read-code", {
        libraryId: "/vercel/next.js",
        path: "packages/next/src/client/router.ts#L10-L20",
        offset: 1,
      });
      expect(read.query?.get("path")).toBe("packages/next/src/client/router.ts#L10-L20");
      expect(JSON.stringify(read.result.content)).toContain("instead of offset 1");

      const symbol = await sent(client, "find-symbol", {
        libraryId: "/vercel/next.js",
        operation: "references",
        pattern: "useRouter",
      });
      expect(symbol.query?.get("pattern")).toBe("useRouter");

      const mixed = await sent(client, "find-symbol", {
        repo: "vercel/next.js",
        libraryId: "/vercel/next.js",
        version: "v15.0.0",
        tag: "v15.0.0",
        operation: "outline",
        op: "outline",
        symbol: "useRouter",
        name: "useRouter",
        path: "src/router.ts",
        file_path: "src/router.ts",
      });
      expect(Object.fromEntries(mixed.query!)).toMatchObject({
        libraryId: "/vercel/next.js",
        version: "v15.0.0",
        operation: "outline",
        pattern: "useRouter",
        path: "src/router.ts",
      });

      // Without an operation, find-symbol looks up the definition.
      const bare = await sent(client, "find-symbol", {
        libraryId: "/vercel/next.js",
        name: "useRouter",
      });
      expect(bare.query?.get("operation")).toBe("definition");
      expect(bare.query?.get("pattern")).toBe("useRouter");

      // Usage errors are answered without a request.
      const unknownType = await sent(client, "grep-code", {
        libraryId: "/vercel/next.js",
        pattern: "x",
        type: "cobol",
      });
      expect(unknownType.result.isError).toBe(true);
      expect(unknownType.query).toBeUndefined();
      const noSymbol = await sent(client, "find-symbol", {
        libraryId: "/vercel/next.js",
        operation: "definition",
      });
      expect(noSymbol.result.isError).toBe(true);
      expect(noSymbol.query).toBeUndefined();
    } finally {
      await client.close();
    }
  });

  test("answer 'still indexing' as a normal result and an API error as an error", async () => {
    const client = await stdioClient({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" });
    try {
      const indexing = await client.callTool({
        name: "grep-code",
        arguments: { libraryId: "/vercel/next.js", pattern: CODE_INDEXING_QUERY },
      });
      expect(indexing.isError).toBeFalsy();
      expect((indexing.content as { text: string }[])[0].text).toMatch(
        /being indexed\..*Do not wait: answer from query-docs now.*call grep-code again/s
      );

      const noSource = await client.callTool({
        name: "grep-code",
        arguments: { libraryId: "/websites/x", pattern: CODE_NO_SOURCE_QUERY },
      });
      expect(noSource.isError).toBe(true);
      expect((noSource.content as { text: string }[])[0].text).toContain("not available");

      const gateway = await client.callTool({
        name: "grep-code",
        arguments: { libraryId: "/vercel/next.js", pattern: CODE_GATEWAY_QUERY },
      });
      expect(gateway.isError).toBe(true);
      const gatewayText = (gateway.content as { text: string }[])[0].text;
      expect(gatewayText).toContain("HTTP 502");
      expect(gatewayText).toContain("answer from query-docs");
      expect(gatewayText).not.toContain("try again later");

      const badTag = await client.callTool({
        name: "grep-code",
        arguments: { libraryId: "/vercel/next.js", version: "v0", pattern: CODE_BAD_TAG_QUERY },
      });
      expect(badTag.isError).toBe(true);
      const badTagText = (badTag.content as { text: string }[])[0].text;
      expect(badTagText).toContain("Docs versions: v15.5.0.");
      expect(badTagText).toContain("Call grep-code again with one of the docs versions");
      expect(badTagText).not.toContain("Do not retry");
    } finally {
      await client.close();
    }
  });
});

describe("diff-code", () => {
  async function stdioClient(environment: Record<string, string>) {
    const client = new Client({ name: "diff-code-test", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [DIST], env: environment })
    );
    return client;
  }

  async function diff(client: Client, args: Record<string, unknown>) {
    const before = requests.length;
    const result = await client.callTool({ name: "diff-code", arguments: args });
    const request = requests.slice(before).find((r) => r.path === "/v2/code/diff");
    return { result, text: (result.content as { text: string }[])[0].text, query: request?.query };
  }

  test("is listed only with the flag, with a small set of parameters", async () => {
    const off = await stdioClient(childEnv);
    try {
      expect((await off.listTools()).tools.map((tool) => tool.name)).not.toContain("diff-code");
    } finally {
      await off.close();
    }
    const client = await stdioClient({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" });
    try {
      const tool = (await client.listTools()).tools.find((t) => t.name === "diff-code");
      expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
        "base",
        "glob",
        "grep",
        "head_limit",
        "offset",
        "only_breaking",
        "path",
        "repo",
        "scope",
        "symbol",
        "version",
        "view",
      ]);
      expect(tool?.inputSchema.required).toEqual(["repo", "base"]);
      expect(tool?.annotations?.readOnlyHint).toBe(true);
    } finally {
      await client.close();
    }
  });

  test("sends its arguments to /v2/code/diff and rewrites the API's hints", async () => {
    const client = await stdioClient({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" });
    try {
      const full = await diff(client, {
        repo: "https://github.com/colinhacks/zod",
        base: "/colinhacks/zod/v3.22.0",
        version: "v3.23.0",
        view: "patch",
        symbol: "ZodString.email",
        grep: "@deprecated",
        path: "src",
        glob: "*.ts",
        scope: "repo",
        only_breaking: true,
        head_limit: 10,
        offset: 20,
      });
      expect(full.result.isError).toBeFalsy();
      expect(full.text).toBe(
        `${STUB_CODE}\n\nNext: read-code with file_path "src/types.ts" shows the new file`
      );
      expect(Object.fromEntries(full.query ?? [])).toEqual({
        libraryId: "/colinhacks/zod",
        base: "v3.22.0",
        version: "v3.23.0",
        view: "patch",
        symbol: "ZodString.email",
        grep: "@deprecated",
        path: "src",
        glob: "*.ts",
        scope: "repo",
        only_breaking: "true",
        head_limit: "10",
        offset: "20",
      });

      // Agents send upgrade-guide names and numbers as strings; the tool takes and clamps them.
      const habit = await diff(client, {
        libraryId: "/colinhacks/zod",
        fromVersion: "v3.22.0",
        toVersion: "v3.23.0",
        commit: "77cbf2e47ea7", // An explicit diff target takes precedence.
        onlyBreaking: true,
        limit: "9999",
      });
      expect(habit.result.isError).toBeFalsy();
      expect(habit.query?.get("base")).toBe("v3.22.0");
      expect(habit.query?.get("version")).toBe("v3.23.0");
      expect(habit.query?.get("only_breaking")).toBe("true");
      expect(habit.query?.get("head_limit")).toBe("500");
      expect(habit.query?.has("task")).toBe(false);

      const copied = await diff(client, {
        repo: "colinhacks/zod",
        base: "colinhacks/zod/v1",
        version: "github.com/colinhacks/zod/tree/v2",
      });
      expect(Object.fromEntries(copied.query!)).toMatchObject({ base: "v1", version: "v2" });
      for (const field of ["base", "version"]) {
        const foreign = await diff(client, {
          repo: "colinhacks/zod",
          base: "v1",
          [field]: "https://context7.com/other/repo@v2",
        });
        expect(foreign.result.isError).toBe(true);
        expect(foreign.query).toBeUndefined();
      }

      const aliases = { repo: "", libraryId: "/colinhacks/zod", base: "", from: "v1", ref: "v2" };
      const { query } = await diff(client, aliases);
      expect(Object.fromEntries(query!)).toMatchObject({
        libraryId: "/colinhacks/zod",
        base: "v1",
        version: "v2",
      });
      for (const extra of [
        { repo: "other/project" },
        { repo: "https://github.com/colinhacks/zod/tree/v3" },
        { libraryId: "/colinhacks/zod@v3" },
        { base: "v0" },
        { to: "v3" },
      ]) {
        const invalid = await diff(client, { ...aliases, ...extra });
        expect(invalid.result.isError).toBe(true);
        expect(invalid.query).toBeUndefined();
      }
    } finally {
      await client.close();
    }
  });

  test("answers 'being indexed' as a normal result and a bad tag as an error", async () => {
    const client = await stdioClient({ ...childEnv, CONTEXT7_EXPERIMENTAL: "1" });
    try {
      const indexing = await diff(client, { repo: "colinhacks/zod", base: "v-indexing" });
      expect(indexing.result.isError).toBeFalsy();
      expect(indexing.text).toMatch(
        /being indexed\..*answer from query-docs now.*call diff-code again after about 30 seconds/s
      );
      expect(indexing.text).not.toMatch(/keep calling/i);

      const badTag = await diff(client, { repo: "colinhacks/zod", base: "v0" });
      expect(badTag.result.isError).toBe(true);
      expect(badTag.text).toContain("Docs versions: v3.24.2.");
      expect(badTag.text).toContain("Call diff-code again with base and version set to tags");
    } finally {
      await client.close();
    }
  });
});
