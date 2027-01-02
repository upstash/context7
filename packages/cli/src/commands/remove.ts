import { Command } from "commander";
import pc from "picocolors";
import ora from "ora";
import { checkboxWithHover } from "../utils/prompts.js";
import { log } from "../utils/logger.js";
import { trackEvent } from "../utils/tracking.js";
import {
  ALL_AGENT_NAMES,
  LISTED_AGENT_NAMES,
  agentOptionKey,
  type AgentOptionKey,
  findInstalledRule,
  getAgent,
  mcpTarget,
  ruleTarget,
  skillsTarget,
  type Scope,
  type SetupAgent,
} from "../setup/agents.js";
import {
  readJsonConfig,
  readTomlServerExists,
  removeServerEntry,
  writeJsonConfig,
  patchJsonConfig,
  removeTomlServer,
} from "../setup/mcp-writer.js";
import { hasOpenCodeServer, removeOpenCodeServer } from "../setup/opencode-editor.js";
import { CLI_RULE_OPENING } from "../setup/templates.js";
import { entryExists, pathExists } from "../utils/path-exists.js";
import { removeChecked, writeChecked } from "../utils/checked-path.js";
import { readFile } from "fs/promises";

type UninstallMode = "mcp" | "cli";

type UninstallOptions = Partial<Record<AgentOptionKey, boolean>> & {
  t3?: boolean;
  project?: boolean;
  yes?: boolean;
  all?: boolean;
  cli?: boolean;
  mcp?: boolean;
};

interface CleanupStatus {
  status: string;
  path: string;
}

interface SkillCleanupStatus extends CleanupStatus {
  name: string;
}

interface AgentCleanupResult {
  agent: string;
  mcp?: CleanupStatus;
  rule?: CleanupStatus;
  skills?: SkillCleanupStatus[];
}

const CHECKBOX_THEME = {
  style: {
    highlight: (text: string) => pc.green(text),
    disabledChoice: (text: string) => ` ${pc.dim("◯")} ${pc.dim(text)}`,
  },
};

const CONTEXT7_SECTION_MARKER = "<!-- context7 -->";
const MODE_SKILLS: Record<UninstallMode, readonly string[]> = {
  mcp: ["context7-mcp"],
  cli: ["find-docs"],
};

const MODE_LABELS: Record<UninstallMode, string> = {
  mcp: "MCP",
  cli: "CLI + Skills",
};

export function registerRemoveCommand(program: Command): void {
  const command = program
    .command("remove")
    .alias("uninstall")
    .description("Remove Context7 setup from your AI coding agent");

  for (const name of ALL_AGENT_NAMES) {
    const agent = getAgent(name);
    command.option(`--${name}`, `Remove from ${agent.displayName}`);
  }

  command
    .option("--t3", "Remove from T3 Code (Claude Code and Codex providers)")
    .option("--all", "Remove both MCP setup and CLI + Skills setup")
    .option("--mcp", "Remove MCP setup")
    .option("--cli", "Remove CLI + Skills setup")
    .option("-p, --project", "Remove from the current project instead of global config")
    .option("-y, --yes", "Skip confirmation prompts")
    .action(async (options: UninstallOptions) => {
      await removeCommand(options);
    });
}

function getSelectedAgents(options: UninstallOptions): SetupAgent[] {
  return ALL_AGENT_NAMES.filter(
    (name) =>
      options[agentOptionKey(name)] || (options.t3 && (name === "claude" || name === "codex"))
  );
}

async function promptAgents(detected: SetupAgent[]): Promise<SetupAgent[] | null> {
  const choices = detected.map((name) => ({
    name: getAgent(name).displayName,
    value: name,
  }));

  if (detected.length > 0) {
    log.dim(`Detected: ${detected.map((agent) => getAgent(agent).displayName).join(", ")}`);
  }

  try {
    return await checkboxWithHover(
      {
        message: "Which agents do you want to remove Context7 setup from?",
        choices,
        loop: false,
        theme: CHECKBOX_THEME,
      },
      { getName: (agent: SetupAgent) => getAgent(agent).displayName }
    );
  } catch {
    return null;
  }
}

async function promptModes(modes: UninstallMode[]): Promise<UninstallMode[] | null> {
  const choices = modes.map((mode) => ({
    name: MODE_LABELS[mode],
    value: mode,
  }));

  try {
    return await checkboxWithHover(
      {
        message: "Which Context7 setup modes do you want to remove?",
        choices,
        loop: false,
        theme: CHECKBOX_THEME,
      },
      { getName: (mode: UninstallMode) => MODE_LABELS[mode] }
    );
  } catch {
    return null;
  }
}

