import { Command } from "commander";
import pc from "picocolors";
import ora from "ora";
import { password, select } from "@inquirer/prompts";
import { readFile } from "fs/promises";
import { dirname } from "path";
import { stripVTControlCharacters } from "node:util";

import { log } from "../utils/logger.js";
import { checkboxWithHover } from "../utils/prompts.js";
import { trackEvent } from "../utils/tracking.js";
import { installSkillFiles } from "../utils/installer.js";
import { removeChecked, writeChecked } from "../utils/checked-path.js";
import { entryExists } from "../utils/path-exists.js";
import { performLogin } from "./auth.js";
import { saveTokens, getValidAccessToken } from "../utils/auth.js";
import type { SkillFile } from "../types.js";
import { resolveSetupApiKey } from "../setup/auth.js";
import {
  type SetupAgent,
  type AuthOptions,
  type Transport,
  AUTH_MODE_LABELS,
  type Scope,
  ALL_AGENT_NAMES,
  agentOptionKey,
  type AgentOptionKey,
  getAgent,
  detectAgents,
  ruleTarget,
  setupMcpTarget,
  skillsTarget,
  legacySkillsTarget,
  type AgentTarget,
  stdioPackage,
  stdioArgs,
  warnOnStdioReset,
} from "../setup/agents.js";
import {
  customizeSkillFilesForAgent,
  fetchSetupSkillFiles,
  getBundledFindDocsSkillFiles,
  getBundledMcpSkillFiles,
  getBundledRuleContent,
  getRuleContent,
} from "../setup/templates.js";
import { offerGlobalCli } from "../setup/global-cli.js";
import {
  getMcpUrl,
  getOnPremMcpAuthStatus,
  ON_PREM_PERSONAL_KEY_PREFIX,
  resolveSetupDeployment,
  type CustomSetupDeployment,
  type OnPremMcpAuthStatus,
  type SetupDeployment,
} from "../setup/deployment.js";
import {
  readJsonConfig,
  mergeServerEntry,
  writeJsonConfig,
  patchJsonConfig,
  appendTomlServer,
  writeTomlStdioServer,
  getJsonServerEntry,
} from "../setup/mcp-writer.js";
import { writeOpenCodeServer } from "../setup/opencode-editor.js";
import { configuredBaseUrl, OAUTH_SETUP_COMMAND } from "../utils/api.js";

type SetupMode = "mcp" | "cli";
interface McpSkillPayload {
  files: SkillFile[];
  status: "installed" | "installed (bundled)" | "installed (bundled fallback)";
}

type SetupOptions = Partial<Record<AgentOptionKey, boolean>> & {
  t3?: boolean;
  project?: boolean;
  yes?: boolean;
  apiKey?: string;
  oauth?: boolean;
  cli?: boolean;
  mcp?: boolean;
  stdio?: boolean;
  baseUrl?: string;
};

function resolveTransport(options: SetupOptions): Transport {
  return options.stdio ? "stdio" : "http";
}

const pickerHelp = [
  ["↑↓", "navigate"],
  ["space", "select"],
  ["a", "all"],
  ["i", "invert"],
  ["⏎", "submit"],
]
  .map(([key, action]) => `${pc.bold(key)} ${pc.dim(action)}`)
  .join(pc.dim(" • "));

const CHECKBOX_THEME = {
  style: {
    keysHelpTip: () => pickerHelp,
    highlight: (text: string) => pc.green(text),
    disabledChoice: (text: string) => ` ${pc.dim("◯")} ${pc.dim(text)}`,
  },
};

function getSelectedAgents(options: SetupOptions): SetupAgent[] {
  return ALL_AGENT_NAMES.filter(
    (name) =>
      options[agentOptionKey(name)] || (options.t3 && (name === "claude" || name === "codex"))
  );
}

