import { createDecipheriv } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ServerContext } from "@modelcontextprotocol/server";
import { skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { apiKeyHash } from "../src/lib/credential-owner.js";
import { resetTeamSkillFileCache, skillSource } from "../src/lib/skills.js";
import {
  startTeamSkillsSnapshot,
  stopTeamSkillsSnapshot,
  TEAM_SKILLS_FILE_PATH,
} from "../src/lib/team-skills-snapshot.js";
import {
  flushTeamSkillsUsage,
  recordTeamSkillUse,
  startTeamSkillsUsage,
  stopTeamSkillsUsage,
  teamSkillsCaller,
  TEAM_SKILLS_USAGE_PATH,
} from "../src/lib/team-skills-usage.js";

const ASSERTION_KEY = "0123456789abcdef".repeat(4);
const CTX = {} as ServerContext;
const TEAM_A = "11111111-1111-4111-8111-111111111111";
const TEAM_B = "22222222-2222-4222-8222-222222222222";

const GUIDE_MD = "---\nname: team-guide\ndescription: How the team ships.\n---\n# Team guide\n";
const NOTES_MD = "# Release notes\n";
const GUIDE = await skillEntry("team-guide", {
  "SKILL.md": GUIDE_MD,
  "references/notes.md": NOTES_MD,
});
const NOTES = (GUIDE.resources as { uri: string; digest: string }[]).find((file) =>
  file.uri.endsWith("/notes.md")
)!;

const jwt = (payload: object, header: object = { alg: "RS256", typ: "at+jwt" }) =>
  [header, payload, "sig"]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");

/** Opens the assertion the way the app does (`openMcpAssertion("s1", …)`). */
function openAssertion(assertion: string): string | null {
  const [tag, timestamp, nonce, sealed] = assertion.split(":");
  if (tag !== "s1" || !sealed) return null;
  const bytes = Buffer.from(sealed, "hex");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(ASSERTION_KEY, "hex"),
    Buffer.from(nonce, "hex")
  );
  decipher.setAAD(Buffer.from(`${tag}:${timestamp}`));
  decipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString();
}

interface Report {
  entries: { teamspace: string; skill?: string; kind: string; count: number; callers: string[] }[];
  dropped: number;
}

/** A stand-in for the app's snapshot, file and usage routes. */
function fakeApp() {
  const state = {
    reports: [] as Report[],
    usageStatus: 204,
    files: new Map<string, string>([[NOTES.digest, NOTES_MD]]),
  };
  const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(String(url));
    const subject = openAssertion(new Headers(init?.headers).get("X-Context7-Mcp-Assertion") ?? "");
    if (pathname.endsWith(TEAM_SKILLS_USAGE_PATH)) {
      if (subject !== "team-skills-usage" || init?.method !== "POST") {
        return new Response(null, { status: 401 });
      }
      expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
      state.reports.push(JSON.parse(String(init.body)) as Report);
      return new Response(null, { status: state.usageStatus });
    }
    if (pathname.endsWith(TEAM_SKILLS_FILE_PATH)) {
      const text = state.files.get(searchParams.get("digest") ?? "");
      return text === undefined ? new Response(null, { status: 404 }) : new Response(text);
    }
    return new Response(
      JSON.stringify({
        version: "1",
        teams: { [TEAM_A]: [GUIDE], [TEAM_B]: [GUIDE] },
        apiKeys: {},
        users: {},
      })
    );
  });
  return { state, fetchMock };
}

/** Entries in the order of their first call, callers sorted, for comparison. */
const sorted = (report: Report) =>
  report.entries.map((entry) => ({ ...entry, callers: [...entry.callers].sort() }));

async function started() {
  const app = fakeApp();
  vi.stubGlobal("fetch", app.fetchMock);
  await startTeamSkillsSnapshot();
  startTeamSkillsUsage();
  return app;
}