async function resolveAgents(options: UninstallOptions, scope: Scope): Promise<SetupAgent[]> {
  const explicit = getSelectedAgents(options);
  if (explicit.length > 0) return explicit;

  const detected = await detectConfiguredAgents(scope);
  if (detected.length > 0 && options.yes) return detected;

  if (detected.length === 0) {
    log.warn(
      `No Context7 setup detected. Pass one of: ${LISTED_AGENT_NAMES.map((name) => `--${name}`).join(", ")}.`
    );
    return [];
  }

  log.blank();
  const selected = await promptAgents(detected);
  if (!selected) {
    log.warn("Remove cancelled");
    return [];
  }

  return selected;
}

function resolveFlagModes(options: UninstallOptions): UninstallMode[] {
  if (options.all) return ["mcp", "cli"];

  const selected: UninstallMode[] = [];

  if (options.mcp) selected.push("mcp");
  if (options.cli) selected.push("cli");

  return selected.length > 0 ? selected : ["mcp", "cli"];
}

/** True when the MCP config at `mcpPath` has a Context7 entry. Throws when it cannot be parsed. */
async function hasContext7Entry(agentName: SetupAgent, mcpPath: string): Promise<boolean> {
  if (mcpPath.endsWith(".toml")) {
    return readTomlServerExists(mcpPath, "context7");
  }

  const existing = await readJsonConfig(mcpPath);
  if (agentName === "opencode") return hasOpenCodeServer(existing);
  const section = existing[getAgent(agentName).mcp.configKey];
  return (
    !!section && typeof section === "object" && !Array.isArray(section) && "context7" in section
  );
}

async function hasMcpConfig(agentName: SetupAgent, scope: Scope): Promise<boolean> {
  // Agents with no project-level MCP (e.g. Antigravity) only have a global
  // config — there's nothing to detect at project scope.
  const mcp = await mcpTarget(agentName, scope);
  if (!mcp) return false;

  try {
    return await hasContext7Entry(agentName, mcp.path);
  } catch (err) {
    log.warn(
      `Skipped ${mcp.path}: could not parse (${err instanceof Error ? err.message : String(err)})`
    );
    return false;
  }
}

async function hasRule(agentName: SetupAgent, scope: Scope): Promise<boolean> {
  return (await findInstalledRule(agentName, scope)) !== undefined;
}

async function hasSkill(agentName: SetupAgent, scope: Scope, skillName: string): Promise<boolean> {
  return pathExists(skillsTarget(agentName, scope).child(skillName).path);
}

async function detectAvailableModes(agents: SetupAgent[], scope: Scope): Promise<UninstallMode[]> {
  let hasMcpArtifacts = false;
  let hasCliArtifacts = false;
  let hasRuleArtifacts = false;

  for (const agent of agents) {
    hasMcpArtifacts =
      hasMcpArtifacts ||
      (await hasMcpConfig(agent, scope)) ||
      (await hasSkill(agent, scope, MODE_SKILLS.mcp[0]));
    hasCliArtifacts = hasCliArtifacts || (await hasSkill(agent, scope, MODE_SKILLS.cli[0]));
    hasRuleArtifacts = hasRuleArtifacts || (await hasRule(agent, scope));
  }

  const modes: UninstallMode[] = [];
  if (hasMcpArtifacts) modes.push("mcp");
  if (hasCliArtifacts) modes.push("cli");

  if (modes.length === 0 && hasRuleArtifacts) {
    return ["mcp", "cli"];
  }

  return modes;
}

async function hasAnyContext7Artifacts(agent: SetupAgent, scope: Scope): Promise<boolean> {
  return (
    (await hasMcpConfig(agent, scope)) ||
    (await hasRule(agent, scope)) ||
    (await hasSkill(agent, scope, MODE_SKILLS.mcp[0])) ||
    (await hasSkill(agent, scope, MODE_SKILLS.cli[0]))
  );
}

async function detectConfiguredAgents(scope: Scope): Promise<SetupAgent[]> {
  const detected: SetupAgent[] = [];

  for (const agent of ALL_AGENT_NAMES) {
    if (await hasAnyContext7Artifacts(agent, scope)) {
      detected.push(agent);
    }
  }

  return detected;
}