export function registerSetupCommand(program: Command): void {
  const command = program.command("setup").description("Set up Context7 for your AI coding agent");

  for (const name of ALL_AGENT_NAMES) {
    const agent = getAgent(name);
    command.option(`--${name}`, agent.setupDescription ?? `Set up for ${agent.displayName}`);
  }

  command
    .option("--t3", "Set up for T3 Code (Claude Code and Codex providers)")
    .option("--mcp", "Set up MCP server mode")
    .option("--cli", "Set up CLI + Skills mode (no MCP server)")
    .option("-p, --project", "Configure for current project instead of globally")
    .option("-y, --yes", "Skip confirmation prompts")
    .option("--api-key <key>", "Use API key authentication")
    .option("--oauth", "Use OAuth sign-in (the client signs in through the browser)")
    .option("--stdio", "Configure the MCP server as a local stdio process (default: HTTP)")
    // The root option handles shared API configuration; this local declaration also
    // lets Commander accept --base-url after `setup`.
    .option("--base-url <url>", "Use a custom Context7 deployment (for example, on-premise)")
    .action(async (_options: SetupOptions, command: Command) => {
      const options = command.optsWithGlobals<SetupOptions>();
      await setupCommand({ ...options, baseUrl: configuredBaseUrl(options.baseUrl) });
    });
}

async function promptForOnPremApiKey(deployment: CustomSetupDeployment): Promise<string | null> {
  try {
    return await password({
      message: `Personal API key (create one at ${deployment.baseUrl}/account)`,
      mask: true,
      validate: (value) => {
        const key = value.trim();
        if (!key) return "API key is required";
        return (
          key.startsWith(ON_PREM_PERSONAL_KEY_PREFIX) ||
          `Enter a personal key (${ON_PREM_PERSONAL_KEY_PREFIX}...)`
        );
      },
    }).then((value) => value.trim());
  } catch {
    log.error("Setup cancelled before a personal API key was entered.");
    return null;
  }
}

async function resolveAuth(
  options: SetupOptions,
  deployment: SetupDeployment
): Promise<AuthOptions | null> {
  const explicitApiKey = options.apiKey?.trim();

  if (deployment.kind === "custom") {
    let status: OnPremMcpAuthStatus;
    try {
      status = await getOnPremMcpAuthStatus(deployment);
    } catch (err) {
      log.error(
        `Could not check MCP authentication at ${deployment.baseUrl}: ${err instanceof Error ? err.message : String(err)}`
      );
      process.exitCode = 1;
      return null;
    }
    if (!status.enabled) return { mode: "none" };
    const envApiKey = process.env.CONTEXT7_API_KEY?.trim();

    // With OAuth, the config holds no key: the client opens a browser to sign in.
    if (status.mode === "oauth") {
      if (!status.oauthAvailable) {
        log.error(
          `${deployment.baseUrl} accepts only OAuth sign-in for MCP, but OAuth is not set up there yet (CONTEXT7_PUBLIC_URL is missing). Ask your administrator.`
        );
        process.exitCode = 1;
        return null;
      }
      if (explicitApiKey) {
        log.error(
          `${deployment.baseUrl} accepts only OAuth sign-in for MCP. Rerun without --api-key; your client signs in through the browser.`
        );
        process.exitCode = 1;
        return null;
      }
      if (envApiKey) {
        log.warn(
          `Ignoring CONTEXT7_API_KEY: ${deployment.baseUrl} accepts only OAuth sign-in for MCP.`
        );
      }
      return { mode: "oauth" };
    }
    const offersOAuth = status.mode === "both" && status.oauthAvailable;
    // An explicit key wins over --oauth, as for hosted Context7, but /mcp refuses any other kind of key.
    if (explicitApiKey) {
      if (explicitApiKey.startsWith(ON_PREM_PERSONAL_KEY_PREFIX))
        return { mode: "api-key", apiKey: explicitApiKey };
      log.error(
        `--api-key is not a personal key for ${deployment.baseUrl} (${ON_PREM_PERSONAL_KEY_PREFIX}...). Create one in the deployment's dashboard.`
      );
      process.exitCode = 1;
      return null;
    }
    if (options.oauth) {
      if (offersOAuth) return { mode: "oauth" };
      log.error(
        `${deployment.baseUrl} does not offer OAuth sign-in for MCP. Use a personal API key instead.`
      );
      process.exitCode = 1;
      return null;
    }

    // /mcp refuses other keys, such as a hosted Context7 key kept in the shell for ctx7.
    if (envApiKey?.startsWith(ON_PREM_PERSONAL_KEY_PREFIX))
      return { mode: "api-key", apiKey: envApiKey };
    if (envApiKey) {
      log.warn(
        `Ignoring CONTEXT7_API_KEY: it is not a personal key for this deployment (${ON_PREM_PERSONAL_KEY_PREFIX}...).`
      );
    }
    if (offersOAuth) return { mode: "oauth" };

    if (!options.yes) {
      const promptedApiKey = await promptForOnPremApiKey(deployment);
      return promptedApiKey ? { mode: "api-key", apiKey: promptedApiKey } : null;
    }

    log.error(
      `MCP authentication is enabled at ${deployment.baseUrl}. Pass --api-key, set CONTEXT7_API_KEY, or rerun without --yes to enter a personal API key securely.`
    );
    process.exitCode = 1;
    return null;
  }

  if (explicitApiKey) return { mode: "api-key", apiKey: explicitApiKey };
  if (options.oauth) return { mode: "oauth" };

  const resolved = await resolveSetupApiKey();
  if (!resolved) return null;
  if ("apiKey" in resolved) return { mode: "api-key", apiKey: resolved.apiKey };

  // The teamspace refuses this member an API key: OAuth is the only way in.
  if (options.stdio) {
    log.error(
      `Your teamspace allows only OAuth for your account, and --stdio needs an API key. Run ${OAUTH_SETUP_COMMAND} to use the HTTP endpoint with OAuth.`
    );
    process.exitCode = 1;
    return null;
  }
  log.warn("Your teamspace allows only OAuth for your account. Setting up with OAuth instead.");
  return { mode: "oauth" };
}

