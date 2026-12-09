import { createHash } from "node:crypto";
import type { CredentialOwner } from "./credential-owner.js";
import { hasMcpAssertionKey } from "./encryption.js";
import { createFailureLog, internalMcpFetch, reasonOf } from "./snapshot-poller.js";
import type { TeamMember } from "./team-skills-snapshot.js";

/**
 * Agent use of team skills for the app's Skills over MCP admin page: each hosted process counts
 * the team skill calls it answers (skills.ts) in memory and posts them once a minute and at
 * shutdown to context7app `app/api/internal/mcp/team-skills-usage` (`teamSkillsUsageSchema`).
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

/**
 * A skills/list that included team skills, or for one team skill: a skills/get of its entry
 * (`get`), a read of its SKILL.md, which is how hosts load a skill (`load`), or a read of another
 * of its files (`read`).
 */
export type TeamSkillUse = { kind: "list" } | { kind: "get" | "load" | "read"; skill: string };

type UsageEntry = TeamSkillUse & { teamspace: string; count: number; callers: Set<string> };

/** The calls of one report: replaced whole when it is sent, so a report never mixes in later calls. */
const newBatch = () => ({ entries: new Map<string, UsageEntry>(), callers: 0, dropped: 0 });
type Batch = ReturnType<typeof newBatch>;

let enabled = false;
let batch = newBatch();
/** The reports being sent; a flush waits for them. */
let sending = Promise.resolve();
let timer: ReturnType<typeof setInterval> | undefined;
const failures = createFailureLog(
  (count) => `[Context7] Team skills usage reported again after ${count} failures`
);

/** A stable pseudonym for a credential's owner: 32 hex characters of a hash of its key hash or user ID. */
export function teamSkillsCaller(owner: CredentialOwner): string {
  const id = "apiKeyHash" in owner ? `key:${owner.apiKeyHash}` : `user:${owner.userId}`;
  return createHash("sha256").update(`team-skills-caller\n${id}`).digest("hex").slice(0, 32);
}

/** Counts one team skill call; a no-op until `startTeamSkillsUsage` turned reporting on. */
export function recordTeamSkillUse(member: TeamMember, use: TeamSkillUse): void {
  if (!enabled) return;
  const key = `${member.teamspaceId}|${"skill" in use ? use.skill : ""}|${use.kind}`;
  let entry = batch.entries.get(key);
  if (!entry) {
    if (batch.entries.size >= MAX_ENTRIES) {
      batch.dropped++;
      return;
    }
    entry = { ...use, teamspace: member.teamspaceId, count: 0, callers: new Set() };
    batch.entries.set(key, entry);
  }
  if (entry.count >= MAX_COUNT) {
    batch.dropped++;
    return;
  }
  entry.count++;
  // Past the caps the call still counts; only its caller is left out of the distinct count.
  if (
    entry.callers.size < MAX_CALLERS_PER_ENTRY &&
    batch.callers < MAX_CALLERS_PER_REPORT &&
    !entry.callers.has(member.caller)
  ) {
    entry.callers.add(member.caller);
    batch.callers++;
  }
}

async function send({ entries, dropped }: Batch): Promise<void> {
  const reported = [...entries.values()];
  try {
    const response = await internalMcpFetch(TEAM_SKILLS_USAGE_PATH, USAGE_ASSERTION_SUBJECT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        entries: reported.map((entry) => ({ ...entry, callers: [...entry.callers] })),
        dropped,
      }),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`the Context7 API answered HTTP ${response.status}`);
    failures.succeeded();
  } catch (error) {
    // Not retried: a report the app stored before a timeout would be counted twice.
    batch.dropped += dropped + reported.reduce((sum, entry) => sum + entry.count, 0);
    failures.failed(`[Context7] Could not report team skills usage (${reasonOf(error)})`);
  }
}

/**
 * Posts the calls counted since the last report, if any, and waits for every report in flight.
 * `dropped` alone is not sent: it goes with the next calls, so an idle process sends nothing
 * while the app is down. Never throws.
 */
export function flushTeamSkillsUsage(): Promise<void> {
  if (enabled && batch.entries.size > 0) {
    const report = batch;
    batch = newBatch();
    // Sent next to a report still in flight, not after it, so a shutdown flush is never queued
    // behind a slow send.
    sending = Promise.all([sending, send(report)]).then(() => undefined);
  }
  return sending;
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
  batch = newBatch();
  sending = Promise.resolve();
  failures.reset();
}