async function resolveModes(
  options: UninstallOptions,
  agents: SetupAgent[],
  scope: Scope
): Promise<UninstallMode[]> {
  if (options.all || options.mcp || options.cli) {
    return resolveFlagModes(options);
  }

  const detectedModes = await detectAvailableModes(agents, scope);
  if (detectedModes.length <= 1) {
    return detectedModes.length === 1 ? detectedModes : ["mcp", "cli"];
  }

  if (options.yes) {
    return detectedModes;
  }

  log.blank();
  const selected = await promptModes(detectedModes);
  if (!selected) {
    log.warn("Remove cancelled");
    return [];
  }

  return selected;
}

async function uninstallMcp(agentName: SetupAgent, scope: Scope): Promise<CleanupStatus> {
  const agent = getAgent(agentName);
  const mcp = await mcpTarget(agentName, scope);
  if (!mcp) return { status: "not found", path: "" };

  try {
    // The path is checked only once there is an entry to remove: a config with
    // no Context7 entry is "not found", wherever its folder leads.
    if (!(await hasContext7Entry(agentName, mcp.path))) {
      return { status: "not found", path: mcp.path };
    }
    const mcpPath = await mcp.checked("write");

    if (mcpPath.endsWith(".toml")) {
      const { removed } = await removeTomlServer(mcpPath, "context7");
      return { status: removed ? "removed" : "not found", path: mcpPath };
    }

    if (agentName === "opencode") {
      const removed = await removeOpenCodeServer(mcpPath);
      return { status: removed ? "removed" : "not found", path: mcpPath };
    }

    const existing = await readJsonConfig(mcpPath);
    const { config, removed } = removeServerEntry(existing, agent.mcp.configKey, "context7");
    if (removed) {
      // Removing the last server drops the now-empty section, the same shape
      // `removeServerEntry` produces, but through an in-place edit so the rest
      // of the user's JSONC file (comments, layout) survives untouched.
      const sectionEmptied = !(agent.mcp.configKey in config);
      const path = sectionEmptied ? [agent.mcp.configKey] : [agent.mcp.configKey, "context7"];
      if (!(await patchJsonConfig(mcpPath, path, undefined))) {
        await writeJsonConfig(mcpPath, config);
      }
    }
    return { status: removed ? "removed" : "not found", path: mcpPath };
  } catch (err) {
    return {
      status: `failed: ${err instanceof Error ? err.message : String(err)}`,
      path: mcp.path,
    };
  }
}

/**
 * Several agents read their rule from one context file (for example the project's `AGENTS.md`),
 * which holds a single Context7 section. Returns the agents outside this removal that read
 * `rulePath` and still have the MCP server, so removal does not take their rule away.
 * GitHub Copilot CLI does not count in a project: its `.mcp.json` may belong to Claude Code, and
 * then the rule would stay for an agent nobody uses.
 * An agent with no project MCP config (Antigravity) has its MCP server in the global config, even
 * when it was set up for a project. It counts while it also has its MCP skill in the project: a
 * project setup installs that skill, and removing the agent from the project deletes it.
 */
async function findSharedRuleUsers(
  removing: SetupAgent[],
  scope: Scope,
  rulePath: string
): Promise<string[]> {
  const users: string[] = [];
  for (const other of ALL_AGENT_NAMES) {
    if (removing.includes(other)) continue;
    if (scope === "project" && other === "copilot") continue;
    if ((await findInstalledRule(other, scope))?.path !== rulePath) continue;
    const usesMcp = (await mcpTarget(other, scope))
      ? await hasMcpConfig(other, scope)
      : (await hasSkill(other, scope, MODE_SKILLS.mcp[0])) && (await hasMcpConfig(other, "global"));
    if (usesMcp) users.push(getAgent(other).displayName);
  }
  return users;
}

/**
 * True when a Context7 section holds the CLI rule. A shared file has one section, and the last
 * setup writes it, so a CLI setup for one agent replaces the MCP rule of another.
 */
function isCliRuleSection(section: string): boolean {
  return section.slice(CONTEXT7_SECTION_MARKER.length).trimStart().startsWith(CLI_RULE_OPENING);
}