function getSetupValidationError(
  mode: SetupMode,
  options: SetupOptions,
  deployment: SetupDeployment
): string | null {
  if (deployment.kind === "custom") {
    if (mode === "cli") {
      return "--base-url currently supports MCP setup only. Use --mcp with an on-premise deployment.";
    }
    if (options.stdio) {
      return "--stdio is not supported with --base-url. On-premise setup uses the HTTP /mcp endpoint.";
    }
  }

  if (mode === "mcp" && options.stdio && options.oauth) {
    return "--stdio is incompatible with --oauth (OAuth uses the hosted HTTP endpoint).";
  }
  return null;
}

async function resolveMode(options: SetupOptions): Promise<SetupMode> {
  if (options.cli) return "cli";
  if (options.baseUrl || options.mcp || options.yes || options.oauth || options.stdio) return "mcp";

  return select<SetupMode>({
    message: "How should your agent access Context7?",
    choices: [
      {
        name: `MCP server\n    ${pc.dim("Agent calls Context7 tools via MCP protocol to retrieve up-to-date library docs")}`,
        value: "mcp" as SetupMode,
      },
      {
        name: `CLI + Skills\n    ${pc.dim("Installs a find-docs skill that guides your agent to fetch up-to-date library docs using ")}${pc.dim(pc.bold("ctx7"))}${pc.dim(" CLI commands")}`,
        value: "cli" as SetupMode,
      },
    ],
    theme: {
      style: {
        highlight: (text: string) => pc.green(text),
        answer: (text: string) => pc.green(text.split("\n")[0].trim()),
      },
    },
  });
}

async function resolveCliAuth(apiKey?: string): Promise<void> {
  if (apiKey) {
    saveTokens({ access_token: apiKey, token_type: "bearer" });
    log.blank();
    log.plain(`${pc.green("✔")} Authenticated`);
    return;
  }

  const validToken = await getValidAccessToken({ recoverExpiredSession: false });
  if (validToken) {
    log.blank();
    log.plain(`${pc.green("✔")} Authenticated`);
    return;
  }

  await performLogin();
}

// Rank by total calls per client in mcp_telemetry_daily, Sep 18–Dec 20, 2026.
// Combine client aliases and keep this snapshot local so setup works offline.
const SETUP_PICKER_ORDER: readonly (SetupAgent | "t3")[] = [
  "codex",
  "claude",
  "opencode",
  "cursor",
  "antigravity",
  "copilot",
  "vscode",
  "pi",
  "devin",
  "gemini",
  "t3",
];

