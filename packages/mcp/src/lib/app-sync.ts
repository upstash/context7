import {
  isSnapshotEnabled,
  startExperimentalToolsSnapshot,
} from "./experimental-tools-snapshot.js";
import { isTeamSkillsSnapshotEnabled, startTeamSkillsSnapshot } from "./team-skills-snapshot.js";
import { startQuotaDiscovery } from "./auth/quota-discovery.js";
import { startTeamSkillsUsage } from "./team-skills-usage.js";
import { startToolRollout } from "./tool-rollout.js";

/**
 * Starts the hosted server's background exchanges with the app's internal routes: the
 * experimental tools and team skills snapshots, the tool rollout, and the team skills
 * usage reports. Each is off in a process without MCP_CLIENT_IP_ASSERTION_KEY.
 */
export async function startAppSync(): Promise<void> {
  // At most one 5 s request each; a failed first read starts with nothing on.
  await Promise.all([
    startExperimentalToolsSnapshot(),
    startTeamSkillsSnapshot(),
    startQuotaDiscovery(),
    startToolRollout(),
  ]);
  startTeamSkillsUsage();
  if (!isSnapshotEnabled()) {
    console.warn(
      "[Context7] Experimental tools snapshot off (no MCP_CLIENT_IP_ASSERTION_KEY): dashboard choices are looked up through the Context7 API, once per credential every 5 minutes"
    );
  }
  if (!isTeamSkillsSnapshotEnabled()) {
    console.warn(
      "[Context7] Team skills snapshot off (no MCP_CLIENT_IP_ASSERTION_KEY): only the context7-mcp skill is served"
    );
  }
}