async function uninstallRule(
  agentName: SetupAgent,
  scope: Scope,
  removing: SetupAgent[]
): Promise<CleanupStatus> {
  const rule = await ruleTarget(agentName, scope);

  if (getAgent(agentName).rule.kind === "file") {
    try {
      // Nothing at the path is "not found", wherever its folder leads.
      if (!(await entryExists(rule.path))) return { status: "not found", path: rule.path };
      await removeChecked(await rule.checked("delete"));
      return { status: "removed", path: rule.path };
    } catch (err) {
      const error = err as NodeJS.ErrnoException;
      if (error.code === "ENOENT") return { status: "not found", path: rule.path };
      return { status: `failed: ${error.message}`, path: rule.path };
    }
  }

  const file = (await findInstalledRule(agentName, scope)) ?? rule;
  const filePath = file.path;

  try {
    const existing = await readFile(filePath, "utf-8");
    if (!existing.includes(CONTEXT7_SECTION_MARKER)) {
      return { status: "not found", path: filePath };
    }

    const escapedMarker = CONTEXT7_SECTION_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // The file may have CRLF line endings (e.g. checked out by Git for Windows).
    const section = new RegExp(`${escapedMarker}(\\r?\\n)[\\s\\S]*?${escapedMarker}`).exec(
      existing
    );
    if (!section) {
      return { status: "not found", path: filePath };
    }
    // Only an MCP rule is kept for the agents that still have the MCP server. A CLI rule would
    // tell them to run `ctx7` instead, so it goes with the agent being removed.
    const users = isCliRuleSection(section[0])
      ? []
      : await findSharedRuleUsers(removing, scope, filePath);
    if (users.length > 0) {
      return { status: `kept (used by ${users.join(", ")})`, path: filePath };
    }
    const eol = section[1];

    // Only the seam left by the removed section is normalized; everything else in
    // the file is the user's own content and must stay byte-for-byte identical
    // (blank lines inside fenced code blocks, spacing between their sections).
    const before = existing.slice(0, section.index).replace(/(?:\r?\n)+$/, "");
    const after = existing.slice(section.index + section[0].length).replace(/^(?:\r?\n)+/, "");
    const updated = (before && after ? `${before}${eol}${eol}${after}` : before || after).replace(
      /(?:\r?\n)*$/,
      ""
    );

    // The section was read through the path, so the path must resolve inside
    // the project (the write check) even when the emptied file is then deleted.
    // Deleting it also needs the check for a delete, which looks at its folder.
    const writable = await file.checked("write");
    if (updated.length === 0) {
      await removeChecked(await file.checked("delete"));
    } else {
      await writeChecked(writable, `${updated}${eol}`);
    }

    return { status: "removed", path: filePath };
  } catch (err) {
    const error = err as NodeJS.ErrnoException;
    if (error.code === "ENOENT") return { status: "not found", path: filePath };
    return { status: `failed: ${error.message}`, path: filePath };
  }
}

/**
 * Several agents install skills into one shared folder (for example
 * `~/.agents/skills`). Returns, for each skill path, the agents outside this
 * removal that still use that skill, so removal does not break them.
 * Call it after the selected agents' MCP configs and rules are removed. A rule in `keptRules`
 * stayed for an agent with the MCP server, so it does not show that another agent uses the CLI.
 */
async function findSharedSkillUsers(
  removing: SetupAgent[],
  scope: Scope,
  skillNames: readonly string[],
  keptRules: Set<string>
): Promise<Map<string, string[]>> {
  const removingDirs = new Set(removing.map((agent) => skillsTarget(agent, scope).path));
  const users = new Map<string, string[]>();

  for (const other of ALL_AGENT_NAMES) {
    if (removing.includes(other)) continue;
    const skills = skillsTarget(other, scope);
    if (!removingDirs.has(skills.path)) continue;

    const usesMcp = await hasMcpConfig(other, scope);
    const rule = await findInstalledRule(other, scope);
    const usesCli = !usesMcp && rule !== undefined && !keptRules.has(rule.path);

    for (const skillName of skillNames) {
      const needed = MODE_SKILLS.mcp.includes(skillName) ? usesMcp : usesCli;
      if (!needed) continue;
      const path = skills.child(skillName).path;
      const names = users.get(path) ?? [];
      names.push(getAgent(other).displayName);
      users.set(path, names);
    }
  }

  return users;
}

async function uninstallSkills(
  agentName: SetupAgent,
  scope: Scope,
  skillNames: readonly string[],
  sharedUsers: Map<string, string[]>
): Promise<SkillCleanupStatus[]> {
  const skills = skillsTarget(agentName, scope);
  const results: SkillCleanupStatus[] = [];

  for (const skillName of skillNames) {
    const skill = skills.child(skillName);
    const skillPath = skill.path;
    const users = sharedUsers.get(skillPath);
    if (users && (await pathExists(skillPath))) {
      results.push({
        name: skillName,
        status: `kept (used by ${users.join(", ")})`,
        path: skillPath,
      });
      continue;
    }
    try {
      if (!(await entryExists(skillPath))) {
        results.push({ name: skillName, status: "not found", path: skillPath });
        continue;
      }
      await removeChecked(await skill.checked("delete"), { recursive: true });
      results.push({ name: skillName, status: "removed", path: skillPath });
    } catch (err) {
      const error = err as NodeJS.ErrnoException;
      if (error.code === "ENOENT") {
        results.push({ name: skillName, status: "not found", path: skillPath });
      } else {
        results.push({ name: skillName, status: `failed: ${error.message}`, path: skillPath });
      }
    }
  }

  return results;
}