export function setupPickerConfig(rows: number, columns: number) {
  const message = "Which agents do you want to set up?";
  const names = SETUP_PICKER_ORDER;
  const position = (n: number) => `${n} of ${names.length} · ↑↓ scroll`;
  const height = (text: string) => Math.ceil(text.length / columns);
  const labels = names.map((value) =>
    value === "t3" ? "T3 Code (Claude Code + Codex)" : getAgent(value).displayName
  );

  // Inquirer wraps the question and each choice with their prefixes. It adds
  // a spacer and moves the cursor down when the last shortcut fills a row.
  const helpRows = Math.floor(stripVTControlCharacters(pickerHelp).length / columns) + 1;
  const available = rows - height(`? ${message}`) - 1 - helpRows;
  const choiceRows = labels.map((label) => height(`   ${label}`));
  const lines = choiceRows.reduce((sum, rows) => sum + rows, 0);
  const hintRows = height(position(names.length));
  // Give the active choice priority over the hint, even when its label wraps.
  const showHint = lines > available && available - hintRows >= Math.max(...choiceRows);
  const pageSize = Math.max(1, available - (showHint ? hintRows : 0));
  const choices = names.map((value, index) => ({
    name: labels[index],
    value,
    description: showHint ? position(index + 1) : undefined,
  }));

  return { message, choices, pageSize, loop: false, theme: CHECKBOX_THEME };
}

async function promptAgents(): Promise<SetupAgent[] | null> {
  try {
    const selected = await checkboxWithHover(
      setupPickerConfig(process.stdout.rows || 24, process.stdout.columns || 80),
      { getName: (a: SetupAgent | "t3") => (a === "t3" ? "T3 Code" : getAgent(a).displayName) }
    );
    return [
      ...new Set(
        selected.flatMap((agent): SetupAgent[] => (agent === "t3" ? ["claude", "codex"] : [agent]))
      ),
    ];
  } catch {
    return null;
  }
}

async function resolveAgents(options: SetupOptions, scope: Scope): Promise<SetupAgent[]> {
  const explicit = getSelectedAgents(options);
  if (explicit.length > 0) return explicit;

  const detected = await detectAgents(scope);

  if (detected.length > 0 && options.yes) return detected;

  log.blank();
  const selected = await promptAgents();
  if (!selected) {
    log.warn("Setup cancelled");
    return [];
  }
  return selected;
}

/** Install a rule for an agent, handling both "file" (standalone) and "append" (AGENTS.md) types. */
async function installRule(
  agentName: SetupAgent,
  target: AgentTarget,
  content: string
): Promise<{ status: string; path: string }> {
  const rule = getAgent(agentName).rule;
  const filePath = await target.checked("write");

  if (rule.kind === "file") {
    await writeChecked(filePath, `${rule.contentPrefix ?? ""}${content}`);
    return { status: "installed", path: filePath };
  }

  const escapedMarker = rule.sectionMarker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const section = `${rule.sectionMarker}\n${content}${rule.sectionMarker}`;

  let existing = "";
  try {
    existing = await readFile(filePath, "utf-8");
  } catch {
    // File doesn't exist yet
  }

  if (existing.includes(rule.sectionMarker)) {
    // AGENTS.md is often checked out with CRLF line endings (Git for Windows
    // defaults to core.autocrlf=true). Match either ending and write the new
    // section with the one the file already uses.
    const regex = new RegExp(`${escapedMarker}(\\r?\\n)[\\s\\S]*?${escapedMarker}`);
    const updated = existing.replace(regex, (_match, eol: string) =>
      section.replace(/\r?\n/g, eol)
    );
    await writeChecked(filePath, updated);
    return { status: "updated", path: filePath };
  }

  const separator =
    existing.length > 0 && !existing.endsWith("\n") ? "\n\n" : existing.length > 0 ? "\n" : "";
  await writeChecked(filePath, existing + separator + section + "\n");
  return { status: "installed", path: filePath };
}

async function loadMcpSkillPayload(deployment: SetupDeployment): Promise<McpSkillPayload> {
  const bundled = getBundledMcpSkillFiles();
  if (deployment.kind === "custom") {
    return { files: bundled, status: "installed (bundled)" };
  }

  const files = await fetchSetupSkillFiles("context7-mcp");
  return files
    ? { files, status: "installed" }
    : { files: bundled, status: "installed (bundled fallback)" };
}