beforeEach(() => {
  vi.stubEnv("MCP_CLIENT_IP_ASSERTION_KEY", ASSERTION_KEY);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  stopTeamSkillsUsage();
  stopTeamSkillsSnapshot();
  resetTeamSkillFileCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("team skills caller", () => {
  test("is a stable 32-hex pseudonym of the API key or the user", () => {
    const key = "ctx7sk-11111111-2222-3333-4444-555555555555";
    const caller = teamSkillsCaller(key);
    expect(caller).toMatch(/^[0-9a-f]{32}$/);
    expect(teamSkillsCaller(key)).toBe(caller);
    expect(caller).not.toContain(apiKeyHash(key).slice(0, 32));
    expect(teamSkillsCaller("ctx7sk-other")).not.toBe(caller);

    const user = teamSkillsCaller(jwt({ iss: "https://clerk.context7.com", sub: "user_1" }));
    expect(user).toMatch(/^[0-9a-f]{32}$/);
    expect(teamSkillsCaller(jwt({ iss: "https://clerk.context7.com", sub: "user_2" }))).not.toBe(
      user
    );
  });

  test("is none for a credential with no owner here", () => {
    expect(teamSkillsCaller(undefined)).toBeUndefined();
    expect(
      teamSkillsCaller(
        jwt({ iss: "https://login.microsoftonline.com/x", sub: "u" }, { alg: "RS256" })
      )
    ).toBeUndefined();
  });
});

describe("team skills usage", () => {
  test("reports team skill calls per teamspace, skill and kind with distinct callers", async () => {
    const { state } = await started();
    const alice = skillSource(TEAM_A, "a".repeat(32));
    const bob = skillSource(TEAM_A, "b".repeat(32));
    await alice.list({}, CTX);
    await alice.list({}, CTX);
    await bob.list({}, CTX);
    await alice.get(GUIDE.uri, CTX);
    await alice.read(NOTES.uri, CTX);
    await bob.read(NOTES.uri, CTX);
    await skillSource(TEAM_B).list({}, CTX);
    // Not counted: no team skills, the built-in skill, a miss, a directory read.
    await skillSource(undefined, "c".repeat(32)).list({}, CTX);
    await alice.get("skill://context7-mcp/SKILL.md", CTX);
    await alice.read("skill://context7-mcp/SKILL.md", CTX);
    await alice.get("skill://missing/SKILL.md", CTX);
    await alice.readDirectory!("skill://team-guide", {}, CTX);

    await flushTeamSkillsUsage();
    expect(state.reports).toHaveLength(1);
    expect(state.reports[0].dropped).toBe(0);
    expect(sorted(state.reports[0])).toEqual([
      { teamspace: TEAM_A, kind: "list", count: 3, callers: ["a".repeat(32), "b".repeat(32)] },
      { teamspace: TEAM_A, skill: "team-guide", kind: "get", count: 1, callers: ["a".repeat(32)] },
      {
        teamspace: TEAM_A,
        skill: "team-guide",
        kind: "read",
        count: 2,
        callers: ["a".repeat(32), "b".repeat(32)],
      },
      { teamspace: TEAM_B, kind: "list", count: 1, callers: [] },
    ]);

    // Nothing new: nothing is posted.
    await flushTeamSkillsUsage();
    expect(state.reports).toHaveLength(1);
  });

  test("does not count a read that failed", async () => {
    const { state } = await started();
    state.files.clear();
    await expect(skillSource(TEAM_A, "a".repeat(32)).read(NOTES.uri, CTX)).rejects.toThrow();
    await flushTeamSkillsUsage();
    expect(state.reports).toHaveLength(0);
  });

  test("reports once a minute", async () => {
    const { state } = await started();
    vi.useFakeTimers();
    startTeamSkillsUsage();
    recordTeamSkillUse(TEAM_A, "list", undefined, undefined);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(state.reports).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.reports).toHaveLength(1);
  });

  test("is off without the assertion key", async () => {
    const { fetchMock } = fakeApp();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("MCP_CLIENT_IP_ASSERTION_KEY", "");
    startTeamSkillsUsage();
    recordTeamSkillUse(TEAM_A, "list", undefined, "a".repeat(32));
    await flushTeamSkillsUsage();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("reports the calls of a report the app refused as dropped in the next one", async () => {
    const { state } = await started();
    state.usageStatus = 500;
    recordTeamSkillUse(TEAM_A, "list", undefined, "a".repeat(32));
    recordTeamSkillUse(TEAM_A, "read", "team-guide", "a".repeat(32));
    recordTeamSkillUse(TEAM_A, "read", "team-guide", "a".repeat(32));
    await flushTeamSkillsUsage();
    expect(console.error).toHaveBeenCalledWith(
      "[Context7] Could not report team skills usage (the Context7 API answered HTTP 500)"
    );

    state.usageStatus = 204;
    recordTeamSkillUse(TEAM_A, "get", "team-guide", "b".repeat(32));
    await flushTeamSkillsUsage();
    expect(state.reports).toHaveLength(2);
    expect(state.reports[1]).toEqual({
      entries: [
        {
          teamspace: TEAM_A,
          skill: "team-guide",
          kind: "get",
          count: 1,
          callers: ["b".repeat(32)],
        },
      ],
      dropped: 3,
    });
  });

  test("keeps a report within the app's bounds", async () => {
    const { state } = await started();
    for (let i = 0; i <= 5_000; i++) recordTeamSkillUse(TEAM_A, "get", `skill-${i}`, undefined);
    for (let i = 0; i < 600; i++) {
      recordTeamSkillUse(TEAM_B, "list", undefined, i.toString(16).padStart(32, "0"));
    }
    await flushTeamSkillsUsage();
    const [report] = state.reports;
    // The 5,001st entry has no room; TEAM_B's list is dropped with it.
    expect(report.entries).toHaveLength(5_000);
    expect(report.dropped).toBe(601);

    recordTeamSkillUse(TEAM_A, "list", undefined, undefined);
    for (let i = 0; i < 600; i++) {
      recordTeamSkillUse(TEAM_B, "list", undefined, i.toString(16).padStart(32, "0"));
    }
    await flushTeamSkillsUsage();
    const team = state.reports[1].entries.find((entry) => entry.teamspace === TEAM_B)!;
    // Every call counts; at most 500 callers per entry are named.
    expect(team.count).toBe(600);
    expect(team.callers).toHaveLength(500);
  });
});