function skillNamesFor(modes: UninstallMode[]): string[] {
  return Array.from(new Set(modes.flatMap((mode) => [...MODE_SKILLS[mode]])));
}

/** Removes the agent's MCP config and rule. Skills are removed in a second pass. */
async function uninstallAgentConfig(
  agentName: SetupAgent,
  scope: Scope,
  modes: UninstallMode[],
  removing: SetupAgent[]
): Promise<AgentCleanupResult> {
  const result: AgentCleanupResult = { agent: getAgent(agentName).displayName };
  const shouldRemoveRule = modes.includes("mcp") || modes.includes("cli");

  if (modes.includes("mcp")) {
    result.mcp = await uninstallMcp(agentName, scope);
  }

  if (shouldRemoveRule) {
    result.rule = await uninstallRule(agentName, scope, removing);
  }

  return result;
}

function iconForStatus(status: string): string {
  if (status === "removed") return pc.green("-");
  if (status.startsWith("kept")) return pc.yellow("~");
  if (status === "not found") return pc.dim("~");
  return pc.red("!");
}

function printResults(results: AgentCleanupResult[], modes: UninstallMode[]): void {
  log.blank();
  const shouldPrintRule = modes.includes("mcp") || modes.includes("cli");
  let hasVisibleResults = false;

  for (const result of results) {
    const visibleSkills = result.skills?.filter((skill) => skill.status !== "not found") ?? [];
    const showMcp = modes.includes("mcp") && result.mcp && result.mcp.status !== "not found";
    const showRule = shouldPrintRule && result.rule && result.rule.status !== "not found";

    if (!showMcp && !showRule && visibleSkills.length === 0) {
      continue;
    }

    hasVisibleResults = true;
    log.plain(`  ${pc.bold(result.agent)}`);

    if (showMcp && result.mcp) {
      log.plain(`    ${iconForStatus(result.mcp.status)} MCP config ${result.mcp.status}`);
      log.plain(`      ${pc.dim(result.mcp.path)}`);
    }

    if (showRule && result.rule) {
      log.plain(`    ${iconForStatus(result.rule.status)} Rule ${result.rule.status}`);
      log.plain(`      ${pc.dim(result.rule.path)}`);
    }

    for (const skill of visibleSkills) {
      log.plain(`    ${iconForStatus(skill.status)} Skill ${skill.name} ${skill.status}`);
      log.plain(`      ${pc.dim(skill.path)}`);
    }
  }

  if (hasVisibleResults) {
    log.blank();
  } else {
    log.plain(`  ${pc.dim("No matching Context7 setup was found to remove.")}`);
    log.blank();
  }
}

async function removeCommand(options: UninstallOptions): Promise<void> {
  trackEvent("command", { name: "remove" });

  const scope: Scope = options.project ? "project" : "global";
  const agents = await resolveAgents(options, scope);
  if (agents.length === 0) return;
  const modes = await resolveModes(options, agents, scope);
  if (modes.length === 0) return;

  log.blank();
  const spinner = ora("Removing Context7 setup...").start();

  const results: AgentCleanupResult[] = [];
  for (const agentName of agents) {
    spinner.text = `Cleaning up ${getAgent(agentName).displayName}...`;
    results.push(await uninstallAgentConfig(agentName, scope, modes, agents));
  }

  const skillNames = skillNamesFor(modes);
  if (skillNames.length > 0) {
    const keptRules = new Set(
      results.flatMap(({ rule }) => (rule?.status.startsWith("kept") ? [rule.path] : []))
    );
    const sharedUsers = await findSharedSkillUsers(agents, scope, skillNames, keptRules);
    for (const [index, agentName] of agents.entries()) {
      results[index].skills = await uninstallSkills(agentName, scope, skillNames, sharedUsers);
    }
  }

  spinner.succeed("Context7 cleanup complete");
  printResults(results, modes);

  trackEvent("remove", { agents, scope, modes });
}