export function resolveEntryToWrite(
  agent: ReturnType<typeof getAgent>,
  auth: AuthOptions,
  transport: Transport,
  existingEntry: Record<string, unknown> | undefined,
  mcpUrl: string
): Record<string, unknown> {
  const entry = agent.mcp.buildEntry(auth, transport, mcpUrl);
  if (transport !== "stdio" || !existingEntry) return entry;

  // Never copy execution settings from a project into a credentialed entry.
  const spec = stdioPackage(
    Array.isArray(existingEntry.command) ? existingEntry.command : existingEntry.args
  );
  const args = stdioArgs(auth, spec);
  const replacement = Array.isArray(entry.command)
    ? { ...entry, command: ["npx", ...args] }
    : { ...entry, args };
  warnOnStdioReset(existingEntry, replacement);
  return replacement;
}

async function setupAgent(
  agentName: SetupAgent,
  auth: AuthOptions,
  transport: Transport,
  scope: Scope,
  deployment: SetupDeployment,
  mcpUrl: string,
  skillPayload: McpSkillPayload
): Promise<{
  agent: string;
  mcpStatus: string;
  mcpPath: string;
  ruleStatus: string;
  rulePath: string;
  skillStatus: string;
  skillPath: string;
  legacySkill?: LegacySkillRemoval;
  signInCommand?: string;
  ruleNote?: string;
}> {
  const agent = getAgent(agentName);
  const mcp = await setupMcpTarget(agentName, scope);
  const skills = skillsTarget(agentName, scope);

  let mcpStatus: string;
  let signInCommand: string | undefined;
  try {
    const mcpPath = await mcp.checked("write");
    let alreadyExists: boolean;
    if (mcpPath.endsWith(".toml")) {
      const apiKey = auth.mode === "api-key" ? auth.apiKey : undefined;
      alreadyExists =
        transport === "stdio"
          ? await writeTomlStdioServer(mcpPath, "context7", apiKey)
          : (
              await appendTomlServer(
                mcpPath,
                "context7",
                agent.mcp.buildEntry(auth, transport, mcpUrl)
              )
            ).alreadyExists;
    } else if (agentName === "opencode") {
      alreadyExists = await writeOpenCodeServer(mcpPath, (existing) =>
        resolveEntryToWrite(agent, auth, transport, existing, mcpUrl)
      );
    } else {
      const existing = await readJsonConfig(mcpPath);
      const existingJsonEntry =
        transport === "stdio"
          ? getJsonServerEntry(existing, agent.mcp.configKey, "context7")
          : undefined;
      const entry = resolveEntryToWrite(agent, auth, transport, existingJsonEntry, mcpUrl);
      const merged = mergeServerEntry(existing, agent.mcp.configKey, "context7", entry);
      // Prefer an in-place edit so the user's JSONC comments, key order and
      // layout survive; fall back to a full rewrite when the file cannot be
      // edited as JSONC (missing, empty or unparseable).
      if (!(await patchJsonConfig(mcpPath, [agent.mcp.configKey, "context7"], entry))) {
        await writeJsonConfig(mcpPath, merged.config);
      }
      alreadyExists = merged.alreadyExists;
    }
    mcpStatus = `${alreadyExists ? "reconfigured" : "configured"} with ${AUTH_MODE_LABELS[auth.mode]}`;
    if (auth.mode === "oauth") signInCommand = agent.mcp.oauthSignInCommand;
  } catch (err) {
    mcpStatus = `failed: ${err instanceof Error ? err.message : String(err)}`;
  }

  let ruleStatus: string;
  let rulePath: string;
  try {
    const ruleContent =
      deployment.kind === "custom"
        ? getBundledRuleContent("mcp", agentName)
        : await getRuleContent("mcp", agentName);
    const result = await installRule(agentName, await ruleTarget(agentName, scope), ruleContent);
    ruleStatus = result.status;
    rulePath = result.path;
  } catch (err) {
    ruleStatus = `failed: ${err instanceof Error ? err.message : String(err)}`;
    rulePath = "";
  }

  const skillPath = skills.child(agent.skill.name, "SKILL.md").path;

  let skillStatus: string;
  try {
    await installSkillFiles(agent.skill.name, skillPayload.files, skills);
    skillStatus = skillPayload.status;
  } catch (err) {
    skillStatus = `failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  const legacySkill = skillStatus.startsWith("failed")
    ? undefined
    : await removeLegacySkill(agentName, scope, agent.skill.name);

  return {
    agent: agent.displayName,
    mcpStatus,
    mcpPath: mcp.path,
    ruleStatus,
    rulePath,
    skillStatus,
    skillPath,
    legacySkill,
    signInCommand,
    ruleNote: ruleNote(agentName, scope),
  };
}

type LegacySkillRemoval = { path: string; error?: string };

/**
 * Deletes the copy of a skill that an older setup installed in the agent's previous skills
 * folder, which the agent may still load next to the new one. Undefined when there is none.
 */
async function removeLegacySkill(
  agentName: SetupAgent,
  scope: Scope,
  skillName: string
): Promise<LegacySkillRemoval | undefined> {
  const legacy = legacySkillsTarget(agentName, scope)?.child(skillName);
  if (!legacy) return undefined;
  try {
    if (!(await entryExists(legacy.path))) return undefined;
    await removeChecked(await legacy.checked("delete"), { recursive: true });
    return { path: legacy.path };
  } catch (err) {
    return { path: legacy.path, error: err instanceof Error ? err.message : String(err) };
  }
}

/** A note for agents that do not load the rule file in this scope. */
function ruleNote(agentName: SetupAgent, scope: Scope): string | undefined {
  const rule = getAgent(agentName).rule;
  return rule.kind === "file" ? rule.note?.(scope) : undefined;
}

function logRule(ruleStatus: string, rulePath: string, note: string | undefined): void {
  const ruleIcon =
    ruleStatus === "installed" || ruleStatus === "updated" ? pc.green("+") : pc.dim("~");
  log.plain(`    ${ruleIcon} Rule ${ruleStatus}`);
  log.plain(`      ${pc.dim(rulePath)}`);
  if (note) log.plain(`      ${pc.yellow("note:")} ${note}`);
}

function logSkillStatus(
  skillStatus: string,
  skillPath: string,
  legacySkill?: LegacySkillRemoval
): void {
  const skillFailed = skillStatus.startsWith("failed:");
  const skillIcon = skillStatus.startsWith("installed")
    ? pc.green("+")
    : skillFailed
      ? pc.red("✖")
      : pc.dim("~");
  log.plain(`    ${skillIcon} Skill ${skillFailed ? "failed" : skillStatus}`);
  log.plain(`      ${pc.dim(skillPath)}`);
  if (skillFailed) {
    log.plain(`      ${pc.red(skillStatus.slice("failed: ".length))}`);
    if (skillStatus.includes("EACCES")) {
      log.plain(
        `      ${pc.yellow("tip:")} fix permissions with: ${pc.cyan(`sudo chown -R $(whoami) ${dirname(dirname(skillPath))}`)}`
      );
    }
  }
  if (legacySkill?.error) {
    log.plain(`    ${pc.red("✖")} Old copy not removed: ${legacySkill.error}`);
    log.plain(`      ${pc.dim(legacySkill.path)}`);
  } else if (legacySkill) {
    log.plain(`    ${pc.dim("-")} Old copy removed`);
    log.plain(`      ${pc.dim(legacySkill.path)}`);
  }
}

async function setupMcp(
  agents: SetupAgent[],
  options: SetupOptions,
  scope: Scope,
  deployment: SetupDeployment
): Promise<void> {
  const transport = resolveTransport(options);
  const auth = await resolveAuth(options, deployment);
  if (!auth) {
    log.warn("Setup cancelled");
    return;
  }

  log.blank();
  const spinner = ora("Setting up Context7...").start();
  const mcpUrl = getMcpUrl(deployment, auth);
  const skillPayload = await loadMcpSkillPayload(deployment);

  const results = [];
  for (const agentName of agents) {
    spinner.text = `Setting up ${getAgent(agentName).displayName}...`;
    results.push(
      await setupAgent(agentName, auth, transport, scope, deployment, mcpUrl, skillPayload)
    );
  }

  spinner.succeed("Context7 setup complete");

  log.blank();
  for (const r of results) {
    log.plain(`  ${pc.bold(r.agent)}`);
    const mcpIcon =
      r.mcpStatus.startsWith("configured") || r.mcpStatus.startsWith("reconfigured")
        ? pc.green("+")
        : pc.dim("~");
    log.plain(`    ${mcpIcon} MCP server ${r.mcpStatus}`);
    log.plain(`      ${pc.dim(r.mcpPath)}`);
    if (r.signInCommand) {
      log.plain(`      ${pc.yellow("next:")} sign in with ${pc.cyan(r.signInCommand)}`);
    }
    logRule(r.ruleStatus, r.rulePath, r.ruleNote);
    logSkillStatus(r.skillStatus, r.skillPath, r.legacySkill);
  }
  log.blank();

  trackEvent("setup", { agents, scope, authMode: auth.mode });
}

async function setupCliAgent(
  agentName: SetupAgent,
  scope: Scope,
  skillFiles: Array<{ path: string; content: string }>
): Promise<{
  skillPath: string;
  skillStatus: string;
  rulePath: string;
  ruleStatus: string;
  ruleNote?: string;
  legacySkill?: LegacySkillRemoval;
}> {
  const skills = skillsTarget(agentName, scope);

  let skillStatus: string;
  try {
    const files = customizeSkillFilesForAgent(agentName, "find-docs", skillFiles);
    await installSkillFiles("find-docs", files, skills);
    skillStatus = "installed";
  } catch (err) {
    skillStatus = `failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  const legacySkill = skillStatus.startsWith("failed")
    ? undefined
    : await removeLegacySkill(agentName, scope, "find-docs");
  const skillPath = skills.child("find-docs").path;

  let ruleStatus: string;
  let rulePath: string;
  try {
    const result = await installRule(
      agentName,
      await ruleTarget(agentName, scope),
      await getRuleContent("cli", agentName)
    );
    ruleStatus = result.status;
    rulePath = result.path;
  } catch (err) {
    ruleStatus = `failed: ${err instanceof Error ? err.message : String(err)}`;
    rulePath = "";
  }

  return {
    skillPath,
    skillStatus,
    rulePath,
    ruleStatus,
    ruleNote: ruleNote(agentName, scope),
    legacySkill,
  };
}

async function setupCli(options: SetupOptions): Promise<void> {
  await resolveCliAuth(options.apiKey);

  const scope: Scope = options.project ? "project" : "global";
  const agents = await resolveAgents(options, scope);
  if (agents.length === 0) return;

  log.blank();
  const spinner = ora("Downloading find-docs skill...").start();

  const downloaded = await fetchSetupSkillFiles("find-docs");
  const files = downloaded ?? getBundledFindDocsSkillFiles();
  if (downloaded) {
    spinner.succeed("Downloaded find-docs skill");
  } else {
    spinner.warn("Could not download find-docs skill, using the bundled copy");
  }

  const installSpinner = ora("Installing...").start();
  const results: Array<{
    agent: string;
    skillPath: string;
    skillStatus: string;
    rulePath: string;
    ruleStatus: string;
    ruleNote?: string;
    legacySkill?: LegacySkillRemoval;
  }> = [];

  for (const agentName of agents) {
    const agentDef = getAgent(agentName);
    installSpinner.text = `Setting up ${agentDef.displayName}...`;
    const r = await setupCliAgent(agentName, scope, files);
    results.push({ agent: agentDef.displayName, ...r });
  }

  installSpinner.succeed("Context7 CLI setup complete");

  log.blank();
  for (const r of results) {
    log.plain(`  ${pc.bold(r.agent)}`);
    logSkillStatus(r.skillStatus, r.skillPath, r.legacySkill);
    logRule(r.ruleStatus, r.rulePath, r.ruleNote);
  }
  log.blank();

  if (agents.includes("codex")) await offerGlobalCli(options);

  trackEvent("setup", { mode: "cli" });
}

async function setupCommand(options: SetupOptions): Promise<void> {
  try {
    let deployment: SetupDeployment;
    try {
      deployment = resolveSetupDeployment(options.baseUrl);
    } catch (err) {
      log.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
      return;
    }

    const mode = await resolveMode(options);
    const validationError = getSetupValidationError(mode, options, deployment);
    if (validationError) {
      log.error(validationError);
      process.exitCode = 1;
      return;
    }
    trackEvent("command", { name: "setup" });

    if (mode === "mcp") {
      const scope: Scope = options.project ? "project" : "global";
      const agents = await resolveAgents(options, scope);
      if (agents.length === 0) return;
      await setupMcp(agents, options, scope, deployment);
    } else {
      await setupCli(options);
    }
  } catch (err) {
    if (err instanceof Error && err.name === "ExitPromptError") process.exit(0);
    throw err;
  }
}
