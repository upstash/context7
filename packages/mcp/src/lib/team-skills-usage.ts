import { createHash } from "node:crypto";
import { CONTEXT7_API_BASE_URL } from "./constants.js";
import { credentialOwner } from "./credential-owner.js";
import { hasMcpAssertionKey } from "./encryption.js";
import { mcpAssertionHeader, SNAPSHOT_REQUEST_TIMEOUT_MS } from "./snapshot-poller.js";

/**
 * Agent use of team skills for the app's Skills over MCP admin page: each hosted process counts
 * the team skill calls it answers (skills.ts) in memory and posts them once a minute and at
 * shutdown to context7app `app/api/internal/mcp/team-skills-usage` (`teamSkillsUsageSchema`).
 * - `list`: a skills/list that included team skills (no skill name);
 * - `get`: a team skill's entry; `read`: one of its files (both with the skill name).
 * Callers are pseudonymous (`teamSkillsCaller`), so the app counts distinct agents without
 * learning who they are. A report that cannot be sent is lost; its calls go into the next
 * report's `dropped`. The built-in `context7-mcp` skill is not counted.
 */
export const TEAM_SKILLS_USAGE_PATH = "/internal/mcp/team-skills-usage";
/** Keep in step with the route: the plaintext of its assertion. */
const USAGE_ASSERTION_SUBJECT = "team-skills-usage";
const REPORT_MS = 60_000;

/** The route's bounds (`teamSkillsUsageSchema`); calls past them go into `dropped`. */
const MAX_ENTRIES = 5_000;
const MAX_COUNT = 1_000_000;
const MAX_CALLERS_PER_ENTRY = 500;
/** Keeps one report well under Vercel's 4.5 MB request body limit (~35 bytes per caller). */
const MAX_CALLERS_PER_REPORT = 50_000;
/** At most this many failures in a row are logged; the next success says it recovered. */
const LOGGED_FAILURES = 3;

export type TeamSkillUse = "list" | "get" | "read";

interface UsageEntry {
  teamspace: string;
  skill?: string;
  kind: TeamSkillUse;
  count: number;
  callers: Set<string>;
}

let enabled = false;
let entries = new Map<string, UsageEntry>();
let callersHeld = 0;
let dropped = 0;
let timer: ReturnType<typeof setInterval> | undefined;
let failuresInRow = 0;

/**
 * A stable pseudonym for the caller behind a credential: 32 hex characters of a hash of the API
 * key hash or the user ID (`credentialOwner`). `undefined` for credentials with no owner here.
 */
export function teamSkillsCaller(credential: string | undefined): string | undefined {
  const owner = credential ? credentialOwner(credential) : undefined;
  if (!owner) return undefined;
  const id = "apiKeyHash" in owner ? `key:${owner.apiKeyHash}` : `user:${owner.userId}`;
  return createHash("sha256").update(`team-skills-caller\n${id}`).digest("hex").slice(0, 32);
}

/** Counts one team skill call; a no-op until `startTeamSkillsUsage` turned reporting on. */
export function recordTeamSkillUse(
  teamspace: string,
  kind: TeamSkillUse,
  skill: string | undefined,
  caller: string | undefined
): void {
  if (!enabled) return;
  const key = `${teamspace}|${skill ?? ""}|${kind}`;
  let entry = entries.get(key);
  if (!entry) {
    if (entries.size >= MAX_ENTRIES) {
      dropped++;
      return;
    }
    entry = {
      teamspace,
      ...(skill !== undefined && { skill }),
      kind,
      count: 0,
      callers: new Set(),
    };
    entries.set(key, entry);
  }
  if (entry.count >= MAX_COUNT) {
    dropped++;
    return;
  }
  entry.count++;
  // Past the caps the call still counts; only its caller is left out of the distinct count.
  if (
    caller !== undefined &&
    entry.callers.size < MAX_CALLERS_PER_ENTRY &&
    callersHeld < MAX_CALLERS_PER_REPORT &&
    !entry.callers.has(caller)
  ) {
    entry.callers.add(caller);
    callersHeld++;
  }
}

/** Posts the calls counted since the last report, if any. Never throws. */
export async function flushTeamSkillsUsage(): Promise<void> {
  if (!enabled || (entries.size === 0 && dropped === 0)) return;
  const report = [...entries.values()];
  const reportDropped = dropped;
  entries = new Map();
  callersHeld = 0;
  dropped = 0;
  try {
    const response = await fetch(`${CONTEXT7_API_BASE_URL}${TEAM_SKILLS_USAGE_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...mcpAssertionHeader(USAGE_ASSERTION_SUBJECT),
      },
      body: JSON.stringify({
        entries: report.map((entry) => ({ ...entry, callers: [...entry.callers] })),
        dropped: reportDropped,
      }),
      signal: AbortSignal.timeout(SNAPSHOT_REQUEST_TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`the Context7 API answered HTTP ${response.status}`);
    if (failuresInRow > 0) {
      console.error(`[Context7] Team skills usage reported again after ${failuresInRow} failures`);
    }
    failuresInRow = 0;
  } catch (error) {
    // Not retried: a report the app stored before a timeout would be counted twice.
    dropped += reportDropped + report.reduce((sum, entry) => sum + entry.count, 0);
    failuresInRow++;
    if (failuresInRow <= LOGGED_FAILURES) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[Context7] Could not report team skills usage (${reason})`);
    }
  }
}

/** Turns reporting on when `canAuthenticate`, posting every REPORT_MS. */
export function startTeamSkillsUsage(canAuthenticate = hasMcpAssertionKey()): void {
  stopTeamSkillsUsage();
  enabled = canAuthenticate;
  if (!enabled) return;
  timer = setInterval(() => void flushTeamSkillsUsage(), REPORT_MS);
  timer.unref?.();
}

/** Turns reporting off and forgets unreported calls. */
export function stopTeamSkillsUsage(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
  enabled = false;
  entries = new Map();
  callersHeld = 0;
  dropped = 0;
  failuresInRow = 0;
}
